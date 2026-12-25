// team-meta — 团队元数据(团队进化 2 起)+ 运行态统计(团队进化 4 起: 团队级预算/评审轮次)。
// assemble_team 实例化团队时登记模板/领域/目标/验收标准/团队预算;
// runMember 每次结束累加成本;评审打回累加轮次;
// 编排层(workflow_run / workflow-job)据此执行团队级预算、停止后续阶段并展示成本;
// UI 与 OTLP 据此标注模板与领域。
// 进程内注册表(team_id 键);团队关闭(team_close)时清理。

import type { TeamBudget } from './team-playbooks';

export interface TeamMeta {
  teamId: string;
  convId: string;
  /** 模板 id(dev/marketing/research/content) */
  template: string;
  domain: string;
  /** 团队总体目标(用户原话 + 约束) */
  goal: string;
  /** 工作流标题(assemble_team 生成/用户指定) */
  title: string;
  /** 验收标准 */
  acceptance: string[];
  /** 团队级预算(成员数/阶段数/成本上限/并发上限) */
  budget: TeamBudget;
  createdAt: number;
}

export interface TeamRunStats {
  /** 团队累计成本(USD,成员每次 runMember 的真实 cost 汇总) */
  usd: number;
  /** 团队累计 token */
  tokens: number;
  /** 成员执行次数(含评审修订/复审) */
  memberRuns: number;
  /** 评审打回轮次累计 */
  reviewRounds: number;
  /** 交付物数量(黑板 artifact 条目) */
  deliverables: number;
  /** 因预算耗尽停止的原因(非 null = 团队已被叫停) */
  stoppedReason: string | null;
}

function newStats(): TeamRunStats {
  return { usd: 0, tokens: 0, memberRuns: 0, reviewRounds: 0, deliverables: 0, stoppedReason: null };
}

const metas = new Map<string, TeamMeta>();
const statsMap = new Map<string, TeamRunStats>();

export function registerTeamMeta(meta: Omit<TeamMeta, 'createdAt'> & { createdAt?: number }): TeamMeta {
  const full: TeamMeta = { ...meta, createdAt: meta.createdAt ?? Date.now() };
  metas.set(full.teamId, full);
  return full;
}

export function getTeamMeta(teamId: string): TeamMeta | undefined {
  return metas.get(teamId);
}

/** 团队运行统计(不存在则返回全 0 的新对象,不自动登记)。 */
export function getTeamStats(teamId: string): TeamRunStats {
  const s = statsMap.get(teamId);
  return s ? { ...s } : newStats();
}

/** 累加团队成本/成员执行次数(runMember 结束时调用;teamId 空则忽略)。 */
export function addTeamMemberUsage(teamId: string | undefined, usage: { usd: number; tokens: number }): void {
  if (!teamId) return;
  const s = statsMap.get(teamId) ?? newStats();
  s.usd += Number.isFinite(usage.usd) ? usage.usd : 0;
  s.tokens += Number.isFinite(usage.tokens) ? usage.tokens : 0;
  s.memberRuns += 1;
  statsMap.set(teamId, s);
}

/** 累加评审打回轮次。 */
export function addTeamReviewRound(teamId: string | undefined, n = 1): void {
  if (!teamId) return;
  const s = statsMap.get(teamId) ?? newStats();
  s.reviewRounds += n;
  statsMap.set(teamId, s);
}

/** 记录交付物数量(编排结束收集后写入)。 */
export function setTeamDeliverableCount(teamId: string | undefined, n: number): void {
  if (!teamId) return;
  const s = statsMap.get(teamId) ?? newStats();
  s.deliverables = n;
  statsMap.set(teamId, s);
}

/** 标记团队已因预算被叫停(stoppedReason 持久进 stats,后续 runMember 直接拒绝执行)。 */
export function markTeamStopped(teamId: string | undefined, reason: string): void {
  if (!teamId) return;
  const s = statsMap.get(teamId) ?? newStats();
  s.stoppedReason = reason;
  statsMap.set(teamId, s);
}

/**
 * 团队预算是否已耗尽(或已叫停):
 * - 已 markTeamStopped → 返回原因
 * - meta.budget.maxUsd > 0 且 stats.usd >= maxUsd → 标记叫停并返回原因
 * - 无 meta(非 assemble_team 建的 team,如 spawn_team)→ 不设限 → null
 */
export function teamBudgetStopReason(teamId: string | undefined): string | null {
  if (!teamId) return null;
  const s = statsMap.get(teamId);
  if (s?.stoppedReason) return s.stoppedReason;
  const meta = metas.get(teamId);
  const maxUsd = meta?.budget.maxUsd ?? 0;
  if (maxUsd > 0 && (s?.usd ?? 0) >= maxUsd) {
    const reason = `团队成本 $${(s?.usd ?? 0).toFixed(4)} 已达预算上限 $${maxUsd}`;
    markTeamStopped(teamId, reason);
    return reason;
  }
  return null;
}

/** 仅测试用:清空全部团队元数据与统计。 */
export function resetTeamMetaForTest(): void {
  metas.clear();
  statsMap.clear();
}

export function closeTeamMeta(teamId: string): void {
  metas.delete(teamId);
  statsMap.delete(teamId);
}
