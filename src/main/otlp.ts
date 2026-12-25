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
// OPT-7: 同一 turn 另导一份 OTLP metrics(/v1/metrics,Delta 聚合):
//   kinetaios.llm.usage.tokens(按 input/output/cache_read/cache_creation)/ kinetaios.llm.calls / kinetaios.turn.cost.usd
//   kinetaios.memory.inject.tokens(总量/原始)/ kinetaios.memory.section.tokens|bytes(按节 + state)
//   kinetaios.compact.tokens(压缩前后直方图)/ kinetaios.compact.events
//   kinetaios.tool.calls(按工具/结果/是否 spill,可算 spill 率)/ kinetaios.tool.duration_ms / kinetaios.approval.wait_ms
// metrics 失败同样落 spool(文件名 m- 前缀,flush 时按内容路由到 /v1/metrics)。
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
    } else if (type === 'context/ledger') {
      // OPT-11: 上下文账单(分节 token 估算;只报数值不报正文)
      const secs = Array.isArray(d.sections) ? (d.sections as Array<Record<string, unknown>>) : [];
      const attrs: OtlpAttr[] = [
        iAttr('kinetaios.context.total_tokens', Number(d.totalTokens ?? 0)),
        iAttr('kinetaios.context.window_tokens', Number(d.windowTokens ?? 0)),
        dAttr('kinetaios.context.usage', Number(d.usage ?? 0)),
      ];
      for (const x of secs) {
        const k = sectionAttrKey(String(x.key ?? ''));
        attrs.push(iAttr(`kinetaios.context.section.${k}.tokens`, Number(x.tokens ?? 0)));
      }
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `ledger:${ev.seq}`), parentSpanId: rootId,
        name: 'context.ledger', kind: 1,
        startTimeUnixNano: nano(ev.ts), endTimeUnixNano: nano(ev.ts),
        attributes: attrs, status: { code: 0 },
      });
    } else if (type === 'subagent/run') {
      // OPT-14: 子代理结算(预算/用量/结果;只报数值与短名,不报正文)
      const dur = Math.max(0, Number(d.durationMs ?? 0));
      const outcome = String(d.outcome ?? 'done');
      const attrs: OtlpAttr[] = [
        sAttr('kinetaios.subagent.outcome', outcome),
        sAttr('kinetaios.subagent.engine', String(d.engine ?? 'direct')),
        iAttr('kinetaios.subagent.llm_calls', Number(d.llmCalls ?? 0)),
        iAttr('kinetaios.subagent.tokens', Number(d.tokens ?? 0)),
        dAttr('kinetaios.subagent.cost_usd', Number(d.costUSD ?? 0)),
        iAttr('kinetaios.subagent.tool_calls', Number(d.toolCalls ?? 0)),
        iAttr('kinetaios.subagent.duration_ms', dur),
      ];
      if (typeof d.name === 'string' && d.name) attrs.push(sAttr('kinetaios.subagent.name', d.name.slice(0, 80)));
      childSpans.push({
        traceId, spanId: spanIdOf(traceId, `subagent:${ev.seq}`), parentSpanId: rootId,
        name: 'subagent.run', kind: 1,
        startTimeUnixNano: nano(ev.ts - dur), endTimeUnixNano: nano(ev.ts),
        attributes: attrs, status: { code: outcome === 'failed' ? 2 : 0 },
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

// ── OPT-7: OTLP metrics(/v1/metrics) ──
export interface OtlpMetricDataPoint {
  attributes: OtlpAttr[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  asInt?: string;
  asDouble?: number;
}
export interface OtlpHistogramDataPoint {
  attributes: OtlpAttr[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  count: string;
  sum: number;
  bucketCounts: string[];
  explicitBounds: number[];
}
export interface OtlpMetric {
  name: string;
  description?: string;
  unit?: string;
  // aggregationTemporality: 1 = DELTA(按 turn 导出), 2 = CUMULATIVE
  sum?: { dataPoints: OtlpMetricDataPoint[]; aggregationTemporality: number; isMonotonic: boolean };
  gauge?: { dataPoints: OtlpMetricDataPoint[] };
  histogram?: { dataPoints: OtlpHistogramDataPoint[]; aggregationTemporality: number };
}
export interface OtlpMetricsPayload {
  resourceMetrics: Array<{
    resource: { attributes: OtlpAttr[] };
    scopeMetrics: Array<{ scope: { name: string; version: string }; metrics: OtlpMetric[] }>;
  }>;
}
export type OtlpAnyPayload = OtlpPayload | OtlpMetricsPayload;

/** 时长直方图默认分桶(ms) */
export const DURATION_BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000];
/** token 直方图默认分桶 */
export const TOKEN_BUCKETS = [500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000];
// OPT-14: 子代理单次成本(USD)直方图桶
export const SUBAGENT_COST_BUCKETS_USD = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10];

function histPoint(
  values: number[],
  attributes: OtlpAttr[],
  bounds: number[],
  startNano: string,
  endNano: string,
): OtlpHistogramDataPoint {
  const counts = new Array(bounds.length + 1).fill(0);
  let sum = 0;
  for (const raw of values) {
    const v = Number.isFinite(raw) ? raw : 0;
    sum += v;
    let idx = bounds.findIndex((b) => v <= b);
    if (idx < 0) idx = bounds.length;
    counts[idx]++;
  }
  return {
    attributes,
    startTimeUnixNano: startNano,
    timeUnixNano: endNano,
    count: String(values.length),
    sum,
    bucketCounts: counts.map((n) => String(n)),
    explicitBounds: bounds.slice(),
  };
}

/**
 * OPT-7: 把一轮事件折成 OTLP metrics payload(与 buildTurnSpans 同源同过滤)。
 * 不采样(指标要连续);无指标可报时返回 null。隐私口径同 traces:只报数值/工具名/节 key,不带正文。
 */
export function buildOtlpMetricsPayload(
  convId: string,
  turnId: string,
  allEvents: EventRow[],
  meta: OtlpTurnMeta = {},
): OtlpMetricsPayload | null {
  const events = allEvents.filter((e) => e.turnId === turnId).sort((a, b) => a.seq - b.seq);
  if (!events.length) return null;
  const t0 = events[0]!.ts;
  const t1 = Math.max(t0, events[events.length - 1]!.ts);
  const startNano = nano(t0);
  const endNano = nano(t1);
  const metrics: OtlpMetric[] = [];

  // 1) LLM 用量:input/output/cache_read/cache_creation 分开计数 → 面板可算缓存命中率
  let tin = 0, tout = 0, cacheRead = 0, cacheCreate = 0, llmCalls = 0, costUSD = 0;
  for (const ev of events) {
    if (ev.type !== 'turn/meta') continue;
    const d = ev.data as unknown as Record<string, unknown>;
    if (d.source === 'sum') continue;
    llmCalls++;
    tin += Number(d.tokensIn ?? 0);
    tout += Number(d.tokensOut ?? 0);
    cacheRead += Number(d.cacheRead ?? 0);
    cacheCreate += Number(d.cacheCreation ?? 0);
    costUSD += Number(d.costUSD ?? 0);
  }
  if (llmCalls > 0) {
    const pt = (type: string, v: number): OtlpMetricDataPoint => ({
      attributes: [sAttr('kinetaios.token.type', type)],
      startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(v)),
    });
    metrics.push({
      name: 'kinetaios.llm.usage.tokens',
      description: 'LLM 用量 token(按类型:input/output/cache_read/cache_creation)',
      unit: '1',
      sum: { dataPoints: [pt('input', tin), pt('output', tout), pt('cache_read', cacheRead), pt('cache_creation', cacheCreate)], aggregationTemporality: 1, isMonotonic: true },
    });
    metrics.push({
      name: 'kinetaios.llm.calls',
      description: 'LLM 调用次数',
      unit: '1',
      sum: { dataPoints: [{ attributes: [], startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(llmCalls) }], aggregationTemporality: 1, isMonotonic: true },
    });
    metrics.push({
      name: 'kinetaios.turn.cost.usd',
      description: '本轮 LLM 成本(USD)',
      unit: 'USD',
      gauge: { dataPoints: [{ attributes: [], startTimeUnixNano: startNano, timeUnixNano: endNano, asDouble: Number(costUSD.toFixed(6)) }] },
    });
  }

  // 2) 记忆注入分节计量(OPT-1 的 context/inject 事件 → 指标)
  const injects = events.filter((e) => e.type === 'context/inject');
  if (injects.length) {
    const d = injects[injects.length - 1]!.data as unknown as Record<string, unknown>;
    const secs = Array.isArray(d.sections) ? (d.sections as Array<Record<string, unknown>>) : [];
    metrics.push({
      name: 'kinetaios.memory.inject.tokens',
      description: '记忆注入估算 token(总量与原始量)',
      unit: '1',
      gauge: {
        dataPoints: [
          { attributes: [sAttr('kinetaios.memory.measure', 'total')], startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(Number(d.totalTokens ?? 0))) },
          { attributes: [sAttr('kinetaios.memory.measure', 'raw')], startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(Number(d.rawTokens ?? 0))) },
        ],
      },
    });
    const secPts: OtlpMetricDataPoint[] = [];
    const bytePts: OtlpMetricDataPoint[] = [];
    for (const x of secs) {
      const key = String(x.key ?? 'unknown');
      const state = x.omitted === true ? 'omitted' : x.truncated === true ? 'truncated' : 'ok';
      secPts.push({
        attributes: [sAttr('kinetaios.memory.section', key), sAttr('kinetaios.memory.section.state', state)],
        startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(Number(x.tokens ?? 0))),
      });
      bytePts.push({
        attributes: [sAttr('kinetaios.memory.section', key)],
        startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(Number(x.bytes ?? 0))),
      });
    }
    if (secPts.length) {
      metrics.push({ name: 'kinetaios.memory.section.tokens', description: '记忆注入分节 token(按 section/state)', unit: '1', gauge: { dataPoints: secPts } });
      metrics.push({ name: 'kinetaios.memory.section.bytes', description: '记忆注入分节原始字节数', unit: 'By', gauge: { dataPoints: bytePts } });
    }
  }

  // 2b) 上下文账单(OPT-11 的 context/ledger 事件 → 指标):最后一轮的分节占用 + 窗口利用率
  const ledgers = events.filter((e) => e.type === 'context/ledger');
  if (ledgers.length) {
    const d = ledgers[ledgers.length - 1]!.data as unknown as Record<string, unknown>;
    const secs = Array.isArray(d.sections) ? (d.sections as Array<Record<string, unknown>>) : [];
    if (secs.length) {
      metrics.push({
        name: 'kinetaios.context.tokens',
        description: '单次请求上下文分节 token 估算(system/tools/memory/summaries/toolResults/history)',
        unit: '1',
        gauge: {
          dataPoints: secs.map((x) => ({
            attributes: [sAttr('kinetaios.context.section', String(x.key ?? 'unknown'))],
            startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(Math.round(Number(x.tokens ?? 0))),
          })),
        },
      });
    }
    metrics.push({
      name: 'kinetaios.context.usage_ratio',
      description: '上下文估算占用 / 模型窗口(0~1+)',
      unit: '1',
      gauge: { dataPoints: [{ attributes: [], startTimeUnixNano: startNano, timeUnixNano: endNano, asDouble: Number(d.usage ?? 0) }] },
    });
  }

  // 2c) 子代理结算(OPT-14 的 subagent/run 事件 → 指标):次数(按 outcome)+ token/成本分布
  const subRuns = events.filter((e) => e.type === 'subagent/run');
  if (subRuns.length) {
    const runCounts = new Map<string, { attrs: OtlpAttr[]; n: number }>();
    const tokVals: number[] = [];
    const costVals: number[] = [];
    const costByOutcome = new Map<string, { attrs: OtlpAttr[]; values: number[] }>();
    for (const e of subRuns) {
      const d = e.data as unknown as Record<string, unknown>;
      const outcome = String(d.outcome ?? 'done');
      const rc = runCounts.get(outcome);
      if (rc) rc.n++;
      else runCounts.set(outcome, { attrs: [sAttr('kinetaios.subagent.outcome', outcome)], n: 1 });
      const tk = Number(d.tokens ?? 0);
      const usd = Number(d.costUSD ?? 0);
      if (tk > 0) tokVals.push(tk);
      costVals.push(usd);
      const cc = costByOutcome.get(outcome);
      if (cc) cc.values.push(usd);
      else costByOutcome.set(outcome, { attrs: [sAttr('kinetaios.subagent.outcome', outcome)], values: [usd] });
    }
    metrics.push({
      name: 'kinetaios.subagent.runs',
      description: '子代理运行次数(按 outcome:done/budget/failed)',
      unit: '1',
      sum: { dataPoints: [...runCounts.values()].map((ent) => ({ attributes: ent.attrs, startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(ent.n) })), aggregationTemporality: 1, isMonotonic: true },
    });
    if (tokVals.length) {
      metrics.push({
        name: 'kinetaios.subagent.tokens',
        description: '子代理单次运行消耗 token 分布',
        unit: '1',
        histogram: { dataPoints: [histPoint(tokVals, [], TOKEN_BUCKETS, startNano, endNano)], aggregationTemporality: 1 },
      });
    }
    if (costVals.length) {
      metrics.push({
        name: 'kinetaios.subagent.cost.usd',
        description: '子代理单次运行成本(USD)分布(按 outcome)',
        unit: 'USD',
        histogram: { dataPoints: [...costByOutcome.values()].map((ent) => histPoint(ent.values, ent.attrs, SUBAGENT_COST_BUCKETS_USD, startNano, endNano)), aggregationTemporality: 1 },
      });
    }
  }

  // 3) 压缩事件 → 前后 token 直方图 + 事件计数(可按 fallback 看失败率)
  const compacts = events.filter((e) => e.type === 'context/compact');
  if (compacts.length) {
    const buckets = new Map<string, { attrs: OtlpAttr[]; values: number[] }>();
    let count = 0;
    for (const e of compacts) {
      const d = e.data as unknown as Record<string, unknown>;
      count++;
      const fb = d.fallback === true;
      for (const [phase, val] of [['before', Number(d.beforeTokens ?? 0)], ['after', Number(d.afterTokens ?? 0)]] as const) {
        const k = `${phase}|${fb}`;
        let ent = buckets.get(k);
        if (!ent) { ent = { attrs: [sAttr('kinetaios.compact.phase', phase), bAttr('kinetaios.compact.fallback', fb)], values: [] }; buckets.set(k, ent); }
        ent.values.push(val);
      }
    }
    metrics.push({
      name: 'kinetaios.compact.tokens',
      description: '上下文压缩前后 token 分布',
      unit: '1',
      histogram: { dataPoints: [...buckets.values()].map((ent) => histPoint(ent.values, ent.attrs, TOKEN_BUCKETS, startNano, endNano)), aggregationTemporality: 1 },
    });
    metrics.push({
      name: 'kinetaios.compact.events',
      description: '上下文压缩事件数',
      unit: '1',
      sum: { dataPoints: [{ attributes: [], startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(count) }], aggregationTemporality: 1, isMonotonic: true },
    });
  }

  // 4) 工具调用 → 计数(按工具/结果/是否 spill,spill 率 = spilled true / 全部)、耗时与审批等待直方图
  const tools = events.filter((e) => e.type === 'tool/call');
  if (tools.length) {
    const counts = new Map<string, { attrs: OtlpAttr[]; n: number }>();
    const durByTool = new Map<string, number[]>();
    const approvalVals: number[] = [];
    for (const e of tools) {
      const d = e.data as unknown as Record<string, unknown>;
      const name = String(d.name ?? 'unknown');
      const outcome = typeof d.outcome === 'string' ? d.outcome : 'unknown';
      const spilled = typeof d.spilled === 'boolean' ? d.spilled : looksSpilled(typeof d.result === 'string' ? d.result : '');
      const key = `${name}|${outcome}|${spilled}`;
      let ent = counts.get(key);
      if (!ent) { ent = { attrs: [sAttr('gen_ai.tool.name', name), sAttr('kinetaios.tool.outcome', outcome), bAttr('kinetaios.tool.spilled', spilled)], n: 0 }; counts.set(key, ent); }
      ent.n++;
      const dur = Math.max(0, Number(d.durationMs ?? 0));
      const arr = durByTool.get(name);
      if (arr) arr.push(dur); else durByTool.set(name, [dur]);
      if (d.approvalWaitMs != null) approvalVals.push(Math.max(0, Number(d.approvalWaitMs) || 0));
    }
    metrics.push({
      name: 'kinetaios.tool.calls',
      description: '工具调用次数(按工具/结果/是否 spill)',
      unit: '1',
      sum: {
        dataPoints: [...counts.values()].map((ent) => ({ attributes: ent.attrs, startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(ent.n) })),
        aggregationTemporality: 1,
        isMonotonic: true,
      },
    });
    metrics.push({
      name: 'kinetaios.tool.duration_ms',
      description: '工具执行耗时分布(ms)',
      unit: 'ms',
      histogram: {
        dataPoints: [...durByTool.entries()].map(([name, vals]) => histPoint(vals, [sAttr('gen_ai.tool.name', name)], DURATION_BUCKETS_MS, startNano, endNano)),
        aggregationTemporality: 1,
      },
    });
    if (approvalVals.length) {
      metrics.push({
        name: 'kinetaios.approval.wait_ms',
        description: '审批等待耗时分布(ms)',
        unit: 'ms',
        histogram: {
          dataPoints: [histPoint(approvalVals, [sAttr('kinetaios.approval.kind', 'tool')], DURATION_BUCKETS_MS, startNano, endNano)],
          aggregationTemporality: 1,
        },
      });
    }
  }

  if (!metrics.length) return null;
  return {
    resourceMetrics: [{
      resource: {
        attributes: [
          sAttr('service.name', meta.serviceName || SERVICE_NAME),
          sAttr('telemetry.sdk.name', SERVICE_NAME),
          sAttr('telemetry.sdk.version', SDK_VERSION),
        ],
      },
      scopeMetrics: [{ scope: { name: 'kinetaios', version: SDK_VERSION }, metrics }],
    }],
  };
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

/** OPT-7: metrics endpoint 归一化(与 tracesUrl 同基址规则;…/v1/traces 换成 …/v1/metrics) */
export function metricsUrl(endpoint: string): string {
  const e = (endpoint || '').trim();
  if (!e) return '';
  const noSlash = e.replace(/\/+$/, '');
  if (/\/v1\/metrics$/i.test(noSlash)) return noSlash;
  if (/\/v1\/traces$/i.test(noSlash)) return noSlash.replace(/\/v1\/traces$/i, '/v1/metrics');
  return `${noSlash}/v1/metrics`;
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

export function spoolOtlpPayload(payload: OtlpAnyPayload): void {
  try {
    const dir = spoolDir();
    fs.mkdirSync(dir, { recursive: true });
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    // 超上限先丢最旧
    while (files.length >= SPOOL_CAP) {
      const old = files.shift();
      if (old) fs.rmSync(path.join(dir, old), { force: true });
    }
    // OPT-7: metrics payload 文件名加 m- 前缀(flush 时也能按内容 resourceMetrics 识别)
    const isMetrics = 'resourceMetrics' in payload;
    const name = `${isMetrics ? 'm-' : ''}${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify(payload), 'utf8');
  } catch (e) {
    console.warn('[otlp] spool 写入失败:', (e as Error)?.message ?? e);
  }
}

async function postPayload(
  payload: OtlpAnyPayload,
  cfg: Pick<OtlpSettings, 'endpoint' | 'authHeader'>,
  urlOverride?: string,
): Promise<{ ok: boolean; error?: string }> {
  const url = urlOverride ?? tracesUrl(cfg.endpoint);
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
      const payload = JSON.parse(fs.readFileSync(fp, 'utf8')) as OtlpAnyPayload;
      const isMetrics = 'resourceMetrics' in payload;
      const r = await postPayload(payload, c, isMetrics ? metricsUrl(c.endpoint) : tracesUrl(c.endpoint));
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
): Promise<{ ok: boolean; skipped?: boolean; error?: string; spans?: number; metrics?: number; metricsError?: string }> {
  const cfg = cfgOverride ?? getSettings().otlp;
  if (!cfg?.enabled || !cfg.endpoint) return { ok: false, skipped: true };
  let events: EventRow[];
  try {
    events = loadEvents(convId).filter((e) => e.turnId === turnId);
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  }
  const payload = buildOtlpPayload(convId, turnId, events, { ...meta, sampleRate: meta.sampleRate ?? cfg.sampleRate });
  // OPT-7: metrics 与采样无关(指标需要连续);events 已在手,同一份数据折出 metrics payload
  const metricsPayload = buildOtlpMetricsPayload(convId, turnId, events, meta);
  if (!payload && !metricsPayload) return { ok: true, skipped: true };
  // 借这次机会顺手续传历史 spool(失败不影响本轮)
  try { await flushSpooledOtlp(cfg); } catch { /* ignore */ }
  let spans: number | undefined;
  if (payload) {
    const r = await postPayload(payload, cfg);
    if (!r.ok) {
      spoolOtlpPayload(payload);
      if (metricsPayload) spoolOtlpPayload(metricsPayload);
      return { ok: false, error: r.error };
    }
    spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans.length;
  }
  let metrics: number | undefined;
  let metricsError: string | undefined;
  if (metricsPayload) {
    const mr = await postPayload(metricsPayload, cfg, metricsUrl(cfg.endpoint));
    if (mr.ok) metrics = metricsPayload.resourceMetrics[0]!.scopeMetrics[0]!.metrics.length;
    else {
      metricsError = mr.error;
      spoolOtlpPayload(metricsPayload);
    }
  }
  return { ok: true, spans, metrics, ...(metricsError ? { metricsError } : {}) };
}

// ── 团队进化 6: 团队级 OTLP 可观测(trace span + metrics) ──
// 一次团队工作流执行结束时导出:team.run span 带 模板/领域/规模/状态/成本/评审轮次/交付物数;
// metrics 导出 kinetaios.team.runs / cost.usd / tokens / member_runs / review_rounds / deliverables / members / stages。
// 隐私口径同 turn:只报元数据与数值,不报任务正文/回答内容/成员输出。
export interface TeamOtlpInfo {
  teamId: string;
  template?: string;
  domain?: string;
  members: number;
  stages: number;
  /** done / failed / cancelled */
  status: string;
  usd: number;
  tokens: number;
  memberRuns: number;
  reviewRounds: number;
  deliverables: number;
  startedAt?: number;
  endedAt?: number;
  stoppedReason?: string;
}

function teamResourceAttrs(serviceName?: string): OtlpAttr[] {
  return [
    sAttr('service.name', serviceName || SERVICE_NAME),
    sAttr('telemetry.sdk.name', SERVICE_NAME),
    sAttr('telemetry.sdk.version', SDK_VERSION),
  ];
}

/** 团队 trace payload:单个 team.run span(确定性 traceId/spanId,便于按 team_id 检索)。 */
export function buildTeamOtlpTrace(info: TeamOtlpInfo, opts: { serviceName?: string } = {}): OtlpPayload {
  const end = info.endedAt ?? Date.now();
  const start = info.startedAt ?? end;
  const traceId = crypto.createHash('sha256').update(`kinetaios:team:${info.teamId}`).digest('hex').slice(0, 32);
  const attrs: OtlpAttr[] = [
    sAttr('team.id', String(info.teamId)),
    sAttr('team.template', info.template || 'custom'),
    sAttr('team.domain', info.domain || 'custom'),
    sAttr('team.status', info.status || 'unknown'),
    iAttr('team.members', info.members),
    iAttr('team.stages', info.stages),
    iAttr('team.member_runs', info.memberRuns),
    iAttr('team.review_rounds', info.reviewRounds),
    iAttr('team.deliverables', info.deliverables),
    dAttr('team.cost_usd', Number.isFinite(info.usd) ? info.usd : 0),
    iAttr('team.tokens', Number.isFinite(info.tokens) ? info.tokens : 0),
  ];
  if (info.stoppedReason) attrs.push(sAttr('team.stopped_reason', info.stoppedReason.slice(0, 200)));
  const span: OtlpSpan = {
    traceId,
    spanId: spanIdOf(traceId, 'team.run'),
    name: 'team.run',
    kind: 1,
    startTimeUnixNano: nano(start),
    endTimeUnixNano: nano(Math.max(start, end)),
    attributes: attrs,
    ...(info.status === 'failed' ? { status: { code: 2 } } : {}),
  };
  return {
    resourceSpans: [{
      resource: { attributes: teamResourceAttrs(opts.serviceName) },
      scopeSpans: [{ scope: { name: 'kinetaios', version: SDK_VERSION }, spans: [span] }],
    }],
  };
}

/** 团队 metrics payload(Delta,一次团队执行一份):模板/领域为维度。 */
export function buildTeamOtlpMetrics(info: TeamOtlpInfo, opts: { serviceName?: string } = {}): OtlpMetricsPayload {
  const end = info.endedAt ?? Date.now();
  const start = info.startedAt ?? end;
  const startNano = nano(start);
  const endNano = nano(Math.max(start, end));
  const baseAttrs = [sAttr('team.template', info.template || 'custom'), sAttr('team.domain', info.domain || 'custom')];
  const runAttrs = [...baseAttrs, sAttr('team.status', info.status || 'unknown')];
  const sum = (name: string, description: string, unit: string, attributes: OtlpAttr[], value: number, asInt: boolean): OtlpMetric => ({
    name,
    description,
    unit,
    sum: {
      dataPoints: [{
        attributes,
        startTimeUnixNano: startNano,
        timeUnixNano: endNano,
        ...(asInt ? { asInt: String(Math.round(Number.isFinite(value) ? value : 0)) } : { asDouble: Number.isFinite(value) ? value : 0 }),
      }],
      aggregationTemporality: 1, // DELTA
      isMonotonic: true,
    },
  });
  const gauge = (name: string, description: string, unit: string, value: number): OtlpMetric => ({
    name,
    description,
    unit,
    gauge: {
      dataPoints: [{
        attributes: baseAttrs,
        startTimeUnixNano: startNano,
        timeUnixNano: endNano,
        asInt: String(Math.round(Number.isFinite(value) ? value : 0)),
      }],
    },
  });
  const metrics: OtlpMetric[] = [
    sum('kinetaios.team.runs', '团队运行次数(按模板/领域/终态)', '1', runAttrs, 1, true),
    sum('kinetaios.team.cost.usd', '团队总成本(USD)', 'USD', baseAttrs, info.usd, false),
    sum('kinetaios.team.tokens', '团队总 token 用量', 'tokens', baseAttrs, info.tokens, true),
    sum('kinetaios.team.member_runs', '团队成员执行次数(含评审修订/复审/被问)', 'runs', baseAttrs, info.memberRuns, true),
    sum('kinetaios.team.review_rounds', '团队评审打回轮次', 'rounds', baseAttrs, info.reviewRounds, true),
    sum('kinetaios.team.deliverables', '团队交付物数量', 'deliverables', baseAttrs, info.deliverables, true),
    gauge('kinetaios.team.members', '团队规模(成员数)', 'members', info.members),
    gauge('kinetaios.team.stages', '团队工作流阶段数', 'stages', info.stages),
  ];
  return {
    resourceMetrics: [{
      resource: { attributes: teamResourceAttrs(opts.serviceName) },
      scopeMetrics: [{ scope: { name: 'kinetaios', version: SDK_VERSION }, metrics }],
    }],
  };
}

/**
 * 导出一次团队执行的 span + metrics(失败落 spool 下次续传;不抛异常)。
 * 与 exportTurnOtlp 同一套开关/采样/端点配置;开关关闭时 skipped。
 */
export async function exportTeamOtlp(
  info: TeamOtlpInfo,
  cfgOverride?: OtlpSettings,
): Promise<{ ok: boolean; skipped?: boolean; error?: string; spans?: number; metrics?: number }> {
  const cfg = cfgOverride ?? getSettings().otlp;
  if (!cfg?.enabled || !cfg.endpoint) return { ok: false, skipped: true };
  const trace = buildTeamOtlpTrace(info);
  const metrics = buildTeamOtlpMetrics(info);
  try { await flushSpooledOtlp(cfg); } catch { /* ignore */ }
  const r = await postPayload(trace, cfg);
  if (!r.ok) {
    spoolOtlpPayload(trace);
    spoolOtlpPayload(metrics);
    return { ok: false, error: r.error };
  }
  let metricsCount: number | undefined;
  let metricsError: string | undefined;
  const mr = await postPayload(metrics, cfg, metricsUrl(cfg.endpoint));
  if (mr.ok) metricsCount = metrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics.length;
  else {
    metricsError = mr.error;
    spoolOtlpPayload(metrics);
  }
  return { ok: true, spans: 1, metrics: metricsCount, ...(metricsError ? { error: metricsError } : {}) };
}
