// workflow-job — workflow_run 后台 Job 化(P0-3):多阶段编排从 turn 内联搬到 jobs 表持久化。
// workflow as persistent job (P0-3): multi-stage pipeline survives conversation switch & app restart.
//
// 设计(复用既有基建,不造新轮):
// - JobManager(jobs 表 + checkpoint 列 + worker 池) — v3-deep 同款生命周期
// - WorkflowState(shared/types)整表推进,每阶段完成 checkpointSink(重启后可续跑)
// - member 执行复用 teams.runMember(member history 持久化/TeamEvent/cost 记账全继承)
// - resume 语义:重建 worker 需要的 provider/tools/ctx 由 engines 层的 workerFactory 注册表提供
//   (worker 是闭包,重启后 DB 里的 checkpoint 无闭包可跑 —— factory 按 convId 重建执行环境)
//
// 纯函数拆出(topoOrder/validateStages/…)便于无 LLM 单测;submitWorkflowJob 是 IO 壳。

import path from 'node:path';
import type { ToolCtx } from './tools';
import type { WorkflowState } from '../shared/types';
import type { MemberRunOpts } from './teams';
import { runMembersParallel } from './teams';
import {
  normalizeReview, collectReviewVerdicts, reviewDecision, buildRevisionPrompt, buildReReviewPrompt,
  type StageReview,
} from './team-review';
import {
  getTeamMeta, getTeamStats, teamBudgetStopReason, addTeamReviewRound, setTeamDeliverableCount,
} from './team-meta';
import { collectTeamDeliverables, formatDeliverablesSummary } from './team-deliverables';
import { teamWorktreesSummary } from './team-worktree';
import { buildStageHandoff } from './team-handoff';

/** workflow 执行所需环境(engines.ts 的 workflowJobFactory 注册/提供) */
export interface WorkflowJobEnv {
  runOpts: MemberRunOpts;
}

/** 已完成阶段 + 各阶段产出(重启后从此续跑) */
export interface WorkflowCheckpoint {
  workflowId: string;
  title: string;
  /** stages[i].label → 该阶段每成员的回答(workflowId 冗余防错挂) */
  doneStages: Array<{ label: string; answers: Record<string, string> }>;
}

// ── 纯函数:阶段图校验 / 拓扑分层 / prompt 组装 / 结果归并 / 重试计划 ──

export interface StageDef {
  label: string;
  members: Array<{ name: string; prompt: string }>;
  /** 依赖的阶段 label 列表;空 = 与上一阶段串行相接(默认)。显式给出则按 DAG 编排。 */
  depends_on?: string[];
  /** true = 与其他无依赖阶段并行跑(需要显式声明,防误烧 token) */
  parallel?: boolean;
  /** 团队进化 4:评审打回配置(reviewer 输出 CHANGES_REQUESTED → authors 修订 → 复审,最多 maxRounds 轮) */
  review?: StageReview;
}

const MAX_STAGE_MEMBERS = 8;

/** 阶段定义校验:label/members/依赖引用/环检测。返回 {error} 或 {stages(规范化后)} */
export function validateStages(
  stages: StageDef[],
  teamId: string,
): { error: string } | { error?: undefined; stages: StageDef[] } {
  if (!stages.length) return { error: '工作流至少需要一个阶段' };
  const byLabel = new Map<string, StageDef>();
  for (const s of stages) {
    const label = String(s.label ?? '').trim();
    if (!label) return { error: '每个阶段必须有 label' };
    if (byLabel.has(label)) return { error: `阶段 label 重复: ${label}` };
    if (!s.members?.length) return { error: `阶段「${label}」没有成员` };
    if (s.members.length > MAX_STAGE_MEMBERS) return { error: `阶段「${label}」成员过多(上限 ${MAX_STAGE_MEMBERS})` };
    for (const m of s.members) {
      if (!m.name?.trim() || !m.prompt?.trim()) return { error: `阶段「${label}」的每个成员必须有 name 和 prompt` };
    }
    // 团队进化 4:review 配置结构校验(成员是否存在由工具层对照 roster 校验)
    if (s.review) {
      if (!Array.isArray(s.review.authors) || s.review.authors.filter((x) => typeof x === 'string' && x.trim()).length === 0) {
        return { error: `阶段「${label}」的 review 需要 authors(需要修订的成员名数组)` };
      }
      if (s.review.maxRounds !== undefined && (!Number.isFinite(Number(s.review.maxRounds)) || Number(s.review.maxRounds) < 0)) {
        return { error: `阶段「${label}」的 review.maxRounds 必须是非负数字` };
      }
    }
    byLabel.set(label, s);
  }
  // 依赖引用校验:只能引用【更早】出现的阶段(串行语义下未来阶段尚未定义,不猜意图)
  for (const s of stages) {
    for (const dep of s.depends_on ?? []) {
      if (!byLabel.has(dep)) return { error: `阶段「${s.label}」依赖不存在的阶段: ${dep}` };
      if (dep === s.label) return { error: `阶段「${s.label}」依赖自身` };
      if (stages.findIndex((x) => x.label === dep) > stages.findIndex((x) => x.label === s.label)) {
        return { error: `阶段「${s.label}」依赖了未来的阶段「${dep}」(依赖必须更早出现)` };
      }
    }
  }
  // 环检测(依赖只指向更早阶段时结构上不可能成环;显式 parallel 图仍防一手)
  const WHITE = 0, GREY = 1, BLACK = 2;
  const color = new Map<string, number>();
  const visit = (label: string): string | null => {
    color.set(label, GREY);
    const s = byLabel.get(label);
    for (const dep of s?.depends_on ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GREY) return dep;
      if (c === WHITE) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    color.set(label, BLACK);
    return null;
  };
  for (const s of stages) {
    if ((color.get(s.label) ?? WHITE) === WHITE) {
      const cyc = visit(s.label);
      if (cyc) return { error: `阶段依赖成环(经 ${cyc}),请检查 depends_on` };
    }
  }
  void teamId; // 预留:阶段数上限按 team 等级区分
  return { stages };
}

/**
 * 拓扑分层:返回 level 数组,同层可并行,层间串行。
 * 默认依赖(未写 depends_on)= 依赖紧邻上一阶段(label 顺序);成环 throws。
 */
export function topoOrder(stages: StageDef[]): string[][] {
  // 规范化默认依赖:无 depends_on 字段的阶段 → 依赖前一个阶段(首个阶段无依赖)
  const norm = stages.map((s, i) => ({
    label: s.label,
    deps: s.depends_on ? [...s.depends_on] : i > 0 ? [stages[i - 1].label] : [],
  }));
  const level = new Map<string, number>();
  const depth = (label: string, seen: Set<string>): number => {
    if (seen.has(label)) throw new Error(`阶段依赖成环(经 ${label})`);
    if (level.has(label)) return level.get(label)!;
    seen.add(label);
    const s = norm.find((n) => n.label === label)!;
    const d = s.deps.length ? Math.max(...s.deps.map((d2) => depth(d2, seen))) + 1 : 0;
    level.set(label, d);
    return d;
  };
  for (const n of norm) depth(n.label, new Set());
  const layers: string[][] = [];
  for (const [label, d] of [...level.entries()].sort((a, b) => a[1] - b[1])) {
    (layers[d] ??= []).push(label);
  }
  return layers;
}

/** 组装某阶段某成员的最终 prompt(上一阶段汇总 + 分工 + 本阶段任务) */
export function buildStagePrompt(
  stagePrompt: string,
  prevAnswers: Map<string, string>,
  members: Array<{ name: string; prompt: string }>,
): string {
  const digest = [...prevAnswers.entries()]
    .map(([n, a]) => `### ${n}\n${a}`)
    .join('\n');
  const roles = members.map((m) => `- ${m.name}: ${m.prompt}`).join('\n');
  return [
    prevAnswers.size ? `# 上一阶段产出(供参考/批判/接力)\n${digest}\n` : '',
    `# 本阶段任务\n${stagePrompt}`,
    `# 本阶段分工\n${roles}`,
  ].filter(Boolean).join('\n');
}

/** 归并一个阶段的结果:缺失/空 → failed(不掩盖) */
export function mergeStageResults(
  members: Array<{ name: string; prompt: string }>,
  answers: Map<string, string>,
): Record<string, 'done' | 'failed'> {
  const out: Record<string, 'done' | 'failed'> = {};
  for (const m of members) out[m.name] = answers.get(m.name)?.trim() ? 'done' : 'failed';
  return out;
}

/**
 * 重试计划:返回本阶段需要重跑的失败成员名;超过 retryLimit → null(整阶段放弃)。
 * @param memberStatus 当前阶段各成员状态
 * @param allNames 全部成员名
 * @param retried 该成员已重试次数(简单起见:全阶段共享一个计数,首次实现够用)
 * @param retryLimit 上限
 */
export function nextRetryPlan(
  memberStatus: Record<string, string>,
  allNames: string[],
  retried: number,
  retryLimit: number,
): string[] | null {
  if (retried >= retryLimit) return null;
  return allNames.filter((n) => memberStatus[n] === 'failed');
}

/** 断点续跑:跳过 checkpoint 里已完成的阶段(返回原列表,由调用方按 label 过滤) */
export function skippedDoneStages(doneLabels: string[]): string[] {
  return doneLabels.slice();
}

// ── IO 壳:JobManager 提交 / 工厂注册 / 断点续跑 ──

/**
 * workflow 执行环境注册表:engines 层在 conv run() 时注册(turn 存活期间有效)。
 * key = convId。旧 conv 的 env 不主动清理(provider/snapshot 轻量引用,进程级量级可忽略);
 * 真正的重建正确性由 worker 内 signal 覆写保证(job signal 永远盖过注册时的 conv signal)。
 */
const envRegistry = new Map<string, WorkflowJobEnv>();
export function setWorkflowJobFactory(convId: string, env: WorkflowJobEnv | null): void {
  if (env) envRegistry.set(convId, env);
  else envRegistry.delete(convId);
}
/** 兼容旧签名:按 convId 查环境(engines 注册表) */
export function getWorkflowEnv(convId: string): WorkflowJobEnv | undefined {
  return envRegistry.get(convId);
}

export interface SubmitWorkflowOpts {
  convId: string;
  teamId: string;
  title: string;
  stages: StageDef[];
}

/** job payload:完整阶段定义持久化(重启后 rewire 重建 worker 全靠它,不能只存 label) */
export interface WorkflowJobPayload {
  teamId: string;
  title: string;
  stages: StageDef[];
}

/** hydrate 用:payload 是否含完整 stages(可 rewire 重跑) */
export function isWorkflowPayload(payload: unknown): boolean {
  if (typeof payload !== 'string') return false;
  try {
    const p = JSON.parse(payload) as WorkflowJobPayload;
    return typeof p.teamId === 'string' && typeof p.title === 'string' && Array.isArray(p.stages) && p.stages.length > 0;
  } catch { return false; }
}

/**
 * 纯执行体:submit 与 rewire(断点续跑)共用。env 由调用方提供(运行中 conv 直接取注册表,重启后按需重建)。
 * worker 内 signal 用 job 自己的 AbortController,注册时的 conv signal 会被这里覆写。
 */
export async function runWorkflowWorker(
  payload: WorkflowJobPayload,
  env: WorkflowJobEnv,
  jobEnv: { signal: AbortSignal; checkpointSink: (snapshot: unknown) => void; onEvent: (ev: { type: string; [k: string]: unknown }) => void; initialCheckpoint: unknown },
): Promise<{ result: { text: string }; checkpoint?: unknown }> {

  const { runMembersParallel } = await import('./teams');
  // 团队进化 3:后台 job 也按团队成员的持久化角色运行(此前 role 写死 '' → 角色工具包/提示词全部失效)
  const storeMod = await import('./store');
  const memberOf = (name: string) => {
    const saved = storeMod.loadTeamMember(payload.teamId, name);
    return saved
      ? { ...saved, history: '[]' }
      : { team_id: payload.teamId, member_id: name, name, role: '', history: '[]', last_message: null, last_result: null, status: 'idle', created_at: 0, updated_at: 0 };
  };
  const roleOf = (name: string): string => storeMod.loadTeamMember(payload.teamId, name)?.role ?? '';
  const opts = { teamId: payload.teamId, title: payload.title };
  const stages = payload.stages;
  const runOpts = env.runOpts;
  const { signal, onEvent, checkpointSink, initialCheckpoint } = jobEnv;
  const cp = initialCheckpoint as WorkflowCheckpoint | undefined;
  // 防错挂:checkpoint 与本次提交的 team/title 不一致 → 丢弃旧断点从头跑
  const done: WorkflowCheckpoint['doneStages'] =
    cp && cp.workflowId === opts.teamId && cp.title === opts.title ? cp.doneStages.slice() : [];
  const meta = getTeamMeta(opts.teamId);

  // WorkflowState 只做 UI 展示(实时卡);持久化断点独立走 checkpoint 列
  const state: WorkflowState = {
    workflowId: opts.teamId, title: opts.title,
    stages: stages.map((s, i) => ({
      label: s.label,
      status: (i < done.length ? 'done' : i === done.length ? 'running' : 'pending') as 'pending' | 'running' | 'done' | 'failed',
      members: s.members.map((m) => ({ name: m.name, role: roleOf(m.name), status: 'pending' as const })),
    })),
    activeStage: Math.min(done.length, stages.length - 1),
    status: 'running',
    usd: 0,
    ...(meta ? { domain: meta.domain, template: meta.template, budgetUsd: meta.budget.maxUsd } : {}),
  };
  // 团队进化 4:团队卡实时带成本/评审轮次/交付物数(来自 team-meta 运行统计)
  const syncStats = (): void => {
    const st = getTeamStats(opts.teamId);
    state.usd = Number(st.usd.toFixed(6));
    state.reviewRounds = st.reviewRounds;
    state.deliverables = st.deliverables;
  };
  const emitState = (): void => { syncStats(); onEvent({ type: 'workflow', state: JSON.parse(JSON.stringify(state)) }); };
  const jobStartedAt = Date.now();
  const layers = topoOrder(stages);
  const answersByLabel = new Map<string, Record<string, string>>();
  for (const d of done) answersByLabel.set(d.label, d.answers);

  // 团队进化 4:团队级预算耗尽 → 停止后续阶段(编排层早停;成员 runMember 内也会拒绝执行)
  let stoppedReason: string | null = null;
  outer: for (const layer of layers) {
    // 跳过已完成阶段(断点续跑)
    const todo = layer.filter((l) => !answersByLabel.has(l));
    if (!todo.length) continue;
    if (signal.aborted) throw new Error('已取消');
    for (const label of todo) {
      const budgetStop = teamBudgetStopReason(opts.teamId);
      if (budgetStop) {
        stoppedReason = budgetStop;
        const bi = stages.findIndex((s) => s.label === label);
        state.activeStage = bi;
        state.stages[bi].status = 'failed';
        onEvent({ type: 'status', note: `[workflow] 团队预算耗尽,停止后续阶段: ${budgetStop}` });
        emitState();
        break outer;
      }
      const stage = stages.find((s) => s.label === label)!;
      state.activeStage = stages.findIndex((s) => s.label === label);
      const stState = state.stages[state.activeStage];
      stState.status = 'running';
      emitState();
      onEvent({ type: 'status', note: `[workflow] 阶段:${stage.label}` });

      // 依赖阶段的产出汇总注入(有显式依赖用依赖的;否则用紧邻上一完成阶段)
      const depLabels = stage.depends_on?.length
        ? stage.depends_on
        : layers[layers.findIndex((l) => l.includes(label)) - 1] ?? [];
      const prev = new Map<string, string>();
      for (const dl of depLabels) {
        for (const [n, a] of Object.entries(answersByLabel.get(dl) ?? {})) prev.set(`${dl}/${n}`, a);
      }
      // 团队进化 5:跨阶段结构化交接(成员产出含角色/状态 + 黑板交付物序号),与 workflow_run 口径一致
      const handoffText = depLabels.map((dl) => buildStageHandoff({
        teamId: payload.teamId,
        stageLabel: dl,
        members: (stages.find((s) => s.label === dl)?.members ?? []).map((m) => {
          const a = answersByLabel.get(dl)?.[m.name];
          return { name: m.name, role: roleOf(m.name), status: a ? ('done' as const) : ('failed' as const), answer: a };
        }),
        nextMembers: stage.members.map((m) => m.name),
      })).filter(Boolean).join('\n\n');
      const baseMessage = buildStagePrompt(stage.members.map((m) => m.prompt).join('\n---\n'), prev, stage.members) +
        (handoffText ? `\n\n${handoffText}` : '');

      // job 信号 → runOpts.signal 桥接(kill job = abort 所有 member)
      const res = await runMembersParallel({
        members: stage.members.map((m) => memberOf(m.name)),
        message: baseMessage,
        runOpts: { ...runOpts, signal },
      });

      const answers: Record<string, string> = {};
      for (const m of stage.members) answers[m.name] = res.get(m.name)?.answer ?? '';
      // 黑板沉淀已由 runMember 内部 depositToBoard 完成(此处不重复写,防双份 note)
      const statuses = mergeStageResults(stage.members, new Map(Object.entries(answers)));

      // 阶段内失败成员重试一轮(只重跑失败者;超限放弃整阶段,不中止全局)
      const failedNames = Object.entries(statuses).filter(([, s]) => s === 'failed').map(([n]) => n);
      if (failedNames.length) {
        const plan = nextRetryPlan(statuses, stage.members.map((m) => m.name), 0, 1);
        if (plan?.length) {
          onEvent({ type: 'status', note: `[workflow] 阶段「${stage.label}」重试失败成员: ${plan.join(',')}` });
          const res2 = await runMembersParallel({
            members: stage.members.filter((m) => plan.includes(m.name)).map((m) => memberOf(m.name)),
            message: baseMessage + '\n\n(上一次执行失败,请重试并力求完成)',
            runOpts: { ...runOpts, signal },
          });
          for (const n of plan) {
            const a2 = res2.get(n);
            if (a2?.answer?.trim()) { answers[n] = a2.answer; statuses[n] = 'done'; }
          }
        }
      }

      // 团队进化 4:评审打回循环 —— reviewer 输出 VERDICT: CHANGES_REQUESTED → 评审意见回灌 authors 修订 → reviewers 复审,
      // 最多 maxRounds 轮;轮次用尽仍未通过 → 阶段 failed(评审未通过)。
      const rv = normalizeReview(stage.review, stage.members.map((m) => m.name));
      let reviewRounds = 0;
      let reviewOutcome: 'pass' | 'exhausted' | undefined;
      if (rv) {
        const getAns = (n: string): string | undefined => answers[n];
        let verdicts = collectReviewVerdicts(rv.reviewers, getAns);
        let decision = reviewDecision({ changes: verdicts.changes, revisedRounds: 0, maxRounds: rv.maxRounds });
        while (decision === 'revise') {
          reviewRounds++;
          addTeamReviewRound(opts.teamId);
          onEvent({ type: 'status', note: `[workflow] 阶段「${stage.label}」评审打回(第 ${reviewRounds} 轮),作者修订: ${rv.authors.join(',')}` });
          const revRes = await runMembersParallel({
            members: rv.authors.map((n) => memberOf(n)),
            message: buildRevisionPrompt({ round: reviewRounds, comments: verdicts.changes }),
            runOpts: { ...runOpts, signal },
          });
          for (const n of rv.authors) {
            const a = revRes.get(n)?.answer?.trim();
            if (a) { answers[n] = a; statuses[n] = 'done'; }
          }
          const reRes = await runMembersParallel({
            members: rv.reviewers.map((n) => memberOf(n)),
            message: buildReReviewPrompt({ round: reviewRounds, revised: rv.authors.map((n) => ({ name: n, answer: (answers[n] ?? '').slice(0, 1200) })) }),
            runOpts: { ...runOpts, signal },
          });
          for (const n of rv.reviewers) {
            const a = reRes.get(n)?.answer?.trim();
            if (a) { answers[n] = a; statuses[n] = 'done'; }
          }
          verdicts = collectReviewVerdicts(rv.reviewers, getAns);
          decision = reviewDecision({ changes: verdicts.changes, revisedRounds: reviewRounds, maxRounds: rv.maxRounds });
        }
        reviewOutcome = decision === 'exhausted' ? 'exhausted' : 'pass';
        // 作者修订后的版本回写它最早出现的前序阶段(最终汇总里"实现"阶段展示修订后内容)
        for (const n of rv.authors) {
          if (!answers[n]) continue;
          for (let pi = 0; pi < stages.length; pi++) {
            const prevStage = stages[pi];
            if (prevStage.label === label) break;
            if (answersByLabel.has(prevStage.label) && prevStage.members.some((m) => m.name === n)) {
              answersByLabel.get(prevStage.label)![n] = answers[n];
              const pm = state.stages[pi]?.members.find((m) => m.name === n);
              if (pm) pm.summary = answers[n].slice(0, 300);
              break;
            }
          }
        }
      }

      stState.members = stage.members.map((m) => ({
        name: m.name, role: roleOf(m.name),
        status: (statuses[m.name] ?? 'failed') as 'done' | 'failed',
        summary: (answers[m.name] ?? '').slice(0, 300),
      }));
      if (reviewRounds > 0) stState.reviewRounds = reviewRounds;
      if (reviewOutcome) stState.reviewStatus = reviewOutcome;
      stState.status = reviewOutcome === 'exhausted'
        ? 'failed'
        : (Object.values(statuses).every((s) => s === 'done') ? 'done' : 'failed');
      emitState();
      answersByLabel.set(label, answers);
      // 每阶段完成即落 checkpoint(整体覆写;crash 后 resume 跳过已完成阶段)
      checkpointSink({
        workflowId: opts.teamId, title: opts.title,
        doneStages: [...answersByLabel.entries()].map(([l, a]) => ({ label: l, answers: a })),
      } satisfies WorkflowCheckpoint);
    }
  }

  state.status = stoppedReason || state.stages.some((s) => s.status === 'failed') ? 'failed' : 'done';
  if (stoppedReason) state.stoppedReason = stoppedReason;
  // 团队进化 4:交付物统一收集(黑板 artifacts → 落盘 <cwd>/.kinetaios/deliverables/team-xxx/)
  const deliv = collectTeamDeliverables(opts.teamId, { cwd: runOpts.cwd, write: true });
  setTeamDeliverableCount(opts.teamId, deliv.items.length);
  emitState();
  // 团队进化 6:团队级 OTLP(team.run span + kinetaios.team.* 指标);best-effort,失败不影响 job 结果
  try {
    const stOtlp = getTeamStats(opts.teamId);
    const { exportTeamOtlp } = await import('./otlp');
    void exportTeamOtlp({
      teamId: opts.teamId,
      ...(meta ? { template: meta.template, domain: meta.domain } : {}),
      members: storeMod.listTeamMembers(opts.teamId).length,
      stages: stages.length,
      status: state.status,
      usd: stOtlp.usd,
      tokens: stOtlp.tokens,
      memberRuns: stOtlp.memberRuns,
      reviewRounds: stOtlp.reviewRounds,
      deliverables: stOtlp.deliverables,
      startedAt: jobStartedAt,
      endedAt: Date.now(),
      ...(stoppedReason ? { stoppedReason } : {}),
    }).catch(() => {});
  } catch { /* 可观测失败不拖垮工作流 */ }
  // 汇总输出(与 tools.ts 同步版同格式:阶段产出 + 团队执行摘要)
  return {
    result: {
      text: buildWorkflowSummaryText({
        teamId: opts.teamId,
        title: opts.title,
        stages,
        answersByLabel,
        stoppedReason,
        cwd: runOpts.cwd,
        deliverables: deliv,
      }),
    },
  };
}

export interface WorkflowSummaryArgs {
  teamId: string;
  title: string;
  stages: Array<{ label: string; members: Array<{ name: string }> }>;
  answersByLabel: Map<string, Record<string, string>>;
  stoppedReason?: string | null;
  cwd: string;
  deliverables: ReturnType<typeof collectTeamDeliverables>;
}

/**
 * workflow 收尾文本(同步 workflow_run 与后台 workflow-job 共用):
 * 阶段产出全文 + 团队执行摘要(模板/成本/预算/评审打回/待合回改动/交付物清单)。
 */
export function buildWorkflowSummaryText(args: WorkflowSummaryArgs): string {
  const parts: string[] = [`# 工作流「${args.title}」完成`];
  if (args.stoppedReason) parts.push(`> ⚠ 团队预算耗尽,已停止后续阶段: ${args.stoppedReason}`);
  for (let i = 0; i < args.stages.length; i++) {
    const st = args.stages[i];
    parts.push(`## 阶段 ${i + 1}:${st.label}`);
    for (const m of st.members) parts.push(`### ${m.name}\n${args.answersByLabel.get(st.label)?.[m.name] ?? '(无回答)'}\n`);
  }
  const meta = getTeamMeta(args.teamId);
  const stats = getTeamStats(args.teamId);
  const wt = teamWorktreesSummary(args.teamId);
  const lines: string[] = ['', '---', '# 团队执行摘要'];
  lines.push(`- 模板/领域: ${meta ? `${meta.template} / ${meta.domain}` : '(自定义团队)'}`);
  lines.push(
    `- 团队成本: $${stats.usd.toFixed(4)}${meta?.budget.maxUsd ? ` / 预算上限 $${meta.budget.maxUsd}` : ''} · tokens ${stats.tokens} · 成员执行 ${stats.memberRuns} 次` +
    (stats.reviewRounds ? ` · 评审打回 ${stats.reviewRounds} 轮` : ''),
  );
  if (wt.length) lines.push(`- 待合回改动(team_diff / team_merge): ${wt.join('; ')}`);
  lines.push(`- 交付物: ${formatDeliverablesSummary(args.deliverables, { cwd: args.cwd, maxItems: 12 })}`);
  parts.push(...lines);
  return parts.join('\n');
}

/**
 * 提交 workflow 后台 job。返回 job id;失败返回错误(调用方回落同步路径)。
 * 断点 = 已完成阶段数组(每阶段整体覆写,与 v3-deep 的 checkpointSink 同模式)。
 */
export async function submitWorkflowJob(opts: SubmitWorkflowOpts): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { jobManager } = await import('./JobManager');
  const env = getWorkflowEnv(opts.convId);
  if (!env) return { ok: false, error: 'workflow job 环境未注册(会话可能已关闭)' };
  const v = validateStages(opts.stages, opts.teamId);
  if (v.error) return { ok: false, error: v.error };
  const stages: StageDef[] = (v as { stages: StageDef[] }).stages;

  const submit = jobManager().submit({
    convId: opts.convId,
    turnId: null,
    kind: 'workflow',
    title: opts.title,
    payload: { teamId: opts.teamId, title: opts.title, stages } satisfies WorkflowJobPayload,
    worker: (jobEnv) => runWorkflowWorker(
      { teamId: opts.teamId, title: opts.title, stages },
      env,
      jobEnv,
    ),
  });
  return submit;
}

/** resume 时重建 worker 用的环境(engines 层在 conv 存活时注册) */
export function buildWorkflowEnv(args: { runOpts: MemberRunOpts }): WorkflowJobEnv {
  return { runOpts: args.runOpts };
}
