// P2-2: 文件搜索快照 + 模糊匹配(借鉴 Codex file-search)。
// 旧实现:glob/grep 每次都 walkFiles(cwd, N) 全量重扫 → 大仓库里连续多次 glob 重复付 I/O;
// 且 glob 只做精确正则、无模糊兜底;超 200 条只按 BFS 遍历顺序硬截,经常把真正相关的文件截掉。
// 现在:
//   - per-cwd 文件快照(默认 8000 条 BFS,LRU 保留 16 个 cwd):TTL(30s)+ root 目录 mtime 失效,
//     watcher 文件变更/写工具落盘时主动 invalidateFileSnapshot(cwd);
//   - glob 走快照 → 精确 glob 匹配;无通配符且精确无命中时按模糊匹配兜底(如 "authservice" →
//     src/services/authService.ts);
//   - 精确匹配 > 200 条时按「相关度 + 最近修改优先」排序后截断,并告知总匹配数;
//   - grep 的候选文件集合复用同一份快照(limit 更小 → 取快照前缀)。
//   - OPT-9: 快照/遍历被上限截断时把 truncated 带出来(不静默),grep/glob 在结果里明确提示
//     「只扫描/只匹配了前 N 个文件」,避免把「仓库太大没扫全」误报成「无匹配」。
// 纯 Node(fs/path),不依赖 electron,便于单测。

import fs from 'node:fs';
import path from 'node:path';
import { globToRegex } from '../shared/glob';

export const FILE_SNAPSHOT_TTL_MS = 30_000;
export const FILE_SNAPSHOT_MAX_CWDS = 16;
export const FILE_SNAPSHOT_DEFAULT_LIMIT = 8000;
export const GLOB_RESULT_LIMIT = 200;

// 与 tools.ts 原 SKIP_DIRS 保持一致(快照与旧遍历结果对齐)。
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'release', 'build', '.next', 'target', '.cache', '__pycache__', 'venv', '.venv']);

export interface FileSnapshot {
  cwd: string;
  rootMtimeMs: number;
  builtAt: number;
  limit: number;
  files: string[]; // 绝对路径
  /** OPT-9: 构建时是否因 limit 截断(仓库文件数 > limit) */
  truncated: boolean;
}

const snapshots = new Map<string, FileSnapshot>();

export interface WalkFilesResult {
  files: string[];
  /** 是否还有未收集的文件(超过 limit 被截断) */
  truncated: boolean;
}

/**
 * 目录优先 BFS 遍历(目录层永不截断,只在文件层收满 limit)。
 * 2026-11-06 修复保留:原 DFS 遇 limit 即停,根目录散文件会把配额吃完、还没进子目录 → 大仓库 glob 假性「无匹配」。
 * OPT-9: 返回 truncated 标记(超 limit 被截断),供上层显式提示。
 */
export async function walkFilesEx(root: string, limit: number): Promise<WalkFilesResult> {
  const out: string[] = [];
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    if (out.length >= limit) { truncated = true; break; } // 队列里还有目录没扫 → 截断
    const { dir, depth } = queue.shift()!;
    if (depth > 8) continue;
    let ents: fs.Dirent[];
    try {
      ents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // 先收本层文件,子目录排到队尾 —— 保证浅层目录的文件先于深层目录被收集
    const subdirs: string[] = [];
    for (const ent of ents) {
      if (ent.name === '.DS_Store' || ent.name === 'Thumbs.db') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) subdirs.push(full);
      } else if (ent.isFile()) {
        if (out.length < limit) out.push(full);
        else truncated = true; // 本层还有文件没放进配额 → 截断
      }
    }
    if (out.length < limit) {
      for (const d of subdirs) queue.push({ dir: d, depth: depth + 1 });
    } else if (subdirs.length) {
      truncated = true; // 配额用满,子目录再没机会进入 → 截断
    }
  }
  return { files: out, truncated };
}

/** 兼容旧调用方:只要文件列表(不关心是否截断用 walkFilesEx)。 */
export async function walkFiles(root: string, limit: number): Promise<string[]> {
  return (await walkFilesEx(root, limit)).files;
}

function rootMtime(cwd: string): number | null {
  try { return fs.statSync(cwd).mtimeMs; } catch { return null; }
}

export interface FileSnapshotInfo {
  files: string[];
  /** OPT-9: 视图是否不完整(快照构建时被截断,或本次 limit 切片丢了后面文件) */
  truncated: boolean;
  /** 实际返回/纳入搜索的文件数上限 */
  limit: number;
}

/**
 * 取某 cwd 的文件快照 + 截断可见性(OPT-9)。
 * 失效条件:TTL 到期 / root 目录 mtime 变化 / 之前以更小 limit 构建 / force。
 * truncated = 快照构建时被上限截断 || 本次请求的 limit 小于快照里已有文件数(切片丢掉了后面的)。
 */
export async function getFileSnapshotInfo(
  cwd: string,
  opts?: { limit?: number; maxAgeMs?: number; force?: boolean },
): Promise<FileSnapshotInfo> {
  const key = path.resolve(cwd);
  const limit = Math.max(1, Math.floor(opts?.limit ?? FILE_SNAPSHOT_DEFAULT_LIMIT));
  const maxAge = opts?.maxAgeMs ?? FILE_SNAPSHOT_TTL_MS;
  const now = Date.now();
  const hit = snapshots.get(key);
  if (hit && !opts?.force && now - hit.builtAt < maxAge && hit.limit >= limit) {
    const mt = rootMtime(key);
    if (mt !== null && mt === hit.rootMtimeMs) {
      // 刷新 LRU 顺序
      snapshots.delete(key);
      snapshots.set(key, hit);
      const sliced = hit.files.length > limit;
      return { files: sliced ? hit.files.slice(0, limit) : hit.files, truncated: hit.truncated || sliced, limit };
    }
  }
  const mt = rootMtime(key);
  const walked: WalkFilesResult = mt === null ? { files: [], truncated: false } : await walkFilesEx(key, limit);
  const snap: FileSnapshot = { cwd: key, rootMtimeMs: mt ?? 0, builtAt: now, limit, files: walked.files, truncated: walked.truncated };
  snapshots.set(key, snap);
  // LRU 淘汰最旧
  while (snapshots.size > FILE_SNAPSHOT_MAX_CWDS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    snapshots.delete(oldest);
  }
  return { files: walked.files, truncated: walked.truncated, limit };
}

/**
 * 取某 cwd 的文件快照(绝对路径数组)。
 * 失效条件:TTL 到期 / root 目录 mtime 变化 / 之前以更小 limit 构建 / force。
 */
export async function getFileSnapshot(
  cwd: string,
  opts?: { limit?: number; maxAgeMs?: number; force?: boolean },
): Promise<string[]> {
  return (await getFileSnapshotInfo(cwd, opts)).files;
}

/** 主动失效(watcher 文件变更 / 写工具落盘 / 测试)。不传 cwd 清空全部。 */
export function invalidateFileSnapshot(cwd?: string): void {
  if (!cwd) { snapshots.clear(); return; }
  snapshots.delete(path.resolve(cwd));
}

/** 测试用:查看快照元信息(不触发重建)。 */
export function peekFileSnapshot(cwd: string): FileSnapshot | null {
  return snapshots.get(path.resolve(cwd)) ?? null;
}

// ── 模糊匹配 ──

function isBoundary(t: string, i: number): boolean {
  if (i === 0) return true;
  return /[\/._\-\s]/.test(t[i - 1]);
}

/** 单个 token 对目标路径打分:优先子串命中(边界/文件名开头加权),否则按序子序列模糊;不匹配返回 null。 */
function scoreToken(tk: string, t: string): number | null {
  const base = t.slice(t.lastIndexOf('/') + 1);
  const idx = t.indexOf(tk);
  if (idx >= 0) {
    let s = 100;
    if (isBoundary(t, idx)) s += 60;
    if (base.includes(tk)) s += 40;
    if (base.startsWith(tk)) s += 20;
    if (base === tk || base.replace(/\.[^.]+$/, '') === tk) s += 30;
    s -= Math.min(20, Math.floor(idx / 8)); // 越靠前越相关
    return s;
  }
  // 子序列:字符按序出现,连续段与词边界加权
  let pos = 0;
  let prev = -1;
  let score = 40;
  for (const ch of tk) {
    let found = -1;
    for (let i = pos; i < t.length; i++) {
      if (t[i] === ch) { found = i; break; }
    }
    if (found < 0) return null;
    if (found === prev + 1) score += 6;
    else if (isBoundary(t, found)) score += 12;
    else score += 1;
    prev = found;
    pos = found + 1;
  }
  return score;
}

/** 模糊匹配打分:query 按空白拆 token,每个 token 都必须命中(子串或子序列)。不匹配返回 null。 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = String(query ?? '').trim().toLowerCase();
  const t = String(target ?? '').replace(/\\/g, '/').toLowerCase();
  if (!q) return 0;
  if (!t) return null;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  let total = 0;
  for (const tk of tokens) {
    const s = scoreToken(tk, t);
    if (s == null) return null;
    total += s;
  }
  // 轻微惩罚长路径(同分时短路径更可能是目标)
  return Math.max(1, total - Math.min(20, Math.floor(t.length / 40)));
}

function recencyBonus(mtimeMs: number | undefined, now: number): number {
  if (!mtimeMs) return 0;
  const ageDays = Math.max(0, (now - mtimeMs) / 86_400_000);
  return Math.max(0, 1 - ageDays / 30) * 25; // 30 天内线性衰减,最多 +25
}

/** 模糊找文件(相关度优先,同分/近似时最近修改优先)。返回按分数排序的 rel 列表。 */
export function fuzzyFindFiles(
  rels: string[],
  query: string,
  opts?: { limit?: number; mtimes?: Map<string, number>; now?: number },
): string[] {
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : 30;
  const now = opts?.now ?? Date.now();
  const scored: Array<{ rel: string; score: number; mt: number }> = [];
  for (const rel of rels) {
    const base = fuzzyScore(query, rel);
    if (base == null) continue;
    const mt = opts?.mtimes?.get(rel) ?? 0;
    scored.push({ rel, score: base + recencyBonus(mt || undefined, now), mt });
  }
  scored.sort((a, b) => b.score - a.score || b.mt - a.mt || a.rel.localeCompare(b.rel));
  return scored.slice(0, limit).map((x) => x.rel);
}

/** 从 glob 模式里提取关键词 token(去掉通配符,按非字母数字切分)。 */
export function patternTokens(pattern: string): string[] {
  return String(pattern ?? '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((x) => x.length > 0);
}

/**
 * 精确匹配超过上限时的相关性排序:模式关键词命中(边界/文件名加权)+ 最近修改优先 + 浅路径优先。
 * 返回排序后截断到 limit 的 rel 列表。
 */
export function rankGlobMatches(
  rels: string[],
  pattern: string,
  opts?: { limit?: number; mtimes?: Map<string, number>; now?: number },
): string[] {
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : GLOB_RESULT_LIMIT;
  const tokens = patternTokens(pattern);
  const now = opts?.now ?? Date.now();
  const scored = rels.map((rel) => {
    const lower = rel.toLowerCase();
    let score = 0;
    for (const tk of tokens) {
      const s = scoreToken(tk, lower);
      score += s == null ? -50 : s;
    }
    const mt = opts?.mtimes?.get(rel) ?? 0;
    score += recencyBonus(mt || undefined, now);
    const depth = rel.split('/').length - 1;
    score += Math.max(0, 8 - depth);
    return { rel, score, mt };
  });
  scored.sort((a, b) => b.score - a.score || b.mt - a.mt || a.rel.localeCompare(b.rel));
  return scored.slice(0, limit).map((x) => x.rel);
}

/** 批量取 mtime(控制并发 100,失败忽略)。 */
export async function statMtimes(cwd: string, rels: string[], max = 1500): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const list = rels.slice(0, Math.max(1, max));
  for (let i = 0; i < list.length; i += 100) {
    await Promise.all(list.slice(i, i + 100).map(async (rel) => {
      try {
        const st = await fs.promises.stat(path.join(cwd, rel));
        out.set(rel, st.mtimeMs);
      } catch { /* 文件消失/无权限 → 跳过 */ }
    }));
  }
  return out;
}

export interface GlobFilesResult {
  matched: string[]; // 相对路径(/ 分隔)
  total: number;     // 匹配总数(截断前)
  truncated: boolean; // 是否因超限被截断
  fuzzy: boolean;    // 是否为模糊兜底结果
  /** OPT-9: 文件快照本身是否被上限截断(仓库文件 > 快照上限) → 结果可能不完整 */
  snapshotTruncated: boolean;
  /** OPT-9: 本次匹配所基于的快照文件数上限 */
  snapshotLimit: number;
}

/**
 * glob 工具核心:快照 → 精确 glob → (无通配符且无命中时)模糊兜底 → 超限按相关度+最近修改截断。
 * 精确匹配未超限时保持 BFS 稳定顺序(不按 mtime 重排,避免每次编辑后输出顺序抖动)。
 */
export async function globFiles(
  cwd: string,
  pattern: string,
  opts?: { limit?: number; snapshotLimit?: number },
): Promise<GlobFilesResult> {
  const limit = opts?.limit && opts.limit > 0 ? opts.limit : GLOB_RESULT_LIMIT;
  const snapshotLimit = opts?.snapshotLimit ?? FILE_SNAPSHOT_DEFAULT_LIMIT;
  const info = await getFileSnapshotInfo(cwd, { limit: snapshotLimit });
  const files = info.files;
  const snapshotTruncated = info.truncated;
  const rels = files.map((f) => path.relative(cwd, f).split(path.sep).join('/'));
  const pat = String(pattern ?? '').trim();
  const empty: GlobFilesResult = { matched: [], total: 0, truncated: false, fuzzy: false, snapshotTruncated, snapshotLimit };
  if (!pat) return empty;
  const hasWildcard = /[*?[\]{}]/.test(pat);
  const re = globToRegex(pat);
  let matched = rels.filter((r) => re.test(r));
  if (!matched.length && !hasWildcard) {
    // 模糊兜底:用户写了 "authservice" / "main.ts" 这类非通配查询 → 按相关度找最相近的文件
    const mtimes = await statMtimes(cwd, rels, 1500);
    const hits = fuzzyFindFiles(rels, pat, { limit, mtimes });
    if (hits.length) {
      return { matched: hits, total: hits.length, truncated: hits.length >= limit, fuzzy: true, snapshotTruncated, snapshotLimit };
    }
    return empty;
  }
  if (!matched.length) return empty;
  const total = matched.length;
  if (total > limit) {
    const mtimes = await statMtimes(cwd, matched.slice(0, 3000));
    matched = rankGlobMatches(matched, pat, { limit, mtimes });
    return { matched, total, truncated: true, fuzzy: false, snapshotTruncated, snapshotLimit };
  }
  return { matched: matched.slice(0, limit), total, truncated: false, fuzzy: false, snapshotTruncated, snapshotLimit };
}
