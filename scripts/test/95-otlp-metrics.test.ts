// OPT-7: OTLP metrics 导出(计数/直方图 + /v1/metrics 路由 + 失败 spool 续传)。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildOtlpMetricsPayload,
  metricsUrl,
  tracesUrl,
  spoolOtlpPayload,
  flushSpooledOtlp,
  exportTurnOtlp,
  setOtlpFetch,
  setOtlpSpoolDir,
  DURATION_BUCKETS_MS,
  TOKEN_BUCKETS,
  type OtlpMetric,
  type OtlpMetricsPayload,
} from '../../src/main/otlp';
import type { EventRow } from '../../src/main/store';
import * as store from '../../src/main/store';

const attr = (attrs: Array<{ key: string; value: Record<string, unknown> }>, key: string): unknown => {
  const a = attrs.find((x) => x.key === key);
  if (!a) return undefined;
  return a.value.stringValue ?? (a.value.boolValue !== undefined ? a.value.boolValue : a.value.intValue !== undefined ? Number(a.value.intValue) : a.value.doubleValue);
};
const metric = (p: OtlpMetricsPayload, name: string): OtlpMetric => {
  const m = p.resourceMetrics[0]!.scopeMetrics[0]!.metrics.find((x) => x.name === name);
  assert.ok(!!m, `应含指标 ${name}`);
  return m!;
};

const EVENTS: EventRow[] = [
  { seq: 1, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', tokensIn: 1000, tokensOut: 200, cacheRead: 600, cacheCreation: 50, costUSD: 0.02, source: 'llm' }, ts: 1000 },
  { seq: 2, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', tokensIn: 500, tokensOut: 100, cacheRead: 300, costUSD: 0.01, source: 'llm' }, ts: 1100 },
  { seq: 3, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', costUSD: 9, tokensIn: 99999, source: 'sum' }, ts: 1150 },
  {
    seq: 4, turnId: 't1', type: 'context/inject',
    data: {
      type: 'context/inject', totalTokens: 900, rawTokens: 1500,
      sections: [
        { key: 'goal', chars: 50, bytes: 200, rawTokens: 100, tokens: 100, budgetTokens: 600, truncated: false, omitted: false },
        { key: 'memories', chars: 1000, bytes: 1000, rawTokens: 1400, tokens: 800, budgetTokens: 1200, truncated: true, omitted: false },
      ],
    },
    ts: 1200,
  },
  { seq: 5, turnId: 't1', type: 'context/compact', data: { type: 'context/compact', action: 'compacted', beforeTokens: 40000, afterTokens: 12000, fallback: false }, ts: 1300 },
  { seq: 6, turnId: 't1', type: 'context/compact', data: { type: 'context/compact', action: 'compacted', beforeTokens: 30000, afterTokens: 28000, fallback: true, reason: 'timeout' }, ts: 1310 },
  { seq: 7, turnId: 't1', type: 'tool/call', data: { type: 'tool/call', name: 'shell', args: 'ls', result: 'short', durationMs: 120, outcome: 'ok', spilled: false }, ts: 1400 },
  { seq: 8, turnId: 't1', type: 'tool/call', data: { type: 'tool/call', name: 'shell', args: 'cat', result: 'x', durationMs: 3000, outcome: 'ok', spilled: true, approvalWaitMs: 800 }, ts: 1500 },
  { seq: 9, turnId: 't1', type: 'tool/call', data: { type: 'tool/call', name: 'read_file', args: 'a', result: 'err', durationMs: 20, outcome: 'error', spilled: false }, ts: 1600 },
  { seq: 10, turnId: 'other', type: 'tool/call', data: { type: 'tool/call', name: 'shell', result: 'x', durationMs: 9999, outcome: 'ok' }, ts: 1700 },
];

test('metricsUrl:基址补 /v1/metrics;…/v1/traces 换成 …/v1/metrics;空串原样', () => {
  assert.equal(metricsUrl('http://localhost:4318'), 'http://localhost:4318/v1/metrics');
  assert.equal(metricsUrl('http://localhost:4318/'), 'http://localhost:4318/v1/metrics');
  assert.equal(metricsUrl('https://cloud.langfuse.com/api/public/otel/v1/traces'), 'https://cloud.langfuse.com/api/public/otel/v1/metrics');
  assert.equal(metricsUrl('http://x/v1/metrics'), 'http://x/v1/metrics');
  assert.equal(metricsUrl(''), '');
  assert.equal(tracesUrl('http://localhost:4318'), 'http://localhost:4318/v1/traces', 'traces 路由不受影响');
});

test('buildOtlpMetricsPayload:LLM 用量/成本、注入分节、压缩、工具计数与直方图、审批等待', () => {
  const p = buildOtlpMetricsPayload('c-m', 't1', EVENTS, {});
  assert.ok(!!p);
  // 只含本 turn(other 的 9999ms 不计入)
  const usage = metric(p!, 'kinetaios.llm.usage.tokens');
  assert.equal(usage.sum!.aggregationTemporality, 1);
  assert.equal(usage.sum!.isMonotonic, true);
  const usageBy = (t: string): number => Number(usage.sum!.dataPoints.find((d) => attr(d.attributes, 'kinetaios.token.type') === t)!.asInt);
  assert.equal(usageBy('input'), 1500, 'source=sum 行被跳过');
  assert.equal(usageBy('output'), 300);
  assert.equal(usageBy('cache_read'), 900);
  assert.equal(usageBy('cache_creation'), 50);
  assert.equal(Number(metric(p!, 'kinetaios.llm.calls').sum!.dataPoints[0]!.asInt), 2);
  assert.ok(Math.abs(Number(metric(p!, 'kinetaios.turn.cost.usd').gauge!.dataPoints[0]!.asDouble) - 0.03) < 1e-9);

  const inj = metric(p!, 'kinetaios.memory.inject.tokens');
  const injBy = (m: string): number => Number(inj.gauge!.dataPoints.find((d) => attr(d.attributes, 'kinetaios.memory.measure') === m)!.asInt);
  assert.equal(injBy('total'), 900);
  assert.equal(injBy('raw'), 1500);
  const secTok = metric(p!, 'kinetaios.memory.section.tokens').gauge!.dataPoints;
  const memPt = secTok.find((d) => attr(d.attributes, 'kinetaios.memory.section') === 'memories')!;
  assert.equal(Number(memPt.asInt), 800);
  assert.equal(attr(memPt.attributes, 'kinetaios.memory.section.state'), 'truncated');
  assert.equal(attr(secTok.find((d) => attr(d.attributes, 'kinetaios.memory.section') === 'goal')!.attributes, 'kinetaios.memory.section.state'), 'ok');
  const secBytes = metric(p!, 'kinetaios.memory.section.bytes').gauge!.dataPoints;
  assert.equal(Number(secBytes.find((d) => attr(d.attributes, 'kinetaios.memory.section') === 'goal')!.asInt), 200);

  const ct = metric(p!, 'kinetaios.compact.tokens').histogram!;
  assert.equal(ct.aggregationTemporality, 1);
  assert.equal(ct.dataPoints.length, 4, 'phase(before/after) × fallback(false/true)');
  const beforeOk = ct.dataPoints.find((d) => attr(d.attributes, 'kinetaios.compact.phase') === 'before' && attr(d.attributes, 'kinetaios.compact.fallback') === false)!;
  assert.equal(beforeOk.count, '1');
  assert.equal(beforeOk.sum, 40000);
  assert.equal(beforeOk.explicitBounds.length, TOKEN_BUCKETS.length);
  assert.equal(beforeOk.bucketCounts.length, TOKEN_BUCKETS.length + 1);
  assert.equal(beforeOk.bucketCounts[7], '1', '40000 落在 32000~64000 桶');
  assert.equal(Number(metric(p!, 'kinetaios.compact.events').sum!.dataPoints[0]!.asInt), 2);

  const calls = metric(p!, 'kinetaios.tool.calls').sum!.dataPoints;
  assert.equal(calls.length, 3, '按 工具×结果×spill 聚合');
  const spilledShell = calls.find((d) => attr(d.attributes, 'gen_ai.tool.name') === 'shell' && attr(d.attributes, 'kinetaios.tool.spilled') === true)!;
  assert.equal(Number(spilledShell.asInt), 1);
  assert.equal(attr(spilledShell.attributes, 'kinetaios.tool.outcome'), 'ok');
  const errRead = calls.find((d) => attr(d.attributes, 'gen_ai.tool.name') === 'read_file')!;
  assert.equal(attr(errRead.attributes, 'kinetaios.tool.outcome'), 'error');

  const durs = metric(p!, 'kinetaios.tool.duration_ms').histogram!.dataPoints;
  const shellDur = durs.find((d) => attr(d.attributes, 'gen_ai.tool.name') === 'shell')!;
  assert.equal(shellDur.count, '2', '2 次 shell 调用(不含 other turn)');
  assert.equal(shellDur.sum, 3120);
  assert.equal(shellDur.explicitBounds.length, DURATION_BUCKETS_MS.length);
  assert.equal(shellDur.bucketCounts[2], '1', '120ms 落在 100~250');
  assert.equal(shellDur.bucketCounts[6], '1', '3000ms 落在 2500~5000');

  const waits = metric(p!, 'kinetaios.approval.wait_ms').histogram!.dataPoints;
  assert.equal(waits.length, 1);
  assert.equal(waits[0]!.count, '1');
  assert.equal(waits[0]!.sum, 800);

  assert.equal(buildOtlpMetricsPayload('c-m', 'missing-turn', EVENTS), null, '无事件返回 null');
});

test('导出:traces 与 metrics 各 POST 到对应端点;metrics 失败落 m- spool 并在 flush 时续传', async () => {
  store.initStore();
  const CONV = 'conv-otlp-m';
  const TURN = 't-otlp-1';
  store.appendEvent(CONV, TURN, { type: 'turn/meta', costUSD: 0.01, tokensIn: 100, tokensOut: 20, cacheRead: 50, source: 'llm' });
  store.appendEvent(CONV, TURN, { type: 'tool/call', name: 'shell', args: 'ls', result: 'ok', durationMs: 30, outcome: 'ok', spilled: false });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-otlp-m-'));
  setOtlpSpoolDir(dir);
  const cfg = { enabled: true, endpoint: 'http://collector:4318', authHeader: 'Basic abc', sampleRate: 1 };
  const posts: Array<{ url: string; body: string }> = [];
  setOtlpFetch((async (url: string, init: { body: string }) => {
    posts.push({ url, body: String(init.body) });
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);

  const r = await exportTurnOtlp(CONV, TURN, { sampleRate: 1 }, cfg as never);
  assert.equal(r.ok, true);
  assert.equal(posts.length, 2, 'traces + metrics 各一次');
  assert.equal(posts[0]!.url, 'http://collector:4318/v1/traces');
  assert.equal(posts[1]!.url, 'http://collector:4318/v1/metrics');
  assert.ok(posts[0]!.body.includes('resourceSpans'));
  assert.ok(posts[1]!.body.includes('resourceMetrics'));
  assert.equal(r.metrics, 5, 'llm.usage.tokens + llm.calls + turn.cost.usd + tool.calls + tool.duration_ms');
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0, '全部成功无 spool');

  // metrics 端点失败:traces 成功,metrics 落 m- spool,返回 metricsError 但 ok=true
  const CONV2 = 'conv-otlp-m2';
  const TURN2 = 't-otlp-2';
  store.appendEvent(CONV2, TURN2, { type: 'turn/meta', costUSD: 0.01, tokensIn: 10, tokensOut: 2, source: 'llm' });
  setOtlpFetch((async (url: string) => {
    return { ok: !url.endsWith('/v1/metrics'), status: url.endsWith('/v1/metrics') ? 500 : 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  const r2 = await exportTurnOtlp(CONV2, TURN2, { sampleRate: 1 }, cfg as never);
  assert.equal(r2.ok, true);
  assert.ok(!!r2.metricsError, '带 metricsError');
  assert.equal(r2.metrics, undefined);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.ok(files[0]!.startsWith('m-'), 'metrics spool 用 m- 前缀');

  // flush:按内容识别 metrics → 打到 /v1/metrics 并清空
  const flushUrls: string[] = [];
  setOtlpFetch((async (url: string, init: { body: string }) => {
    flushUrls.push(url);
    assert.ok(String(init.body).includes('resourceMetrics'));
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  const sent = await flushSpooledOtlp(cfg);
  assert.equal(sent, 1);
  assert.deepEqual(flushUrls, ['http://collector:4318/v1/metrics'], 'metrics spool 路由到 /v1/metrics');
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0);

  // 混合 spool(trace + metrics)按各自端点补发
  const tracePayload = { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: 'kinetaios', version: '1.0.0' }, spans: [] }] }] };
  const metricsPayload = buildOtlpMetricsPayload('c-m', 't1', EVENTS, {})!;
  spoolOtlpPayload(tracePayload as never);
  spoolOtlpPayload(metricsPayload);
  const mixedUrls: string[] = [];
  setOtlpFetch((async (url: string) => {
    mixedUrls.push(url);
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  await flushSpooledOtlp(cfg);
  assert.deepEqual(mixedUrls.sort(), ['http://collector:4318/v1/metrics', 'http://collector:4318/v1/traces']);

  setOtlpFetch(null);
  setOtlpSpoolDir(null);
});

void run();
