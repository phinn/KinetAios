// ReAct loop: model ↔ tools until the model answers without a tool_call, or max turns hit.
// Verbatim port of Swift AgentLoop.run. DirectEngine's trim-history logic lives here too.
import type { AgentEvent, AppSettings, ChatMsg, ConfigSnapshot, ContentPart, EngineContextPolicy, TrajRecord } from '../shared/types';
import { priceUSD, isQuotaExhausted, type Completion, type Provider, type ToolDef } from './glm';
import { toolDef, guardToolArgs, normalizeAliasArgs, type Tool, type ToolCtx } from './tools';
import { toolTelemetryOf } from './tool-telemetry';
import { resolveModelRoute } from './model-router';
import { t } from '../shared/i18n';
import { getSettings, snapshot as settingsSnapshot } from './settings';
import { contextWindowFor } from './model-caps';
import { pullSteer, steerMessage } from './steer';
import { runPreToolUseHooks, runPostToolUseHooks } from './hooks';
import { planToolset, mergeDynamicTools, estimateToolTokens } from './tool-catalog';
import { buildContextLedger } from './context-ledger';
// shell 命令的只读判定(与 main.ts 的 confirm 白名单同源)—— 用来识别「探查」调用
import { isReadOnlyCommand } from './shell-readonly';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { saveFact, loadFact, appendEvent } from './store';
import type { ConvEvent } from '../shared/types';
// spill 存证瘦身上限(2026-09)
const SPILL_SLIM_COUNT = 20;
const SPILL_SLIM_CONTENT = 500;

// ── 工具输出溢出落盘(context-mode 式,2026-10)──
import { spillToolOutput } from './tool-spill';
import { charCapForTokens, truncateByCharCap, toolCharBudget, toolOutputStats } from './tool-budget';
import { imageCharsEstimate } from './image-tokens';


// ── 删前全文备份(spill to file,2026-10-15)──
// 事故复盘:V1 引擎多条删除路径"删了就删了"—— spill 事件 2026-09 瘦身后只存
// 20 条×500 字符,proactive compact 甚至不写 spill 事件,三级 fallback 裸 trim
// 零审计。用户铁律:删之前先备份。
// 方案:任何压缩/裁剪动手前,把"删之前的完整消息数组"整包落盘到
// userData/spills/<convId>/<ts>-<kind>.json(含 role/content/tool_calls 全文)。
// DB spill 事件保持 slim(UI 只展示条数);文件是可还原的全文副本,人工可查。
// KINET_SPILL_DIR 环境变量可覆盖目录(测试用);落盘失败静默(备份是增强,不能反过来阻断主流程)。
let spillSeq = 0; // 同毫秒撞名防护(见 spillToFile)
export function spillFileDir(convId: string): string {
  const base = process.env.KINET_SPILL_DIR || path.join(app.getPath('userData'), 'spills');
  return path.join(base, convId);
}
export function spillToFile(convId: string, kind: string, msgs: ChatMsg[]): string | null {
  try {
    const dir = spillFileDir(convId);
    fs.mkdirSync(dir, { recursive: true });
    // 序号后缀:同一毫秒内连环压缩(toISOString 只有 ms 精度)文件名会撞车互相覆盖,
    // 备份被静默吞掉 —— 单调计数器保证唯一。
    spillSeq = (spillSeq + 1) % 10000;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${ts}-${spillSeq}-${kind}.json`);
    fs.writeFileSync(file, JSON.stringify({ kind, at: new Date().toISOString(), count: msgs.length, msgs }, null, 1));
    // 备份目录防膨胀:单会话只留最近 20 份(每次都是全量快照,旧的没有回放价值)
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    while (files.length > 20) {
      try { fs.unlinkSync(path.join(dir, files.shift()!)); } catch { /* 竞态忽略 */ }
    }
    return file;
  } catch {
    return null;
  }
}

// ── compaction seam:压缩的唯一入口。所有引擎经此调 compactHistory,spill 存证在此归一,
// 引擎侧不再各自复制「引用集合差 + appendEvent」逻辑(此前 v1/v2/V3 共 4 份拷贝)。
// dropped = 引用集合差(memory/pinned 会被 compactHistory 重排,不能按位置 diff)。
// 空 dropped 也照写:空 spill = 那轮压缩无事发生,事件序列完整可审计。
export async function compactWithSpill(
  before: ChatMsg[],
  compact: () => Promise<ChatMsg[]>,
  opts: { convId: string; turnId?: string; kind?: string },
): Promise<ChatMsg[]> {
  // 删前全文备份:压缩还没动手,先把 before 整包落盘(turnId 有无都要 ——
  // proactive compact 此前无 turnId 早退、连审计都没有,是"删了无痕"的根源之一)。
  spillToFile(opts.convId, opts.kind ?? 'compact', before);
  const after = await compact();
  if (!opts.turnId) return after; // 拿不到 turn_id(如 V3 dag 层间压缩)→ 文件已备份,DB 事件跳过
  try {
    const kept = new Set(after);
    const dropped = before.filter((m) => !kept.has(m));
    // 2026-09 修复:取**最后一条**摘要。compactHistory 把新摘要排在旧摘要之后,find() 拿到的是最旧的,
    // 多次压缩后 spill 审计记录的 summary 是陈旧内容。
    const summaryMsg = [...after].reverse().find((m) => typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
    // 2026-09 瘦身:dropped 全文曾整包落库(单次可达数十 KB,是 conv_events 膨胀主因),
    // 而 UI 只展示条数与摘要、从不回放原文 → 存证截断为「前 20 条 × 各 500 字符 + 总数」。
    const slim = dropped.slice(0, SPILL_SLIM_COUNT).map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content.slice(0, SPILL_SLIM_CONTENT) : '[multimodal]',
    }));
    appendEvent(opts.convId, opts.turnId, {
      type: 'compaction/spill',
      dropped: slim,
      droppedTotal: dropped.length,
      summary: typeof summaryMsg?.content === 'string' ? summaryMsg.content.replace(/^\[早期对话摘要\]\n/, '') : undefined,
    } as ConvEvent);
  } catch {
    // 存证失败不拖垮压缩本身(事件流是审计增强,不是功能依赖)
  }
  return after;
}

// ── File Operation Tracking (compaction 时程序化提取,不依赖 LLM 猜) ──
// 借鉴 pi-main:从被 compact 的 tool_calls 中精确提取文件路径,持久化到 conv_facts,
// 跨多轮 compaction 累积。compaction summary 末尾自动附加 <read-files> / <modified-files>。

interface FileOps { read: Set<string>; written: Set<string>; edited: Set<string>; }
// file_registry 每类封顶条数(防长会话无界膨胀)
const FILE_REGISTRY_MAX = 200;

function createFileOps(): FileOps {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

/**
 * 从一批消息的 tool_calls 中提取文件操作(read_file/write_file/edit_file)。
 * 精确匹配 arguments.path / arguments.file_path,不依赖 LLM 摘要。
 */
function extractFileOps(msgs: ChatMsg[]): FileOps {
  const ops = createFileOps();
  for (const m of msgs) {
    if (!m.tool_calls) continue;
    for (const tc of m.tool_calls) {
      const name = tc.function.name;
      let args: Record<string, unknown>;
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { continue; }
      // 匹配多种可能的路径字段名(path / file_path / filePath)
      const p = (args.path ?? args.file_path ?? args.filePath) as string | undefined;
      if (!p || typeof p !== 'string') continue;
      switch (name) {
        case 'read_file': ops.read.add(p); break;
        case 'write_file': ops.written.add(p); break;
        case 'edit_file': ops.edited.add(p); break;
      }
    }
  }
  return ops;
}

/**
 * 把本轮提取的 FileOps merge 到 conv_facts 中已有的 file_registry(JSON)。
 * modified = written ∪ edited;readOnly = read - modified。
 */
function mergeFileOpsWithPersisted(convId: string, newOps: FileOps): { readFiles: string[]; modifiedFiles: string[] } {
  // 从 conv_facts 读取已有的 file_registry。逐键归一化:旧版本构建写入的存量可能缺键
  // (实锤案例:{"read":[...],"edited":[...]} 无 written → [...undefined] 抛 "existing.written is not iterable",
  // 整个 compaction 被拖垮),不能只靠整体 try/catch 兜。
  const DEFAULT_OPS = { read: [] as string[], written: [] as string[], edited: [] as string[] };
  let existing: { read: string[]; written: string[]; edited: string[] } = { ...DEFAULT_OPS };
  try {
    const raw = loadFact(convId, 'file_registry');
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<typeof DEFAULT_OPS>;
      const arr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
      existing = { read: arr(parsed.read), written: arr(parsed.written), edited: arr(parsed.edited) };
    }
  } catch {
    existing = { ...DEFAULT_OPS };
  }

  const read = new Set([...existing.read, ...newOps.read]);
  const written = new Set([...existing.written, ...newOps.written]);
  const edited = new Set([...existing.edited, ...newOps.edited]);

  // 持久化(累积 + 封顶,2026-09):Set 保留插入序(新条目在后),超上限裁掉最旧的头部 —
  // 修前无界累积,长会话的 <read-files> 附录随每次压缩越滚越大,反噬上下文预算。
  const cap = (set: Set<string>, max: number): string[] => set.size > max ? [...set].slice(-max) : [...set];
  saveFact(convId, 'file_registry', JSON.stringify({
    read: cap(read, FILE_REGISTRY_MAX),
    written: cap(written, FILE_REGISTRY_MAX),
    edited: cap(edited, FILE_REGISTRY_MAX),
  }));

  // 计算:modified = written ∪ edited;readOnly = read - modified
  const modified = new Set<string>([...written, ...edited]);
  const readOnly = [...read].filter((f) => !modified.has(f)).sort();
  return { readFiles: readOnly, modifiedFiles: [...modified].sort() };
}

/** 格式化文件列表为 XML 标签,append 到 compaction summary 末尾。展示各封顶 50 条(存证仍全量 capped 200)。 */
const FILE_OPS_DISPLAY_MAX = 50;
function fmtList(list: string[]): string {
  if (list.length <= FILE_OPS_DISPLAY_MAX) return list.join('\n');
  return list.slice(-FILE_OPS_DISPLAY_MAX).join('\n') + `\n…(共 ${list.length} 个,仅显示最近 ${FILE_OPS_DISPLAY_MAX})`;
}
function formatFileOps(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${fmtList(readFiles)}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${fmtList(modifiedFiles)}\n</modified-files>`);
  if (sections.length === 0) return '';
  return `\n\n${sections.join('\n\n')}`;
}

/**
 * CLI 引擎(Claude Code / Codex)的 tool event 也可以调用此函数提取文件路径。
 * 从 tool event 的 name + args 中解析,写入 conv_facts 的 file_registry。
 */
export function trackFileOpFromToolEvent(convId: string, name: string, argsStr: string): void {
  let path: string | undefined;
  switch (name) {
    case 'Read': case 'read':
    case 'Write': case 'write':
    case 'Edit': case 'edit': case 'edit_file': case 'write_file': case 'read_file': {
      // args 可能是 JSON 或自由文本
      try {
        const args = JSON.parse(argsStr);
        path = args.path ?? args.file_path ?? args.filePath;
      } catch {
        // Claude Code 的 args 可能是 "path=xxx" 或纯路径
        const m = argsStr.match(/path[=:]\s*"?([^\s"]+)/);
        if (m) path = m[1];
      }
      break;
    }
    case 'shell': case 'Bash': {
      // shell 命令里的文件路径太杂,跳过(shell 操作的文件不可靠)
      return;
    }
    default: return;
  }
  if (!path || typeof path !== 'string') return;

  const ops = createFileOps();
  switch (name) {
    case 'Read': case 'read': case 'read_file': ops.read.add(path); break;
    case 'Write': case 'write': case 'write_file': ops.written.add(path); break;
    case 'Edit': case 'edit': case 'edit_file': ops.edited.add(path); break;
  }
  mergeFileOpsWithPersisted(convId, ops);
}

export interface RunOpts {
  provider: Provider;
  tools: Tool[];
  systemPrompt: string;
  // 长期记忆块:每轮注入到 history 头部一条 user 消息(标 _memory),不进 systemPrompt。
  // 这样 base+rules+context 跨轮稳定 → Anthropic cache_control 不被记忆变化打穿;
  // 该消息 trim/compact 时永远保留,且不写回 directHistory(dropTransient 过滤)。
  memoryBlock?: string;
  snapshot: import('../shared/types').ConfigSnapshot;
  userInput: string;
  history: ChatMsg[]; // prior turns (already without the system prompt)
  ctx: ToolCtx;
  signal: AbortSignal;
  maxTurns?: number;
  // 上下文模式:hifi 时不截断 tool result + 更大上下文预算(适合多数据源交叉分析,代价是更多 token)。
  // ponytail: 历史 ContextMode 字段保留以兼容 settings.json 旧数据,真正策略统一从 ENGINE_POLICIES 取。
  contextMode?: 'standard' | 'hifi';
  // 引擎上下文策略包:覆盖默认 ENGINE_POLICIES[engine]。调用方按 engine 传不同策略。
  // 不传 → 用 resolveEnginePolicy(EngineKind, contextMode) 的解析结果。
  // hifi 预算:hifiContextBudget 设置经 resolveEnginePolicy 的 hifiBudget 参数进入策略包(2026-09 接线)。
  policy?: EngineContextPolicy;
  // P2-3: 按需工具检索(核心常驻 + 扩展工具经 tool_search/tool_help 按需启用)。缺省读 settings.lazyToolLoading。
  lazyTools?: boolean;
  // 瞬时错误(限流/网络/5xx)退避重试的延迟(ms),按尝试次数(1-based)取值。
  // 缺省指数退避 1s/2s/4s(上限 8s)。测试可传 () => 0 跳过真实等待。
  retryBackoffMs?: (attempt: number) => number;
  // 轮级挂点(供 Legis planner 等调用方做工具断供):beforeLoop 首轮前调一次,
  // onTurnStart 每轮开头调(1-based 轮号)。挂点可替换 opts.tools —— runAgentLoop 每轮从这里重读工具集。
  turnHooks?: {
    beforeLoop?: (opts: { tools: Tool[] }) => void;
    onTurnStart?: (turn: number, opts: { tools: Tool[] }) => void;
  };
  onEvent: (e: AgentEvent) => void;
}

// 瞬时错误判定:限流/超时/网络/5xx 可重试;4xx 参数/鉴权类与 noKey 不重试。
// (2026-09:此前任何非 context-too-long 错误一律立即 error 退出,长任务一次 429 就中断。)
const TRANSIENT_HTTP_CODES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529, 524]);
// 「速率限制」必须显式列(2026-11:MiniMax [1302]「您的账户已达到速率限制」只有中文措辞,
// 修前裸 Error 路径不命中英文正则 → 判 other → 不重试不 failover 直接停机)。
const TRANSIENT_RE =
  /(rate.?limit|too many requests|速率限制|timeout|timed.?out|econn(reset|refused|aborted)|socket hang up|network|fetch failed|bad gateway|service unavailable|service unavailable|internal server error|overloaded|temporarily unavailable)/i;
export function isTransientError(e: unknown): boolean {
  const err = e as { kind?: string; code?: number; detail?: string; message?: string };
  if (err?.kind === 'noKey') return false;
  // 硬额度耗尽不是瞬时错误:429 但文案是「套餐/积分用尽」→ 重试纯属浪费,直接交给用户换模型。
  if (err?.code === 429 && isQuotaExhausted(`${err?.detail ?? ''} ${err?.message ?? ''}`)) return false;
  if (typeof err?.code === 'number') {
    if (TRANSIENT_HTTP_CODES.has(err.code)) return true;
    if (err.code >= 400 && err.code < 500) return false; // 4xx 参数/鉴权类不重试(429 已在上组)
  }
  const text = `${err?.detail ?? ''} ${err?.message ?? ''}`;
  return TRANSIENT_RE.test(text);
}

// 图片模态 400 判定:纯文本模型(如阿里 Token Plan glm-5.3)拒收 image part,措辞各家趋同
// ("only supports text modality"/"does not support image"/"not support image input")。
// 这类 400 退避无用、failover 无解 —— 唯一出路是把请求里的图剥掉降级续跑(截图文字回执仍在历史,信息不丢)。
// / Image-modality 400: text-only models reject image parts; strip images and degrade gracefully.
const IMAGE_MODALITY_RE =
  /only supports text modality|does not support image|not support image|image input|多模态|不支持图片|不支持图像/i;
export function isImageModalityError(e: unknown): boolean {
  const err = e as { code?: number; detail?: string; message?: string };
  if (err?.code !== 400) return false;
  const text = `${err?.detail ?? ''} ${err?.message ?? ''}`;
  return IMAGE_MODALITY_RE.test(text);
}

// 内容安全审查 400 判定:MiniMax [1301](中文话术)+ OpenAI 系 content_filter 措辞。
// 这类错误退避重试无用(内容不会变),唯一出路是回灌让模型改写措辞。
// / Content-filter 400: retrying verbatim is pointless — the payload must be rephrased.
const CONTENT_FILTER_RE =
  /(\[?1301\]?)|内容安全|敏感内容|content.?filter|content.?policy|content.?moderation|flagged as violat/i;
export function isContentFilterError(e: unknown): boolean {
  const err = e as { code?: number; detail?: string; message?: string };
  if (err?.code !== 400) return false; // 只处理 400(审查拦截都是 400;403 是模型权限,走 failover)
  const text = `${err?.detail ?? ''} ${err?.message ?? ''}`;
  return CONTENT_FILTER_RE.test(text);
}

// 可中止的退避:sleep 期间 abort 触发立即 resolve(下一轮 streamComplete 会抛 AbortError 走 abort 路径)。
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) { resolve(); return; }
    const onAbort = (): void => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const MAX_API_RETRIES = 3;
const MAX_EMPTY_RETRIES = 2;

// Runs one turn. Returns the accumulated messages (minus the system prompt and the transient
// memory message) for next-turn history.
// 受保护内容(_memory/_pinned/[早期对话摘要])不参与裁剪:它们本身超预算时,trim 已无法再缩小,
// 继续重试只会空转 → 明确提示用户清理记忆/摘要或换更大窗口模型(配合第三级 nuclear 报错)。
function warnIfProtectedOverBudget(messages: ChatMsg[], budget: number, proto: string | undefined, onEvent: (e: AgentEvent) => void): void {
  const protectedMsgs = messages.filter((m) =>
    m._memory || m._pinned ||
    (typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]')));
  if (protectedMsgs.length && estTokenCount(protectedMsgs, proto) > budget) {
    onEvent({ type: 'status', text: '⚠️ 受保护上下文(长期记忆/锁定轮/对话摘要)已超出裁剪预算,trim 无法继续缩小,请清理记忆或更换更大窗口的模型' });
  }
}

/**
 * 一次工具调用算不算「探查」(只读地收集信息,理论上可被一段脚本批量替代)。
 * - readOnly 工具:直接算;
 * - shell:看命令白名单 —— shell 没标 readOnly(它确实能写),但它占 68.5% 的调用量,
 *   不判它这套引导在真实场景基本不会触发;白名单只认 ls/grep/cat/git status 这类,
 *   写命令(rm/mv/重定向/命令替换)一律不算;
 * - 其它写类工具(write_file/edit_file):不算 —— 它们各要一次人工确认,本来就该逐条做。
 */
function isExplorationCall(tc: { name: string; arguments: string }, tools: readonly Tool[]): boolean {
  const t = tools.find((x) => x.name === tc.name);
  if (t?.readOnly) return true;
  if (tc.name !== 'shell') return false;
  try {
    const args = JSON.parse(tc.arguments || '{}') as { command?: string };
    return isReadOnlyCommand(String(args.command ?? ''));
  } catch {
    return false;
  }
}

export async function runAgentLoop(opts: RunOpts): Promise<ChatMsg[]> {
  const { provider, tools, systemPrompt, memoryBlock, snapshot, userInput, history, ctx, signal, onEvent } = opts;
  // DedupeGuard 状态:turn 级,由 loop 自己初始化(调用方无需关心;传入已有 dedupe 时复用 —— V2 executor
  // 跨 step 共享同一 loop 实例时保持计数连续)。传入的 ctx 若无 dedupe 就地挂上,保证守卫始终生效。
  if (!ctx.dedupe) ctx.dedupe = { window: new Map(), step: 0 };
  // 轮级挂点:Legis planner 工具断供用。curTools 可被挂点替换,每轮重读(defs/execute 都跟着换)。
  const hooks = opts.turnHooks;
  let curTools: Tool[] = tools;
  if (hooks?.onTurnStart) {
    const holder: { tools: Tool[] } = { tools: curTools };
    hooks.beforeLoop?.(holder);
    curTools = holder.tools;
  } else if (hooks?.beforeLoop) {
    const holder: { tools: Tool[] } = { tools: curTools };
    hooks.beforeLoop(holder);
    curTools = holder.tools;
  }
  // P2-3: 工具目录预算 —— 扩展工具(MCP/插件/低频内置)收进目录,只常驻核心工具 + tool_search/tool_help;
  // 模型调到 tool_search/tool_help 后,被启用的工具在下一轮并入 curTools(defs 与 execute 同步生效)。
  const toolPlan = planToolset(curTools, {
    lazy: typeof opts.lazyTools === 'boolean' ? opts.lazyTools : getSettings().lazyToolLoading !== false,
  });
  curTools = toolPlan.tools;
  // reactive trim 预算:从策略包取(覆盖硬编码 15K)。hifi 模式策略 trimBudget 已翻倍,不用再读 hifiContextBudget。
  const trimBudget = opts.policy?.trimBudget ?? 15_000;
  // 折叠光标(2026-11 缓存审计):turn 内折叠边界只前进不后退 —— 只有破触发线才补折,
  // 其余步沿用同一份折叠视图 → 前缀字节级稳定。见 foldOldToolResults 的滞后说明。
  const foldCursor = newFoldCursor();
  // 开关:settings.foldHysteresisEnabled(默认开)。关掉时 target 传 0 —— foldOldToolResults
  // 里 target<=0 表示「不设目标线、可折区内全部折掉」,正是 2026-11 之前的行为:边界随新消息
  // 逐步前移,每步改一次前缀中段。开关是给现场留的退路(上下文反复顶满/模型抱怨看不到历史时
  // 先关它,不必回滚代码),代价是输入 token 回到审计前的水平。
  const foldHysteresis = getSettings().foldHysteresisEnabled !== false;
  const foldOpts = {
    trigger: opts.policy?.foldTriggerTokens,
    target: foldHysteresis ? opts.policy?.foldTargetTokens : 0,
    cursor: foldCursor,
  };
  // maxTurns 解析(修复:用户设置曾被 V3 硬编码完全无视):
  // - settings.maxTurns 是全局天花板;opts.maxTurns(内部路径上限,如 fast=5/std=20)只在比它更紧时生效。
  // - 用户设 0 = 无限 → 标准路径不限轮;但 deep 节点的内部保险丝(8 轮/段)仍须生效,
  //   否则续跑机制永不触发(2026-09:用户默认 maxTurns=0 让 deep 节点保险丝失效 → 节点要么
  //   跑到模型自己停、要么烧到上下文溢出 → "任务到一半停止")。故:用户无限 + 有内部上限 → 用内部上限。
  // User setting is the global ceiling; internal path caps apply when tighter.
  const userMax = getSettings().maxTurns ?? 50;
  let maxTurns: number;
  if (userMax <= 0) {
    // 用户显式选无限 → 尊重设置,不加轮数顶(死循环防护由 stall 熔断承担)
    maxTurns = (opts.maxTurns != null && opts.maxTurns > 0) ? opts.maxTurns : Infinity;
  } else if (opts.maxTurns != null && opts.maxTurns > 0) {
    maxTurns = Math.min(opts.maxTurns, userMax); // 内部上限与用户天花板取紧
  } else {
    maxTurns = userMax; // 无内部上限 → 用用户设置(含 opts.maxTurns===0 的历史语义)
  }
  // 长 IO 任务轮数放宽(2026-10 KinetVM 复盘):重打 ISO→重启 VM→截屏观察一条链就 3-5 分钟,
  // max-turns 12 的上限对"长 shell 密集型"任务过短 — 三连败全是烧满 12 轮被砍,不是无解。
  // 启发:任务文本含装机/镜像/虚拟机/烧录类信号 → 内部上限 ×2(仍受用户天花板约束)。
  // / Long-IO turn relief: image building / VM boot / flashing chains are dominated by long
  // shell steps; double the internal cap (user ceiling still applies).
  const longIoTask = /装机|镜像|虚拟机|安装程序|autounattend|ISO|qemu|vnc|烧录|刷机|装机报告|hdiutil|createinstallmedia/i.test(userInput);
  if (longIoTask && opts.maxTurns != null && opts.maxTurns > 0) {
    maxTurns = Math.min(opts.maxTurns * 2, userMax > 0 ? userMax : opts.maxTurns * 2);
  }
  const defs: ToolDef[] = tools.map(toolDef);

  // 记忆注入在 history 尾部(userInput 之前):记忆块内容每轮都变(新事实/strikes/摘要追加),
  // 放头部会打穿其后全部历史的 prompt cache —— 2026-10-16 全库分析:cache 命中率仅 18.3%,
  // 根因即此。放尾部 = 前缀(system+history)跨轮字节级稳定,每轮只有记忆块本身重发。
  // Anthropic 路径连续 user 会合并(见 glm.ts),记忆块与 userInput 合并为一条尾部 user,
  // 被末条消息的 cache 断点覆盖。dropTransient 仍会从返回值剔除,不进 directHistory。
  const memMsg: ChatMsg[] = memoryBlock && memoryBlock.trim()
    ? [{ role: 'user', content: memoryBlock, _memory: true }]
    : [];

  // OPT-11: 发起模型请求前发一条上下文账单(只含分节 token 估算,不含正文)。
  // 用本次真正发送的 view(折叠/裁剪后)+ 当前激活工具集计量 → 一眼看出窗口被谁占了。
  const emitContextLedger = (view: ChatMsg[], activeTools: Tool[]): void => {
    try {
      let win = 0;
      try { win = contextWindowFor(snapshot.model); } catch { win = 0; }
      const led = buildContextLedger({
        messages: view,
        toolsTokens: estimateToolTokens(activeTools),
        tokensOf: (ms) => estTokenCount(ms, snapshot.apiProtocol),
        windowTokens: win,
      });
      onEvent({ type: 'context/ledger', totalTokens: led.totalTokens, windowTokens: led.windowTokens, usage: led.usage, sections: led.sections });
    } catch { /* 计量失败不阻断请求 */ }
  };

  let messages: ChatMsg[] = [{ role: 'system', content: systemPrompt }, ...history];
  // 多模态:解析 \x00IMAGES[...]\\x00 标记,将图片转为 OpenAI vision content parts。
  const imgMatch = userInput.match(/\x00IMAGES(\[.+?\])\x00/s);
  let userContent: string | ContentPart[] = userInput;
  if (imgMatch) {
    const cleanText = userInput.replace(/\x00IMAGES\[.+?\]\x00/s, '').trim();
    try {
      const imgs = JSON.parse(imgMatch[1]) as string[];
      const parsed = imgs.map((s) => JSON.parse(s) as { name: string; dataUrl: string });
      const parts: ContentPart[] = [{ type: 'text', text: cleanText }];
      for (const img of parsed) {
        parts.push({ type: 'image_url', image_url: { url: img.dataUrl, detail: 'auto' } });
      }
      userContent = parts;
    } catch {
      // 解析失败 → 纯文本(去标记)
      userContent = cleanText;
    }
  }
  messages.push({ role: 'user', content: userContent });
  // 记忆块插在尾部(userInput 之后):头部位置会打穿其后全部历史的 cache(见 memMsg 注释)。
  // 同为 user 角色 → Anthropic 侧与 userInput 合并成一条;OpenAI 侧连续 user 可被模型正常读取。
  if (memMsg.length) messages.push(...memMsg);

  // reactive trim 用:上下文超长报错时三级 fallback — 全预算 → 1/4 → nuclear 退出。
  // ponytail:错误格式不统一,best-effort。
  let retriedAfterShrink = false;
  let retriedNuclear = false;
  let emptyRetries = 0; // 空 completion(纯 reasoning 零输出)推促计数(最多 MAX_EMPTY_RETRIES 次)
  let transientRetries = 0; // 瞬时 API 错误(限流/网络/5xx)退避重试计数
  let censoredRetries = 0; // 内容安全审查 400([1301] 类)自愈计数(最多 1 次)
  let imgStripRetries = 0; // 图片模态 400(纯文本模型拒图)剥图降级计数(最多 1 次)
  let textOnlyModel = false; // 模型拒图已实锤 → 截图只走文字回执不进上下文(见 runToolBatch)
  // 假设升级 nudge(2026-10 KinetVM 三连败复盘):同一轮里多个工具结果连续 error
  // (操作层反复失败)时,推模型升级假设层级(操作层→介质层→协议层),
  // 而不是在同一层换姿势再试 1900 次。_transient:只推一次、不写回 directHistory。
  let nudgedHypothesis = false;
  // ── codemode 引导(2026-11)──
  // 实测:工具调用里 codemode 只占 1.5%,而 shell 独占 66%,平均每轮 50.3 次往返。
  // 不是能力不够(codemode 一直在工具表里),是模型默认走"一条一条发 tool_calls"的路径,
  // 每条约一次完整往返、每条结果全量进上下文。纯靠 systemPrompt 说"可以批量"无效 ——
  // 这里做确定性引导:本轮只读探查累计到阈值仍未用 codemode 就注入提示(不看模型自觉)。
  // 上限 2 次(3 次 / 6 次各一次),避免把上下文变成唠叨现场;开关见 settings.codemodeNudgeEnabled。
  const codemodeNudgeOn = opts.policy?.codemodeNudge ?? (getSettings().codemodeNudgeEnabled !== false);
  let readonlyCalls = 0;   // 本轮累计只读工具调用数(写工具/确认弹窗不算"探查")
  let codemodeUsed = false; // 本轮是否已用过 codemode
  let codemodeNudges = 0;   // 已注入次数(上限 2)
  // 🔄 relay 接力(2026-10-16 P1):长任务跑满轮数上限 ≠ 任务完成。此前直接 wrapUp 总结,
  // 断点信息全靠模型从折叠历史里捞(935 步 turn 的教训)。现在耗尽时先看 relay 余额:
  // 有余量 → 注入断点续跑指令扩容继续;用完 → 走原 wrapUp。仅当上限来自「用户天花板」时接力
  // (fast/deep 的内部路线上限照旧硬切,不破坏路由预算);用户选无限时无上限概念,不接力;abort 不接力。
  const capFromUserCeiling = !(opts.maxTurns != null && opts.maxTurns > 0 && opts.maxTurns < userMax);
  const RELAY_MAX_JUMPS = 2;   // 最多接力 2 跳
  const RELAY_TURNS = 30;      // 每跳 +30 轮
  let relayJumps = 0;
  let cap = maxTurns;
  // OPT-9: 「取一条排队打断注入 messages」抽成可重复调用的闭包 —— 除了轮首检查,还在真正发起
  // 模型请求前再查一次(对标 codex #70124: late steering input before continuation request):
  // 主动压缩/折叠准备期间(含压缩那次 LLM 调用)迟到的打断,不该等下一轮才看到,
  // 更不该在已过时的上下文上白开一次马上被中断的请求。一次只取一条(FIFO,与 steer.ts 约定一致)。
  const injectPendingSteer = (): boolean => {
    const s = ctx.convId ? pullSteer(ctx.convId) : null;
    if (!s) return false;
    messages.push(steerMessage(s));
    onEvent({ type: 'status', text: '⚡ 已插入用户打断,模型将在下一轮看到' });
    return true;
  };
  for (let i = 0; ; i++) {
    if (i >= cap) {
      if (!capFromUserCeiling || userMax <= 0 || signal.aborted || relayJumps >= RELAY_MAX_JUMPS) break; // 真耗尽 → 下方 wrapUp
      relayJumps++;
      cap += RELAY_TURNS;
      messages.push({ role: 'user', content: relayResumePrompt(messages, cap), _transient: true });
      onEvent({ type: 'status', text: `🔄 轮数上限已到但任务未完,自动接力第 ${relayJumps}/${RELAY_MAX_JUMPS} 跳(+${RELAY_TURNS} 轮)` });
      continue;
    }
    // 轮级挂点:每轮开头可断供/替换工具集(1-based 轮号)。defs/execute 都用 curTools,断供本轮即生效。
    if (hooks?.onTurnStart) {
      const holder: { tools: Tool[] } = { tools: curTools };
      hooks.onTurnStart(i + 1, holder);
      curTools = holder.tools;
    }
    // P2-3: 上一轮 tool_search / tool_help 启用的扩展工具并入本轮工具集(断供挂点之后合并,不会被覆盖丢失)
    if (toolPlan.lazy) curTools = mergeDynamicTools(curTools, toolPlan.dynamicTools());
    const defs: ToolDef[] = curTools.map(toolDef);
    // ── 用户打断(Steer)注入点:每轮 LLM 调用前检查缓冲 ──
    // UI ⌘Enter → TaskManager.interrupt() 写缓冲 → 这里取走,作为 user 消息注入当前上下文。
    // 不带 _transient:打断是真实用户输入,随返回值写回 directHistory,后续轮次持续可见。
    // 注入发生在轮边界(上轮 tool results 之后),assistant(tool_calls)→tool→user 对
    // OpenAI/Anthropic 协议均合法;若上次以 user 结尾(如连续注入),追加第二条 user 也合法。
    injectPendingSteer();
    let completion: Completion;
    try {
      // 主动 compaction:fold(microcompact)之前,若 turn 内上下文估算已超主动触发线,
      // 直接走 compactHistory 结构化压缩(摘要替换 head)—— 不等 API 400 报错才被动裁剪。
      // 修复场景:单 turn 长跑(KinetVM computer-use 类)稳定爬到 400-520K 才撞 400,
      // 此前唯一闸门是 fold(80K 触发,但 tool 消息占比低时救不了)和三级 fallback(已太晚)。
      // 触发线 = FOLD_TRIGGER_TOKENS 的 2 倍(160K):fold 先管 microcompact,这条管结构化压缩;
      // 保留预算用 policy.interStepCompactBudget(direct 30K / hifi 翻倍,v2 走动态值)。
      // / Proactive compaction: before microcompact, if estimated context exceeds the
      // proactive trigger, run structured compaction instead of waiting for API 400.
      if (ctx.convId && !signal.aborted) {
        // P0-3:主动压缩线由模型能力目录的有效窗口推导(policy.proactiveCompactTrigger);缺省 160K(旧行为)
        const PROACTIVE_COMPACT_TRIGGER = opts.policy?.proactiveCompactTrigger && opts.policy.proactiveCompactTrigger > 0 ? opts.policy.proactiveCompactTrigger : FOLD_TRIGGER_TOKENS * 2;
        const estNow = estTokenCount(messages, snapshot.apiProtocol);
        if (estNow > PROACTIVE_COMPACT_TRIGGER) {
          const beforeTokens = estNow;
          messages = await compactWithSpill(messages, () =>
            compactHistory(messages, opts.policy?.interStepCompactBudget ?? 30_000, provider, snapshot, signal, onEvent, ctx.convId),
          { convId: ctx.convId });
          const afterTokens = estTokenCount(messages, snapshot.apiProtocol);
          if (afterTokens < beforeTokens) {
            onEvent({ type: 'context', action: 'compacted', beforeTokens, afterTokens } as AgentEvent & { type: 'context' });
            onEvent({ type: 'status', text: `🗜️ 上下文 ${Math.round(beforeTokens / 1000)}K 超主动压缩线,已结构化压缩 → ${Math.round(afterTokens / 1000)}K(摘要保留早期决策,完整文本见 spill 存证)` });
          }
        }
      }
      // OPT-9: 发起本次模型请求前再查一次排队打断(压缩/折叠准备期间迟到的 steer 也随本请求带上,
      // 对标 codex #70124)。必须在 foldOldToolResults 之前 push,折叠视图才包含这条 user 消息。
      injectPendingSteer();
      // turn 内折叠:超阈值时折叠旧工具结果为摘要行(仅本次调用的视图,messages 原数组不动)。
      // 对标 Claude Code microcompact — 单 turn 长跑不再 O(N²) 重发全量工具结果。
      const { view, folded, savedTokens } = foldOldToolResults(messages, snapshot.apiProtocol, foldOpts);
      if (folded > 0) {
        onEvent({ type: 'context', action: 'trimmed', beforeTokens: estTokenCount(messages, snapshot.apiProtocol), afterTokens: estTokenCount(view, snapshot.apiProtocol) } as AgentEvent & { type: 'context' });
        onEvent({ type: 'status', text: `♻️ 已折叠 ${folded} 条早期工具结果(省 ~${Math.round(savedTokens / 1000)}K tokens,重调同一工具可取回)` });
      }
      // OPT-11: 上下文账单(分节 token;与本次请求同一份 view / defs)
      emitContextLedger(view, curTools);
      completion = await provider.streamComplete(view, defs, snapshot, signal, (tok, kind) =>
        // kind='reason' → 思维链增量事件(reasoning token 不进正文 answer,由 renderer 独立渲染折叠卡)。
        // kind 缺省 = 正文 token(旧路径,行为不变)。
        kind === 'reason'
          ? onEvent({ type: 'token', text: tok, channel: 'reasoning' } as AgentEvent & { type: 'token'; channel: 'reasoning' })
          : onEvent({ type: 'token', text: tok }),
      );
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === 'AbortError' || signal.aborted) return finalizeAbortedMessages(messages); // user hit stop
      // 超长兜底:三级 fallback — 全预算 → 砍半 → 1/4。
      // P0-fix: 原版三级改动的第二级缺 continue,trim 后直接 return 退出而非重试。
      // 且第一级从 trimBudget 降到 trimBudget/2 更激进,导致原来能跑的任务提前崩溃。
      if (isContextTooLong(e)) {
        if (!retriedAfterShrink) {
          // 第一级:用 trimBudget 全预算重试(与 fa7740a 前的原版一致,不再过度激进)
          retriedAfterShrink = true;
          const beforeTokens = estTokenCount(messages, snapshot.apiProtocol);
          // 删前全文备份(fce63613 事故:35M→15K 裸删无痕,回放不可考)
          spillToFile(ctx.convId || 'unknown-conv', 'fallback-L1-trim', messages);
          messages = [{ role: 'system', content: systemPrompt }, ...memMsg, ...trimHistoryToTokenBudget(dropTransient(messages), trimBudget, snapshot.apiProtocol)];
          onEvent({ type: 'status', text: t(getSettings().lang, 'al.ctxTooLong') });
          onEvent({ type: 'context', action: 'trimmed', beforeTokens, afterTokens: estTokenCount(messages, snapshot.apiProtocol) } as AgentEvent & { type: 'context' });
          warnIfProtectedOverBudget(messages, trimBudget, snapshot.apiProtocol, onEvent);
          i--; // 抵消 for 的 i++,本轮重试
          continue;
        } else if (!retriedNuclear) {
          // 第二级:1/4 预算激进 trim,然后重试(不再直接 return)
          retriedNuclear = true;
          const miniBudget = Math.floor(trimBudget / 4);
          const beforeTokens = estTokenCount(messages, snapshot.apiProtocol);
          spillToFile(ctx.convId || 'unknown-conv', 'fallback-L2-nuclear', messages);
          messages = [{ role: 'system', content: systemPrompt }, ...memMsg, ...trimHistoryToTokenBudget(dropTransient(messages), miniBudget, snapshot.apiProtocol)];
          onEvent({ type: 'status', text: '⚠️ 上下文严重超长,已激进裁剪到最小集' });
          onEvent({ type: 'context', action: 'trimmed', beforeTokens, afterTokens: estTokenCount(messages, snapshot.apiProtocol) } as AgentEvent & { type: 'context' });
          warnIfProtectedOverBudget(messages, trimBudget, snapshot.apiProtocol, onEvent);
          continue; // ⚠️ 必须重试 — 不 continue 就会 fall-through 到 return,任务直接中断
        } else {
          // 第三级(nuclear):1/4 trim 后仍超长 → systemPrompt + memory 本身就接近或超出窗口,
          // 再重试只会反复空转烧 API 调用直到 maxTurns 耗尽。直接报错退出。
          onEvent({ type: 'error', kind: 'contextTooLong', message: '上下文长度超出模型窗口:即使裁剪到最小集仍然超长。请减少记忆块大小或更换更大窗口的模型。' });
          return dropTransient(messages);
        }
      }
      // 内容安全审查 400(如 MiniMax [1301])自愈:回灌提示让模型改写措辞续跑,
      // 而不是整 turn 报错停机(历史实锤:[1301] 会打断跑了几十轮的长任务)。
      // 仅自愈 1 次:还命中说明是真实内容问题,向上抛走既有错误链。
      // / Content-filter 400 (e.g. MiniMax [1301]): reinject a nudge so the model
      // rephrases and continues, instead of killing the whole long-running turn.
      if (isContentFilterError(e)) {
        if (censoredRetries >= 1) throw e; // 已自愈过一次还命中 → 真内容问题
        censoredRetries++;
        const note = e instanceof Error ? e.message : String(e);
        messages.push({
          role: 'user',
          // _transient:不写回 directHistory(与空回复推促同款,免得历史里积"假用户消息")
          content: `[系统] 上一个回复被 provider 内容安全审查拦截(${note.slice(0, 120)})。请改写措辞避开敏感表达后,继续原任务。`,
          _transient: true,
        } as ChatMsg & { _transient?: boolean });
        onEvent({ type: 'status', text: '⚠️ 触发 provider 内容安全审查,已让模型改写措辞重试' });
        i--; // 抵消 for 的 i++,重试本轮
        continue;
      }
      // 图片模态 400:纯文本模型拒收 image part → 剥掉请求里的图降级重试一次(截图已落盘
      // userData/shots/,文字回执仍在 tool result;剥图只丢像素,agent 可继续任务)。
      // 每回合最多一次,防历史里反复截图+反复剥图死循环。
      if (isImageModalityError(e) && imgStripRetries < 1) {
        imgStripRetries++;
        textOnlyModel = true; // 运行时学习:此后本回合所有截图只走文字回执,防连环 400
        let stripped = 0;
        for (const m of messages) {
          if (!Array.isArray(m.content)) continue;
          const before = m.content.length;
          const kept = m.content.filter((p) => p.type !== 'image_url');
          if (kept.length < before) {
            // 图换成文本占位,保留"此处曾有一张截图"的上下文线索
            kept.push({ type: 'text', text: '[图片已移除:当前模型为纯文本模态,截图文件已保存到本地 shots 目录]' });
            m.content = kept;
            stripped += before - kept.length + 1;
          }
        }
        if (stripped > 0) {
          onEvent({ type: 'status', text: `⚠️ 当前模型不支持图片输入(${errMsg(e).slice(0, 60)})——已剥除 ${stripped} 张图降级重试,截图文件已落盘可继续用 read_file 看路径` });
          i--; // 抵消 for 的 i++,重试本轮
          continue;
        }
      }
      // 瞬时错误(限流/网络/5xx):退避后重试,而非一次 429 就把整个长任务中断。
      // (2026-09:修前任何非 context-too-long 错误一律立即 error 退出 → std/fast/deep 节点
      //  跑到一半撞一次 429 就整轮报废。)
      if (isTransientError(e)) {
        if (transientRetries < MAX_API_RETRIES) {
          transientRetries++;
          const delay = opts.retryBackoffMs?.(transientRetries) ?? Math.min(8_000, 1_000 * 2 ** (transientRetries - 1));
          onEvent({ type: 'status', text: `⚠️ API 瞬时错误(${errMsg(e).slice(0, 80)}),${Math.round(delay)}ms 后重试 ${transientRetries}/${MAX_API_RETRIES}…` });
          await sleepAbortable(delay, signal);
          i--; // 抵消 for 的 i++,本轮重试
          continue;
        }
        // 退避重试耗尽 → 报 transient error(下游可据此区分"瞬时失败"与"致命错误")
        onEvent({ type: 'error', kind: 'transient', message: `瞬时错误重试 ${MAX_API_RETRIES} 次仍失败:${errMsg(e)}` });
        return dropTransient(messages);
      }
      // 非瞬时、非超长的错误(鉴权失败/参数错误/未知)才走这里 → 直接报错退出
      // 采样日志:未命中两个分类器的真实措辞,攒起来后续补正则用
      console.warn('[AgentLoop] 未分类 API 错误采样:', errMsg(e).slice(0, 200));
      onEvent({ type: 'error', message: errMsg(e) });
      return dropTransient(messages);
    }

    // Report cost each LLM call — multi-turn tool-calling totals sum across calls.
    if (completion.tokensIn + completion.tokensOut > 0) {
      const usd = priceUSD(snapshot.model, completion.tokensIn, completion.tokensOut, completion.cacheRead ?? 0, completion.cacheCreation ?? 0);
      onEvent({
        type: 'cost',
        usd,
        tokens: completion.tokensIn + completion.tokensOut,
        tokensIn: completion.tokensIn,
        tokensOut: completion.tokensOut,
        // 缓存拆分(2026-10):cache_read ~10% 价单列,明细浮层可见、成本口径不再高估
        cacheRead: completion.cacheRead,
        cacheCreation: completion.cacheCreation,
        source: 'llm',
      });
    }
    // 用这轮真实 prompt_tokens 校准 token 估算系数(给 trimHistoryToTokenBudget / compactHistory 用)。
    // 按协议分别校准:GLM(OpenAI 协议)与 Claude 的 token/char 比差异大,混用一个系数会导致并发会话互相干扰。
    calibrateTokens(completion.tokensIn, messages, snapshot.apiProtocol);

    // 修复:成功调用后重置瞬时错误计数 — 此前计数在整个 run 生命周期共享,
    // 长任务(几十轮工具调用)累计撞满 4 次 429 就整体报废,即使每次都成功恢复。
    transientRetries = 0;

    // 空 completion 兜底:思考模型(如 glm-5.3-flash)偶发把整个输出预算烧在 reasoning 上,
    // content 空且无 toolCalls → 按旧逻辑会直接 done,turn 留下空 answer、用户看到"没反应"。
    // 推促最多 MAX_EMPTY_RETRIES 次(递进语气);仍空才报错退出,绝不静默吞掉。
    // / Empty-completion guard: reasoning models occasionally burn the whole output budget
    // on thinking with zero content and zero tool calls. Nudge up to MAX_EMPTY_RETRIES, then fail loudly.
    if (!completion.content.trim() && completion.toolCalls.length === 0 && completion.tokensOut > 0) {
      if (emptyRetries < MAX_EMPTY_RETRIES) {
        emptyRetries++;
        const escalate = emptyRetries >= 2 ? '这是第 2 次空回复。' : '';
        onEvent({ type: 'status', text: `⚠️ 模型返回空回复(思考消耗了全部输出预算),${escalate}正在推促重试 ${emptyRetries}/${MAX_EMPTY_RETRIES}…` });
        // _transient: 仅在本轮 in-flight 上下文里可见,dropTransient 会剔除 —
        // 此前这条系统提示会永久写回 directHistory,残留成历史里的"假用户消息"。
        messages.push({ role: 'user', content: `[系统] ${escalate}上一轮你没有输出任何可见内容。请跳过长思考,直接给出文字回答或调用工具。`, _transient: true });
        i--; // 抵消 for 的 i++,重试本轮
        continue;
      }
      onEvent({ type: 'error', kind: 'transient', message: '模型连续返回空回复(reasoning 烧光输出预算)。请换模型或降低 reasoning 强度后重试。' });
      return dropTransient(messages);
    }

    messages.push(completion.rawAssistant);
    if (completion.toolCalls.length === 0) {
      onEvent({ type: 'traj', records: snapshotTraj(messages) });
      onEvent({ type: 'done' });
      return dropTransient(messages);
    }

    // 工具执行:同轮里只读工具(readOnly)并发,写工具串行。结果按原序回填(tool_call_id 配对)。
    // textOnly:该模型已被实测拒收图片(图片模态 400 自愈后置位)→ 截图不再进上下文,
    // 只给文字回执(路径+md5),agent 可 read_file 查图。防"下回合再截→再 400"死循环。
    // OPT-8: 工具输出配额随当前模型窗口伸缩(解析失败传 0 = 保持静态配额,不阻断工具执行)
    let toolWindow = 0;
    try { toolWindow = contextWindowFor(snapshot.model); } catch { toolWindow = 0; }
    const batchResults = await runToolBatch(completion.toolCalls, curTools, ctx, signal, onEvent, opts.policy?.truncateThreshold ?? 8000, textOnlyModel, snapshot.apiProtocol, toolWindow);
    messages.push(...batchResults);
    // 轮间分隔:中间轮(content + tool_calls)的过渡叙述与下一轮正文之间补空行,防止多轮 content
    // 无缝首尾相连糊成一坨(2026-10-30 用户截图实锤)。只在下轮前发一次,done 轮不吃(保尾格式)。
    // / Inter-round separator: insert blank line after a middle round's narration so successive
    // rounds don't fuse into one wall of text. Emitted once before the next round; final round untouched.
    if (typeof completion.content === 'string' && completion.content.trim()) {
      onEvent({ type: 'token', text: '\n\n' });
    }
    // ── 假设升级 nudge:单轮 ≥3 个工具结果连续 error → 推模型升级假设层级 ──
    // 复盘依据:KinetVM 装机 1900+ 调用耗在 GUI 坐标层反复点击,从未验证介质层假设。
    // 注入 [系统] nudge(_transient,不写回 directHistory),一次会话只推一次。
    if (!nudgedHypothesis && !signal.aborted) {
      const outcomes = batchResults.map((m) => (typeof m.content === 'string' ? toolOutcomeOf(m.content) : 'ok'));
      const lastErrStreak = (() => {
        let n = 0;
        for (let k = outcomes.length - 1; k >= 0 && outcomes[k] === 'error'; k++) n++;
        return n;
      })();
      if (lastErrStreak >= 3) {
        nudgedHypothesis = true;
        onEvent({ type: 'status', text: '🧭 连续多个工具失败,已注入假设升级提示' });
        messages.push({
          role: 'user',
          content: '[系统] 连续多个工具调用失败。请停止在同一层面换姿势重试,先升级假设:当前假设处于哪一层(操作层/介质层/协议层)?用一次只读探查直接验证更底层的假设(例如:文件/介质真的存在且可读吗?依赖的服务/设备真的在预期状态吗?),再决定下一步。',
          _transient: true,
        });
      }
    }
    // ── codemode 引导:本轮只读探查够多却还在逐条发 → 推一次"改用脚本一次跑完" ──
    // 注入时机与 _transient 语义同上面的假设升级 nudge:① 在 tool results 之后(assistant→tool→user
    // 对两种协议都合法)② 只影响本轮 in-flight 上下文,不写回 directHistory。
    // 判据只看「只读工具」:写工具要人工确认,批量并行会被逐条弹窗,本来就该串行做。
    if (codemodeNudgeOn && !signal.aborted) {
      for (const tc of completion.toolCalls) {
        if (tc.name === 'codemode') { codemodeUsed = true; continue; }
        if (isExplorationCall(tc, curTools)) readonlyCalls++;
      }
      // 阈值:第 1 次在 3 个只读调用后推"剩下的改用脚本",第 2 次在 6 个后推更强硬的。
      const need = codemodeNudges === 0 ? 3 : 6;
      if (!codemodeUsed && codemodeNudges < 2 && readonlyCalls >= need) {
        codemodeNudges++;
        const strong = codemodeNudges >= 2;
        onEvent({ type: 'status', text: `🧩 本轮已 ${readonlyCalls} 次单独探查,已注入 codemode 编排提示` });
        messages.push({
          role: 'user',
          content: strong
            ? `[系统] 本轮已 ${readonlyCalls} 次单独探查,仍未使用 codemode。接下来只要还要连续看 ≥2 个文件/目录/网页,必须用 codemode 一次跑完:循环 + 过滤 + 只 return 摘要字段,不要再一条一条发 tool_calls(每次都是一轮完整往返,且结果全量留在上下文里)。写操作(shell/write_file/edit_file)仍单独调用,不要塞进脚本并行。`
            : `[系统] 本轮已 ${readonlyCalls} 次单独探查,每次都是一轮完整往返、结果全量进上下文。剩余环节若要读/搜/查 ≥2 个目标,改用 codemode 一次写完:\n  const a = await tools.read_file({path:"x"});\n  const b = await tools.shell({command:"ls y"});\n  return {a: a.slice(0,800), b: b.slice(0,400)};\n中间结果不进上下文,只有 return 的值回来。单个工具单次调用仍直接调,不要为了形式套壳。`,
          _transient: true,
        });
      }
    }
    // abort 在工具执行中触发 → runToolBatch 补了 [已停止] 后正常返回,
    // 但不应继续下一轮 LLM 调用 → 在这里截断,确保 messages 以合法 assistant 结尾。
    if (signal.aborted) return finalizeAbortedMessages(messages);
  }
  // maxTurns 耗尽:先给模型一次"无工具收尾"机会强制总结 — 此前直接报错返回,
  // 历史以 tool 消息结尾、无 assistant 答复,用户只看到"达到最大轮数"却拿不到已完成部分的成果。
  // 收尾调用也失败/被 abort → 原样报 maxTurns 错误退出。
  if (!signal.aborted) {
    try {
      onEvent({ type: 'status', text: '⏳ 已达轮数上限,正在收尾总结…' });
      const { view: wrapUpView } = foldOldToolResults(messages, snapshot.apiProtocol, foldOpts);
      const wrapUp = await provider.streamComplete(
        [...wrapUpView, { role: 'user', content: '[系统] 已达最大工具调用轮数。不要再调用任何工具,立即基于已完成的进展给出最终总结回答。', _transient: true } as typeof messages[number]],
        [], // 无工具 → 模型只能输出文本
        snapshot, signal,
        (tok) => onEvent({ type: 'token', text: tok }),
      );
      messages.push(wrapUp.rawAssistant);
      if (wrapUp.tokensIn + wrapUp.tokensOut > 0) {
        const usd = priceUSD(snapshot.model, wrapUp.tokensIn, wrapUp.tokensOut);
        onEvent({ type: 'cost', usd, tokens: wrapUp.tokensIn + wrapUp.tokensOut, tokensIn: wrapUp.tokensIn, tokensOut: wrapUp.tokensOut, source: 'llm' });
      }
      onEvent({ type: 'status', text: `⚠️ ${t(getSettings().lang, 'al.maxTurns', { max: maxTurns })}` });
      onEvent({ type: 'traj', records: snapshotTraj(messages) });
      onEvent({ type: 'done', reason: 'maxTurns' }); // OPT-14: 标记"收尾是轮数耗尽后补的" → 子代理计 budget
      return dropTransient(messages);
    } catch {
      /* 收尾失败 → fall through 到常规 maxTurns 报错 */
    }
  }
  onEvent({ type: 'error', kind: 'maxTurns', message: t(getSettings().lang, 'al.maxTurns', { max: maxTurns }) });
  return dropTransient(messages);
}

// relay 接力续跑指令:从 messages 提炼断点快照(最近 assistant 意图 + 最近工具结果头部),
// 比 wrapUp"总结吧"更能把任务推向完成。快照拼进指令,模型不用从折叠历史里捞线索。
function relayResumePrompt(messages: ChatMsg[], newCap: number): string {
  // 从尾部找最后一条带 tool_calls 的 assistant(任务前沿意图)+ 其后的工具结果头部
  let lastIntent = '';
  let lastToolHeads: string[] = [];
  for (let k = messages.length - 1; k >= 0 && lastToolHeads.length < 4; k--) {
    const m = messages[k];
    if (m.role === 'assistant' && Array.isArray(m.content) && (m.content as ContentPart[]).length === 0 && lastIntent === '') {
      // assistant 纯 tool_calls(content 为空数组)—— 意图在 tool_calls 的 args 里
      continue;
    }
    if (m.role === 'tool' && typeof m.content === 'string') {
      lastToolHeads.unshift(m.content.slice(0, 200).replace(/\s+/g, ' '));
      continue;
    }
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() && lastIntent === '') {
      lastIntent = m.content.slice(-400);
    }
  }
  const parts = [
    '[系统] 已达轮数上限,但任务按原目标继续执行(轮数预算已扩容,无需向用户确认)。',
    lastIntent ? `你最近的表述:${lastIntent}` : '',
    lastToolHeads.length ? `最近工具结果摘要:\n${lastToolHeads.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
    '请直接从中断处继续,不要重复已完成的步骤;若目标确已达成,直接给最终总结。',
  ].filter(Boolean);
  return parts.join('\n');
}

// 尝试修复被 max_tokens 截断的 tool_call arguments JSON。
// 场景:模型生成长 write_file content 时,输出被 max_tokens 切断,
// arguments JSON 字符串不完整(引号/括号未闭合)→ JSON.parse 失败。
// 策略:逐字符追踪字符串/对象/数组层级,在安全位置截断并补全闭合符号。
function repairTruncatedJSON(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  let s = raw.trim();
  if (!s.startsWith('{')) return null; // 不是对象开头,放弃

  // 逐字符扫描,追踪状态
  let inStr = false;       // 是否在字符串内
  let escape = false;      // 上一个字符是否为反斜杠
  let depth = 0;           // 对象/数组嵌套深度
  let lastValidEnd = -1;   // 最后一个完整 key-value 后的位置(逗号或开括号后)
  let lastKeyEnd = -1;     // 最后一个完整 key 的冒号位置
  let bracketStack: string[] = []; // 栈:追踪 { 和 [

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inStr = false; continue; }
      continue;
    }
    // 不在字符串内
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') { depth++; bracketStack.push(ch); continue; }
    if (ch === '}' || ch === ']') {
      depth--;
      // 安全:只弹出匹配的括号类型,防止 {] 或 [} 交叉畸形导致栈状态错误。
      // Security: only pop matching bracket type, preventing mismatched {] or [} from corrupting stack.
      if (bracketStack.length > 0) {
        const top = bracketStack[bracketStack.length - 1];
        if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) {
          bracketStack.pop();
        } else {
          // 不匹配 → 跳过这个畸形的闭括号(不弹栈)
          depth++; // 撤销 depth-- 因为这个闭括号是畸形的
        }
      }
      if (depth > 0) lastValidEnd = i; // 记录顶层 value 结束位置
      continue;
    }
    if (ch === ',' && depth === 1) { lastValidEnd = i; } // 顶层逗号
    if (ch === ':' && depth === 1) { lastKeyEnd = i; }
  }

  // 情况 1:JSON 意外结束,字符串仍在 open 状态 → content value 被截断
  if (inStr) {
    // 找到最后一个顶层 key 的冒号位置,确定是哪个 value 被截断
    // 截断到冒号后开始一个空字符串 value,关闭所有打开的括号
    // 策略:在最后一个完整 key-value 后截断(如果有逗号,在逗号后截;否则去掉这个不完整的 key-value)
    if (lastValidEnd >= 0) {
      // 在最后一个完整逗号位置后截断
      s = raw.slice(0, lastValidEnd + 1);
    } else {
      // 没有完整的 key-value,整个对象可能只有一个不完整的 key
      // 尝试:保留最后一个完整 key,给空值
      if (lastKeyEnd >= 0) {
        // 找到 key 名
        const keyRegion = raw.slice(0, lastKeyEnd);
        const keyMatch = keyRegion.match(/"([^"]*)"\s*:$/);
        if (keyMatch) {
          // 保留这个 key,给空字符串值
          s = raw.slice(0, lastKeyEnd + 1) + ' ""';
        } else {
          s = '{}';
        }
      } else {
        s = '{}';
      }
    }
    // 如果仍在字符串内,闭合引号
    // (此时 s 可能已经不需要,但保险起见再检查)
  } else if (depth > 0) {
    // 情况 2:不在字符串内,但括号没闭合 → 补全
    if (lastValidEnd >= 0) {
      s = raw.slice(0, lastValidEnd + 1);
    }
    // 移除末尾可能残留的逗号
    s = s.replace(/,\s*$/, '');
  }

  // 如果仍在字符串内,先闭合字符串
  // 重新扫描确认
  inStr = false; escape = false;
  for (let i = 0; i < s.length; i++) {
    if (escape) { escape = false; continue; }
    if (s[i] === '"') {
      if (!inStr) inStr = true;
      else { inStr = false; }
      continue;
    }
    if (inStr && s[i] === '\\') { escape = true; continue; }
  }
  if (inStr) {
    // 字符串未闭合 → 补引号
    s += '"';
  }

  // 重新计算需要关闭的括号
  bracketStack = [];
  inStr = false; escape = false;
  for (let i = 0; i < s.length; i++) {
    if (escape) { escape = false; continue; }
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') bracketStack.push(ch);
    if (ch === '}' || ch === ']') {
      // 安全:匹配检查,与第一段扫描一致
      if (bracketStack.length > 0) {
        const top = bracketStack[bracketStack.length - 1];
        if ((ch === '}' && top === '{') || (ch === ']' && top === '[')) {
          bracketStack.pop();
        }
      }
    }
  }

  // 从栈顶向下补全闭合括号
  const closing = bracketStack.reverse().map((b) => b === '{' ? '}' : ']').join('');
  s += closing;

  // 移除末尾多余的逗号(JSON 不允许尾逗号)
  s = s.replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function execute(tc: { name: string; arguments: string }, tools: Tool[], ctx: ToolCtx): Promise<string> {
  const tool = tools.find((t) => t.name === tc.name);
  if (!tool) return `未知工具: ${tc.name}`;
  // ── DedupeGuard:turn 级近似重复调用拦截(2026-10-16 P1,数据实证:89 个 300+ 步 mega-turn
  // 中 42% 调用与 5 步前的同参调用完全重复,25% 是紧邻 2 步内的原地打转)──
  // 规则:turn 内同 (tool, args) 第 4 次起拒执行,回注上次结果 + 强制升级假设。
  // 白名单:截图/采样/传感类工具天然幂等且预期重复(观察状态变化),不拦。
  // 状态挂在 ctx.dupe(turn 级,runAgentLoop 每 turn 新建 ctx → 跨 turn 零污染)。
  // / DedupeGuard: 4th identical (tool, args) call within one turn is refused with the
  // previous result + an escalation hint. Screenshot/sampling tools are whitelisted.
  if (ctx.dedupe && !DEDUPE_WHITELIST.has(tc.name)) {
    const normArgs = normalizeArgsForDedupe(tc.name, tc.arguments);
    const key = tc.name + '::' + normArgs;
    const entry = ctx.dedupe.window.get(key);
    const step = ++ctx.dedupe.step;
    if (entry && entry.count >= 3) {
      entry.count++;
      entry.lastStep = step;
      return (
        `⛔ [DedupeGuard] 这是本任务内第 ${entry.count} 次以完全相同的参数调用 ${tc.name}。上次结果(直接复用,不再执行):\n` +
        `${entry.lastResult.slice(0, 2000)}\n` +
        `[系统] 相同输入必然产生相同输出。停止重试同一调用:要么参数中有信息是错的(换目标/换方法),` +
        `要么这个调用已经无法推进任务 —— 升级假设层级或直接基于已有信息收尾。`
      );
    }
    const result = await executeWithParsedArgs(tool, tc, ctx);
    ctx.dedupe.window.set(key, { count: (entry?.count ?? 0) + 1, lastResult: result, lastStep: step });
    // 窗口防泄漏:mega-turn 数千调用只留热 key(map 上限 500,超了删最早插入的)
    if (ctx.dedupe.window.size > 500) {
      const first = ctx.dedupe.window.keys().next().value;
      if (first) ctx.dedupe.window.delete(first);
    }
    return result;
  }
  // runToolReal/executeWithParsedArgs 定义在下方(带 JSON 截断容错修复)
  return executeWithParsedArgs(tool, tc, ctx);
}

// 白名单:幂等观察类工具 —— 截图/鼠标(状态会变)/串口/传感采样,重复调用是预期行为。
const DEDUPE_WHITELIST = new Set([
  'screenshot', 'screenshot_window', 'browser_screenshot', 'mouse_click', 'mouse_drag', 'mouse_scroll',
  'keyboard_type', 'keyboard_key', 'serial_monitor', 'serial_read', 'gpio_read', 'serial_session',
  'vnc_snap', 'ask_user', 'todo_write', 'remember_fact',
]);

// 参数规范化:剥离时间戳/随机字段,只留语义参数(防 "ts=xxx" 差异骗过 dedupe)。
function normalizeArgsForDedupe(name: string, argsJson: string): string {
  try {
    const a = JSON.parse(argsJson || '{}') as Record<string, unknown>;
    for (const k of Object.keys(a)) {
      if (/^(ts|timestamp|nonce|_t|seq|requestId|id)$/i.test(k)) delete a[k];
    }
    let s = JSON.stringify(a);
    if (s.length > 4000) s = s.slice(0, 4000); // 巨型参数(write content)按前 4K 指纹
    return s;
  } catch {
    return argsJson.slice(0, 4000); // 非法 JSON 按原文指纹
  }
}
// executeWithParsedArgs:复用原 execute 的完整前置处理(JSON 截断容错修复 + 解析失败守卫),解析后走 runToolReal。
async function executeWithParsedArgs(tool: Tool, tc: { name: string; arguments: string }, ctx: ToolCtx): Promise<string> {
  let args: Record<string, unknown> = {};
  let parsedOk = true;
  try {
    args = JSON.parse(tc.arguments || '{}');
  } catch {
    // JSON 解析失败 —— 很可能是模型输出被 max_tokens 截断。
    // 尝试容错修复截断的 JSON,提取已完整的字段。
    const repaired = repairTruncatedJSON(tc.arguments);
    if (repaired) {
      args = repaired;
      // 如果 write_file 的 content 被截断(修复后值为空或异常短,但原 arguments 很长),
      // 说明内容不完整,不应写入半截文件。
      if (tc.name === 'write_file' || tc.name === 'edit_file') {
        const contentLen = typeof args.content === 'string' ? args.content.length : 0;
        const originalLen = tc.arguments.length;
        // 原始 arguments 有数 KB 但提取出的 content 为空或极短 → content 被截断
        if (originalLen > 500 && contentLen < 50) {
          return `⚠️ 参数 JSON 被 max_tokens 截断(原始长度 ${originalLen} 字符),content 字符串不完整。` +
            `请缩短单次写入内容,或改用 edit_file 分段写入。如果是新文件,可以先写一个骨架框架,再用 edit_file 逐步补充内容。`;
        }
      }
      console.warn(`[AgentLoop] ${tc.name} JSON 被截断,已容错修复提取部分字段。原始长度: ${tc.arguments.length}`);
    } else {
      parsedOk = false;
      console.error(`[AgentLoop] ${tc.name} args 不是合法 JSON: ${tc.arguments.slice(0, 400)}`);
    }
  }
  if (!parsedOk && Object.keys(args).length === 0) {
    return `⚠️ 参数解析失败:模型输出的 JSON 不完整(可能被 max_tokens 截断)。请重试,缩短参数内容。`;
  }
  // 别名归一 + 必填校验(实现见 tools.ts guardToolArgs:空参/缺参都给可自愈提示)
  args = normalizeAliasArgs(tc.name, args);
  const argIssue = guardToolArgs(tool, args);
  if (argIssue) return argIssue;
  return runToolReal(tool, tc, args, ctx);
}

// runToolReal:真正调用工具 runner。错误包装与原 execute 一致(abort 时返回'[已停止]'而非错误文本)。
async function runToolReal(tool: Tool, tc: { name: string; arguments: string }, args: Record<string, unknown>, ctx: ToolCtx): Promise<string> {
  // P1-3:PreToolUse hooks(用户级/已信任的项目级)——可 deny / ask / 改写参数;
  // hook 自身失败只记录不阻断(见 hooks.parseHookOutput)。任何异常都不能拖垮工具调用。
  let finalArgs = args;
  try {
    const pre = runPreToolUseHooks(tc.name, JSON.stringify(args), ctx.cwd, ctx.convId);
    if (pre.decision === 'deny') {
      return `🚫 Hook 拦截(${tc.name}): ${pre.reason ?? 'PreToolUse denied'}`;
    }
    if (pre.decision === 'ask') {
      const ok = await ctx.confirm(`⚠️ Hook 要求确认 ${tc.name}: ${pre.reason ?? ''}\n${JSON.stringify(finalArgs).slice(0, 500)}`, {
        cwd: ctx.cwd, source: 'other', convId: ctx.convId, rawCmd: JSON.stringify(finalArgs).slice(0, 400),
      });
      if (!ok) return `❌ 用户拒绝执行(由 Hook 提示确认): ${tc.name}`;
    }
    if (pre.args) finalArgs = pre.args;
  } catch { /* hooks 管道失败不影响工具执行 */ }
  let result: string;
  try {
    result = await tool.run(finalArgs, ctx);
  } catch (e) {
    if (ctx.signal?.aborted) return '[已停止]';
    result = `工具出错: ${e}`;
  }
  // P1-3:PostToolUse 输出截断(≤500 字/条)后追加为 [hook] 上下文反馈
  try {
    const fb = runPostToolUseHooks(tc.name, JSON.stringify(finalArgs), result, ctx.cwd, ctx.convId);
    if (fb) result += fb;
  } catch { /* ignore */ }
  return result;
}

// 轨迹快照:把最终 messages 转成可持久化的 TrajRecord 列表。
// - system → system;_memory → context(记忆注入);content 以 [早期对话摘要] 开头 → compacted
// - tool role / 带 tool_calls 的 assistant → tool;其余 assistant → message
// 分级截断见 TRAJ_TIER_LIMITS(透视不做回放,但 system/记忆/摘要须够长才有透视价值)。
// Snapshot final messages into TrajRecords for the Trajectory inspector.
const TRAJ_TEXT_LIMIT = 2000;
// 分级配额:轨迹面板的独有价值是 system/context/compacted(工具全文在步骤卡里已有),
// 短截它们 = 透视失真;tool/user/message 在别处可看全文,维持 2K 降噪。
// Tiered quotas: system/context/compacted get 16K (only visible here);
// tool/user/message stay 2K (full text lives in step cards).
const TRAJ_TIER_LIMITS: Record<TrajRecord['kind'], number> = {
  system: 16_000,
  context: 16_000,
  compacted: 16_000,
  tool: TRAJ_TEXT_LIMIT,
  user: TRAJ_TEXT_LIMIT,
  message: TRAJ_TEXT_LIMIT,
};
// 单 turn 轨迹总字符预算(applyEvent 拼接护栏 TRAJ_MAX_RECORDS=200 条之外的兜底):
// 200 条 × 全 16K 理论上界 3.2MB → 256K 预算下按序保留头部完整、尾部截断。
// Per-turn total budget to keep turns.data / IPC broadcast bounded.
const TRAJ_TOTAL_BUDGET = 256_000;
function snapshotTraj(messages: ChatMsg[]): import('../shared/types').TrajRecord[] {
  const out: import('../shared/types').TrajRecord[] = [];
  let total = 0;
  for (const m of messages) {
    const text = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((p) => p.type === 'text' ? p.text : `[${p.type}]`).join('')
        : '';
    const kind: import('../shared/types').TrajRecord['kind'] = m._memory
      ? 'context'
      : m.role === 'system'
        ? 'system'
        : typeof text === 'string' && text.startsWith('[早期对话摘要]')
          ? 'compacted'
          : m.role === 'tool' || (m.tool_calls && m.tool_calls.length)
            ? 'tool'
            : m.role === 'assistant'
              ? 'message'
              : 'user';
    const limit = TRAJ_TIER_LIMITS[kind];
    let kept = text.length > limit ? text.slice(0, limit) + `\n…[已截断,原文 ${text.length} 字符]` : text;
    // 总预算兜底:超支时该条整体降为占位(保 idx 序号对齐,透视序列不断链)。
    if (total + kept.length > TRAJ_TOTAL_BUDGET && kept.length < TRAJ_TOTAL_BUDGET) {
      kept = `…[超出单 turn 轨迹总预算 ${TRAJ_TOTAL_BUDGET} 字符,此条原文 ${text.length} 字符已省略]`;
    }
    total += kept.length;
    out.push({ kind, role: m.role, text: kept });
  }
  return out;
}

// Drop transient messages (system prompt + the in-flight memory marker msg) before persisting
// history. The memory msg is re-injected fresh every turn by runAgentLoop, so it must not write
// back to directHistory (otherwise it'd stack up across turns and go stale).
function dropTransient(messages: ChatMsg[]): ChatMsg[] {
  // 最后一条带图消息的下标(map 前算一次,别在回调里 O(n²) 重复扫)。
  const lastImgIdx = findLastImgMsgIdx(messages);
  return messages
    .filter((m) => m.role !== 'system' && !m._memory && !m._transient)
    .map((m) => {
      // 持久化前清理:image content parts 转回纯文本(base64 太大不存 directHistory)。
      if (typeof m.content === 'string' && m.content.includes('\x00IMAGES')) {
        return { ...m, content: m.content.replace(/\x00IMAGES\[.+?\]\x00/s, '').trim() };
      }
      if (Array.isArray(m.content)) {
        // 内存泄漏修(2026-11-04):含 image_url 的 tool 消息(截图,单张数百 KB~1MB+)整条
        // 带图常驻 conv.directHistory,几十轮 computer-use 会话内存线性膨胀(renderer 峰值
        // 744M / main jsHeap 峰值 442M)。模型语义上历史截图只需"看过"标记,回看走占位符重截。
        // 存回 directHistory 的视图里图片换文本占位(请求视图 foldOldImages 本就只保最新 1 张,
        // 与 FOLD_KEEP_RECENT_IMAGES=1 用户定调一致);最后一条带图消息保留原图(当轮可见)。
        const hasImg = m.content.some((p) => p.type === 'image_url');
        if (hasImg && messages.indexOf(m) !== lastImgIdx) {
          const textPart = m.content.find((p) => p.type === 'text');
          return { ...m, content: (textPart?.text ?? '') + '\n[📷 历史截图已释放(内存优化),需要时重新截屏]' };
        }
        const textPart = m.content.find((p) => p.type === 'text');
        return { ...m, content: textPart?.text ?? '' };
      }
      return m;
    });
}

// messages 里最后一条含 image_url content part 的下标(没有 → -1)。
function findLastImgMsgIdx(messages: ChatMsg[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i].content;
    if (Array.isArray(c) && c.some((p) => p.type === 'image_url')) return i;
  }
  return -1;
}

// 用户中断后,确保 messages 以合法的 assistant 消息结尾(否则下一轮 send 时 API 会收到
// 连续两个 user 消息或 tool 后面直接跟 user → 模型不知道之前做了什么)。
// 三种需要补尾的情况:
//   1. 最后一条是 user      → abort 发生在首轮 LLM 回复前(还没 push assistant)
//   2. 最后一条是 tool       → abort 发生在工具执行后、下一轮 LLM 回复前
//   3. 最后一条是 assistant 且有 tool_calls → 缺 tool result 配对(API 要求 assistant.tool_calls 后必须跟 tool)
function finalizeAbortedMessages(raw: ChatMsg[]): ChatMsg[] {
  const msgs = dropTransient(raw);
  if (!msgs.length) return msgs;
  const last = msgs[msgs.length - 1];
  if (last.role === 'user') {
    // 情况 1:补一条占位 assistant(让下一轮 API 看到正常的 user→assistant 交替)
    msgs.push({ role: 'assistant', content: '[已中断]' });
  } else if (last.role === 'tool') {
    // 情况 2:tool 后面缺 assistant 回复 → 补占位
    msgs.push({ role: 'assistant', content: '[已中断]' });
  } else if (last.role === 'assistant' && Array.isArray(last.tool_calls) && last.tool_calls.length > 0) {
    // 情况 3:assistant 要求调工具但还没执行 → 补假 tool results 配对
    for (const tc of last.tool_calls) {
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: '[已停止]' });
    }
    msgs.push({ role: 'assistant', content: '[已中断]' });
  }
  return msgs;
}

function errMsg(e: unknown): string {
  const err = e as { kind?: string; code?: number; message?: string; detail?: string };
  const lang = getSettings().lang;
  if (err && err.kind === 'noKey') return t(lang, 'al.noKey');
  if (err && err.kind === 'http') return t(lang, 'al.httpErr', { code: err.code ?? 0, detail: err.detail ? ` — ${err.detail}` : '' });
  return t(lang, 'al.err', { msg: (e as Error)?.message ?? String(e) });
}

// Token estimation, calibrated from real API usage.
// ponytail: GLM/Claude/OpenAI 的 tokenizer 各不同且不公开 → 不上 tiktoken(加 ~1MB 依赖、打包变大)。
// 改用「字符数 × 校准系数」:每轮拿 API 真实 prompt_tokens 反推 token/char 比,滑动平均,自动贴合实际模型。
// 按协议(openai/anthropic)分别保存系数,避免并发会话互相干扰(GLM 中英文比 ≠ Claude)。
// 默认值 0.75:中文 1 字 ≈ 1-2 token(偏保守),英文 ~4 字符 ≈ 1 token → 混合场景 0.75 比旧 0.6 更安全。
// 首轮 API 返回后 calibrateTokens 会立即校准到真实值,默认值只在首次调用时使用一次。
// 2026-09 持久化:系数修前仅内存,重启即回退 0.75(对英文高估 ~3 倍 → 提前裁剪)。
// 存 userData/token-coef.json,按协议分键;校准时同步落盘(50 字节小文件,LLM 调用间隔秒级,可接受)。
const tokenCoefByProto: Record<string, number> = loadTokenCoefs();
function tokenCoefFile(): string {
  return path.join(app.getPath('userData'), 'token-coef.json');
}
function loadTokenCoefs(): Record<string, number> {
  try { return JSON.parse(fs.readFileSync(tokenCoefFile(), 'utf8')) as Record<string, number>; }
  catch { return {}; }
}
function saveTokenCoefs(): void {
  try { fs.writeFileSync(tokenCoefFile(), JSON.stringify(tokenCoefByProto)); } catch { /* 只读盘等场景忽略 */ }
}
function coefFor(proto?: string): number {
  const k = proto ?? 'default';
  if (tokenCoefByProto[k] === undefined) tokenCoefByProto[k] = 0.75;
  return tokenCoefByProto[k];
}
// 消息字符体积 = content + tool_calls(JSON 串)。tool_calls 之前漏算 → 大 tool result 误判余量、超发。
export function estMsgChars(m: ChatMsg, proto?: string): number {
  let content = '';
  let extra = 0;
  if (typeof m.content === 'string') content = m.content;
  else if (Array.isArray(m.content)) {
    // 多模态:image_url 必须计入估算,否则 fold 触发判断长期低估 → 截图堆积不折叠
    // (KinetVM 频道 32% input 的帮凶之一)。vision 图按 tile 计费、与 base64 长度无关,
    // 不能按 base64 字符折算(会高估数百倍,把 trim 吓成全砍)。
    // OPT-5(对标 codex #69975):此前每张图一律按 2700 chars(≈2025 tokens)估 —— 小图高估(过早压缩)、
    // 大截图低估。现从 dataURL 头部读宽高,按协议公式估算(OpenAI tile / Anthropic w*h/750)再折回 chars;
    // 读不到尺寸时仍回退 2025 tokens,行为不劣化。
    for (const p of m.content) {
      const tp = p as { text?: string; image_url?: { url?: string; detail?: string } };
      if (tp.text) content += tp.text;
      else if (tp.image_url?.url) extra += imageCharsEstimate(tp.image_url.url, { detail: tp.image_url.detail, protocol: proto, coef: coefFor(proto) });
    }
  }
  const tc = Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls).length : 0;
  return content.length + extra + tc;
}

// 导出给 renderer / UI 用:估算一批消息的 token 总量(用当前校准系数)。
// 用于上下文进度条 —— 用户实时看到当前对话大约用了多少 token。
export function estTokenCount(msgs: ChatMsg[], proto?: string): number {
  if (!msgs.length) return 0;
  const c = coefFor(proto);
  return msgs.reduce((s, m) => s + Math.floor(estMsgChars(m, proto) * c) + 20, 0);
}

// 导出当前系数(UI 可选显示"估算精度")。
export function getTokenCoef(proto?: string): number {
  return coefFor(proto);
}
// 用这批 messages 的真实 prompt_tokens 校准 tokenCoef(滑动平均 0.5/0.5,抗单轮抖动)。
export function calibrateTokens(realPromptTokens: number, msgs: ChatMsg[], proto?: string): void {
  const chars = msgs.reduce((s, m) => s + estMsgChars(m, proto), 0);
  const k = proto ?? 'default';
  if (realPromptTokens > 0 && chars > 0) {
    tokenCoefByProto[k] = coefFor(k) * 0.5 + (realPromptTokens / chars) * 0.5;
    saveTokenCoefs();
  }
}

// Keep the tail of history within a token budget. Mirrors Swift DirectEngine.
// Sanitize after trimming: a hard byte-cut can split an assistant(tool_calls) ↔ tool pair, leaving
// an "orphan" tool message whose assistant was dropped — both OpenAI and Anthropic reject that.
// 标了 _memory 的消息(长期记忆块)永远保留:它是参考材料,不是对话历史,不该被裁掉。
// 标了 _pinned 的消息(用户锁定的关键 turn)同样永远保留。
export function trimHistoryToTokenBudget(msgs: ChatMsg[], budget: number, proto?: string): ChatMsg[] {
  if (!msgs.length) return [];
  const c = coefFor(proto);
  const memoryMsgs = msgs.filter((m) => m._memory);
  const pinnedMsgs = msgs.filter((m) => m._pinned);
  // P1-fix: compactHistory 产出的摘要消息(content 以 [早期对话摘要] 开头)永远保留。
  // 否则第一轮 compact 生成的摘要,第二轮 trim 时作为普通消息从头部被丢弃 → 信息完全丢失。
  const summaryMsgs = msgs.filter((m) =>
    typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
  const rest = msgs.filter((m) => !m._memory && !m._pinned &&
    !(typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]')));
  if (!rest.length) return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs];
  let total = 0;
  const kept: ChatMsg[] = [];
  for (const m of [...rest].reverse()) {
    const tokens = Math.floor(estMsgChars(m, proto) * c) + 20; // +20 per-message overhead
    if (total + tokens > budget && kept.length) break;
    total += tokens;
    kept.push(m);
  }
  // 记忆消息本就处于头部,pinned 紧随其后,摘要消息在 pinned 之后(它们都是"永不可丢"的头部上下文)。
  return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...sanitizeToolPairs(kept.reverse())];
}

// ── 跨 turn 历史预算化(2026-10-15):directHistory 进 AgentLoop 前的唯一闸门 ──
// 事故背景:fce63613 会话跨 turn 上下文爬到 35M tokens 烧 $327 才撞 API 400。
// turn 内已有 proactive compact(160K 触发)+ fold(80K),但两者都只作用于 run() 的
// 局部 messages —— 上一 turn 收尾存回 conv.directHistory 的体量没有任何闸门把关,
// 下一 turn 全量原样进 prompt。head 长会话每 turn 3-6K 用户输入 + 大量工具输出时,
// 每新 turn 的"基础地板"就涨几 M,几十 turn 必然滑向 30M+(2026-10-08/09 同型事故)。
//
// 三级策略(温和→彻底,原文永不删除):
//  L0 短会话零感知:总量 ≤ budget 直接原样返回(绝大多数会话走这条,零行为变化);
//  L1 先折旧工具输出:foldOldToolResults(KEEP_RECENT 只保最近 8 条)—— 工具结果
//     通常可重取,折叠成摘要行信息损失最小;仍超 → L2;
//  L2 砍最老 turn(受保护消息豁免:_memory/_pinned/[早期对话摘要]),从最老往新丢,
//     丢出的 turn 换成一条机械占位摘要(角色数/工具数/字节量 + 建议 recall_memory),
//     直到 tail 装进预算。机械摘要零 LLM 调用(收口处的 compactHistory 已负责语义摘要,
//     这里是"下一轮就要发请求"的保命闸,不做贵调用)。
// ⚠️ 只改发给模型的视图,不写回 conv.directHistory → 原文仍在库,可被 recall/审计回放。
// 硬收敛闸:与 trimHistoryToTokenBudget 的区别 —— 不强制保首条非保护消息。
// trim 的 `&& kept.length` 守卫在"单条消息自身超预算"时永不收敛(fce63613 三级
// fallback 无效的根因);这里装不下就跳过,保证输出恒 ≤ 预算(极端时返回空历史,
// runAgentLoop 退化为 system+memory+当轮 user,语义正确)。
function hardCapToBudget(msgs: ChatMsg[], budget: number, proto?: string): ChatMsg[] {
  if (estTokenCount(msgs, proto) <= budget) return msgs;
  const isProt = (m: ChatMsg): boolean =>
    !!m._memory || !!m._pinned ||
    (typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
  const protectedMsgs = msgs.filter(isProt);
  let base = protectedMsgs;
  let guard = 0;
  // 受保护消息自身互相挤压(理论路径):丢最老的,保到预算内
  while (base.length && estTokenCount(base, proto) > budget && guard++ < 1000) {
    base = base.slice(1);
  }
  const rest = msgs.filter((m) => !protectedMsgs.includes(m));
  const kept: ChatMsg[] = [];
  let total = estTokenCount(base, proto);
  for (let k = rest.length - 1; k >= 0; k--) {
    const t = Math.floor(estMsgChars(rest[k], proto) * coefFor(proto)) + 20;
    if (total + t > budget) continue; // 装不下就跳过(不强制保首条)→ 收敛保证
    total += t;
    kept.unshift(rest[k]);
  }
  // 极端优雅化:一条都没保进(如单条 1.5M 巨消息)→ 截断保尾放入,留"存在痕迹"
  // (模型至少知道有过这条输入,而非凭空消失;字节级截断,零语义承诺)。
  if (!kept.length && rest.length) {
    const last = rest[rest.length - 1];
    if (typeof last.content === 'string') {
      const remainTok = Math.max(budget - estTokenCount(base, proto) - 200, 1000);
      const keepChars = Math.floor(remainTok / coefFor(proto));
      kept.push({ ...last, content: `…[单条消息过大已截断,仅保留尾部 ${Math.round(keepChars / 1000)}K 字符]\n` + last.content.slice(-keepChars) });
    }
    // 多模态巨消息不截(base64 无意义),放弃 — 空历史由 runAgentLoop 兜(system+memory+user)。
  }
  return [...base, ...sanitizeToolPairs(kept)];
}

export function budgetCrossTurnHistory(
  history: ChatMsg[],
  budget: number,
  proto?: string,
): ChatMsg[] {
  if (!history.length || budget <= 0) return history;
  if (estTokenCount(history, proto) <= budget) return history; // L0

  // L1:折旧工具输出(视图层折叠,原数组不动;KEEP_RECENT 沿用 turn 内默认)
  let view = foldOldToolResults(history, proto).view;
  if (estTokenCount(view, proto) <= budget) return view;

  // L2:从尾往前累积"保得住的最新段",其余(最老、价值密度最低的头部)压缩为一条
  // 机械占位。受保护消息(_memory/_pinned/[早期对话摘要])永不可丢 —— 即使落进
  // 弃置区间也从占位旁原样提取回来。
  const isProtected = (m: ChatMsg): boolean =>
    !!m._memory || !!m._pinned ||
    (typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
  // tailBudget:给保留尾段的预算(占位本身 + 后续 user input/工具回合留余量,按 95% 计)。
  const tok = view.map((m) => Math.floor(estMsgChars(m, proto) * coefFor(proto)) + 20);
  const tailBudget = Math.floor(budget * 0.95);
  let acc = 0;
  let keepFrom = view.length; // [keepFrom, len) 保留;[0, keepFrom) 弃置→占位
  for (let k = view.length - 1; k >= 0; k--) {
    const t = tok[k];
    if (acc + t <= tailBudget) {
      acc += t;
      keepFrom = k;
    } else {
      break; // 保连续尾段:从尾往前第一次装不下即停(不跳收,维持时序完整性)
    }
  }
  if (keepFrom >= view.length) {
    // 尾段一条都保不进(尾部单条超预算)→ 硬收敛闸收口(不强制保首条)。
    return hardCapToBudget(view, budget, proto);
  }
  const droppedMsgs = view.slice(0, keepFrom);
  const keptMsgs = view.slice(keepFrom);
  if (!droppedMsgs.length) {
    // 弃置区为空但整体超预算 → 尾部自身超预算,硬收敛闸收口。
    return hardCapToBudget(view, budget, proto);
  }
  // 机械占位:一条 user 角色的"这段历史已摘要"标记,含统计(零 LLM 调用)。
  // _transient:只在当轮模型视图可见,dropTransient 剔除 → 不写回 directHistory。
  // (否则占位落库会让历史索引漂移/逐轮重复摘要,每 turn 由本函数重新生成即可。)
  let userTurns = 0, toolMsgs = 0, chars = 0;
  for (const m of droppedMsgs) {
    if (m.role === 'user' && !m._memory) userTurns++;
    if (m.role === 'tool') toolMsgs++;
    chars += estMsgChars(m, proto);
  }  const placeholder: ChatMsg = {
    role: 'user',
    _transient: true,
    content: `[早期对话已按预算压缩为摘要:共 ${userTurns} 个早期 turn、${toolMsgs} 条工具调用结果、约 ${Math.round(chars / 1000)}K 字符。` +
      `早期关键决策请以本会话 [早期对话摘要] 为准;需要细节用 recall_memory 检索历史会话摘要。]`,
  };
  // 受保护消息从弃置区原样提取(位置已由占位概括,正文必须幸存:记忆/锁定/已有摘要永不可丢)。
  const rescued = droppedMsgs.filter(isProtected);
  let out = sanitizeToolPairs([placeholder, ...rescued, ...keptMsgs]);
  // 兜底硬闸:占位+营救+尾段合计若仍超(如受保护消息本身巨大),硬收敛闸收口。
  const outTok = estTokenCount(out, proto);
  if (outTok > budget) {
    console.warn('[AgentLoop] budgetCrossTurnHistory: 摘要化后仍超预算(%dK > %dK),硬收敛闸收口', Math.round(outTok / 1000), Math.round(budget / 1000));
    out = hardCapToBudget(out, budget, proto);
  }
  return out;
}

// ── turn 内工具结果折叠(intra-turn tool-result folding)──
// 场景:长跑 ReAct 循环单 turn 内数百次 LLM 调用,每条工具结果都会被后续每次调用重发,
// N 次调用 = O(N²) token 增长(实测:499 次调用烧 99.8M input tokens,撞 5h 限流)。
// 方案(对标 Claude Code microcompact):调用前生成一个"折叠视图"喂给 API,
// 只折叠已消费的旧工具结果为摘要行,保留最近 KEEP_RECENT 条完整 + 当前步永不折叠。
// ⚠️ 只改发给模型的视图,messages 原始数组不动 → directHistory / traj 存证 / spill 均不受影响。
// Intra-turn folding: old tool results collapse to summary lines before each API call.
// Returns a NEW array; the original `messages` (persisted to directHistory) stays intact.
const FOLD_KEEP_RECENT = 6;         // 保留最近 N 条工具结果完整(recent tail 永不折叠)
const FOLD_TRIGGER_TOKENS = 80_000; // 上下文估超此值才折叠(小 turn 零感知)
const FOLD_KEEP_RECENT_IMAGES = 1;  // 截图豁免:只保最新 1 张 —— computer-use 场景截图看一眼即弃(确认→点击→下一张),几乎不回看 2 轮前的图;回看走占位符重截(2026-10 用户定调:3 张浪费)
const FOLD_RESUME_HINT = '\n[本条工具结果已折叠以节省上下文。如仍需要,重新调用同一工具即可取回。]';
const FOLD_IMAGE_PLACEHOLDER = '[截图已折叠以节省上下文。如仍需查看,重新调用同一工具截屏即可取回。]';

// 从 tool_call arguments 里提取可读的目标(路径/URL/query),摘要行让模型知道"去哪重取"。
function foldTargetOf(name: string, argsJson: string): string {
  try {
    const a = JSON.parse(argsJson || '{}') as Record<string, unknown>;
    const pick = (...keys: string[]): string => {
      for (const k of keys) { const v = a[k]; if (typeof v === 'string' && v.trim()) return v.trim(); }
      return '';
    };
    const v =
      name === 'web_fetch' ? pick('url') :
      name === 'web_search' || name === 'market_search' ? pick('query') :
      name === 'read_file' ? pick('path', 'file') :
      name === 'write_file' ? pick('path', 'file') :
      name === 'edit_file' ? pick('path', 'file') :
      name === 'grep' ? pick('pattern') :
      name === 'glob' ? pick('pattern') :
      name === 'shell' ? pick('command') :
      name === 'browser_navigate' ? pick('url') :
      pick('path', 'url', 'query', 'command', 'file', 'pattern');
    if (!v) return '';
    return v.length > 120 ? v.slice(0, 117) + '…' : v;
  } catch { return ''; }
}

// 多模态截图消息(带 image part 的 tool 消息,非 _transient)总数 - 豁免窗口 = 超窗旧图数。
function imageMsgCountOverExempt(msgs: ChatMsg[]): number {
  let n = 0;
  for (const m of msgs) {
    if (m.role === 'tool' && !m._transient && Array.isArray(m.content) &&
        (m.content as ContentPart[]).some((p) => p.type === 'image_url')) n++;
  }
  return Math.max(0, n - FOLD_KEEP_RECENT_IMAGES);
}

// 仅收图模式(总闸未过、toolIdx 数也不够折时用):把豁免窗口外的旧截图 image part
// 换成占位文本(保留 text part 的说明/几何信息),文本类工具结果一律不动。
function foldStaleImagesOnly(msgs: ChatMsg[]): { view: ChatMsg[]; folded: number; savedTokens: number } {
  const imageMsgIdx: number[] = [];
  for (let k = 0; k < msgs.length; k++) {
    const m = msgs[k];
    if (m.role === 'tool' && !m._transient && Array.isArray(m.content) &&
        (m.content as ContentPart[]).some((p) => p.type === 'image_url')) imageMsgIdx.push(k);
  }
  const stale = new Set(imageMsgIdx.slice(0, imageMsgIdx.length - FOLD_KEEP_RECENT_IMAGES));
  if (stale.size === 0) return { view: msgs, folded: 0, savedTokens: 0 };
  const view = msgs.map((m, k) => {
    if (!stale.has(k)) return m;
    const parts = m.content as ContentPart[];
    const textPart = parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join(' ');
    const head = textPart.slice(0, 80).replace(/\s+/g, ' ').trim();
    const caller = msgs.find((x) => x.role === 'assistant' && Array.isArray(x.tool_calls) && x.tool_calls.some((tc) => tc.id === m.tool_call_id));
    const tc = caller && Array.isArray(caller.tool_calls) ? caller.tool_calls.find((t2) => t2.id === m.tool_call_id) : undefined;
    const line = `[已折叠 ${tc?.function.name ?? 'screenshot'}] ${head}…${FOLD_IMAGE_PLACEHOLDER}`;
    return { ...m, content: line };
  });
  return { view, folded: stale.size, savedTokens: stale.size * 2700 };
}

// 折叠视图生成:超触发线时把可折区内的旧工具结果替换为摘要行,并一次性回落到目标线以下。
// 摘要行格式:「[已折叠 tool_name 目标]」 — 模型知道看过什么、结果去哪了、怎么取回。
//
// ⚡ 缓存稳定性(2026-11 token 审计,14,980 次调用 / 298 turn 实证):
// 折叠改写的是消息数组中段,而自动前缀缓存从改写点往后全部失效。旧实现「除最近 6 条外
// 全折」每步只多折一条 → 每步都推一次边界,上下文被钉在触发线上反复重写:
// 22.7% 的调用落在「部分失效」桶(单周 71M 输入 token 按全价重算,占全部未命中量的 42%),
// 且未命中调用的前序上下文 p50 = 81K —— 正好压在 80K 触发线上。
//
// 现在改为「滞后折叠(hysteresis)」:一旦破线就一次折到 target 以下,并用 cursor 记住已折
// 集合 —— 此后边界冻结(视图逐字节不变、全部命中缓存),直到再次破线才继续推进。
// 把「每步一次前缀失效」摊成「每 N 步一次」。cursor 不传时退化为无状态折叠(跨 turn 预算
// 这类一次性场景,语义与旧版一致)。
export type FoldCursor = {
  folded: Set<string>;
  /** 下一次允许折叠时的视图体积门槛。折完若够不到目标线(上下文里有折不掉的地板:
   *  系统提示 + keep 保窗 + 未折叠消息),就把门槛抬到「折后体积 + (触发线-目标线)」,
   *  保证两次折叠之间至少隔着这么一块增长 —— 否则会退化成每步折一次。 */
  nextTrigger?: number;
};

export function newFoldCursor(): FoldCursor {
  return { folded: new Set() };
}

// P1-5: 折叠摘要行保留头/截图文本头的 token 预算
export const FOLD_HEAD_TOKENS = 150;
export const FOLD_IMAGE_HEAD_TOKENS = 60;

export function foldOldToolResults(
  msgs: ChatMsg[],
  proto?: string,
  opts?: { trigger?: number; target?: number; keep?: number; cursor?: FoldCursor },
): { view: ChatMsg[]; folded: number; savedTokens: number } {
  const trigger = opts?.trigger && opts.trigger > 0 ? opts.trigger : FOLD_TRIGGER_TOKENS;
  const target = opts?.target && opts.target > 0 ? opts.target : 0;
  const keep = opts?.keep && opts.keep > 0 ? opts.keep : FOLD_KEEP_RECENT;
  const cursor = opts?.cursor;
  const total = estTokenCount(msgs, proto);
  // 豁免窗口外的旧截图不做总闸判断 —— computer-use 循环(少量文本+图)可能长期在
  // 40-60K 徘徊,够不到总闸,旧图会无限堆积;而旧图看一眼即弃,任何时候收都无信息损失。
  const overStaleImages = imageMsgCountOverExempt(msgs) > 0;
  const overTrigger = total > trigger;
  // 未破线且没有已折记录 → 原样返回(小 turn 与大 turn 的冻结期都走这条,视图零变化)
  if (!overTrigger && !overStaleImages && !(cursor && cursor.folded.size > 0)) {
    return { view: msgs, folded: 0, savedTokens: 0 };
  }
  // 收集全部 tool 消息下标(排除 _transient —— 尚未消费;折叠无意义)
  // 含多模态(数组 content):截图消息必须参与折叠,否则长跑会话里图片永不回收。
  const toolIdx: number[] = [];
  for (let k = 0; k < msgs.length; k++) {
    const m = msgs[k];
    if (m.role === 'tool' && !m._transient && m.content != null &&
        (typeof m.content === 'string' ? m.content.length > 0 : m.content.length > 0)) toolIdx.push(k);
  }
  if (toolIdx.length <= keep) {
    // 总闸没过、只有旧图超窗:不进全量折叠流程,单独收图(保 text part)。
    if (overStaleImages) return foldStaleImagesOnly(msgs);
    return { view: msgs, folded: 0, savedTokens: 0 };
  }
  // 可折区 = 最近 keep 条之外。keep 是硬保窗:本轮刚产生的工具结果绝不在模型读到前被折。
  const floor = toolIdx.length - keep;
  // 截图豁免:数组 content(多模态截图)里带 image part 的消息,只豁免最近 N 张,
  // 更早的照常折叠 —— 否则 472 张 2560×1440 截图在长跑会话里永不回收(2026-10 实测占 KinetVM 频道 32% input)。
  const imageMsgIdx = toolIdx.filter((k) => Array.isArray(msgs[k].content) &&
    (msgs[k].content as ContentPart[]).some((p) => p.type === 'image_url'));
  const imageExempt = new Set(imageMsgIdx.slice(-FOLD_KEEP_RECENT_IMAGES));
  const c = coefFor(proto);
  const tokOf = (m: ChatMsg): number => Math.floor(estMsgChars(m, proto) * c) + 20;
  // P1-5: 折叠摘要行的保留头按 token 计(150 token;默认系数 0.75 时 = 旧 200 字符,随校准伸缩)
  const foldHeadChars = Math.max(40, Math.floor(FOLD_HEAD_TOKENS / c));
  const foldImgHeadChars = Math.max(20, Math.floor(FOLD_IMAGE_HEAD_TOKENS / c));
  // tool_call_id → 调用签名。一次建表取代旧版逐条 msgs.find 的 O(n²)
  // (长跑 turn 里 n 可达数千,旧版每步折叠都要扫一遍全表)。
  const callById = new Map<string, { name: string; arguments: string }>();
  for (const m of msgs) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) callById.set(tc.id, { name: tc.function.name, arguments: tc.function.arguments });
    }
  }
  // 单条工具消息折叠后的替代消息(摘要行);null = 该条不可折。
  const foldMsgOf = (k: number): ChatMsg | null => {
    const m = msgs[k];
    const tc = m.tool_call_id ? callById.get(m.tool_call_id) : undefined;
    const tgt = tc ? foldTargetOf(tc.name, tc.arguments) : '';
    if (typeof m.content === 'string') {
      const head = m.content.slice(0, foldHeadChars).replace(/\s+/g, ' ').trim();
      return { ...m, content: `[已折叠 ${tc?.name ?? 'tool'}${tgt ? ` ${tgt}` : ''}] ${head}${m.content.length > foldHeadChars ? '…' : ''}${FOLD_RESUME_HINT}` };
    }
    // 多模态截图消息:保留 text part(截图说明/几何信息),image part 换占位文本。
    // 折叠后 content 退化为纯字符串 —— 协议合法(tool 消息 content 可为 string),图片即被回收。
    const parts = m.content as ContentPart[];
    const textPart = parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join(' ');
    const head = textPart.slice(0, foldImgHeadChars).replace(/\s+/g, ' ').trim();
    return { ...m, content: `[已折叠 ${tc?.name ?? 'screenshot'}${tgt ? ` ${tgt}` : ''}] ${head}…${FOLD_IMAGE_PLACEHOLDER}` };
  };
  // 候选(时间正序 = 从最旧开始)。最近 N 张截图豁免,不进候选。
  type Cand = { k: number; id: string; folded: ChatMsg; saved: number };
  const cands: Cand[] = [];
  for (let n = 0; n < floor; n++) {
    const k = toolIdx[n];
    const id = msgs[k].tool_call_id;
    if (!id || imageExempt.has(k)) continue;
    const folded = foldMsgOf(k);
    if (!folded) continue;
    cands.push({ k, id, folded, saved: Math.max(0, tokOf(msgs[k]) - tokOf(folded)) });
  }
  // 滞后决策:先继承 cursor(边界只前进不后退),再在破线时一次性补折到 target 以下。
  const inherited = cursor?.folded ?? new Set<string>();
  const planned = new Set<string>();
  let projected = total;
  for (const cd of cands) {
    if (inherited.has(cd.id)) { planned.add(cd.id); projected -= cd.saved; }
  }
  let added = 0;
  // 生长闸必须看「折叠后的视图体积」projected,而不是原始总量 total —— total 是未折叠的
  // 原数组,折完之后仍然远超触发线,拿它当闸就等于每步都折一次(旧 bug 的等价形式)。
  // 门槛取 cursor.nextTrigger:正常情况下就是触发线;若上次折叠够不到目标线(地板太高),
  // 门槛已按「折后体积 + 间隔」抬高 → 仍能保证两次折叠之间有一段稳定的缓存命中期。
  const gate = cursor?.nextTrigger && cursor.nextTrigger > trigger ? cursor.nextTrigger : trigger;
  if (projected > gate || overStaleImages) {
    for (const cd of cands) {
      if (planned.has(cd.id)) continue;
      if (target > 0 && projected <= target) break; // 已回到目标线以下 → 边界冻结,后面几步不再动它
      planned.add(cd.id);
      projected -= cd.saved;
      added++;
    }
    // 折叠后抬高下一次的门槛(只有真折了才抬,免得空转时把后续折叠永久关掉)。
    if (cursor && added > 0 && target > 0) {
      cursor.nextTrigger = Math.max(trigger, projected + (trigger - target));
    }
  }
  if (cursor) for (const cd of cands) if (planned.has(cd.id)) cursor.folded.add(cd.id);
  // 落到视图:折叠集合(下标 + id 双索引)
  const foldIdx = new Set<number>();
  const foldedById = new Map<string, ChatMsg>();
  for (const cd of cands) {
    if (!planned.has(cd.id)) continue;
    foldIdx.add(cd.k);
    foldedById.set(cd.id, cd.folded);
  }
  const toolIdxById = new Map<string, number>();
  for (const k of toolIdx) {
    const id = msgs[k].tool_call_id;
    if (id) toolIdxById.set(id, k);
  }
  // 相邻 assistant(tool_calls)也一起折叠:folded 结果 + 完整参数原文并存无意义,参数才是大头。
  // 只折叠"全部 tool_calls 都已折叠"的 assistant,且无文本内容(有文本的保留原文)。
  const assistantFullyFolded = new Set<number>();
  for (let k = 0; k < msgs.length; k++) {
    const m = msgs[k];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    if (typeof m.content === 'string' && m.content.trim().length > 0) continue;
    // 截图豁免的消息:其 assistant 也不折参数(否则 tool_call_id 悬空、模型失去"从哪重截"的线索)。
    // foldIdx 已排除豁免截图 → 这里无需再判。
    if (m.tool_calls.every((tc) => { const ti = toolIdxById.get(tc.id); return ti != null && foldIdx.has(ti); })) {
      assistantFullyFolded.add(k);
    }
  }
  // 写类工具的参数(new_string 动辄 10K+)模型不再需要原文 —— 内容就在文件里、edit 结果也回显了。
  // 只裁「折叠边界之前」的(边界单调前进 → 裁一次永久生效)。旧写法裁的是最近那批:
  // 滑出窗口后又还原成完整参数 → 每步一次反向改写 + 参数回涨,等于自带一个缓存破坏器。
  const TAIL_ARG_PRUNE = ['write_file', 'edit_file'];
  const pruneBefore = foldIdx.size ? Math.max(...foldIdx) : -1;
  const view = msgs.map((m, k) => {
    if (k < pruneBefore && m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      let changed = false;
      const tool_calls = m.tool_calls.map((tc) => {
        if (!TAIL_ARG_PRUNE.includes(tc.function.name)) return tc;
        if (tc.function.arguments.length < 2000) return tc; // 小参数不动,零感知
        const tgt = foldTargetOf(tc.function.name, tc.function.arguments) || '(无路径)';
        const kb = (tc.function.arguments.length / 1024).toFixed(1);
        changed = true;
        return { ...tc, function: { ...tc.function, arguments: JSON.stringify({ _folded: `已写入 ${tgt}(内容 ${kb}K,原文在文件/结果里)` }) } };
      });
      if (changed) return { ...m, tool_calls };
    }
    if (m.role === 'tool' && m.tool_call_id) {
      const folded = foldedById.get(m.tool_call_id);
      if (folded) return folded;
    }
    if (assistantFullyFolded.has(k) && Array.isArray(m.tool_calls)) {
      const desc = m.tool_calls.map((t2) => `${t2.function.name}(${foldTargetOf(t2.function.name, t2.function.arguments)})`).join('; ');
      // arguments 置 '{}' 真正砍掉参数原文(edit_file 的 new_string 动辄几 KB);
      // id 保留 → 与折叠后 tool 结果的 tool_call_id 配对不破,协议仍合法。信息由 desc 摘要行承载。
      return {
        ...m,
        content: `[已折叠工具调用批次: ${desc}]`,
        tool_calls: m.tool_calls.map((t2) => ({ ...t2, function: { ...t2.function, arguments: '{}' } })),
      };
    }
    return m;
  });
  return { view, folded: added, savedTokens: Math.max(0, total - estTokenCount(view, proto)) };
}

// Drop orphan tool messages (their caller assistant was trimmed away) so the next API call is valid.
function sanitizeToolPairs(msgs: ChatMsg[]): ChatMsg[] {
  // 收集所有 tool 消息的 tool_call_id(有结果的 call)
  const answeredCalls = new Set<string>();
  for (const m of msgs) {
    if (m.role === 'tool' && m.tool_call_id) answeredCalls.add(m.tool_call_id);
  }
  // 第一遍:删除"孤儿 assistant"(tool_calls 里至少一个没对应 tool 结果,且无文本内容)
  // 同时收集存活的 assistant 的 tool_call_id
  const liveCallIds = new Set<string>();
  const afterAssistant = msgs.filter((m) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const allAnswered = m.tool_calls.every((tc) => answeredCalls.has(tc.id));
      const hasText = typeof m.content === 'string' && m.content.trim().length > 0;
      if (!allAnswered && !hasText) return false; // 孤儿 → 删
      for (const tc of m.tool_calls) liveCallIds.add(tc.id);
    }
    return true;
  });
  // 第二遍:删除"孤儿 tool 消息"(对应的 assistant 在上一遍被删了)
  return afterAssistant.filter((m) => {
    if (m.role === 'tool' && m.tool_call_id) return liveCallIds.has(m.tool_call_id);
    return true;
  });
}

// 摘要压缩:历史超 budget 时,把将被丢弃的头部调一次 LLM 压成一条摘要,保留尾部完整轮次。
// 长 conversation 不再丢早期上下文。失败 → 回退纯尾部 trim(不丢功能)。
// _memory 消息不参与摘要(它是参考,不是对话),摘要后照旧 prepend 回头部。
// ponytail: ① 每 turn 末尾按需摘一次,未做摘要缓存;② 摘要消息受 trimHistoryToTokenBudget 保护(不会被二次丢弃)。
// 优化:结构化摘要 prompt — 不再让 LLM 自由发挥,而是要求固定字段(目标/决策/文件/结论),
// 这样摘要消息对后续步骤的信息密度远高于旧版的自由文本摘要。
// 2026-09 修复(无界膨胀):每轮压缩新增一条受保护摘要、旧摘要永不二次压缩、且不占预算 →
// 长会话保护头部线性增长,最终撑爆窗口走 nuclear 报错。现超限时合并旧摘要(见 MAX_SUMMARY_MSGS)。
// 摘要条数上限:超过则把「旧摘要们 + 新摘要」合并为一条。稳态在 1↔MAX 之间循环,有界。
const MAX_SUMMARY_MSGS = 3;
// LLM 合并失败时的拼接截断上限(字符):保条数收敛,牺牲密度。
const CONSOLIDATE_FALLBACK_CAP = 6_000;

// 把历次摘要 + 新摘要合并成一条(结构化 prompt)。LLM 失败 → 退化拼接截断,保证条数必然收敛。
async function consolidateSummaries(
  summaryMsgs: ChatMsg[],
  newSummary: string,
  provider: Provider,
  snap: ConfigSnapshot,
  signal: AbortSignal,
  onEvent?: (e: AgentEvent) => void,
): Promise<string> {
  const oldTexts = summaryMsgs
    .map((m) => (typeof m.content === 'string' ? m.content.replace(/^\[早期对话摘要\]\n/, '') : ''))
    .filter(Boolean);
  const MERGE_SYS = `你是对话摘要合并器。下面是同一段长期对话的历次结构化摘要和一段新摘要。
把它们合并成一条结构化中文摘要,保持与输入相同的格式(【任务目标】【关键决策】【已验收规格】【已改文件】【执行命令】【重要结论】【待办事项】)。
规则:
- 同一事实只保留一条;信息冲突时以新摘要为准
- 删除已完成或被推翻的待办事项
- 保留命令、错误信息、技术栈名称的原文
- 【已验收规格】**只增不减**:旧摘要里出现过的色值/尺寸/文案/文件路径一律带过来,不许因为"新摘要里没提"就删掉;
  用户否决过的做法(如"蓝底不行")同样保留 —— 这是用户反复纠正才得来的,丢一次就要再错一次
- 总量不超过 60 行;直接输出,不要标题/前言`;
  const user = [
    ...oldTexts.map((t, i) => `【历次摘要 ${i + 1}】\n${t}`),
    `【新摘要】\n${newSummary}`,
  ].join('\n\n');
  try {
    const comp = await provider.streamComplete(
      [{ role: 'system', content: MERGE_SYS }, { role: 'user', content: user }],
      [],
      snap,
      signal,
      () => {},
    );
    if (onEvent && (comp.tokensIn > 0 || comp.tokensOut > 0)) {
      onEvent({ type: 'cost', usd: priceUSD(snap.model, comp.tokensIn, comp.tokensOut), tokens: comp.tokensIn + comp.tokensOut, tokensIn: comp.tokensIn, tokensOut: comp.tokensOut, source: 'merge' });
    }
    const merged = comp.content.trim();
    if (merged) return merged;
  } catch {
    // LLM 合并失败 → 走下方退化拼接
  }
  const joined = [...oldTexts, newSummary].join('\n');
  return joined.length > CONSOLIDATE_FALLBACK_CAP
    ? joined.slice(0, CONSOLIDATE_FALLBACK_CAP) + '\n…[历次摘要合并,超出部分截断]'
    : joined;
}

// P1-5: 压缩摘要的 transcript 输入预算(token;旧版 24K 字符 ≈ 18K token @0.75)
export const MAX_TRANSCRIPT_TOKENS = 18_000;
// P2-1: transcript 上限按「摘要模型有效窗口 × 0.5」推导,再受 MAX_TRANSCRIPT_TOKENS 封顶
// (小窗口摘要模型自动收紧,避免摘要请求本身超窗;大窗口不因此无限放大成本)。
export const TRANSCRIPT_WINDOW_RATIO = 0.5;

export function transcriptTokenCapForWindow(windowTokens: number, ceiling = MAX_TRANSCRIPT_TOKENS): number {
  const win = Math.max(8_000, Number(windowTokens) || 128_000);
  const byWindow = Math.floor(win * TRANSCRIPT_WINDOW_RATIO);
  return Math.max(2_000, Math.min(ceiling, byWindow));
}

export function transcriptTokenCap(model: string, ceiling = MAX_TRANSCRIPT_TOKENS): number {
  let win = 0;
  try { win = contextWindowFor(model); } catch { win = 0; }
  return transcriptTokenCapForWindow(win || 128_000, ceiling);
}

// P2-1: 摘要模型回退链。顺序 summarize → exec → 默认(会话模型),按 model+baseURL 去重。
// 摘要路由指定的模型挂了(限流/无权限/模型名写错)以前直接吞掉摘要,现在逐级回退一次。
export interface SummaryModelCandidate {
  snap: ConfigSnapshot;
  capability: 'summarize' | 'exec' | 'default';
}

function routeSnapshotFor(base: ConfigSnapshot, cap: 'summarize' | 'exec', settings: AppSettings): ConfigSnapshot {
  const route = resolveModelRoute({ capability: cap, settings, convModel: base.model, baseModel: base.model });
  if (!route.model) return base;
  let out = base;
  // 跨 provider:目标 profile 与会话不同 → 整体换快照(baseURL/协议/密钥跟着换),与 model-router.applyRoute 同口径。
  if (route.profileId) {
    try {
      const routed = settingsSnapshot(route.profileId);
      if (routed?.model) out = routed;
    } catch { /* profile 解析失败 → 保留原快照 */ }
  }
  return out.model === route.model ? out : { ...out, model: route.model };
}

export function summaryModelChain(
  snap: ConfigSnapshot,
  opts?: { settings?: AppSettings; profileSnapshot?: (id: string) => ConfigSnapshot | null },
): SummaryModelCandidate[] {
  const settings = opts?.settings ?? getSettings();
  const resolveSnap = (cap: 'summarize' | 'exec'): ConfigSnapshot => {
    if (!opts?.profileSnapshot) return routeSnapshotFor(snap, cap, settings);
    const route = resolveModelRoute({ capability: cap, settings, convModel: snap.model, baseModel: snap.model });
    if (!route.model) return snap;
    let out = snap;
    if (route.profileId) {
      try { const routed = opts.profileSnapshot(route.profileId); if (routed?.model) out = routed; } catch { /* ignore */ }
    }
    return out.model === route.model ? out : { ...out, model: route.model };
  };
  const chain: SummaryModelCandidate[] = [];
  const seen = new Set<string>();
  const add = (s: ConfigSnapshot, capability: SummaryModelCandidate['capability']): void => {
    const key = `${s.model}@${s.baseURL ?? ''}`;
    if (!s.model || seen.has(key)) return;
    seen.add(key);
    chain.push({ snap: s, capability });
  };
  add(resolveSnap('summarize'), 'summarize');
  add(resolveSnap('exec'), 'exec');
  add(snap, 'default');
  return chain;
}

export async function compactHistory(
  msgs: ChatMsg[],
  budget: number,
  provider: Provider,
  snap: ConfigSnapshot,
  signal: AbortSignal,
  onEvent?: (e: AgentEvent) => void,
  convId?: string, // 传入 convId 时启用文件追踪:程序化提取 + 持久化到 conv_facts + 注入 summary
): Promise<ChatMsg[]> {
  const memoryMsgs = msgs.filter((m) => m._memory);
  const pinnedMsgs = msgs.filter((m) => m._pinned);
  // P1-fix: 已有的摘要消息也跟 memory/pinned 一样跳过 compact(不再被二次摘要)。
  const summaryMsgs = msgs.filter((m) =>
    typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
  const rest = msgs.filter((m) => !m._memory && !m._pinned &&
    !(typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]')));
  const tail = trimHistoryToTokenBudget(rest, budget, snap.apiProtocol);
  if (tail.length === rest.length) {
    return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...tail]; // 没超预算,无需摘要
  }
  const head = rest.slice(0, rest.length - tail.length);
  if (!head.length) return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...tail];
  // P2-1: 压缩失败可见化 —— 以前 catch 静默吞掉(用户不知道摘要没做,模型直接丢早期上下文)。
  // 发出带 fallback:true + reason 的 context 事件(→ applyEvent 写常驻 compactWarning + statusNote),
  // 同时落一条 status 文本便于日志/界面立刻看到。
  const emitCompactFallback = (reason: string): void => {
    const c = coefFor(snap.apiProtocol);
    const countTok = (arr: ChatMsg[]): number => arr.reduce((a, m) => a + Math.floor(estMsgChars(m, snap.apiProtocol) * c) + 20, 0);
    const beforeTokens = countTok(msgs);
    const afterTokens = countTok([...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...tail]);
    const r = reason.slice(0, 160) || '未知原因';
    onEvent?.({ type: 'status', text: `⚠️ 上下文压缩失败(${r}),已跳过摘要仅保留最近消息 ${beforeTokens} → ${afterTokens} tokens` });
    onEvent?.({ type: 'context', action: 'compacted', beforeTokens, afterTokens, fallback: true, reason: r } as AgentEvent & { type: 'context' });
  };
  // 文件追踪:从被丢弃的 head 消息中程序化提取文件操作,merge 到 conv_facts 的 file_registry。
  // 这比让 LLM 从 transcript 里"猜"文件路径精确得多,且跨多轮 compaction 累积不丢。
  let fileAppendix = '';
  if (convId) {
    const ops = extractFileOps(head);
    const { readFiles, modifiedFiles } = mergeFileOpsWithPersisted(convId, ops);
    fileAppendix = formatFileOps(readFiles, modifiedFiles);
  }
  try {
    // 结构化摘要 prompt:固定字段 → 信息密度远高于自由文本摘要。
    // 对标 Claude Code 的 compaction:保留"决策语义"而非原始文本片段。
    // 注意:文件列表已从 tool_calls 程序化提取并 append 到摘要末尾(<read-files>/<modified-files>),
    // 摘要 prompt 中【已改文件】字段改为可选(LLM 只需补充"为什么改"的语义,路径列表不需要重复)。
    const sys = `你是对话摘要器。把下面这段早期对话压成结构化中文摘要,严格按以下格式输出:

【任务目标】一句话描述用户要完成什么
【关键决策】列出已确定的技术方案/架构选择(每条一行,最多 5 条)
【已验收规格】用户亲自确认过或否决过的视觉/格式/内容规格,逐条保真(最多 6 条)
【已改文件】简述涉及哪些模块(只需语义描述如"AgentLoop.ts 的 compactHistory"或"无",精确路径列表已自动附加)
【执行命令】列出关键 shell 命令及其结果(成功/失败)
【重要结论】已完成步骤的核心产出(每条一行,最多 5 条)
【待办事项】尚未完成的遗留问题

规则:
- 丢掉寒暄、一次性细节、中间探查过程(如 ls/cat 输出)
- 保留命令、错误信息、技术栈名称的原文
- 每个字段不超过 3 行(【已验收规格】除外);没有内容的字段写"无"
- 不要输出任何标题/前言,直接从【任务目标】开始
- 【已验收规格】是最高优先级字段,不许概括、不许省略:
  · 保留颜色值(如 #312E82 / rgb(49,46,130))、尺寸、字体、文案原文、文件路径的**原值**
  · 用户否决过的做法也要写(如"蓝底被否,要紫底""文字被图压住")
  · 用户给过参考图([图片 …])的,把该图对应的规格与文件名一并写进来
  · 禁止把"紫底(49,46,130) + 两行标题 + 白框"降级成"紫色卡片";概括一次,后面就得重猜一次`;

    // 图片消息必须在这里变成一句人话。原实现把非 text 的 part 映射成空串、把 \x00IMAGES[…]\x00
    // 原样送进去 —— 单张图 base64 就有几十万字符(2026-11-24 00:06 那条 490,828 字符),
    // 16K 的 transcript 上限被一张图吃光,同批 400 条消息全部落到「…[截断]」里。
    // 于是"紫底/和英语一样"这类**只存在于图里**的规格一次都没进过摘要,
    // 每次压缩后 agent 都要从零重猜 —— 用户看到的就是"说几遍还是搞不清楚"。
    // Images must degrade to readable placeholders, never to raw base64 or empty string.
    const summarizeSafeText = (m: any): string => {
      const raw = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p: any) => (p?.type === 'text' ? (p.text ?? '') : p?.type === 'image_url' ? '[图片]' : '')).join('')
          : JSON.stringify(m.tool_calls ?? '');
      return raw.replace(/\x00IMAGES(\[[\s\S]*?\])\x00/g, (_all: string, json: string) => {
        const name = /"name"\s*:\s*"([^"]+)"/.exec(json)?.[1];
        return `[图片${name ? ` ${name}` : ''}]`;
      });
    };

    const transcript = head
      .map((m) => `[${m.role === 'tool' ? '工具结果' : m.role}] ${summarizeSafeText(m)}`)
      .join('\n');
    // P2-1: 摘要模型回退链 summarize → exec → 默认(会话模型)。
    const chain = summaryModelChain(snap);
    const primaryModel = chain[0]?.snap.model ?? snap.model;
    // 截断上限:摘要模型有效窗口 × 0.5(P2-1),再受 MAX_TRANSCRIPT_TOKENS 封顶;
    // token → 字符用校准系数折算(P1-5)。在行边界截(避免截在消息中间导致摘要 LLM 看到半截)。
    const transcriptTokens = transcriptTokenCap(primaryModel);
    const MAX_TRANSCRIPT = Math.max(2000, Math.floor(transcriptTokens / coefFor(snap.apiProtocol)));
    let trimmed = transcript;
    if (transcript.length > MAX_TRANSCRIPT) {
      const cut = transcript.slice(0, MAX_TRANSCRIPT);
      const lastNl = cut.lastIndexOf('\n');
      trimmed = (lastNl > MAX_TRANSCRIPT * 0.5 ? cut.slice(0, lastNl) : cut) + '\n…[截断]';
    }
    // 依次尝试候选摘要模型;失败(非 abort)才回退到下一个,最多 summarize → exec → 默认 各一次。
    const summaryMsgsReq: ChatMsg[] = [{ role: 'system', content: sys }, { role: 'user', content: trimmed }];
    let comp: Awaited<ReturnType<Provider['streamComplete']>> | null = null;
    let usedSnap = snap;
    let firstErr: unknown = null;
    for (const cand of chain) {
      try {
        comp = await provider.streamComplete(summaryMsgsReq, [], cand.snap, signal, () => {});
        usedSnap = cand.snap;
        break;
      } catch (e) {
        if (!firstErr) firstErr = e;
        if (signal.aborted) throw e; // 用户中止:不再尝试下一个模型
      }
    }
    if (!comp) throw firstErr ?? new Error('摘要模型均不可用');
    const modelFallback = usedSnap.model !== primaryModel;
    if (modelFallback) {
      onEvent?.({ type: 'status', text: `摘要模型 ${primaryModel} 调用失败(${String((firstErr as Error)?.message ?? firstErr).slice(0, 80)}),已回退到 ${usedSnap.model}` });
    }
    // 摘要 LLM 调用的 cost 也要上报(否则长对话压缩成本漏报)
    if (onEvent && (comp.tokensIn > 0 || comp.tokensOut > 0)) {
      onEvent({ type: 'cost', usd: priceUSD(usedSnap.model, comp.tokensIn, comp.tokensOut), tokens: comp.tokensIn + comp.tokensOut, tokensIn: comp.tokensIn, tokensOut: comp.tokensOut, source: 'compact' });
    }
    const summary = comp.content.trim();
    if (!summary) {
      // 摘要模型返回空内容 = 压缩失败(不静默)
      emitCompactFallback('摘要模型返回空内容');
      return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...tail];
    }
    // 无界膨胀守卫:已有摘要 + 本条超过上限,或摘要总量已占预算一半 → 合并旧摘要为一条。
    // (memory/pinned 不能被合并缩小,故触发条件只按摘要部分计。)
    const shouldConsolidate = summaryMsgs.length + 1 > MAX_SUMMARY_MSGS ||
      estTokenCount(summaryMsgs, snap.apiProtocol) > budget * 0.5;
    let coreSummary = summary;
    let keptSummaries = summaryMsgs;
    if (shouldConsolidate) {
      coreSummary = await consolidateSummaries(summaryMsgs, summary, provider, usedSnap, signal, onEvent);
      keptSummaries = [];
    }
    // 文件列表 append 到摘要末尾(程序化提取,100% 准确,不依赖 LLM)。
    const finalSummary = fileAppendix ? `${coreSummary}${fileAppendix}` : coreSummary;
    // 发压缩事件 → renderer 高亮提示「已自动压缩 headTokens → summaryTokens」。
    if (onEvent) {
      const headTokens = head.reduce((s, m) => s + Math.floor(estMsgChars(m, snap.apiProtocol) * coefFor(snap.apiProtocol)) + 20, 0);
      const summaryTokens = Math.floor(finalSummary.length * coefFor(snap.apiProtocol)) + 20;
      onEvent({ type: 'status', text: `已自动压缩 ${headTokens} → ${summaryTokens} tokens(早期对话结构化摘要${modelFallback ? ` · 摘要模型回退 ${primaryModel}→${usedSnap.model}` : ''})` });
      onEvent({ type: 'context', action: 'compacted', beforeTokens: headTokens, afterTokens: summaryTokens, model: usedSnap.model, modelFallback: modelFallback || undefined } as AgentEvent & { type: 'context' });
    }
    return [...memoryMsgs, ...pinnedMsgs, ...keptSummaries, { role: 'user', content: `[早期对话摘要]\n${finalSummary}` }, ...tail];
  } catch (e) {
    // P2-1: 摘要失败不再静默 —— 发出 fallback context 事件 + 常驻提示;仍返回纯尾部不丢功能。
    const reason = signal.aborted
      ? (getSettings().lang === 'en' ? 'aborted by user' : '已中止')
      : String((e as Error)?.message ?? e);
    emitCompactFallback(reason);
    return [...memoryMsgs, ...pinnedMsgs, ...summaryMsgs, ...tail];
  }
}

// Run a turn's tool calls:连续的只读(readOnly)工具并发执行,含写的工具串行。
// 结果按原 toolCalls 顺序回填 messages(配对靠 tool_call_id)。abort 时补"已停止"占位以维持配对。
// UI 侧 tool result 截断上限:steps.result 会持久化入库,UI 只渲染前 4K(与 renderStep 截断对齐),
// 全量入库曾让 history.db turns 表膨胀到 298MB。
const STEP_RESULT_UI_LIMIT = 4000;

// 工具"自报失败"的返回前缀清单:工具用普通字符串报告失败(不抛异常,文案给模型看),
// 这些分支若不计入 error,会导致三处后果 —— UI 显示成绿色成功、连续失败 nudge 不触发、
// 复盘统计的成功率虚高。
// 数据依据(2026-11-20 体检,近 10 天 22,545 次 tool/call):
//   edit_file「未找到要替换的片段」216 次(占该工具 9.6%)全被记为 ok,其中 97 次 agent
//   之后没再重试 —— 用户以为改了、文件其实没动(DuoFolio 那次 Swift 快门纪律改动即属此类)。
//   wecom_send_file / feishu_send_file 的「文件不存在/为空/超 50MB/不支持类型」同理。
// 判定仍走 startsWith:工具返回的第一句就是这个前缀,不会误伤正文里出现同样字样的结果。
// / Prefixes by which tools self-report failure as a normal string. Missing them made
// 工具"自报失败"的判定与错误分类统一在 tool-telemetry.ts(ToolErrorKind),
// 这里不再维护第二张前缀表 —— 曾因两处各判一套导致"失败被记成成功"与"分类漂移"。

// 工具执行结果五档判定(启发式,基于原始 result 前缀;2026-10 埋点,OPT-10 扩 denied/blocked)。
// 实现已移到 tool-telemetry.ts —— 与错误分类(为什么失败)共用同一张前缀表,避免两处漂移。
// 保留此导出供测试/旧调用方按成败判定;需要错误分类直接用 toolTelemetryOf。
export function toolOutcomeOf(result: string): 'ok' | 'error' | 'aborted' | 'denied' | 'blocked' {
  return toolTelemetryOf(result).outcome;
}

async function runToolBatch(
  calls: { id: string; name: string; arguments: string }[],
  tools: Tool[],
  ctx: ToolCtx,
  signal: AbortSignal,
  onEvent: (e: AgentEvent) => void,
  // 截断阈值:从策略包取(覆盖硬编码 8K)。hifi 模式 truncateThreshold 已翻倍到 12K。
  truncateThreshold = 8000,
  // 纯文本模型运行时学习标志:isImageModalityError 命中后置位(见 catch 分支)。
  // 置位后截图结果不再组装 image_url content part,只留文字回执 —— "防"代"治",
  // 彻底终结"自愈 1 次→下回合新截图→再 400→计数耗尽→回合死"的连环死循环。
  textOnlyModel = false,
  // P1-5: 协议名 → 校准后的 token/char 系数,用于把按工具 token 配额折算成字符上限。
  proto?: string,
  // OPT-8: 当前模型上下文窗口 → 工具 token 配额随窗口伸缩(未传/0 = 静态配额)。
  contextWindow?: number,
): Promise<ChatMsg[]> {
  const results: ChatMsg[] = [];
  const coef = coefFor(proto);
  // (2026-10-30)不再发「执行 X」status:tool_start 卡片(spinner+工具名+计时)已承接全部表达,
  // 两者同帧出现=流式区「卡片+状态行」双报同一工具名。Claude/Codex 的 status(重试/requesting)
  // 与卡片不重叠,不受影响。token 到达时 applyEvent 清 statusNote 的路径保留,兜住其他 status。
  let i = 0;
  while (i < calls.length) {
    if (signal.aborted) {
      while (i < calls.length) {
        const c = calls[i];
        onEvent({ type: 'tool', name: c.name, args: c.arguments, result: '[已停止]', outcome: 'aborted' });
        results.push({ role: 'tool', tool_call_id: c.id, content: '[已停止]' });
        i++;
      }
      break;
    }
    const call = calls[i];
    const tool = tools.find((t) => t.name === call.name);
    if (tool?.readOnly) {
      // 收集连续只读段,一起并发。
      const start = i;
      while (i < calls.length && tools.find((t) => t.name === calls[i].name)?.readOnly) i++;
      const batch = calls.slice(start, i);
      // 运行中卡片:并发批次全部先挂 spinner 卡(tool_start),完成事件按 tool_call_id 原位替换。
      for (const c of batch) onEvent({ type: 'tool_start', name: c.name, args: c.arguments, startId: c.id });
      const outs = await Promise.all(
        batch.map(async (c) => {
          if (signal.aborted) return { c, result: '[已停止]' as string, dur: 0 };
          const t0 = Date.now();
          const result = await execute(c, tools, ctx);
          const dur = Date.now() - t0;
          const tel = toolTelemetryOf(result); // 埋点:成败 + 错误分类(基于原始 result,截图伪装/截断不影响)
          const shot = parseScreenshotResult(result);
          // P1-5: 统一 token 预算层 —— 按工具配额反推字符上限(策略包字符阈值兜底),超预算才截断/落盘。
          const quota = toolCharBudget(c.name, coef, truncateThreshold, contextWindow);
          const stats = shot ? undefined : toolOutputStats(result, c.name, coef, truncateThreshold, contextWindow);
          // 工具输出溢出落盘: 发给模型前截断,全文先落盘,模型可 grep_tool_output 回捞(见 tool-spill.ts)
          const spillFile = shot ? null : spillToolOutput(ctx.convId ?? '', c.name, result, { thresholdChars: quota.charCap });
          // textOnlyModel:base64 不能给模型(拒图)→ forModel 只留文字回执,截断走 textPart
          const forModel0 = shot ? (textOnlyModel ? truncateForModel(`${shot.textPart}\n[当前模型为纯文本模态:图片未随请求发送,截图文件已保存,可用 read_file 读取路径/md5]`, truncateThreshold) : result) : truncateForModel(result, truncateThreshold, quota.budgetTokens, proto);
          const forModel = spillFile ? `${forModel0}${spillNote(result.length, spillFile)}` : forModel0;
          const uiResult = shot ? (textOnlyModel ? '📷 截屏成功 (当前模型纯文本,图片已落盘,回执文字已交给模型)' : '📷 截屏成功 (图片已发送给模型)') : truncateForModel(result, STEP_RESULT_UI_LIMIT);
          // images: 截图 base64 随事件下发(仅内存/广播;saveTurn 持久化时剥离)
          onEvent({ type: 'tool', name: c.name, args: c.arguments, result: uiResult, durationMs: dur, outcome: tel.outcome, errorKind: tel.errorKind, errorSummary: tel.errorSummary, startId: c.id, images: shot ? [shot.b64] : undefined, ...stats }); // UI 不显示 base64 原文

          // 截图结果不截断(base64 不能被截断,否则图片损坏)→ 走多模态路径
          return { c, result: forModel, dur };
        }),
      );
      for (const { c, result } of outs) {
        // screenshot 工具返回 __IMAGE_BASE64__: 标记 → 转为多模态 tool 消息(文本+图片)。
        // 超限降级(b64 为空)→ 当普通文本走截断路径。
        // textOnlyModel(模型拒图已实锤):不带 image_url,只发文字回执(含落盘路径+md5)。
        const shot = parseScreenshotResult(result);
        if (shot && shot.b64 && !textOnlyModel) {
          results.push({
            role: 'tool',
            tool_call_id: c.id,
            content: [
              { type: 'text', text: shot.textPart || 'Screenshot captured.' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${shot.b64}`, detail: 'auto' } },
            ],
          });
        } else if (shot) {
          results.push({ role: 'tool', tool_call_id: c.id, content: truncateForModel(textOnlyModel ? `${shot.textPart}\n[当前模型为纯文本模态:图片未随请求发送,截图文件已保存,可用 read_file 读取路径/md5]` : shot.textPart || 'Screenshot captured.', truncateThreshold) });
        } else {
          results.push({ role: 'tool', tool_call_id: c.id, content: result });
        }
      }
    } else {
      // 写工具:串行单个执行。
      const t0 = Date.now();
      onEvent({ type: 'tool_start', name: call.name, args: call.arguments, startId: call.id });
      const result = signal.aborted ? '[已停止]' : await execute(call, tools, ctx);
      const dur = Date.now() - t0;
      const shot = parseScreenshotResult(result);
      const tel = toolTelemetryOf(result);
      // P1-5: 写工具同样走统一 token 预算层(此前绕过 spill 且只有字符阈值)。
      const quota = toolCharBudget(call.name, coef, truncateThreshold, contextWindow);
      const stats = shot ? undefined : toolOutputStats(result, call.name, coef, truncateThreshold, contextWindow);
      const spillFile = shot ? null : spillToolOutput(ctx.convId ?? '', call.name, result, { thresholdChars: quota.charCap });
      const forModel0 = truncateForModel(result, truncateThreshold, quota.budgetTokens, proto);
      const forModel = spillFile ? `${forModel0}${spillNote(result.length, spillFile)}` : forModel0;
      onEvent({ type: 'tool', name: call.name, args: call.arguments, result: shot ? (textOnlyModel ? '📷 截屏成功 (当前模型纯文本,图片已落盘,回执文字已交给模型)' : '📷 截屏成功 (图片已发送给模型)') : truncateForModel(result, STEP_RESULT_UI_LIMIT), durationMs: dur, outcome: tel.outcome, errorKind: tel.errorKind, errorSummary: tel.errorSummary, startId: call.id, images: shot ? [shot.b64] : undefined, ...stats });
      // 截图工具(只读,但防御性处理)—— 超限降级(b64 空)当文本
      // textOnlyModel:不带 image_url,只发文字回执(含落盘路径+md5),防连环 400
      if (shot && shot.b64 && !textOnlyModel) {
        results.push({
          role: 'tool',
          tool_call_id: call.id,
          content: [
            { type: 'text', text: shot.textPart || 'Screenshot captured.' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${shot.b64}`, detail: 'auto' } },
          ],
        });
      } else if (shot) {
        results.push({ role: 'tool', tool_call_id: call.id, content: truncateForModel(textOnlyModel ? `${shot.textPart}\n[当前模型为纯文本模态:图片未随请求发送,截图文件已保存,可用 read_file 读取路径/md5]` : shot.textPart || 'Screenshot captured.', truncateThreshold) });
      } else {
        results.push({ role: 'tool', tool_call_id: call.id, content: forModel });
      }
      i++;
    }
  }
  return results;
}

// ponytail: __IMAGE_BASE64__ 标记可能被"读源码 / grep 命中字面量"伪造(2026-08-31 的 GLM 1214 事故:
// agent read_file 读到本标记所在源码段,剩余 JS 源码被拼进 data: URL 发给 GLM → 400 [1214])。
// payload 必须是纯 base64 且够长才认定为真截图,否则当普通文本。
// 上限(MAX_SHOT_B64 ≈ 4MB base64 ≈ 3MB PNG):超限截断为文本提示而非整图进上下文 —
// 此前 forModel=原始 result 完全绕过 truncateForModel,超大 base64 直接撑爆下一轮 input。
const IMG_MARKER = '__IMAGE_BASE64__:';
const MAX_SHOT_B64 = 4 * 1024 * 1024;
function parseScreenshotResult(result: string): { textPart: string; b64: string } | null {
  const idx = result.indexOf(IMG_MARKER);
  if (idx < 0) return null;
  const b64 = result.slice(idx + IMG_MARKER.length).trim();
  if (b64.length < 100 || !/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) return null;
  if (b64.length > MAX_SHOT_B64) return { textPart: `Screenshot captured (${Math.round(b64.length * 3 / 4 / 1024)}KB, too large to inline — exceeded ${(MAX_SHOT_B64 * 3 / 4 / 1024 / 1024).toFixed(1)}MB limit). ${result.slice(0, idx).trim()}`, b64: '' };
  return { textPart: result.slice(0, idx).trim(), b64 };
}

// 长 tool result 截断喂模型(不影响 UI 看完整原文)。read_file 一个 4MB 文件 / shell 几 MB 输出
// / web_fetch 全页如果不截,下一轮全字面进 input → 爆 input token。模型基本只需头尾(路径/错误/概要)。
// ponytail: 头尾按比例,中间省略号,简单粗暴;真要全文可加 follow-up 让 read_file 偏移读。
// 阈值由调用方传入(从 ENGINE_POLICIES 解析),默认 8K = direct 的策略。
// P1-5: 传 tokenBudget(工具配额)时按校准系数反推字符上限,threshold 作为旧字符阈值兜底(取较小值)。
function truncateForModel(s: string, threshold = 8000, tokenBudget?: number, proto?: string): string {
  const cap = tokenBudget && tokenBudget > 0
    ? charCapForTokens(tokenBudget, coefFor(proto), threshold)
    : threshold;
  return truncateByCharCap(s, cap);
}

// 工具全文落盘后的回捞提示(路径 + grep_tool_output 用法),拼在截断结果尾部。
function spillNote(fullLen: number, spillFile: string): string {
  return `\n\n[工具输出全文 ${fullLen} 字符已落盘: ${spillFile}。被截断丢失的中段可用 grep_tool_output(pattern=…, file=此路径) 回捞]`;
}

// Detect "context too long" from a provider error (GLMError or raw). ponytail: OpenAI-compatible
// error wording varies by endpoint — match positively on context-window phrases.
// 2026-09 修复:旧正则含裸 `exceed|too long|上下文`,"rate limit exceeded"/"quota exceeded"
// 等 429/配额类错误会被误判为超长 → 触发三级 fallback 把历史砍到 1/4,一次限流摧毁会话上下文。
// 现在正向匹配上下文措辞 + 负向排除限流/配额/计费措辞(负向优先)。
const CTX_TOO_LONG_POS =
  /(context length|maximum context|context_window|context window|prompt is too|too long|上下文长度|上下文过长|上下文超长|上下文超出|上下文窗口|超出上下文)/i;
const CTX_TOO_LONG_NEG =
  /(rate.?limit|too many requests|429|quota|billing|insufficient|balance|max retries)/i;
export function isContextTooLong(e: unknown): boolean {
  const err = e as { kind?: string; code?: number; detail?: string; message?: string };
  if (err?.code === 413) return true;
  const text = `${err?.detail ?? ''} ${err?.message ?? ''}`;
  if (CTX_TOO_LONG_NEG.test(text)) return false;
  return CTX_TOO_LONG_POS.test(text);
}
