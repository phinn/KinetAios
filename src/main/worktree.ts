// P0-5:Arena 的 worktree 隔离。
//
// 现状:Arena 每个引擎共用同一个 cwd 同时写文件 —— 先跑完的改了源码,后跑的被影响;
// .kinet-snapshots 也互相覆盖。这里给每个引擎建独立 detached worktree(基于同一 baseSha),
// 跑完按 git diff --numstat 汇总文件级 +N/−M;可「回并」到主工作区(git diff --binary → apply --3way),
// 也可清理;索引 userData/arena-runs.json 只留最近 10 场,淘汰/清理时同步移除 worktree。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { app } from 'electron';

import type {
  ArenaWorktreeEntry, ArenaStartRunResult, ArenaFileDiff, ArenaEngineDiff,
  ArenaRunDiffResult, ArenaMergeResult,
} from '../shared/types';
export type {
  ArenaWorktreeEntry, ArenaStartRunResult, ArenaFileDiff, ArenaEngineDiff,
  ArenaRunDiffResult, ArenaMergeResult,
};

export interface ArenaRunRecord {
  runId: string;
  createdAt: number;
  sourceCwd: string;
  repoRoot: string;
  baseSha: string;
  isolated: boolean;
  engines: Record<string, ArenaWorktreeEntry>;
}

export const ARENA_RUN_CAP = 10;

// 测试可覆盖 worktree 根目录与索引文件位置
let worktreeRootOverride: string | null = null;
let runsFileOverride: string | null = null;
export function setWorktreeRoot(dir: string | null): void { worktreeRootOverride = dir; }
export function setArenaRunsFile(file: string | null): void { runsFileOverride = file; }

function worktreeRoot(): string {
  if (worktreeRootOverride) return worktreeRootOverride;
  return path.join(app.getPath('userData'), 'worktrees');
}
function runsFile(): string {
  if (runsFileOverride) return runsFileOverride;
  return path.join(app.getPath('userData'), 'arena-runs.json');
}

function git(args: string[], opts: { input?: string; timeout?: number } = {}): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 32 * 1024 * 1024,
    input: opts.input,
  });
}

function gitErr(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  const se = err?.stderr ? String(err.stderr).trim() : '';
  return (se || String(err?.message ?? e)).split('\n').slice(0, 6).join('\n');
}

export function isGitRepo(cwd: string): boolean {
  if (!cwd) return false;
  try {
    return git(['-C', cwd, 'rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

export function repoRoot(cwd: string): string | null {
  try {
    const r = git(['-C', cwd, 'rev-parse', '--show-toplevel']).trim();
    return r || null;
  } catch {
    return null;
  }
}

export function headSha(root: string): string | null {
  try {
    return git(['-C', root, 'rev-parse', 'HEAD']).trim() || null;
  } catch {
    return null;
  }
}

// ── 索引 userData/arena-runs.json(只留最近 ARENA_RUN_CAP 场)──
export function loadArenaRuns(): ArenaRunRecord[] {
  try {
    const raw = JSON.parse(fs.readFileSync(runsFile(), 'utf8')) as unknown;
    const runs = (raw as { runs?: ArenaRunRecord[] })?.runs;
    return Array.isArray(runs) ? runs : [];
  } catch {
    return [];
  }
}

function saveArenaRuns(runs: ArenaRunRecord[]): void {
  try {
    fs.mkdirSync(path.dirname(runsFile()), { recursive: true });
    fs.writeFileSync(runsFile(), JSON.stringify({ runs }, null, 2), 'utf8');
  } catch (e) {
    console.warn('[worktree] 保存 arena-runs.json 失败:', (e as Error)?.message ?? e);
  }
}

/** 移除一个 worktree:git worktree remove --force → 目录残留兜底 → prune */
export function removeWorktree(root: string, worktreePath: string): void {
  try { git(['-C', root, 'worktree', 'remove', '--force', worktreePath]); } catch { /* 目录可能已不在,兜底删 */ }
  try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
  try { git(['-C', root, 'worktree', 'prune']); } catch { /* ignore */ }
}

function removeRunWorktrees(run: ArenaRunRecord): void {
  if (!run.isolated || !run.repoRoot) return;
  for (const entry of Object.values(run.engines)) {
    removeWorktree(run.repoRoot, entry.path);
  }
  // worktree 只删了 <root>/<runId>/<engine>,把空的场次目录也收掉
  try { fs.rmSync(path.join(worktreeRoot(), run.runId), { recursive: true, force: true }); } catch { /* ignore */ }
}

/** 创建单个 detached worktree。失败返回 error 文案。 */
export function createWorktree(
  sourceCwd: string,
  runId: string,
  engine: string,
  opts: { baseSha?: string; root?: string; sourceRepoRoot?: string } = {},
): { ok: boolean; entry?: ArenaWorktreeEntry; baseSha?: string; repoRoot?: string; error?: string } {
  const root = opts.sourceRepoRoot ?? repoRoot(sourceCwd);
  if (!root) return { ok: false, error: '不是 git 仓库' };
  const sha = opts.baseSha ?? headSha(root);
  if (!sha) return { ok: false, error: '仓库没有提交(HEAD 不存在)' };
  const safeEngine = engine.replace(/[^A-Za-z0-9_.-]/g, '_');
  const dir = path.join(opts.root ?? worktreeRoot(), runId, safeEngine);
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(['-C', root, 'worktree', 'add', '--detach', dir, sha]);
  } catch (e) {
    return { ok: false, error: gitErr(e) };
  }
  // 保留源目录的相对子目录结构(源 cwd 在仓库子目录时,worktree 里也切到同一相对位置)
  // 两侧都先 realpath:macOS 上 /var、/tmp 是 /private 的软链,不归一化会算成 ../../.. 导致子目录丢失
  let rel = '';
  try {
    rel = path.relative(fs.realpathSync(root), fs.realpathSync(path.resolve(sourceCwd)));
  } catch { rel = ''; }
  if (rel.startsWith('..') || path.isAbsolute(rel)) rel = '';
  const cwd = rel ? path.join(dir, rel) : dir;
  try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* ignore */ }
  return { ok: true, entry: { cwd, path: dir }, baseSha: sha, repoRoot: root };
}

/**
 * Arena 起跑:检测 git 仓库 → 为每个引擎建独立 detached worktree(同一 baseSha)。
 * 非 git 仓库 / git 失败 → isolated:false,引擎共用原 cwd(原因放进 reason,UI 标注)。
 */
export function startArenaRun(sourceCwd: string, engines: string[]): ArenaStartRunResult {
  const runId = `r${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const cwd = (sourceCwd || '').trim();
  if (!cwd || !fs.existsSync(cwd)) {
    return { runId, isolated: false, engines: {}, reason: 'cwd 不存在' };
  }
  if (!isGitRepo(cwd)) {
    return { runId, isolated: false, engines: {}, reason: '当前目录不是 git 仓库,隔离不可用,将共用目录' };
  }
  const root = repoRoot(cwd);
  const sha = root ? headSha(root) : null;
  if (!root || !sha) {
    return { runId, isolated: false, engines: {}, reason: '仓库没有提交或 git worktree 不可用,将共用目录' };
  }
  const entries: Record<string, ArenaWorktreeEntry> = {};
  const errors: string[] = [];
  for (const engine of engines) {
    const r = createWorktree(cwd, runId, engine, { baseSha: sha, sourceRepoRoot: root });
    if (r.ok && r.entry) entries[engine] = r.entry;
    else errors.push(`${engine}: ${r.error ?? '未知错误'}`);
  }
  if (!Object.keys(entries).length) {
    return { runId, isolated: false, baseSha: sha, repoRoot: root, engines: {}, reason: `worktree 创建失败(${errors[0] ?? '未知错误'}),将共用目录` };
  }
  const isolated = Object.keys(entries).length === engines.length;
  const run: ArenaRunRecord = {
    runId, createdAt: Date.now(), sourceCwd: cwd, repoRoot: root, baseSha: sha,
    isolated, engines: entries,
  };
  const runs = [run, ...loadArenaRuns().filter((r) => r.runId !== runId)];
  // 只留最近 ARENA_RUN_CAP 场;被淘汰的清理 worktree
  const keep = runs.slice(0, ARENA_RUN_CAP);
  for (const old of runs.slice(ARENA_RUN_CAP)) removeRunWorktrees(old);
  saveArenaRuns(keep);
  return {
    runId, isolated, baseSha: sha, repoRoot: root, engines: entries,
    ...(errors.length ? { reason: `部分引擎隔离失败: ${errors.join('; ')}` } : {}),
  };
}

// ── diff 统计 ──
function parseNumstat(out: string): { files: ArenaFileDiff[]; added: number; deleted: number } {
  const files: ArenaFileDiff[] = [];
  let added = 0, deleted = 0;
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [a, d, ...rest] = parts;
    const fp = rest.join('\t');
    const binary = a === '-' || d === '-';
    const aN = binary ? 0 : Number(a) || 0;
    const dN = binary ? 0 : Number(d) || 0;
    added += aN; deleted += dN;
    files.push({ path: fp, added: aN, deleted: dN, ...(binary ? { binary: true } : {}) });
  }
  return { files, added, deleted };
}

/** 汇总一个 worktree 相对 baseSha 的改动(文件级 +N/−M) */
export function diffWorktree(worktreeRootPath: string, baseSha: string): { files: ArenaFileDiff[]; added: number; deleted: number } {
  // intent-to-add 让未跟踪的新文件也出现在 diff 里
  try { git(['-C', worktreeRootPath, 'add', '-N', '.']); } catch { /* ignore */ }
  const out = git(['-C', worktreeRootPath, 'diff', '--numstat', baseSha], { timeout: 60_000 });
  return parseNumstat(out);
}

function findRun(runId: string): ArenaRunRecord | undefined {
  return loadArenaRuns().find((r) => r.runId === runId);
}

export function arenaRunDiff(runId: string): ArenaRunDiffResult {
  const run = findRun(runId);
  if (!run) return { ok: false, runId, engines: {}, error: '找不到这场 Arena 运行记录' };
  if (!run.isolated) return { ok: false, runId, engines: {}, error: '本场未启用 worktree 隔离' };
  const engines: Record<string, ArenaEngineDiff> = {};
  for (const [engine, entry] of Object.entries(run.engines)) {
    try {
      const d = diffWorktree(entry.path, run.baseSha);
      engines[engine] = { engine, files: d.files, fileCount: d.files.length, added: d.added, deleted: d.deleted };
    } catch (e) {
      engines[engine] = { engine, files: [], fileCount: 0, added: 0, deleted: 0, error: gitErr(e) };
    }
  }
  return { ok: true, runId, baseSha: run.baseSha, engines };
}

/** 把某个引擎的 worktree 改动回并到主工作区:git diff --binary → git apply --3way */
export function mergeBack(worktreePath: string, baseSha: string, into: string): { ok: boolean; files: number; error?: string; output?: string } {
  let patch = '';
  try {
    try { git(['-C', worktreePath, 'add', '-N', '.']); } catch { /* ignore */ }
    patch = git(['-C', worktreePath, 'diff', '--binary', baseSha], { timeout: 60_000 });
  } catch (e) {
    return { ok: false, files: 0, error: `生成补丁失败: ${gitErr(e)}` };
  }
  if (!patch.trim()) return { ok: true, files: 0, output: '没有改动需要回并' };
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) files.add(m[2] ?? m[1]);
  try {
    const out = git(['-C', into, 'apply', '--3way', '--whitespace=nowarn', '-'], { input: patch, timeout: 120_000 });
    return { ok: true, files: files.size, output: out };
  } catch (e) {
    return { ok: false, files: files.size, error: `回并失败(可能有冲突,主工作区未改动的文件不受影响): ${gitErr(e)}`, output: gitErr(e) };
  }
}

export function arenaRunMerge(runId: string, engine: string): ArenaMergeResult {
  const run = findRun(runId);
  if (!run) return { ok: false, engine, files: 0, error: '找不到这场 Arena 运行记录' };
  if (!run.isolated) return { ok: false, engine, files: 0, error: '本场未启用 worktree 隔离,无需回并' };
  const entry = run.engines[engine];
  if (!entry) return { ok: false, engine, files: 0, error: `引擎 ${engine} 没有独立 worktree` };
  const r = mergeBack(entry.path, run.baseSha, run.repoRoot);
  return { ok: r.ok, engine, files: r.files, ...(r.error ? { error: r.error } : {}), ...(r.output ? { output: r.output } : {}) };
}

/** 清理一场 Arena 的 worktree 与索引记录 */
export function arenaRunCleanup(runId: string): { ok: boolean; removed: string[]; error?: string } {
  const runs = loadArenaRuns();
  const run = runs.find((r) => r.runId === runId);
  if (!run) return { ok: false, removed: [], error: '找不到这场 Arena 运行记录' };
  const removed: string[] = [];
  if (run.isolated && run.repoRoot) {
    for (const entry of Object.values(run.engines)) {
      removeWorktree(run.repoRoot, entry.path);
      removed.push(entry.path);
    }
    try { fs.rmSync(path.join(worktreeRoot(), runId), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  saveArenaRuns(runs.filter((r) => r.runId !== runId));
  return { ok: true, removed };
}
