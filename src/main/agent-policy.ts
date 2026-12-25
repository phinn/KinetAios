// agent.policy.json — 声明式策略(OpenShell 式最小版,2026-10 P2)。
// 位置:仓库根 / agent.policy.json(随仓库走,团队可提交共享;用户级放 <userData>/agent.policy.json)。
// 静态校验,不做运行时 syscall 拦截 —— 定位是「确认前的机械闸」:命中 deny 的命令直接拒,
// 不弹 confirm;命中 ask 的强制 confirm(即使工具默认免确认);
// allow 分两类(2026-12 P0-2 起):
//   - match:'prefix' → 命令前缀白名单,真正参与 confirm 短路(放行「整条命令以前缀开头且余下部分
//     不含命令分隔符/替换/子 shell」的情况,见 prefixMatches);
//   - match:'regex'(缺省) → 仅文档化白名单,不参与放行(正则太宽,放行交给 Trust Dial 分类)。
// 另有用户在确认弹窗里选的「总是允许该前缀」→ <userData>/approved-prefixes.json(本文件只读,
// 由主进程维护;不进用户策略文件,避免踩脏用户手写规则)。
//
// schema(全字段可选,文件不存在 = 文件策略层不参与;内置高危规则始终生效):
// {
//   "version": 1,
//   "deny":   [{ "pattern": "^rm\\s+-rf\\s+/", "reason": "禁止根级递归删除" }],
//   "ask":    [{ "pattern": "gh\\s+release\\s+(create|edit)", "reason": "发布动作须人工确认" }],
//   "allow":  [{ "match": "prefix", "pattern": "npm run test", "reason": "常规测试命令" }]
// }
// pattern = match:'regex' 时为 JS 正则字符串(大小写不敏感);match:'prefix' 时为命令前缀字面量。
// 第一条命中的 deny/ask 生效;allow 在前两者之后检查。
// 损坏 JSON / 非法正则 → 策略文件忽略 + console.warn(策略层永不阻断主流程可用性)。

import fs from 'node:fs';
import path from 'node:path';

export interface PolicyRule {
  pattern: string;
  reason?: string;
  /** 'regex'(默认)= pattern 当正则;'prefix' = pattern 当命令前缀字面量(P0-2) */
  match?: 'regex' | 'prefix';
}
export interface AgentPolicy {
  version?: number;
  deny?: PolicyRule[];
  ask?: PolicyRule[];
  allow?: PolicyRule[];
}

interface CompiledRule {
  re?: RegExp;
  prefix?: string;
  reason: string;
  raw: string;
}
interface CompiledPolicy {
  deny: CompiledRule[];
  ask: CompiledRule[];
  allow: CompiledRule[];
  source: string;
}

let cache: { key: string; policy: CompiledPolicy | null } | null = null;

/** 命令归一化:去首尾空白、压缩连续空白(前缀匹配两侧同口径)。 */
export function normalizeCmdText(cmd: string): string {
  return String(cmd ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * 前缀匹配:整条命令等于前缀,或以前缀 + 空格开头;且余下部分不含命令分隔符/替换/子 shell。
 * 即 "git status" 前缀放行 `git status` 与 `git status -s`,但绝不放行 `git status && rm -rf ~`
 * (&&、|、;、换行、反引号、$() 都算分隔;重定向留给 Trust Dial 分类判断)。
 */
export function prefixMatches(cmd: string, prefix: string): boolean {
  const c = normalizeCmdText(cmd);
  const p = normalizeCmdText(prefix);
  if (!p) return false;
  if (c !== p && !c.startsWith(p + ' ')) return false;
  const rest = c.slice(p.length);
  return !/[;&|\n`]|\$\(/.test(rest);
}

function compileRules(rules: PolicyRule[] | undefined, kind: string): CompiledRule[] {
  const out: CompiledRule[] = [];
  for (const r of rules ?? []) {
    if (!r || typeof r.pattern !== 'string' || !r.pattern.trim()) continue;
    if (r.match === 'prefix') {
      out.push({ prefix: normalizeCmdText(r.pattern), reason: r.reason || `${kind} 前缀命中`, raw: r.pattern });
      continue;
    }
    try {
      out.push({ re: new RegExp(r.pattern, 'i'), reason: r.reason || `${kind} 规则命中`, raw: r.pattern });
    } catch (e) {
      console.warn(`[agent-policy] 非法正则(${kind}): ${r.pattern} — ${(e as Error).message}`);
    }
  }
  return out;
}

function ruleMatches(r: CompiledRule, cmd: string): boolean {
  if (r.prefix) return prefixMatches(cmd, r.prefix);
  return !!r.re && r.re.test(cmd);
}

function userDataFile(name: string): string | null {
  try {
    const { app } = require('electron') as typeof import('electron');
    return path.join(app.getPath('userData'), name);
  } catch {
    return null;
  }
}

function findPolicyFile(cwd: string): string | null {
  const candidates = [
    path.join(cwd || process.cwd(), 'agent.policy.json'),
    // 用户级兜底(跨仓库策略,如「任何仓库都禁 curl | sh」)
    userDataFile('agent.policy.json'),
  ].filter((p): p is string => !!p);
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* 不存在,看下一个 */ }
  }
  return null;
}

/** 加载(带缓存,按 policy 文件路径+mtime 失效)。文件不存在返回 null = 策略层不参与。 */
export function loadAgentPolicy(cwd: string): CompiledPolicy | null {
  const file = findPolicyFile(cwd);
  if (!file) { cache = null; return null; }
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
  const key = `${file}:${mtime}`;
  if (cache?.key === key) return cache.policy;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as AgentPolicy;
    const policy: CompiledPolicy = {
      deny: compileRules(raw.deny, 'deny'),
      ask: compileRules(raw.ask, 'ask'),
      allow: compileRules(raw.allow, 'allow'),
      source: file,
    };
    cache = { key, policy };
    return policy;
  } catch (e) {
    console.warn(`[agent-policy] ${file} 解析失败,策略忽略: ${(e as Error).message}`);
    cache = { key, policy: null };
    return null;
  }
}

export interface PolicyVerdict {
  action: 'deny' | 'ask' | 'allow' | 'none';
  reason?: string;
  source?: string;
  /** action='allow' 且规则是 match:'prefix' 时带出前缀(主进程 confirm 据此短路放行) */
  prefix?: string;
}

// ── 内置高危规则(2026-11-24)──
// 不依赖任何策略文件:这几类操作一旦删错就没有"重跑一次"的机会,值得每次都让人看一眼。
// 触发它的真实事故(会话 b580efbe,2026-11-23 14:49):agent 想清掉 en-US 里 FAILED 的
// appPreview,脚本写成「遍历整个集合逐个 DELETE」,两条都返回 204 —— 唯一能用的原版预览
// 一起被删了。它在 3 分钟后的备忘录里写「旧 preview 在 1.9.9 容器,被我删了…」;
// 而那个视频从 10-16 就躺在 ~/Documents/kinet/artifacts/kb_preview_video/ 里,
// 它又花了 7 小时重造一个本来就在磁盘上的文件。
// 语义判断(哪条是 FAILED)机器做不对;能机械做的只有一件事:删之前让人看一眼。
const BUILTIN_ASK: CompiledRule[] = [
  {
    // 远端素材 / 版本 / 内购的删除:不可逆,且删掉的往往正是"线上唯一一份"。
    re: /(?:-X\s*DELETE|--request\s*DELETE|\bDELETE\b)[\s\S]{0,400}?(?:appPreviews|appScreenshots|appStoreVersions|inAppPurchases|appEvents|bundleIds)/i,
    raw: 'appPreviews-delete',
    reason: '远端删除不可逆:先确认本地母版还在,并核对这次到底删几个(2026-11-23 删掉过线上唯一可用的预览视频)',
  },
  {
    // for/while 里发删除请求 = 批量删,删几条由数据决定,命令文本本身看不出来。
    re: /(?:for|while)\s[\s\S]{0,240}?\bDELETE\b/i,
    raw: 'loop-delete',
    reason: '循环里批量删除:命令文本看不出会删几条,先看清目标范围再放行',
  },
];

/**
 * 静态策略检查(shell 工具 confirm 之前调用)。
 * 顺序:文件 deny → 内置高危 ask → 文件 ask → 文件 allow(含 prefix allow;未命中 = none,走原有审批流)。
 */
export function checkAgentPolicy(cmd: string, cwd: string): PolicyVerdict {
  const policy = loadAgentPolicy(cwd);
  if (policy) {
    for (const r of policy.deny) {
      if (ruleMatches(r, cmd)) return { action: 'deny', reason: r.reason, source: policy.source };
    }
  }
  // 内置规则排在文件 ask 之前:用户自己写的 allow 白名单不该把"删远端素材"放过去。
  for (const r of BUILTIN_ASK) {
    if (ruleMatches(r, cmd)) return { action: 'ask', reason: r.reason, source: '内置高危规则' };
  }
  if (!policy) return { action: 'none' };
  for (const r of policy.ask) {
    if (ruleMatches(r, cmd)) return { action: 'ask', reason: r.reason, source: policy.source };
  }
  for (const r of policy.allow) {
    if (ruleMatches(r, cmd)) {
      // regex allow 仅文档化(不参与放行);prefix allow 才带 prefix 字段 → 主进程 confirm 短路。
      return { action: 'allow', reason: r.reason, source: policy.source, ...(r.prefix ? { prefix: r.prefix } : {}) } as PolicyVerdict;
    }
  }
  return { action: 'none' };
}

// ── 用户批准的「总是允许」前缀(2026-12 P0-2)──
// 存在 <userData>/approved-prefixes.json:[{ prefix, reason?, ts }]。
// 只读缓存按 mtime 失效(与 loadAgentPolicy 同模式);损坏/缺失 → 空表,永不阻断确认流。
export interface ApprovedPrefix {
  prefix: string;
  reason?: string;
  ts: number;
}
let prefixCache: { key: string; list: ApprovedPrefix[] } | null = null;
let prefixCacheKeyOverride: string | null = null; // 测试用:显式指定文件路径

/** 测试/多 profile 用:改 approved-prefixes.json 的路径(不传 = 默认 userData 下)。 */
export function setApprovedPrefixesFile(file: string | null): void {
  prefixCacheKeyOverride = file;
  prefixCache = null;
}

function approvedPrefixFile(): string | null {
  return prefixCacheKeyOverride || userDataFile('approved-prefixes.json');
}

export function loadApprovedPrefixes(): ApprovedPrefix[] {
  const file = approvedPrefixFile();
  if (!file) return [];
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { prefixCache = { key: `${file}:0`, list: [] }; return []; }
  const key = `${file}:${mtime}`;
  if (prefixCache?.key === key) return prefixCache.list;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : [];
    const list: ApprovedPrefix[] = [];
    for (const x of arr as Array<Record<string, unknown>>) {
      const prefix = normalizeCmdText(String(x?.prefix ?? ''));
      if (!prefix) continue;
      list.push({ prefix, reason: x?.reason ? String(x.reason) : undefined, ts: Number(x?.ts) || 0 });
    }
    prefixCache = { key, list };
    return list;
  } catch {
    prefixCache = { key, list: [] };
    return [];
  }
}

function saveApprovedPrefixes(list: ApprovedPrefix[]): void {
  const file = approvedPrefixFile();
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list.map((x) => ({ prefix: x.prefix, ...(x.reason ? { reason: x.reason } : {}), ts: x.ts })), null, 2));
  prefixCache = null; // 下次读按新 mtime 重建
}

/** 追加一个「总是允许」前缀(已存在则只刷新 ts;新前缀会去掉旧前缀是它前缀的条目,避免冗余)。 */
export function addApprovedPrefix(prefix: string, reason?: string): ApprovedPrefix[] {
  const p = normalizeCmdText(prefix);
  const list = loadApprovedPrefixes().filter((x) => x.prefix !== p && !x.prefix.startsWith(p + ' '));
  list.push({ prefix: p, ...(reason ? { reason: reason.slice(0, 200) } : {}), ts: Date.now() });
  saveApprovedPrefixes(list);
  return list;
}

export function removeApprovedPrefix(prefix: string): ApprovedPrefix[] {
  const p = normalizeCmdText(prefix);
  const list = loadApprovedPrefixes().filter((x) => x.prefix !== p);
  saveApprovedPrefixes(list);
  return list;
}

/**
 * 检查命令是否命中已授权前缀(用户「总是允许」列表 + 策略文件里的 match:'prefix' allow 规则)。
 * 返回命中的前缀与来源;未命中返回 null。
 */
export function checkApprovedPrefix(cmd: string, cwd: string): { prefix: string; source: 'user' | 'policy'; reason?: string } | null {
  for (const a of loadApprovedPrefixes()) {
    if (prefixMatches(cmd, a.prefix)) return { prefix: a.prefix, source: 'user', reason: a.reason };
  }
  const policy = loadAgentPolicy(cwd);
  if (policy) {
    for (const r of policy.allow) {
      if (r.prefix && prefixMatches(cmd, r.prefix)) return { prefix: r.prefix, source: 'policy', reason: r.reason };
    }
  }
  return null;
}
