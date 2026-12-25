// P1-1:OTLP 导出(可观测:钱去哪 / 审批等多久 / 工具耗时与输出体量)。
//
// 数据源:conv_events(append-only 事件日志)。每轮结束把该 turn 的事件折成一棵 span 树:
//   task.run(root) ─┬─ gen_ai.client.inference.create(每次 LLM 调用: tokens/cache/成本)
//                   ├─ execute_tool(工具耗时/outcome/输出原始字节/是否 spill)
//                   ├─ context.compact(压缩丢弃消息数/摘要长度)
//                   └─ context.edit
// 隐私铁律:只报长度/元数据,绝不报正文(args/result/消息文本/摘要内容一律不上 span)。
// 传输:OTLP/HTTP JSON POST 到 endpoint(默认自动补 /v1/traces);失败落盘 userData/otlp-spool,
// 下次导出或启动时续传(spool 上限 100 条,失败静默不拖累主流程)。采样率可配(0..1)。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { EventRow } from './store';
import { loadEvents } from './store';
import { getSettings } from './settings';
import type { OtlpSettings } from '../shared/types';
import { sectionAttrKey } from './memory-budget';

type OtlpValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
export interface OtlpAttr { key: string; value: OtlpValue }
export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number; // 1 internal / 2 server / 3 client
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttr[];
  status?: { code: number };
}
export interface OtlpPayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttr[] };
    scopeSpans: Array<{ scope: { name: string; version: string }; spans: OtlpSpan[] }>;
  }>;
}
export interface OtlpTurnMeta {
  approval?: { count: number; totalMs: number; maxMs?: number };
  sampleRate?: number;
  serviceName?: string;
  /** 会话引擎(session/started 事件缺失时由调用方补) */
  engine?: string;
}

const SERVICE_NAME = 'kinetaios';
const SDK_VERSION = '1.0.0';

const sAttr = (key: string, v: string): OtlpAttr => ({ key, value: { stringValue: v } });
const iAttr = (key: string, v: number): OtlpAttr => ({ key, value: { intValue: String(Math.round(v)) } });
const dAttr = (key: string, v: number): OtlpAttr => ({ key, value: { doubleValue: v } });
const bAttr = (key: string, v: boolean): OtlpAttr => ({ key, value: { boolValue: v } });

function traceIdOf(convId: string, turnId: string): string {
  return crypto.createHash('sha256').update(`kinetaios:${convId}:${turnId}`).digest('hex').slice(0, 32);
}
function spanIdOf(traceId: string, key: string): string {
  return crypto.createHash('sha256').update(`${traceId}:${key}`).digest('hex').slice(0, 16);
}
function nano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

/** 确定性采样:同一个 traceId 同一样本率下结果稳定;rate>=1 全采,<=0 不采 */
export function shouldSample(traceId: string, sampleRate: number): boolean {
  if (!Number.isFinite(sampleRate)) return true;
  if (sampleRate >= 1) return true;
  if (sampleRate <= 0) return false;
  const n = parseInt(traceId.slice(0, 8), 16) / 0xffffffff;
  return n < sampleRate;
}

/** 工具输出是否被截断/spill(只用于打 bool 维度,不把正文带出去) */
function looksSpilled(result: string): boolean {
  if (!result) return false;
  if (result.length > 20_000) return true;
  return /…\[输出过长|事件存证截断|\[spill|spill 到|已 spill/i.test(result);
}

/**
 * 把一轮的事件折成 span 树(纯函数,便于用 trace 重放做单测)。
 * 只接收该 turn 的事件;其他 turn 的事件会被忽略。
 */
export function buildTurnSpans(convId: string, turnId: string, allEvents: EventRow[], meta: OtlpTurnMeta = {}): OtlpSpan[] {
  const events = allEvents.filter((e) => e.turnId === turnId).sort((a, b) => a.seq - b.seq);
  if (!events.length) return [];
  const traceId = traceIdOf(convId, turnId);
  if (!shouldSample(traceId, meta.sampleRate ?? 1)) return [];
  const rootId = spanIdOf(traceId, 'root');
  const t0 = events[0]!.ts;
  const t1 = Math.max(t0, events[events.length - 1]!.ts);

  const spans: OtlpSpan[] = [];
  let llmCalls = 0, tokensIn = 0, tokensOut = 0, costUSD = 0, toolCalls = 0, compactions = 0, hadError = false, engine = meta.engine ?? '';
  const childSpans: OtlpSpan[] = [];

  for (const ev of events) {
    const d = ev.data as unknown as Record<string, unknown>;
    const type = ev.type;
    if (type === 'session/started' && typeof d.engine === 'string') {
      engine = d.engine;
    } else if (type === 'turn/meta') {
      // source:'sum' 是 turn 累计汇总行(非真实调用),跳过避免双计
      if (d.source === 'sum') continue;
      llmCalls++;
      const tin = Number(d.tokensIn ?? 0), tout = Number(d.tokensOut ?? 0);
      const usd = Number(d.costUSD ?? 0);
      tokensIn += tin; tokensOut += tout; costUSD += usd;
      const attrs: OtlpAttr[] = [
        sAttr('gen_ai.operation.name', 'chat'),
        iAttr('gen_ai.usage.input_tokens', tin),
        iAttr('gen_ai.usage.output_tokens', tout),
        iAttr('gen_ai.usage.cache_read_tokens', Number(d.cacheRead ?? 0)),
        iAttr('gen_ai.usage.cache_creation_tokens', Number(d.cacheCreation ?? 0)),
        dAttr('kinetaios.cost.usd', usd),
      ];
      if (typeof d.source === 'string' && d.source) attrs.push(sAttr('kinetaios.llm.source', d.source));
      const ts = ev.ts;
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `llm:${ev.seq}`), parentSpanId: rootId,
        name: 'gen_ai.client.inference.create', kind: 3,
        startTimeUnixNano: nano(ts), endTimeUnixNano: nano(ts),
        attributes: attrs, status: { code: 0 },
      });
    } else if (type === 'tool/call') {
      toolCalls++;
      const dur = Math.max(0, Number(d.durationMs ?? 0));
      const result = typeof d.result === 'string' ? d.result : '';
      const start = ev.ts - dur;
      const attrs: OtlpAttr[] = [
        sAttr('gen_ai.tool.name', String(d.name ?? 'unknown')),
        iAttr('kinetaios.tool.duration_ms', dur),
        // P1-5: 优先读 tool/call 事件上的预算观测字段(rawBytes/rawTokens/budgetTokens/spilled),
        // 老事件没有这些字段时回退到 result 文本推断(兼容历史数据)。
        iAttr('kinetaios.tool.output_raw_bytes', typeof d.rawBytes === 'number' ? d.rawBytes : Buffer.byteLength(result, 'utf8')),
        bAttr('kinetaios.tool.output_spilled', typeof d.spilled === 'boolean' ? d.spilled : looksSpilled(result)),
      ];
      if (typeof d.rawTokens === 'number') attrs.push(iAttr('kinetaios.tool.output_raw_tokens', d.rawTokens));
      if (typeof d.budgetTokens === 'number') attrs.push(iAttr('kinetaios.tool.output_budget_tokens', d.budgetTokens));
      if (typeof d.outcome === 'string') attrs.push(sAttr('kinetaios.tool.outcome', d.outcome));
      if (typeof d.errorKind === 'string') attrs.push(sAttr('kinetaios.tool.error_kind', d.errorKind));
      if (d.approvalWaitMs != null) attrs.push(iAttr('kinetaios.tool.approval_wait_ms', Number(d.approvalWaitMs) || 0));
      const failed = d.outcome === 'error' || (typeof d.outcome !== 'string' && /^\[exit (?!0\b)/.test(result));
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `tool:${ev.seq}`), parentSpanId: rootId,
        name: 'execute_tool', kind: 1,
        startTimeUnixNano: nano(start), endTimeUnixNano: nano(ev.ts),
        attributes: attrs, status: { code: failed ? 2 : 0 },
      });
    } else if (type === 'compaction/spill') {
      compactions++;
      const dropped = Number(d.droppedTotal ?? (Array.isArray(d.dropped) ? d.dropped.length : 0));
      const summary = typeof d.summary === 'string' ? d.summary : '';
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `compact:${ev.seq}`), parentSpanId: rootId,
        name: 'context.compact', kind: 1,
        startTimeUnixNano: nano(ev.ts), endTimeUnixNano: nano(ev.ts),
        attributes: [
          iAttr('kinetaios.compact.dropped_messages', dropped),
          iAttr('kinetaios.compact.summary_chars', summary.length),
          bAttr('kinetaios.compact.fallback', summary.length === 0),
        ],
        status: { code: 0 },
      });
    } else if (type === 'context/edit') {
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `edit:${ev.seq}`), parentSpanId: rootId,
        name: 'context.edit', kind: 1,
        startTimeUnixNano: nano(ev.ts), endTimeUnixNano: nano(ev.ts),
        attributes: [
          iAttr('kinetaios.context.messages_before', Number(d.before ?? 0)),
          iAttr('kinetaios.context.messages_after', Number(d.after ?? 0)),
        ],
      });
    } else if (type === 'context/inject') {
      // OPT-1: 记忆注入分节计量(只报 key/长度/token,与 #70406 的 section 字节直方图同口径)
      const secs = Array.isArray(d.sections) ? (d.sections as Array<Record<string, unknown>>) : [];
      const attrs: OtlpAttr[] = [
        iAttr('kinetaios.memory.total_tokens', Number(d.totalTokens ?? 0)),
        iAttr('kinetaios.memory.raw_tokens', Number(d.rawTokens ?? 0)),
        iAttr('kinetaios.memory.section_count', secs.length),
        iAttr('kinetaios.memory.truncated_sections', secs.filter((x) => x.truncated === true).length),
        iAttr('kinetaios.memory.omitted_sections', secs.filter((x) => x.omitted === true).length),
      ];
      for (const x of secs) {
        const k = sectionAttrKey(String(x.key ?? ''));
        attrs.push(iAttr(`kinetaios.memory.section.${k}.tokens`, Number(x.tokens ?? 0)));
        attrs.push(iAttr(`kinetaios.memory.section.${k}.bytes`, Number(x.bytes ?? 0)));
        if (x.truncated === true) attrs.push(bAttr(`kinetaios.memory.section.${k}.truncated`, true));
        if (x.omitted === true) attrs.push(bAttr(`kinetaios.memory.section.${k}.omitted`, true));
      }
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `inject:${ev.seq}`), parentSpanId: rootId,
        name: 'context.inject', kind: 1,
        startTimeUnixNano: nano(ev.ts), endTimeUnixNano: nano(ev.ts),
        attributes: attrs, status: { code: 0 },
      });
    } else if (type === 'turn/error') {
      hadError = true;
    } else if (type === 'team/tool') {
      // 团队子代理的工具调用也只报元数据
      const dur = Math.max(0, Number(d.durationMs ?? 0));
      const result = typeof d.result === 'string' ? d.result : '';
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `team:${ev.seq}`), parentSpanId: rootId,
        name: 'execute_tool', kind: 1,
        startTimeUnixNano: nano(ev.ts - dur), endTimeUnixNano: nano(ev.ts),
        attributes: [
          sAttr('gen_ai.tool.name', String(d.name ?? 'team_tool')),
          sAttr('kinetaios.team.member', String(d.member ?? '')),
          iAttr('kinetaios.tool.duration_ms', dur),
          iAttr('kinetaios.tool.output_raw_bytes', Buffer.byteLength(result, 'utf8')),
        ],
        status: { code: 0 },
      });
    }
  }

  const rootAttrs: OtlpAttr[] = [
    sAttr('kinetaios.conversation.id', convId),
    sAttr('kinetaios.turn.id', turnId),
    iAttr('kinetaios.llm.calls', llmCalls),
    iAttr('kinetaios.turn.tokens_in', tokensIn),
    iAttr('kinetaios.turn.tokens_out', tokensOut),
    dAttr('kinetaios.cost.usd', costUSD),
    iAttr('kinetaios.turn.tool_calls', toolCalls),
    iAttr('kinetaios.turn.compactions', compactions),
  ];
  if (engine) rootAttrs.push(sAttr('kinetaios.engine', engine));
  if (meta.approval) {
    rootAttrs.push(iAttr('kinetaios.approval.wait_count', meta.approval.count));
    rootAttrs.push(iAttr('kinetaios.approval.wait_ms', meta.approval.totalMs));
    rootAttrs.push(iAttr('kinetaios.approval.wait_max_ms', meta.approval.maxMs ?? 0));
  }
  spans.push({
    traceId, spanId: rootId, name: 'task.run', kind: 1,
    startTimeUnixNano: nano(t0), endTimeUnixNano: nano(t1),
    attributes: rootAttrs,
    status: { code: hadError ? 2 : 0 },
  });
  spans.push(...childSpans);
  return spans;
}

/** OTLP/HTTP JSON payload(一个 turn 一个 payload) */
export function buildOtlpPayload(convId: string, turnId: string, events: EventRow[], meta: OtlpTurnMeta = {}): OtlpPayload | null {
  const spans = buildTurnSpans(convId, turnId, events, meta);
  if (!spans.length) return null;
  return {
    resourceSpans: [{
      resource: {
        attributes: [
          sAttr('service.name', meta.serviceName || SERVICE_NAME),
          sAttr('telemetry.sdk.name', SERVICE_NAME),
          sAttr('telemetry.sdk.version', SDK_VERSION),
        ],
      },
      scopeSpans: [{ scope: { name: 'kinetaios', version: SDK_VERSION }, spans }],
    }],
  };
}

/** endpoint 归一化:已是 …/v1/traces 原样用;基址自动补 /v1/traces */
export function tracesUrl(endpoint: string): string {
  const e = (endpoint || '').trim();
  if (!e) return '';
  const noSlash = e.replace(/\/+$/, '');
  if (/\/v1\/traces$/i.test(noSlash)) return noSlash;
  if (/\/api\/public\/otel$/i.test(noSlash)) return `${noSlash}/v1/traces`;
  return `${noSlash}/v1/traces`;
}

// ── 传输与 spool ──
let fetchImpl: typeof fetch | null = null;
let spoolDirOverride: string | null = null;
export function setOtlpFetch(f: typeof fetch | null): void { fetchImpl = f; }
export function setOtlpSpoolDir(dir: string | null): void { spoolDirOverride = dir; }
function spoolDir(): string {
  if (spoolDirOverride) return spoolDirOverride;
  return path.join(app.getPath('userData'), 'otlp-spool');
}
const SPOOL_CAP = 100;

export function spoolOtlpPayload(payload: OtlpPayload): void {
  try {
    const dir = spoolDir();
    fs.mkdirSync(dir, { recursive: true });
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    // 超上限先丢最旧
    while (files.length >= SPOOL_CAP) {
      const old = files.shift();
      if (old) fs.rmSync(path.join(dir, old), { force: true });
    }
    const name = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify(payload), 'utf8');
  } catch (e) {
    console.warn('[otlp] spool 写入失败:', (e as Error)?.message ?? e);
  }
}

async function postPayload(payload: OtlpPayload, cfg: Pick<OtlpSettings, 'endpoint' | 'authHeader'>): Promise<{ ok: boolean; error?: string }> {
  const url = tracesUrl(cfg.endpoint);
  if (!url) return { ok: false, error: 'endpoint 为空' };
  const f = fetchImpl ?? fetch;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.authHeader && cfg.authHeader.trim()) headers.Authorization = cfg.authHeader.trim();
  try {
    const res = await f(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  }
}

/**
 * 补发 spool 里上一次失败的 payload;成功的删除,仍失败的保留。
 * 返回成功补发条数。不抛异常。
 */
export async function flushSpooledOtlp(cfg?: Pick<OtlpSettings, 'enabled' | 'endpoint' | 'authHeader' | 'sampleRate'>): Promise<number> {
  const c = cfg ?? getSettings().otlp;
  if (!c?.enabled || !c.endpoint) return 0;
  let sent = 0;
  let dir: string;
  try {
    dir = spoolDir();
    if (!fs.existsSync(dir)) return 0;
  } catch { return 0; }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const fp = path.join(dir, f);
    try {
      const payload = JSON.parse(fs.readFileSync(fp, 'utf8')) as OtlpPayload;
      const r = await postPayload(payload, c);
      if (r.ok) {
        sent++;
        try { fs.rmSync(fp, { force: true }); } catch { /* ignore */ }
      } else {
        // 端点仍然不可用:停止本轮,保留剩余 spool 下次再试
        break;
      }
    } catch {
      // 坏文件直接清掉,避免永远卡在队首
      try { fs.rmSync(fp, { force: true }); } catch { /* ignore */ }
    }
  }
  return sent;
}

/**
 * 导出一个 turn 的 trace。先补发 spool(不阻塞失败路径);构造 payload 发送,
 * 失败(write spool)→ 下次 flush 续传。返回结果仅用于测试/日志,不抛异常。
 */
export async function exportTurnOtlp(
  convId: string,
  turnId: string,
  meta: OtlpTurnMeta = {},
  cfgOverride?: OtlpSettings,
): Promise<{ ok: boolean; skipped?: boolean; error?: string; spans?: number }> {
  const cfg = cfgOverride ?? getSettings().otlp;
  if (!cfg?.enabled || !cfg.endpoint) return { ok: false, skipped: true };
  let events: EventRow[];
  try {
    events = loadEvents(convId).filter((e) => e.turnId === turnId);
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  }
  const payload = buildOtlpPayload(convId, turnId, events, { ...meta, sampleRate: meta.sampleRate ?? cfg.sampleRate });
  if (!payload) return { ok: true, skipped: true };
  // 借这次机会顺手续传历史 spool(失败不影响本轮)
  try { await flushSpooledOtlp(cfg); } catch { /* ignore */ }
  const r = await postPayload(payload, cfg);
  if (!r.ok) {
    spoolOtlpPayload(payload);
    return { ok: false, error: r.error };
  }
  return { ok: true, spans: payload.resourceSpans[0]!.scopeSpans[0]!.spans.length };
}
