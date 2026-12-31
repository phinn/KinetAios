// AgentTeams(P2):多 agent 团队协作。
// 设计目标:让 LLM 能在主流程中"派一个团队干活",团队由 N 个 named agent 组成,
// 每个 member 有独立 history、独立的工具调用上下文。Member 之间通过 broadcast / send 通信。
//
// 架构:
// - 每个 team 挂在主 conv 下,team_id = "conv:<convId>:team:<ts>"
// - 每个 member 是只读 sub-agent(复用 dispatch_agent 的 readOnlyTools + SUBAGENT_PROMPT)
// - member history 持久化到 SQLite(team_members.history JSON 列),跨多轮团队对话保留
// - broadcast 时 member 并行执行(Promise.allSettled),team_send 时单 member 执行
// - 实时事件通过 TeamEvent 发射到 renderer(独立 IPC 通道,不走 AgentEvent)
//
// 不做的:
// - member 之间实时通信(不需要 — broadcast 已经够用,LLM 自己用 recall_fact 共享关键数据)
// - member 写文件(全部只读,降低权限复杂度)
// - 跨主会话共享 team(每个主 conv 独立)

import type { ChatMsg, TeamEvent } from '../shared/types';
import type { Provider } from './glm';
import { runAgentLoop } from './AgentLoop';
import type { AgentEvent } from '../shared/types';
import * as store from './store';
import { memberTools } from './tools';
import { getBoard, ensureBoard } from './blackboard';
import { SUBAGENT_PROMPT, SUBAGENT_TIMEOUT_MS } from './engines';
import { getSettings } from './settings';
import { resolveSubagentLimits, subagentMaxTurnsOpt, createSubagentGuard } from './subagent-budget';
import { getRole, rolePromptAddon } from './agent-roles';
import { ensureMemberWorktree, diffMemberWorktree, memberDiffSummary, type MemberWorktree } from './team-worktree';
import { addTeamMemberUsage, teamBudgetStopReason, recordRoleRun } from './team-meta';

const TEAM_TIMEOUT_MS = SUBAGENT_TIMEOUT_MS; // 单次 member 回答超时(与 dispatch_agent 对齐,8min)

/**
 * 解析 member history(JSON 字符串 → ChatMsg[]),失败回退空数组。
 */
export function parseMemberHistory(raw: string | null): ChatMsg[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatMsg[]) : [];
  } catch {
    return [];
  }
}

/** Member 执行选项 — runMember / runMembersParallel 共用 */
export interface MemberRunOpts {
  provider: Provider;
  snap: import('../shared/types').ConfigSnapshot;
  signal: AbortSignal;
  cwd: string;
  confirm: (cmd: string) => Promise<boolean>;
  convId: string;
  /** 跨项目记忆开关(会话级,false = member 的 recall 只看本会话) */
  crossProjectMemory?: boolean;
  /** 团队黑板 team_id(设置后 member 工具集附 kinet_bb_read,system prompt 注入黑板摘要) */
  teamId?: string;
  /** Team 事件回调(发射到 renderer) */
  onTeamEvent?: (memberName: string, ev: TeamEvent) => void;
  /** OPT-14: 结算事件(subagent)透传给主循环事件流 → 持久化 + OTLP subagent 指标 */
  onEvent?: (e: AgentEvent) => void;
  /** 团队进化 5:是否允许本成员用 team_ask 向其他成员提问(默认 true;被转问的成员传 false 防嵌套递归) */
  allowAsk?: boolean;
}

/**
 * 跑一个 member 的回答:把它当前 history + 新 user message 喂给 LLM,返回新 history + 最终文本。
 * 复用 SUBAGENT_PROMPT(只读工具 + 文本汇报)。
 * 不持久化,调用方负责 upsertTeamMember。
 */
export async function runMember(opts: {
  member: store.TeamMember;
  userMessage: string;
  runOpts: MemberRunOpts;
}): Promise<{
  newHistory: ChatMsg[]; answer: string; tokensIn: number; tokensOut: number; cacheRead: number; usd: number;
  /** 团队进化 3:dev 工具包成员在独立 worktree 的改动概况(非 dev / 无 worktree → null) */
  worktree?: { cwd: string; path: string; files: number; added: number; deleted: number } | null;
}> {
  const { member, userMessage, runOpts } = opts;
  const { provider, snap, signal, cwd, confirm, convId, onTeamEvent } = runOpts;
  const history = parseMemberHistory(member.history);

  // 团队进化 4:团队级预算已耗尽/被叫停 → 本次成员直接拒绝执行,不再调用 LLM。
  // (编排层 workflow_run / workflow-job 会在阶段之间再检查 teamBudgetStopReason 并停止后续阶段)
  const stopReason = teamBudgetStopReason(runOpts.teamId);
  if (stopReason) {
    try {
      runOpts.onEvent?.({ type: 'subagent', name: member.name, engine: 'team', outcome: 'budget', llmCalls: 0, tokens: 0, costUSD: 0, toolCalls: 0, durationMs: 0 });
    } catch { /* 结算事件失败不拖垮主流程 */ }
    return {
      newHistory: history,
      answer: `错误: 团队预算已耗尽,已停止(${stopReason})`,
      tokensIn: 0, tokensOut: 0, cacheRead: 0, usd: 0, worktree: null,
    };
  }

  // 超时控制。必须在结束后 removeEventListener,防止 dead listener 堆积在 parent signal 上。
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TEAM_TIMEOUT_MS);
  const onParentAbort = (): void => ac.abort();
  if (signal.aborted) ac.abort();
  else signal.addEventListener('abort', onParentAbort, { once: true });

  const memberPrompt = `# 团队成员身份\n你是 team "${member.team_id}" 中的成员 **${member.name}**(${member.role})。\n\n` +
    `# 团队领导指令\n${userMessage}\n\n` +
    `# 你的任务\n完成上述指令并用简洁中文汇报结论。不要假设其他成员的进度。`;

  // 团队进化 3:角色工具包与写权限分层(方案 B)。
  // - 角色命中角色库 → 用其 toolkit;未命中(旧式自定义职责文本)→ readonly。
  // - dev 工具包:在独立 git worktree 中可写(ctx.cwd=worktree.cwd + sandbox=workspaceWrite),改完整理 diff 给主 agent 合回;
  //   非 git 仓库 / 无 team_id 无法隔离 → 退回只读(输出改动清单与补丁),绝不在共享目录并发写。
  const roleDef = getRole(member.role, cwd);
  const toolkit = roleDef?.toolkit ?? 'readonly';
  let memberCwd = cwd;
  let writable = false;
  let worktreeEntry: MemberWorktree | null = null;
  let workspaceNote = '';
  if (toolkit === 'dev') {
    if (runOpts.teamId) {
      const wt = ensureMemberWorktree(runOpts.teamId, member.name, cwd);
      if (wt.ok) {
        worktreeEntry = wt.entry;
        memberCwd = wt.entry.cwd;
        writable = true;
        workspaceNote = `\n\n# 工作区\n你已在独立 git worktree 中工作: ${memberCwd}\n直接在此目录读写文件、执行命令;改动不会直接影响主仓库,结束后会以 diff 摘要交给主 agent,由主 agent 决定是否合回。`;
      } else {
        workspaceNote = `\n\n# 工作区说明\n无法为你隔离工作区(${wt.reason}) → 本次以只读方式工作:输出改动清单与补丁片段(文件:行号 + 改前/改后),不要尝试写文件或执行修改命令。`;
      }
    } else {
      workspaceNote = '\n\n# 工作区说明\n当前不在团队上下文中(无 team_id),无法隔离工作区 → 以只读方式输出改动清单与补丁片段。';
    }
  }

  // 真实 LLM 用量记账:从 onEvent 聚合 cost 事件(tokensIn/tokensOut 是 API 返回的真实 token,
  // 此前用 content.length 字符数冒充,口径虚高 ~3-4 倍且把输出算进输入)。
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let memberUsd = 0;
  // OPT-14: member 也是子代理 —— 同一套预算(默认 20 轮 / 20 万 token / $1)与结算事件
  const limits = resolveSubagentLimits(getSettings());
  const guard = createSubagentGuard(limits, () => ac.abort());
  const memberErrors: string[] = [];
  const memberT0 = Date.now();
  let outcome: 'done' | 'budget' | 'failed' = 'failed';
  let hitMaxTurns = false;
  const wrappedOnEvent = (e: AgentEvent): void => {
    guard.observe(e); // 记账 token/$/工具调用,超预算 → abort(不受是否有 UI 回调影响)
    if (e.type === 'error') { memberErrors.push(e.message); if (e.kind === 'maxTurns') hitMaxTurns = true; }
    else if (e.type === 'done' && e.reason === 'maxTurns') hitMaxTurns = true;
    // 用量记账与工具存证不依赖 UI 回调:workflow-job / 后台执行等没有 onTeamEvent 的路径同样要记真实 token/$。
    if (e.type === 'cost') {
      // 真实用量记账:API 返回的 token(此前 return 处用 content.length 字符数冒充,口径虚高 ~3-4 倍)
      tokensIn += e.tokensIn ?? 0;
      tokensOut += e.tokensOut ?? Math.max(0, (e.tokens ?? 0) - (e.tokensIn ?? 0));
      cacheRead += e.cacheRead ?? 0;
      memberUsd += e.usd;
    } else if (e.type === 'tool') {
      // 同步入 conv_events(考古面板可回放);失败不拖垮执行。
      try { store.appendEvent(convId, 'team', { type: 'team/tool', member: member.name, name: e.name, args: e.args.slice(0, 4000), result: e.result.slice(0, 4000), durationMs: e.durationMs }); } catch { /* 存证失败不拖垮 */ }
    }
    if (!onTeamEvent) return;
    if (e.type === 'token') onTeamEvent(member.name, { type: 'memberToken', memberName: member.name, text: e.text });
    else if (e.type === 'tool') {
      // args/result 全量透传:成员卡片可见「调了什么工具、参数、拿到什么」。
      // Full args/result passthrough — the member card shows what each member is actually doing.
      onTeamEvent(member.name, { type: 'memberTool', memberName: member.name, toolName: e.name, toolResult: e.result, toolArgs: e.args, durationMs: e.durationMs });
    }
    else if (e.type === 'cost') {
      onTeamEvent(member.name, { type: 'memberCost', memberName: member.name, usd: e.usd, tokens: e.tokens, tokensIn: e.tokensIn, tokensOut: e.tokensOut });
    }
  };

  const teamId = opts.runOpts.teamId;
  // 团队进化 5:成员协作工具。
  // - 黑板受控写 kinet_bb_write:from 强制取 ctx.memberName(不能冒充他人),黑板只追加(不能改他人内容)。
  // - 成员间提问 team_ask:宿主转发到目标成员(runMember,allowAsk=false 防嵌套递归),每次成员执行最多 3 次。
  const MAX_MEMBER_ASKS = 3;
  const allowAsk = runOpts.allowAsk !== false;
  let askUsed = 0;
  const ctxTeamAsk = (teamId && allowAsk)
    ? async ({ teamId: tid, from, to, question }: { teamId: string; from: string; to: string; question: string }): Promise<string> => {
        if (tid !== teamId) return '只能向本团队的成员提问';
        if (askUsed >= MAX_MEMBER_ASKS) {
          return `已达到本次成员执行的提问上限(${MAX_MEMBER_ASKS} 次),请基于已有信息自行完成,并在汇报中写明遗留问题。`;
        }
        const stop = teamBudgetStopReason(teamId);
        if (stop) return `团队预算已耗尽,已停止,无法提问(${stop})`;
        const target = store.loadTeamMember(teamId, to);
        if (!target) {
          const names = store.listTeamMembers(teamId).map((m) => m.name).join(', ');
          return `成员不存在: ${to}。本团队成员: ${names || '(无)'}`;
        }
        askUsed++;
        try {
          const asked = await runMember({
            member: target,
            userMessage: `# 来自成员 ${from} 的提问\n${question}\n\n请直接、简明地回答该问题(不需要重复团队总体任务);不确定就说不确定。`,
            runOpts: { ...runOpts, allowAsk: false },
          });
          // 被问成员的回答持久化进它自己的 history(后续 team_send/阶段执行可续上下文),并回填 last_*
          try {
            store.upsertTeamMember({
              ...target,
              history: JSON.stringify(asked.newHistory),
              last_message: question.slice(0, 500),
              last_result: asked.answer.slice(0, 2000),
              status: 'idle',
              updated_at: Date.now(),
            });
          } catch { /* 持久化失败不影响本次回答 */ }
          return asked.answer.trim() || `(${to} 未给出回答)`;
        } catch (e) {
          return `向 ${to} 提问失败: ${(e as Error)?.message ?? e}`;
        }
      }
    : undefined;
  // 团队进化 3:按角色工具包发放工具(dev 可写 worktree 内文件;visual 加浏览器/截图;其余只读)
  // 团队进化 5:团队上下文额外带 kinet_bb_write + team_ask(被转问成员 allowAsk=false → 不带 team_ask)
  const tools = memberTools({ teamId, toolkit, writable, ask: allowAsk });
  // 团队进化 1:role 命中角色库 → 追加该角色的专业提示词与交付物格式;自定义职责文本保持原样
  const roleAddon = rolePromptAddon(member.role, cwd);
  const collabNote = teamId
    ? '\n\n# 团队协作\n- 共享黑板(kinet_bb_read list/read 查看):可用 kinet_bb_write 以你的成员名追加笔记(note)或交付物(artifact);黑板只追加,不能改其他成员的内容。\n- 可用 team_ask(member, question) 向团队内其他成员提问(每次执行最多 3 次),对方回答会直接返回给你。\n- 不要尝试调用 dispatch/组队/合回等主 agent 专属工具。'
    : '';
  let out: ChatMsg[];
  let answer = '';
  try {
    out = await runAgentLoop({
      provider,
      tools,
      systemPrompt: SUBAGENT_PROMPT + roleAddon + workspaceNote + collabNote + (teamId ? `\n\n${getBoard(teamId)?.renderDigest() ?? ''}\n(黑板会在其他成员产出后更新,需要时用 kinet_bb_read 刷新)` : ''),
      snapshot: snap,
      userInput: memberPrompt,
      history,
      ctx: {
        cwd: memberCwd,
        confirm,
        convId,
        crossProjectMemory: opts.runOpts.crossProjectMemory,
        memberName: member.name,
        teamId,
        ...(ctxTeamAsk ? { teamAsk: ctxTeamAsk } : {}),
        // 可写成员强制 workspaceWrite:write_file/edit_file 只能落在 worktree 内;shell 也在 worktree cwd 执行
        ...(writable ? { sandbox: 'workspaceWrite' as const } : {}),
      },
      signal: ac.signal,
      // OPT-14: member 轮数显式封顶(此前不传 → 吃用户全局 0=无限)
      maxTurns: subagentMaxTurnsOpt(limits),
      // B 方案:成员也统一走 AgentLoop 的 planToolset 懒加载计划(不再固定关闭)——
      // 只读角色包工具少(低于阈值)自动全量可见;visual 等大工具包按目录折叠,成员经
      // tool_search / tool_help 启用所需工具,与主 agent / 子 agent 行为一致。
      onEvent: wrappedOnEvent,
    });
    answer = out
      .filter((m) => m.role === 'assistant' && typeof m.content === 'string')
      .map((m) => m.content)
      .join('\n')
      .trim();
    outcome = (guard.exceeded() || hitMaxTurns) ? 'budget' : (memberErrors.length && !answer ? 'failed' : 'done');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort); // 清理 parent signal listener
    try {
      opts.runOpts.onEvent?.({ type: 'subagent', name: member.name, engine: 'team', outcome, ...guard.usage(), durationMs: Date.now() - memberT0 });
    } catch { /* 结算事件失败不拖垮主流程 */ }
  }

  // 团队进化 3:dev 成员的改动以 diff 摘要附在回答尾部 → 下一阶段(reviewer)/主 agent 可见;
  // 同时把 worktree 概况随返回值带出(调用方可忽略)。主 agent 用 team_merge 合回。
  let wtInfo: { cwd: string; path: string; files: number; added: number; deleted: number } | null = null;
  if (worktreeEntry && teamId) {
    const d = diffMemberWorktree(teamId, member.name);
    wtInfo = { cwd: worktreeEntry.cwd, path: worktreeEntry.path, files: d?.files.length ?? 0, added: d?.added ?? 0, deleted: d?.deleted ?? 0 };
    const summary = memberDiffSummary(teamId, member.name);
    if (summary && answer) answer = `${answer}\n\n---\n${summary}`;
  }

  // 成功结论自动沉淀黑板(后续 member 可从 system prompt 摘要/kinet_bb_read 直接取,不再重复探查)。
  // 预算中止/被中断的空回答不算结论,不落黑板。
  if (outcome !== 'budget' && answer && !answer.startsWith('[已中断')) {
    depositToBoard({ teamId: opts.runOpts.teamId, from: member.name, role: member.role, answer });
  }

  // 团队进化 4:累加团队级运行统计(成本/token/成员执行次数)→ 编排层据此做团队预算早停、状态展示与摘要
  addTeamMemberUsage(teamId, { usd: memberUsd, tokens: tokensIn + tokensOut });
  // 团队进化 6:角色使用统计(实际执行次数)
  recordRoleRun(member.role);

  // 返回值记 real token 口径(上面 wrappedOnEvent 聚合的 API 真实用量,含缓存拆分),
  // 不再用 content.length 字符数冒充。history 侧折叠防无界膨胀:
  // member history 持久累积(SQLite TEXT 列),多轮团队协作后会撑爆下次注入 →
  // 超预算时把旧 tool 结果/截图折叠为占位(与主 AgentLoop foldOldToolResults 同思路,简化版)。
  const FOLD_KEEP = 6; // 保留最近 6 条不折叠
  const BUDGET_CHARS = 60_000; // ~15K tokens,与主循环 reactive trim 预算同量级
  let est = out.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0);
  if (est > BUDGET_CHARS) {
    for (let i = 0; i < out.length - FOLD_KEEP && est > BUDGET_CHARS; i++) {
      const m = out[i];
      if (m.role !== 'tool' || typeof m.content !== 'string') continue;
      if (m.content.startsWith('[已折叠')) continue;
      est -= m.content.length;
      m.content = `[已折叠 ${m.content.length} 字符的工具结果]`;
    }
  }
  return { newHistory: out, answer, tokensIn, tokensOut, cacheRead, usd: memberUsd, worktree: wtInfo };
}

/** member 成功回答后自动沉淀黑板(去重在 writeNote 内;失败/空回答不落) */
export function depositToBoard(opts: { teamId?: string; from: string; role: string; answer: string }): void {
  if (!opts.teamId || !opts.answer.trim() || opts.answer.startsWith('错误:')) return;
  try {
    ensureBoard(opts.teamId).writeNote(opts.from, `${opts.role || opts.from} 结论`, opts.answer.slice(0, 6000), 'artifact');
  } catch { /* 黑板失败不拖垮主流程 */ }
}

/**
 * 并行跑多个 member(broadcast 场景)。每个 member 独立 AbortController + 独立超时。
 * 返回 memberName → answer 的 Map。失败的 member answer 为错误信息。
 */
export async function runMembersParallel(opts: {
  members: store.TeamMember[];
  message: string;
  runOpts: MemberRunOpts;
}): Promise<Map<string, { answer: string; newHistory: ChatMsg[]; tokensIn: number; tokensOut: number; cacheRead: number; usd: number; error?: string }>> {
  const { members, message, runOpts } = opts;
  const results = await Promise.allSettled(
    members.map(async (m) => {
      runOpts.onTeamEvent?.(m.name, { type: 'memberStatus', memberName: m.name, status: 'running' });
      try { store.appendEvent(runOpts.convId, 'team', { type: 'team/status', member: m.name, status: 'running' }); } catch { /* 存证失败不拖垮 */ }
      try {
        const r = await runMember({ member: m, userMessage: message, runOpts });
        runOpts.onTeamEvent?.(m.name, { type: 'memberDone', memberName: m.name, answer: r.answer });
        runOpts.onTeamEvent?.(m.name, { type: 'memberStatus', memberName: m.name, status: 'done' });
        try { store.appendEvent(runOpts.convId, 'team', { type: 'team/done', member: m.name, answer: r.answer.slice(0, 4000) }); } catch { /* 存证失败不拖垮 */ }
        return { name: m.name, answer: r.answer, newHistory: r.newHistory, tokensIn: r.tokensIn, tokensOut: r.tokensOut, cacheRead: r.cacheRead, usd: r.usd };
      } catch (e) {
        const errMsg = (e as Error)?.message ?? String(e);
        runOpts.onTeamEvent?.(m.name, { type: 'memberStatus', memberName: m.name, status: 'failed' });
        try { store.appendEvent(runOpts.convId, 'team', { type: 'team/status', member: m.name, status: `failed: ${errMsg.slice(0, 500)}` }); } catch { /* 存证失败不拖垮 */ }
        // 失败时保留原有 history(不清空),避免丢失 member 累积的对话上下文
        const oldHistory = parseMemberHistory(m.history);
        return { name: m.name, answer: `错误: ${errMsg}`, newHistory: oldHistory, tokensIn: 0, tokensOut: 0, cacheRead: 0, usd: 0, error: errMsg };
      }
    }),
  );
  const map = new Map<string, { answer: string; newHistory: ChatMsg[]; tokensIn: number; tokensOut: number; cacheRead: number; usd: number; error?: string }>();
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const v = r.value;
      map.set(v.name, { answer: v.answer, newHistory: v.newHistory, tokensIn: v.tokensIn, tokensOut: v.tokensOut, cacheRead: v.cacheRead, usd: v.usd, error: v.error });
    }
  }
  return map;
}
