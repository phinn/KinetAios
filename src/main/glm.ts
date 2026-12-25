// LLM providers — SSE streaming over OpenAI-compatible and Anthropic protocols.
// Verbatim port of Swift GLMProvider.swift. Node global fetch + a web ReadableStream reader.
import type { ChatMsg, ConfigSnapshot, EmbedSnapshot } from '../shared/types';
import { getSettings, snapshot } from './settings';
import { withTrace } from './trace';
import { embedCached } from './embed-cache';
import { resolveModelCaps } from './model-caps';
import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';

// HTTP 错误原始体落盘:非 2xx 响应的 raw body 存 userData/http-errors/<ts>-<status>-<host>.txt。
// readErr 只解出「可读 message」,下家服务商换新格式还会裸 400(detail 空);落盘原始体
// = 终结「报错面目全非」这一整类事故,排查时可直接看文件。失败静默(增强不能阻断主流程)。
// / Persist raw HTTP error bodies for forensics; best-effort, never blocks the throw.
let httpErrSeq = 0;
function spillHttpError(resp: Response, raw: string): string | null {
  try {
    const base = process.env.KINET_HTTP_ERR_DIR || path.join(app.getPath('userData'), 'http-errors');
    fs.mkdirSync(base, { recursive: true });
    httpErrSeq = (httpErrSeq + 1) % 10000; // 同毫秒撞名防护(spillSeq 同款)
    let host = 'unknown';
    try { host = new URL(resp.url).host.replace(/[^a-z0-9.-]/gi, '_'); } catch { /* keep unknown */ }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(base, `${ts}-${httpErrSeq}-${resp.status}-${host}.txt`);
    const head = [`# ${resp.status} ${resp.statusText} ${resp.url}`, `# content-type: ${resp.headers?.get('content-type') ?? '(none)'}`, `# at: ${new Date().toISOString()}`, ''].join('\n');
    fs.writeFileSync(file, head + raw.slice(0, 200_000)); // 200KB 上限:错误体再大也没分析价值
    // 防膨胀:目录只留最近 50 份(错误体不是用户资产,与 spills 同滚动策略)
    const files = fs.readdirSync(base).filter((f) => f.endsWith('.txt')).sort();
    while (files.length > 50) {
      try { fs.unlinkSync(path.join(base, files.shift()!)); } catch { /* 竞态忽略 */ }
    }
    return file;
  } catch {
    return null;
  }
}

// Sanitize orphan surrogates from strings before JSON serialization.
// Node JSON.stringify turns lone surrogates (e.g. \uD83D from a truncated emoji) into literal
// "\ud83d" escapes — Python's json.loads faithfully restores them, then utf-8 encoding blows up
// with "surrogates not allowed". Replace them with U+FFFD at the source.
// 清洗孤儿 surrogate:截断的 emoji 半截字符(\uD83D 等)会导致 GLM 服务端 Python utf-8 编码崩溃。
function sanitizeStr(s: string): string {
  // TextEncoder.encode() replaces lone surrogates with U+FFFD, then decode back to string.
  // Valid surrogate pairs (full emoji) are preserved. Zero allocations beyond the encode/decode.
  return new TextDecoder().decode(new TextEncoder().encode(s));
}

function sanitizeMsgs(msgs: ChatMsg[]): ChatMsg[] {
  return msgs.map(m => {
    if (typeof m.content === 'string') return { ...m, content: sanitizeStr(m.content) };
    if (Array.isArray(m.content)) return { ...m, content: m.content.map(p => p.type === 'text' ? { ...p, text: sanitizeStr(p.text ?? '') } : p) };
    return m;
  });
}

export type ToolDef = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type ToolCall = { id: string; name: string; arguments: string };

export type Completion = {
  content: string;
  // 思维链全文(流式 reasoning 增量累积;不入 rawAssistant —— 历史回放不重发思考,协议如此)。
  reasoning?: string;
  toolCalls: ToolCall[];
  rawAssistant: ChatMsg; // OpenAI-format, fed back into AgentLoop history regardless of protocol
  tokensIn: number;
  tokensOut: number;
  // 缓存拆分(可选,Anthropic 协议原生 / OpenAI 协议 cached_tokens):
  // cacheRead ~10% 价、cacheCreation ~125% 价,tokensIn 仍含二者(总注入口径不变),
  // 拆分单列用于精确计价与明细浮层展示。0/缺省 = 无缓存或端点未报。
  cacheRead?: number;
  cacheCreation?: number;
};

export class GLMError extends Error {
  // cls 错误大类:network(超时/断连/5xx,换模型无用) / quota(429+额度类文案,含订阅周期上限) /
  // auth(401/402,换 key 才有用) / other。goal loop failover 只在 quota/auth 时切换模型。
  constructor(public kind: 'noKey' | 'http' | 'noBody', public code = 0, public detail = '', public cls: 'network' | 'quota' | 'auth' | 'other' = 'other') {
    super(kind === 'noKey' ? 'no API key' : kind === 'noBody' ? 'no response body' : `HTTP ${code}${detail ? `: ${detail}` : ''}`);
  }

  // 错误分类器:GLMError 看状态码,裸 Error 看文案关键词。quota 判定覆盖中英文额度话术
  // (「余额不足」/「usage limit」/「5 hour」等 —— 各家订阅制 5h 窗口文案不统一,只能关键词扫)。
  static classify(e: unknown): 'network' | 'quota' | 'auth' | 'other' {
    if (e instanceof GLMError) return GLMError.classifyText(e.code, e.detail);
    const msg = e instanceof Error ? e.message : String(e);
    if (/(^|[^\d.])4\d{2}([^\d]|$)/.test(msg) && /余额|quota|limit|insufficient|usage|额度|上限|5\s*hour|5\s*小时|5h/i.test(msg)) return 'quota';
    if (/余额不足|使用上限|配额|额度|usage limit|quota|insufficient|5\s*hour|5\s*小时|rate.?limit/i.test(msg)) return 'quota';
    if (/401|403|unauthorized|invalid.?api.?key/i.test(msg)) return 'auth';
    // 超时/中断要中英都认:「首字节超时 120s」是中文文案,漏了会被判成 other —— other 在
    // goal loop 里既不重试也不 failover,直接停机(2026-09-12 过夜任务实际踩坑:5h 窗口打满
    // 后服务端收请求不回响应头 → 首字节超时 → other → 停,没切链)。
    // Timeout/hang must match Chinese wording too — a TTFB hang is exactly what an
    // exhausted 5h-window endpoint looks like; 'other' would stop the loop, not fail over.
    if (/(^|[^\d.])5\d{2}([^\d]|$)/.test(msg) || /timeout|超时|ECONNRESET|ENOTFOUND|ECONNREFUSED|fetch failed|network|aborted|中断/i.test(msg)) return 'network';
    return 'other';
  }

  // 状态码 + 响应文本 → 分类。429 一律当 quota(failover 换模型):凡是 429 都意味着当前
  // 供给方短时间内进不来量 —— 不管是账号额度耗尽还是全局限流,退避重试都解不了(过夜场景
  // 等 5h 窗口重置纯属浪费),切链才有意义。纯瞬时限流由 glm 层 RETRYABLE_STATUS 先消化。
  static classifyText(code: number, detail: string): 'network' | 'quota' | 'auth' | 'other' {
    if (code === 401 || code === 402 || code === 403) return 'auth';
    if (code === 429) return 'quota';
    if (code >= 500 || code === 529) return 'network';
    return 'other';
  }
}

// 读 HTTP 错误响应里的可读信息(400 时点明原因 —— max_tokens 过大 / reasoning 不支持 / 模型 id 错 等)。
// 兼容三种格式:OpenAI 标准 {error:{message}}、通用 {message}、MiniMax 原生
// {base_resp:{status_code,status_msg}}(历史实测:1302 限流/1210 图片/1301 内容安全都走这个,
// 修前 stringify 兜底吐整坨 JSON,报错不可读)。
// / Read readable info from an HTTP error body. Understands OpenAI {error:{message}},
// generic {message} and MiniMax-native {base_resp:{status_code,status_msg}}.
// raw body 顺带交回(调用方落盘用);detail 为可读 message。raw 读失败 → ''。
// / Returns {detail, raw} — caller persists raw for forensics.
async function readErrRaw(resp: Response): Promise<{ detail: string; raw: string }> {
  try {
    // 一次性读 text 再手动解析:body 只能消费一次,先 json() 炸掉后 text() 拿到的是空串
    // (踩过:阿里 anthropic 兼容端点流式 400 的 body 是 SSE 形态 event:error\ndata:{...},
    //  content-type 还是 text/event-stream,json() 必炸 → 旧实现 detail 恒空,用户只看到裸 400)。
    const raw = await resp.text();
    const detail = readErrText(raw);
    return { detail, raw };
  } catch {
    return { detail: '', raw: '' };
  }
}

// 纯解析:raw → 可读 message。SSE / JSON / MiniMax base_resp 三形态通吃。
function readErrText(raw: string): string {
  try {
    // SSE 错误体:逐行找 data: 前缀,解析出内层 JSON
    if (raw.includes('event:') || raw.includes('data:')) {
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (t.startsWith('data:')) {
          try {
            const j = JSON.parse(t.slice(5).trim()) as Record<string, any>;
            const msg = (j?.message as string) || (j?.error?.message as string);
            if (msg) return `${j?.code ? `[${j.code}] ` : ''}${msg}`;
          } catch { /* 下一行 */ }
        }
      }
    }
    const j = JSON.parse(raw) as Record<string, any>;
    const err = j?.error as Record<string, unknown> | undefined;
    const base = j?.base_resp as Record<string, unknown> | undefined; // MiniMax 原生错误壳
    if (base && (base.status_msg || base.status_code !== undefined)) {
      return `[${base.status_code}]${base.status_msg ? ` ${String(base.status_msg)}` : ''}`;
    }
    return (err?.message as string) || (j?.message as string) || (typeof j === 'string' ? j : JSON.stringify(j).slice(0, 300));
  } catch {
    return ''; // 非 JSON、非 SSE → 无 detail 可给(raw 仍会落盘)
  }
}

// Retry:只覆盖"建连 → 拿到 200 响应"这一段。SSE 流一旦开始就不能重试(会重复 token),
// 所以 stream 解析不在重试范围内。网络异常 / 429 / 5xx 指数退避重试 MAX_RETRY 次。
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);
const MAX_RETRY = 3;

// 账户级 RPM 限流退避:1s/2s/4s 的秒级三连发对 MiniMax [1302] 这类账户限流是火上浇油
// (2026-09~10 历史错误池:20+ 次秒级退避烧尽后整 turn 报错)。这类限流窗口是分钟级,
// 用长曲线 2s/8s/30s,并优先尊重 Retry-After 响应头(服务端明确给了等待时间就照办)。
// Account-level rate limit backoff: short bursts only make [1302]-style throttling worse;
// use a long curve (2s/8s/30s) and honor Retry-When present.
function accountLimitBackoffMs(attempt: number, retryAfter: string | null): number {
  if (retryAfter) {
    const s = Number(retryAfter);
    if (Number.isFinite(s) && s > 0 && s <= 300) return s * 1000; // 5 分钟内的建议照办,离谱值忽略
  }
  const curve = [2_000, 8_000, 30_000];
  const base = curve[Math.min(attempt, curve.length - 1)];
  return Math.round(base * (0.85 + Math.random() * 0.3)); // ±15% jitter
}

function backoffMs(attempt: number): number {
  const base = 1000 * 2 ** attempt; // 1s / 2s / 4s
  return Math.min(base * (0.75 + Math.random() * 0.5), 30_000); // ±25% jitter(主进程 Math.random 可用)
}

// 429 detail 是否账户级限流特征(非瞬时突发):MiniMax [1302] 中文话术 / 英文 rate limit 措辞。
// 命中即走 accountLimitBackoffMs 长退避;纯突发限流仍用普通曲线。
function isAccountRateLimit(code: number, detail: string): boolean {
  if (code !== 429) return false;
  return /1302|速率限制|rate.?limit|too many requests/i.test(detail);
}

// 硬额度耗尽(订阅周期/积分)vs 瞬时限流:前者退避到天荒地老也不会恢复,
// 重试只会把用户晾在那里等 3×(2s/8s/30s)。命中即不重试,直接给出可执行建议。
// Hard quota exhaustion (billing window / credits) never recovers by waiting.
const QUOTA_EXHAUSTED_RE =
  /用量上限|额度已?(用尽|耗尽|不足)|余额不足|积分不足|充值|quota.{0,20}(exceed|exhaust|insufficient)|insufficient.{0,20}(quota|credit|balance)|credit balance|token plan.{0,20}(limit|上限)/i;
export function isQuotaExhausted(text: string): boolean {
  return QUOTA_EXHAUSTED_RE.test(text);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    let t: ReturnType<typeof setTimeout>;
    const onAbort = (): void => { clearTimeout(t); reject(new Error('aborted')); };
    // 到点 resolve 时自摘监听:调用方(fetchUntil200 重试退避)不清理,
    // 留着会在 turn signal 上堆积死监听器(2026-11-03 事故)。
    t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 建连 + 拿到 200:可重试状态码/网络错退避重试;不可重试(400/401/404 等)或耗尽则抛 GLMError。
// 返回值附带 dispose():流消费完毕后由调用方调用,摘掉外层 abort 桥接监听。
// ⚠️ dispose 必须调用:每个 ReAct step 都会走到这里,监听器挂在整轮 turn 的 signal 上,
// 若正常完成不摘,长 turn 十几步就累积 10+ 个死监听器 → Node MaxListenersExceededWarning(2026-11-03 事故)。
// ⚠️ dispose 也不能提前到 headers 一到就调(2026-11-03 停止失效事故):resp.body 挂在
// ttfbCtrl.signal 上,监听器摘早了用户 abort 传导不到 body 流 → 点「停止」后 token
// 照吐照计费到服务端发完。所以摘除时机 = 流消费完(或本函数抛错)。
// / fetch-until-200 with retry. Returns { resp, dispose }: call dispose() after the body
// stream is fully consumed to detach the outer-abort bridge listener (per-step leak fix),
// but never earlier — resp.body hangs off the internal controller, so disposing at
// headers-arrival breaks Stop() propagation (billing-until-server-finishes incident).
async function fetchUntil200(
  url: string,
  init: RequestInit,
): Promise<{ resp: Response; dispose: () => void }> {
  // signal 从 init.signal 提取,用于重试逻辑判断(不重复传参)。
  const signal = init.signal as AbortSignal | undefined;
  // 首字节看门狗:fetch() 阶段(建连/排队/请求体上传/等服务端回头)没有任何超时覆盖,
  // 服务端收下请求但迟迟不发响应头时 fetch 永挂 → turn 永远 running 且无事件。
  // 与 sseLines 的流静默看门狗互补:那个管「headers 之后断流」,这个管「headers 之前」。
  // 到点 abort 专用 controller(fetch 按 signal.reason 抛非 AbortError → 走可重试网络错退避);
  // headers 一到就撤表,不影响正常长流。用户 abort(signal)经桥接监听实时传导。
  // / TTFB watchdog: fetch() itself has no timeout — a server that accepts the request but
  // never responds would hang the turn forever. Fired per attempt, cleared once headers arrive.
  const TTFB_TIMEOUT_MS = 120_000;
  // 桥接监听(用户 signal → ttfbCtrl):每个 attempt 重挂,成功拿到 200 后保留给
  // dispose 摘除;重试/抛错路径在 finally 里立即摘,防 signal 上堆积。
  let detachBridge: (() => void) | null = null;
  try {
    for (let attempt = 0; ; attempt++) {
      let resp: Response | undefined;
      const ttfbCtrl = new AbortController();
      const ttfbTimer = setTimeout(() => ttfbCtrl.abort(new Error(`首字节超时 ${TTFB_TIMEOUT_MS / 1000}s(服务端已收请求但无响应,已中断重试)`)), TTFB_TIMEOUT_MS);
      const onOuterAbort = (): void => ttfbCtrl.abort(signal?.reason);
      signal?.addEventListener('abort', onOuterAbort, { once: true });
      detachBridge = signal ? () => signal.removeEventListener('abort', onOuterAbort) : null;
      try {
        resp = await fetch(url, { ...init, signal: ttfbCtrl.signal });
      } catch (e) {
        if (attempt < MAX_RETRY && !signal?.aborted) { await sleep(backoffMs(attempt), signal); continue; }
        throw e;
      } finally {
        clearTimeout(ttfbTimer); // headers 已到(或已抛错)→ 撤首字节看门狗,流阶段交给 sseLines
        if (resp === undefined || resp.status !== 200) { detachBridge?.(); detachBridge = null; } // 非终态(重试/抛错)立即摘;200 交给 dispose
      }
      if (resp.status === 200) {
        // 移交桥接监听给 dispose:外层 finally 看到null 不会误摘,
        // 调用方流消费完才真正摘除(保住用户 abort → body 流的传导链)。
        const disposeBridge = detachBridge;
        detachBridge = null;
        return {
          resp,
          dispose: () => { disposeBridge?.(); },
        };
      }
      // raw 原始体落盘 + detail 提取:服务商换怪格式 readErr 提不出 message 时(裸 400 事故),
      // 文件里永远有原文。detail 尾部带文件路径,UI 报错即可见。
      const { detail: detail0, raw: rawBody } = await readErrRaw(resp);
      let detail = detail0;
      const spilled = spillHttpError(resp, rawBody);
      if (spilled) detail = `${detail}${detail ? ' ' : ''}(raw 已存: ${spilled})`;
      // 429 + 额度类文案 = 硬上限:不重试(重试只会拖 40s+ 仍失败),直接抛给上层报可执行建议。
      const hardQuota = resp.status === 429 && isQuotaExhausted(detail);
      if (hardQuota) {
        throw new GLMError('http', resp.status, `${detail}\n💡 额度/套餐已用尽,重试不会恢复 —— 请升级套餐、购买积分,或在设置里切换到其他模型/profile。`, 'quota');
      }
      if (RETRYABLE_STATUS.has(resp.status) && attempt < MAX_RETRY && !signal?.aborted) {
        // 账户级限流(429+[1302] 特征)用分钟级长退避,并优先服务端 Retry-After
        const wait = isAccountRateLimit(resp.status, detail)
          ? accountLimitBackoffMs(attempt, resp.headers?.get('retry-after'))
          : backoffMs(attempt);
        await sleep(wait, signal);
        continue;
      }
      throw new GLMError('http', resp.status, detail, GLMError.classifyText(resp.status, detail));
    }
  } finally {
    // 兜底:任何抛错路径(含 readErr 抛、sleep abort 抛)都确保桥接监听被摘。
    detachBridge?.();
  }
}

export interface Provider {
  streamComplete(
    messages: ChatMsg[],
    tools: ToolDef[],
    snap: ConfigSnapshot,
    signal: AbortSignal,
    onToken: (t: string, kind?: 'answer' | 'reason') => void,
  ): Promise<Completion>;
}

export function currentProvider(snap: ConfigSnapshot): Provider {
  const p = snap.apiProtocol === 'anthropic' ? new AnthropicProvider() : new OpenAICompatibleProvider();
  // 轨迹录制/重放(KINET_TRACE_FILE / KINET_REPLAY_FILE);两者都没设时原样返回,零开销
  return withTrace(p);
}

// MARK: embeddings —— OpenAI 兼容 /v1/embeddings。走独立的 EmbedSnapshot(embedBaseURL/embedApiKey/embedModel)。
// 默认:留空时自动跟随主接口,model=embedding-3(GLM 智谱),Ollama 自动切 nomic-embed-text。
// Anthropic 协议无 embedding 端点 → 抛错。失败时上层(TaskManager / recall_memory)兜底走 FTS5,不阻塞主流程。
export async function embed(texts: string[], snap: ConfigSnapshot, signal?: AbortSignal): Promise<number[][]> {
  // 读独立 embedding 配置
  const { embedSnapshot } = await import('./settings');
  const esnap: EmbedSnapshot = embedSnapshot();
  // Anthropic 协议不支持 embeddings。但两个已知例外不抛:
  // ① 端点本身是 OpenAI 兼容(含 /v1 或 :11434 Ollama);
  // ② 智谱 anthropic 网关(/api/anthropic)→ 同厂商的 /api/paas/v4 有 embeddings 端点,
  //    自动改写(baseURL 留空跟随主接口的场景)。2026-09-22 修复:修前 /api/anthropic
  //    不含 '/v1' 子串 → 守卫必抛 → 所有记忆从入库起就没有向量(0/18577),
  //    embedding 召回/语义去重/加权重排整条链静默退化为 LIKE 子串匹配。
  let { baseURL } = esnap;
  const isOpenAICompat = /\/v\d/.test(baseURL) || baseURL.includes(':11434');
  if (snap.apiProtocol === 'anthropic' && !isOpenAICompat) {
    if (/\/api\/anthropic\/?$/.test(baseURL)) {
      baseURL = baseURL.replace(/\/api\/anthropic\/?$/, '/api/paas/v4');
    } else {
      throw new Error('Anthropic 协议不支持 embeddings,请在设置中配置独立的 Embedding 接口');
    }
  }
  // OPT-2: 同 (endpoint, model, text) 命中缓存不再发 HTTP;同批重复文本只请求一次。
  const cacheKey = (t: string): string => `${baseURL}|${esnap.model}|${t}`;
  return embedCached(texts, cacheKey, async (missing) => {
    const resp = await fetch(`${baseURL}/embeddings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${esnap.apiKey || 'ollama'}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: esnap.model, input: missing }),
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`embeddings HTTP ${resp.status}: ${txt.slice(0, 200)}`);
    }
    const json = (await resp.json()) as { data: Array<{ embedding: number[] }> };
    return json.data.map((d) => d.embedding);
  });
}

// MARK: cost — rough USD price table. Same logic as Swift AgentLoop.priceUSD.
// 缓存计价(2026-10):tokensIn 拆出 cacheRead(~10% 价)/ cacheCreation(~125% 价)后,
// 剩余新鲜 input 按全价计 —— 修正此前 cache_read 全按 input 价导致成本系统性高估。
// 缺省(旧调用方/无缓存)行为与旧版完全一致。
// P0-3 起价格优先查模型能力目录(按模型走,不再全按 GLM 价):
//   - 用户在设置里显式改过全局单价(≠ 默认 0.07/0.21)→ 仍以用户设置为准(兼容旧的自定价用法);
//   - 否则命中目录(内置表 / userData/model-caps.json)→ 用目录价;
//   - 未命中目录 → 旧逻辑(glm* 0.07/0.21,其它 0.07/0.21 若设置了价,否则 3.0/15.0)。
const DEFAULT_PRICE_IN = 0.07;
const DEFAULT_PRICE_OUT = 0.21;

export function pricePerMTok(model: string): { inPerM: number; outPerM: number; source: 'settings' | 'catalog' | 'default' } {
  const s = getSettings();
  const m = String(model ?? '').toLowerCase();
  const isGLM = m.startsWith('glm');
  const explicit = Math.abs((s.priceInPerMTok ?? DEFAULT_PRICE_IN) - DEFAULT_PRICE_IN) > 1e-9 || Math.abs((s.priceOutPerMTok ?? DEFAULT_PRICE_OUT) - DEFAULT_PRICE_OUT) > 1e-9;
  if (!explicit) {
    try {
      const caps = resolveModelCaps(model, s);
      if (caps.matched) return { inPerM: caps.priceIn, outPerM: caps.priceOut, source: 'catalog' };
    } catch { /* 目录不可用 → 走旧逻辑 */ }
    const defIn = isGLM ? DEFAULT_PRICE_IN : s.priceInPerMTok > 0 ? s.priceInPerMTok : 3.0;
    const defOut = isGLM ? DEFAULT_PRICE_OUT : s.priceOutPerMTok > 0 ? s.priceOutPerMTok : 15.0;
    return { inPerM: defIn, outPerM: defOut, source: 'default' };
  }
  const inPerM = s.priceInPerMTok > 0 ? s.priceInPerMTok : isGLM ? DEFAULT_PRICE_IN : 3.0;
  const outPerM = s.priceOutPerMTok > 0 ? s.priceOutPerMTok : isGLM ? DEFAULT_PRICE_OUT : 15.0;
  return { inPerM, outPerM, source: 'settings' };
}

export function priceUSD(model: string, tokensIn: number, tokensOut: number, cacheRead = 0, cacheCreation = 0): number {
  const { inPerM, outPerM } = pricePerMTok(model);
  const inRate = inPerM / 1_000_000;
  const outRate = outPerM / 1_000_000;
  const fresh = Math.max(tokensIn - cacheRead - cacheCreation, 0); // 新鲜 input(全价)
  return fresh * inRate + cacheRead * inRate * 0.1 + cacheCreation * inRate * 1.25 + tokensOut * outRate;
}

// Output cap by model family(P0-3:读模型能力目录 maxOutput;未命中目录 → GLM 16K / 其它 8K 兜底)。
export function maxTokensFor(model: string): number {
  try {
    const caps = resolveModelCaps(model);
    if (caps.matched && caps.maxOutput > 0) return caps.maxOutput;
  } catch { /* 目录不可用 → 下面兜底 */ }
  return model.toLowerCase().startsWith('glm') ? 16384 : 8192;
}

// Split a streamed response body into SSE data events.
// SSE 规范:事件以空行分帧;同一事件可含多行 "data:" → 按 RFC 用 "\n" 拼接后再交付。
// 此前只按 \n 切行,代理/网关把一个大 JSON 事件拆成多行 data: 时 JSON.parse 必失败静默丢帧。
// 兼容旧行为:非 SSE 的 NDJSON 行(无 "data:" 前缀、非注释)原样透传(Ollama 等)。
async function* sseLines(resp: Response): AsyncGenerator<string> {
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  // 流静默看门狗:连接建立后对端长时间既不发数据也不断开(网络半死/网关吞流)时,
  // 流静默看门狗:连接建立后对端长时间既不发数据也不断开(网络半死/网关吞流)时,
  // reader.read() 会永远挂起 → AgentLoop 永挂 → 三进程全闲、UI 永远 running。
  // 每收到一个 chunk 重置计时;超过 STALL_MS 无任何字节则抛错,交给上层重试/终止。
  // / Stall watchdog: if the stream goes silent (no bytes at all) for STALL_MS,
  // abort the read instead of awaiting forever. Thinking 模型静默期也远小于此值
  // (SSE 有 keep-alive 注释或心跳 chunk)。
  const STALL_MS = 300_000; // 5 分钟无字节 = 判死
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const stallReject = (reason: Error) => stallRejectRef(reason);
  let stallRejectRef: (reason: Error) => void = () => {};
  // 每收到一个 chunk 重新武装计时(先撤旧的再起新的)。
  // / Re-arm the timer on EVERY chunk (clear old, start new).
  // ⚠️ 不能只 clearTimeout 一次:那会让看门狗在首 chunk 后永久失效,
  // 流中途断流时 reader.read() 永挂 → turn 永远 running(2026-09-09 事故)。
  const armStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stallRejectRef(new Error(`流静默 ${STALL_MS / 1000}s(连接半死,已中断)`)), STALL_MS);
  };
  const stall = new Promise<never>((_, reject) => {
    stallRejectRef = reject;
    armStall(); // 连接建立起即计时 / start timing immediately
  });
  // SSE 帧聚合状态:data 行累积器(同帧多行 data: 用 \n 拼接)+ 是否出现过 "data:" 前缀
  // (出现过 = 真 SSE 流;整流无前缀 = NDJSON,按行透传)。
  let dataAcc: string[] = [];
  let sawDataPrefix = false;
  // 冲洗当前帧:有累积的 data 行 → 拼接 yield 并清空。
  const flushFrame = function* (): Generator<string> {
    if (dataAcc.length) {
      yield dataAcc.join('\n');
      dataAcc = [];
    }
  };
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), stall]);
      if (done) break;
      armStall(); // 收到数据 → 重置计时 / data received → reset timer
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('data:')) {
          sawDataPrefix = true;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            yield* flushFrame();
            yield '[DONE]';
          } else if (payload) {
            dataAcc.push(payload); // 同帧多行累积,空行时统一交付
          }
        } else if (line === '') {
          // 空行 = SSE 事件边界 → 冲洗累积帧
          if (sawDataPrefix) yield* flushFrame();
          else if (line !== undefined) { /* NDJSON 空行:跳过 */ }
        } else if (line.startsWith(':')) {
          /* SSE 注释行(: keep-alive)→ 忽略 */
        } else {
          // 无 data: 前缀的非空行 — NDJSON 流(Ollama)原样透传
          yield line;
        }
      }
    }
    if (buf.trim()) {
      // 残尾:按行语义处理一次(可能是不带换行的最后一行)
      const tail = buf.replace(/\r$/, '');
      if (tail.startsWith('data:')) {
        const payload = tail.slice(5).trim();
        if (payload && payload !== '[DONE]') dataAcc.push(payload);
        yield* flushFrame();
      } else {
        yield tail;
      }
    } else {
      yield* flushFrame(); // 流正常结束但最后帧无空行结尾 → 补冲
    }
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    // 确保释放 reader(abort/异常/break 时也清理,避免 TCP 连接泄漏)。
    // 先 releaseLock(让 body 可被再次获取或 GC),cancel 的 Promise fire-and-forget。
    // Node 16+ 的 releaseLock 在 cancel 未完成时调用是安全的(generator 即将终结)。
    try { reader.releaseLock(); } catch { /* already released */ }
    reader.cancel().catch(() => {});
  }
}

function intFrom(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return parseInt(v, 10) || 0;
  return 0;
}

// OpenAI-format assistant history entry (shared by both providers → consistent AgentLoop history).
function rawAssistant(content: string, toolCalls: ToolCall[]): ChatMsg {
  const raw: ChatMsg = { role: 'assistant', content };
  if (toolCalls.length) {
    raw.content = content || null;
    raw.tool_calls = toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: { name: tc.name, arguments: tc.arguments },
    }));
  }
  return raw;
}

// MARK: OpenAI-compatible (/chat/completions, Bearer)
class OpenAICompatibleProvider implements Provider {
  async streamComplete(
    messages: ChatMsg[],
    tools: ToolDef[],
    snap: ConfigSnapshot,
    signal: AbortSignal,
    // kind='reason' 标记思维链增量(GLM/DeepSeek 的 reasoning_content、Anthropic thinking、Ollama thinking 字段)。
    // 默认参数保持旧调用点(onToken only)兼容。
    onToken: (t: string, kind?: 'answer' | 'reason') => void,
  ): Promise<Completion> {
    // ponytail: 允许空 key —— Ollama(localhost:11434)不需 auth,其它服务会 401 自报错。
    // if (!snap.apiKey) throw new GLMError('noKey');

    // OpenAI 兼容端点(GLM 智谱 / DeepSeek / Qwen / OpenAI)均为自动前缀缓存:messages 开头的
    // system + 早期 history 每轮不变 → 命中缓存、低价计费。无需额外参数(只有 Anthropic 要 cache_control)。
    // 剥掉内部用的 _memory 标记字段 —— 它是 AgentLoop 用来保护记忆消息不被 trim 的标记,不该发到 API。
    const wireMsgs = sanitizeMsgs(messages.map(({ _memory, ...rest }) => rest));
    const body: Record<string, unknown> = { model: snap.model, messages: wireMsgs, stream: true };
    body.max_tokens = maxTokensFor(snap.model);
    // Streaming usually omits usage unless include_usage is set (final chunk then carries it).
    body.stream_options = { include_usage: true };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (snap.reasoning !== 'none') body.reasoning_effort = snap.reasoning;

    // Ollama 默认 num_ctx 只有 4096,系统提示 + 历史很容易超限报 400。
    // ⚠ Ollama 的 /v1/chat/completions (OpenAI 兼容层) 不透传 options.num_ctx,
    //    只能走原生 /api/chat 端点才能设置上下文窗口大小。
    const isOllama = /:11434\b/i.test(snap.baseURL) || /\/ollama\b/i.test(snap.baseURL);
    if (isOllama) {
      return ollamaStream(messages, tools, snap, signal, onToken, wireMsgs);
    }

    const { resp, dispose } = await fetchUntil200(`${snap.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        // Ollama(11434)不需要 key;留空就发 dummy,服务器忽略。其它服务一律 Bearer。
        Authorization: `Bearer ${snap.apiKey || 'ollama'}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    },
    );

    let content = '';
  let reasoning = '';
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let tokensIn = 0;
    let tokensOut = 0;
    // OpenAI 协议缓存拆分:prompt_tokens_details.cached_tokens(读缓存,~10% 价)
    let cacheRead = 0;

    for await (const payload of sseLines(resp)) {
      // sseLines 已剥 "data:" 前缀并聚合多行帧;'[DONE]' 哨兵直接透出
      if (!payload || payload === '[DONE]') {
        if (payload === '[DONE]') break;
        continue;
      }
      try {
        const obj = JSON.parse(payload) as Record<string, any>;
        if (obj.usage) {
          tokensIn = intFrom(obj.usage.prompt_tokens) || tokensIn;
          tokensOut = intFrom(obj.usage.completion_tokens) || tokensOut;
          // cached_tokens ⊂ prompt_tokens(总注入不变,拆出按 10% 价计)
          const cached = intFrom(obj.usage.prompt_tokens_details?.cached_tokens);
          if (cached > 0) cacheRead = cached;
        }
        const delta = obj.choices?.[0]?.delta;
        if (!delta) {
          // 流内错误帧显式抛错,不再 catch 静默吞掉(修前:{"error":...} 或 MiniMax
          // {base_resp:{status_code:1302,...}} 帧落进 catch{continue},流空转收尾,
          // 靠"空回复兜底"绕路,报错面目全非)。OpenAI 流内错误帧无 choices;
          // MiniMax 200 状态码下也用 base_resp 帧报错(不抛 HTTP 4xx)。
          // / In-stream error frames must surface, not vanish into catch{continue}.
          const st = obj.error?.status ?? obj.error?.code;
          const emsg = obj.error?.message ?? obj.error?.msg;
          const bresp = obj.base_resp;
          if (obj.error || (bresp && Number(bresp.status_code) >= 1000 && Number(bresp.status_code) !== 0)) {
            const text = bresp
              ? `[${bresp.status_code}] ${bresp.status_msg ?? ''}`.trim()
              : (typeof emsg === 'string' && emsg) || JSON.stringify(obj.error).slice(0, 200);
            throw new GLMError('http', Number(st) || (bresp ? 429 : 500), text, GLMError.classifyText(Number(st) || (bresp ? 429 : 500), text));
          }
          continue;
        }
        // 思维链增量(GLM-4.6+/DeepSeek-R1 等):reasoning_content 先于 content 到达。
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          onToken(delta.reasoning_content, 'reason');
        }
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onToken(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const fn = tc.function ?? {};
            const entry = calls.get(idx) ?? { id: '', name: '', args: '' };
            if (tc.id) entry.id = tc.id;
            if (fn.name) entry.name = fn.name;
            // args: OpenAI standard = streamed String fragments; some GLM endpoints = whole dict once.
            if (typeof fn.arguments === 'string') entry.args += fn.arguments;
            else if (fn.arguments && typeof fn.arguments === 'object') entry.args = JSON.stringify(fn.arguments);
            calls.set(idx, entry);
          }
        }
      } catch (e) {
        // 我们自己抛的 GLMError(流内错误帧)要继续向上传播,进 AgentLoop 的重试/failover 链;
        // 只有真正的 JSON 解析噪声(半帧/心跳/非 JSON)才吞掉继续。
        if (e instanceof GLMError) throw e;
        continue;
      }
    }
    dispose(); // 流消费完毕 → 摘外层 abort 桥接监听(每 ReAct 步挂 1 个,不摘会堆积成 MaxListeners 警告)

    const toolCalls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.name)
      .map((v) => ({ id: v.id, name: v.name, arguments: v.args }));
    return { content, reasoning: reasoning || undefined, toolCalls, rawAssistant: rawAssistant(content, toolCalls), tokensIn, tokensOut, cacheRead };
  }
}

// Ollama 原生 /api/chat 流式:每行一个 JSON(非 SSE),字段 message.content 做 token,
// tool_calls 在 message.tool_calls 里(非 streaming 时一次性返回)。
// 只有走原生端点才能设 options.num_ctx(OpenAI 兼容层 /v1/ 不透传 options)。

// ── 同模型并发闸(可配并发数信号量) / Per-model semaphore gate ────────────────
// Ollama 单 runner 多 slot(OLLAMA_NUM_PARALLEL),KV cache 按 slot×num_ctx 预分配;
// 客户端在途请求数一旦超过服务端 slot 数,Ollama 会【再加载一份同模型】挤爆 VRAM。
// 这里按 baseURL+model 做信号量:同模型最多 N 个在途请求(N=settings.ollamaParallel,
// 默认 1=串行;设成服务端 OLLAMA_NUM_PARALLEL 的值即可真并发,如 96GB Studio = 6)。
// 闸粒度 = 单次 HTTP 流(发起到读完),请求从不嵌套,无死锁;
// 排队中收到 abort 的请求从等待队列摘除,直接跳过不再发出。Map 按 distinct model 数有界。
// / Per-(baseURL, model) semaphore: cap in-flight requests at settings.
// ollamaParallel (default 1) to match server-side OLLAMA_NUM_PARALLEL slots —
// exceeding it makes Ollama load a second copy of the model. Aborted waiters are
// removed from the queue and skip their turn. Bounded by distinct model count.
const ollamaGates = new Map<string, { active: number; waiters: Array<{ grant: () => void; dead: boolean }> }>();
async function withOllamaGate<T>(key: string, limit: number, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  let gate = ollamaGates.get(key);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    ollamaGates.set(key, gate);
  }
  const g = gate;
  // held = 我占着一个闸位(active 已为我 +1,或由前手移交)。
  // / held = I own a slot (counted in active, or handed off by a predecessor).
  let held = false;
  // 默认 no-op:闭包内赋值不会被 TS CFA 追踪,non-null 默认值保证 finally 总可调用。
  // / Default no-op: closure assignment isn't tracked by TS CFA; a non-null
  // default keeps the finally-call always typed callable.
  let detach: () => void = () => {};
  await new Promise<void>((resolve) => {
    if (g.active < limit) { g.active++; held = true; resolve(); return; }
    const waiter = {
      dead: false,
      grant: (): void => { held = true; resolve(); },
    };
    g.waiters.push(waiter);
    // 排队中被 abort → 自摘出队并醒来;未持闸位,finally 不做移交/归还。
    // / Aborted while queued → unqueue self and wake; no slot owned → no handoff.
    const onAbort = (): void => {
      if (held) return; // 已在跑:abort 由 fetch(signal) 自然传导 / already running
      waiter.dead = true;
      const i = g.waiters.indexOf(waiter);
      if (i >= 0) g.waiters.splice(i, 1);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    detach = (): void => signal.removeEventListener('abort', onAbort);
  });
  try {
    if (signal.aborted || !held) throw new Error('aborted');
    return await fn();
  } finally {
    detach();
    if (held) {
      // 释放:优先把闸位移交队首等待者(active 不变);无人接手则归还计数,全空删 key。
      // / Release: hand the slot to the head waiter (active unchanged); else
      // decrement; drop the key when fully idle so the Map stays bounded.
      const next = g.waiters.shift();
      if (next) next.grant();
      else {
        g.active--;
        if (g.active === 0 && g.waiters.length === 0) ollamaGates.delete(key);
      }
    }
  }
}

// Ollama 原生 /api/chat 不接受 OpenAI 多模态 content 数组:Go 侧 Message.Content 是
// string 类型,数组直接 400 "cannot unmarshal array ... ChatRequest.messages.content
// of type string"。带图消息(截图/粘贴图)一进当轮历史,后续每轮请求都会 400 ——
// 表现为「上下文一长就报错」。发送前统一扁平化:
//   - text parts        → 顺序拼接为字符串 content
//   - user/assistant 图 → data: base64 剥出,放消息级 images[](Ollama 原生视觉格式,
//                          llava/qwen-vl 等视觉模型走该字段;纯文本模型由服务端报可读错误)
//   - tool 消息图       → 文本占位(tool 历史整个 ReAct 循环存活,塞 base64 会每轮重发
//                          烧 token;且 Ollama 对 tool 消息 images 的支持依赖模型模板,不可靠)
// Ollama's native /api/chat cannot take OpenAI multimodal content arrays — the Go
// struct types Content as string and 400s on arrays, so any image-bearing message
// 400s every round it stays in history. Flatten before send: text parts concatenate
// into content; images on user/assistant messages become base64 entries in the
// message-level images[] (Ollama's native vision field); images on tool messages
// degrade to a text note (tool history persists the whole loop — re-sending base64
// every round burns tokens, and tool-message images depend on model templates).
function ollamaFlattenContent(m: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(m.content)) return m;
  const texts: string[] = [];
  const images: string[] = [];
  for (const p of m.content as Array<{ type: string; text?: string; image_url?: { url?: string } }>) {
    if (p.type === 'text' && p.text) texts.push(p.text);
    else if (p.type === 'image_url' && p.image_url?.url) {
      if (m.role === 'tool') { texts.push('[图片已省略:视觉内容不随工具结果回传]'); continue; }
      const dm = /^data:[^;,]+;base64,([A-Za-z0-9+/=\s]+)$/.exec(p.image_url.url);
      if (dm) images.push(dm[1].replace(/\s+/g, ''));
      else texts.push(`[图片无法传递: ${p.image_url.url.slice(0, 120)}]`);
    }
  }
  const out: Record<string, unknown> = { ...m, content: texts.join('\n') };
  if (images.length) out.images = images;
  return out;
}

async function ollamaStream(
  _messages: ChatMsg[],
  tools: ToolDef[],
  snap: ConfigSnapshot,
  signal: AbortSignal,
  onToken: (t: string, kind?: 'answer' | 'reason') => void,
  wireMsgs: Record<string, unknown>[],
): Promise<Completion> {
  // Ollama 原生端点要求 tool_calls[].function.arguments 是 JSON **对象**,不接受
  // OpenAI 格式的字符串 —— 原样回灌会在第二轮(带工具往返历史)报
  // HTTP 400 "Value looks like object, but can't find closing '}' symbol"
  // (服务端 buger/jsonparser 把 string 当 object 扫描)。发送前统一转成对象。
  // Ollama's native endpoint demands object-typed tool arguments, unlike the
  // OpenAI wire format — convert string arguments back to parsed objects.
  //
  // 同理 content 数组(截图/图片附件的多模态格式)也不认 —— 原生 ChatRequest.content
  // 只收 string,图片要放消息级 images 字段(base64,不带 data: 前缀)。带图消息一旦进
  // history,之后每轮请求都会带上它 → 每轮 400 "cannot unmarshal array into ... content"。
  // content 数组扁平化必须在 tool_calls 参数转换之后套一层(数组是另一条 400 路径)。
  // / Flatten multimodal content arrays AFTER the tool_calls conversion (the array is
  // / a separate 400 path from string-typed tool arguments).
  const ollamaMsgs = wireMsgs.map(ollamaFlattenContent).map((m) => {
    let msg = m;
    if (Array.isArray((m as { content?: unknown }).content)) {
      const parts = (m as { content: Array<{ type: string; text?: string; image_url?: { url: string } }> }).content;
      const texts: string[] = [];
      const images: string[] = [];
      for (const p of parts) {
        if (p.type === 'text' && p.text) texts.push(p.text);
        else if (p.type === 'image_url' && p.image_url?.url) {
          const b64 = p.image_url.url.replace(/^data:image\/[\w.+-]+;base64,/, '');
          if (b64 !== p.image_url.url && b64) images.push(b64); // 只收 data: URL;http 远图原生端点不拉,丢弃
        }
      }
      msg = { ...m, content: texts.join('\n'), ...(images.length ? { images } : {}) };
    }
    if (!Array.isArray((msg as { tool_calls?: unknown[] }).tool_calls)) return msg;
    return {
      ...msg,
      tool_calls: ((msg as { tool_calls: Array<Record<string, unknown>> }).tool_calls).map((tc) => {
        const fn = (tc.function ?? {}) as { name?: string; arguments?: unknown };
        if (typeof fn.arguments !== 'string') return tc;
        let parsed: unknown = {};
        try { parsed = JSON.parse(fn.arguments); } catch { /* 非法 JSON → 空对象,宁可丢参不可 400 */ }
        if (parsed === null || typeof parsed !== 'object') parsed = {};
        return { ...tc, function: { ...fn, arguments: parsed } };
      }),
    };
  });
  const body: Record<string, unknown> = {
    model: snap.model,
    messages: ollamaMsgs,
    stream: true,
    keep_alive: '30m',
    // num_ctx 与并发数联动:KV cache 按 slot×num_ctx 预分配,
    // ollamaParallel × num_ctx 过大时服务端会 OOM/杀 runner。
    // / num_ctx scales with parallelism: KV cache is pre-allocated per
    // slot×num_ctx; a too-large product OOMs the server and kills the runner.
    options: { num_ctx: getSettings().ollamaNumCtx || 32768 },
  };
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters },
    }));
  }

  // /api/chat 端点:从 baseURL 去掉 /v1 后缀,加上 /api/chat。
  const base = snap.baseURL.replace(/\/v1\/?$/, '');
  const gateKey = `${base}|${snap.model}`;
  // 并发上限对齐服务端 OLLAMA_NUM_PARALLEL(设置里可调,默认 1=串行)。
  // / Concurrency cap mirrors server-side OLLAMA_NUM_PARALLEL (setting, default 1).
  const limit = Math.max(1, getSettings().ollamaParallel || 1);
  return withOllamaGate(gateKey, limit, signal, () => ollamaStreamInner(base, body, signal, onToken));
}

// 闸内实际执行:fetch + NDJSON 流解析(原 ollamaStream 主体)。
// / Inner body: fetch + NDJSON stream parsing (runs inside the serialization gate).
async function ollamaStreamInner(
  base: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  onToken: (t: string, kind?: 'answer' | 'reason') => void,
): Promise<Completion> {
  const { resp, dispose } = await fetchUntil200(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify(body),
    signal,
  });

  let content = '';
  let reasoning = '';
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let tokensIn = 0;
  let tokensOut = 0;
  // OpenAI 协议缓存拆分(同流式路径):cached_tokens ⊂ prompt_tokens
  let cacheRead = 0;

  const reader = resp.body?.getReader();
  if (!reader) throw new GLMError('noBody');
  const decoder = new TextDecoder();
  let buf = '';
  // 流静默看门狗(同 sseLines):连接半死时 reader.read() 永挂。
  // ⚠️ 每 chunk 重置计时,不能首 chunk 后撤销 —— 否则中途断流时永挂(2026-09-09 事故)。
  const STALL_MS = 300_000;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let stallRejectRef: (reason: Error) => void = () => {};
  const armStall = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stallRejectRef(new Error(`流静默 ${STALL_MS / 1000}s(连接半死,已中断)`)), STALL_MS);
  };
  armStall();

  try {
    const stall = new Promise<never>((_, reject) => {
      stallRejectRef = reject;
    });
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stall]);
      if (done) break;
      armStall(); // 收到数据 → 重置计时 / data received → reset timer
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as Record<string, any>;
          if (obj.done && obj.total_duration !== undefined) {
            // 最终统计行
            tokensIn = intFrom(obj.prompt_eval_count) || tokensIn;
            tokensOut = intFrom(obj.eval_count) || tokensOut;
            break;
          }
          const msg = obj.message;
          if (!msg) continue;
          // Ollama 原生 /api/chat:thinking 字段承载思维链(深度思考模型,如 qwen3-r1 系)。
          if (typeof msg.thinking === 'string' && msg.thinking) {
            reasoning += msg.thinking;
            onToken(msg.thinking, 'reason');
          }
          if (typeof msg.content === 'string' && msg.content) {
            content += msg.content;
            onToken(msg.content);
          }
          if (Array.isArray(msg.tool_calls)) {
            for (let i = 0; i < msg.tool_calls.length; i++) {
              const tc = msg.tool_calls[i];
              const fn = tc.function ?? {};
              calls.set(i, {
                id: tc.id ?? '',
                name: fn.name ?? '',
                args: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
              });
            }
          }
        } catch { /* skip malformed line */ }
      }
    }
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    // 必须释放 reader:否则底层 TCP 连接挂着,abort 后流不真正关闭。
    // Must release+cancel reader — otherwise TCP connection leaks and abort doesn't close the stream.
    try { reader.releaseLock(); } catch { /* already released */ }
    await reader.cancel().catch(() => {});
    dispose(); // 流消费完毕 → 摘外层 abort 桥接监听(防 turn signal 上死监听器堆积)
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.name)
    .map((v) => ({ id: v.id, name: v.name, arguments: v.args }));
  return { content, reasoning: reasoning || undefined, toolCalls, rawAssistant: rawAssistant(content, toolCalls), tokensIn, tokensOut, cacheRead };
}
// image_url → Anthropic image block。data: URL 的 payload 必须是纯 base64 才转 base64 source;
// 畸形 data: URL(含换行/非 base64 字符)降级丢弃 —— GLM 会把它映射成缺 file_url 的 file 块 → 400 [1214]。
function anthImagePart(p: { image_url?: { url: string } }): { type: 'image'; source: Record<string, string> } | null {
  const url = p.image_url?.url ?? '';
  const m = url.match(/^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2].replace(/\s+/g, '') } };
  if (/^data:/.test(url)) return null; // 畸形 data: URL → 丢弃图片,保留文本
  return { type: 'image', source: { type: 'url', url } };
}

// MARK: Anthropic protocol (/v1/messages, x-api-key + anthropic-version). Bidirectional OpenAI↔Anthropic.
class AnthropicProvider implements Provider {
  async streamComplete(
    messages: ChatMsg[],
    tools: ToolDef[],
    snap: ConfigSnapshot,
    signal: AbortSignal,
    onToken: (t: string, kind?: 'answer' | 'reason') => void,
  ): Promise<Completion> {
    if (!snap.apiKey) throw new GLMError('noKey');

    // 1) OpenAI messages → Anthropic (system separate; consecutive tool msgs merge into one user tool_result block)
    const cleanMessages = sanitizeMsgs(messages);
    const systemParts: string[] = [];
    const anth: any[] = [];
    for (const m of cleanMessages) {
      const role = m.role;
      const content = (typeof m.content === 'string' ? m.content : '') ?? '';
      if (role === 'system') systemParts.push(content);
      else if (role === 'user') {
        // 多模态:content 可能是 ContentPart[](含 image_url)。转 Anthropic 格式(image_url→image,source)。
        let anthContent: any[];
        if (Array.isArray(m.content)) {
          anthContent = (m.content as Array<{ type: string; text?: string; image_url?: { url: string } }>).map((p) => {
            if (p.type === 'text') return { type: 'text', text: p.text ?? '' };
            if (p.type === 'image_url' && p.image_url) return anthImagePart(p) ?? { type: 'text', text: '' };
            return { type: 'text', text: '' };
          });
        } else {
          anthContent = [{ type: 'text', text: content }];
        }
        // Anthropic 要求 user/assistant 严格交替。_memory 记忆块消息(现插在尾部,紧跟
        // userInput)与倒数第二条 user 相邻 —— 合并进上一条 user,同时保持交替约束。
        // 安全:合并时保留 last 已有的 content blocks(含图片),只追加新 blocks。
        // Security: preserve existing content blocks (including images) when merging.
        const last = anth[anth.length - 1];
        if (last && last.role === 'user') {
          if (Array.isArray(last.content)) {
            // 已是数组(可能含图片)→ 直接追加新 blocks
            last.content.push(...anthContent);
          } else if (typeof last.content === 'string' && last.content) {
            // 字符串 content → 转为数组保留原文,再追加新 blocks(图片不丢失)
            last.content = [{ type: 'text', text: last.content }, ...anthContent];
          } else {
            // content 为空/null → 直接用新 blocks
            last.content = anthContent;
          }
        } else {
          anth.push({ role: 'user', content: anthContent });
        }
      }
      else if (role === 'assistant') {
        const blocks: any[] = [];
        if (content) blocks.push({ type: 'text', text: content });
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            let input: unknown = {};
            try {
              input = JSON.parse(tc.function.arguments || '{}');
            } catch {
              /* leave {} */
            }
            blocks.push({ type: 'tool_use', id: tc.id || '', name: tc.function.name || '', input });
          }
        }
        anth.push({ role: 'assistant', content: blocks });
      } else if (role === 'tool') {
        // Computer Use: tool result 可能是 ContentPart[](含截图 image_url)→ 转 Anthropic 格式。
        let toolResultContent: string | any[];
        if (Array.isArray(m.content)) {
          toolResultContent = (m.content as Array<{ type: string; text?: string; image_url?: { url: string } }>).map((p) => {
            if (p.type === 'text') return { type: 'text', text: p.text ?? '' };
            if (p.type === 'image_url' && p.image_url) return anthImagePart(p) ?? { type: 'text', text: '' };
            return { type: 'text', text: '' };
          });
        } else {
          toolResultContent = content;
        }
        const result = {
          type: 'tool_result',
          tool_use_id: (m.tool_call_id as string) ?? '',
          content: toolResultContent,
        };
        const last = anth[anth.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
          last.content.push(result);
        } else {
          anth.push({ role: 'user', content: [result] });
        }
      }
    }

    const body: Record<string, unknown> = { model: snap.model, messages: anth, max_tokens: maxTokensFor(snap.model), stream: true };
    // Anthropic prompt cache:system + tools 是每轮稳定重复的大块 → 标 cache_control 命中缓存(读 ~10% 价)。
    // messages 动态变化不缓存。免费 4 断点,这里用 3 个(system + 末个 tool 覆盖整个 tools 数组 + messages 末条)。
    // messages 末条断点:历史前缀跨轮稳定(记忆块已后置到尾部)→ 上轮的 system+tools+全部历史
    // 作为本轮前缀原样重现,断点命中后只有新增部分全价。2026-10-16 全库分析:命中率 18.3% 的主修复。
    const system = systemParts.join('\n');
    if (system) body.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    if (tools.length) {
      const tt = tools.map((t) => this.anthTool(t));
      tt[tt.length - 1].cache_control = { type: 'ephemeral' }; // 标在最后一个 tool → 整个 tools 数组进缓存
      body.tools = tt;
    }
    if (anth.length) {
      const lastMsg = anth[anth.length - 1];
      const lastBlocks = Array.isArray(lastMsg.content) ? lastMsg.content : null;
      if (lastBlocks && lastBlocks.length) {
        lastBlocks[lastBlocks.length - 1] = { ...lastBlocks[lastBlocks.length - 1], cache_control: { type: 'ephemeral' } };
      } else if (typeof lastMsg.content === 'string' && lastMsg.content) {
        lastMsg.content = [{ type: 'text', text: lastMsg.content, cache_control: { type: 'ephemeral' } }];
      }
    }

    const { resp, dispose } = await fetchUntil200(`${snap.baseURL}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': snap.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    },
    );

    // 2) parse Anthropic SSE: text_delta → onToken; input_json_delta → stitch tool args
    let content = '';
    let reasoning = '';
    const blocks = new Map<number, { id: string; name: string; args: string }>();
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheRead = 0; // cache_read_input_tokens(读缓存,~10% 价)
    let cacheCreation = 0; // cache_creation_input_tokens(写缓存,~125% 价)

    for await (const payload of sseLines(resp)) {
      // sseLines 已剥前缀+聚合;NDJSON 透传行(无 data: 前缀)不是 Anthropic 事件 → 跳过。
      if (!payload.startsWith('{')) continue;
      let obj: Record<string, any>;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      const type = obj.type as string | undefined;
      if (!type) continue;
      // 流内 error 事件:官方协议在 200 后仍可中途发 event:error(overloaded/上游 4xx 中转),
      // 不接就静默空转收尾、报"空回复"面目全非(与 OpenAI 流内 error 帧 2026-11-06 修复同款缺口)。
      // / In-stream error events must surface — same gap as the OpenAI-path fix.
      if (type === 'error') {
        const text = (obj.error?.message as string) || JSON.stringify(obj).slice(0, 200);
        throw new GLMError('http', Number(obj.error?.status ?? obj.error?.code) || 500, text, GLMError.classifyText(Number(obj.error?.status ?? obj.error?.code) || 500, text));
      }
      if (type === 'message_start') {
        // input_tokens 不含缓存;cache_read(读,~10% 价)/ cache_creation(写,~125% 价)单列。
        // tokensIn 仍为总注入口径(三者之和),cache 拆分单列供精确计价与明细展示。
        const u = obj.message?.usage ?? obj.usage ?? {};
        cacheRead = intFrom(u.cache_read_input_tokens);
        cacheCreation = intFrom(u.cache_creation_input_tokens);
        const n = intFrom(u.input_tokens) + cacheCreation + cacheRead;
        if (n > 0) tokensIn = n; // 智谱兼容端点在这里发占位 0 → 别覆盖掉后续 delta 里的真实值
      } else if (type === 'message_delta') {
        // 原生 Anthropic:input 只在 message_start,delta 只有 output_tokens;
        // 智谱 /api/anthropic 等兼容端点:message_start 的 input_tokens 是占位 0,
        // 真实 input + cache_read 全在 delta.usage 里 → 这里兜底读 input,取更大值。
        const u = obj.usage ?? {};
        tokensOut = Math.max(tokensOut, intFrom(u.output_tokens));
        const dRead = intFrom(u.cache_read_input_tokens);
        const dCreation = intFrom(u.cache_creation_input_tokens);
        if (dRead + dCreation > cacheRead + cacheCreation) { cacheRead = dRead; cacheCreation = dCreation; }
        const inDelta = intFrom(u.input_tokens) + cacheCreation + cacheRead;
        if (inDelta > tokensIn) tokensIn = inDelta;
      } else if (type === 'content_block_start') {
        const idx = obj.index ?? 0;
        blocks.set(idx, {
          id: obj.content_block?.id ?? '',
          name: obj.content_block?.name ?? '',
          args: '',
        });
      } else if (type === 'content_block_delta') {
        const idx = obj.index ?? 0;
        const delta = obj.delta ?? {};
        // Anthropic 扩展思维:thinking_delta(text_delta 前到达;signature_delta 是校验签名,忽略)。
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          reasoning += delta.thinking;
          onToken(delta.thinking, 'reason');
        } else if (delta.type === 'text_delta' && delta.text) {
          content += delta.text;
          onToken(delta.text);
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const b = blocks.get(idx);
          if (b) {
            b.args += delta.partial_json;
            blocks.set(idx, b);
          }
        }
      }
    }

    dispose(); // 流消费完毕 → 摘外层 abort 桥接监听(防 turn signal 上死监听器堆积)

    const toolCalls = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.name)
      .map((v) => ({ id: v.id, name: v.name, arguments: v.args || '{}' }));
    return { content, reasoning: reasoning || undefined, toolCalls, rawAssistant: rawAssistant(content, toolCalls), tokensIn, tokensOut, cacheRead, cacheCreation };
  }

  // OpenAI tool def → Anthropic (function/parameters → name/input_schema)
  private anthTool(t: ToolDef): Record<string, unknown> {
    const fn = t.function;
    return {
      name: fn.name,
      description: fn.description,
      input_schema: fn.parameters ?? { type: 'object', properties: {} },
    };
  }
}

// MARK: supervisor — goal 监工用的无工具单发调用。与记忆提取同一模式:
// snapshot(profileId) 取配置 → currentProvider(...).streamComplete 单发,空 tools,
// onToken 丢弃(监工不流式)。供 TaskManager.runGoalLoop 做 continue/complete 判定。
// Supervisor-only call helper: single completion, no tools, no streaming UI.
export async function supervisorComplete(
  messages: ChatMsg[],
  profileId: string | null,
  signal?: AbortSignal,
  // 模型覆盖:调用方(如 verify_visual)要把独立调用绑到会话实际使用的模型,而不是全局默认。
  model?: string,
): Promise<Completion> {
  const base = snapshot(profileId);
  const snap = model ? { ...base, model } : base;
  return currentProvider(snap).streamComplete(messages, [], snap, signal ?? AbortSignal.timeout(120_000), () => {});
}
