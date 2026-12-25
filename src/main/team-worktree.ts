// team-worktree — 团队成员的 git worktree 隔离工作区(团队进化 3,方案 B:dev 角色可写但隔离)。
// 解决的问题:团队 member 此前只有只读工具,开发团队改不了代码,只能输出建议;
// 直接给写权限又会让并行 member 互相踩文件。这里复用 worktree.ts 的隔离能力:
// - 每个「工具包 = dev」的成员在自己独立的 detached worktree 里读写/跑命令(ctx.cwd = worktree.cwd, sandbox = workspaceWrite);
// - 成员结束时用 diffWorktree 汇总相对 baseSha 的改动(文件级 +N/-M),附进回答 → 下一阶段(reviewer)与主 agent 可见;
// - 主 agent 用 team_merge(team_id, member_name) 合回主工作区(git apply --3way),成功后清理该 worktree;
// - 非 git 仓库无法隔离 → 成员退回只读模式(输出补丁/改动清单,不写盘);
// - team_close 清理该团队全部 worktree。
// 注册表进程内(teamId::memberName 键);worktree 目录在 userData/worktrees 下(测试可用 setWorktreeRoot 覆盖)。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createWorktree, removeWorktree, diffWorktree, mergeBack, isGitRepo } from './worktree';
import type { ArenaFileDiff } from '../shared/types';

export interface MemberWorktree {
  teamId: string;
  memberName: string;
  /** worktree 根目录 */
  path: string;
  /** 成员的工作目录(源 cwd 在仓库子目录时保留相对结构) */
  cwd: string;
  baseSha: string;
  repoRoot: string;
  createdAt: number;
}

const entries = new Map<string, MemberWorktree>();
const key = (teamId: string, memberName: string): string => `${teamId}::${memberName}`;

function shortHash(s: string, n = 8): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
}

export type EnsureResult =
  | { ok: true; entry: MemberWorktree; created: boolean }
  | { ok: false; reason: string };

/** 为成员准备 worktree(已存在且目录还在则复用)。非 git 仓库返回 ok:false(调用方退回只读)。 */
export function ensureMemberWorktree(teamId: string, memberName: string, sourceCwd: string): EnsureResult {
  const k = key(teamId, memberName);
  const existing = entries.get(k);
  if (existing) {
    if (fs.existsSync(existing.path)) return { ok: true, entry: existing, created: false };
    entries.delete(k); // 目录被手动删了 → 重建
  }
  if (!isGitRepo(sourceCwd)) {
    return { ok: false, reason: '当前目录不是 git 仓库,无法创建隔离 worktree' };
  }
  const runId = `team-${shortHash(teamId)}-${shortHash(memberName)}`;
  const r = createWorktree(sourceCwd, runId, memberName || 'member');
  if (!r.ok || !r.entry || !r.baseSha || !r.repoRoot) {
    return { ok: false, reason: r.error ?? 'worktree 创建失败' };
  }
  const entry: MemberWorktree = {
    teamId,
    memberName,
    path: r.entry.path,
    cwd: r.entry.cwd,
    baseSha: r.baseSha,
    repoRoot: r.repoRoot,
    createdAt: Date.now(),
  };
  entries.set(k, entry);
  return { ok: true, entry, created: true };
}

export function memberWorktree(teamId: string, memberName: string): MemberWorktree | undefined {
  return entries.get(key(teamId, memberName));
}

export function listTeamWorktrees(teamId: string): MemberWorktree[] {
  return [...entries.values()].filter((e) => e.teamId === teamId);
}

export interface MemberDiff {
  files: ArenaFileDiff[];
  added: number;
  deleted: number;
}

/** 成员 worktree 相对 baseSha 的改动统计(未创建 worktree 或 git 失败 → null)。 */
export function diffMemberWorktree(teamId: string, memberName: string): MemberDiff | null {
  const e = memberWorktree(teamId, memberName);
  if (!e) return null;
  try {
    return diffWorktree(e.path, e.baseSha);
  } catch {
    return null;
  }
}

/** 改动摘要文本(给成员回答尾部 / team_diff 工具):文件列表 + 统计,超长截断。 */
export function formatDiffSummary(diff: MemberDiff, maxFiles = 20): string {
  if (!diff.files.length) return '';
  const lines = diff.files.slice(0, maxFiles).map((f) => `- ${f.path}${f.binary ? ' (binary)' : ` +${f.added}/-${f.deleted}`}`);
  if (diff.files.length > maxFiles) lines.push(`- …另有 ${diff.files.length - maxFiles} 个文件`);
  return `${diff.files.length} 个文件 +${diff.added}/-${diff.deleted}\n${lines.join('\n')}`;
}

/** 成员改动摘要(空/无 worktree → '')。给 runMember 把改动附进回答用。 */
export function memberDiffSummary(teamId: string, memberName: string, maxFiles = 20): string {
  const e = memberWorktree(teamId, memberName);
  if (!e) return '';
  const d = diffMemberWorktree(teamId, memberName);
  if (!d || !d.files.length) return '';
  return `[工作区改动] ${formatDiffSummary(d, maxFiles)}\n(工作目录: ${e.cwd};主 agent 可用 team_merge 合回主工作区)`;
}

/** 把成员 worktree 的改动合回主工作区;成功后清理该 worktree(下次再运行从新 HEAD 建)。 */
export function mergeMemberWorktree(teamId: string, memberName: string): { ok: boolean; files: number; error?: string; output?: string } {
  const k = key(teamId, memberName);
  const e = entries.get(k);
  if (!e) return { ok: false, files: 0, error: `成员 ${memberName} 没有可合回的 worktree(可能未以可写角色运行,或已合回过)` };
  const r = mergeBack(e.path, e.baseSha, e.repoRoot);
  if (!r.ok) return r; // 冲突时保留 worktree,便于人工处理/重试
  removeWorktree(e.repoRoot, e.path);
  entries.delete(k);
  return r;
}

/** 团队全部成员 worktree 改动的一行摘要(给收尾汇总/团队卡):['backend +12/-3(2 文件)', ...];无改动 → []。 */
export function teamWorktreesSummary(teamId: string): string[] {
  const out: string[] = [];
  for (const e of listTeamWorktrees(teamId)) {
    const d = diffMemberWorktree(teamId, e.memberName);
    if (d && d.files.length) out.push(`${e.memberName} +${d.added}/-${d.deleted}(${d.files.length} 文件)`);
  }
  return out;
}

/** 清理某团队的全部成员 worktree(team_close 调用)。返回清理数量。 */
export function cleanupTeamWorktrees(teamId: string): number {
  let n = 0;
  for (const [k, e] of [...entries.entries()]) {
    if (e.teamId !== teamId) continue;
    try { removeWorktree(e.repoRoot, e.path); } catch { /* 单个失败不阻断其余 */ }
    entries.delete(k);
    n++;
  }
  return n;
}

/** 仅测试用:清空注册表(不删目录)。 */
export function resetTeamWorktreesForTest(): void {
  entries.clear();
}

/** 测试辅助:拿 worktree 根目录下的 dir 名(验证路径结构用)。 */
export function worktreeDirOf(e: MemberWorktree): string {
  return path.basename(path.dirname(e.path));
}
