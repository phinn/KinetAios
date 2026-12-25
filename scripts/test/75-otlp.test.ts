// P1-1:OTLP 导出。用固定事件序列断言 span 树/维度/隐私(不报正文)/采样/失败 spool 续传。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildTurnSpans,
  buildOtlpPayload,
  shouldSample,
  tracesUrl,
  spoolOtlpPayload,
  flushSpooledOtlp,
  setOtlpFetch,
  setOtlpSpoolDir,
} from '../../src/main/otlp';
import { recordApprovalWait, drainApprovalWaits } from '../../src/main/approval-timing';
import type { EventRow } from '../../src/main/store';

const EVENTS: EventRow[] = [
  { seq: 1, turnId: 't1', type: 'user/message', data: { type: 'user/message', text: 'SECRET_TOKEN_ABC' }, ts: 1000 },
  { seq: 2, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', costUSD: 0.01, tokensIn: 100, tokensOut: 20, cacheRead: 30, cacheCreation: 5, source: 'llm' }, ts: 1100 },
  { seq: 3, turnId: 't1', type: 'tool/call', data: { type: 'tool/call', name: 'shell', args: 'echo SECRET_ARGS', result: 'x'.repeat(25_000), durationMs: 340, outcome: 'ok' }, ts: 1400 },
  { seq: 4, turnId: 't1', type: 'compaction/spill', data: { type: 'compaction/spill', dropped: [{ role: 'user', content: 'SECRET_DROPPED' }], droppedTotal: 7, summary: 'SECRET_SUMMARY' }, ts: 1500 },
  { seq: 5, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', costUSD: 0.02, tokensIn: 200, tokensOut: 40, source: 'sum' }, ts: 1600 },
  { seq: 6, turnId: 't1', type: 'turn/error', data: { type: 'turn/error', message: 'SECRET_ERR' }, ts: 1700 },
  { seq: 7, turnId: 't0', type: 'turn/meta', data: { type: 'turn/meta', costUSD: 9, tokensIn: 9, tokensOut: 9 }, ts: 900 },
];
const attr = (span: { attributes: Array<{ key: string; value: Record<string, unknown> }> }, key: string): unknown => {
  const a = span.attributes.find((x) => x.key === key);
  if (!a) return undefined;
  return a.value.stringValue ?? (a.value.intValue !== undefined ? Number(a.value.intValue) : a.value.doubleValue ?? a.value.boolValue);
};

test('span 树与维度:task.run 根 + LLM/工具/压缩子 span;sum 汇总行不双计', () => {
  const spans = buildTurnSpans('c1', 't1', EVENTS, {
    approval: { count: 2, totalMs: 5000, maxMs: 3000 }, engine: 'direct', sampleRate: 1,
  });
  assert.equal(spans.length, 4, 'root + inference + tool + compact');
  const root = spans.find((s) => s.name === 'task.run')!;
  assert.ok(root, '有 task.run 根 span');
  assert.equal(root.parentSpanId, undefined);
  assert.match(root.traceId, /^[0-9a-f]{32}$/);
  assert.match(root.spanId, /^[0-9a-f]{16}$/);
  assert.equal(root.startTimeUnixNano, '1000000000');
  assert.equal(root.endTimeUnixNano, '1700000000');
  assert.equal(attr(root, 'kinetaios.turn.tokens_in'), 100, 'source:sum 汇总行跳过');
  assert.equal(attr(root, 'kinetaios.turn.tokens_out'), 20);
  assert.equal(attr(root, 'kinetaios.cost.usd'), 0.01);
  assert.equal(attr(root, 'kinetaios.llm.calls'), 1);
  assert.equal(attr(root, 'kinetaios.turn.tool_calls'), 1);
  assert.equal(attr(root, 'kinetaios.turn.compactions'), 1);
  assert.equal(attr(root, 'kinetaios.engine'), 'direct');
  assert.equal(attr(root, 'kinetaios.approval.wait_ms'), 5000);
  assert.equal(attr(root, 'kinetaios.approval.wait_count'), 2);
  assert.equal(attr(root, 'kinetaios.approval.wait_max_ms'), 3000);
  assert.equal(root.status?.code, 2, '存在 turn/error → root 失败状态');

  const llm = spans.find((s) => s.name === 'gen_ai.client.inference.create')!;
  assert.equal(llm.parentSpanId, root.spanId);
  assert.equal(attr(llm, 'gen_ai.usage.input_tokens'), 100);
  assert.equal(attr(llm, 'gen_ai.usage.output_tokens'), 20);
  assert.equal(attr(llm, 'gen_ai.usage.cache_read_tokens'), 30);
  assert.equal(attr(llm, 'gen_ai.usage.cache_creation_tokens'), 5);
  assert.equal(attr(llm, 'kinetaios.cost.usd'), 0.01);
  assert.equal(attr(llm, 'kinetaios.llm.source'), 'llm');

  const tool = spans.find((s) => s.name === 'execute_tool')!;
  assert.equal(tool.parentSpanId, root.spanId);
  assert.equal(attr(tool, 'gen_ai.tool.name'), 'shell');
  assert.equal(attr(tool, 'kinetaios.tool.duration_ms'), 340);
  assert.equal(attr(tool, 'kinetaios.tool.output_raw_bytes'), 25_000);
  assert.equal(attr(tool, 'kinetaios.tool.output_spilled'), true);
  assert.equal(attr(tool, 'kinetaios.tool.outcome'), 'ok');
  // 工具 span 起点 = 事件 ts - durationMs
  assert.equal(tool.startTimeUnixNano, String((1400 - 340) * 1_000_000)); // 1060ms = 1,060,000,000 ns
  assert.equal(tool.endTimeUnixNano, String(1400 * 1_000_000));

  const compact = spans.find((s) => s.name === 'context.compact')!;
  assert.equal(attr(compact, 'kinetaios.compact.dropped_messages'), 7);
  assert.equal(attr(compact, 'kinetaios.compact.fallback'), false);
  assert.equal(attr(compact, 'kinetaios.compact.summary_chars'), 'SECRET_SUMMARY'.length);
});

test('隐私铁律:payload 不包含任何正文(消息/参数/结果/摘要/错误文本)', () => {
  const payload = buildOtlpPayload('c1', 't1', EVENTS, { sampleRate: 1 });
  assert.ok(payload);
  const json = JSON.stringify(payload);
  for (const secret of ['SECRET_TOKEN_ABC', 'SECRET_ARGS', 'SECRET_DROPPED', 'SECRET_SUMMARY', 'SECRET_ERR', 'xxxxx']) {
    assert.equal(json.includes(secret), false, `payload 不应包含正文片段: ${secret}`);
  }
  // 资源属性
  const res = payload!.resourceSpans[0]!.resource.attributes;
  assert.ok(res.some((a) => a.key === 'service.name' && (a.value as { stringValue?: string }).stringValue === 'kinetaios'));
  // 空事件 turn → 无 span
  assert.equal(buildTurnSpans('c1', 'missing', EVENTS).length, 0);
});

test('采样:rate 0 不导出 / rate 1 全导 / 同 traceId 确定性', () => {
  assert.equal(buildTurnSpans('c1', 't1', EVENTS, { sampleRate: 0 }).length, 0);
  assert.equal(buildTurnSpans('c1', 't1', EVENTS, { sampleRate: 1 }).length, 4);
  const tid = buildTurnSpans('c1', 't1', EVENTS, { sampleRate: 1 })[0]!.traceId;
  assert.equal(shouldSample(tid, 0.5), shouldSample(tid, 0.5), '确定性采样');
  assert.equal(shouldSample(tid, 0), false);
  assert.equal(shouldSample(tid, 1), true);
  // 确定性 id:同一 conv/turn 重复构建得到同一组 id
  const again = buildTurnSpans('c1', 't1', EVENTS, { sampleRate: 1 })[0]!;
  assert.equal(again.traceId, tid);
});

test('endpoint 归一化:完整 /v1/traces 原样,基址自动补全', () => {
  assert.equal(tracesUrl('https://cloud.langfuse.com/api/public/otel/v1/traces'), 'https://cloud.langfuse.com/api/public/otel/v1/traces');
  assert.equal(tracesUrl('http://localhost:4318'), 'http://localhost:4318/v1/traces');
  assert.equal(tracesUrl('https://cloud.langfuse.com/api/public/otel'), 'https://cloud.langfuse.com/api/public/otel/v1/traces');
  assert.equal(tracesUrl('http://x/v1/traces/'), 'http://x/v1/traces');
  assert.equal(tracesUrl(''), '');
});

test('失败落盘 spool → 下次 flush 续传成功并清空;仍失败则保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-otlp-'));
  setOtlpSpoolDir(dir);
  const payload = buildOtlpPayload('c1', 't1', EVENTS, { sampleRate: 1 })!;
  spoolOtlpPayload(payload);
  spoolOtlpPayload(payload);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 2);

  let calls = 0;
  let lastBody = '';
  setOtlpFetch((async (_url: string, init: { body: string; headers: Record<string, string> }) => {
    calls++;
    lastBody = String(init.body);
    assert.equal(init.headers.Authorization, 'Basic abc');
    return { ok: false, status: 503 } as unknown as Response;
  }) as unknown as typeof fetch);
  const cfg = { enabled: true, endpoint: 'http://collector:4318', authHeader: 'Basic abc', sampleRate: 1 };
  const sentFail = await flushSpooledOtlp(cfg);
  assert.equal(sentFail, 0);
  assert.equal(calls, 1, '首个失败后停止本轮,不空转');
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 2, '失败保留 spool');

  calls = 0;
  setOtlpFetch((async (url: string, init: { body: string }) => {
    calls++;
    lastBody = String(init.body);
    assert.equal(url, 'http://collector:4318/v1/traces');
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  const sentOk = await flushSpooledOtlp(cfg);
  assert.equal(sentOk, 2);
  assert.equal(calls, 2);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 0, '成功后删除 spool');
  assert.ok(lastBody.includes('resourceSpans'));
  assert.equal(await flushSpooledOtlp({ ...cfg, enabled: false }), 0, '未启用不补发');
  setOtlpFetch(null);
  setOtlpSpoolDir(null);
});

test('审批等待计时:按会话记录、drain 后清空', () => {
  recordApprovalWait('cA', 1200);
  recordApprovalWait('cA', 800);
  recordApprovalWait('cB', 50);
  const a = drainApprovalWaits('cA');
  assert.deepEqual(a, { count: 2, totalMs: 2000, maxMs: 1200 });
  assert.deepEqual(drainApprovalWaits('cA'), { count: 0, totalMs: 0, maxMs: 0 }, 'drain 后清空');
  assert.equal(drainApprovalWaits('cB').count, 1, '会话之间互不影响');
  recordApprovalWait(undefined, 100); // 无 convId 忽略
  assert.equal(drainApprovalWaits(undefined).count, 0);
});

void run();
