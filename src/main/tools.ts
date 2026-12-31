// Tools: shell / read_file / write_file / web_fetch / recall_memory. Port of Swift Tool.swift.
// shell runs cross-platform via child_process.exec (cmd.exe on Windows, /bin/sh elsewhere).
import { exec, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import dns from 'node:dns/promises';
import { grepToolOutput } from './tool-spill';
import { waitFor, formatWaitResult, inferWaitKind, WAIT_KINDS, type WaitKind, type WaitSpec } from './wait-for';
import { formatPathMiss } from './did-you-mean';
import { getRole, roleCatalogText, type RoleToolkit } from './agent-roles';
import { resolvePlaybook, planTeamAssembly, playbookCatalogText, type TeamBudget } from './team-playbooks';
import { registerTeamMeta, closeTeamMeta, getTeamMeta, getTeamStats, teamBudgetStopReason, addTeamReviewRound, setTeamDeliverableCount, recordTemplateUse, recordRolesUse } from './team-meta';
import { cleanupTeamWorktrees, teamWorktreesSummary } from './team-worktree';
import { normalizeReview, collectReviewVerdicts, reviewDecision, buildRevisionPrompt, buildReReviewPrompt, type StageReview } from './team-review';
import { collectTeamDeliverables } from './team-deliverables';
import { buildStageHandoff } from './team-handoff';
import crypto from 'node:crypto';

// 原子写:同目录 tmp 文件 + rename 替换。直接 writeFileSync 覆盖在写一半崩溃/断电时会留下
// 截断损坏的源文件(用户源码!);rename 在同一文件系统上是原子的。tmp 名带随机后缀防并发互踩。
function atomicWriteRaw(p: string, buf: Buffer): void {
  const tmp = `${p}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    if (process.platform === 'win32' && fs.existsSync(p)) fs.unlinkSync(p); // Windows rename 不覆盖已有文件
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败无所谓 */ }
    throw e;
  }
}

// ── 写入保真管线(CRLF 事故 2026-09-29 的根修)──
// 项目文件常见形态 = CRLF + 无 BOM(Windows 仓库)。此前两条路都会污染,逼模型绕道
// shell/PowerShell(PowerShell 又有 BOM/全局替换/`r`n 转义三连坑,详见用户事故记录):
//   1. edit_file 失配:模型 old_string 用 \n,文件实际 \r\n,差一个 \r 匹配不上
//   2. write_file 覆盖:CRLF 文件被写成 LF,产生全文件 diff 噪声
// 根修 = 让 edit_file/write_file 在 CRLF/BOM 文件上天然可用,消灭绕道的理由。
// Write-fidelity: edits preserve the file's BOM & CRLF style; write_file keeps BOM too.
// 禁止覆盖的二进制后缀(文本工具误写会损坏文件)。
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.pdf', '.zip', '.gz', '.tgz', '.7z', '.rar', '.exe', '.dll', '.dylib', '.so', '.bin', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.mov', '.wav', '.flac', '.sqlite', '.db', '.p8', '.keystore', '.jks', '.sr']);
function isBinaryPath(p: string): boolean {
  return BINARY_EXTS.has(path.extname(p).toLowerCase());
}
// 检测 BOM 前缀字节(UTF-8 / UTF-16LE / UTF-16BE),无则返回 null。
function bomPrefix(buf: Buffer): Buffer | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return Buffer.from([0xef, 0xbb, 0xbf]);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return Buffer.from([0xff, 0xfe]);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from([0xfe, 0xff]);
  return null;
}
// edit_file 专用:替换后的文本按原文件风格编码回字节(保 BOM + 保 CRLF)。
// UTF-16 文件不重编码(decodeBuffer 已转 UTF-8 字符串,写回会丢双字节形态)——
// 这种文件交给报错提示,不在字符串层硬修。
function encodeWithStyle(buf: Buffer, text: string): Buffer | null {
  const bom = bomPrefix(buf);
  const utf16 = bom && bom.length === 2;
  if (utf16) return null; // UTF-16 保真超出字符串工具能力,拒绝并提示
  const crlf = buf.includes(13); // 含任何 \r 即视为 CRLF 系文件
  const out = crlf ? text.replace(/\r?\n/g, '\r\n') : text;
  const body = Buffer.from(out, 'utf8');
  return bom ? Buffer.concat([bom, body]) : body;
}
function atomicWrite(p: string, content: string): void {
  atomicWriteRaw(p, Buffer.from(content, 'utf8'));
}
import type { Provider, ToolDef } from './glm';
import { supervisorComplete } from './glm';
import { buildVisionMessages, formatVisionVerdict, looksLikeVisionUnsupported, parseVisionVerdict } from './visual-verify';
import { diagnoseAfterEdit, diagnosticsReport } from './diagnostics';
import { fuzzyEdit } from './edit-match';
import { testAfterEdit } from './auto-test';
import { autoVisualAfterEdit } from './auto-visual';
import { resolveModelRoute } from './model-router';
import { assessEvidence, canComplete, evaluateIntentAssertions, formatIntent, formatIntentList, recordEvidence, refreshIntentSpend } from './intent-ledger';
import { ASSERTION_MAX, parseAssertions } from './assertions';
import { classifyAction, decideTrust, findToolStat, formatTrustReport } from './trust-dial';
import { formatUsageStats } from '../shared/usage-format';
import { t } from '../shared/i18n';
import { rankGrepHits, type GrepHit } from './search-rank';
import * as store from './store';
import { getSettings, snapshot } from './settings';
import { privacyGate } from './privacy-gate';
import { takeSnapshot } from './snapshots';
import type { ChatMsg, ConfigSnapshot, SandboxMode, ConfirmMeta } from '../shared/types';
import { checkAgentPolicy } from './agent-policy';
import { wrapShell, isSandboxViolation, isSeatbeltSetupFailure, formatSandboxDenial, sandboxActive } from './sandbox';
import { compactHistory } from './AgentLoop';
import { closeBoard, ensureBoard, getBoard } from './blackboard';

// Sanitize error messages before returning to the LLM — strip absolute paths and stack traces
// that could leak system info. The LLM only needs the gist (permission denied / not found / etc.).
// 错误信息脱敏:去掉绝对路径(可能含用户名/目录结构)和堆栈,只留可读部分。
function sanitizeError(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  return msg
    .replace(/(?:\/[\w.@-]+)+\/?/g, '<path>') // 绝对路径 → <path>
    .replace(/(?:[A-Z]:\\[^<>:"|?*\r\n]*)/g, '<path>') // Windows 路径
    .replace(/at .+:\d+:\d+/g, '') // 堆栈行
    .trim()
    .slice(0, 300);
}

// Shell-quote a string for safe interpolation into a command (used by custom tools).
// 双引号包裹 + 转义特殊字符,防止 LLM 注入 shell 命令。
function shellQuote(s: string): string {
  return '"' + String(s).replace(/(["$`\\])/g, '\\$1') + '"';
}

// SSRF 防护:判断 hostname 是否为内网/本地/保留地址。
// 覆盖:IPv4 私有段(10/8、172.16/12、192.168/16)、loopback(127/8)、link-local(169.254/16)、
// CGNAT(100.64/10)、0.0.0.0/8、IPv6 loopback/ULA、.local mDNS、metadata 元数据端点。
function isPrivateHost(host: string): boolean {
  // IPv6 方括号剥离
  const h = host.replace(/^\[|\]$/g, '');
  // IPv4 数字提取(去掉 IPv6 映射前缀 ::ffff:)
  const v4Match = h.match(/^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Match) {
    const ip = v4Match[1];
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 127) return true;                         // 0.0.0.0/8、127.0.0.0/8 (loopback)
    if (a === 10) return true;                                      // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true;              // 172.16.0.0/12
    if (a === 192 && b === 168) return true;                       // 192.168.0.0/16
    if (a === 169 && b === 254) return true;                       // 169.254.0.0/16 (link-local + cloud metadata)
    if (a === 100 && b >= 64 && b <= 127) return true;             // 100.64.0.0/10 (CGNAT)
    return false;
  }
  // IPv6 loopback / ULA
  if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true;       // IPv6 ULA fc00::/7
  if (h.startsWith('fe80')) return true;                            // IPv6 link-local
  // 主机名
  if (h === 'localhost') return true;
  if (h.endsWith('.local')) return true;
  if (h.endsWith('.internal')) return true;
  return false;
}

// 检查一个已解析的 IP 地址字符串是否为私有/保留地址。
// 与 isPrivateHost 不同,此函数接收 DNS 解析后的实际 IP,防止 DNS rebinding 攻击。
function isPrivateIP(ip: string): boolean {
  // IPv4
  const v4Match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4Match) {
    const [a, b] = [Number(v4Match[1]), Number(v4Match[2])];
    if (a === 0 || a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe80')) return true;
  // IPv6 表达的 IPv4 地址(::ffff:x.x.x.x)
  const mapped = lower.match(/::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isPrivateIP(mapped[1]);
  return false;
}

// SSRF 强化检查:解析 DNS → 验证所有解析结果 IP 都不是内网地址。
// 防止 DNS rebinding:攻击者第一次解析为公网 IP(通过 hostname 检查),实际 fetch 时解析到内网。
async function assertSafeHost(hostname: string): Promise<{ ok: boolean; reason?: string }> {
  const h = hostname.toLowerCase();
  // 第一层:hostname 字符串检查(快速路径)
  if (isPrivateHost(h)) return { ok: false, reason: `安全限制:不允许访问内网地址(${h})` };
  // 如果是 IP 字面量,不需要 DNS 解析
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h.includes(':')) {
    if (isPrivateIP(h)) return { ok: false, reason: `安全限制:不允许访问内网地址(${h})` };
    return { ok: true };
  }
  // 第二层:DNS 解析 → 检查所有 A/AAAA 记录
  try {
    const addrs = await dns.resolve4(h).catch(() => [] as string[]);
    const addrs6 = await dns.resolve6(h).catch(() => [] as string[]);
    const all = [...addrs, ...addrs6];
    if (all.length === 0) return { ok: true }; // 解析不到 → 让 fetch 自己报错
    for (const ip of all) {
      if (isPrivateIP(ip)) return { ok: false, reason: `安全限制:${h} 解析到内网地址(${ip}),拒绝访问` };
    }
  } catch {
    // DNS 解析失败 → 让 fetch 处理(不是 SSRF,只是域名不存在)
  }
  return { ok: true };
}

// Context threaded into every tool.run — cwd for relative paths + the shell confirm callback.
// spawn/signal only used by dispatch_agent (Direct injects them so it can start a sub-agent loop);
// every other tool ignores them。convId 用作快照 scope(write_file/edit_file 改前存原文)。
export type SubEngine = 'direct' | 'claudeCode' | 'codex';
// sub-agent 的 history 注入策略(P1)。默认 'none' = 完全独立,最便宜。
// last_n_turns(n) = 取 parent 最近 n 轮 user/assistant 注入子 agent 头部。
// summary_only = 跑一次 LLM 摘要 parent history 注入子 agent(成本高,慎用)。
// full_history = parent 全量 history 注入子 agent(可能很贵)。
export type SpawnScope = 'none' | 'last_n_turns' | 'summary_only' | 'full_history';
export type SpawnScopeConfig =
  | { mode: 'none' }
  | { mode: 'last_n_turns'; n: number }
  | { mode: 'summary_only' }
  | { mode: 'full_history' };

export interface ToolCtx {
  cwd: string;
  /** 成员名(team/workflow 成员运行时注入;用于黑板缓存归属标注) */
  memberName?: string;
  /** 所属团队 id(team/workflow 成员运行时注入;驱动黑板读工具注入与探查缓存) */
  teamId?: string;
  // meta 带「为什么问」:agent.policy 命中 / cwd / 来源,供 Guardian 审查、前缀白名单与弹窗展示(P0-1/P0-2)。
  confirm: (cmd: string, meta?: ConfirmMeta) => Promise<boolean>;
  // ask_user 决策卡回调:agent 需要用户拍板时弹出结构化选项卡,阻塞等用户答案。
  // / ask_user callback: pops the structured decision card and blocks until the user answers.
  ask?: (a: {
    question: string;
    options: { label: string; description?: string }[];
    multiSelect?: boolean;
    signal?: AbortSignal;
  }) => Promise<string>;
  // DedupeGuard:turn 级工具调用去重状态(runAgentLoop 生命周期内创建/持有,跨 turn 不复用)。
  // key = toolName + 规范化参数;value = { count, lastResult }。由 AgentLoop 内部读写,引擎/工具不碰。
  // 离线调用(烟囱/工具直跑)可不传 → 守卫关闭。
  dedupe?: {
    window: Map<string, { count: number; lastResult: string; lastStep: number }>;
    step: number; // 单调递增调用序号(跨 batch 累计)
  };
  spawn?: (a: {
    prompt: string;
    signal: AbortSignal;
    engine?: SubEngine;
    // 子 agent 用的模型(仅 Direct 引擎生效)。不传 = 复用主 agent 的 model。
    model?: string;
    // 团队进化 1:role 命中角色库时套用该角色的专业提示词/交付物格式(引擎侧解析)
    role?: string;
    // P1:子 agent 拿到多少 parent history。默认 'none'(完全独立)。
    scope?: SpawnScopeConfig;
    // parent history:spawn 实现方用来按 scope 切片,不传给子 agent 自身。
    parentHistory?: ChatMsg[];
    // parent provider/snap:仅 summary_only 需要(调 LLM 摘要时用)。
    parentProvider?: Provider;
    parentSnap?: ConfigSnapshot;
  }) => Promise<string>;
  // P2:AgentTeams 调度。给定 teamId + memberNames + message,实现方负责跑每个 member 并把结果串成文本。
  // broadcast 时返回多成员拼接结果;send 单成员时返回该成员结果。
  teamRun?: (a: { teamId: string; memberNames: string[]; message: string }) => Promise<{ text: string; answers: Map<string, string> }>;
  // 团队进化 5:成员间提问(team_ask)的宿主转发。teams.ts runMember 注入:校验目标成员、限次数(每次执行 3 次)、
  // 禁止嵌套提问(被问的成员不能再 team_ask),把目标成员的回答作为工具结果返回。不传 = 当前上下文不支持提问。
  teamAsk?: (a: { teamId: string; from: string; to: string; question: string }) => Promise<string>;
  signal?: AbortSignal;
  convId?: string;
  // 当前 turn id:层间压缩(dag-executor)等拿不到 conv.turns 的场景用来给 spill 存证挂轮次。
  // current turn id — lets mid-level compaction (dag-executor) attribute spill events to a turn.
  turnId?: string;
  // 跨项目记忆开关:显式 false = recall_memory 只检索本会话(+无归属全局记忆)。
  // cross-project memory switch threaded from conversation so recall can self-restrict.
  crossProjectMemory?: boolean;
  sandbox?: SandboxMode; // 沙箱级别:readOnly 拦截写工具,workspaceWrite 限制 cwd 内写
  // 会话来源通道:feishu/wecom(机器人桥创建的会话)。本地频道会话不传。
  // feishu/wecom_send_file 据此门控:非对应通道的工具直接从工具列表隐藏(防 LLM 在普通会话误调)。
  channel?: 'feishu' | 'wecom';
  // 任务清单卡(todo_write)等工具向 UI 发结构化事件的出口。引擎侧接到 onEvent;
  // 子 agent(readOnlyTools)不传 emit —— 子任务不污染主会话的清单卡。
  emit?: (e: import('../shared/types').AgentEvent) => void;
  // codemode(代码编排)的嵌套工具集:引擎组装工具列表后回填,供沙箱脚本调用。
  // Nested tool table for the codemode tool: engines backfill it after assembling the tool list.
  nestedTools?: readonly Tool[];
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnly?: boolean; // 只读工具可同轮并发执行;写工具(shell/write_file/edit_file)留空 → 串行
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<string>;
}

// OpenAI function-calling definition.
export function toolDef(t: Tool): ToolDef {
  return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } };
}

// ── 必填参数校验 + 参数别名归一化(2026-11-20)──
// 数据依据:近 30 天 41.8 万条事件里,「工具调用参数完全为空」共 2617 次,其中约 1000 次
// 是该工具明明有必填字段(shell 695 / browser_eval 159 / edit_file 62 / read_file 28 …),
// 按模型归因 —— glm-5.3-flash 占 695/699 的 shell 空参,分布在 54 个会话,不是偶发。
// 旧行为:arguments='' → JSON.parse('' || '{}') → args={} → 落到工具内部
// `exec('')` 抛 `TypeError [ERR_INVALID_ARG_VALUE]: The argument 'file' cannot be empty`,
// 模型拿到一条与自己动作无关的 Node 栈信息,只能靠猜重试。
// 现在:在唯一的执行收口处校验 required,缺参就回一条指明"缺哪个字段、该传什么"的提示,
// 让模型一轮自愈;顺带把常见同义词(cmd/file_path/href)归一化,少掉一类纯口径失败。
// / Validate `required` at the execution choke point so an empty-args tool_call returns an
// actionable message instead of a Node TypeError raised from inside the tool.
const ARG_ALIASES: Record<string, Record<string, string[]>> = {
  shell: { command: ['cmd', 'script', 'shell', 'bash', 'commandLine'] },
  read_file: { path: ['file_path', 'filePath', 'filename', 'file'] },
  write_file: { path: ['file_path', 'filePath', 'filename', 'file'] },
  edit_file: { path: ['file_path', 'filePath', 'filename', 'file'] },
  web_fetch: { url: ['href', 'link', 'uri'] },
  wait_for: { target: ['path', 'file', 'port', 'pattern_target'] },
};

export function normalizeAliasArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const map = ARG_ALIASES[name];
  if (!map) return args;
  let out = args;
  for (const [canonical, aliases] of Object.entries(map)) {
    const cur = out[canonical];
    if (cur !== undefined && cur !== null && String(cur).trim() !== '') continue;
    for (const a of aliases) {
      const v = out[a];
      if (v === undefined || v === null || String(v).trim() === '') continue;
      if (out === args) out = { ...args };
      out[canonical] = v;
      break;
    }
  }
  return out;
}

// 缺参提示:列出字段名 + 该字段的说明(取自 schema),让模型不用回查工具表就能补对。
function missingRequiredArgs(tool: Tool, args: Record<string, unknown>): string[] {
  const req = (tool.parameters as { required?: unknown }).required;
  if (!Array.isArray(req) || !req.length) return [];
  const miss: string[] = [];
  for (const k of req) {
    if (typeof k !== 'string') continue;
    const v = args[k];
    if (v === undefined || v === null) miss.push(k);
    else if (typeof v === 'string' && !v.trim()) miss.push(k);
  }
  return miss;
}

function argHintText(tool: Tool, missing: string[]): string {
  const props = ((tool.parameters as { properties?: Record<string, { description?: string; type?: string }> }).properties) ?? {};
  return missing.map((k) => {
    const p = props[k];
    const desc = p?.description ? ` — ${p.description}` : '';
    return `   • ${k} (${p?.type ?? 'string'})${desc}`;
  }).join('\n');
}

/**
 * 执行前的参数闸:返回 null = 放行;返回字符串 = 直接作为工具结果回给模型。
 * 空参给专项提示(流式丢参),部分缺参逐字段指出。都在工具内部抛异常之前拦下。
 * 调用方应先用 normalizeAliasArgs() 归一化别名,再调本函数。
 * / Returns null when the call may proceed, or the message to send back to the model.
 */
export function guardToolArgs(tool: Tool, args: Record<string, unknown>): string | null {
  const missing = missingRequiredArgs(tool, args);
  if (!missing.length) return null;
  const got = Object.keys(args);
  if (!got.length) {
    const typed = Object.keys(((tool.parameters as { properties?: object }).properties) ?? {}).join(', ');
    return (
      `⚠️ 这次调用没有携带任何参数(流式传输丢了 arguments),${tool.name} 需要:${missing.join(', ')}\n` +
      `  参数说明:\n${argHintText(tool, missing)}\n` +
      (typed ? `  该工具支持的参数:${typed}\n` : '') +
      `→ 请重新调用 ${tool.name} 并带上参数。如果本来就不需要参数,说明这个工具选错了。`
    );
  }
  return (
    `⚠️ ${tool.name} 缺少必填参数:${missing.join(', ')}\n` +
    `  参数说明:\n${argHintText(tool, missing)}\n` +
    `  本次只传了:${got.join(', ')}(字段名要和上面一致)\n` +
    `→ 补齐后重新调用。`
  );
}

// Shared shell runner (the shell tool uses it). exec picks the platform shell automatically:
// process.env.ComSpec (cmd.exe) on Windows, /bin/sh on unix. Raised maxBuffer so big outputs survive.
// 120s default — 30s killed real work (npm install / builds). Still bounded so a runaway can't hang.
//
// Windows 编码修复:cmd.exe 默认 codepage 936 (GBK),中文输出 toString('utf8') 会乱码。
// 修复策略:Windows 下用 `chcp 65001` 切换到 UTF-8 codepage,再用 execFile 直接捕获 Buffer,
// 通过 decodeBuffer 转码(复用 read_file 的编码检测逻辑)。
export function shellExec(
  command: string,
  cwd: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
  opts: { sandbox?: SandboxMode; convId?: string; profileDir?: string } = {},
): Promise<string> {
  // P0-4:按沙箱档位包装命令(macOS Seatbelt;其他平台降级)。缺省读设置;fullAccess 不套。
  const mode: SandboxMode = opts.sandbox ?? getSettings().sandbox ?? 'workspaceWrite';
  const w = wrapShell(command, cwd, mode, { convId: opts.convId, profileDir: opts.profileDir });
  if (w.blocked) return Promise.resolve(w.blocked);
  const notice = w.notice ? `[sandbox] ${w.notice}\n` : '';
  return execShellOnce(w.cmd, cwd, timeoutMs, signal).then(async (out) => {
    // Seatbelt 自身应用失败(外层已受限/被禁用):自动降级重跑一次,不让所有命令都报沙箱错。
    if (w.wrapped && isSeatbeltSetupFailure(out)) {
      const fallback = await execShellOnce(command, cwd, timeoutMs, signal);
      return `${notice}[sandbox] Seatbelt 无法应用,本条已自动降级为无沙箱执行。\n${fallback}`;
    }
    return notice + out;
  });
}

function execShellOnce(command: string, cwd: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<string> {
  // Windows:前缀 chcp 65001 切换 codepage,避免 GBK 中文乱码
  const isWin = process.platform === 'win32';
  const finalCmd = isWin ? `chcp 65001 >nul 2>nul & ${command}` : command;

  return new Promise((resolve) => {
    const child = exec(
      finalCmd,
      { cwd: cwd || undefined, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err && err.killed) {
          // 超时不再"清空重来":旧实现只回一句 [超时,已终止],把已跑出来的 stdout/stderr 全扔了 ——
          // 模型看不到命令跑到哪一步,只能原样重跑,近30天 DedupeGuard 因此拦下 589 次重复调用。
          // 现在回吐尾部输出(往往已含构建结论/报错),并直接给三条下一步,把"重跑"引出死循环。
          // / Keep the partial output: the old branch threw away everything the command had already
          // printed, so the model could only re-run it verbatim (589 DedupeGuard hits in 30 days).
          const secs = Math.round(timeoutMs / 1000);
          const partial = ((stdout || '') + (stderr || '')).trim();
          const tail = partial.length > 6000 ? partial.slice(-6000) : partial;
          resolve(
            `[⏳ 超时 ${secs}s,已终止 —— 命令未执行完]\n` +
            (tail
              ? `超时前已产生的输出(尾部 ${tail.length.toLocaleString()} 字符,结论可能已在这里):\n${tail}\n`
              : '超时前没有任何输出。\n') +
            `[exit timeout]\n` +
            `下一步(⚠️ 不要用完全相同的参数重跑):\n` +
            `1) 这条命令确实是长任务 → 原样重发,但加 timeout=${Math.min(900, Math.max(120, secs * 3))}(秒,上限 900);\n` +
            `2) 若在等外部进程/构建/服务就绪 → 用 wait_for(until=log_match|port_open|process_exit),不要 sleep;\n` +
            `3) 也可以后台跑(nohup <cmd> > /tmp/run.log 2>&1 &),再用 wait_for(until=log_match, target=/tmp/run.log) 盯日志;\n` +
            `4) 若上面的输出已经说明任务完成,直接采信,不必重跑。`,
          );
          return;
        }
        // Windows 下即使 chcp 65001,某些程序仍输出 GBK(如 dir、ipconfig)。
        // 如果 stdout 含乱码特征(替换字符 \uFFFD),尝试从 latin1 重新解码。
        let out = (stdout || '') + (stderr || '');
        if (isWin && out.includes('\uFFFD')) {
          // 乱码检测:可能是因为 child 进程输出了非 UTF-8 字节但被 exec 以 utf8 强解码
          // 此时无法可靠恢复原始字节,但至少 chcp 65001 前缀已覆盖大多数场景
        }
        const code = err ? (err as NodeJS.ErrnoException & { code?: number | string }).code ?? 1 : 0;
        if (err && code !== 0) out = `[exit ${code}] ${out}`;
        if (!out.trim()) out = '(无输出)\n';
        // 尾部 exit code:0 也显式回显,让模型不用猜"空输出=成功还是没跑"
        resolve(`${out}\n[exit ${code}]\n`);
      },
    );
    // 支持 abort:用户点"停止"时杀掉正在跑的子进程。
    // 必须在 child 正常退出时 removeEventListener,否则 dead listener 永久挂在 AbortSignal 上。
    if (signal) {
      if (signal.aborted) child.kill('SIGKILL');
      else {
        const onAbort = (): void => { void child.kill('SIGKILL'); };
        signal.addEventListener('abort', onAbort, { once: true });
        child.on('close', () => signal.removeEventListener('abort', onAbort));
      }
    }
  });
}

// ── git 仓库越界守卫 ──
// 2026-09-08 事故:会话 cwd 在 KinetTask,但 shell 工具每次调用重置 cwd 且 AI 全程用绝对路径
// cd 到别的仓库提交。"cd /path/to/other/repo && git commit" 对 conv.cwd 没有任何从属校验。
// 这里在执行前抽出命令里的 git 仓库路径,与会话 cwd 解析到同一仓库顶点比对,不一致就拒绝,
// 把"跨仓库操作"变成显式确认而不是静默成功。
// Git repo escape guard: extract the git repo referenced by the command (cd prefix or -C flag)
// and compare its toplevel with the conversation cwd's toplevel; refuse on mismatch.
function gitRepoRoot(startCwd: string): string | null {
  try {
    const r = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: startCwd, timeout: 5000, encoding: 'utf8' });
    return path.resolve(r.trim());
  } catch {
    return null; // 不是 git 仓库 → 不归这个守卫管
  }
}

// 从一条 shell 命令里提取"git 最终落在哪个目录"。覆盖三种形态:
// 1. cd <dir> && git ...        (链式,取最后一个 cd)
// 2. git -C <dir> ...           (git 自带旗标)
// 3. git ...                    (裸调用 → 用 shell 的起始 cwd)
function commandGitDir(cmd: string, startCwd: string): string | null {
  // cd 链:取最后一个 cd 的目标(&& 或 ; 分隔的片段里)
  const segs = cmd.split(/&&|\|\||;/).map((s) => s.trim());
  let dir = startCwd;
  let sawGit = false;
  for (const seg of segs) {
    const cd = seg.match(/^cd\s+(.+?)(\s*#.*)?$/i);
    if (cd) {
      const target = cd[1].trim().replace(/^["']|["']$/g, '');
      dir = path.isAbsolute(target) ? target : path.resolve(dir, target);
      continue;
    }
    if (/(^|\s)git(\s|$)/.test(seg)) {
      sawGit = true;
      const cFlag = seg.match(/git\s+-C\s+(\S+)/);
      if (cFlag) {
        const target = cFlag[1].replace(/^["']|["']$/g, '');
        dir = path.isAbsolute(target) ? target : path.resolve(dir, target);
      }
    }
  }
  return sawGit ? dir : null;
}

// 返回拒绝原因;null = 放行(非 git 写操作 / 仓库一致 / 无法判定)。
export function gitCrossRepoViolation(cmd: string, convCwd: string): string | null {
  // 只拦写操作:commit/push/tag/merge/rebase/reset/clean/checkout 等。
  // 只读的 status/log/diff/branch 允许在任意仓库跑(探查别的仓库是合法需求)。
  if (!/\bgit\b[^&|;]*\b(commit|push|tag|merge|rebase|reset|clean|cherry-pick|revert|am|apply)\b/.test(cmd)) return null;
  const gitDir = commandGitDir(cmd, convCwd);
  if (!gitDir) return null;
  const convRoot = gitRepoRoot(convCwd);
  const cmdRoot = gitRepoRoot(gitDir);
  // 两边都能解析出仓库顶点且不同 → 明确越界
  if (convRoot && cmdRoot && path.resolve(convRoot) !== path.resolve(cmdRoot)) {
    return `命令要把 git 写操作落在 ${cmdRoot},但本会话的项目仓库是 ${convRoot} — 疑似跨项目误操作。如确需操作其它仓库,请在命令里明确说明目标项目并重新提交。`;
  }
  // 会话目录不是仓库但命令目标是仓库 → 同样值得拦(更可疑)
  if (!convRoot && cmdRoot) {
    return `本会话工作目录 ${convCwd} 不是 git 仓库,但命令要把 git 写操作落在仓库 ${cmdRoot} — 疑似跨项目误操作。如确需操作该仓库,请显式确认。`;
  }
  return null;
}

const shell: Tool = {
  name: 'shell',
  description: '在用户电脑上执行 shell 命令(文件操作、git、系统信息等)。执行前会请求用户确认。Windows 上走 cmd.exe,其它系统走 /bin/sh。默认 120 秒超时。首次跑某个任务、又无法判断它要多久时,直接给 timeout=300(上限 900):多等一分钟的代价,远小于到点被杀后从头重跑。已知的长任务(依赖安装 npm/pip/cargo install、构建 cargo build/gradle/xcodebuild/docker build、全盘 find、日志回放、训练/压缩)必须显式给 timeout。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的 shell 命令' },
      timeout: { type: 'number', description: '超时秒数(默认 120,上限 900)。拿不准就填 300 —— 这是本参数的默认建议值,不要因为"不确定要多久"就省略它。已知长任务(安装/构建/全盘扫描/日志回放)按经验给足。' },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    // 别名 cmd/script 已在 AgentLoop 归一化;这里兜住直接调用方与异常类型。
    const raw = (args.command ?? args.cmd) as unknown;
    const cmd = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
    if (!cmd.trim()) {
      return '⚠️ 缺少 command:shell 需要一条命令字符串。若想读文件用 read_file,看目录用 shell(ls <dir>),搜内容用 grep。';
    }
    // 宿主自杀守卫:先于 git 守卫和 confirm —— 两次误杀事故(2026-09-14/10-15)的机械闸。
    const killHit = hostKillViolation(cmd);
    if (killHit) return `🚫 已拦截 — ${killHit}`;
    // git 跨仓库写操作守卫:先于用户 confirm 弹出,消息里带两个仓库路径,用户自己判断放不放行。
    const violation = gitCrossRepoViolation(cmd, ctx.cwd);
    if (violation) return `🚫 已拦截 — ${violation}`;
    // 声明式策略(2026-10 P2,OpenShell 式最小版):仓库根/用户级 agent.policy.json 静态闸。
    // deny 直接拒不弹窗;ask 强制确认(消息标注来源规则)。文件不存在 = 零开销旁路。
    const pv = checkAgentPolicy(cmd, ctx.cwd);
    if (pv.action === 'deny') {
      return `🚫 已被 agent.policy.json 拦截 — ${pv.reason ?? '命中 deny 规则'}(规则文件: ${pv.source})`;
    }
    const finalCmd = enforceBackgroundOpen(cmd);
    const ok = await ctx.confirm(pv.action === 'ask' ? `⚠️ 策略要求确认(${pv.reason ?? '命中 ask 规则'}):\n${finalCmd}` : finalCmd, {
      cwd: ctx.cwd, ruleAction: pv.action, ruleReason: pv.reason, ruleSource: pv.source, source: 'shell',
      convId: ctx.convId, rawCmd: finalCmd,
    });
    if (!ok) return `❌ 用户拒绝执行: ${finalCmd}`;
    // 焦点守卫:命令若抢了前台(启动 app/panel/simctl 等),执行完自动把前台还给用户
    // 长任务豁免:xcodebuild/burst/boot 等待/系统安装类命令天然 300s+,120s 硬杀会制造
    // "源码已修但 binary 仍旧"的验证幻觉(2026-10-12 事故:超时杀掉 xcodebuild,agent 拿旧
    // binary 验证数小时)。命中长任务特征 → 600s;其余维持 120s。
    const longTask = /xcodebuild|swift build|gradle|\.gradlew|ninja|cmake --build|burst|boot |等待|restart|reboot|hdiutil|productbuild|xcrun altool/i.test(cmd);
    // 显式 timeout 优先:近 30 天 1027 次超时、28.5 小时纯等待,去重后 921 条不同命令 ——
    // 不是"重跑同一句",而是大量命令本来就超过 120s(find ~ / grep -r 全盘 / simctl log show),
    // 模型没有任何办法声明"这条要跑 5 分钟",只能被杀掉再换写法重来。
    // / An explicit per-call timeout beats pattern-guessing: 1027 timeouts / 28.5h in 30 days
    // across 921 distinct commands proves these were genuinely long, not retry loops.
    const reqSec = Number(args.timeout);
    const explicitMs = Number.isFinite(reqSec) && reqSec > 0 ? Math.min(900, Math.max(1, reqSec)) * 1000 : 0;
    const budgetMs = explicitMs || (longTask ? 600_000 : 120_000);
    // P0-4:shell 走 OS 级沙箱(macOS Seatbelt;其他平台降级)。ctx.sandbox 由引擎按设置注入。
    const sbMode: SandboxMode = ctx.sandbox ?? getSettings().sandbox ?? 'workspaceWrite';
    let out = await guardFocus(finalCmd, () => shellExec(finalCmd, ctx.cwd, budgetMs, ctx.signal, { sandbox: sbMode, convId: ctx.convId }));
    // 违规识别与可重试:被沙箱拒绝 → 结构化说明;经确认桥问一次「本次脱离沙箱重跑」。
    if (sandboxActive(sbMode) && isSandboxViolation(out) && !isSeatbeltSetupFailure(out)) {
      const retryOk = await ctx.confirm(
        `⚠️ 沙箱拒绝了这条命令(写工作区外文件或访问非 localhost 网络),是否脱离沙箱重跑一次?\n${finalCmd}`,
        { cwd: ctx.cwd, source: 'sandbox', convId: ctx.convId, rawCmd: finalCmd },
      );
      if (!retryOk) return formatSandboxDenial(out, sbMode);
      const retryOut = await guardFocus(finalCmd, () => shellExec(finalCmd, ctx.cwd, budgetMs, ctx.signal, { sandbox: 'fullAccess', convId: ctx.convId }));
      out = `[sandbox] 用户已确认本次脱离沙箱重跑(原命令被 ${sbMode} 沙箱拒绝)。\n${retryOut}`;
    }
    // 时间戳头:LLM 手算 epoch 窗口必错(实测 DB 查询查空→误判"没事件"),直接把当前时刻喂给它。
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const header = `[now: ${stamp} | epoch=${Math.floor(Date.now() / 1000)}]\n`;
    // P1-5: 删除 shell 独立的 20000 字符硬截 —— 统一由 AgentLoop 的 token 预算层按 shell 配额(3000 token)
    // 截断并按同阈值落盘全文(spill),避免两层口径不一致导致模型看到半截又无法按预算回捞。
    // (UI 侧仍由 STEP_RESULT_UI_LIMIT 截断,事件存证仍由 EVENT_RESULT_CAP 截断。)
    const trimmed = header + out;
    // 隐私闸:shell 输出同样会进对话 → 出网。开启时检测命中走 confirm(拒绝则不出网)。
    const blocked = await privacyGate(trimmed);
    if (blocked) return blocked;
    // 裸 sleep 提示:近30天有 2287 次「命令就是 sleep N」、合计 40 小时盲等。不拦命令(有时
    // 只是对齐动画节奏),只在结果尾部点一句 —— 模型下次看到就会改用 wait_for。
    // / Nudge, not block: pure `sleep N` accounted for 40h of blind waiting in 30 days.
    const bare = /^\s*sleep\s+([\d.]+)\s*;?\s*$/.exec(finalCmd);
    return bare
      ? `${trimmed}\nℹ️ 这是裸 sleep ${bare[1]}s 盲等。若要等外部进程/服务/构建就绪,用 wait_for(until=port_open|log_match|process_exit|file_exists),条件一满足就返回,不必把时间睡满。`
      : trimmed;
  },
};

// ── wait_for:条件等待,替代裸 sleep 盲等 ──
// 真实数据:近30天 shell 里「命令就是 sleep N」2287 次 / 40.1 小时,含 sleep 的脚本 6747 次 /
// 67.2 小时(sleep 175 这类还会直接撞上 120s 工具超时)。模型没有"等条件"的原语,只能睡满固定
// 时长再醒来问一次 —— 睡短了要多轮,睡长了纯浪费,还可能超时失败。
// 本工具把"等固定时间"换成"等条件成立":命中即返回并带回证据(日志行/端口/进程状态),超时也
// 带回最后观察,模型不用再补一次 tail/ps 才知道发生了什么。
// / Replace fixed sleeps with condition polling: return on hit with evidence, or on timeout with
// the last observation — so the next decision is informed instead of blind.
const WAIT_DEFAULT_POLL: Record<string, number> = {
  port_open: 0.5, log_match: 1.5, file_exists: 1, file_absent: 1, file_stable: 0.8, process_exit: 2, command_ok: 3,
};

const waitForTool: Tool = {
  name: 'wait_for',
  description:
    '等待某个条件成立再继续(替代 shell sleep 盲等)。命中立即返回,并带回证据(匹配到的日志行/端口握手/文件大小);超时也带回"最后看到了什么",以便判断是延长、换思路还是本来就没起来。'
    + '典型:等构建出结论(until=log_match, pattern="BUILD SUCCEEDED|error:")、等服务可连(until=port_open, target="127.0.0.1:3000")、等进程退出(until=process_exit, target=xcodebuild)、等导出文件写完(until=file_stable)。'
    + '⚠️ 不要用 shell "sleep N" 来等待 —— 那会把固定时长睡满,且 N 大于工具超时会直接失败。',
  parameters: {
    type: 'object',
    properties: {
      until: {
        type: 'string',
        enum: WAIT_KINDS,
        description: '条件类型:port_open(TCP 可连接) / log_match(日志出现匹配行) / file_exists / file_absent / file_stable(大小与时间戳不再变化=写完) / process_exit(进程已退出) / command_ok(自定义命令退出码 0,需用户确认)。省略时按参数推断:给了 pattern 即 log_match,target 是 host:port 即 port_open',
      },
      target: {
        type: 'string',
        description: 'port_open → "host:port" 或 "3000";log_match/file_* → 文件路径;process_exit → 进程名关键字(如 xcodebuild);command_ok → 要反复执行的探测命令',
      },
      pattern: { type: 'string', description: 'log_match 用的正则(大小写不敏感),如 "BUILD SUCCEEDED|error:"' },
      timeout_s: { type: 'number', description: '最长等待秒数,默认 120,上限 900' },
      poll_s: { type: 'number', description: '轮询间隔秒,默认按类型 0.5~3;一般不用填' },
    },
    required: ['target'],
  },
  readOnly: true,
  async run(args, ctx) {
    // until 可省略:实测模型两次只给了 pattern+target,意图毫无歧义却撞"参数不对"重来一轮。
    // inferWaitKind 只认能唯一确定的组合,其余照样报错(见 wait-for.ts)。
    const kind = inferWaitKind(args) as WaitKind;
    const target = String(args.target ?? '').trim();
    const timeoutMs = Math.min(900_000, Math.max(1_000, Number(args.timeout_s ?? 120) * 1000));
    const pollMs = Math.max(200, Number(args.poll_s ?? WAIT_DEFAULT_POLL[kind] ?? 1.5) * 1000);
    let runCommand: WaitSpec['runCommand'];
    if (kind === 'command_ok') {
      // 自定义条件会反复执行命令 → 与 shell 同级别把关:自杀守卫 + 用户确认(一次)。
      const kill = hostKillViolation(target);
      if (kill) return `🚫 已拦截 — ${kill}`;
      const ok = await ctx.confirm(`wait_for 会反复执行这条探测命令,直到它退出码为 0:\n${target}`, { cwd: ctx.cwd, source: 'wait_for', convId: ctx.convId });
      if (!ok) return `❌ 用户拒绝执行探测命令: ${target}`;
      runCommand = async (cmd: string) => {
        const out = await shellExec(cmd, ctx.cwd, 15_000, ctx.signal);
        const m = /\[exit (\d+|timeout)\]\s*$/m.exec(out);
        return { ok: m?.[1] === '0', out };
      };
    }
    const spec: WaitSpec = {
      kind,
      target,
      pattern: args.pattern ? String(args.pattern) : undefined,
      timeoutMs,
      pollMs,
      runCommand,
      signal: ctx.signal,
    };
    return formatWaitResult(spec, await waitFor(spec));
  },
};

// ── 前台焦点守卫(macOS):命令执行后把被抢走的前台还给用户 ──
// -gj 只覆盖 LaunchServices 启动层;NSOpenPanel runModal、Simulator、app 内部 NSApp.activate
// 照样抢前台(2026-09-10 KMD 会话测 open panel 时实锤)。守卫:对「可能改变前台」的命令,
// 执行前快照 frontmost,执行后对比,被抢则用 System Events 把原 app 设回前台。
// 跳过:命令本身要截屏(screencapture/screenshot —— 就是要目标 app 在前台)或显式 activate(合法置前通道)。
const FRONTMOST_SCRIPT =
  'tell application "System Events" to get name of first application process whose frontmost is true';
const FOCUS_STEAL_RISK = /\bopen\s|osascript|NSOpenPanel|simctl\s[^;\n]*(\bboot\b|\blaunch\b)/i;
const CAPTURE_INTENT = /screencapture|screenshot/i;

function osascriptOut(script: string, timeoutMs = 2500): Promise<string | null> {
  return new Promise((resolve) => {
    exec(`osascript -e ${JSON.stringify(script)}`, { timeout: timeoutMs }, (err, stdout) =>
      resolve(err ? null : String(stdout).trim()),
    );
  });
}

// 包一层执行:armed 时做 before/after 前台对比,被抢则 restore。静默 best-effort,不产生用户可见报错。
export async function guardFocus(cmd: string, run: () => Promise<string>): Promise<string> {
  const armed =
    process.platform === 'darwin' &&
    FOCUS_STEAL_RISK.test(cmd) &&
    !CAPTURE_INTENT.test(cmd) &&
    !/\bactivate\b/.test(cmd);
  if (!armed) return run();
  const before = await osascriptOut(FRONTMOST_SCRIPT);
  const out = await run();
  const after = await osascriptOut(FRONTMOST_SCRIPT);
  if (before && after && before !== after) {
    // set frontmost(按进程名)比 tell application activate 干净:不触发 launch 语义
    await osascriptOut(
      `tell application "System Events" to set frontmost of (first application process whose name is ${JSON.stringify(before)}) to true`,
    );
  }
  return out;
}

// ── 后台启动强制(macOS 零打扰)──
// 模型经常写裸 `open foo.app`,macOS 的 open 默认激活 app 抢前台,直接把用户正在看的画面切走
// (2026-09-10 用户第二次反馈)。screenshot_window 已经能拍后台窗口,所以启动侧在这里机械补
// -g(不 bring to front)+ -j(隐藏启动),不依赖模型守纪律。规则:
//   1) open ... [-a name | app路径/文件],且未带 -g/-j 时 → 自动补 -gj
//   2) 显式 `osascript ... activate`(用户要求带前台)不拦 —— 那是唯一合法的置前通道
//   3) open -W 等待退出、open . 打开 Finder 目录等一律照补(目录窗口同样不该抢焦点)
// / Background-open enforcement: bare `open` on macOS activates the app and yanks focus.
// screenshot_window already captures background windows, so rewrite bare opens to `-gj`
// mechanically. Explicit osascript activate stays allowed (the sanctioned foreground path).
export function enforceBackgroundOpen(cmd: string): string {
  if (process.platform !== 'darwin') return cmd;
  const lines = cmd.split('\n');
  const rewritten = lines.map((line) => {
    // 只碰行首(含 env=/cd x &&/sudo 前缀后的)真正的 open 命令;echo "open ..." 等不误伤。
    const m = line.match(/^(\s*(?:\w+=[^\s]*\s+)*(?:cd\s+\S+\s+&&\s+|sudo\s+)?)(open\s+)(.+)$/);
    if (!m) return line;
    const flags = m[3];
    // --args 之后是 app 自己的参数(如 -AppleLanguages),不是 open 的 flag —— 只扫 --args 前的段
    const openFlagPart = flags.split(/\s+--args(\s|$)/, 1)[0];
    const openFlags = openFlagPart.split(/\s+/).filter((t) => /^-[a-zA-Z]+$/.test(t));
    const hasG = openFlags.some((t) => t.slice(1).includes('g'));
    const hasJ = openFlags.some((t) => t.slice(1).includes('j'));
    if (hasG && hasJ) return line;          // 已齐,不动
    if (hasG) return `${m[1]}${m[2]}-j ${flags}`; // 缺 j → 前置补
    if (hasJ) return `${m[1]}${m[2]}-g ${flags}`; // 缺 g → 前置补
    return `${m[1]}${m[2]}-gj ${flags}`;    // 裸 open → 补 -gj
  });
  return rewritten.join('\n');
}

// ── 宿主进程自杀守卫(机械闸,2026-10-15)──
// 两次事故(2026-09-14、2026-10-15):清后台进程时用宽泛 pkill 模式("KinetAios"/cwd
// 子串),而宿主自身命令行里就含这些子串 → 宿主全家被杀、任务无声中断。prose 铁律拦不住
// 执行层手滑(同黑帧闸逻辑:"调用成功"≠"没误伤"),这里做机械硬拦:
//   1) pkill/killall 模式串与宿主指纹互为子串(cwd / main.js / userData 路径)→ 拦
//   2) pkill/killall 按进程名命中宿主可执行名(Electron 及 Helper)→ 拦
//   3) kill <pid> / taskkill /PID 命中宿主进程树(main + 全部子孙)→ 拦
// 放行:精确 PID 杀非宿主进程、与宿主指纹无关的任意模式。铁律:清宿主进程只由用户手动退出。
// / Host suicide guard: model must never pkill/killall by substring — the host's own
// cmdline contains those substrings. Mechanically block kill commands whose target
// matches host fingerprints (cwd/main.js/userData), host process name, or host PID tree.
let hostTreeCache: { at: number; pids: Set<number> } | null = null;
function hostProcessTreePids(): Set<number> {
  if (hostTreeCache && Date.now() - hostTreeCache.at < 10_000) return hostTreeCache.pids; // 10s 缓存:同轮多杀不必反复 ps
  const out = new Set<number>();
  try {
    if (process.platform === 'win32') return out; // Windows 无 ps;靠镜像名/指纹拦
    const lines = execFileSync('ps', ['-axo', 'pid=,ppid='], { timeout: 3000 }).toString();
    const rows = [...lines.trim().split('\n')].map((l) => l.trim().split(/\s+/).map(Number));
    const kids = new Map<number, number[]>();
    for (const [pid, ppid] of rows) {
      if (!kids.has(ppid!)) kids.set(ppid!, []);
      kids.get(ppid!)!.push(pid!);
    }
    const queue = [process.pid];
    while (queue.length) {
      const p = queue.pop()!;
      if (out.has(p)) continue;
      out.add(p);
      for (const c of kids.get(p) ?? []) queue.push(c);
    }
  } catch { /* ps 失败 → 空集,只靠模式拦 */ }
  hostTreeCache = { at: Date.now(), pids: out };
  return out;
}

export function hostKillViolation(cmd: string): string | null {
  if (!/\b(pkill|killall|kill|taskkill)\b/.test(cmd)) return null;
  let userData = '';
  try { userData = require('electron').app.getPath('userData'); } catch { /* 非 main 环境 */ }
  const mainJs = process.argv[1] ?? '';
  const cwd = process.cwd();
  const exeName = path.basename(process.execPath).replace(/\.exe$/i, ''); // dev 下 = Electron
  const fingerprints = [cwd, mainJs, userData, process.execPath].filter(Boolean)
    .filter((s, i, a) => a.indexOf(s) === i);
  const fpHit = (pat: string): boolean =>
    fingerprints.some((f) => f.includes(pat) && pat.length >= 4) || fingerprints.some((f) => pat.includes(f));
  const segs = cmd.split(/(?:&&|\|\||;|\||\n)/);
  for (const raw of segs) {
    const seg = raw.trim();
    if (/^kill\s/.test(seg)) {
      // 间接杀:kill $(pgrep -f <模式>) —— 命令替换运行时才展开成宿主 pid,静态必须查内层模式
      // / Indirect kill via command substitution: check the inner pattern now, the pid only
      // exists at runtime — too late once the shell expands it.
      const sub = seg.match(/\$\(([^)]+)\)/);
      if (sub) {
        const inner = sub[1].trim();
        const innerPat = inner.replace(/^(?:pgrep|pkill)\s+(?:-\S+\s+)*/i, '').replace(/^['"]|['"]$/g, '');
        if (innerPat && !innerPat.startsWith('-')) {
          if (fpHit(innerPat)) {
            return `kill \$(…) 内层模式「${innerPat}」命中宿主指纹 → 展开后会杀宿主。已拦;改用 kill <精确PID>`;
          }
          if (innerPat.toLowerCase() === exeName.toLowerCase()) {
            return `kill \$(…) 内层进程名「${innerPat}」即宿主(${exeName})。已拦;改用 kill <精确PID>`;
          }
        }
      }
      // kill <pid>(含 kill -9 <pid>):PID 命中宿主进程树 → 拦
      const pids = seg.split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number);
      const tree = hostProcessTreePids();
      if (pids.length && tree.size && pids.some((p) => tree.has(p))) {
        return `kill ${pids.join(' ')} 命中 KinetAios 宿主进程树(main+子孙 ${tree.size} 个进程)。宿主自杀被硬拦 —— 宿主退出只由用户手动操作;清其它进程请用精确 PID`;
      }
      continue;
    }
    if (/^(pkill|killall)\s/.test(seg)) {
      // token 化:引号串保留整体;剥掉全部 flag(短旗 -f/-9/-SIG 前缀、长旗 --full),
      // 剩下的每个 token 都是独立的模式/进程名 —— pkill 单模式,killall 可多进程名。
      // 之前用惰性正则取"最后一个参数",--full 没剥、killall Electron Other 只查了整体,均漏。
      const rest = seg.replace(/^(?:pkill|killall)\s+/, '');
      const tokens = rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      const pats = tokens
        .map((t) => t.replace(/^['"]|['"]$/g, ''))
        .filter((t) => t && !t.startsWith('-'));
      for (const pat of pats) {
        if (fpHit(pat)) {
          return `pkill/killall 模式「${pat}」与宿主指纹互为子串(${fingerprints.join(' | ')})。两次误杀事故(2026-09-14/2026-10-15)同根因 —— 禁宽泛模式,改用 kill <精确PID> 或精确二进制路径`;
        }
        if (pat.toLowerCase() === exeName.toLowerCase() || new RegExp(`^${exeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} Helper$`, 'i').test(pat)) {
          return `pkill/killall「${pat}」命中宿主进程名(${exeName})→ 宿主全家会被连杀。改用 kill <精确PID>`;
        }
      }
      continue;
    }
    if (/^taskkill\s/i.test(seg)) {
      const im = seg.match(/\/IM\s+"?([^"\s]+)"?/i);
      if (im) {
        const img = im[1].replace(/\.exe$/i, '');
        if (img === exeName || fpHit(im[1])) {
          return `taskkill /IM ${im[1]} 命中宿主镜像/指纹。改用 /PID 精确指定非宿主进程`;
        }
      }
      const pids = [...seg.matchAll(/\/PID\s+(\d+)/gi)].map((x) => Number(x[1]));
      const tree = hostProcessTreePids();
      if (pids.length && tree.size && pids.some((p) => tree.has(p))) {
        return 'taskkill /PID 命中 KinetAios 宿主进程树。已硬拦';
      }
    }
  }
  return null;
}

// ── 编码检测 ──
// Windows 上大量文件是 GBK/GB18030/Big5/Shift_JIS 编码,直接 toString('utf8') 会产生乱码。
// 用 BOM + 启发式判断,再通过 TextDecoder 转成 UTF-8 字符串。
// TextDecoder 是 Node 内置(无需 iconv-lite),原生支持 gb18030/gbk/big5/shift_jis/euc-kr 等。
function decodeBuffer(buf: Buffer): string {
  // 1. BOM 检测(最可靠)
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8'); // UTF-8 BOM,跳过 3 字节
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2)); // UTF-16 LE BOM
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2)); // UTF-16 BE BOM
  }

  // 2. 纯 ASCII → 直接 toString
  let isAscii = true;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] > 0x7f) { isAscii = false; break; }
  }
  if (isAscii) return buf.toString('utf8');

  // 3. UTF-8 验证:逐字节检查是否符合 UTF-8 编码规则
  if (isValidUtf8(buf)) return buf.toString('utf8');

  // 4. 非 UTF-8 → 按平台猜编码
  // GB18030 是 GBK/GB2312 超集,覆盖简体中文;Big5 覆盖繁体;Shift_JIS 覆盖日文。
  // 启发式:看高频双字节区间分布(粗略,够用)。
  const enc = guessEncoding(buf);
  try {
    return new TextDecoder(enc).decode(buf);
  } catch {
    // TextDecoder 不支持该编码 → 最后兜底当 utf8(可能有乱码但不崩溃)
    return buf.toString('utf8');
  }
}

// 严格 UTF-8 校验:逐字节验证多字节序列的合法范围。
function isValidUtf8(buf: Buffer): boolean {
  const len = buf.length;
  let i = 0;
  while (i < len) {
    const b = buf[i];
    if (b <= 0x7f) { i++; continue; }         // ASCII
    if (b >= 0xc2 && b <= 0xdf) {              // 2-byte
      if (i + 1 >= len) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef) {       // 3-byte
      if (i + 2 >= len) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80 || (buf[i + 2] & 0xc0) !== 0x80) return false;
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {       // 4-byte
      if (i + 3 >= len) return false;
      if ((buf[i + 1] & 0xc0) !== 0x80 || (buf[i + 2] & 0xc0) !== 0x80 || (buf[i + 3] & 0xc0) !== 0x80) return false;
      i += 4;
    } else {
      return false; // 非法 UTF-8 起始字节
    }
  }
  return true;
}

// 启发式编码猜测:统计各编码特征字节的出现频率。
// GBK/GB18030: 第一字节 0x81-0xFE,第二字节 0x40-0x7E 或 0x80-0xFE
// Big5:        第一字节 0xA1-0xF9,第二字节 0x40-0x7E 或 0xA1-0xFE
// Shift_JIS:   第一字节 0x81-0x9F 或 0xE0-0xFC,第二字节 0x40-0x7E 或 0x80-0xFC
function guessEncoding(buf: Buffer): string {
  let gbkScore = 0;
  let big5Score = 0;
  let sjisScore = 0;
  const len = Math.min(buf.length, 8192); // 只看前 8KB
  let i = 0;
  while (i + 1 < len) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    if (b0 <= 0x7f) { i++; continue; } // ASCII,跳过

    // GBK/GB18030 匹配
    if (b0 >= 0x81 && b0 <= 0xfe && ((b1 >= 0x40 && b1 <= 0x7e) || (b1 >= 0x80 && b1 <= 0xfe))) {
      gbkScore++;
      i += 2;
      continue;
    }
    // Big5 匹配
    if (b0 >= 0xa1 && b0 <= 0xf9 && ((b1 >= 0x40 && b1 <= 0x7e) || (b1 >= 0xa1 && b1 <= 0xfe))) {
      big5Score++;
      i += 2;
      continue;
    }
    // Shift_JIS 匹配
    if ((b0 >= 0x81 && b0 <= 0x9f || b0 >= 0xe0 && b0 <= 0xfc) && ((b1 >= 0x40 && b1 <= 0x7e) || (b1 >= 0x80 && b1 <= 0xfc))) {
      sjisScore++;
      i += 2;
      continue;
    }
    i++;
  }
  // 取最高分,默认 GB18030(GBK 超集,最通用)
  if (big5Score > gbkScore && big5Score > sjisScore) return 'big5';
  if (sjisScore > gbkScore && sjisScore > big5Score) return 'shift_jis';
  return 'gb18030';
}

/** 黑板读工具工厂:kinet_bb_read — list(黑板摘要)/ read(按序号取正文)/ stats(缓存命中) */
export function buildBlackboardReadTool(teamId: string): Tool {
  return {
    name: 'kinet_bb_read',
    readOnly: true,
    description:
      '读取本团队共享黑板。action=list 返回黑板摘要(成员结论/中间产出/已缓存文件,含序号);action=read 按序号取一条完整正文;action=stats 看探查缓存命中统计。多 member 协作时先 list 再按需 read,避免重复探查。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'stats'], description: 'list=摘要; read=取正文; stats=缓存统计' },
        index: { type: 'number', description: 'read 模式必填:黑板条目序号(list 输出里的 [N])' },
      },
      required: [],
    },
    async run(args) {
      const board = getBoard(teamId);
      if (!board) return '(黑板不存在:该 team 未启用共享黑板)';
      const action = (args.action as string) || 'list';
      if (action === 'read') {
        const n = board.readNote(Number(args.index ?? -1));
        return n ? `📝 [${args.index}] ${n.title} (by ${n.from})\n${n.body}` : `(无此序号 ${args.index})`;
      }
      if (action === 'stats') {
        const s = board.stats();
        return `黑板: ${s.notes} 条; 缓存文件 ${s.cachedFiles} 个; 缓存命中 ${s.cacheHits} 次(命中=省了一次重复读)`;
      }
      return board.renderDigest();
    },
  } as Tool;
}

/**
 * 黑板受控写工具(团队进化 5):成员以「自己的成员名」向共享黑板追加 note / artifact。
 * 受控点:
 * - from 一律取 ctx.memberName(不接受参数指定作者)→ 不能冒充他人;
 * - 黑板只追加(Blackboard.writeNote 无修改/删除接口)→ 不能改他人内容;
 * - 同作者+同标题+同正文去重;正文上限 20000 字符(黑板单条上限,超长直接拒绝而不是静默截断);
 * - 仅成员工具包发放(memberTools 且有 teamId),主 agent 与普通子 agent 不持有。
 */
export function buildBlackboardWriteTool(teamId: string): Tool {
  return {
    name: 'kinet_bb_write',
    description:
      '向本团队共享黑板追加一条笔记(kind=note,中间发现/约定)或交付物(kind=artifact,可交付的最终产物)。\n' +
      '只能以你自己的成员名追加;黑板只追加,不能修改或覆盖其他成员已写的内容(同作者同标题重写请换标题或补充说明)。\n' +
      '你的最终结论会自动沉淀为交付物,只有需要补充中间信息或额外产物时才调用本工具。title 简短主题(≤120 字符), body 正文(≤20000 字符)。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '条目标题(简短主题,如 "SSO 接口约定")' },
        body: { type: 'string', description: '正文(≤20000 字符)' },
        kind: { type: 'string', enum: ['note', 'artifact'], description: 'note=笔记(默认); artifact=交付物' },
      },
      required: ['title', 'body'],
    },
    async run(args, ctx) {
      const board = getBoard(teamId);
      if (!board) return '(黑板不存在:该 team 未启用共享黑板)';
      const from = String(ctx.memberName ?? '').trim();
      if (!from) return '当前上下文没有成员身份,拒绝写黑板(只有团队成员可以写)';
      const title = String(args.title ?? '').trim();
      const body = String(args.body ?? '').trim();
      const kind: 'note' | 'artifact' = args.kind === 'artifact' ? 'artifact' : 'note';
      if (!title) return '缺少 title';
      if (!body) return '缺少 body';
      if (title.length > 120) return `title 过长(${title.length} 字符,上限 120)`;
      if (body.length > 20_000) return `body 过长(${body.length} 字符,上限 20000),请精简或分多条写入`;
      const before = board.listNotes().length;
      const note = board.writeNote(from, title, body, kind);
      const notes = board.listNotes();
      const idx = notes.indexOf(note);
      if (notes.length === before) {
        return `(黑板已有完全相同的条目 [${idx}] ${note.title} by ${note.from},未重复写入)`;
      }
      return `✅ 已写入黑板 [${idx}] ${kind === 'artifact' ? '📦' : '📝'} ${note.title} (by ${from}, ${kind}, ${body.length} 字符)`;
    },
  } as Tool;
}

/** 成员间提问工具工厂(团队进化 5):team_ask — 宿主转发到目标成员并等待其回答 */
export function buildTeamAskTool(teamId: string): Tool {
  return {
    name: 'team_ask',
    description:
      '向团队内另一位成员提问并等待其回答(同步)。当需要对方专业意见、确认接口/依赖、补充上下文或交接细节时使用;\n' +
      '对方的回答作为工具结果返回给你,同时会沉淀到共享黑板。不要寒暄或问已有公开信息,一次把问题问清楚。\n' +
      '限制:每次成员执行最多提问 3 次;被问的成员不能再向你或他人提问(无嵌套);不能向自己提问。',
    parameters: {
      type: 'object',
      properties: {
        member: { type: 'string', description: '要提问的团队成员名(team 成员名,不是角色名)' },
        question: { type: 'string', description: '问题内容(≤2000 字符,说清背景与需要的答案形式)' },
      },
      required: ['member', 'question'],
    },
    async run(args, ctx) {
      const to = String(args.member ?? '').trim();
      const question = String(args.question ?? '').trim();
      const from = String(ctx.memberName ?? '').trim();
      if (!from) return '当前上下文没有成员身份,不能提问';
      if (!to) return '缺少 member(目标成员名)';
      if (!question) return '缺少 question';
      if (question.length > 2000) return `question 过长(${question.length} 字符,上限 2000),请精简`;
      if (to === from) return '不能向自己提问:请直接基于已有信息判断';
      if (!ctx.teamAsk) {
        // ctx.teamAsk 缺失有两种情况:不在成员执行上下文,或当前成员不允许提问(被问的成员)
        return `当前成员上下文不支持提问(你可能是被其他成员提问的一方,不能再向外提问)。若需他人意见,请在汇报中写明建议由主 agent 转问 ${to}。`;
      }
      const answer = await ctx.teamAsk({ teamId, from, to, question });
      return answer;
    },
  } as Tool;
}

const readFile: Tool = {
  name: 'read_file',
  readOnly: true,
  description: '读取本地文件内容(UTF-8 文本)。可选 start_line/end_line 按行范围读取大文件。不传行范围则读全文(上限 50000 字符)。paths 可一次读多个文件(探查合批,直接省掉多次往返)。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件绝对路径或相对路径' },
      paths: { type: 'array', items: { type: 'string' }, description: '要一次读取的多个文件(最多 8 个)。传了它就忽略 path;行范围参数对每个文件生效。' },
      start_line: { type: 'number', description: '起始行号(1-based,含)。不传则从头读。' },
      end_line: { type: 'number', description: '结束行号(1-based,含)。不传则读到末尾。' },
    },
    required: [],
  },
  async run(args, ctx) {
    // 多文件合批:模型一次请求多个文件,结果按序拼接,省掉 N-1 次模型往返。
    const multi = Array.isArray(args.paths) ? (args.paths as unknown[]).map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8) : [];
    if (multi.length) {
      const parts: string[] = [];
      for (const rel of multi) {
        const one = await readFile.run({ ...args, path: rel, paths: undefined }, ctx);
        parts.push(`=== ${rel} ===\n${one}`);
      }
      return parts.join('\n\n');
    }
    if (!args.path) return '缺少 path 或 paths 参数。';
    const p = expandPath((args.path as string) ?? '', ctx.cwd);
    if (!p) return '缺少 path';
    // 沙箱检查:readOnly 模式限制读取范围在 cwd 内(防止 LLM 读 ~/.ssh/id_rsa 等)
    if (ctx.sandbox === 'readOnly') {
      const guard = sandboxCheck(ctx.sandbox, p, ctx.cwd, false);
      if (guard) return guard;
    }
    const startLine = args.start_line ? Math.max(1, Math.floor(Number(args.start_line))) : 1;
    const endLine = args.end_line ? Math.max(1, Math.floor(Number(args.end_line))) : undefined;
    // 团队黑板探查缓存:全文读 + 在团队上下文里 → 先查缓存(mtime 未变直接复用,省一次重复读)
    const fullRead = startLine === 1 && endLine === undefined;
    const board = (fullRead && ctx.teamId) ? getBoard(ctx.teamId) : undefined;
    if (board) {
      const hit = board.getCachedRead(p);
      if (hit) return `${hit.content}\n\n[黑板缓存命中:此文件已由 ${hit.by} 读过,内容一致,勿重复读]`;
    }
    try {
      const stat = fs.statSync(p);
      // 防止 read_file 大文件(PDF/图片等二进制)把主进程读 OOM —— 之前没限制是崩溃主因。
      if (stat.size > 2 * 1024 * 1024) return `文件过大(${(stat.size / 1024 / 1024).toFixed(1)}MB),read_file 上限 2MB。改用 shell 按需读(如 head/sed/grep)。`;
      // 二进制检测:先读 Buffer,前 8KB 有 null byte → 拒绝(避免 utf8 解码二进制产生乱码)。
      const buf = fs.readFileSync(p);
      const checkLen = Math.min(buf.length, 8192);
      for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0) return `二进制文件(非文本),read_file 不支持。改用 shell 工具(如 xxd/head/strings)。`;
      }
      // 编码检测:BOM → ASCII → UTF-8 校验 → 启发式(GBK/Big5/Shift_JIS)。
      // Windows 上大量文件是 GBK 编码,直接 toString('utf8') 会产生乱码。
      const body = decodeBuffer(buf);
      // 全文读 → 回填黑板缓存(其他 member 再读同文件直接命中)
      if (fullRead && board && body.length <= 200_000) board.putCache(p, body, ctx.memberName || 'member');

      // 按行范围读取(如果指定了 start_line / end_line)。
      const lines = body.split('\n');
      const totalLines = lines.length;

      // 有行范围 → 切片(1-based → 0-based)。
      if (startLine > 1 || endLine !== undefined) {
        const sIdx = startLine - 1;
        const eIdx = endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;
        if (sIdx >= totalLines) return `起始行 ${startLine} 超出文件总行数 ${totalLines}。`;
        const slice = lines.slice(sIdx, eIdx);
        // 带行号前缀输出,方便模型引用具体行。
        const numbered = slice.map((line, i) => `${sIdx + i + 1}: ${line}`).join('\n');
        const rangeEnd = sIdx + slice.length;
        const suffix = rangeEnd < totalLines
          ? `\n\n[行 ${startLine}-${rangeEnd}/${totalLines},还有 ${totalLines - rangeEnd} 行未读。用 start_line=${rangeEnd + 1} 继续读]`
          : `\n\n[行 ${startLine}-${rangeEnd}/${totalLines},文件读完]`;
        const out = numbered + suffix;
        // 隐私闸:行范围读取同样出网,必须过闸(否则 start_line=1 读 .env 直接绕过)。
        const blocked = await privacyGate(out, p);
        if (blocked) return blocked;
        return out;
      }

      // 无行范围 → 全文(上限 50000 字符,之前 20000 太小,常导致文件读不全)。
      if (body.length <= 50000) {
        // 隐私闸:开启时检测文件内容是否含敏感信息,命中走 confirm 弹窗(拒绝则不出网)。
        const blocked = await privacyGate(body, p);
        if (blocked) return blocked;
        return body;
      }

      // 超长文件:提示模型用行范围分页读。
      const truncated = body.slice(0, 50000);
      const linesInTruncated = truncated.split('\n').length;
      const t = truncated + `\n\n…[文件共 ${totalLines} 行,已显示前 ${linesInTruncated} 行(50000 字符上限)。用 start_line=${linesInTruncated + 1} 继续读后续内容]`;
      const blockedT = await privacyGate(t, p);
      if (blockedT) return blockedT;
      return t;
    } catch (e) {
      // 裸"读不到: /path"是死路:模型只知道猜错,不知道错在哪 → 下一轮往往再猜一次。
      // 回吐同目录最接近的文件(含大小写变体),让它一次改对。
      const code = (e as NodeJS.ErrnoException)?.code;
      return `读不到: ${p}${code ? ` (${code})` : ''}${formatPathMiss(p)}`;
    }
  },
};

// write_file takes path+content directly — avoids the echo/cat/heredoc escaping hell.
const writeFile: Tool = {
  name: 'write_file',
  description:
    '把字符串写入本地文件(覆盖)。**所有文件写入都必须用这个工具**,无论多大(几 KB、几十 KB、几百 KB 都可以一次性写入),工具本身没有长度限制。绝对禁止用 shell echo/cat/heredoc 或 python 写文件 —— 那些方式会因为 JSON/shell 双层转义出错。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件绝对路径或相对路径' },
      content: { type: 'string', description: '要写入的完整内容' },
    },
    required: ['path', 'content'],
  },
  async run(args, ctx) {
    const p = expandPath((args.path as string) ?? '', ctx.cwd);
    const content = (args.content as string) ?? '';
    if (!p) return '缺少 path';
    if (isBinaryPath(p) && fs.existsSync(p)) return `拒绝覆盖二进制文件: ${path.basename(p)}(${path.extname(p)})。文本工具会损坏它。`;
    // 沙箱检查:readOnly 拦截写;workspaceWrite 限制 cwd 内。
    const guard = sandboxCheck(ctx.sandbox, p, ctx.cwd, true);
    if (guard) return guard;
    try {
      // 写前快照(仅当文件已存在,新文件没东西可存)。best-effort,失败不阻塞。
      let raw: Buffer | null = null;
      if (fs.existsSync(p)) {
        try { raw = fs.readFileSync(p); } catch { /* 读不到就当新文件 */ }
        if (ctx.convId && raw) {
          try {
            takeSnapshot({ convId: ctx.convId, cwd: ctx.cwd, absPath: p, tool: 'write_file', contentBefore: decodeBuffer(raw) });
          } catch { /* snapshot 失败不影响主流程 */ }
        }
      }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      // 写入保真:已有文件保留原 BOM(防 PowerShell 式 BOM 丢失/重复);
      // 新文件统一 LF + 无 BOM(跨平台仓库事实标准)。
      if (raw) {
        const bom = bomPrefix(raw);
        const body = Buffer.from(content, 'utf8');
        atomicWriteRaw(p, bom ? Buffer.concat([bom, body]) : body);
      } else {
        atomicWrite(p, content);
      }
      invalidateFileSnapshot(ctx.cwd); // P2-2: 写盘后失效文件快照(下次 glob/grep 看到新文件)
      // 自验证三闸并行:类型/静态检查 + 受影响测试 + UI 自动视觉(各自不适用时静默返回空)。
      const [diag, tests, visual] = await Promise.all([
        diagnoseAfterEdit({ cwd: ctx.cwd, file: p }),
        testAfterEdit({ cwd: ctx.cwd, file: p }),
        autoVisualAfterEdit({ cwd: ctx.cwd, file: p, convId: ctx.convId }),
      ]);
      const done = `已写入 ${p} (${Buffer.byteLength(content, 'utf8')} 字节)`;
      return [done, diag, tests, visual].filter(Boolean).join('\n\n');
    } catch (e) {
      return `写入失败: ${sanitizeError(e)}`;
    }
  },
};

// ── 网页工具:web_fetch + web_search ──────────────────────────
// B+C 方案适配大陆网络:Jina Reader 和 Google/DDG 在大陆被墙,
// 回退链路改为:Bing 中国版(搜索) + 原生 fetch + 正则去噪(抓取)。

// 通用浏览器 headers — 很多站点拒绝默认 Node fetch UA。
const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
};

// 从 HTML 中提取正文:去掉 script/style/nav/footer 等噪声,保留文字。
// Simple Readability — 不引外部依赖,用正则做基础去噪 + 文本提取。
function extractTextFromHTML(html: string): string {
  let s = html;
  // 移除噪声标签及其内容
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<nav[\s\S]*?<\/nav>/gi, '');
  s = s.replace(/<footer[\s\S]*?<\/footer>/gi, '');
  s = s.replace(/<header[\s\S]*?<\/header>/gi, '');
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // 块级标签 → 换行
  s = s.replace(/<(?:p|div|br|h[1-6]|li|tr|blockquote|pre)[^>]*>/gi, '\n');
  // 去所有剩余标签
  s = s.replace(/<[^>]+>/g, '');
  // HTML entities
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  // 压缩空白
  s = s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

// ── web_fetch 结果缓存(2026-11-20)──
// 数据:近 30 天 1366 次抓取里 86 个 URL 被重复取过,合计 202 次重复(最多 5 次同一页),
// 平均每次 14.5s → 约 49 分钟在重复拉同一份文档。抓取是纯 GET、无副作用,缓存最安全。
// TTL 10 分钟(文档页基本不变),最多 40 条、总字符 6MB 上限,超了按最旧淘汰。
// / GET-only + no side effects → safe to cache. 202 redundant fetches in 30 days.
const WEB_FETCH_TTL_MS = 10 * 60_000;
const WEB_FETCH_CACHE_MAX = 40;
const WEB_FETCH_CACHE_CHARS = 6 * 1024 * 1024;
const webFetchCache = new Map<string, { text: string; at: number }>();
let webFetchCacheChars = 0;

function cacheGet(url: string): { text: string; ageMs: number } | null {
  const hit = webFetchCache.get(url);
  if (!hit) return null;
  const age = Date.now() - hit.at;
  if (age > WEB_FETCH_TTL_MS) {
    webFetchCache.delete(url);
    webFetchCacheChars -= hit.text.length;
    return null;
  }
  // 命中即刷新插入序,LRU 语义靠 Map 的插入顺序
  webFetchCache.delete(url);
  webFetchCache.set(url, hit);
  return { text: hit.text, ageMs: age };
}

function cachePut(url: string, text: string): void {
  if (!text || text.length > WEB_FETCH_CACHE_CHARS / 4) return; // 单条超 1.5MB 不缓存
  const old = webFetchCache.get(url);
  if (old) webFetchCacheChars -= old.text.length;
  webFetchCache.delete(url);
  webFetchCache.set(url, { text, at: Date.now() });
  webFetchCacheChars += text.length;
  while (webFetchCache.size > WEB_FETCH_CACHE_MAX || webFetchCacheChars > WEB_FETCH_CACHE_CHARS) {
    const first = webFetchCache.keys().next().value;
    if (!first) break;
    const drop = webFetchCache.get(first);
    webFetchCache.delete(first);
    webFetchCacheChars -= drop?.text.length ?? 0;
  }
}

// 尝试 Jina Reader(大陆可能被墙,15s 超时后静默回退)。
// 成功返回正文文本,失败返回 null。
async function tryJinaReader(targetUrl: string): Promise<string | null> {
  try {
    const jinaUrl = `https://r.jina.ai/${targetUrl}`;
    const jinaResp = await fetch(jinaUrl, {
      headers: { 'Accept': 'text/plain', 'X-Return-Format': 'text' },
      signal: AbortSignal.timeout(12_000),
    });
    if (jinaResp.ok) {
      const text = await jinaResp.text();
      if (text.length > 200) {
        return text.length > 16_000 ? text.slice(0, 16_000) + '\n…[截断]' : text;
      }
    }
  } catch {
    // 超时/连接失败 → 静默
  }
  return null;
}

const webFetch: Tool = {
  name: 'web_fetch',
  readOnly: true,
  description: '抓取一个 http(s) URL 的正文内容(GET)。优先返回干净的 Markdown/纯文本(去广告/导航/脚本噪声)。',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string', description: '要抓取的 http(s) URL' } },
    required: ['url'],
  },
  async run(args, ctx) {
    const s = (args.url as string) ?? '';
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return `非法 URL: ${s}`;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return `非法 URL: ${s}`;
    // SSRF 防护:阻止访问内网/本地地址
    const host = url.hostname.toLowerCase();
    const safe = await assertSafeHost(host);
    if (!safe.ok) {
      return safe.reason ?? `安全限制:不允许访问内网地址(${host})`;
    }

    const timeout = ctx?.signal ?? AbortSignal.timeout(25_000);

    // 缓存命中:同一 URL 10 分钟内只真正抓一次。抓取无副作用,重复抓纯浪费。
    // 命中时明示"多久前抓的",避免模型拿旧内容当实时数据用。
    // / Cache hit: same URL within 10 min is not refetched; the note says how old it is.
    const cacheUrl = url.toString();
    const cached = cacheGet(cacheUrl);
    if (cached) {
      const mins = Math.max(1, Math.round(cached.ageMs / 60_000));
      return `${cached.text}\n\n[缓存] 该 URL ${mins} 分钟前抓过,内容直接复用(10 分钟内同一 URL 不再请求网络)。`;
    }

    // ── 路径 1: Jina Reader(如果可达,返回干净 Markdown)──
    // P2 隐私:受设置开关控制(第三方 r.jina.ai 会看到目标 URL);关 = 全部走本机直连。
    if (getSettings().jinaReaderFallback !== false) {
      const jinaResult = await tryJinaReader(s);
      if (jinaResult) { cachePut(cacheUrl, jinaResult); return jinaResult; }
    }

    // ── 路径 2: 原生 fetch + 正则去噪 ──
    // P0 SSRF 修复:redirect:'manual' 逐跳跟进,每一跳都重新 assertSafeHost。
    // 之前 redirect:'follow' 只验初始 host —— 公网 302 跳内网(169.254.169.254 / 127.0.0.1)直接穿透。
    try {
      let currentUrl = s;
      const resp = await fetchWithSafeRedirects(currentUrl, BROWSER_HEADERS, timeout, 5);
      currentUrl = resp.finalUrl;
      // 流式读取 + 超限中止:Content-Length 可伪造/缺失(chunked),读侧必须兜底。
      // Stream-read with cap: Content-Length can lie, enforce at read side too.
      let raw = '';
      const reader = resp.resp.body?.getReader();
      if (reader) {
        const dec = new TextDecoder();
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          raw += dec.decode(value, { stream: true });
          if (total > 16 * 1024 * 1024) { reader.cancel().catch(() => {}); throw new Error('响应超过 16MB 上限,已中止'); }
        }
        raw += dec.decode();
      } else {
        raw = await resp.resp.text();
      }
      const ct = resp.resp.headers.get('content-type') ?? '';

      // JSON / 纯文本 → 直接用
      if (ct.includes('application/json') || ct.includes('text/plain')) {
        const body = raw.length > 500_000 ? raw.slice(0, 500_000) + '\n…[截断]' : raw;
        const trimmed = body.length > 12_000 ? body.slice(0, 12_000) + '\n…[截断]' : body;
        const out = `[HTTP ${resp.resp.status}]\n${trimmed}`;
        if (resp.resp.ok) cachePut(cacheUrl, out);
        return out;
      }

      // HTML → 提取正文
      const extracted = extractTextFromHTML(raw);
      const trimmed = extracted.length > 12_000 ? extracted.slice(0, 12_000) + '\n…[截断]' : extracted;
      const out = `[HTTP ${resp.resp.status}]\n${trimmed}`;
      // 只缓存 2xx:错误页/权限页缓存下来会让后续十分钟都拿到错的结论。
      if (resp.resp.ok) cachePut(cacheUrl, out);
      return out;
    } catch (e) {
      return `抓取失败: ${sanitizeError(e)}`;
    }
  },
};

// web_fetch 的安全重定向跟进:manual 模式逐跳跳转,每跳对最终 host 重做 SSRF 校验。
// 超过 maxRedirects 或任一跳命中内网地址 → 抛错(拒绝抓取)。
// P0 SSRF fix: follow redirects hop-by-hop, re-running the SSRF check on every hop.
async function fetchWithSafeRedirects(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxRedirects = 5,
): Promise<{ resp: Response; finalUrl: string }> {
  // 响应体读取上限:web_fetch 只做正文提取,超过即无意义,纯属 DoS 面。
  // Body read cap: web_fetch only needs page text; anything larger is a DoS vector.
  const MAX_FETCH_BODY = 16 * 1024 * 1024;
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`非法协议: ${u.protocol}`);
    const safe = await assertSafeHost(u.hostname.toLowerCase());
    if (!safe.ok) throw new Error(`重定向目标被安全策略拦截(${u.hostname}):${safe.reason ?? '内网地址'}`);
    const resp = await fetch(current, { headers, signal, redirect: 'manual' });
    // Content-Length 预检:声明超大的响应直接拒,不读体(防恶意 URL 撑爆内存)。
    const cl = Number(resp.headers.get('content-length') ?? 0);
    if (cl > MAX_FETCH_BODY) {
      resp.body?.cancel().catch(() => {});
      throw new Error(`响应过大(${(cl / 1024 / 1024).toFixed(0)}MB > 上限 ${MAX_FETCH_BODY / 1024 / 1024}MB),已中止`);
    }
    // 非 3xx → 这是最终响应
    if (resp.status < 300 || resp.status >= 400) return { resp, finalUrl: current };
    const loc = resp.headers.get('location');
    if (!loc) return { resp, finalUrl: current }; // 3xx 但无 location,按最终响应处理
    // 相对路径 Location 解析为绝对 URL;禁掉非 http(s) scheme(如 file:/ftp:)
    const next = new URL(loc, current);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`重定向到非法协议: ${next.protocol}`);
    resp.body?.cancel().catch(() => {}); // 释放 3xx 响应体
    current = next.toString();
  }
  throw new Error(`重定向次数超过上限(${maxRedirects}),已中止`);
}

// web_search: 搜索引擎可配置 + 自动回退,适配大陆网络。
// 设置页可选引擎(bing/sogou/google/duckduckgo);所选引擎优先,
// 失败或无结果时按序回退到其余引擎,模型不需要关心用了哪个引擎。
const webSearch: Tool = {
  name: 'web_search',
  readOnly: true,
  description: '用搜索引擎搜索关键词,返回相关结果的标题、摘要和链接(通常 8-10 条)。先用此工具找到有用链接,再用 web_fetch 抓取详情。适合查询最新信息、技术文档、新闻等。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      max_results: { type: 'number', description: '最大返回条数(默认 8,最大 15)' },
    },
    required: ['query'],
  },
  async run(args, ctx) {
    const q = String(args.query ?? '').trim();
    if (!q) return '请提供搜索关键词。';
    const maxResults = Math.min(Number(args.max_results ?? 8), 15);
    const signal = ctx?.signal ?? AbortSignal.timeout(20_000);

    const format = (engine: string, results: Array<{ title: string; snippet: string; url: string }>) =>
      `搜索「${q}」返回 ${results.length} 条结果(引擎 ${engine}):\n\n${results
        .map((r, i) => `[${i + 1}] ${r.title}\n    ${r.url}\n    ${r.snippet}`)
        .join('\n\n')}`;

    // 各引擎实现。bing 两级(RSS → HTML)都在一个 entry 里,失败再走下一个引擎。
    type EngineFn = () => Promise<Array<{ title: string; snippet: string; url: string }>>;
    const engines: Record<string, { label: string; fn: EngineFn }> = {
      bing: {
        label: 'Bing',
        // RSS(结构化,URL/摘要干净)优先;无结果再走中国版 HTML 兜底
        fn: async () => {
          const rss = await bingRssSearch(q, maxResults, signal);
          return rss.length > 0 ? rss : await bingSearch(q, maxResults, signal);
        },
      },
      sogou: { label: '搜狗', fn: () => sogouSearch(q, maxResults, signal) },
      google: { label: 'Google', fn: () => googleSearch(q, maxResults, signal) },
      duckduckgo: { label: 'DuckDuckGo', fn: () => ddgSearch(q, maxResults, signal) },
    };

    // 用户设置的引擎优先,其余按固定序回退。失败的引擎记录原因,结果里标注 —— 静默回退会让用户误以为设置没生效。
    const { getSettings } = await import('./settings');
    const preferred = getSettings().searchEngine ?? 'bing';
    const order = [preferred, ...Object.keys(engines).filter((k) => k !== preferred)];
    const failed: string[] = [];

    for (const key of order) {
      const e = engines[key];
      if (!e) continue;
      try {
        const results = await e.fn();
        // 相关性护栏:结果与 query 无一词交集 = 疑似被地域劫持/降级(实测 Bing 对中文
        // 长尾 query 曾整页返回无关结果但 HTTP 200,静默采信会误导模型)。视同失败,落下一引擎。
        if (results.length > 0 && !isRelevant(q, results)) {
          failed.push(`${e.label}:结果与查询无关(疑似劫持)`);
          continue;
        }
        if (results.length > 0) return format(e.label, results) + (failed.length ? `\n\n(注:${failed.join(';')} → 已回退到 ${e.label})` : '');
        failed.push(`${e.label}:无结果`);
      } catch (err) {
        failed.push(`${e.label}:${err instanceof Error ? err.message.slice(0, 60) : '失败'}`);
      }
    }

    return `搜索「${q}」失败:所有搜索引擎均不可用(${failed.join(';')})。可能是网络限制,尝试用 web_fetch 直接抓取已知 URL。`;
  },
};

// ask_user:决策卡工具 —— agent 遇到「需要用户拍板」的分叉点时弹出结构化选项卡,
// 用户点选(单选/多选)或走「其他」自由输入,答案作为工具结果回灌 ReAct 循环。
// 只在 ctx.ask 存在时注册(Direct 全家桶有,沙箱 CLI 无)。取消/关窗 → 抛「用户未回答」。
// / ask_user: the decision-card tool. Registered only when ctx.ask exists (Direct family;
// sandboxed CLIs don't get it). Cancel/close resolves to an explicit "not answered" string.
const askUser: Tool = {
  name: 'ask_user',
  readOnly: true,
  description:
    '需要用户决策时使用:把候选方案做成结构化决策卡片弹出(单选或多选),用户点选或自由输入后答案返回给你。' +
    '适用于:方案分叉(A/B 取舍)、破坏性操作前确认口径、需求歧义无法自行推断。' +
    '不要用于可以自己查证的事实问题;选项 2-6 个,每个带一句话利弊说明。',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '要用户拍板的问题,一句话说清背景和决策点' },
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: '选项短标题(加粗显示)' },
            description: { type: 'string', description: '一句话说明该选项的含义/代价/收益' },
          },
          required: ['label'],
        },
        description: '候选选项,2-6 个;用户还可以选「其他」自由输入',
      },
      multiSelect: { type: 'boolean', description: 'true=可多选(如「勾选要保留的模块」);缺省=单选' },
    },
    required: ['question', 'options'],
  },
  async run(args, ctx) {
    const a = args as { question?: string; options?: unknown; multiSelect?: boolean };
    const question = typeof a.question === 'string' ? a.question.trim() : '';
    if (!question) return '错误:question 不能为空。';
    // 逐项归一化:label 必须非空字符串,description 可选;直接挡掉嵌套错误形状
    // / Per-item normalization: label must be a non-empty string, description optional.
    const rawOpts = Array.isArray(a.options) ? a.options : [];
    const options: { label: string; description?: string }[] = [];
    for (const o of rawOpts) {
      const oo = (o && typeof o === 'object' ? o : {}) as { label?: unknown; description?: unknown };
      const label = typeof oo.label === 'string' ? oo.label.trim() : '';
      if (!label) continue;
      const description = typeof oo.description === 'string' && oo.description.trim() ? oo.description.trim() : undefined;
      options.push({ label, description });
    }
    if (options.length < 2) return '错误:options 至少需要 2 个有效选项(label 非空)。';
    if (!ctx.ask) return '错误:当前环境不支持向用户提问(ask 通道未接入)。';
    try {
      const answer = await ctx.ask({ question, options, multiSelect: a.multiSelect === true });
      // 空答案 = 用户没给任何输入就提交了 → 明确告知,让模型改走文字追问或自行决断
      return answer || '用户没有给出答案(可能直接提交了空表单)。请基于现有信息自行决断,或换一种问法。';
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return `用户未回答(取消/超时:${msg})。不要干等 —— 基于已有上下文选择最稳妥的方案继续,并在后续答复中说明你的假设。`;
    }
  },
};

// 搜狗搜索 —— 解析 www.sogou.com/web?query=... 结果页。
// 结果在 <h3 class="vr-title"><a href="/link?url=...">;href 是中转跳转,
// 需请求中转页解析 window.location.replace("真实URL")。
// 摘要结构不稳,取不到就空,靠 web_fetch 兜底 —— 标题+URL 对模型已够选条目。
async function sogouSearch(query: string, maxResults: number, signal: AbortSignal): Promise<Array<{ title: string; snippet: string; url: string }>> {
  const resp = await fetch(`https://www.sogou.com/web?query=${encodeURIComponent(query)}`, {
    headers: { ...BROWSER_HEADERS, Referer: 'https://www.sogou.com/' },
    signal,
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`Sogou HTTP ${resp.status}`);
  const html = await resp.text();
  // 搜狗无结果/风控页:无 vr-title 块 → 返回空,自然回退到下一引擎
  const items = [...html.matchAll(/<h3[^>]*vr-title[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)].slice(0, maxResults);
  if (!items.length) return [];

  // 中转 URL 解析:每个结果多一次请求,并发执行(串行 8 条会拖到数秒)
  const resolved = await Promise.all(items.map(async (m): Promise<{ title: string; url: string } | null> => {
    const title = m[2].replace(/<[^>]+>/g, '').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
    let link = m[1].replace(/&amp;/g, '&');
    if (link.startsWith('/')) link = 'https://www.sogou.com' + link;
    if (!/^https?:\/\/www\.sogou\.com\/link/.test(link)) return { title, url: link }; // 直链(微信公众号等)
    try {
      const r = await fetch(link, {
        headers: { ...BROWSER_HEADERS, Referer: 'https://www.sogou.com/' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      const loc = r.headers.get('location'); // 情况 A: 302
      if (loc && /^https?:/.test(loc)) return { title, url: loc };
      const t = await r.text(); // 情况 B: 200 + JS redirect 页
      const jm = t.match(/window\.location\.replace\("([^"]+)"\)/) ?? t.match(/URL='?([^"'>]+)/i);
      if (jm && /^https?:/.test(jm[1])) return { title, url: jm[1] };
    } catch { /* 单条解析失败丢弃 */ }
    return null;
  }));
  return resolved.filter((r): r is { title: string; url: string } => !!r && !!r.title)
    .map((r) => ({ title: r.title, snippet: '', url: r.url }));
}

// Google 搜索 —— 解析 www.google.com/search 的 HTML 结果页。
// 大陆网络需科学上网;可用时质量最好。结构简单:h3 定位块内 <a href="/url?q=..."> 或直链。
async function googleSearch(query: string, maxResults: number, signal: AbortSignal): Promise<Array<{ title: string; snippet: string; url: string }>> {
  const resp = await fetch(`https://www.google.com/search?q=${encodeURIComponent(query)}&num=${Math.min(maxResults + 3, 20)}&hl=zh-CN`, {
    headers: {
      ...BROWSER_HEADERS,
      Referer: 'https://www.google.com/',
      // SOCS=CAI 跳过欧盟/部分地区 consent 弹窗 —— 无 cookie 时 Google 会 302 到 consent.google.com,
      // follow 后拿到的是同意页(无结果块),曾被误判为"无结果"静默回退 Bing。
      Cookie: 'SOCS=CAI; CONSENT=YES+cb',
    },
    signal,
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`Google HTTP ${resp.status}`);
  const html = await resp.text();
  if (/consent\.google\.|before you continue/i.test(html)) throw new Error('Google consent 页(被风控拦截)');
  // 风控/验证页无结果块 → 返回空,自然回退
  const blocks = [...html.matchAll(/<a[^>]+href="(\/url\?q=|https?:\/\/[^"]*)"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>/gi)].slice(0, maxResults);
  const results: Array<{ title: string; snippet: string; url: string }> = [];
  for (const m of blocks) {
    let url = m[1];
    if (url.startsWith('/url?q=')) url = decodeURIComponent(url.slice(7).split('&')[0]);
    if (!/^https?:/.test(url) || url.includes('google.com')) continue;
    const title = m[2].replace(/<[^>]+>/g, '').trim();
    if (title) results.push({ title, snippet: '', url });
  }
  return results;
}

// 相关性判定:query 分词(中文按 2 字滑窗,英文按词)后,至少一个词出现在
// 任一结果的 title/snippet 中才算相关。宽松设计 —— 只拦截"整页无关"的劫持场景,
// 不追求精确匹配。
function isRelevant(query: string, results: Array<{ title: string; snippet: string; url: string }>): boolean {
  const tokens = new Set<string>();
  for (const w of query.split(/\s+/)) {
    if (!w) continue;
    if (/[\u4e00-\u9fff]/.test(w)) {
      for (let i = 0; i + 2 <= w.length; i++) tokens.add(w.slice(i, i + 2));
      if (w.length === 1) tokens.add(w);
    } else if (w.length >= 2) {
      tokens.add(w.toLowerCase());
    }
  }
  if (tokens.size === 0) return true;
  const hay = results.map((r) => `${r.title} ${r.snippet}`.toLowerCase()).join(' ');
  for (const t of tokens) if (hay.includes(t)) return true;
  return false;
}

// Bing RSS 搜索 —— global.bing.com/search?format=rss 返回结构化 XML:
// 每个 <item> 含干净的 <title>/<link>(真实 URL,无 ck/a 跳转)/<description>(摘要)。
// RSS 端点不受 HTML 页面地域重写影响,英文 query 不会混入中文市场结果。
async function bingRssSearch(query: string, maxResults: number, signal: AbortSignal): Promise<Array<{ title: string; snippet: string; url: string }>> {
  // 显式锁定 zh-CN 市场:无 mkt 参数时 Bing 按 IP/UA 猜市场,中文长尾 query 曾被
  // 按台湾区返回完全无关结果(如查"剑鱼标讯"返回台湾地检署公告)。英文 query 不受影响。
  const isZh = /[\u4e00-\u9fff]/.test(query);
  const rssUrl = `https://global.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.min(maxResults + 5, 20)}&format=rss${isZh ? '&setmkt=zh-CN&setlang=zh-CN' : ''}`;
  const resp = await fetch(rssUrl, {
    headers: { ...BROWSER_HEADERS, 'Accept': 'application/rss+xml,application/xml,text/xml,*/*' },
    signal,
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`Bing RSS HTTP ${resp.status}`);
  const xml = await resp.text();

  const results: Array<{ title: string; snippet: string; url: string }> = [];
  const items = xml.split(/<item>/i);
  for (let i = 1; i < items.length && results.length < maxResults; i++) {
    const item = items[i].split(/<\/item>/i)[0];
    const title = (item.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    const link = (item.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '').trim();
    const snippet = (item.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '')
      .replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim();
    if (!title || !link || !/^https?:/.test(link)) continue;
    results.push({ title, snippet, url: link });
  }
  return results;
}

// Bing 中国版搜索解析 —— 解析 cn.bing.com/search?q=... 的 HTML 结果页。
// b_algo 块含 <h2><a href> 标题</a></h2> 和 <p class="b_lineclamp*"> 摘要。
async function bingSearch(query: string, maxResults: number, signal: AbortSignal): Promise<Array<{ title: string; snippet: string; url: string }>> {
  const bingUrl = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.min(maxResults + 5, 20)}&setlang=zh-CN`;
  const resp = await fetch(bingUrl, {
    headers: { ...BROWSER_HEADERS, 'Referer': 'https://cn.bing.com/' },
    signal,
    redirect: 'follow',
  });
  if (!resp.ok) throw new Error(`Bing HTTP ${resp.status}`);
  const html = await resp.text();

  const results: Array<{ title: string; snippet: string; url: string }> = [];
  // 按 b_algo 分割结果块
  const blocks = html.split('class="b_algo"');
  for (let i = 1; i < blocks.length && results.length < maxResults; i++) {
    const block = blocks[i];
    // 提取 <h2 ...><a ... href="URL">标题</a></h2>
    const titleMatch = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleMatch) continue;
    const url = titleMatch[1];
    const title = titleMatch[2].replace(/<[^>]+>/g, '').trim();
    if (!title || !url || url.startsWith('javascript:')) continue;

    // 提取摘要:<p class="b_lineclamp*"> 或 <div class="b_caption">
    const snippetMatch = block.match(/<p[^>]*class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
      || block.match(/class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch
      ? snippetMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#\d+;/g, ' ').trim()
      : '';

    results.push({ title, snippet, url });
  }
  return results;
}

// DuckDuckGo HTML 搜索解析 —— 解析 html.duckduckgo.com/html/?q=... 的结果页。
async function ddgSearch(query: string, maxResults: number, signal: AbortSignal): Promise<Array<{ title: string; snippet: string; url: string }>> {
  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const resp = await fetch(ddgUrl, {
    headers: { ...BROWSER_HEADERS, 'Referer': 'https://duckduckgo.com/' },
    signal,
  });
  if (!resp.ok) throw new Error(`DDG HTTP ${resp.status}`);
  const html = await resp.text();

  const results: Array<{ title: string; snippet: string; url: string }> = [];
  const blocks = html.split(/class="result\s/);
  for (let i = 1; i < blocks.length && results.length < maxResults; i++) {
    const block = blocks[i];
    const titleMatch = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleMatch) continue;
    let link = titleMatch[1];
    const uddgMatch = link.match(/uddg=([^&]+)/);
    if (uddgMatch) {
      link = decodeURIComponent(uddgMatch[1]);
    } else if (link.startsWith('//')) {
      link = 'https:' + link;
    }
    const title = titleMatch[2].replace(/<[^>]+>/g, '').trim();
    if (!title || !link) continue;

    const snippetMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);
    const snippet = snippetMatch
      ? snippetMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim()
      : '';

    results.push({ title, snippet, url: link });
  }
  return results;
}

const recallMemory: Tool = {
  name: 'recall_memory',
  readOnly: true,
  description: '语义搜索用户的历史(长期记忆 + 会话摘要 + 历史对话)。先走 embedding cosine 召回(语义近似),无 embedding 时回退 FTS5 关键词(支持中文 bigram 分词)。搜索范围:episodic_memories(会话摘要)、memories(长期事实)、history(对话原文)、知识图谱三元组。需要回忆过去做过/聊过什么时用。注:当前会话若关闭了「跨项目记忆」,只返回本会话及全局(无归属)记忆。',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: '搜索关键词或语义描述' } },
    required: ['query'],
  },
  async run(args, ctx) {
    const q = (args.query as string) ?? '';
    // 跨项目记忆开关:仅 crossProjectMemory === true 时全局检索;否则(默认)只看本会话
    const restrict = ctx.crossProjectMemory === true ? undefined : (ctx.convId ?? undefined);
    // 三级检索:embedding cosine(facts)→ FTS5 召回 + embedding 重排(history)→ 关键词兜底。
    // ponytail ceiling:embedding 只覆盖 memories 表(facts);history 表用 FTS5 召回 + embedding 重排(无存储,实时算)。
    try {
      // Stage 1:语义召回 facts(embedding cosine top-K)
      const embedRows = store.listMemoryEmbeddings(restrict);
      if (embedRows.length) {
        const { embed } = await import('./glm');
        const { snapshot } = await import('./settings');
        const snap = snapshot();
        const qVecArr = await embed([q], snap);
        if (qVecArr[0]?.length) {
          const qVec = new Float32Array(qVecArr[0]);
          const scored = embedRows
            .map((r) => ({ memoryId: r.memoryId, content: r.content, score: store.cosine(qVec, r.vec) }))
            .filter((r) => r.score > 0.2)
            .sort((a, b) => b.score - a.score)
            .slice(0, 20);
          if (scored.length >= 3) {
            // 命中的记忆 touch 一下(更新 lastUsed + useCount → 衰减权重 / 时间线统计才有数据)。
            for (const s of scored) {
              try { store.touchMemoryUsed(s.memoryId); } catch { /* non-blocking */ }
            }
            const body = scored
              .map((m, i) => {
                const cut = m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content;
                return `[${i + 1}] (score ${m.score.toFixed(2)}) ${cut}`;
              })
              .join('\n');
            // 知识图谱三元组也参与检索
            const tripleHits = store.searchMemoryTriples(q, 5, restrict);
            const tripleBody = tripleHits.length
              ? '\n\n## 知识图谱\n' + tripleHits.map((t, i) => `[${i + 1}] ${t.subject} → ${t.predicate} → ${t.object}`).join('\n')
              : '';
            // 会话摘要也参与检索(即使 embedding 命中充足,摘要通常信息密度更高)
            const episodeHits = store.searchEpisodicMemories(q, 5, restrict);
            const episodeBody = episodeHits.length
              ? '\n\n## 会话摘要\n' + episodeHits.map((e, i) => `[${i + 1}] ${e.summary.slice(0, 300)}`).join('\n')
              : '';
            return `语义命中 ${scored.length} 条记忆:\n${body}${tripleBody}${episodeBody}`;
          }
        }
      }
    } catch (e) {
      console.warn('[recall] embed path failed, fallback to FTS5:', (e as Error)?.message);
    }
    // Stage 2:FTS5 召回(宽)+ embedding 重排(准)—— 对 history 表(对话原文)。
    // 无 embedding 或 facts 语义命中 <3 条时走此路径。
    const memHits = store.searchMemories(q, 20, restrict);
    // 知识图谱三元组也参与检索(之前只写不读)
    const tripleHits = q ? store.searchMemoryTriples(q, 10, restrict) : [];
    // FTS5 fallback —— 覆盖对话历史(role/content 全文索引)。
    // FTS5 特殊字符(" * NEAR 等)可能导致语法错误 → try/catch
    let hits: Array<{ role: string; content: string }> = [];
    try {
      hits = store.search(q, 30, restrict); // 多取一些供重排
    } catch {
      // FTS5 语法错误 → 用转义后的查询重试
      hits = store.search(q.replace(/["*]/g, ' '), 30, restrict);
    }
    // 对 FTS5 结果做 embedding 重排(如果有 embedding 接口)——提升语义精确度。
    if (hits.length > 3) {
      try {
        const { embed } = await import('./glm');
        const { snapshot } = await import('./settings');
        const snap = snapshot();
        const hitTexts = hits.map((h) => h.content.slice(0, 500));
        const hitVecs = await embed(hitTexts, snap);
        const qVecArr = await embed([q], snap);
        if (qVecArr[0]?.length) {
          const qVec = new Float32Array(qVecArr[0]);
          hits = hits
            .map((h, i) => ({
              h,
              score: hitVecs[i]?.length ? store.cosine(qVec, new Float32Array(hitVecs[i])) : 0,
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 20)
            .map((x) => x.h);
        }
      } catch {
        // embedding 重排失败 → 保持 FTS5 原始顺序
      }
    }
    // 会话摘要(episodic_memories)— 之前完全漏搜,是召回率低的主因之一
    let episodeHits = q ? store.searchEpisodicMemories(q, 10, restrict) : [];

    // 合并结果:episodic(会话摘要) + memories(长期记忆) + triples(知识图谱) + history(对话历史)
    let allResults: Array<{ source: string; content: string }> = [
      ...episodeHits.map((e) => {
        const cut = e.summary.length > 300 ? e.summary.slice(0, 300) + '…' : e.summary;
        return { source: '摘要', content: cut };
      }),
      ...memHits.map((m) => {
        const cut = m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content;
        return { source: '记忆', content: cut };
      }),
      ...tripleHits.map((t) => ({
        source: '图谱',
        content: `${t.subject} → ${t.predicate} → ${t.object}`,
      })),
      ...hits.map((m) => {
        const preview = m.content.replace(/\n/g, ' ');
        const cut = preview.length > 200 ? preview.slice(0, 200) + '…' : preview;
        return { source: m.role, content: cut };
      }),
    ];

    // 2026-09-24 修复(同会话"刚说的话搜不到"):跨项目记忆关闭时 restrict=本会话,
    // 但 history_conv 旁表是后加的 —— 旧行无映射,restricted JOIN 直接落空,模型刚说过的话
    // 在它自己眼里"不存在"。会话限制模式下全空 → 自动放开重搜一次,结果标注「跨会话」,
    // 提示按内容相关性自行判断可用性,而不是回"没找到"。
    let globalFallback = false;
    if (!allResults.length && restrict) {
      globalFallback = true;
      const gMem = store.searchMemories(q, 10);
      const gTriple = q ? store.searchMemoryTriples(q, 5) : [];
      let gHits: Array<{ role: string; content: string }> = [];
      try {
        gHits = store.search(q, 15);
      } catch {
        try { gHits = store.search(q.replace(/["*]/g, ' '), 15); } catch { /* 全空就全空 */ }
      }
      const gEpisode = q ? store.searchEpisodicMemories(q, 5) : [];
      episodeHits = gEpisode;
      allResults = [
        ...gEpisode.map((e) => {
          const cut = e.summary.length > 300 ? e.summary.slice(0, 300) + '…' : e.summary;
          return { source: '摘要(跨会话)', content: cut };
        }),
        ...gMem.map((m) => {
          const cut = m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content;
          return { source: '记忆(跨会话)', content: cut };
        }),
        ...gTriple.map((t) => ({
          source: '图谱(跨会话)',
          content: `${t.subject} → ${t.predicate} → ${t.object}`,
        })),
        ...gHits.map((m) => {
          const preview = m.content.replace(/\n/g, ' ');
          const cut = preview.length > 200 ? preview.slice(0, 200) + '…' : preview;
          return { source: `${m.role}(跨会话)`, content: cut };
        }),
      ];
    }
    if (!allResults.length) {
      // 全空(含全局兜底):明确告诉模型下一步该怎么走,堵死「搜不到 → 反问」路径。
      const scopeNote = globalFallback
        ? '(已含全局检索)'
        : '(仅本会话;如需更早背景,换个关键词再试,或调大/开启跨项目记忆)';
      return `没有匹配「${q}」的历史${scopeNote}。注意:这只说明记忆库里没存过,不代表当前对话没有上下文 —— 用户本轮消息里给的信息(手贴摘要/报错/关键决策)仍然是有效上下文,按它继续干,不要反问"上下文是什么"。`;
    }
    const body = allResults
      .map((m, i) => `[${i + 1}] (${m.source}) ${m.content}`)
      .join('\n');
    const head = globalFallback
      ? `命中 ${allResults.length} 条(本会话无命中,以下为跨会话结果,相关性与时效请自行判断;若与当前任务无关,优先以当前对话为准):\n`
      : `命中 ${allResults.length} 条:\n`;
    return head + body;
  },
};

// MARK: grep / glob / edit_file —— 代码导航与精确编辑

// P2-2: walkFiles 已移入 file-snapshot.ts(per-cwd 文件快照 + 模糊匹配 + 最近修改优先),这里只复用。
import { getFileSnapshotInfo, globFiles, invalidateFileSnapshot } from './file-snapshot';

// glob → regex 逻辑已提取到 shared/glob.ts,两处(tools.ts + watcher.ts)共用一份。
import { globToRegex } from '../shared/glob';

const grep: Tool = {
  name: 'grep',
  readOnly: true,
  description: '在当前工作目录递归搜索文件内容(正则,大小写不敏感),返回「文件:行号: 内容」,按相关性排序(源码/精确大小写/词边界优先,同文件最多 8 条)。自动排除 node_modules/.git/dist 等。需要找代码/字符串在哪时用,比 shell grep 干净。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式' },
      glob: { type: 'string', description: '可选:只搜匹配此 glob 的文件(如 *.ts)' },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const pattern = String(args.pattern ?? '');
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      return `非法正则: ${pattern}`;
    }
    const filter = args.glob ? globToRegex(String(args.glob)) : null;
    // P2-2: 复用 per-cwd 文件快照(不再每次全量重扫)
    // OPT-9: 快照被上限截断 / 命中数封顶时不再静默 —— 结果里明确提示「只搜索了前 N 个文件」。
    const GREP_SNAPSHOT_LIMIT = 2000;
    const snapInfo = await getFileSnapshotInfo(ctx.cwd, { limit: GREP_SNAPSHOT_LIMIT });
    const files = snapInfo.files;
    const candidates: GrepHit[] = [];
    let capped = false;
    for (const f of files) {
      const rel = path.relative(ctx.cwd, f);
      if (filter && !filter.test(rel) && !filter.test(path.basename(f))) continue;
      try {
        if ((await fs.promises.stat(f)).size > 512 * 1024) continue; // 跳大文件(>512KB)
        const buf = await fs.promises.readFile(f); // 读 Buffer,下面用 decodeBuffer 做编码检测
        const body = decodeBuffer(buf); // 编码检测:BOM → UTF-8 → GBK/Big5/Shift_JIS 启发式
        for (const [i, line] of body.split('\n').entries()) {
          if (re.test(line)) {
            candidates.push({ file: rel, line: i + 1, text: line.trim().slice(0, 200) });
            if (candidates.length >= 800) { capped = true; break; }
          }
        }
      } catch {
        /* 二进制/无权限 → 跳过 */
      }
      if (capped) break;
    }
    const notes: string[] = [];
    if (snapInfo.truncated) {
      notes.push(`[快照截断] 只搜索了前 ${files.length} 个文件(文件快照上限 ${GREP_SNAPSHOT_LIMIT}),仓库文件更多,更深的文件未纳入搜索 —— 结果可能不完整,「无匹配」不等于仓库里没有。可加 glob 过滤(如 *.ts)缩小范围,或用 shell grep 指定子目录。`);
    }
    if (capped) {
      notes.push(`[命中截断] 匹配已达 ${candidates.length} 条即停止扫描,后面文件的命中未统计;建议收紧 pattern 或加 glob 过滤。`);
    }
    const tailNote = notes.length ? `\n\n${notes.join('\n')}` : '';
    if (!candidates.length) return `无匹配「${pattern}」${tailNote}`;
    // 相关性重排(大小写精确/词边界/源码目录优先,同文件限 8 条):命中太多时先看最可能的那批。
    const ranked = rankGrepHits(candidates, pattern, { max: 200, perFile: 8 });
    const out = `命中 ${candidates.length}${capped ? '+' : ''} 条(按相关性排序):\n${ranked.map((h) => `${h.file}:${h.line}: ${h.text}`).join('\n')}${tailNote}`;
    // 隐私闸:grep 结果含匹配行原文,可能带出 .env/密钥文件内容,出网前过闸。
    const blocked = await privacyGate(out);
    return blocked ?? out;
  },
};

// grep_tool_output:回捞「工具输出溢出落盘」的历史全文(context-mode 式,2026-10)。
// 主 agent 截断超长工具输出时会全文落盘并在结果尾部给出文件名,本工具按文件名/全文检索。
// 只读、只搜 userData/tool-outputs/,不碰工作区;无 convId(极老会话/理论路径)时降级为"无落盘"。
const grepToolOutputTool: Tool = {
  name: 'grep_tool_output',
  readOnly: true,
  description: '回捞历史工具输出全文(此前因超长被截断、全文已落盘的那部分)。默认搜当前会话的落盘文件;pattern 为正则。刚执行的超长工具(shell/read_file/web_fetch 等)结果尾部若提示「全文已落盘」,用本工具按正则取回中段,不必重跑命令。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式(大小写不敏感)' },
      file: { type: 'string', description: '可选:只搜这一个落盘文件名(如 1729-01.txt);不传搜全会话' },
      context: { type: 'number', description: '可选:每个命中附带前后 N 行(默认 2,上限 15)' },
      maxHits: { type: 'number', description: '可选:最多返回命中数(默认 30,上限 200)' },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    if (!ctx.convId) return '本会话无 ID(异常状态),无法回捞落盘输出。';
    const pattern = String(args.pattern ?? '');
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      return `非法正则: ${pattern}`;
    }
    const context = Math.max(0, Math.min(15, Number(args.context ?? 2)));
    const maxHits = Math.max(1, Math.min(200, Number(args.maxHits ?? 30)));
    const fileFilter = args.file ? String(args.file) : undefined;
    const hits = grepToolOutput(ctx.convId, pattern, { context, maxHits, file: fileFilter });
    return hits || `无匹配「${pattern}」(本会话可能没有落盘的超长工具输出,或该词不在被截断的中段)`;
  },
};

const glob: Tool = {
  name: 'glob',
  readOnly: true,
  description: '按 glob 模式列出当前工作目录下的文件(如 **/*.ts、src/**/*.json),返回相对路径(前 200 个)。需要知道有哪些文件时用。',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string', description: 'glob 模式' } },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const pat = String(args.pattern ?? '');
    // P2-2: 走 per-cwd 文件快照 → 精确 glob → 无通配符且无命中时模糊匹配兜底;
    // 匹配超 200 条时按相关度 + 最近修改优先排序后截断(旧实现按 BFS 顺序硬截)。
    const res = await globFiles(ctx.cwd, pat);
    // OPT-9: 快照本身被上限截断(仓库文件 > 快照上限)时明确提示,别让「没匹配到」被误读成「仓库里没有」。
    const snapNote = res.snapshotTruncated
      ? `\n\n[快照截断] 文件快照只含前 ${res.snapshotLimit} 个文件(仓库文件更多),更深的文件未纳入匹配 —— 结果可能不完整。可对子目录/更精确模式再试,或用 shell find 查找。`
      : '';
    if (!res.matched.length) return `无匹配「${pat}」${snapNote}`;
    if (res.fuzzy) {
      return `未精确匹配「${pat}」,按模糊搜索给出最相近的 ${res.matched.length} 个(相关度/最近修改优先):\n${res.matched.join('\n')}${snapNote}`;
    }
    if (res.truncated) {
      return `共 ${res.total} 个匹配(按相关性与最近修改排序,显示前 ${res.matched.length} 个):\n${res.matched.join('\n')}${snapNote}`;
    }
    return res.matched.join('\n') + snapNote;
  },
};

// repo_map:一次拿到仓库的「文件 + 顶层符号 + 依赖边」,替代盲目 glob + 逐个 read_file 猜结构。
const repoMapTool: Tool = {
  name: 'repo_map',
  readOnly: true,
  description:
    '生成仓库语义地图:递归扫描源码里的顶层符号(函数/类/接口/类型)、文件间相对依赖和跨文件调用关系,一次看清项目结构。'
    + '探索陌生代码库时先用它,再 grep / read_file 定点深入;只看某目录时传 filter(路径子串)。'
    + '传 symbol 则做「符号 → 引用」反查:返回定义位置和所有引用点(比 grep 更准,能排除注释/字符串干扰)。'
    + '支持 .ts/.tsx/.js/.py/.go/.rs。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '仓库根目录(默认当前工作目录)' },
      filter: { type: 'string', description: '只保留路径包含该子串的文件,如 "src/main" 或 "auth"' },
      max_chars: { type: 'number', description: '地图最大字符数(默认 3500,上限 12000)' },
      symbol: { type: 'string', description: '符号名:传了就做定义 + 引用反查(如 "runToolBatch"),忽略 filter/max_chars' },
    },
  },
  async run(args, ctx) {
    const root = expandPath(String(args.path ?? ''), ctx.cwd) || ctx.cwd;
    const filter = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim() : undefined;
    const maxChars = Math.max(500, Math.min(12000, Number(args.max_chars) || 3500));
    const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';
    try {
      // 延迟 require:electron 缓存目录只在 main 进程可用,测试环境走内存缓存。
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const rm = require('./repo-map') as typeof import('./repo-map');
      if (symbol) return rm.renderSymbolLookup(rm.findSymbolReferences(root, symbol));
      return rm.repoMapText(root, { filter, maxChars });
    } catch (e) {
      return `repo_map 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

// diagnostics:按项目类型自动选检查器(tsc / eslint / pyright / py_compile / gopls / go vet)。
// write_file / edit_file 成功后也会自动跑一次(diagnostics.ts diagnoseAfterEdit),本工具用于手动全量复查。
const diagnosticsTool: Tool = {
  name: 'diagnostics',
  readOnly: true,
  description:
    '跑项目的类型检查/静态检查,返回错误清单(文件:行:列 + 消息)。按项目类型自动选工具:'
    + 'TS/JS → tsc(有 tsconfig)或 eslint(有 eslint 配置);Python → pyright(装了的话)或 python3 语法编译;Go → gopls check 或 go vet。'
    + 'write_file / edit_file 之后系统已自动跑过一次(结果附在工具返回里),这里用于手动全量复查或改完多处后统一确认。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要检查的文件或目录(默认当前工作目录)' },
      max_errors: { type: 'number', description: '最多返回多少条(默认 30,上限 100)' },
    },
  },
  async run(args, ctx) {
    const target = expandPath(String(args.path ?? ''), ctx.cwd) || ctx.cwd;
    try {
      return await diagnosticsReport({ target, cwd: ctx.cwd, maxErrors: Number(args.max_errors) || undefined });
    } catch (e) {
      return `诊断执行失败: ${sanitizeError(e)}`;
    }
  },
};

// edit_file:精确替换文件中的一段(比 write_file 安全 —— 只改指定片段,不动其它)。
const editFile: Tool = {
  name: 'edit_file',
  description: '把文件里 old_string 那段替换为 new_string。空白/缩进差异会自动归一化(找不到精确匹配时会按行重试),但仍建议带上足够上下文;模糊匹配到多处且无法唯一确定时不会改动。默认只替换第一处,replace_all=true 替换全部。找不到时会给出最接近的片段供复制。改代码首选这个,不要用 write_file 整体覆盖。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件绝对或相对路径' },
      old_string: { type: 'string', description: '要替换的原文本(带 2~3 行上下文更稳;空白差异会自动容错)' },
      new_string: { type: 'string', description: '替换成的新文本' },
      replace_all: { type: 'boolean', description: '是否替换所有匹配处(默认 false,只第一处)' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  async run(args, ctx) {
    const p = expandPath(String(args.path ?? ''), ctx.cwd);
    const oldS = String(args.old_string ?? '');
    const newS = String(args.new_string ?? '');
    if (!p) return '缺少 path';
    if (!oldS) return '缺少 old_string';
    if (isBinaryPath(p)) return `拒绝编辑二进制文件: ${path.basename(p)}(${path.extname(p)})。文本工具会损坏它。`;
    // 沙箱检查:readOnly 拦截写;workspaceWrite 限制 cwd 内。
    const guard = sandboxCheck(ctx.sandbox, p, ctx.cwd, true);
    if (guard) return guard;
    let raw: Buffer;
    let body: string;
    try {
      raw = fs.readFileSync(p);
      body = decodeBuffer(raw);
    } catch {
      return `读不到: ${p}`;
    }
    // 读到原文后立刻快照,在替换/写入之前。哪怕后续 oldS 找不到也不会丢回滚点。
    if (ctx.convId) takeSnapshot({ convId: ctx.convId, cwd: ctx.cwd, absPath: p, tool: 'edit_file', contentBefore: body });
    // CRLF 容错匹配:模型按 \n 写 old_string,CRLF 文件里差一个 \r 永远失配
    // (2026-09-29 事故根因,逼模型绕道 PowerShell 反被 BOM/全局替换毒害)。
    // 解法:直接匹配失败时,把 old/new 的 \n 升级成 \r\n 再试一次。
    // CRLF-tolerant match: if literal match fails, retry with \n → \r\n in old/new.
    let oldEff = oldS;
    let newEff = newS;
    if (!body.includes(oldS) && oldS.includes('\n') && !oldS.includes('\r')) {
      const oldCRLF = oldS.replace(/\n/g, '\r\n');
      if (body.includes(oldCRLF)) {
        oldEff = oldCRLF;
        newEff = newS.includes('\r') ? newS : newS.replace(/\n/g, '\r\n');
      }
    }
    if (!body.includes(oldEff)) {
      // 精确/CRLF 都失配 → 空白与缩进归一化后再试一次(2026-11:4.4% 的 edit_file 死在这里)。
      // 归一化后仍多处命中且没开 replace_all → 拒绝执行,让模型补上下文 —— 宁可不改,不能改错位置。
      const fz = fuzzyEdit(body, oldS, newS, args.replace_all === true);
      if (fz.kind === 'none') {
        const hints = fz.suggestions.length
          ? '\n\n最接近的片段(请直接复制下面原文作为 old_string):\n' + fz.suggestions
            .map((s) => `  L${s.line} (相似度 ${Math.round(s.score * 100)}%):\n${s.lines.map((l) => `    ${l}`).join('\n')}`)
            .join('\n')
          : '\n建议先用 read_file 看实际内容,再复制原文重试。';
        return `未找到要替换的片段(已尝试空白/缩进归一化)。文件 ${body.length} 字节,未改动。${hints}`;
      }
      if (fz.kind === 'ambiguous') {
        return `未找到要替换的片段:空白归一化后匹配到 ${fz.lines.length} 处(行 ${fz.lines.join(', ')}),无法确定改哪一处,未改动。`
          + '\n请在 old_string 里多带 2~3 行独特上下文后重试,或用 replace_all=true 明确替换全部。';
      }
      let text = fz.text;
      let count = fz.count;
      // 写回保真:原文件是 CRLF/BOM 就按原样编码,不产生全文件换行 diff,不丢 BOM。
      const encodedFuzzy = encodeWithStyle(raw, text);
      if (!encodedFuzzy) return '该文件是 UTF-16 编码,字符串级编辑会破坏它,请用支持编码的编辑器处理。';
      try {
        atomicWriteRaw(p, encodedFuzzy);
        invalidateFileSnapshot(ctx.cwd); // P2-2: 写盘后失效文件快照
        const [diag, tests, visual] = await Promise.all([
          diagnoseAfterEdit({ cwd: ctx.cwd, file: p }),
          testAfterEdit({ cwd: ctx.cwd, file: p }),
          autoVisualAfterEdit({ cwd: ctx.cwd, file: p, convId: ctx.convId }),
        ]);
        const done = `已替换 ${count} 处(模糊匹配:空白/缩进归一化${fz.reindented ? ',已重排缩进' : ''};行 ${fz.lines.join(', ')})→ ${p}`;
        return [done, diag, tests, visual].filter(Boolean).join('\n\n');
      } catch (e) {
        return `写入失败: ${sanitizeError(e)}`;
      }
    }
    let text: string;
    let count: number;
    if (args.replace_all === true) {
      count = body.split(oldEff).length - 1;
      text = body.split(oldEff).join(newEff);
    } else {
      const i = body.indexOf(oldEff);
      text = body.slice(0, i) + newEff + body.slice(i + oldEff.length);
      count = 1;
    }
    // 写回保真:原文件是 CRLF/BOM 就按原样编码,不产生全文件换行 diff,不丢 BOM。
    const encoded = encodeWithStyle(raw, text);
    if (!encoded) return '该文件是 UTF-16 编码,字符串级编辑会破坏它,请用支持编码的编辑器处理。';
    try {
      atomicWriteRaw(p, encoded);
      invalidateFileSnapshot(ctx.cwd); // P2-2: 写盘后失效文件快照
      // 诊断/测试/视觉三闸:错误随结果回灌 —— 早一轮发现就少一轮返工。
      const [diag, tests, visual] = await Promise.all([
        diagnoseAfterEdit({ cwd: ctx.cwd, file: p }),
        testAfterEdit({ cwd: ctx.cwd, file: p }),
        autoVisualAfterEdit({ cwd: ctx.cwd, file: p, convId: ctx.convId }),
      ]);
      const done = `已替换 ${count} 处 → ${p}`;
      return [done, diag, tests, visual].filter(Boolean).join('\n\n');
    } catch (e) {
      return `写入失败: ${sanitizeError(e)}`;
    }
  },
};

// git_diff:看工作区/暂存区/某次提交的文件 diff。比 shell + git diff 干净(无确认、自动截断)。
// readOnly → 同轮可并发(常与 read_file/grep 一起查代码)。
// 用 execFile 而非 shellExec —— argv 直传 git,不经 shell,消除命令注入面。
// git ref 白名单:只允许字母/数字 / - . _ / ~ ^ 等安全字符,拦掉 ; & | $ ` 等 shell 元字符。
function safeGitRef(ref: string): boolean {
  // git ref 安全字符集:字母、数字、/ - . _ ~ ^ 以及 HEAD/FETCH_HEAD 等常见 ref
  return /^[\w./~^_-]+$/.test(ref);
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);

// ── 企业微信 OA 审批工具(服务端 API,与智能机器人 WS 通道独立)──
// wecom-oa.ts:corpid+corpsecret → access_token → getapprovalinfo/getapprovaldetail。
// 配置未填时返回配置指引(不抛崩);详情的 apply_data 控件数组压成「标题: 值」行。
// WeCom OA approval tools (server API, independent of the bot WS channel in wecom.ts).
const wecomApprovalList: Tool = {
  name: 'wecom_approval_list',
  readOnly: true,
  description:
    '查询企业微信「审批应用」的审批单号列表。按提交时间范围(必填,跨度≤31天)筛选,可选模板/申请人/部门/审批状态过滤。返回审批单号列表(可翻页),配合 wecom_approval_detail 查单据详情。需要已在设置中配置企业微信 OA 凭证(corpid + 自建应用 corpsecret),且应用已在企业微信后台「审批-API-审批数据权限」授权。',
  parameters: {
    type: 'object',
    properties: {
      days: { type: 'number', description: '查最近 N 天(默认 7,最大 31)。与 starttime/endtime 二选一,days 优先' },
      starttime: { type: 'number', description: '开始时间(Unix 秒)。days 未传时必填' },
      endtime: { type: 'number', description: '结束时间(Unix 秒,默认现在)。days 未传时与 starttime 成对使用' },
      template_id: { type: 'string', description: '可选:按审批模板 id 筛选' },
      creator: { type: 'string', description: '可选:按申请人 userid 筛选' },
      department: { type: 'string', description: '可选:按提单者所在部门 id 筛选' },
      sp_status: { type: 'number', description: '可选:审批状态。1 审批中 / 2 已通过 / 3 已驳回 / 4 已撤销 / 6 通过后撤销 / 7 已删除 / 10 已支付' },
      record_type: { type: 'number', description: '可选:审批单类型。1 请假 2 补卡 3 出差 4 外出 5 加班 6 调班 7 会议室 8 退款 9 红包报销(仅 2021/05/31 后新单)' },
      size: { type: 'number', description: '可选:单次拉取条数(默认 100,上限 100)' },
      cursor: { type: 'string', description: '可选:翻页游标(上次返回的 new_next_cursor)' },
    },
  },
  async run(args) {
    const oa = require('./wecom-oa') as typeof import('./wecom-oa');
    const now = Math.floor(Date.now() / 1000);
    let starttime: number;
    let endtime = Math.floor(Number(args.endtime ?? 0)) || now;
    if (args.days != null) {
      const d = Math.min(Math.max(Number(args.days), 0.04), 31); // 最小 ~1h,最大 31 天
      starttime = endtime - Math.floor(d * 86400);
    } else if (args.starttime != null) {
      starttime = Math.floor(Number(args.starttime));
    } else {
      starttime = endtime - 7 * 86400; // 默认最近 7 天
    }
    const filters: InstanceType<typeof oa.WeComOAError> extends never ? never[] : { key: string; value: string }[] = [];
    const push = (key: string, v: unknown): void => { if (v != null && v !== '') filters.push({ key, value: String(v) }); };
    push('template_id', args.template_id);
    push('creator', args.creator);
    push('department', args.department);
    push('sp_status', args.sp_status);
    push('record_type', args.record_type);
    try {
      const r = await oa.getApprovalInfo({
        starttime, endtime,
        size: args.size != null ? Number(args.size) : undefined,
        cursor: args.cursor ? String(args.cursor) : undefined,
        filters: filters.length ? filters.map((f) => ({ [f.key]: f.value })) as never : undefined,
      });
      if (r.sp_no_list.length === 0) {
        return `时间范围内(${new Date(starttime * 1000).toLocaleString()} ~ ${new Date(endtime * 1000).toLocaleString()})没有符合条件的审批单。可扩大 days 或放宽筛选。`;
      }
      const lines = r.sp_no_list.map((no) => `- ${no}`);
      const more = r.new_next_cursor
        ? `\n\n(未拉完,用 cursor="${r.new_next_cursor}" 继续翻页)`
        : '\n\n(已拉完)';
      return `共 ${r.sp_no_list.length} 条审批单:\n${lines.join('\n')}${more}`;
    } catch (e) {
      if (e instanceof oa.WeComOAError) return `❌ 企业微信 OA 错误(${e.errcode}): ${e.message}`;
      return `❌ 查询失败: ${e instanceof Error ? e.message : String(e)}`;
    }
  },
};

const wecomApprovalDetail: Tool = {
  name: 'wecom_approval_detail',
  readOnly: true,
  description:
    '查询企业微信审批单的完整详情(申请表单字段、审批流程节点、审批意见)。需要审批单号(从 wecom_approval_list 获得,或用户直接给单号如 202409120001)。',
  parameters: {
    type: 'object',
    properties: {
      sp_no: { type: 'string', description: '审批单编号,如 "202409120001"' },
    },
    required: ['sp_no'],
  },
  async run(args) {
    const oa = require('./wecom-oa') as typeof import('./wecom-oa');
    const spNo = String(args.sp_no ?? '').trim();
    if (!spNo) return '缺少 sp_no(审批单编号)';
    try {
      const info = await oa.getApprovalDetail(spNo);
      const status = Number(info.sp_status ?? 0);
      const statusLabel = oa.SP_STATUS_LABEL[status] ?? String(status || '未知');
      const applyer = (info.applyer as { userid?: string } | undefined)?.userid ?? '?';
      const applyTime = typeof info.apply_time === 'number' ? new Date(info.apply_time * 1000).toLocaleString() : '?';
      const parts: string[] = [
        `单号: ${info.sp_no ?? spNo}`,
        `类型: ${info.sp_name ?? '?'}`,
        `状态: ${statusLabel}`,
        `申请人: ${applyer}`,
        `提交时间: ${applyTime}`,
      ];
      // 审批流节点(sp_record):每个节点列审批人 + 状态 + 意见
      const records = Array.isArray(info.sp_record) ? info.sp_record as Array<Record<string, unknown>> : [];
      if (records.length) {
        const nodeLines: string[] = [];
        for (const rec of records) {
          const details = Array.isArray(rec.details) ? rec.details as Array<Record<string, unknown>> : [];
          for (const d of details) {
            const uid = (d.approver as { userid?: string } | undefined)?.userid ?? '?';
            const st = oa.SP_STATUS_LABEL[Number(d.sp_status)] ?? String(d.sp_status);
            const speech = typeof d.speech === 'string' && d.speech ? ` 意见:"${d.speech}"` : '';
            const t = typeof d.sptime === 'number' && d.sptime > 0 ? ` @${new Date(d.sptime * 1000).toLocaleString()}` : '';
            nodeLines.push(`  - ${uid}: ${st}${speech}${t}`);
          }
        }
        if (nodeLines.length) parts.push(`审批流程:\n${nodeLines.join('\n')}`);
      }
      // 表单字段(apply_data 压平)
      const fields = oa.flattenApplyData(info);
      if (fields.length) parts.push(`表单内容:\n${fields.map((f) => `  ${f}`).join('\n')}`);
      // 备注
      const comments = Array.isArray(info.comments) ? info.comments as Array<Record<string, unknown>> : [];
      if (comments.length) {
        const cLines = comments.map((c) => {
          const uid = (c.commentUserInfo as { userid?: string } | undefined)?.userid ?? '?';
          return `  - ${uid}: ${String(c.commentcontent ?? '')}`;
        });
        parts.push(`备注:\n${cLines.join('\n')}`);
      }
      return parts.join('\n');
    } catch (e) {
      if (e instanceof oa.WeComOAError) return `❌ 企业微信 OA 错误(${e.errcode}): ${e.message}`;
      return `❌ 查询失败: ${e instanceof Error ? e.message : String(e)}`;
    }
  },
};

const gitDiff: Tool = {  name: 'git_diff',
  readOnly: true,
  description:
    '看 git 仓库里的文件 diff。三种模式:(1) 不传参 = 工作区相对 HEAD 的所有改动;(2) 传 file = 单个文件;(3) 传 ref = 与某个提交/分支比较(如 ref=HEAD~1 看上次提交后的变化,cached=true 看已 staged 的)。需要先看改动再决定怎么改代码时用,比 shell git diff 干净(自动跳过确认)。',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: '可选:只看这个文件(相对路径)' },
      ref: { type: 'string', description: '可选:git ref(commit hash / 分支 / HEAD~N)。默认 HEAD' },
      cached: { type: 'boolean', description: '可选:true = 看 staged 的 diff(--cached)。默认 false' },
    },
  },
  async run(args, ctx) {
    if (!ctx.cwd) return '❌ 当前会话没有 cwd,无法跑 git';
    const ref = String(args.ref ?? 'HEAD');
    if (!safeGitRef(ref)) return `❌ 不安全的 git ref: "${ref}"(只允许字母/数字/./-/~/^/_)`;
    // 构建 argv,直传 execFile —— 不经 shell,无注入风险。
    const gitArgs = ['diff', '--no-color'];
    if (args.cached) gitArgs.push('--cached');
    gitArgs.push(ref);
    if (args.file) gitArgs.push('--', String(args.file));
    try {
      const { stdout, stderr } = await execFileAsync('git', gitArgs, {
        cwd: ctx.cwd,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 30_000,
      });
      const out = (stdout || '') + (stderr || '');
      if (!out.trim()) return '(无改动)';
      const text = out.length > 20000 ? out.slice(0, 20000) + '\n…[diff 过长,已截断;缩小范围(传 file)看完整]' : out;
      // 隐私闸:diff 里常见贴进来的密钥/凭据改动(如误提交的 .env),出网前过闸。
      const blocked = await privacyGate(text);
      return blocked ?? text;
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string };
      const out = (err.stdout || '') + (err.stderr || '');
      const code = err.code ?? 1;
      return out ? `[exit ${code}] ${out}` : `git diff 失败: ${err.message}`;
    }
  },
};

// remember_fact / recall_fact:会话级 KV 锚点(P0-2)。
// v2 多步任务关键产出(文件路径列表、关键决策、临时文件名)存这里,不被 trim/compact 砍掉。
// key 在同一 conv 内唯一;value 纯文本或 JSON 字符串。sub-agent 也可调用 recall_fact 跨子任务共享。
// 不参与跨会话同步,每个 conv 独立 —— 与 memories(跨轮长期记忆)互补。
const rememberFact: Tool = {
  name: 'remember_fact',
  description:
    '保存一个会话级锚点(键值对)到 SQLite。后续步骤可 recall_fact 读取。\n' +
    '适用场景:v2 多步任务的关键产出(产出的文件路径列表、关键决策、临时文件名)、\n' +
    'v1 长对话中需要跨轮持久化的数据(不能仅依赖对话 history,会被 trim/compact 砍掉)。\n' +
    '注意:不要把寒暄 / 一次性细节 / 已能从文件读到的内容存这里 —— 锚点应当是"后续步骤会反复用到"的关键数据。',
  parameters: {
    type: 'object',
    properties: {
      key: { type: 'string', description: '锚点 key(同 conv 内唯一,建议短且语义清晰,如 "step1_files")' },
      value: { type: 'string', description: '锚点 value(纯文本或 JSON 字符串)' },
    },
    required: ['key', 'value'],
  },
  async run(args, ctx) {
    const key = String(args.key ?? '').trim();
    const value = String(args.value ?? '');
    if (!key) return '缺少 key';
    if (!ctx.convId) return '该上下文不支持 fact(无 convId)';
    try {
      store.saveFact(ctx.convId, key, value);
      // 状态事件方便 UI 显示(类型 'status',text 字段)
      return `已记住: ${key} = ${value.length > 80 ? value.slice(0, 80) + '…' : value}`;
    } catch (e) {
      return `remember_fact 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

const recallFact: Tool = {
  name: 'recall_fact',
  description:
    '读取之前 remember_fact 保存的会话锚点。key 不存在时返回 "(无此 key)"。\n' +
    '通常在多步任务的新步骤开始时调用一次,获取前步的关键产出。',
  parameters: {
    type: 'object',
    properties: { key: { type: 'string', description: '要读取的锚点 key' } },
    required: ['key'],
  },
  async run(args, ctx) {
    const key = String(args.key ?? '').trim();
    if (!key) return '缺少 key';
    if (!ctx.convId) return '该上下文不支持 fact(无 convId)';
    try {
      const v = store.loadFact(ctx.convId, key);
      return v ?? '(无此 key)';
    } catch (e) {
      return `recall_fact 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

// P0: Memory Blocks 工具 — 让 agent 结构化编辑自己的长期记忆(借鉴 Letta core_memory_replace/append)。
// 与 remember_fact 的区别:remember_fact 是会话级临时 KV,memory_replace/append 是全局持久的核心记忆块。
// block label 含义:persona(系统人设,只读)/ user_profile(用户画像)/ project_context(项目上下文)/ active_goals(当前目标)。
const memoryReplace: Tool = {
  name: 'memory_replace',
  description:
    '更新你的核心记忆块(Memory Block)。这是结构化的长期记忆,持久跨会话,每轮注入到上下文中。\n' +
    '可用 block: user_profile(用户画像) / project_context(项目上下文) / active_goals(当前目标)。\n' +
    '用法:传入 block 名和完整新内容(会完全覆盖旧内容)。\n' +
    '示例:发现用户切换了项目 → 更新 project_context;\n' +
    '发现之前记的 user_profile 过时了 → 用最新信息替换。\n' +
    '注意:persona block 是只读的(由系统管理),不可替换。',
  parameters: {
    type: 'object',
    properties: {
      block: {
        type: 'string',
        enum: ['user_profile', 'project_context', 'active_goals'],
        description: '要更新的记忆块名称',
      },
      content: { type: 'string', description: '完整的新内容(覆盖旧内容)' },
    },
    required: ['block', 'content'],
  },
  async run(args) {
    const block = String(args.block ?? '').trim();
    const content = String(args.content ?? '');
    if (!block || !content) return '缺少 block 或 content';
    try {
      const r = store.updateMemoryBlock(block, content);
      if (!r.ok) return `更新失败:block "${block}" 不存在或只读。`;
      // 截断如实上报(2026-09 修复:此前超限静默截尾,模型误以为完整存入)。
      if (r.droppedTail && r.droppedTail > 0) {
        return `⚠️ 已更新 ${block},但内容超过块上限:末尾 ${r.droppedTail} 字符被截断(存入 ${r.stored} 字符)。请缩短内容,或分块整理后用 memory_replace 重写。`;
      }
      return `✅ 已更新 ${block}(${r.stored} 字符)`;
    } catch (e) {
      return `memory_replace 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

const memoryAppend: Tool = {
  name: 'memory_append',
  description:
    '向你的核心记忆块(Memory Block)追加内容。不会覆盖已有内容,在末尾追加。\n' +
    '可用 block: user_profile / project_context / active_goals。\n' +
    '适用场景:逐步积累用户信息,不想覆盖已有内容。\n' +
    '注意:块满时最旧内容从头部滚动淘汰,保留最新追加的内容;发生淘汰时回执会注明淘汰字数。',
  parameters: {
    type: 'object',
    properties: {
      block: {
        type: 'string',
        enum: ['user_profile', 'project_context', 'active_goals'],
        description: '要追加到的记忆块名称',
      },
      content: { type: 'string', description: '要追加的内容' },
    },
    required: ['block', 'content'],
  },
  async run(args) {
    const block = String(args.block ?? '').trim();
    const content = String(args.content ?? '');
    if (!block || !content) return '缺少 block 或 content';
    try {
      const r = store.appendMemoryBlock(block, content);
      if (!r.ok) return `追加失败:block "${block}" 不存在或只读。`;
      // 满块滚动淘汰如实上报(2026-09 修复:此前截掉的是新追加内容却回 ✅)。
      if (r.droppedHead && r.droppedHead > 0) {
        return `⚠️ 已追加到 ${block},但块已满(${r.stored} 字符):头部最旧 ${r.droppedHead} 字符被滚动淘汰,新内容完整保留在末尾。建议用 memory_replace 重新整理该块,删除过时条目。`;
      }
      return `✅ 已追加到 ${block}(${r.stored} 字符)`;
    } catch (e) {
      return `memory_append 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

// lesson_manage(2026-10 P1):教训自维护 —— 发现注入的教训过时/写错/环境已变时修正或删除。
// 教训是"环境属性"常驻注入,错教训每轮都在污染上下文,必须给模型自清理通道(不能只靠人肉开 SQLite)。
const lessonManage: Tool = {
  name: 'lesson_manage',
  description:
    '管理「项目教训」(📒 注入区的踩坑教训)。action=list 列出对当前仓库生效的全部教训(含 id);\n' +
    'action=forget 按 id 删除一条已过时/已失效的教训(如:坑已在新版本修复、教训描述的环境已不存在);\n' +
    'action=revise 按 id 改写教训内容(保持 ≤40 字,写清场景+做法+原因)。\n' +
    '只在确认教训确实过时或错误时才删,不要为了"省上下文"删除仍然有效的教训。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'forget', 'revise'], description: 'list=列出;forget=删除;revise=改写' },
      id: { type: 'string', description: 'forget/revise 必填:教训 id(list 输出里的)' },
      content: { type: 'string', description: 'revise 必填:新的教训内容' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const act = String(args.action ?? 'list');
    const cwd = ctx.cwd ?? '';
    if (act === 'list') {
      const lessons = cwd ? store.loadLessons(cwd, 50) : store.loadLessons(process.cwd(), 50);
      if (!lessons.length) return '(当前仓库无生效教训)';
      return lessons
        .map((l) => `${l.id} | ${l.scopeCwd ? '仓库级' : '全局'} | importance=${l.importance} | ${new Date(l.createdAt * 1000).toISOString().slice(0, 10)} | ${l.content}`)
        .join('\n');
    }
    const id = String(args.id ?? '').trim();
    if (!id) return 'forget/revise 需要 id(先 action=list 查看)';
    if (act === 'forget') {
      // 删前校验:只允许动 lesson 类;不存在直接报(不静默假成功)
      const target = store.getMemoryKind(id);
      if (target === null) return `id ${id} 不存在`;
      if (target !== 'lesson') return `id ${id} 不是教训(${target}),拒绝删除 —— fact/rule 走 memory 管理或设置页`;
      store.deleteMemory(id);
      return `✅ 已删除教训 ${id}`;
    }
    if (act === 'revise') {
      const content = String(args.content ?? '').trim();
      if (!content) return 'revise 需要 content';
      const target = store.getMemoryKind(id);
      if (target !== 'lesson') return `id ${id} 不是教训或不存在`;
      store.updateMemory(id, content);
      return `✅ 已改写教训 ${id}: ${content}`;
    }
    return `未知 action: ${act}`;
  },
};

// dispatch_agent:派发独立子任务给子 agent。Direct 默认走 runAgentLoop(只读工具集);
// engine=claudeCode / codex 时跨引擎:走对应 CLI 的 one-shot 模式,只读、不递归。
// 对应 CC 的 AgentTool 最小版 + 跨引擎扩展。readOnly 留空 → 串行,避免同轮多个 subagent 并发 LLM 风暴。
// P1:新增 scope 参数,让 LLM 选择 sub-agent 拿到多少 parent history。参照 Codex SpawnAgentForkMode。
const dispatchAgent: Tool = {
  name: 'dispatch_agent',
  description:
    '派发一个独立子任务给子 agent(独立上下文)。默认走 Direct 引擎(只读工具集:read_file/grep/glob/web_fetch/recall_memory/recall_fact)。设 engine=claudeCode 或 codex 跨引擎:走对应 CLI 的 one-shot(同样只读)。用于并行探索或大任务分解,可以借力更强的模型完成子任务。子 agent 不能写文件、不能起 shell、不能再派发子任务;完成后用文本汇报结果。\n\n' +
    '**model 参数**:已忽略 — 子 agent 模型由设置决定(频道子模型 > 全局子 Agent 模型 > 主模型),传了也无效,不要传。\n\n' +
    '**role 参数**:填角色库里的角色 id(如 "code-reviewer" / "researcher" / "copywriter"),子 agent 会自动套用该角色的专业提示词与交付物格式;省略 = 通用只读子 agent。\n\n' +
    '**scope 参数(关键)**:决定子 agent 拿到多少 parent conversation 历史。\n' +
    '- "none"(默认):子 agent 完全独立,只看到 prompt。最便宜,适合"独立探索/查文档"任务。\n' +
    '- "last_n_turns":注入 parent 最近 N 轮 user/assistant(默认 N=3)。子 agent 知道"在干嘛",适合"基于刚才对话的延伸任务"。\n' +
    '- "summary_only":跑一次 LLM 摘要 parent history 注入子 agent。代价较高,慎用。\n' +
    '- "full_history":parent 全量 history 注入。**最贵,通常不要用**。',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '给子 agent 的详细任务描述(目标 + 约束)' },
      engine: {
        type: 'string',
        enum: ['direct', 'claudeCode', 'codex'],
        description: "子任务用的引擎。默认 'direct'(本地 ReAct + GLM)。'claudeCode' / 'codex' 走对应 CLI one-shot。",
      },
      model: {
        type: 'string',
        description: '子 agent 用的大模型(仅 Direct 引擎生效)。通常留空:自动使用频道/全局配置的子 Agent 模型,未配置则跟随主 agent。',
      },
      scope: {
        type: 'object',
        description: 'P1:子 agent 接收 parent history 的范围',
        properties: {
          mode: {
            type: 'string',
            enum: ['none', 'last_n_turns', 'summary_only', 'full_history'],
            description: '默认 "none"。last_n_turns 推荐 3 轮(经验值,够上下文又不贵)。',
          },
          n: {
            type: 'number',
            description: '仅 last_n_turns 模式有效:取最近 N 个 user 消息 + 对应 assistant 回复。默认 3。',
          },
        },
      },
      role: {
        type: 'string',
        description: '可选:角色库里的角色 id(如 "code-reviewer"/"researcher"/"copywriter"),或自定义职责文本。命中角色库时子 agent 自动套用该角色的专业提示词与交付物格式;省略 = 通用子 agent。',
      },
    },
    required: ['prompt'],
  },
  async run(args, ctx) {
    if (!ctx.spawn) return '该引擎不支持子任务派发。';
    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return '缺少 prompt';
    const engine = (args.engine as SubEngine) ?? 'direct';
    // P1:解析 scope,默认 'none'。空对象也当 none 处理。
    let scope: SpawnScopeConfig = { mode: 'none' };
    const scopeArg = args.scope as { mode?: string; n?: number } | undefined;
    if (scopeArg?.mode === 'last_n_turns') {
      scope = { mode: 'last_n_turns', n: scopeArg.n && scopeArg.n > 0 ? Math.min(scopeArg.n, 10) : 3 };
    } else if (scopeArg?.mode === 'summary_only') {
      scope = { mode: 'summary_only' };
    } else if (scopeArg?.mode === 'full_history') {
      scope = { mode: 'full_history' };
    }
    try {
      return await ctx.spawn({
        prompt,
        signal: ctx.signal ?? new AbortController().signal,
        engine,
        model: args.model ? String(args.model) : undefined,
        scope,
        role: args.role ? String(args.role) : undefined,
      });
    } catch (e) {
      const err = e as Error;
      // 超时 abort 的错误信息要可读 — "operation aborted" 会让主 agent 盲目原样重试
      if (err?.name === 'AbortError' || /abort/i.test(err?.message ?? '')) {
        return '子任务超时或被取消(8 分钟上限)。建议:把任务拆小(一次只查一个目标),或换更具体的 prompt 减少探查轮数,不要原样重试同一个任务。';
      }
      return `子任务出错: ${err?.message ?? e}`;
    }
  },
};

// P2:AgentTeams 多 agent 协作工具。
// 工作流:spawn_team 创建团队 → team_broadcast 派活 → team_send 单独追问 → team_close 收尾。
// 每个 member 是独立只读 sub-agent(复用 SUBAGENT_PROMPT),有自己持久化的 history。
// 成员间通过 recall_fact 共享数据(主会话的 remember_fact 也对 member 可见)。
const spawnTeam: Tool = {
  name: 'spawn_team',
  description:
    '创建一个 agent 团队(team)。每个 member 是独立只读 sub-agent,有各自持久化的 history。\n' +
    '适合"并行调研 / 多视角评审 / 分模块探查"场景。**与 dispatch_agent 的区别**:dispatch_agent 起一次性 sub-agent,\n' +
    'team 的 member 可以反复对话(每次看到自己 history 累积),且多个 member 可以同时持有"团队上下文"。\n\n' +
    '使用流程:\n' +
    '1. spawn_team({ members: [{name, role}, ...] }) → 返回 team_id 和 member 列表\n' +
    '2. team_broadcast({ team_id, message }) → 给所有 member 发同一条指令,各自独立处理\n' +
    '3. team_send({ team_id, member_name, message }) → 单独追问某个 member\n' +
    '4. team_close({ team_id }) → 团队完成,可删除;不调用 close 也能继续用(members 持久化)',
  parameters: {
    type: 'object',
    properties: {
      members: {
        type: 'array',
        description: '成员列表。每个 member 必须有 name(短标识)和 role(角色:优先填角色库里的角色 id 如 "architect"/"copywriter"/"code-reviewer",或填自定义职责文本如 "前端模块探查")',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '成员名(团队内唯一,用于 team_send)' },
            role: { type: 'string', description: '角色 id(命中角色库 → 套用专业提示词与交付物格式)或自定义职责描述' },
          },
          required: ['name', 'role'],
        },
      },
    },
    required: ['members'],
  },
  async run(args, ctx) {
    if (!ctx.convId) return '该上下文不支持 team(无 convId)';
    const members = (args.members as Array<{ name?: string; role?: string }> | undefined) ?? [];
    if (members.length === 0) return '缺少 members';
    if (members.length > 8) return '成员过多(上限 8),请拆成多个 team 或缩减';
    const teamId = `conv:${ctx.convId}:team:${Date.now().toString(36)}`;
    const now = Date.now() / 1000;
    const seen = new Set<string>();
    for (const m of members) {
      const name = String(m.name ?? '').trim();
      const role = String(m.role ?? '').trim();
      if (!name || !role) return '每个 member 必须有 name 和 role';
      if (seen.has(name)) return `成员名重复: ${name}`;
      seen.add(name);
      store.upsertTeamMember({
        team_id: teamId,
        member_id: name,
        name,
        role,
        history: '[]',
        last_message: null,
        last_result: null,
        status: 'idle',
        created_at: now,
        updated_at: now,
      });
    }
    ensureBoard(teamId); // 预建共享黑板(team_id 键;成员结论自动沉淀,读侧 kinet_bb_read)
    recordRolesUse(members.map((m) => String(m.role ?? ''))); // 团队进化 6:角色使用统计(被编入团队)
    return JSON.stringify({
      team_id: teamId,
      // 团队进化 1:返回每个成员命中的角色(未命中 → null,按自定义职责文本运行)
      members: members.map((m) => {
        const r = getRole(String(m.role ?? ''), ctx.cwd);
        return { name: m.name, role: m.role, role_id: r?.id ?? null, role_title: r?.name ?? null };
      }),
      blackboard: 'enabled(共享黑板已开:各成员结论会自动沉淀,读侧用 kinet_bb_read list/read)',
    });
  },
};

const teamBroadcast: Tool = {
  name: 'team_broadcast',
  description:
    '给 team 的所有 member 发同一条指令。每个 member 独立处理,各自跑一次 LLM,各自更新自己的 history。\n' +
    '返回每位 member 的回答(按成员顺序)。适合"统一问询所有模块的状态"。',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string', description: 'spawn_team 返回的 team_id' },
      message: { type: 'string', description: '广播给所有 member 的指令' },
    },
    required: ['team_id', 'message'],
  },
  async run(args, ctx) {
    if (!ctx.convId || !ctx.teamRun) return '该上下文不支持 team run(无 convId 或 teamRun)';
    const teamId = String(args.team_id ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!teamId || !message) return '缺少 team_id 或 message';
    const members = store.listTeamMembers(teamId);
    if (members.length === 0) return `team 不存在或已关闭: ${teamId}`;
    try {
      const r = await ctx.teamRun({ teamId, memberNames: members.map((m) => m.member_id), message });
      return r.text;
    } catch (e) {
      return `team_broadcast 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

const teamSend: Tool = {
  name: 'team_send',
  description:
    '单独给 team 的某个 member 发指令。Member 看到自己 history + 这条消息,跑一次 LLM。\n' +
    '返回该 member 的回答。适合"追问某个 member 上一轮没说完的" 或 "独立咨询某个专家"。',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string' },
      member_name: { type: 'string', description: 'spawn_team 时声明的 name' },
      message: { type: 'string' },
    },
    required: ['team_id', 'member_name', 'message'],
  },
  async run(args, ctx) {
    if (!ctx.convId || !ctx.teamRun) return '该上下文不支持 team run';
    const teamId = String(args.team_id ?? '').trim();
    const memberName = String(args.member_name ?? '').trim();
    const message = String(args.message ?? '').trim();
    if (!teamId || !memberName || !message) return '缺少必要参数';
    const member = store.loadTeamMember(teamId, memberName);
    if (!member) return `member 不存在: ${teamId}/${memberName}`;
    try {
      const out = await ctx.teamRun({ teamId, memberNames: [memberName], message });
      return out.text; // 单 member,直接返回结果文本
    } catch (e) {
      return `team_send 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

const teamClose: Tool = {
  name: 'team_close',
  description:
    '删除 team 及其所有 member 的持久化数据。团队不再可用。\n' +
    '通常在所有 member 都"汇报完毕"且主流程不再需要时调用。如果不调,members 也会一直保留(可继续对话)。',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string' },
    },
    required: ['team_id'],
  },
  async run(args) {
    const teamId = String(args.team_id ?? '').trim();
    if (!teamId) return '缺少 team_id';
    const n = store.deleteTeam(teamId);
    closeBoard(teamId); // 黑板随团队关闭清理(P1-6:防注册表泄漏)
    closeTeamMeta(teamId); // 团队元数据同步清理
    const cleared = cleanupTeamWorktrees(teamId); // 团队进化 3:成员 worktree 一并清理
    return `已关闭 team ${teamId}(删除 ${n} 个 member,黑板已清${cleared ? `,清理 ${cleared} 个成员 worktree` : ''})`;
  },
};

// ── team_merge / team_diff:成员 worktree 改动的复核与合回(团队进化 3,仅主 agent 可调)──
const teamMerge: Tool = {
  name: 'team_merge',
  description:
    '把某个成员(dev 工具包,在独立 worktree 里工作)的改动合回主工作区(git diff --binary → git apply --3way)。\n' +
    '合回成功后该成员的 worktree 会被清理;冲突时保留 worktree 并报错(主工作区未冲突的文件不受影响)。只有主 agent 可调用(成员工具集不含本工具)。',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string', description: '团队 id' },
      member_name: { type: 'string', description: '成员名(assemble_team / spawn_team 时的 name)' },
    },
    required: ['team_id', 'member_name'],
  },
  async run(args) {
    const teamId = String(args.team_id ?? '').trim();
    const memberName = String(args.member_name ?? '').trim();
    if (!teamId || !memberName) return '缺少 team_id 或 member_name';
    const { mergeMemberWorktree } = await import('./team-worktree');
    const r = mergeMemberWorktree(teamId, memberName);
    if (!r.ok) return `合回失败: ${r.error ?? '未知错误'}`;
    if (!r.files) return `✅ ${memberName} 没有需要合回的改动(worktree 已清理)`;
    return `✅ 已把 ${memberName} 的改动合回主工作区(${r.files} 个文件)${r.output ? `\n${r.output.slice(0, 1000)}` : ''}`;
  },
};

const teamDiff: Tool = {
  name: 'team_diff',
  description:
    '查看某个成员(dev 工具包,在独立 worktree 里工作)相对基线的改动:文件清单(+N/-M)与补丁(截断到 4000 字符)。\n' +
    '用于合回前复核或向用户汇报改动面;无 worktree(未以 dev 角色运行/已合回)会说明。',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string' },
      member_name: { type: 'string' },
    },
    required: ['team_id', 'member_name'],
  },
  async run(args) {
    const teamId = String(args.team_id ?? '').trim();
    const memberName = String(args.member_name ?? '').trim();
    if (!teamId || !memberName) return '缺少 team_id 或 member_name';
    const { memberWorktree, diffMemberWorktree, formatDiffSummary } = await import('./team-worktree');
    const e = memberWorktree(teamId, memberName);
    if (!e) return `成员 ${memberName} 没有 worktree(未以 dev 工具包运行,或已合回/已清理)`;
    const d = diffMemberWorktree(teamId, memberName);
    if (!d || !d.files.length) return `成员 ${memberName} 的工作区目前没有改动(${e.cwd})`;
    let patch = '';
    try {
      patch = execFileSync('git', ['-C', e.path, 'diff', e.baseSha], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
    } catch { /* 无补丁细节不影响摘要 */ }
    return `worktree: ${e.cwd}(base ${e.baseSha.slice(0, 10)})\n${formatDiffSummary(d)}${patch ? `\n\n${patch.slice(0, 4000)}${patch.length > 4000 ? '\n…(已截断)' : ''}` : ''}`;
  },
};

// ── assemble_team:一键组队(团队进化 2)──
// 用户提一个要求 → 按领域匹配团队模板 → 实例化 team(成员绑定角色库角色)+ 生成分阶段计划 + 验收标准。
// 返回的 team_id/stages 可直接交给 workflow_run / workflow_job 执行(与它们的参数结构完全一致)。
const assembleTeam: Tool = {
  name: 'assemble_team',
  description:
    '按领域一键组建 agent 团队(团队进化 2)。给定总体目标 goal,按团队模板实例化团队:成员绑定角色库角色(自动套用专业提示词/交付物/工具包),\n' +
    '并生成分阶段工作流计划(stages)与验收标准。返回 team_id + stages,随后用 workflow_run(team_id, title, stages) 同步执行或 workflow_job 后台执行。\n\n' +
    '**什么时候用**:任务需要多人分工协作时优先用本工具,而不是 spawn_team 随手拼成员。\n' +
    '- 写代码/改架构/修 bug/加功能/接口/登录 → domain: "dev"\n' +
    '- 新品上市/推广/竞品/定位/文案/视觉/渠道/落地页 → domain: "marketing"\n' +
    '- 行业/技术/可行性/调研报告 → domain: "research"\n' +
    '- 文章/长文/白皮书/视频脚本 → domain: "content"\n' +
    '省略 domain 时按 goal 关键词自动匹配模板。\n\n' +
    `可用模板:\n${playbookCatalogText()}`,
  parameters: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: '团队要完成的总体目标(用户原话 + 关键约束,越具体越准)' },
      domain: { type: 'string', enum: ['dev', 'marketing', 'research', 'content'], description: '领域;省略则按 goal 关键词自动匹配模板' },
      template: { type: 'string', description: '显式指定模板 id(dev/marketing/research/content),优先于 domain' },
      title: { type: 'string', description: '可选工作流名;省略则按「模板: 目标摘要」自动生成' },
      budget: {
        type: 'object',
        description: '可选团队预算覆盖:maxMembers(默认 6)/ maxStages(默认 5)/ maxUsd(默认 3,0 = 不设限)',
        properties: {
          maxMembers: { type: 'number', description: '团队最多成员数(模板成员超出按模板顺序截断)' },
          maxStages: { type: 'number', description: '最多阶段数(超出截断)' },
          maxUsd: { type: 'number', description: '团队级成本上限 USD(0 = 不设限)' },
        },
      },
    },
    required: ['goal'],
  },
  async run(args, ctx) {
    if (!ctx.convId) return '该上下文不支持 assemble_team(无 convId)';
    const goal = String(args.goal ?? '').trim();
    if (!goal) return '缺少 goal';
    // 团队进化 6:按会话 cwd 加载项目级 .kinetaios/teams/*.json 自定义模板(project > user > builtin)
    const pb = resolvePlaybook({
      goal,
      domain: args.domain ? String(args.domain) : undefined,
      template: args.template ? String(args.template) : undefined,
      cwd: ctx.cwd,
    });
    if (!pb) {
      return `没有匹配的团队模板(domain/template 未命中且 goal 未匹配到关键词)。\n可选模板:\n${playbookCatalogText(ctx.cwd)}\n请指定 domain 或 template 后重试(自定义模板放在 .kinetaios/teams/*.json);或改用 spawn_team 自定义成员。`;
    }
    const plan = planTeamAssembly(pb, goal, {
      budget: (args.budget as Partial<TeamBudget> | undefined) ?? null,
      roleTitleOf: (id) => getRole(id, ctx.cwd)?.name ?? null,
    });
    if (!plan.stages.length) return '模板在给定预算下没有可执行阶段(maxMembers/maxStages 过小),请放宽预算后重试';
    const title = String(args.title ?? '').trim() || plan.title;
    const teamId = `conv:${ctx.convId}:team:${Date.now().toString(36)}`;
    const now = Date.now() / 1000;
    for (const m of plan.members) {
      store.upsertTeamMember({
        team_id: teamId,
        member_id: m.name,
        name: m.name,
        role: m.role,
        history: '[]',
        last_message: null,
        last_result: null,
        status: 'idle',
        created_at: now,
        updated_at: now,
      });
    }
    ensureBoard(teamId);
    registerTeamMeta({
      teamId,
      convId: ctx.convId,
      template: plan.playbookId,
      domain: plan.domain,
      goal,
      title,
      acceptance: plan.acceptance,
      budget: plan.budget,
    });
    // 团队进化 6:模板与角色使用统计(面板展示 / 运营画像)
    recordTemplateUse(plan.playbookId, plan.members.map((m) => m.role));
    return JSON.stringify({
      team_id: teamId,
      template: plan.playbookId,
      domain: plan.domain,
      title,
      members: plan.members,
      stages: plan.stages,
      acceptance: plan.acceptance,
      budget: plan.budget,
      next: `用 workflow_run({ team_id: "${teamId}", title: "${title}", stages }) 同步执行,或 workflow_job(...) 提交后台任务`,
    });
  },
};

// ── workflow_run:AgentTeam 的超集(阶段化多 agent 编排)──
// team 是"一轮 broadcast 全并行";workflow 加「阶段 × 成员」二维结构:
// 阶段串行,阶段内成员并行(直接调 ctx.teamRun),上一阶段全部回答汇总注入下一阶段 prompt。
// 状态推进通过 ctx.emit({type:'workflow'}) 整表替换发出(与 todo_write 同模式):
// 实时驱动聊天流内嵌工作流卡 + 随 turn 持久化,历史回放可见最终态。无新表、无新 IPC 通道。
const workflowRun: Tool = {
  name: 'workflow_run',
  description:
    '运行一个**多阶段多 agent 工作流**(team 超集)。每个阶段有若干 named agent 并行执行,\n' +
    '阶段串行推进,上一阶段所有 agent 的回答自动汇总注入下一阶段,最终返回全流程产出。\n' +
    '**与 team_broadcast 的区别**:team_broadcast 是单轮全员并行;workflow_run 是多阶段流水线,\n' +
    '支持「并行调研 → 交叉评审 → 终审合成」这类分阶段编排。UI 会实时渲染阶段时间轴 + agent 胶囊。\n\n' +
    '约束:\n' +
    '- 需要先 spawn_team / assemble_team 创建团队,成员跑在该 team 的 members 上(member history 持久累积)\n' +
    '- 阶段上限 7,单阶段成员上限 8(复用 team 上限),总耗时 = 各阶段串行之和\n' +
    '- 阶段可带 `review: { authors: [成员名], reviewers?: [成员名], maxRounds?: 1 }`(团队进化 4):\n' +
    '  reviewer 输出 `VERDICT: CHANGES_REQUESTED` 时自动把评审意见回灌给 authors 修订、再让 reviewers 复审(最多 maxRounds 轮,上限 3);\n' +
    '  轮次用尽仍未通过 → 阶段标 failed。团队级预算(maxUsd)耗尽时自动停止后续阶段\n' +
    '- 适合任务间有依赖的多步编排;各任务完全独立时直接 team_broadcast 更省',
  parameters: {
    type: 'object',
    properties: {
      team_id: { type: 'string', description: 'spawn_team / assemble_team 返回的 team_id' },
      title: { type: 'string', description: '工作流名(显示用),如 "深度事实核查流水线"' },
      stages: {
        type: 'array',
        description: '阶段列表(串行执行)。每个阶段 = { label, members: [{name, prompt}], review? }',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: '阶段名,如 "并行事实核查"' },
            members: {
              type: 'array',
              description: '本阶段参与的成员(必须是 team 里已存在的 member name)+ 各自的阶段性 prompt',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'team 成员名' },
                  prompt: { type: 'string', description: '该成员在本阶段要处理的指令' },
                },
                required: ['name', 'prompt'],
              },
            },
            review: {
              type: 'object',
              description: '可选:评审打回配置。reviewer 输出 VERDICT: CHANGES_REQUESTED → authors 自动修订 → reviewers 复审(最多 maxRounds 轮)',
              properties: {
                authors: { type: 'array', items: { type: 'string' }, description: '被打回后需要修订的原作者成员名' },
                reviewers: { type: 'array', items: { type: 'string' }, description: '评审成员名;省略 = 本阶段全部成员' },
                maxRounds: { type: 'number', description: '最多打回(修订+复审)轮数,默认 1,上限 3' },
              },
              required: ['authors'],
            },
          },
          required: ['label', 'members'],
        },
      },
    },
    required: ['team_id', 'title', 'stages'],
  },
  async run(args, ctx) {
    if (!ctx.convId || !ctx.teamRun) return '该上下文不支持 workflow run(无 convId 或 teamRun)';
    const teamId = String(args.team_id ?? '').trim();
    const title = String(args.title ?? '').trim() || '工作流';
    const stageDefs = (args.stages as Array<{
      label?: string; members?: Array<{ name?: string; prompt?: string }>; review?: StageReview;
    }> | undefined) ?? [];
    if (!teamId) return '缺少 team_id';
    if (stageDefs.length === 0) return '缺少 stages';
    if (stageDefs.length > 7) return '阶段过多(上限 7),请合并或拆成多次 workflow_run';

    const roster = store.listTeamMembers(teamId);
    if (roster.length === 0) return `team 不存在或已关闭: ${teamId}`;
    const rosterIds = new Set(roster.map((m) => m.member_id));

    const wfStartedAt = Date.now();
    // 校验 + 初始化状态骨架(全部 pending)。prompt 不进 UI 状态(太长),只留在本地驱动执行。
    const stagePrompts: string[][] = [];
    const stageReviews: Array<ReturnType<typeof normalizeReview>> = [];
    // 各阶段结果(workflow_run 返回的 answers)。run 闭包内声明 — 模块级会跨并发调用互相污染。
    const results: Array<{ text: string; answers: Map<string, string> }> = [];
    // 团队进化 4:团队元数据(模板/领域/预算)+ 团队卡字段 + 团队级预算早停
    const meta = getTeamMeta(teamId);
    const state: import('../shared/types').WorkflowState = {
      workflowId: teamId,
      title,
      stages: [] as import('../shared/types').WorkflowStage[],
      activeStage: 0,
      status: 'running',
      usd: 0,
      ...(meta ? { domain: meta.domain, template: meta.template, budgetUsd: meta.budget.maxUsd } : {}),
    };
    for (const sd of stageDefs) {
      const label = String(sd.label ?? '').trim() || '阶段';
      const ms = sd.members ?? [];
      if (ms.length === 0) return `阶段「${label}」没有成员`;
      if (ms.length > 8) return `阶段「${label}」成员过多(上限 8)`;
      const wms: import('../shared/types').WorkflowMember[] = [];
      const prompts: string[] = [];
      for (const m of ms) {
        const name = String(m.name ?? '').trim();
        const prompt = String(m.prompt ?? '').trim();
        if (!name || !prompt) return `阶段「${label}」的每个成员必须有 name 和 prompt`;
        if (!rosterIds.has(name)) return `成员「${name}」不在 team ${teamId} 中`;
        wms.push({ name, role: roster.find((r) => r.member_id === name)?.role ?? '', status: 'pending' });
        prompts.push(prompt);
      }
      // 团队进化 4:review 配置校验(作者/评审必须属于本 team)并规范化
      let rv: ReturnType<typeof normalizeReview> = null;
      if (sd.review) {
        for (const n of [...(sd.review.authors ?? []), ...(sd.review.reviewers ?? [])]) {
          if (n && !rosterIds.has(String(n).trim())) return `阶段「${label}」的 review 引用了不存在的成员: ${n}`;
        }
        rv = normalizeReview(sd.review, ms.map((m) => String(m.name ?? '').trim()));
      }
      stageReviews.push(rv);
      state.stages.push({ label, status: 'pending', members: wms });
      stagePrompts.push(prompts);
    }

    // 团队卡实时带成本/评审轮次/交付物数(来自 team-meta 运行统计)
    const syncStats = (): void => {
      const st = getTeamStats(teamId);
      state.usd = Number(st.usd.toFixed(6));
      state.reviewRounds = st.reviewRounds;
      state.deliverables = st.deliverables;
    };
    const emitState = (): void => { syncStats(); ctx.emit?.({ type: 'workflow', state: JSON.parse(JSON.stringify(state)) }); };

    // 阶段串行推进。上一阶段所有成员回答(含失败信息)汇总后注入下一阶段每条 prompt 前面。
    // teamRun 内部已处理:并行执行、member history 持久化、TeamEvent 实时事件、cost 上报。
    let stoppedReason: string | null = null;
    for (let i = 0; i < state.stages.length; i++) {
      // 团队进化 4:团队级预算耗尽 → 停止后续阶段(成员 runMember 内也会拒绝执行)
      const budgetStop = teamBudgetStopReason(teamId);
      if (budgetStop) {
        stoppedReason = budgetStop;
        state.activeStage = i;
        state.stages[i].status = 'failed';
        ctx.emit?.({ type: 'status', text: `⚠ [workflow] 团队预算耗尽,停止后续阶段: ${budgetStop}` });
        emitState();
        break;
      }
      const stage = state.stages[i];
      stage.status = 'running';
      state.activeStage = i;
      for (const m of stage.members) m.status = 'running';
      emitState();

      // 团队进化 5:跨阶段结构化交接(成员产出含角色/状态 + 黑板交付物序号 + 交接约定),替代原文拼接
      const carry = i > 0
        ? '\n\n' + buildStageHandoff({
            teamId,
            stageLabel: state.stages[i - 1].label,
            members: (stageDefs[i - 1].members ?? []).map((m) => {
              const name = String(m.name ?? '');
              const a = results[i - 1]?.answers.get(name);
              return { name, role: roster.find((r) => r.member_id === name)?.role ?? '', status: a ? ('done' as const) : ('failed' as const), answer: a };
            }),
            nextMembers: stage.members.map((m) => m.name),
          })
        : '';
      let res: { text: string; answers: Map<string, string> };
      try {
        res = await ctx.teamRun({
          teamId,
          memberNames: stage.members.map((m) => m.name),
          message: stagePrompts[i].map((p) => `【你的任务】${p}`).join('\n\n') + carry,
        });
      } catch (e) {
        // teamRun 整体失败(引擎层异常):标记本阶段失败并终止后续阶段
        stage.status = 'failed';
        state.status = 'failed';
        emitState();
        return `工作流「${title}」在第 ${i + 1} 阶段失败: ${(e as Error)?.message ?? e}`;
      }
      results[i] = res;

      // 团队进化 4:评审打回循环 —— reviewer 输出 VERDICT: CHANGES_REQUESTED → 评审意见回灌 authors 修订 → reviewers 复审,
      // 最多 maxRounds 轮;轮次用尽仍未通过 → 阶段 failed(评审未通过)。
      const rv = stageReviews[i];
      let reviewRounds = 0;
      let reviewOutcome: 'pass' | 'exhausted' | undefined;
      if (rv) {
        try {
          let verdicts = collectReviewVerdicts(rv.reviewers, (n) => res.answers.get(n));
          let decision = reviewDecision({ changes: verdicts.changes, revisedRounds: 0, maxRounds: rv.maxRounds });
          while (decision === 'revise') {
            reviewRounds++;
            addTeamReviewRound(teamId);
            ctx.emit?.({ type: 'status', text: `🔄 [workflow] 阶段「${stage.label}」评审打回(第 ${reviewRounds} 轮),作者修订: ${rv.authors.join(', ')}` });
            const rev = await ctx.teamRun({
              teamId,
              memberNames: rv.authors,
              message: buildRevisionPrompt({ round: reviewRounds, comments: verdicts.changes }),
            });
            for (const n of rv.authors) {
              const a = rev.answers.get(n)?.trim();
              if (a) res.answers.set(n, a);
            }
            const re = await ctx.teamRun({
              teamId,
              memberNames: rv.reviewers,
              message: buildReReviewPrompt({ round: reviewRounds, revised: rv.authors.map((n) => ({ name: n, answer: (res.answers.get(n) ?? '').slice(0, 1200) })) }),
            });
            for (const n of rv.reviewers) {
              const a = re.answers.get(n)?.trim();
              if (a) res.answers.set(n, a);
            }
            verdicts = collectReviewVerdicts(rv.reviewers, (n) => res.answers.get(n));
            decision = reviewDecision({ changes: verdicts.changes, revisedRounds: reviewRounds, maxRounds: rv.maxRounds });
          }
          reviewOutcome = decision === 'exhausted' ? 'exhausted' : 'pass';
          // 作者修订后的版本回写它最早出现的前序阶段(最终汇总里"实现"阶段展示修订后内容)
          for (const n of rv.authors) {
            const a = res.answers.get(n);
            if (!a) continue;
            for (let pi = 0; pi < i; pi++) {
              if (results[pi]?.answers.has(n)) {
                results[pi].answers.set(n, a);
                const pm = state.stages[pi]?.members.find((m) => m.name === n);
                if (pm) pm.summary = a.slice(0, 300);
                break;
              }
            }
          }
        } catch (e) {
          reviewOutcome = 'exhausted';
          ctx.emit?.({ type: 'status', text: `⚠ [workflow] 评审打回流程异常: ${(e as Error)?.message ?? e}` });
        }
      }

      let stageFailed = false;
      for (const m of stage.members) {
        const a = res.answers.get(m.name);
        if (a === undefined) { m.status = 'failed'; m.summary = '(无结果)'; stageFailed = true; continue; }
        m.status = 'done';
        m.summary = a.slice(0, 300);
      }
      if (reviewRounds > 0) stage.reviewRounds = reviewRounds;
      if (reviewOutcome) stage.reviewStatus = reviewOutcome;
      // 任一成员失败(或评审打回轮次用尽仍未通过)→ 阶段标 failed(成员间互不掩盖);本阶段其余成员已由 teamRun 跑完
      stage.status = stageFailed || reviewOutcome === 'exhausted' ? 'failed' : 'done';
      emitState();
    }

    state.status = stoppedReason || state.stages.some((s) => s.status === 'failed') ? 'failed' : 'done';
    if (stoppedReason) state.stoppedReason = stoppedReason;
    // 团队进化 4:交付物统一收集(黑板 artifacts → 落盘 <cwd>/.kinetaios/deliverables/team-xxx/)
    const deliv = collectTeamDeliverables(teamId, { cwd: ctx.cwd, write: true });
    setTeamDeliverableCount(teamId, deliv.items.length);
    emitState();

    // 汇总输出给主 LLM(阶段产出全文 + 团队执行摘要:模板/成本/预算/评审打回/待合回改动/交付物清单)
    const { buildWorkflowSummaryText } = await import('./workflow-job');
    const answersByLabel = new Map<string, Record<string, string>>();
    state.stages.forEach((s, idx) => {
      const rec: Record<string, string> = {};
      for (const [n, a] of results[idx]?.answers ?? []) rec[n] = a;
      answersByLabel.set(s.label, rec);
    });
    // 团队进化 6:团队级 OTLP(team.run span + kinetaios.team.* 指标);开关关闭/无 endpoint 时 skipped,失败不影响主流程
    try {
      const stOtlp = getTeamStats(teamId);
      const { exportTeamOtlp } = await import('./otlp');
      void exportTeamOtlp({
        teamId,
        ...(meta ? { template: meta.template, domain: meta.domain } : {}),
        members: roster.length,
        stages: state.stages.length,
        status: state.status,
        usd: stOtlp.usd,
        tokens: stOtlp.tokens,
        memberRuns: stOtlp.memberRuns,
        reviewRounds: stOtlp.reviewRounds,
        deliverables: stOtlp.deliverables,
        startedAt: wfStartedAt,
        endedAt: Date.now(),
        ...(stoppedReason ? { stoppedReason } : {}),
      }).catch(() => {});
    } catch { /* 可观测失败不拖垮工作流 */ }

    return buildWorkflowSummaryText({
      teamId,
      title,
      stages: stageDefs.map((sd, idx) => ({ label: state.stages[idx].label, members: (sd.members ?? []).map((m) => ({ name: String(m.name ?? '') })) })),
      answersByLabel,
      stoppedReason,
      cwd: ctx.cwd,
      deliverables: deliv,
    });
  },
};

// ── workflow_job:同步 workflow_run 的后台 Job 版(P0-3 收尾)──
// 与同步版区别:提交即返回 job id(不阻塞 turn),阶段进度经 job-event 实时进 UI,
// 失败/重启后可从 checkpoint 断点续跑(resumeWorkflow)。适合分钟级以上的长流水线。
// 后台版直接复用 workflow-job 的校验/拓扑/断点语义;成员执行复用同一 team。
const workflowJobTool: Tool = {
  name: 'workflow_job',
  description:
    '把多阶段工作流**提交为后台 Job**(workflow_run 的异步版)。立即返回 job id,不阻塞当前对话;\n' +
    '阶段进度实时推送 UI,app 重启后可从断点续跑。适合长流水线(分钟级以上)。\n' +
    '短流水线仍用 workflow_run(同步,直接拿结果)。参数结构与 workflow_run 完全一致。',
  parameters: workflowRun.parameters,
  async run(args, ctx) {
    if (!ctx.convId) return '该上下文不支持 workflow job(无 convId)';
    const teamId = String(args.team_id ?? '').trim();
    const title = String(args.title ?? '').trim() || '工作流';
    if (!teamId) return '缺少 team_id';
    const stageDefs = (args.stages as Array<{ label?: string; members?: Array<{ name?: string; prompt?: string }>; review?: StageReview }> | undefined) ?? [];
    if (stageDefs.length === 0) return '缺少 stages';
    if (stageDefs.length > 7) return '阶段过多(上限 7)';
    // 校验成员归属(与同步版一致),同时规整成 StageDef 传给后台执行体
    const roster = store.listTeamMembers(teamId);
    if (roster.length === 0) return `team 不存在或已关闭: ${teamId}`;
    const rosterIds = new Set(roster.map((m) => m.member_id));
    const stages: import('./workflow-job').StageDef[] = [];
    for (const sd of stageDefs) {
      const label = String(sd.label ?? '').trim() || '阶段';
      const ms = sd.members ?? [];
      if (ms.length === 0) return `阶段「${label}」没有成员`;
      if (ms.length > 8) return `阶段「${label}」成员过多(上限 8)`;
      const members: Array<{ name: string; prompt: string }> = [];
      for (const m of ms) {
        const name = String(m.name ?? '').trim();
        const prompt = String(m.prompt ?? '').trim();
        if (!name || !prompt) return `阶段「${label}」的每个成员必须有 name 和 prompt`;
        if (!rosterIds.has(name)) return `成员「${name}」不在 team ${teamId} 中`;
        members.push({ name, prompt });
      }
      // 团队进化 4:review 配置校验并透传(与 workflow_run 一致)
      let review: StageReview | undefined;
      if (sd.review) {
        for (const n of [...(sd.review.authors ?? []), ...(sd.review.reviewers ?? [])]) {
          if (n && !rosterIds.has(String(n).trim())) return `阶段「${label}」的 review 引用了不存在的成员: ${n}`;
        }
        review = sd.review;
      }
      stages.push({ label, members, ...(review ? { review } : {}) });
    }
    const { submitWorkflowJob } = await import('./workflow-job');
    const r = await submitWorkflowJob({ convId: ctx.convId, teamId, title, stages });
    if (!r.ok) return `workflow job 提交失败: ${r.error}`;
    return `workflow job 已提交(id: ${r.id}),后台执行中。阶段进度会实时推送;完成后用 job_result("${r.id}") 取汇总,失败/重启后用户可在 Job 面板点续跑。`;
  },
};

// ── job_result:取后台 job 的结果/状态(agent 查询 workflow_job / dispatch 后台任务)──
const jobResultTool: Tool = {
  name: 'job_result',
  description: '查询后台 Job 的状态与结果(workflow_job / dispatch_agent 后台任务提交后用 id 轮询)。status: queued/running/done/failed/killed/paused;done 时 result 为产出全文。',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', description: 'job id(workflow_job / job-dispatch 返回)' } },
    required: ['id'],
  },
  async run(args) {
    const { jobManager } = await import('./JobManager');
    const info = jobManager().get(String(args.id ?? ''));
    if (!info) return `job 不存在: ${args.id}`;
    if (info.status !== 'done') return `status=${info.status}${info.error ? ` error=${info.error}` : ''}`;
    const row = (await import('./store')).getJob(String(args.id));
    // JobManager 落库格式:JSON.stringify(worker 返回值) = { result: { text } }(workflow)
    const parsed = row?.result ? (JSON.parse(row.result) as { result?: { text?: string } | string }) : undefined;
    const text = typeof parsed?.result === 'string' ? parsed.result : parsed?.result?.text;
    return `status=done\n\n${text || '(无结果文本)'}`;
  },
};

// skill_check:技能依赖装配。用法与加载时一致(cmd/env/file/skill 四类),但把检查结果单独暴露,
// 让模型在"挑了技能但环境没装"时能先看清缺什么,而不是跑到一半报 command not found。
const skillCheckTool: Tool = {
  name: 'skill_check',
  readOnly: true,
  description:
    '检查技能的依赖(requires)是否就绪:命令是否在 PATH、环境变量是否设置、文件/依赖技能是否存在。'
    + '传 name 查单个技能的详细状态;省略 name 则列出所有缺依赖的技能与安装提示。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名(省略 = 列出所有依赖未就绪的技能)' },
    },
  },
  async run(args) {
    try {
      // 延迟 require:skills 依赖 electron app 路径,评测/测试环境不应在模块加载期触碰。
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { skillRequirementIssues, skillRequirementReport } = require('./skills') as typeof import('./skills');
      const name = String(args.name ?? '').trim();
      if (name) {
        const r = skillRequirementReport(name);
        if (!r) return `没有名为「${name}」的技能。`;
        if (!r.requires.length) return `技能「${r.name}」没有声明 requires(视为无外部依赖)。`;
        return r.ok
          ? `技能「${r.name}」依赖已就绪: ${r.requires.join(', ')}`
          : `技能「${r.name}」依赖未就绪:\n${r.missing.map((m, i) => `- ${m} → ${r.hints[i] ?? '补齐依赖'}`).join('\n')}`;
      }
      const issues = skillRequirementIssues();
      if (!issues.length) return '所有声明了 requires 的技能依赖均已就绪。';
      return '以下技能依赖未就绪:\n' + issues.map((i) => `- ${i.name}: ${i.missing.join(', ')}\n  ${i.hints.join('; ')}`).join('\n');
    } catch (e) {
      return `skill_check 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

// remote_agent:把任务派发到另一台机器上的 KinetAios(remote MCP 节点)执行,结果回传。
// 同步适合分钟级以内;更长的任务用 background=true 落成 Job,不占本机 turn。
const remoteAgentTool: Tool = {
  name: 'remote_agent',
  description:
    '把一段任务派发到另一台机器上的 KinetAios 执行(远端跑完整 Agent 循环并用它自己的模型/工具),结果回传本机。'
    + '节点来自「设置 → MCP」里配置的 remote 节点。省略 node 可列出可用节点。'
    + '分钟级以上任务传 background=true:提交后台 Job,用 job_result 轮询,不阻塞当前对话。',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string', description: '远程节点名(省略则只列出可用节点)' },
      prompt: { type: 'string', description: '交给远端 Agent 的完整任务描述' },
      cwd: { type: 'string', description: '远端工作目录(必须落在对方声明的授权根内;省略 = 对方默认根)' },
      max_turns: { type: 'number', description: '远端 Agent 最大轮次(默认对方设置,上限 50)' },
      background: { type: 'boolean', description: 'true = 提交后台 Job 立即返回 job_id;默认同步等待结果' },
    },
  },
  async run(args, ctx) {
    const { mcp } = await import('./mcp');
    const { pickNode, formatNodeList, callRemoteAgent } = await import('./distributed');
    const nodes = await mcp.remoteSnapshot(800);
    const wanted = String(args.node ?? '').trim();
    if (!wanted) return `可用远程节点: ${formatNodeList(nodes)}`;
    const pick = pickNode(nodes, wanted);
    if (!pick.ok) return pick.error;

    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return '缺少 prompt 参数(要交给远端执行的任务描述)';
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
    const maxTurns = Number(args.max_turns) > 0 ? Number(args.max_turns) : undefined;

    if (args.background === true) {
      if (!ctx.convId) return '后台派发需要会话上下文(convId),当前调用没有;请改为同步模式或从会话内调用。';
      const { jobManager } = await import('./JobManager');
      const r = await jobManager().submitRemoteAgent({ convId: ctx.convId, node: pick.name, prompt, cwd, maxTurns });
      return r.ok
        ? `已提交后台 Job ${r.id}(节点 ${pick.name})。用 job_result(id=${r.id}) 轮询;完成后结果会自动进入任务列表。`
        : `提交失败: ${r.error}`;
    }

    try {
      const text = await callRemoteAgent({ node: pick.name, prompt, cwd, maxTurns, signal: ctx.signal });
      return `[远端 ${pick.name}]\n${text || '(远端未返回文本)'}`;
    } catch (e) {
      return `远端执行失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

// ── MiniMax 文生视频(H3 模型)──
// 异步任务:创建 → 轮询 → 返回视频 URL。
// API Key 从 settings.minimaxApiKey 获取。
// MiniMax text-to-video (H3 model) — async task: create → poll → return video URL.
const MINIMAX_API_BASE = 'https://api.minimaxi.com';
const VIDEO_POLL_INTERVAL_MS = 5_000;  // 每 5 秒查询一次 / poll every 5s
const VIDEO_MAX_POLL_MS = 180_000;     // 最长等 3 分钟 / max wait 3 min

const videoGen: Tool = {
  name: 'video_gen',
  description: '使用 MiniMax H3 模型生成视频(文生视频)。输入文字描述,返回视频下载链接。需要先在设置中配置 MiniMax API Key。支持 2K/1080P 分辨率,5-15 秒时长,支持 16:9/9:16/1:1 等比例。',
  parameters: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: '视频内容描述(中文/英文均可,建议详细描述场景、人物、动作、镜头语言)',
      },
      resolution: {
        type: 'string',
        enum: ['2K', '1080P'],
        description: '分辨率(默认 1080P)。2K 画质更好但更慢更贵。',
      },
      duration: {
        type: 'number',
        description: '视频时长秒数(可选值:4-15,默认 5)',
      },
      ratio: {
        type: 'string',
        enum: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
        description: '宽高比(默认 16:9)',
      },
    },
    required: ['prompt'],
  },
  async run(args, ctx) {
    const { getSettings } = await import('./settings');
    const settings = getSettings();
    // trim + 形态检查:实测 6 次调用全部止步于 "login fail: Please carry the API secret
    // key in the 'Authorization' field" —— 不是没配 key,而是配了不可用的值(带空白/占位符/
    // 从别处复制的短串)。在发请求前就点明,别让模型以为是网络问题去重试。
    const apiKey = String(settings.minimaxApiKey ?? '').trim();

    if (!apiKey) {
      return '❌ MiniMax API Key 未配置。请在设置 → MiniMax API Key 中填入你的密钥(获取地址: https://platform.minimaxi.com → 账户管理 > 接口密钥)。';
    }
    if (/\s/.test(apiKey) || /^(your|xxx|test|demo|-+$)/i.test(apiKey) || apiKey.length < 20) {
      return `❌ MiniMax API Key 格式不对(当前值:${apiKey.slice(0, 4)}…,长度 ${apiKey.length})。`
        + 'Minimax 的密钥是一串以 eyJ 开头的长 JWT,不含空格。请到 设置 → MiniMax API Key 重新粘贴完整密钥;'
        + '这个错误重试工具不会有改善。';
    }

    const prompt = String(args.prompt ?? '').trim();
    if (!prompt) return '请提供视频内容描述(prompt)。';

    const resolution = String(args.resolution ?? '1080P');
    const duration = Number(args.duration ?? 5);
    const ratio = String(args.ratio ?? '16:9');
    const signal = ctx?.signal ?? AbortSignal.timeout(VIDEO_MAX_POLL_MS);

    // ── Step 1: 创建视频生成任务 / Create video generation task ──
    let taskId: string;
    try {
      const resp = await fetch(`${MINIMAX_API_BASE}/v2/video_generation`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'MiniMax-H3',
          content: [{ type: 'text', text: prompt }],
          resolution,
          duration,
          ratio,
        }),
        signal,
      });

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        let errMsg = errBody;
        try { errMsg = JSON.parse(errBody)?.error?.message ?? errBody; } catch { /* keep raw */ }
        // 鉴权类失败单独点明:这类错误换 prompt/重试都没用,只有重新配 key 能解。
        if (resp.status === 401 || resp.status === 403 || /login fail|api key|unauthor/i.test(errMsg)) {
          return `❌ MiniMax 鉴权失败 (HTTP ${resp.status}): ${errMsg.slice(0, 200)}\n`
            + '💡 这是 key 无效或已过期,不是网络/prompt 问题。请到 设置 → MiniMax API Key 重新填入有效密钥后再试;重复调用本工具不会成功。';
        }
        return `❌ 创建视频任务失败 (HTTP ${resp.status}): ${errMsg.slice(0, 300)}`;
      }

      const data = await resp.json() as { task_id?: string };
      taskId = data.task_id ?? '';
      if (!taskId) {
        return `❌ 创建视频任务成功但未返回 task_id。响应: ${JSON.stringify(data).slice(0, 300)}`;
      }
    } catch (e) {
      return `❌ 创建视频任务网络错误: ${sanitizeError(e)}`;
    }

    // ── Step 2: 轮询任务状态 / Poll task status ──
    const deadline = Date.now() + VIDEO_MAX_POLL_MS;
    let lastStatus = '';

    while (Date.now() < deadline) {
      if (signal.aborted) return `⏹ 视频生成已取消(task_id: ${taskId})`;

      await new Promise(r => setTimeout(r, VIDEO_POLL_INTERVAL_MS));
      if (signal.aborted) return `⏹ 视频生成已取消(task_id: ${taskId})`;

      try {
        const resp = await fetch(`${MINIMAX_API_BASE}/v2/query/video_generation/${taskId}`, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal,
        });

        if (!resp.ok) {
          // 临时错误,继续等
          continue;
        }

        const data = await resp.json() as {
          task?: {
            status: string;
            content?: { url?: string };
            resolution?: string;
            duration?: number;
            ratio?: string;
            usage?: { total_seconds?: number };
          };
        };

        const task = data.task;
        if (!task) continue;
        const status = task.status;

        if (status !== lastStatus) {
          lastStatus = status;
        }

        if (status === 'succeeded') {
          const url = task.content?.url ?? '';
          if (!url) return `✅ 视频生成成功但未返回 URL(task_id: ${taskId})`;
          const meta = [
            task.resolution && `分辨率: ${task.resolution}`,
            task.duration && `时长: ${task.duration}s`,
            task.ratio && `比例: ${task.ratio}`,
          ].filter(Boolean).join(' · ');
          return `✅ 视频生成成功!\n📊 ${meta}\n🔗 视频链接(有效期有限,请及时下载):\n${url}\n\n📌 task_id: ${taskId}`;
        }

        if (status === 'failed') {
          return `❌ 视频生成失败(task_id: ${taskId})。可能原因:内容审核未通过 / 服务内部错误。`;
        }

        // queued / running → 继续等待
      } catch {
        // 网络抖动,继续等
      }
    }

    // 超时但任务可能仍在后台运行
    return `⏳ 视频生成超时(已等 ${VIDEO_MAX_POLL_MS / 1000}s)。任务仍在后台运行,task_id: ${taskId}。\n稍后可用以下 curl 查询:\ncurl -H "Authorization: Bearer ${apiKey.slice(0, 6)}..." ${MINIMAX_API_BASE}/v2/query/video_generation/${taskId}`;
  },
};

// ── wecom_send_file: 将磁盘文件发送到当前企业微信会话 ──
// Send a file on disk to the current WeCom chat.
// 仅在企业微信通道会话中可用(bridge 有活跃会话即视为企微环境)。
// / Only available in WeCom channel sessions.
const wecomSendFile: Tool = {
  name: 'wecom_send_file',
  description: '将磁盘上已有的文件发送到当前企业微信会话。支持文档(pdf/xlsx/docx/csv/txt)、图片(png/jpg/gif/webp)、压缩包(zip)等,单文件最大 50MB。仅在会话来自企业微信通道时有效。如果用户要求发送已有文件,请用此工具,不要用 write_file。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径(绝对或相对路径)' },
    },
    required: ['path'],
  },
  async run(args, ctx) {
    const p = expandPath((args.path as string) ?? '', ctx.cwd);
    if (!p) return '缺少 path 参数';
    // 通道门控兜底:非企微通道会话(本地频道/飞书频道)禁止调用,提示直接回复文字。
    if (ctx.channel !== 'wecom') {
      return ctx.channel === 'feishu'
        ? '❌ 当前是飞书频道会话,不能发送到企业微信。请用 feishu_send_file,或直接把内容作为回复文字输出。'
        : '❌ 当前是本地频道会话(非企业微信)。"发给我" = 直接把内容作为回复文字输出即可,不要调用发送工具。';
    }

    if (!fs.existsSync(p)) return `文件不存在: ${p}`;
    const stat = fs.statSync(p);
    if (stat.size === 0) return `文件为空: ${p}`;
    if (stat.size > 50 * 1024 * 1024) return `文件超过 50MB 上限: ${(stat.size / 1048576).toFixed(1)}MB`;

    try {
      const { getWeComBridge } = await import('./wecom');
      const bridge = getWeComBridge();
      // 按会话精确投递(ctx.convId),不用「最近活跃」——后者是全局单值,
      // 多用户/多群并发时会把文件发错人(2026-12-18 串台根因)。
      // / Target by conv id; the global "last active" key cross-talks under concurrency.
      const res = ctx.convId
        ? await bridge.sendFileToConv(ctx.convId, p)
        : await bridge.sendFileToActiveChat(p);
      if (res.ok) {
        return `✅ 已发送文件到企业微信会话: ${path.basename(p)} (${(stat.size / 1024).toFixed(1)} KB)`;
      }
      return `❌ 发送失败: ${res.error}`;
    } catch (e: any) {
      return `❌ 发送失败: ${sanitizeError(e)}`;
    }
  },
};

// ── feishu_send_file: 将磁盘文件发送到当前飞书频道 ──
// / Send a file from disk to the active Feishu chat.
// 仅在飞书频道会话中可用(Agent 通过 conv.feishuKey 判断)。
// / Only available in Feishu chat sessions.
const feishuSendFile: Tool = {
  name: 'feishu_send_file',
  description: '将磁盘上已有的文件发送到当前飞书频道。支持图片(png/jpg/gif/webp)、文档(pdf/xlsx/docx/csv)、音视频(mp4/mp3)等。仅在飞书频道会话中有效。如果用户要求发送已有文件/图片,请用此工具,不要用 write_file。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径(绝对或相对路径)' },
    },
    required: ['path'],
  },
  async run(args, ctx) {
    const p = expandPath((args.path as string) ?? '', ctx.cwd);
    if (!p) return '缺少 path 参数';
    // 通道门控兜底:非飞书通道会话(本地频道/企微频道)禁止调用,提示直接回复文字。
    if (ctx.channel !== 'feishu') {
      return ctx.channel === 'wecom'
        ? '❌ 当前是企业微信会话,不能发送到飞书。请用 wecom_send_file,或直接把内容作为回复文字输出。'
        : '❌ 当前是本地频道会话(非飞书)。"发给我" = 直接把内容作为回复文字输出即可,不要调用发送工具。';
    }

    if (!fs.existsSync(p)) return `文件不存在: ${p}`;
    const stat = fs.statSync(p);
    if (stat.size === 0) return `文件为空: ${p}`;

    const ext = path.extname(p).toLowerCase();
    const OK_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.pdf', '.xlsx', '.xls', '.docx', '.doc', '.csv', '.zip', '.mp4', '.mp3'];
    if (!OK_EXTS.includes(ext)) return `不支持的文件类型: ${ext}。支持: 图片(png/jpg/gif/webp)、文档(pdf/xlsx/docx/csv)、音视频(mp4/mp3)等。`;

    try {
      const { getFeishuBridge } = await import('./feishu');
      const bridge = getFeishuBridge();
      if (!bridge.connected) return '❌ 飞书未连接,无法发送文件。';
      const res = await bridge.sendFileToActiveChat(p);
      if (res.ok) {
        return `✅ 已发送文件到飞书频道: ${path.basename(p)} (${(stat.size / 1024).toFixed(1)} KB)`;
      }
      return `❌ 发送失败: ${res.error}`;
    } catch (e: any) {
      return `❌ 发送失败: ${sanitizeError(e)}`;
    }
  },
};

// ── Computer Use 工具:截屏 / 鼠标 / 键盘 ──
// Computer Use tools: screenshot + mouse + keyboard via OS-native APIs.
// 截屏返回 base64 图片(直接放进 assistant 消息的 image_url),LLM 看到屏幕后决策下一步操作。
import { captureScreenshotWithHide, captureWindowByName, listCapturableWindows, frameFingerprint, mouseClick as doMouseClick, mouseMove as doMouseMove, mouseScroll as doMouseScroll, mouseDrag as doMouseDrag, keyboardType as doKeyboardType, keyboardKey as doKeyboardKey, withEffectVerify } from './computer-use';
import { browserNavigate, browserSnapshot, browserClick, browserType, browserSelect, browserEval, browserScreenshot, browserTabs, browserUpload, browserCookie, killAgentChrome } from './cdp';

// 截图产物回执(2026-10-15 事故:agent 不知道截图落在哪、两种语言目录是同一张图)。
// 落盘 userData/shots/<ts>-<fingerprint>.png + 返回绝对路径与指纹;指纹与最近一张相同
// 直接拒绝(画面没变,存两张只是浪费,还制造"同图不同名"陷阱)。
// Shot receipt: persist capture to userData/shots/ and report absolute path + fingerprint.
// Same-fingerprint-as-last-shot is rejected outright — nothing changed on screen.
const recentShotFingerprints: { fp: string; path: string; at: number }[] = [];
async function persistShotReceipt(base64: string, fp: string | undefined, label = 'shot'): Promise<{ path: string; md5: string; dedup: boolean }> {
  const { app } = require('electron') as typeof import('electron');
  const crypto = require('node:crypto') as typeof import('node:crypto');
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const dir = path.join(app.getPath('userData'), 'shots');
  fs.mkdirSync(dir, { recursive: true });
  const buf = Buffer.from(base64, 'base64');
  const md5 = crypto.createHash('md5').update(buf).digest('hex').slice(0, 12);
  // 文件级去重:同指纹的图重名落盘纯属垃圾(2026-10-15 kb_192_shots 两语言同图事故)
  const sameFile = Boolean(fp) && recentShotFingerprints.some((s) => s.fp === fp);
  const name = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}_${label}_${md5}.png`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  if (fp) {
    recentShotFingerprints.unshift({ fp, path: p, at: Date.now() });
    if (recentShotFingerprints.length > 20) recentShotFingerprints.pop();
  }
  return { path: p, md5, dedup: sameFile };
}

// P0-fix: 鼠标/键盘工具的审批门。此前这组工具完全绕过 confirm —— shell 执行要弹窗,
// 往用户前台窗口注入键盘输入/任意坐标点击却不需要任何确认。现在:
// ① sandbox=readOnly(含 plan 模式语义)直接阻断;
// ② 首次使用走 ctx.confirm(与 shell 同一审批桥,approval=never/fullAccess 时同样自动放行);
// ③ 会话内批准一次后同类操作放行(逐次确认会让 computer-use 流程不可用)。
const cuApprovedByConv = new Map<string, boolean>();
async function cuGate(ctx: ToolCtx, action: string): Promise<string | null> {
  if (ctx.sandbox === 'readOnly') {
    return '❌ 当前为只读/规划模式(sandbox=readOnly),鼠标/键盘控制不可用。';
  }
  const key = ctx.convId || 'default';
  if (!cuApprovedByConv.get(key)) {
    const ok = await ctx.confirm(`[Computer Use] ${action}\n(批准后本会话内的鼠标/键盘操作将自动放行)`, { cwd: ctx.cwd, source: 'computer-use', convId: ctx.convId });
    cuApprovedByConnSet(key, ok);
    if (!ok) return '❌ 用户拒绝使用鼠标/键盘控制电脑。';
  }
  return null;
}
function cuApprovedByConnSet(convId: string, ok: boolean): void {
  cuApprovedByConv.set(convId, ok);
  // 防御性上限:正常不会积累(每会话一条 boolean),异常场景下丢弃最旧的。
  if (cuApprovedByConv.size > 512) {
    const first = cuApprovedByConv.keys().next().value;
    if (first !== undefined) cuApprovedByConv.delete(first);
  }
}

// P2: 撤销 Computer Use 会话级授权入口(main.ts IPC 调 → 设置页/状态条可挂按钮)。
// 批准后本会话鼠标/键盘自动放行,此前只能重启 app 才能反悔。
// P2: revoke Computer Use per-conversation approval without restarting the app.
export function revokeComputerUseApproval(convId?: string): number {
  if (convId) return cuApprovedByConv.delete(convId) ? 1 : 0;
  const n = cuApprovedByConv.size;
  cuApprovedByConv.clear();
  return n;
}

const screenshot: Tool = {
  name: 'screenshot',
  description: '截取当前屏幕截图。返回 base64 PNG 图片 + 屏幕分辨率。Computer Use 核心工具:LLM 看到屏幕后决定下一步操作(点击坐标、输入文本等)。截图坐标基于屏幕物理像素。传 hide_self=true 会在截图瞬间把 KinetAios 自身窗口透明化(不最小化、不抢焦点、画面无切换,截完立即恢复),适合"看用户屏幕上别的内容"的场景。',
  parameters: {
    type: 'object',
    properties: {
      hide_self: { type: 'boolean', description: '截图瞬间透明化 KinetAios 自身窗口(不抢焦点,默认 false)' },
    },
  },
  readOnly: true,
  async run(args: any) {
    const r = await captureScreenshotWithHide(Boolean(args?.hide_self));
    if (!r.ok || !r.base64) return `❌ 截屏失败: ${r.error}`;
    // 产物回执:落盘 + 绝对路径 + MD5,agent 与用户都不再问"截图去哪了"。
    // Receipt: persist + absolute path + md5 — no more "where did the shot go".
    let receipt = '';
    try {
      const rp = await persistShotReceipt(r.base64, r.contentMd5, 'screen');
      receipt = rp.dedup
        ? `\n⚠️ 与上一张画面指纹相同(${rp.md5})——屏幕没变化,别把同一张图当两次产物交付`
        : `\n📁 已存: ${rp.path} (md5:${rp.md5})`;
    } catch { /* 落盘失败不影响截图主流程 */ }
    // 返回特殊格式:AgentLoop 会识别 __IMAGE_BASE64__ 前缀,将其转为 image_url content part 注入对话。
    return `📷 截屏成功 (${r.width}×${r.height})${args?.hide_self ? ' [已隐藏自身窗口]' : ''}${receipt}\n__IMAGE_BASE64__:${r.base64}`;
  },
};

const screenshot_window: Tool = {
  name: 'screenshot_window',
  description: '按窗口标题关键字截取指定窗口的内容(不要求该窗口在前台,被遮挡/在后台也能拍,画面零切换)。适合:自己用 shell 启动了一个应用/窗口后,直接截它的内容查看,而不把它带到最前面打扰用户。配合后台启动(如 macOS 的 open -gj、Windows 的 START /B)可实现全程零前台切换。返回 base64 PNG + 窗口内容尺寸 + 落盘路径/MD5。\n**不确定窗口叫什么时,先不带 title 调一次(只列清单、不截图),照清单挑一个标题再调第二次** —— 窗口标题往往是文档名(图片文件名、网页标题),靠猜命中的概率很低(实测 49% 失败),多花一次调用比截错/猜错划算。title 也接受**应用名**(预览/Chrome/终端 等):标题是文档名时按应用名更稳。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '窗口标题关键字或应用名(子串匹配,越长越准;两字短名也可,但要求唯一命中,如 "预览")。留空 = 只返回当前可截窗口清单,不截图 —— 不确定窗口名时先留空调一次。' },
    },
  },
  readOnly: true,
  async run(args: any) {
    const title = String(args?.title ?? '').trim();
    // 空 title = 只列清单(推荐的第一步),不算失败:回吐「标题(宿主应用)」供模型照抄。
    // 近 7 天 39/79 次失败全是猜名字猜错 —— 先看再选能把这一轮省掉。
    if (!title) {
      const list = await listCapturableWindows();
      return `🪟 当前可截窗口清单(本次未截图)。把下面任意一个标题原样作为 title 再调一次:\n${list}`;
    }
    const r = await captureWindowByName(title);
    if (!r.ok || !r.base64) return `❌ 窗口截取失败: ${r.error}`;
    let receipt = '';
    try {
      const rp = await persistShotReceipt(r.base64, r.contentMd5, `win-${title.slice(0, 12)}`);
      receipt = rp.dedup
        ? `\n⚠️ 与上一张画面指纹相同(${rp.md5})——画面没变化,别把同一张图当两次产物交付`
        : `\n📁 已存: ${rp.path} (md5:${rp.md5})`;
    } catch { /* 落盘失败不影响截图主流程 */ }
    return `🪟 窗口「${title}」内容截取成功 (${r.width}×${r.height})${receipt}${r.note ? `\n${r.note}` : ''}\n__IMAGE_BASE64__:${r.base64}`;
  },
};

// ── 视觉验收内环(2026-11)──
// 截图/读图 → 视觉模型按验收标准判定 → pass / 问题清单 / 修复建议。
// 存在的意义:模型写完 UI 只能靠"代码看起来对"宣布完成,截图明明在手边却没人看。
const VISION_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
function visionImageMime(p: string): string | null {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return null;
}

const verifyVisual: Tool = {
  name: 'verify_visual',
  description:
    '视觉验收:把截图/图片交给视觉模型,按给定验收标准判定「通过 / 不通过」,并给出问题清单与修复建议。' +
    '用于 UI、网页、图表、桌面界面等视觉产物的交付前自检。图片来源三选一:image_path(已有图片文件,最常用)、' +
    'window_title(现场截指定窗口,不要求前台)、都不传则截当前屏幕。验收标准必须可观察(如"按钮居中、无文字重叠、无横向滚动条")。',
  parameters: {
    type: 'object',
    properties: {
      criteria: { type: 'string', description: '验收标准(必填,可观察的条件,多条用分号分隔)' },
      image_path: { type: 'string', description: '要验收的图片路径(png/jpg/jpeg/webp;相对路径按工作目录解析)' },
      window_title: { type: 'string', description: '按窗口标题关键字现场截该窗口再验收(与 image_path 二选一)' },
      context: { type: 'string', description: '补充背景:这是什么页面 / 期望达到的效果(可选)' },
    },
    required: ['criteria'],
  },
  readOnly: true,
  async run(args, ctx) {
    const criteria = String(args?.criteria ?? '').trim();
    if (!criteria) return '缺少 criteria:请给出可观察的验收标准(如「按钮居中、无文字重叠」)';
    const imagePath = String(args?.image_path ?? '').trim();
    const windowTitle = String(args?.window_title ?? '').trim();
    let dataUrl = '';
    let sourceDesc = '';
    if (imagePath) {
      const p = path.isAbsolute(imagePath) ? imagePath : path.resolve(ctx.cwd || process.cwd(), imagePath);
      const mime = visionImageMime(p);
      if (!mime) return `❌ 不支持的图片格式: ${path.extname(p) || '(无扩展名)'}(只支持 png/jpg/jpeg/webp)`;
      let buf: Buffer;
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) return `❌ 不是文件: ${p}`;
        if (st.size > VISION_IMAGE_MAX_BYTES) {
          return `❌ 图片过大(${(st.size / 1024 / 1024).toFixed(1)}MB),上限 8MB。先压缩,或截取要验收的局部区域。`;
        }
        buf = fs.readFileSync(p);
      } catch {
        return `❌ 文件不存在或读不到: ${p}`;
      }
      if (!buf.length) return `❌ 空图片: ${p}`;
      dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
      sourceDesc = p;
    } else if (windowTitle) {
      const r = await captureWindowByName(windowTitle);
      if (!r.ok || !r.base64) return `❌ 窗口截取失败: ${r.error}`;
      dataUrl = `data:image/png;base64,${r.base64}`;
      sourceDesc = `窗口「${windowTitle}」 ${r.width}×${r.height}`;
    } else {
      const r = await captureScreenshotWithHide(false);
      if (!r.ok || !r.base64) return `❌ 截屏失败: ${r.error}`;
      dataUrl = `data:image/png;base64,${r.base64}`;
      sourceDesc = `当前屏幕 ${r.width}×${r.height}`;
    }
    let reply = '';
    // 视觉属于独立能力档:settings.modelRouting.vision / KINET_MODEL_VISION 可指定专用多模态模型;
    // 没配置就跟随会话模型(验收要用会话实际在跑的那个模型才可信)。
    const settings = getSettings();
    const prof = ctx.convId ? store.getConversationModelProfile(ctx.convId) : null;
    const activeProfile = prof?.profileId ?? null;
    // 基准模型取该会话 profile 的模型(而不是全局默认):模型和 provider 必须同源。
    const route = resolveModelRoute({
      capability: 'vision',
      settings,
      convModel: prof?.model ?? undefined,
      baseModel: snapshot(activeProfile).model,
    });
    const routedProfile = route.profileId ?? activeProfile; // 跨 profile 路由:视觉模型可以来自另一个 provider
    try {
      const out = await supervisorComplete(
        buildVisionMessages(dataUrl, criteria, args?.context ? String(args.context) : undefined),
        routedProfile,
        ctx.signal,
        route.model || undefined,
      );
      reply = out.content ?? '';
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (looksLikeVisionUnsupported(msg)) {
        return `❌ 当前模型(${route.model || '默认'})不支持读图,视觉验收需要多模态模型。`
          + '可在设置 modelRouting.vision 或环境变量 KINET_MODEL_VISION 指定一个支持图片的模型后重试。';
      }
      return `❌ 视觉验收调用失败: ${sanitizeError(e)}`;
    }
    // 判定放第一行:tool-telemetry 按结果前缀判成败(❌ → error),图片来源只是附注。
    return `${formatVisionVerdict(parseVisionVerdict(reply), criteria)}\n图片来源: ${sourceDesc}(模型 ${route.model || '默认'} · ${route.reason})`;
  },
};

const mouseAction: Tool = {
  name: 'mouse_click',
  description: '在屏幕指定坐标点击鼠标。需要先用 screenshot 截屏查看当前屏幕,确定要点击的位置坐标。坐标基于截图的像素分辨率。',
  parameters: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'X 坐标(屏幕像素)' },
      y: { type: 'number', description: 'Y 坐标(屏幕像素)' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键(默认 left)' },
      double_click: { type: 'boolean', description: '是否双击(默认 false)' },
    },
    required: ['x', 'y'],
  },
  async run(args, ctx) {
    const gate = await cuGate(ctx, '鼠标点击屏幕坐标');
    if (gate) return gate;
    const x = Number(args.x);
    const y = Number(args.y);
    if (isNaN(x) || isNaN(y)) return '❌ 无效坐标';
    // P0-fix 生效验证:投递前后画面指纹 diff,两次无变化 → 降级警告(假成功探测)
    const r = await withEffectVerify(`鼠标点击 (${Math.round(x)}, ${Math.round(y)})`, () =>
      doMouseClick({
        x, y,
        button: (args.button as 'left' | 'right' | 'middle') || 'left',
        doubleClick: Boolean(args.double_click),
      }));
    const warn = r.warn ? `\n${r.warn}` : '';
    return r.ok ? `✅ 鼠标点击 (${Math.round(x)}, ${Math.round(y)}) ${args.button || 'left'}${args.double_click ? ' 双击' : ''}${warn}` : `❌ ${r.error}`;
  },
};

const mouseScrollTool: Tool = {
  name: 'mouse_scroll',
  description: '滚轮滚动。正数向上滚,负数向下滚。',
  parameters: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'X 坐标' },
      y: { type: 'number', description: 'Y 坐标' },
      clicks: { type: 'number', description: '滚动量(正=向上,负=向下)' },
    },
    required: ['x', 'y', 'clicks'],
  },
  async run(args, ctx) {
    const gate = await cuGate(ctx, '滚轮滚动');
    if (gate) return gate;
    const r = await doMouseScroll(Number(args.x), Number(args.y), Number(args.clicks));
    return r.ok ? `✅ 滚动 (${Math.round(Number(args.x))}, ${Math.round(Number(args.y))}) ${Number(args.clicks) > 0 ? '↑' : '↓'} ${Math.abs(Number(args.clicks))} clicks` : `❌ ${r.error}`;
  },
};

const mouseDragTool: Tool = {
  name: 'mouse_drag',
  description: '从一点拖拽到另一点(用于拖拽文件、选中文本等)。',
  parameters: {
    type: 'object',
    properties: {
      from_x: { type: 'number', description: '起点 X' },
      from_y: { type: 'number', description: '起点 Y' },
      to_x: { type: 'number', description: '终点 X' },
      to_y: { type: 'number', description: '终点 Y' },
    },
    required: ['from_x', 'from_y', 'to_x', 'to_y'],
  },
  async run(args, ctx) {
    const gate = await cuGate(ctx, '鼠标拖拽');
    if (gate) return gate;
    const r = await doMouseDrag(Number(args.from_x), Number(args.from_y), Number(args.to_x), Number(args.to_y));
    return r.ok ? `✅ 拖拽 (${Math.round(Number(args.from_x))},${Math.round(Number(args.from_y))}) → (${Math.round(Number(args.to_x))},${Math.round(Number(args.to_y))})` : `❌ ${r.error}`;
  },
};

const keyboardTypeTool: Tool = {
  name: 'keyboard_type',
  description: '输入文本(模拟键盘逐字输入)。先点击目标输入框,再调用此工具输入内容。',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '要输入的文本' },
    },
    required: ['text'],
  },
  async run(args, ctx) {
    const text = String(args.text ?? '');
    if (!text) return '❌ 空文本';
    const gate = await cuGate(ctx, `键盘输入文本(${text.length} 字符,进入当前前台/后台锁定窗口)`);
    if (gate) return gate;
    const r = await withEffectVerify(`键盘输入「${text.slice(0, 20)}」`, () => doKeyboardType(text));
    const warn = r.warn ? `\n${r.warn}` : '';
    return r.ok ? `✅ 输入文本: ${text.slice(0, 50)}${text.length > 50 ? '…' : ''} (${text.length} 字符)${warn}` : `❌ ${r.error}`;
  },
};

const keyboardKeyTool: Tool = {
  name: 'keyboard_key',
  description: '按下按键或组合键。支持:Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space。组合键用 + 连接,如 Ctrl+C, Shift+Home, Ctrl+Shift+Tab。',
  parameters: {
    type: 'object',
    properties: {
      key: { type: 'string', description: '按键名称或组合键(如 Enter, Ctrl+C, Alt+Tab)' },
    },
    required: ['key'],
  },
  async run(args, ctx) {
    const key = String(args.key ?? '');
    if (!key) return '❌ 空按键';
    const gate = await cuGate(ctx, `按键/组合键: ${key}`);
    if (gate) return gate;
    const r = await withEffectVerify(`按键 ${key}`, () => doKeyboardKey(key));
    const warn = r.warn ? `\n${r.warn}` : '';
    return r.ok ? `✅ 按键: ${key}${warn}` : `❌ ${r.error}`;
  },
};

// ── browser_* 工具组(方案 A:agent 专属 Chrome + CDP DOM 级操作)──
// 与用户物理隔离:操作的是 agent 自己的 Chrome 实例(独立 profile),零鼠标零键盘零前台。
// 网页自动化首选这一组;mouse_click/keyboard_type 只留给 native app。
// Browser toolset (plan A): agent-owned Chrome instance + DOM-level CDP ops.
// Physically isolated from the user — no mouse/keyboard/focus at all. Prefer these
// for anything web; screen-coordinate tools are for native apps only.
// 审批门:与鼠标/键盘同一 cuGate(都是"控制电脑"级操作,同会话批准一次放行)。
async function browserGate(ctx: ToolCtx, action: string): Promise<string | null> {
  return cuGate(ctx, `浏览器操作(${action})`);
}

const browserNavigateTool: Tool = {
  name: 'browser_navigate',
  description: '在 agent 专属 Chrome(独立于你的浏览器,不占屏幕不抢焦点)中打开一个 URL。网页自动化第一步。url 可不带 https:// 前缀。new_tab=true 时新开 tab,否则复用当前 tab。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要打开的 URL' },
      new_tab: { type: 'boolean', description: '是否新开 tab(默认 false 复用当前 tab)' },
    },
    required: ['url'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `打开 ${args.url}`);
    if (gate) return gate;
    try {
      return await browserNavigate(String(args.url), Boolean(args.new_tab));
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserSnapshotTool: Tool = {
  name: 'browser_snapshot',
  description: '获取 agent Chrome 当前页面的结构化快照:URL、标题、全部可交互元素(a/button/input/select/textarea 等)及其稳定 selector。点击/输入前先 snapshot 看有什么元素、拿 selector。零屏幕截图,纯 DOM,快且省 token。只读工具。',
  parameters: {
    type: 'object',
    properties: {
      tab_id: { type: 'string', description: '可选,指定 tab(默认当前页)' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
  },
  readOnly: true,
  async run(args) {
    try {
      return await browserSnapshot(args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserClickTool: Tool = {
  name: 'browser_click',
  description: '点击 agent Chrome 页面里的元素。selector 来自 browser_snapshot 的输出(如 #submit-btn、a:nth-of-type(2))。默认走真实坐标 mousedown/mouseup(带点击前命中校验,遮罩拦截会自动剥透明遮罩一次);tippy/popover 类浮层若报"被拦截"改 mode=dom(DOM 合成事件)。不碰你的鼠标。',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'CSS selector(从 browser_snapshot 输出复制)' },
      mode: { type: 'string', enum: ['auto', 'dom'], description: 'auto=真实坐标 CDP 点击(默认);dom=页面内合成 mousedown/mouseup/click(tippy 类浮层只认这个)' },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['selector'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `点击 ${args.selector}`);
    if (gate) return gate;
    try {
      const mode = args.mode === 'dom' ? 'dom' as const : 'auto' as const;
      return await browserClick(String(args.selector), mode, args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserTypeTool: Tool = {
  name: 'browser_type',
  description: '向 agent Chrome 页面的输入框输入文本并回读验证(回读长度不符会警告,勿直接提交)。mode=value(默认)=input/textarea+React/Vue 受控组件(native setter);mode=paste=ProseMirror/Discourse 类富文本(只有 paste 可靠,直接 input 会静默丢字);mode=insertText=contenteditable+React state(X 类编辑器)。clear=true 先清空(默认),submit=true 输入后点提交。',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: '输入框 CSS selector' },
      text: { type: 'string', description: '要输入的文本' },
      mode: { type: 'string', enum: ['value', 'paste', 'insertText'], description: '注入方式:value=表单输入框(默认);paste=ProseMirror 类富文本编辑器;insertText=contenteditable(X 编辑器)' },
      clear: { type: 'boolean', description: '是否先清空(默认 true)' },
      submit: { type: 'boolean', description: '输入后是否点击提交(默认 false)' },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['selector', 'text'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `输入文本到 ${args.selector}`);
    if (gate) return gate;
    try {
      const clearFirst = args.clear === undefined ? true : Boolean(args.clear);
      const mode = (args.mode === 'paste' || args.mode === 'insertText') ? args.mode : 'value';
      return await browserType(String(args.selector), String(args.text), clearFirst, Boolean(args.submit), mode, args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserSelectTool: Tool = {
  name: 'browser_select',
  description: '选择 agent Chrome 页面里 <select> 下拉框的选项。value 可以是 option 的 value 或可见文本。选择后派发 change 事件,框架正常响应。',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: '<select> 的 CSS selector' },
      value: { type: 'string', description: 'option 的 value 或可见文本' },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['selector', 'value'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `选择 ${args.value}`);
    if (gate) return gate;
    try {
      return await browserSelect(String(args.selector), String(args.value), args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserEvalTool: Tool = {
  name: 'browser_eval',
  description: '在 agent Chrome 页面里执行任意 JavaScript 并返回结果(awaitPromise 支持 async 表达式)。用于读取页面数据(document.title、表格内容)、触发复杂交互、绕过没有 selector 的场景。只读工具(不落盘不联网的纯页面内执行)。',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', description: '要执行的 JS 表达式' },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['expression'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, '执行页面 JS');
    if (gate) return gate;
    try {
      return await browserEval(String(args.expression), args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      // 结构化失败原因:模型知道"是哪一类错"才能一次改对,而不是反复重试。
      if (/not connected|target closed|no such target|session closed|no tab/i.test(msg)) {
        return `❌ browser_eval 失败(页面已关闭或未连接): ${msg}\n→ 先用 browser_navigate 打开页面,或 browser_tabs 确认当前 tab。`;
      }
      if (/timed? ?out/i.test(msg)) return `❌ browser_eval 失败(执行超时): ${msg}\n→ 检查表达式是否 await 了不会结束的 Promise。`;
      if (/SyntaxError|ReferenceError|TypeError|is not a function|undefined is not/i.test(msg)) {
        return `❌ browser_eval 失败(页面内 JS 错误): ${msg}\n→ 表达式在页面上下文执行,不能引用 Node/主进程变量;先用简单的 document.title 验证连通性。`;
      }
      return `❌ browser_eval 失败: ${msg}`;
    }
  },
};

const browserScreenshotTool: Tool = {
  name: 'browser_screenshot',
  description: '截取 agent Chrome 当前页面视口为图片(内容级截图,不碰屏幕)。视觉确认页面状态、看图片/图表内容时用。返回 base64 PNG。',
  parameters: {
    type: 'object',
    properties: {
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
  },
  readOnly: true,
  async run(args) {
    try {
      const r = await browserScreenshot(args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
      if (!r.ok || !r.base64) return `❌ ${r.error}`;
      return `🌐 页面截图成功${r.note ? ` (${r.note})` : ''}\n__IMAGE_BASE64__:${r.base64}`;
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserUploadTool: Tool = {
  name: 'browser_upload',
  description: '向 agent Chrome 页面的文件上传控件(input[type=file])上传本地文件。走 CDP DOM.setFileInputFiles(浏览器安全模型下唯一可靠通路)。selector 若指向的是"上传按钮"而非 input 本身,会自动点击触发后再找动态生成的 file input。上传后回读 input.files 验证文件名。',
  parameters: {
    type: 'object',
    properties: {
      selector: { type: 'string', description: 'file input 或上传触发按钮的 CSS selector' },
      file_path: { type: 'string', description: '本地文件的绝对路径' },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['selector', 'file_path'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `上传文件 ${args.file_path}`);
    if (gate) return gate;
    try {
      return await browserUpload(String(args.selector), String(args.file_path), args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserCookieTool: Tool = {
  name: 'browser_cookie',
  description: '读写 agent Chrome 当前页的 cookies。action=get 走 CDP(可读 HttpOnly);action=set 走页面内 cookieStore.set(实测唯一能真正落盘的通路:document.cookie 会被 CSP 拒,CDP Network.setCookie 静默假成功)。set 要求当前页是目标域的 HTTPS 页面;domain 不要带前导点;长 JWT 等要写到完整 host(如 www.reddit.com 而非 reddit.com)。写完自动回读校验,注入后建议导航刷新确认登录态生效。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['get', 'set'], description: 'get=读取当前页 cookies; set=注入 cookies' },
      cookies: {
        type: 'array',
        description: 'set 时必填:cookie 数组',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'cookie 名' },
            value: { type: 'string', description: 'cookie 值(JWT/长 token 全量)' },
            domain: { type: 'string', description: '可选,默认当前页 host。不要带前导点' },
            path: { type: 'string', description: '可选,默认 /' },
          },
          required: ['name', 'value'],
        },
      },
      tab_id: { type: 'string', description: '可选,指定 tab' },
      url: { type: 'string', description: '可选,按 URL 子串匹配 tab' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `cookie ${args.action}`);
    if (gate) return gate;
    try {
      const cookies = Array.isArray(args.cookies)
        ? (args.cookies as Array<Record<string, unknown>>).map((c) => ({ name: String(c.name), value: String(c.value), domain: c.domain ? String(c.domain) : undefined, path: c.path ? String(c.path) : undefined }))
        : [];
      if (args.action === 'set' && !cookies.length) return '❌ action=set 需要 cookies 数组';
      return await browserCookie(args.action === 'set' ? 'set' : 'get', cookies, args.tab_id ? String(args.tab_id) : undefined, args.url ? String(args.url) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

const browserTabsTool: Tool = {
  name: 'browser_tabs',
  description: '管理 agent Chrome 的 tab:list 列出全部 tab(带 tab_id/标题/URL),close 关闭指定 tab,activate 切换。多 tab 工作流(如对比两个页面)用 list 拿 tab_id 后传给其它 browser_* 工具。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'close', 'activate'], description: '操作类型' },
      tab_id: { type: 'string', description: 'close/activate 时的目标 tab(从 list 输出复制)' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const gate = await browserGate(ctx, `tab ${args.action}`);
    if (gate) return gate;
    try {
      return await browserTabs(args.action as 'list' | 'close' | 'activate', args.tab_id ? String(args.tab_id) : undefined);
    } catch (e) {
      return `❌ ${(e as Error).message}`;
    }
  },
};

// ── ax_script 工具(方案 C:macOS 辅助功能/AppleScript 元素级操作)──
// 走 osascript 直接操作应用的 AX 元素(按按钮/选菜单/读窗口树),零坐标零前台 ——
// System Events 的事件投给指定进程,用户焦点不动。app 场景在 browser_*(网页)之后、
// 窗口坐标点击之前用:元素级比像素级稳得多。
// macOS-only;Windows/Linux 返回明确不支持(Windows 的 UIA 是后续大件,不做半吊子)。
const axScriptTool: Tool = {
  name: 'ax_script',
  description: '【仅 macOS】执行 AppleScript 操作指定应用的 UI 元素(零坐标、不抢焦点)。典型用法:点按钮 System Events → tell process "Safari" → click button "登录" of window 1;选菜单项 click menu item "导出…" of menu 1 of menu bar item "文件" of menu bar 1;读内容 get value of text field 1 of window 1。应用名用 process 名(如 "Safari"、"Finder"、"Notes")。元素路径不确定时先 tell process X → entire contents of window 1 探查(输出可能很大,慎用)。后台语义:直接投给目标进程,你的前台窗口焦点不动。',
  parameters: {
    type: 'object',
    properties: {
      script: { type: 'string', description: 'AppleScript 脚本(完整的 tell 块,如 `tell application "System Events" to tell process "Notes" to click button 1 of window 1`)' },
      timeout: { type: 'number', description: '超时秒数(默认 15,最大 60)' },
    },
    required: ['script'],
  },
  async run(args, ctx) {
    if (process.platform !== 'darwin') return '❌ ax_script 仅支持 macOS(Windows 版 UIA 元素级控制在规划中,当前请用 mouse_click/keyboard_type)';
    const gate = await cuGate(ctx, 'AppleScript UI 元素操作');
    if (gate) return gate;
    const script = String(args.script ?? '').trim();
    if (!script) return '❌ 空 script';
    const timeoutSec = Math.min(60, Math.max(3, Number(args.timeout) || 15));
    try {
      const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        // execFile 不走 shell,脚本经 stdin 传(osascript -),规避引号转义地狱
        const { execFile } = require('node:child_process') as typeof import('node:child_process');
        const p = execFile('osascript', ['-'], { timeout: timeoutSec * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, so, se) => {
          if (err && !so) reject(err); else resolve({ stdout: String(so ?? ''), stderr: String(se ?? '') });
        });
        p.stdin!.end(script);
      });
      const out = stdout.trim();
      const errOut = stderr.trim();
      // 权限问题优先判定:osascript 把 -25211/-1719 包在 execution error 文本里,
      // 若先走通用错误分支权限指引永远到不了用户面前(顺序即正确性)。
      // Permission hints must be checked FIRST — osascript wraps -25211/-1719 inside
      // "execution error" text, so the generic branch would swallow the guidance.
      if (errOut && /not allowed assistive|assistive access|-25211|-1719/i.test(errOut)) {
        return `❌ 辅助功能权限不足: ${errOut}\n→ 系统设置 → 隐私与安全性 → 辅助功能 → 勾选 KinetAios(或其终端宿主)`;
      }
      if (errOut && /execution error/i.test(errOut)) {
        return `❌ AppleScript 错误: ${errOut}\n→ 排查顺序:① process 名是否应用名(Safari/Finder/Notes,不是窗口标题)`
          + ' ② 元素路径是否存在(先 `entire contents of window 1` 探查)'
          + ' ③ 是否缺自动化权限(系统设置 → 隐私与安全性 → 自动化)';
      }
      return out ? `✅ ${out}` : '✅ 执行成功(无返回值)';
    } catch (e) {
      const err = e as { message?: string; killed?: boolean };
      if (err.killed) return `❌ 超时(${timeoutSec}s),已终止`;
      return `❌ ${err.message ?? String(e)}`;
    }
  },
};

// ── Intent 账本(2026-11)──
// 把「目标 / 验收契约 / 预算」落成独立对象,完成判定由 intent_done 的证据闸执行。
// 这两个工具刻意不进 readOnlyTools():子 agent 不拥有主会话的意图。
const intentTool: Tool = {
  name: 'intent',
  description:
    '维护当前任务的意图账本(目标 + 可验收的完成定义 + 预算)。非平凡任务(改代码 / 做页面 / 写文档 / 多步修复)开始前先 action=start;' +
    '中途目标变化用 action=update;放弃用 action=drop;查看用 action=list / action=show。' +
    'contract 必须是可观察、可核验的完成条件(例如「npm test 全绿且页面无横向滚动条」),不是愿望。' +
    '能写成机器断言的完成条件放进 assertions(完成时逐条判定)。完成时用 intent_done,不要在这里标完成。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['start', 'update', 'drop', 'list', 'show'], description: '要执行的操作' },
      intent_id: { type: 'string', description: '目标意图 ID(update/drop/show 时可省略,默认最近一个 open 意图)' },
      title: { type: 'string', description: '一句话目标(start 必填)' },
      contract: { type: 'string', description: '可验收的完成定义(start 必填;写清"什么情况算完成")' },
      budget_usd: { type: 'number', description: '可选成本上限(美元);超支时 intent_done 会拒绝完成' },
      assertions: {
        type: 'array',
        description:
          `可选的可执行完成断言(AND 语义,最多 ${ASSERTION_MAX} 条),intent_done 时逐条判定。类型:` +
          'file_exists{path} / regex_file_contains{path,pattern} / file_line_count_gt{path,value}(按 cwd 解析路径);' +
          'exit_code_eq{value} / regex_contains{pattern} / output_not_empty / line_count_gt{value}(对意图生命周期内最后一次 shell)。',
        items: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: ['file_exists', 'regex_file_contains', 'file_line_count_gt', 'exit_code_eq', 'regex_contains', 'output_not_empty', 'line_count_gt'],
            },
            path: { type: 'string', description: '文件路径(相对 cwd 或绝对路径)' },
            pattern: { type: 'string', description: '正则表达式' },
            value: { type: 'number', description: '退出码 / 行数阈值' },
          },
          required: ['type'],
        },
      },
      note: { type: 'string', description: 'drop 的原因(可选)' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    if (!ctx.convId) return '❌ 该上下文不支持意图账本(无 convId)。';
    const action = String(args.action ?? 'start');
    const pick = (): store.IntentRow | null => {
      const id = String(args.intent_id ?? '').trim();
      if (id) return store.getIntent(id);
      return store.latestOpenIntent(ctx.convId as string);
    };

    if (action === 'start') {
      const title = String(args.title ?? '').trim();
      const contract = String(args.contract ?? '').trim();
      if (!title) return '❌ 缺少 title:用一句话写清这次要达成什么。';
      if (contract.length < 4) return '❌ 缺少可验收的 contract:写清"什么情况算完成"(可观察、可核验)。';
      const budgetUSD = Number(args.budget_usd) || 0;
      const parsed = parseAssertions(args.assertions);
      if (!parsed.ok) return `❌ assertions 无效:${parsed.error}`;
      const same = store.listIntents(ctx.convId, { statuses: ['open'], limit: 20 })
        .find((it) => it.title === title && it.contract === contract);
      if (same) return `ℹ️ 已存在相同意图 #${same.id}(${same.title}),继续推进;完成时调 intent_done。`;
      const it = store.createIntent({ convId: ctx.convId, turnId: ctx.turnId, title, contract, budgetUSD, assertions: parsed.assertions });
      const assertionLine = parsed.assertions.length ? `\n断言: ${parsed.assertions.length} 条(完成时逐条判定)` : '';
      return `✅ 已建立意图 #${it.id}: ${it.title}\n契约: ${it.contract}${assertionLine}${it.budgetUSD > 0 ? `\n预算: $${it.budgetUSD.toFixed(4)}` : ''}\n完成时调 intent_done(它会核对本轮的可核验证据)。`;
    }

    if (action === 'update') {
      const it = pick();
      if (!it) return '❌ 没有可更新的意图:先用 action=start 建立。';
      const patch: Parameters<typeof store.updateIntent>[1] = {};
      if (args.title !== undefined) patch.title = String(args.title).trim();
      if (args.contract !== undefined) patch.contract = String(args.contract).trim();
      if (args.budget_usd !== undefined) patch.budgetUSD = Number(args.budget_usd) || 0;
      if (args.assertions !== undefined) {
        const parsed = parseAssertions(args.assertions);
        if (!parsed.ok) return `❌ assertions 无效:${parsed.error}`;
        patch.assertions = parsed.assertions;
      }
      if (!Object.keys(patch).length) return '❌ 没有要更新的字段(title / contract / budget_usd / assertions 至少给一个)。';
      store.updateIntent(it.id, patch);
      const fresh = store.getIntent(it.id) as store.IntentRow;
      return formatIntent(fresh, store.listIntentEvidence(it.id));
    }

    if (action === 'drop') {
      const it = pick();
      if (!it) return '❌ 没有可放弃的意图。';
      store.updateIntent(it.id, { status: 'dropped' });
      const note = String(args.note ?? '').trim();
      return `🗑 已放弃意图 #${it.id}: ${it.title}${note ? `(原因: ${note})` : ''}`;
    }

    if (action === 'show') {
      const it = pick();
      if (!it) return '❌ 没有匹配的意图。';
      refreshIntentSpend(it.id);
      const fresh = store.getIntent(it.id) as store.IntentRow;
      return formatIntent(fresh, store.listIntentEvidence(it.id));
    }

    if (action === 'list') {
      const items = store.listIntents(ctx.convId, { limit: 20 });
      for (const it of items) if (it.status === 'open') refreshIntentSpend(it.id);
      const fresh = store.listIntents(ctx.convId, { limit: 20 });
      return formatIntentList(fresh);
    }

    return `❌ 未知 action: ${action}(支持 start/update/drop/list/show)。`;
  },
};

// 完成必须带证据:证据来自 conv_events,不接受模型自述。
const intentDoneTool: Tool = {
  name: 'intent_done',
  description:
    '声明意图完成。本工具不相信口头结论:它会从本轮事件流核对证据 —— 改过文件就必须在最后一次编辑之后' +
    '有通过的诊断 / 测试 / 视觉验收;没有可核验的通过证据会被拒绝,并告诉你还缺什么。被拒绝时补做检查,不要重复调用。',
  parameters: {
    type: 'object',
    properties: {
      intent_id: { type: 'string', description: '要完成的意图 ID(省略 = 最近一个 open 意图)' },
      note: { type: 'string', description: '完成说明(可选,不构成证据)' },
    },
  },
  async run(args, ctx) {
    if (!ctx.convId) return '❌ 该上下文不支持意图账本(无 convId)。';
    const id = String(args.intent_id ?? '').trim();
    const intent = id ? store.getIntent(id) : store.latestOpenIntent(ctx.convId);
    if (!intent || intent.convId !== ctx.convId) {
      return `❌ 找不到意图${id ? ` #${id}` : ''}:先用 intent action=start 建立,或 action=list 查看现有意图。`;
    }
    // 证据覆盖该意图从创建到现在的所有轮次(不是只看当前 turn):
    // 否则"上一轮改完、这一轮只喊完成"就能绕过闸门。规则仍是:最后一次编辑之后必须有通过证据。
    const rows = store.loadEventsSince(intent.convId, intent.createdAt);
    // D 修复:answer 证据只认当前轮(上一轮遗留答复不顶包);编辑/验证证据仍跨轮。
    const report = assessEvidence(rows, ctx.turnId);
    recordEvidence(intent.id, report);
    const spent = refreshIntentSpend(intent.id);
    const fresh = store.getIntent(intent.id);
    if (!fresh) return `❌ 意图 #${intent.id} 已不存在。`;
    // 契约断言:文件类直接读盘,输出类绑定意图生命周期内最后一次 shell。
    const cwd = store.getConversationCwd(intent.convId) ?? ctx.cwd;
    const contractChecks = evaluateIntentAssertions(fresh.assertions, cwd, rows);
    const verdict = canComplete({ ...fresh, spentUSD: spent }, report, contractChecks);
    if (!verdict.ok) {
      const evidenceLines = report.items.length
        ? '\n本轮已有证据:\n' + report.items.map((i) => `  ${i.ok ? '✅' : '⚠️'} [${i.kind}] ${i.detail}`).join('\n')
        : '\n本轮没有任何诊断 / 测试 / 视觉验收证据。';
      const assertionLines = contractChecks.checks
        ? '\n契约断言:\n' + (contractChecks.failed.length
          ? contractChecks.failed.map((f) => `  ❌ ${f.id} ${f.describe} — 实际: ${f.actual}`).join('\n')
          : '  ✅ 全部通过')
        : '';
      return `❌ 不能完成意图 #${fresh.id}(${fresh.title}):\n`
        + verdict.reasons.map((r) => `  - ${r}`).join('\n')
        + evidenceLines
        + assertionLines
        + '\n补做缺失的检查后再次调用 intent_done。';
    }
    store.updateIntent(intent.id, { status: 'done' });
    const note = String(args.note ?? '').trim();
    const passed = report.items.filter((i) => i.ok);
    const assertionLine = contractChecks.checks ? `\n契约断言: ✅ ${contractChecks.checks} 条全部通过` : '';
    return `✅ 意图 #${fresh.id} 已完成: ${fresh.title}\n`
      + `契约: ${fresh.contract}${assertionLine}\n`
      + `证据(${passed.length} 条):\n` + passed.map((i) => `  ✅ [${i.kind}] ${i.detail}`).join('\n')
      + `\n花费: $${spent.toFixed(4)}${fresh.budgetUSD > 0 ? ` / 预算 $${fresh.budgetUSD.toFixed(4)}` : ''}`
      + (note ? `\n说明: ${note}` : '');
  },
};

// ── Trust Dial 建议(只读)──
// 只回答"这个动作应该自动放行还是问用户",不改变现有确认策略。
const trustReportTool: Tool = {
  name: 'trust_report',
  description:
    '查询一个动作的信任分级与建议(只读操作 / 可回滚写 / 不可逆 / 系统级),附近期失败率。' +
    '这是只读诊断:不改变当前确认策略,也不会自动放行任何写操作。用于向用户解释"为什么这一步需要确认"。',
  parameters: {
    type: 'object',
    properties: {
      tool: { type: 'string', description: '要评估的工具名(如 shell / write_file / browser_click)' },
      args: { type: 'string', description: '该工具准备使用的参数(JSON 字符串;shell 需要 command 才能细分)' },
    },
    required: ['tool'],
  },
  readOnly: true,
  async run(args) {
    const tool = String(args.tool ?? '').trim();
    if (!tool) return '❌ 缺少 tool。';
    let parsed: Record<string, unknown> = {};
    const raw = args.args;
    if (raw && typeof raw === 'object') parsed = raw as Record<string, unknown>;
    else if (typeof raw === 'string' && raw.trim()) {
      try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
      } catch {
        return '❌ args 不是合法 JSON 对象。';
      }
    }
    const profile = classifyAction(tool, parsed);
    const stat = findToolStat(store.usageStats(30), tool);
    const verdict = decideTrust(profile, stat);
    return formatTrustReport(profile, verdict, stat);
  },
};

// ── 任务清单卡(DSH 式 todo_write)──
// 3+ 步任务先建清单、完成一项更新一项;整表替换语义(每次传全量,不是增量)。
// 只影响会话 UI 状态,不碰文件系统 → readOnly: true(可并发批执行;沙箱只读也放行)。
// 刻意不进 readOnlyTools():子 agent/spawn 不带这个工具,避免子任务清单污染主会话卡片。
const todoWrite: Tool = {
  name: 'todo_write',
  description:
    '维护当前任务清单(每次整表替换)。多步任务(≥3 步)开始前先写入全部条目;每完成一项立即更新状态。' +
    'status: pending(待做)/ in_progress(进行中,同一时刻最多一项)/ completed(已完成)。' +
    '内容写清楚做什么,一句话一条;已完成的条目保留在表中,不要删除。',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: '完整任务列表(全量替换当前清单)',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '任务内容,一句话' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  readOnly: true,
  async run(args, ctx) {
    const raw = Array.isArray(args.todos) ? args.todos : [];
    if (!raw.length) return '❌ todos 不能为空(整表替换语义:请传完整列表;要清空请把全部条目标记 completed)。';
    const todos: import('../shared/types').TodoItem[] = [];
    for (const item of raw.slice(0, 50)) {
      const o = (item ?? {}) as Record<string, unknown>;
      const content = String(o.content ?? '').trim();
      if (!content) continue;
      const status = o.status === 'in_progress' || o.status === 'completed' ? o.status : 'pending';
      todos.push({ content: content.slice(0, 300), status });
    }
    if (!todos.length) return '❌ 没有有效条目(content 为空)。';
    const doing = todos.filter((t) => t.status === 'in_progress').length;
    const done = todos.filter((t) => t.status === 'completed').length;
    ctx.emit?.({ type: 'todo', todos });
    return `✅ 任务清单已更新:${todos.length} 项(${done} 已完成 / ${doing} 进行中 / ${todos.length - done - doing} 待做)。继续推进,状态变化时再次调用。`;
  },
};

// ── load_skill:按需加载 Skill 正文(自动加载模式)──
// system prompt 里只放 name+description 轻量目录(见 skills.ts skillCatalogText),
// 模型判断任务与某个 skill 描述匹配时调用本工具拉全文 —— 与 DSH harness 的行为对齐:
// 正文只在真用到时进上下文,system prompt 保持稳定(前缀缓存友好)。
// 显式 /name(TaskManager 直接注入 skillBlock)优先级更高,两者不冲突。
const loadSkillTool: Tool = {
  name: 'load_skill',
  description:
    '加载一个 Skill 的完整指令。当前任务与系统提示中「可用 Skills」目录里的某项描述匹配时,' +
    '必须先调用本工具加载再开始行动(skill 含专门的流程/规范/脚本用法,遵循它效果远好于自由发挥)。' +
    '用户显式输入 /name 时无需调用(指令已在上下文中)。name 必须与目录中的名称完全一致。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Skill 名称(与「可用 Skills」目录中列出的 name 完全一致)' },
    },
    required: ['name'],
  },
  async run(args) {
    const name = String(args.name ?? '').trim().replace(/^\//, '');
    if (!name) return '缺少 name 参数';
    // 延迟 require:skills.ts 依赖 plugins.ts(electron app),保持 tools.ts 的懒加载风格。
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { loadSkillBody, listSkills } = require('./skills') as typeof import('./skills');
    const body = loadSkillBody(name);
    if (body != null) {
      // 使用计数:淘汰判据之一(长期 0 加载 = 死技能)。单条 upsert,不查库。
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        (require('./store') as typeof import('./store')).recordSkillUse(name);
      } catch { /* 计数 best-effort */ }
      return body;
    }
    const names = listSkills().map((s) => s.name);
    // 全量列出:名字本身短,98 个也就 ~1300 字符,截 40 个反而让模型二次猜错。
    // List all names: they're short (~1300 chars for 98); truncating to 40 invites guess-again loops.
    return `没有名为 "${name}" 的 skill。可用: ${names.join(', ')}`;
  },
};

// ── cron 工具:agent 可直接管理定时任务 ──
// 之前 agent 建定时任务走 shell/旁路(写入位置与 cron_tasks 表对不上),UI 面板看不到。
// 现在给 LLM 一等工具:直连 cron_tasks 表 + 刷新调度器内存副本(setCronTasks),UI 天然可见。
// 拆两个:管理类(cron_manage,需确认)与只读列表(cron_list)。子 agent readOnlyTools 不含二者。
// Cron tools: let the agent manage scheduled tasks directly in cron_tasks (UI panel reads the same table).
function refreshCronInMemory(): void {
  // 延迟 require:避免 tools.ts 顶层引入 cron.ts(store 转换逻辑与 main.ts 重复,这里只搬运同一份映射)。
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { setCronTasks } = require('./cron') as typeof import('./cron');
  const rows = store.listCronTasks();
  setCronTasks(rows.map((r) => ({ id: r.id, cron: r.cron, prompt: r.prompt, cwd: r.cwd ?? undefined, model: r.model ?? undefined, enabled: r.enabled, lastRun: r.lastRun ?? undefined, createdAt: r.createdAt })));
}

const cronList: Tool = {
  name: 'cron_list',
  description:
    '列出当前所有定时任务(cron 计划任务)。返回 id、cron 表达式(5 字段:分 时 日 月 周)、prompt、cwd、enabled、上次运行时间。\n' +
    '用于:用户问"现在有哪些定时任务"、创建/修改前先看现状避免重复。',
  parameters: { type: 'object', properties: {} },
  readOnly: true,
  async run() {
    const rows = store.listCronTasks();
    if (!rows.length) return '当前没有定时任务。可用 cron_manage(action=add) 创建。';
    const lines = rows.map((r) =>
      `• [${r.enabled ? '启用' : '停用'}] ${r.id}\n  cron: ${r.cron}\n  prompt: ${r.prompt.length > 100 ? r.prompt.slice(0, 100) + '…' : r.prompt}${r.cwd ? `\n  cwd: ${r.cwd}` : ''}`
    );
    return `共 ${rows.length} 个定时任务:\n${lines.join('\n')}`;
  },
};

const cronManage: Tool = {
  name: 'cron_manage',
  description:
    '管理定时任务(cron 计划任务):创建 / 启停 / 删除。任务按 cron 表达式(5 字段:分 时 日 月 周)周期性触发,' +
    '触发时会以对应 prompt 自动开一个新会话执行。\n' +
    'action=add:需要 cron + prompt(cwd 可选,默认当前会话工作目录);\n' +
    'action=toggle:需要 id,切换启用/停用;\n' +
    'action=remove:需要 id。先 cron_list 拿到 id。\n' +
    'cron 示例:"0 9 * * *" = 每天 9:00;"30 2 * * 1" = 每周一 2:30;"*/15 * * * *" = 每 15 分钟。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'toggle', 'remove'], description: '操作类型' },
      id: { type: 'string', description: '任务 id(toggle/remove 必填;建议 add 时也指定,如 "cron_daily_report")' },
      cron: { type: 'string', description: '5 字段 cron 表达式(add 必填),如 "0 9 * * *"' },
      prompt: { type: 'string', description: '触发时执行的指令(add 必填),写清楚要做什么、产出放哪' },
      cwd: { type: 'string', description: '工作目录(add 可选,默认当前会话 cwd)' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const action = String(args.action ?? '');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { validateCron } = require('./cron') as typeof import('./cron');
    try {
      if (action === 'add') {
        const cron = String(args.cron ?? '').trim();
        const prompt = String(args.prompt ?? '').trim();
        if (!cron || !prompt) return '❌ add 需要 cron 和 prompt 两个参数。';
        const v = validateCron(cron);
        if (!v.ok) return `❌ cron 表达式不合法: ${v.error}`;
        const id = String(args.id ?? '').trim() || `cron_${Date.now().toString(36)}`;
        // 同名幂等:已存在同名 id → 视为更新 prompt/cron,避免 agent 重试时堆重复任务。
        const existing = store.listCronTasks().find((r) => r.id === id);
        if (existing) {
          store.updateCronTask(id, { cron, prompt, cwd: args.cwd ? String(args.cwd) : undefined });
          refreshCronInMemory();
          return `✅ 定时任务 ${id} 已存在,已更新其 cron/prompt。`;
        }
        store.addCronTask({ id, cron, prompt, cwd: args.cwd ? String(args.cwd) : ctx.cwd });
        refreshCronInMemory();
        return `✅ 定时任务已创建: ${id}\n  cron: ${cron}\n  prompt: ${prompt}\n  cwd: ${args.cwd ? String(args.cwd) : ctx.cwd}\n到点后会自动开新会话执行;可在设置 → 定时任务面板查看。`;
      }
      const id = String(args.id ?? '').trim();
      if (!id) return `❌ ${action} 需要 id 参数(先 cron_list 查看现有任务)。`;
      const row = store.listCronTasks().find((r) => r.id === id);
      if (!row) return `❌ 没有名为 "${id}" 的定时任务。先调用 cron_list 查看现有任务。`;
      if (action === 'toggle') {
        store.updateCronTask(id, { enabled: !row.enabled });
        refreshCronInMemory();
        return `✅ 定时任务 ${id} 已${row.enabled ? '停用' : '启用'}。`;
      }
      if (action === 'remove') {
        store.deleteCronTask(id);
        refreshCronInMemory();
        return `✅ 定时任务 ${id} 已删除。`;
      }
      return `❌ 未知 action: ${action}(支持 add / toggle / remove)`;
    } catch (e) {
      return `cron_manage 失败: ${(e as Error)?.message ?? e}`;
    }
  },
};

const usageStatsTool: Tool = {
  name: 'usage_stats',
  description: '查看最近 N 天的工具调用/错误率/限流/成本统计(按工具名与错误类型聚合)。用来定位返工热点(例如 edit_file 失败率是否下降、哪个工具最常失败),只看统计不改任何东西。',
  parameters: {
    type: 'object',
    properties: {
      days: { type: 'number', description: '统计窗口天数,默认 7,最大 90' },
      limit: { type: 'number', description: '最多列出几个工具,默认 12' },
    },
    required: [],
  },
  readOnly: true,
  async run(args) {
    const days = Math.min(90, Math.max(1, Number(args?.days) || 7));
    const limit = Math.min(30, Math.max(1, Number(args?.limit) || 12));
    // 文案跟随 UI 语言(与设置面板同一套 i18n),不在数据层硬编码中文。
    const lang = getSettings().lang;
    return formatUsageStats(store.usageStats(days, limit), (k, p) => t(lang, k, p));
  },
};

export function builtinTools(): Tool[] {
  // 团队进化 1:角色目录注入 dispatch_agent / spawn_team 描述(模型选角色时直接看 id,不必先调工具)
  const catalog = roleCatalogText();
  const roleNote = catalog
    ? `\n\n**可用角色目录**(role 直接填角色 id;命中后自动套用该角色的专业提示词与交付物格式;也可填自定义职责文本):\n${catalog}`
    : '';
  const dispatchWithRoles: Tool = roleNote ? { ...dispatchAgent, description: dispatchAgent.description + roleNote } : dispatchAgent;
  const teamWithRoles: Tool = roleNote ? { ...spawnTeam, description: spawnTeam.description + roleNote } : spawnTeam;
  return [shell, waitForTool, readFile, writeFile, editFile, grep, glob, repoMapTool, diagnosticsTool, usageStatsTool, grepToolOutputTool, webFetch, webSearch, askUser, recallMemory, gitDiff, rememberFact, recallFact, memoryReplace, memoryAppend, lessonManage, dispatchWithRoles, teamWithRoles, assembleTeam, teamBroadcast, teamSend, teamMerge, teamDiff, teamClose, workflowRun, workflowJobTool, jobResultTool, skillCheckTool, remoteAgentTool, videoGen, feishuSendFile, wecomSendFile, screenshot, screenshot_window, verifyVisual, mouseAction, mouseScrollTool, mouseDragTool, keyboardTypeTool, keyboardKeyTool, browserNavigateTool, browserSnapshotTool, browserClickTool, browserTypeTool, browserSelectTool, browserEvalTool, browserScreenshotTool, browserUploadTool, browserCookieTool, browserTabsTool, axScriptTool, todoWrite, intentTool, intentDoneTool, trustReportTool, cronList, cronManage, wecomApprovalList, wecomApprovalDetail];
}

// 内置工具 + 用户插件(<userData>/plugins/*)贡献的工具。
// ponytail: pluginTools() 内部有缓存,每次 Direct run 调用是 O(plugins) 浅遍历,不疼。
// 子 agent 的 readOnlyTools() 不含插件 —— 子 agent 只信内置只读集,沙箱边界明确。
// channelFilter:按会话来源通道过滤 —— feishu/wecom_send_file 只在对应通道会话可见
// (2026-09-22 教训:本地频道会话里 LLM 看到这俩工具,把"直接发给我"误执行成调发送工具)。
export function allTools(channel?: 'feishu' | 'wecom', opts?: { includeDisabled?: boolean }): Tool[] {
  // 延迟 require:plugins.ts 引用了 app.getPath,只在 main 进程跑;renderer 不会走到这。
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { pluginTools } = require('./plugins') as typeof import('./plugins');
  // load_skill 受 autoLoadSkills 开关控制:关 → 模型看不到该工具,仅手动 /name 生效。
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { getSettings } = require('./settings') as typeof import('./settings');
  const skillTools: Tool[] = getSettings().autoLoadSkills ? [loadSkillTool] : [];
  const all = [...builtinTools(), ...pluginTools(), ...customTools(), ...skillTools];
  const picked = !channel
    ? all.filter((t) => t.name !== 'feishu_send_file' && t.name !== 'wecom_send_file')
    : all.filter((t) => channel === 'feishu' ? t.name !== 'wecom_send_file' : t.name !== 'feishu_send_file');
  // 工具开关:设置页被关掉的工具不进模型工具表(设置页列目录时用 includeDisabled 拿全量)
  return opts?.includeDisabled ? picked : filterDisabledTools(picked);
}

/** 设置里被关闭的工具名(容错:设置未加载/字段非法时返回空数组 = 不过滤)。 */
export function disabledToolNames(): string[] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getSettings } = require('./settings') as typeof import('./settings');
    const list = getSettings().disabledTools;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && !!x) : [];
  } catch { return []; }
}

/** 工具开关过滤:被用户关闭的工具从工具表移除(主工具表 / 子 agent 工具包 / MCP 合并后统一走这里)。 */
export function filterDisabledTools(tools: Tool[]): Tool[] {
  const off = disabledToolNames();
  if (!off.length) return tools;
  const set = new Set(off);
  return tools.filter((t) => !set.has(t.name));
}

// 子 agent 用的只读工具集 —— 不含 dispatch_agent(防无限递归)、不含 shell/write/edit(子 agent 只读)。
// recall_fact 算只读(读 SQLite),可加;remember_fact 会改 SQLite,所以不放(子 agent 默认不写)。
export function readOnlyTools(bbCtx?: { teamId?: string }): Tool[] {
  // 子 agent 无会话来源通道 → send_file 类工具一律不给(它们只在对应 IM 频道会话有意义)。
  const tools = [readFile, grep, glob, repoMapTool, skillCheckTool, usageStatsTool, grepToolOutputTool, webFetch, webSearch, recallMemory, gitDiff, recallFact];
  // 团队黑板:member 可读共享工作区(notes/artifacts + 已缓存文件)。写侧由 host 自动落黑板。
  if (bbCtx?.teamId) tools.push(buildBlackboardReadTool(bbCtx.teamId));
  return filterDisabledTools(tools);
}

// 团队进化 3:成员工具包按角色发放(不再一律只读),写权限仍受严格边界约束。
// - readonly / research:现有只读集(含 web_fetch / web_search / 黑板读 / git_diff)
// - visual:只读集 + 浏览器/截图/视觉校验/视频生成(营销团队能真的看页面、出素材)
// - dev:writable=true 时追加 write_file / edit_file / shell —— 仅在独立 worktree(team-worktree.ts)
//   且 sandbox=workspaceWrite 下传入;非 git 仓库无法隔离时 writable=false → 退回只读(输出补丁)。
// 所有工具包都不含 dispatch_agent / team_* / assemble_team / workflow_* / spawn_* —— 成员不能递归组队。
// 团队进化 5:成员协作工具(黑板受控写 + 成员间提问)。所有工具包都带(只要有 teamId);
// ask=false(被其他成员 team_ask 转问的成员)不给 team_ask,防嵌套提问递归烧 token。
export function memberTools(opts: { teamId?: string; toolkit?: RoleToolkit; writable?: boolean; ask?: boolean } = {}): Tool[] {
  const base = readOnlyTools({ teamId: opts.teamId });
  if (opts.teamId) {
    base.push(buildBlackboardWriteTool(opts.teamId));
    if (opts.ask !== false) base.push(buildTeamAskTool(opts.teamId));
  }
  if (opts.toolkit === 'visual') {
    return filterDisabledTools([
      ...base,
      browserNavigateTool, browserSnapshotTool, browserClickTool, browserTypeTool, browserSelectTool,
      browserEvalTool, browserScreenshotTool, browserTabsTool, screenshot, screenshot_window, verifyVisual, videoGen,
    ]);
  }
  if (opts.writable) {
    return filterDisabledTools([...base, writeFile, editFile, shell]);
  }
  return base;
}

// 沙箱检查:返回 string = 拦截(reason),返回 null = 放行。
// readOnly 模式:block 写操作;读操作限制在 cwd 内(防 LLM 读敏感文件)。
// workspaceWrite 模式:限制写操作在 cwd 内;读不限。
function sandboxCheck(sandbox: SandboxMode | undefined, filePath: string, cwd: string, isWrite = false): string | null {
  if (!sandbox || sandbox === 'fullAccess') return null; // 不限或未设
  if (sandbox === 'readOnly') {
    if (isWrite) return '🚫 沙箱模式 [readOnly]: 写操作被禁止。请在设置中切换到 workspaceWrite 或 fullAccess。';
    // 读操作也限制在 cwd 内
    const resolved = path.resolve(filePath);
    const base = path.resolve(cwd || process.cwd());
    if (!resolved.startsWith(base + path.sep) && resolved !== base) {
      return `🚫 沙箱模式 [readOnly]: 只能在工作目录内读取。\n工作目录: ${base}\n尝试读取: ${resolved}`;
    }
    return null;
  }
  if (sandbox === 'workspaceWrite' && isWrite) {
    const resolved = path.resolve(filePath);
    const base = path.resolve(cwd || process.cwd());
    if (!resolved.startsWith(base + path.sep) && resolved !== base) {
      return `🚫 沙箱模式 [workspaceWrite]: 只能在工作目录内写入。\n工作目录: ${base}\n尝试写入: ${resolved}`;
    }
  }
  return null;
}

// 从 SQLite 加载自定义工具,包装成 Tool 接口(运行时注入到 allTools)。
export function customTools(): Tool[] {
  let rows: Array<{ id: string; name: string; description: string; parameters: string; commandTpl: string; timeoutMs: number }>;
  try {
    rows = store.loadCustomTools();
  } catch {
    return []; // store 未初始化时优雅降级
  }
  return rows.map((r) => {
    let params: Record<string, unknown> = {};
    try { params = JSON.parse(r.parameters || '{}'); } catch { /* 留空 */ }
    return {
      name: r.name,
      description: r.description || `(自定义工具 ${r.name})`,
      parameters: params,
      readOnly: false, // 自定义工具通过 shell 执行,不能保证只读 → 串行执行(避免并发写冲突)
      async run(args: Record<string, unknown>, ctx: ToolCtx): Promise<string> {
        // 将 $ARG_<param> 替换为实际参数值。
        // 安全:对参数值做 shell 转义(双引号包裹 + 转义特殊字符),防止 LLM 注入 shell 命令。
        // 参数名(k)转义正则特殊字符,防 RegExp injection。
        let cmd = r.commandTpl;
        for (const [k, v] of Object.entries(args)) {
          const safeVal = shellQuote(String(v ?? ''));
          const safeKey = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          cmd = cmd.replace(new RegExp(`\\$ARG_${safeKey}`, 'g'), safeVal);
        }
        // P1-5: 去掉独立 20000 字符硬截,统一交给 AgentLoop token 预算层截断/落盘。
        return shellExec(cmd, ctx.cwd, r.timeoutMs * 1000 || 120_000, ctx.signal);
      },
    };
  });
}

// Resolve a (possibly relative / ~ / %USERPROFILE%) path against cwd.
function expandPath(p: string, cwd: string): string {
  if (!p) return '';
  let s = p.trim();
  const home = process.env.USERPROFILE || process.env.HOME || '';
  s = s.replace(/^~(?=$|\/|\\)/, home);
  s = s.replace(/^%USERPROFILE%/i, home);
  if (!path.isAbsolute(s)) s = path.resolve(cwd || process.cwd(), s);
  return s;
}
