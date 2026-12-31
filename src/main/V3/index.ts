// V3 Engine — 自适应流水线引擎入口
//
// 架构:
//   User Input → Router(fast/std/deep) → 各路径执行 → Unified Output
//
// 三条路径:
//   Fast: 单轮 ReAct,零开销 — 简单问答、读文件、grep(轮数跟随用户设置)
//   Std:  Streaming ReAct — 修 bug、写功能(轮数跟随用户设置)
//   Deep: DAG Plan + 并行执行 + 嵌入式验证 — 跨文件重构(每步 8 轮保险丝)
//
// V3 相对 V2 的核心改进:
// 1. 自适应路由 — 60%+ 任务走零开销 Fast path
// 2. 取消独立 Judge — 省 1 次 LLM 调用
// 3. DAG 并行 — 同层无依赖步骤自动并行
// 4. 结构化 Plan — forced tool_use 替代 <plan> 标签解析
// 5. 嵌入式验证 — 写完自动 tsc/lint,结果作为 tool result 返回

import type { AgentEvent, ChatMsg, Conversation, SandboxMode } from '../../shared/types';
import { resolveEnginePolicy } from '../../shared/types';
import { currentProvider, priceUSD, type Provider } from '../glm';
import { allTools, readOnlyTools, filterDisabledTools, type ToolCtx } from '../tools';
import { getSettings, snapshot } from '../settings';
import { resolveModelCaps } from '../model-caps';
import { withExecRoute } from '../model-router';
import * as store from '../store';
import { mcp } from '../mcp';
import { pluginSystemPrompts } from '../plugins';
import { skillCatalogText } from '../skills';
import {
  baseSystemPrompt,
  cwdAnchorSection,
  providerEconomicsSection,
  personaSection,
  sourceHintSection,
  loadProjectRules,
  resolveSpawnHistory,
  SUBAGENT_PROMPT,
  type Engine,
  type EngineRunOpts,
} from '../engines';
import { runAgentLoop, compactHistory, compactWithSpill } from '../AgentLoop';
import { INTENT_LEDGER_HINT } from '../intent-ledger';

import { routeTask, isAnalysisTask } from './router';
import { executeFastPath } from './fast-path';
import { executeStdPath } from './std-path';
import { executeDeepPath } from './deep-path';
import { jobManager } from '../JobManager';
import { taskManager } from '../main-instance';
import { finalizeContext } from './streaming-executor';

// 终态事件闸门:拦截 ReAct 内层的 done,error 转 status 透出(不再静默吞)。
// V3 的终态 done 由 index.run 统一发出 — 否则 runAgentLoop 正常完成时会先发一个
// done,收尾再发一个(双发)。error 与 V2 forwardEvent 同语义:必须对用户可见,
// 否则 API 失败的 turn 会表现为「正常完成 + 空输出」。与 V2 forwardEvent /
// dag-executor 的拦截同一模式。
function terminalGate(onEvent: (e: AgentEvent) => void): (e: AgentEvent) => void {
  return (e) => {
    if (e.type === 'done') return;
    if (e.type === 'error') {
      onEvent({ type: 'status', text: `⚠️ ${e.message}` });
      return;
    }
    onEvent(e);
  };
}

export class DirectV3Engine implements Engine {
  constructor(private confirm: (cmd: string) => Promise<boolean>, private ask?: ToolCtx['ask']) {}

  readonly name = 'directV3' as const;

  async run({ conv, memoryBlock, rulesBlock, contextBlock, skillBlock, refBlock, signal, onEvent }: EngineRunOpts): Promise<void> {
    const prompt = conv.turns[conv.turns.length - 1]?.prompt ?? '';
    const base = snapshot(conv.profileId);
    const snap = withExecRoute(base, conv.model, conv.profileId);
    const provider = currentProvider(snap);

    // ── 构建 systemPrompt ──
    const goalSection = conv.goal
      ? `\n\n# 🎯 会话目标\n你当前的核心目标是:\n${conv.goal}\n请在每一步操作中都朝这个目标推进。**当你确认目标已经完成时,在回答的最末尾输出 \`[GOAL_COMPLETE]\` 标记。**`
      : '';
    const skillSection = skillBlock ? `\n\n# 当前 Skill 指令(用户通过 / 调用,请遵循)\n${skillBlock}` : '';
    // 自动加载 Skills:目录进 system;V3 各路径(fast/std/deep)都经 runAgentLoop 全工具集,可直接调 load_skill。
    const skillCatalog = getSettings().autoLoadSkills ? skillCatalogText() : null;
    const skillCatalogSection = skillCatalog
      ? `\n\n# 可用 Skills(按需加载)\n当任务与下列某项描述匹配时,必须先调用 load_skill 工具加载该 skill 再行动:\n${skillCatalog}\n`
      : '';
    const rulesSection = loadProjectRules(conv.cwd);
    // V3 分析专用定位:分析任务追加方法论段(其余任务零注入,不给编码任务添噪声)
    const analysisSection = isAnalysisTask(prompt) ? ANALYSIS_SYSTEM_SECTION : '';

    const systemPrompt =
      baseSystemPrompt +
      providerEconomicsSection(snap) +
      cwdAnchorSection(conv) +
      V3_SYSTEM_SUFFIX +
      analysisSection +
      INTENT_LEDGER_HINT +
      personaSection(conv) +
      sourceHintSection(conv) +
      goalSection +
      skillSection + skillCatalogSection +
      rulesSection +
      (rulesBlock ?? '') +
      (contextBlock ?? '') +
      pluginSystemPrompts('directV3', prompt);

    // ── 构建 ToolCtx(与 V2 完全对齐)──
    const ctx: ToolCtx = {
      cwd: conv.cwd,
      confirm: this.confirm,
      ask: this.ask, // ask_user 决策卡(与 V2 对齐)
      signal,
      convId: conv.id,
      // 当前轮 id:dag-executor 层间压缩的 spill 存证要用(V3 执行器内部拿不到 conv.turns)。
      turnId: conv.turns.length ? conv.turns[conv.turns.length - 1].id : undefined,
      crossProjectMemory: conv.crossProjectMemory === true, // 默认关;true = 全局检索
      sandbox: getSettings().sandbox,
      emit: onEvent, // todo_write 等工具 → UI 结构化事件(任务清单卡)
      spawn: async ({ prompt: sub, signal: childSignal, engine, model, scope }) => {
        // 跨引擎子任务(V3 也支持调用 claude/codex 一次性任务)
        // 统一超时保护:合并主 signal + timeout,与 V1/V2 spawn 对齐(CLI 与 Direct 子任务共用)。
        const subAc = new AbortController();
        const subTimer = setTimeout(() => subAc.abort(), 5 * 60 * 1000);
        const onParentAbort = (): void => subAc.abort();
        if (childSignal.aborted) subAc.abort();
        else childSignal.addEventListener('abort', onParentAbort, { once: true });
        try {
          if (engine === 'claudeCode' || engine === 'codex') {
            const { runCliOneShot } = await import('../engines');
            return await runCliOneShot(engine, sub, conv.cwd, subAc.signal);
          }
          // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型。LLM 传的 model 参数不再覆盖用户配置。
          // / Sub-agent model: channel config > global setting > main agent. LLM model param is ignored to prevent hallucinated model names.
          const effectiveModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
          const subSnap = effectiveModel ? { ...snap, model: effectiveModel } : snap;
          const subProvider = effectiveModel ? currentProvider(subSnap) : provider;
          // Direct sub-agent:独立 ReAct loop(只读工具)
          const scopeResolved = scope ?? { mode: 'none' as const };

          // M2-fix(v1/v2 同款):清理放 finally —— 抛错路径不再漏定时器和 parent listener。
          const { historyText } = await resolveSpawnHistory({
            scope: scopeResolved,
            parentHistory: conv.directHistory,
            provider: subProvider,
            snap: subSnap,
            signal: subAc.signal,
            onEvent,
          });
          const finalPrompt = historyText
            ? `${sub}\n\n---\n# 父会话上下文(只读参考,不要修改或依赖)\n${historyText}\n---`
            : sub;
          const out = await runAgentLoop({
            provider: subProvider,
            tools: readOnlyTools(),
            systemPrompt: SUBAGENT_PROMPT,
            snapshot: subSnap,
            userInput: finalPrompt,
            history: [],
            ctx: { cwd: conv.cwd, confirm: this.confirm, convId: conv.id, crossProjectMemory: conv.crossProjectMemory === true, sandbox: 'readOnly' as const },
            signal: subAc.signal,
            // maxTurns 不传 → AgentLoop 读用户全局设置(0 = 无限),与 V1/V2 子任务行为一致
            onEvent: (e) => {
              if (e.type === 'cost') onEvent(e);
              // 子任务 tool 事件透传成主聊天流工具步骤(带 [子任务] 前缀,可展开看 args/result)。与 V1/V2 同款。
              else if (e.type === 'tool') onEvent({ type: 'tool', name: `[子任务] ${e.name}`, args: e.args, result: e.result, durationMs: e.durationMs, outcome: e.outcome, errorKind: e.errorKind, errorSummary: e.errorSummary, images: e.images });
            },
          });
          const text = out
            .filter((m) => m.role === 'assistant' && typeof m.content === 'string')
            .map((m) => m.content)
            .join('\n')
            .trim();
          return text || '(子任务无文本输出)';
        } finally {
          clearTimeout(subTimer);
          childSignal.removeEventListener('abort', onParentAbort); // 清理 parent signal listener
        }
      },
      teamRun: async ({ teamId, memberNames, message }) => {
        const { runMember, runMembersParallel } = await import('../teams');
        const { emitTeamEvent } = await import('../team-events');

        // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型(与 V1/V2 teamRun 对齐)。
        // / Align team members with spawn's sub-agent model resolution (same as V1/V2).
        const teamModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
        const teamSnap = teamModel ? { ...snap, model: teamModel } : snap;
        const teamProvider = teamModel ? currentProvider(teamSnap) : provider;

        const runOpts = {
          provider: teamProvider, snap: teamSnap, signal,
          cwd: conv.cwd,
          confirm: this.confirm,
          convId: conv.id,
          crossProjectMemory: conv.crossProjectMemory === true, // 透传给 team member 的 recall(默认关)
          onTeamEvent: (memberName: string, ev: import('../../shared/types').TeamEvent) => {
            emitTeamEvent(teamId, ev);
          },
        };

        if (memberNames.length <= 1) {
          const name = memberNames[0];
          if (!name) return { text: '', answers: new Map() };
          const m = store.loadTeamMember(teamId, name);
          if (!m) return { text: `[${name}] (member 不存在)`, answers: new Map() };
          try {
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'running' });
            const r = await runMember({ member: m, userMessage: message, runOpts });
            store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: 'done', updated_at: Date.now() / 1000 });
            // 计价改用 runMember 逐次累加的真实 usd(子模型/缓存差异已含)
            onEvent({ type: 'cost', usd: r.usd, tokens: r.tokensIn + r.tokensOut, tokensIn: r.tokensIn, tokensOut: r.tokensOut, cacheRead: r.cacheRead || undefined, source: `team:${name}` });
            emitTeamEvent(teamId, { type: 'memberDone', memberName: name, answer: r.answer });
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'done' });
            return { text: `### ${m.name} (${m.role})\n${r.answer || '(无回答)'}\n`, answers: new Map([[name, r.answer]]) };
          } catch (e) {
            store.upsertTeamMember({ ...m, last_message: message, last_result: `错误: ${(e as Error)?.message}`, status: 'failed', updated_at: Date.now() / 1000 });
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'failed' });
            return { text: `### ${m.name}\n错误: ${(e as Error)?.message}\n`, answers: new Map([[name, `错误: ${(e as Error)?.message}`]]) };
          }
        }

        // 多 member broadcast:并行
        const members = memberNames.map(n => store.loadTeamMember(teamId, n)).filter((m): m is NonNullable<typeof m> => m !== null);
        const results = await runMembersParallel({ members, message, runOpts });
        const parts: string[] = [];
        const answers = new Map<string, string>();
        let totalUsd = 0;
        let totalTokens = 0;
        for (const m of members) {
          const r = results.get(m.name);
          if (!r) { parts.push(`### ${m.name}\n(无结果)\n`); continue; }
          store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: r.error ? 'failed' : 'done', updated_at: Date.now() / 1000 });
          totalUsd += r.usd; // runMember 逐次累加的真实 usd(子模型/缓存差异已含)
          totalTokens += r.tokensIn + r.tokensOut;
          parts.push(`### ${m.name} (${m.role})\n${r.answer || '(无回答)'}\n`);
          answers.set(m.name, r.answer);
        }
        if (totalUsd > 0) onEvent({ type: 'cost', usd: totalUsd, tokens: totalTokens });
        return { text: parts.join('\n'), answers };
      },
    };

    // ── 上下文策略 ──
    const policy = resolveEnginePolicy('directV3', conv.contextMode, getSettings().v2ModelWindow, getSettings().v2BudgetRatio, getSettings().hifiContextBudget, resolveModelCaps(snap.model, getSettings()));

    // ── 工具集 ──
    // 工具开关:设置页关掉的工具(含 MCP 工具)在此统一移除
    const tools = filterDisabledTools([...allTools(), ...(await mcp.directTools(2000))]);

    // ── 构建 user input ──
    const refSection = refBlock ?? '';
    const crossCtx = conv.crossEngineContext;
    if (crossCtx) conv.crossEngineContext = null;
    const userInput = [prompt, refSection || null, crossCtx || null].filter(Boolean).join('\n\n');

    if (!prompt.trim()) {
      onEvent({ type: 'error', message: '(空输入)' });
      return;
    }

    // ── 路由分类 ──
    const route = routeTask(prompt, conv.directHistory, { hasGoal: !!conv.goal });
    const skillTag = skillBlock ? `📦 ${prompt.match(/^\/([\w-]+)/)?.[1] ?? 'skill'} | ` : '';
    const analysisMode = isAnalysisTask(prompt);
    onEvent({ type: 'status', text: `${skillTag}🧭 v3: 路由 → ${route.toUpperCase()}${analysisMode ? ' · 📊 分析模式' : ''}` });

    // ── 执行 ──
    let updatedHistory: ChatMsg[] = conv.directHistory;

    try {
      if (route === 'fast') {
        updatedHistory = await executeFastPath({
          provider, tools, systemPrompt, memoryBlock, snapshot: snap,
          userInput, history: conv.directHistory, ctx, signal, policy,
          // 终态事件归 index 统一发:拦截 ReAct 内部的 done/error,防止双发
          // (双发会让 extractMemories 跑两次、notifyDone 触发两次、maxTurns
          // 截断时 error 语义被后续 done 覆盖 — 任务明明失败却显示成功)。
          onEvent: terminalGate(onEvent),
        });
      } else if (route === 'std') {
        updatedHistory = await executeStdPath({
          provider, tools, systemPrompt, memoryBlock, snapshot: snap,
          userInput, history: conv.directHistory, ctx, signal, policy,
          onEvent: terminalGate(onEvent),
        });
      } else if (getSettings().v3DeepBackground) {
        // ── deep 后台 Job 化(M2):提交 JobManager 后立即结束本轮 turn,会话解锁。
        // 执行语义不变:worker 里跑同一个 executeDeepPath(含规划失败退化 std)。
        // / M2: offload deep path to a background job — the session unlocks immediately.
        const jobId = submitDeepJob({
          conv, provider, tools, systemPrompt, memoryBlock, snap, userInput, ctx, policy,
        });
        if (jobId) {
          onEvent({ type: 'status', text: `🚀 v3: 任务复杂度判定为 DEEP,已转入后台执行(Job ${jobId.slice(0, 8)})。完成后结果自动回贴本会话,期间可继续对话。` });
          onEvent({ type: 'done' });
          return;
        }
        // 提交失败(payload 超限等)→ 回退同步执行
        updatedHistory = await executeDeepPath({
          provider, tools, systemPrompt, memoryBlock, snapshot: snap,
          userInput, history: conv.directHistory, ctx, signal, policy,
          onEvent: terminalGate(onEvent),
        });
      } else {
        updatedHistory = await executeDeepPath({
          provider, tools, systemPrompt, memoryBlock, snapshot: snap,
          userInput, history: conv.directHistory, ctx, signal, policy,
          onEvent: terminalGate(onEvent),
        });
      }
    } catch (e) {
      const errMsg = (e as Error)?.message ?? String(e);
      // M4-note: V3 无 checkpoint 体系(不存任何非 final checkpoint),
      // 因此异常/abort 路径只回写 directHistory 即可,不存在 V2 那种
      // "残留非 final checkpoint → 误触发 crash recovery"问题。
      // 若未来给 V3 加 checkpoint,此处必须同步补存 final。
      if (signal.aborted) {
        conv.directHistory = updatedHistory;
        onEvent({ type: 'done' });
        return;
      }
      // 保留首条 error 的原始信息(不再被 done 覆盖语义);done 仅用于
      // 恢复会话状态 — applyEvent(error) 已把 t.error/done/status 落好,
      // 这里的 done 只是把 status 拉回 ready(error 分支同样会设,保险)。
      onEvent({ type: 'error', message: `v3 引擎出错: ${errMsg}` });
      conv.directHistory = updatedHistory;
      return;
    }

    if (signal.aborted) {
      conv.directHistory = updatedHistory;
      onEvent({ type: 'done' });
      return;
    }

    // ── 最终上下文压缩(compaction seam:spill 存证在 AgentLoop.compactWithSpill 归一)──
    try {
      const compacted = await compactWithSpill(updatedHistory, () =>
        finalizeContext(updatedHistory, policy, provider, snap, signal, onEvent, conv.id),
      { convId: conv.id, turnId: conv.turns.length ? conv.turns[conv.turns.length - 1].id : undefined });
      conv.directHistory = compacted;
    } catch {
      conv.directHistory = updatedHistory;
    }

    onEvent({ type: 'done' });
  }
}

// V3 系统提示后缀(比 V2 简洁 — 不需要 <plan> 标签说明)
const V3_SYSTEM_SUFFIX = `

# 你是 Kaios v3 引擎 — 自适应流水线
系统会根据任务复杂度自动选择执行策略:
- **简单任务**(问答、读文件):直接用工具执行,快速响应
- **中等任务**(修 bug、写功能):多轮工具调用,自动验证
- **复杂任务**(跨文件重构):系统会提示你提交结构化规划

## 工作原则
1. 该用工具就果断用,不要只给步骤
2. 写完代码后主动用 shell 运行验证命令(tsc/lint/test)
3. 遇到报错要追踪根因,不要只修表象
4. 简洁高效,少说废话多写代码
`;

// 分析任务专用方法论段 —— 仅在 isAnalysisTask() 命中时注入。
// 目标:补齐 Direct 引擎在分析场景与"薄脚手架"的差距 —— 证据保真靠模型自己
// 落盘中间产物(对抗上下文截断),结论可溯源,计算交给工具不心算。
const ANALYSIS_SYSTEM_SECTION = `

# 📊 分析任务工作法(本任务已被识别为数据分析)

1. **先看结构再下结论**:读任何数据前,先摸清 schema(列名/类型/行数/时间范围),再抽样看 5-10 行。
2. **计算交给工具**:统计、聚合、交叉表用 python/pandas 或 sqlite 跑,不要在脑内心算;**关键数字必须来自命令/工具输出**。
3. **中间结果落盘**:多步分析的中间产物写到当前工作目录 \`_analysis/\` 下(如 \`_analysis/step1_概览.json\`、\`_analysis/step2_明细.csv\`),后续步骤用 read_file 读回 —— **不要依赖对话记忆**,长对话的早期内容会被截断。
4. **结论必须可溯源**:每个结论注明来源(哪个文件/哪次查询/哪个数字);证据不足就写"证据不足",不要推测填充。
5. **交叉验证**:重要数字用第二种方法复核一遍(如 pandas 算一次、SQL 再核一次),不一致要查明原因。
6. **最终输出**:结论先行(1-3 句),然后支撑数据(表格/要点),最后附方法说明与局限。中文,克制形容词。
`;


// ── deep 后台 Job 提交(M2)──
// 把 executeDeepPath 的全部输入打包进 worker 闭包。ctx 浅拷贝换 signal:
// 引擎层的 conv signal 在本轮 done 后失效,job 必须用自己的 AbortController。
// ctx.emit / confirm 等其余依赖与同步路径完全一致(job 事件经 JobManager 桥接回会话流)。
function submitDeepJob(args: {
  conv: Conversation;
  provider: Provider;
  tools: ReturnType<typeof allTools>;
  systemPrompt: string;
  memoryBlock?: string;
  snap: ReturnType<typeof snapshot>;
  userInput: string;
  ctx: ToolCtx;
  policy: ReturnType<typeof resolveEnginePolicy>;
}): string | null {
  const { conv, provider, tools, systemPrompt, memoryBlock, snap, userInput, ctx, policy } = args;
  const title = (conv.turns[conv.turns.length - 1]?.prompt ?? 'deep 任务').slice(0, 60);
  const historySnapshot = [...conv.directHistory];
  const turnId = conv.turns.length ? conv.turns[conv.turns.length - 1].id : null;
  const submit = jobManager().submit({
    convId: conv.id,
    turnId,
    kind: 'v3-deep',
    title,
    payload: { model: snap.model, cwd: conv.cwd }, // 摘要信息(面板展示);断点恢复靠 checkpoint 列,真输入在闭包内
    worker: async ({ signal, onEvent, checkpointSink, initialCheckpoint }) => {
      const jobCtx: ToolCtx = { ...ctx, signal };
      try {
        const updatedHistory = await executeDeepPath({
          provider, tools, systemPrompt, memoryBlock, snapshot: snap,
          userInput, history: historySnapshot, ctx: jobCtx, signal, policy,
          onEvent,
          // M3: 断点续跑 —— kill/失败后 resume 时跳过已完成节点
          initialCheckpoint: initialCheckpoint as import('./dag-executor').DAGCheckpoint | undefined,
          onCheckpoint: checkpointSink as (cp: import('./dag-executor').DAGCheckpoint) => void,
        });
        // 用户可见答案 = updatedHistory 里最后一条有正文的 assistant 消息(deep 收尾汇总)
        let answer = '';
        for (let i = updatedHistory.length - 1; i >= 0; i--) {
          const m = updatedHistory[i];
          if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) { answer = m.content; break; }
        }
        if (!answer) answer = '(deep 任务完成,但未产出文本汇总 — 详细产出见各节点状态)';
        taskManager.appendJobResult(conv.id, { title, answer, updatedHistory, ok: !signal.aborted });
        return { result: { answer } };
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        taskManager.appendJobResult(conv.id, { title, answer: `后台 deep 任务失败: ${msg}`, updatedHistory: null, ok: false });
        throw e; // JobManager 记 failed
      }
    },
  });
  return submit.ok ? submit.id : null;
}
