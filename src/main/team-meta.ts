// team-meta — 团队元数据(团队进化 2 起):assemble_team 实例化团队时登记模板/领域/目标/验收标准/团队预算。
// 编排层(workflow-job / workflow_run)据此执行团队级预算与阶段上限;UI 与 OTLP 据此标注模板与领域。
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
  /** 团队级预算(成员数/阶段数/成本上限;第 4 项起在编排层执行) */
  budget: TeamBudget;
  createdAt: number;
}

const metas = new Map<string, TeamMeta>();

export function registerTeamMeta(meta: Omit<TeamMeta, 'createdAt'> & { createdAt?: number }): TeamMeta {
  const full: TeamMeta = { ...meta, createdAt: meta.createdAt ?? Date.now() };
  metas.set(full.teamId, full);
  return full;
}

export function getTeamMeta(teamId: string): TeamMeta | undefined {
  return metas.get(teamId);
}

export function closeTeamMeta(teamId: string): void {
  metas.delete(teamId);
}

/** 仅测试用:清空全部团队元数据。 */
export function resetTeamMetaForTest(): void {
  metas.clear();
}
