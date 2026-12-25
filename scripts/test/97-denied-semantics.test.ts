// OPT-10: 拒绝/拦截 ≠ 工具失败 —— 下游消费方回归。
// 钉住五件事:①遥测单列 denied/blocked ②用量统计不计错误率 ③教训抽取不吃拒绝
// ④失败归因不把拒绝算成 tool ⑤轨迹对比/OTLP 不把被拦下当走通或当故障。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toolTelemetryOf } from '../../src/main/tool-telemetry';
import { failureDigest, repeatedFailurePatterns } from '../../src/main/lesson-signal';
import { attributeTurnFailure } from '../../src/main/turn-attribution';
import { traceFromEvents } from '../../src/main/trace-compare';
import { buildTurnSpans, buildOtlpMetricsPayload, type OtlpSpan } from '../../src/main/otlp';

// 独立临时库:别写进真实 history.db。
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-denied-'));
process.env.HOME = tmpHome;

import * as store from '../../src/main/store';
import type { EventRow } from '../../src/main/store';

const attrOf = (spans: OtlpSpan[], key: string): unknown => {
  for (const sp of spans) {
    const a = sp.attributes.find((x) => x.key === key);
    if (a) {
      const v = a.value as Record<string, unknown>;
      return v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue);
    }
  }
  return undefined;
};

test('下游反推:结果文案 → 遥测 → 步级 outcome 全链路一致(denied/blocked 不进错误)', () => {
  const denied = toolTelemetryOf('❌ 用户拒绝执行: rm -rf /tmp/x');
  const blocked = toolTelemetryOf('🚫 Hook 拦截(shell): 危险命令');
  const error = toolTelemetryOf('[exit 1] boom');
  assert.equal(denied.outcome, 'denied');
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(error.outcome, 'error');

  // 只是拒绝的步骤,不该出现在失败摘要/重复失败模式里
  const steps = [
    { name: 'shell', result: '❌ 用户拒绝执行: npm run build', outcome: denied.outcome },
    { name: 'shell', result: '❌ 用户拒绝执行: npm run build', outcome: denied.outcome },
    { name: 'write_file', result: '🚫 沙箱模式 [readOnly]: 写操作被禁止。', outcome: blocked.outcome },
    { name: 'edit_file', result: '🚫 已被 agent.policy.json 拦截 — 命中 deny 规则', outcome: blocked.outcome },
  ];
  assert.equal(failureDigest({ steps }), '');
  assert.equal(repeatedFailurePatterns(steps).length, 0);

  // 混进一条真实错误:只保留真实那条
  const mixed = [...steps, { name: 'shell', result: '[exit 2] tsc failed', outcome: error.outcome, errorKind: error.errorKind, errorSummary: error.errorSummary }];
  const digest = failureDigest({ steps: mixed });
  assert.ok(digest.includes('exit_code'), '真实错误应进摘要');
  assert.ok(!digest.includes('denied') && !digest.includes('blocked'), '拒绝/拦截不应进摘要');
});

test('失败归因:只有拒绝/拦截的轮次不归因为 tool 故障', () => {
  const deniedOnly = attributeTurnFailure({
    steps: [
      { name: 'shell', outcome: 'denied', result: '❌ 用户拒绝执行: x' },
      { name: 'shell', outcome: 'denied', result: '❌ 用户拒绝执行: x' },
      { name: 'write_file', outcome: 'blocked', result: '🚫 沙箱模式 [readOnly]' },
      { name: 'shell', outcome: 'denied', result: '❌ 用户拒绝执行: x' },
    ],
  });
  assert.equal(deniedOnly.primary, null);
  assert.equal(deniedOnly.classes.includes('tool'), false);

  const withError = attributeTurnFailure({
    steps: [{ name: 'shell', outcome: 'error', result: '[exit 1] x' }],
  });
  assert.equal(withError.primary, 'tool');
});

test('反事实轨迹:被拦截/拒绝的步骤不算走通(ok=false)', () => {
  const rows: EventRow[] = [
    { seq: 1, turnId: 't-tr', type: 'tool/call', ts: 1000, data: { type: 'tool/call', name: 'shell', args: '{}', result: '🚫 已拦截 — x', outcome: 'blocked' } },
    { seq: 2, turnId: 't-tr', type: 'tool/call', ts: 1001, data: { type: 'tool/call', name: 'shell', args: '{}', result: '❌ 用户拒绝执行: x', outcome: 'denied' } },
    { seq: 3, turnId: 't-tr', type: 'tool/call', ts: 1002, data: { type: 'tool/call', name: 'read_file', args: '{}', result: 'ok', outcome: 'ok' } },
    { seq: 4, turnId: 't-tr', type: 'tool/call', ts: 1003, data: { type: 'tool/call', name: 'shell', args: '{}', result: '[exit 1]', outcome: 'error' } },
  ];
  const tr = traceFromEvents(rows);
  assert.equal(tr.steps.length, 4);
  assert.equal(tr.steps[0]!.ok, false, 'blocked 不算 ok');
  assert.equal(tr.steps[1]!.ok, false, 'denied 不算 ok');
  assert.equal(tr.steps[2]!.ok, true);
  assert.equal(tr.steps[3]!.ok, false);
});

test('OTLP:denied/blocked 的 span 不带 error 状态,outcome 属性保留,error 仍标错', () => {
  const evs: EventRow[] = [
    { seq: 1, turnId: 't1', type: 'tool/call', ts: 2010, data: { type: 'tool/call', name: 'shell', args: '{}', result: '❌ 用户拒绝执行: x', durationMs: 5, outcome: 'denied' } },
    { seq: 2, turnId: 't1', type: 'tool/call', ts: 2020, data: { type: 'tool/call', name: 'shell', args: '{}', result: '🚫 已拦截 — x', durationMs: 5, outcome: 'blocked' } },
    { seq: 3, turnId: 't1', type: 'tool/call', ts: 2030, data: { type: 'tool/call', name: 'shell', args: '{}', result: '[exit 1] x', durationMs: 5, outcome: 'error' } },
  ];
  const spans = buildTurnSpans('c1', 't1', evs);
  const tools = spans.filter((s) => s.name === 'execute_tool');
  assert.equal(tools.length, 3);
  assert.equal(tools[0]!.status?.code, 0, 'denied → 非 error');
  assert.equal(tools[1]!.status?.code, 0, 'blocked → 非 error');
  assert.equal(tools[2]!.status?.code, 2, 'error → status 2');
  // outcome 属性原样上报(方便在指标里把拒绝/拦截与故障分开看)
  const outcomes = spans.filter((s) => s.name === 'execute_tool').map((s) => attrOf([s], 'kinetaios.tool.outcome'));
  assert.equal(outcomes[0], 'denied');
  assert.equal(outcomes[1], 'blocked');
  assert.equal(outcomes[2], 'error');
  // 指标:tool.calls 按 outcome 分组,三种各一个数据点
  const mp = buildOtlpMetricsPayload('c1', 't1', evs);
  assert.ok(!!mp, '应生成 metrics');
  const calls = mp!.resourceMetrics[0]!.scopeMetrics[0]!.metrics.find((m) => m.name === 'kinetaios.tool.calls');
  assert.ok(!!calls, '应有 kinetaios.tool.calls');
  const sum = (calls as unknown as { sum: { dataPoints: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }>; asInt: string }> } }).sum;
  const dpOutcomes = sum.dataPoints.map((d) => d.attributes.find((a) => a.key === 'kinetaios.tool.outcome')?.value.stringValue).sort();
  assert.equal(JSON.stringify(dpOutcomes), JSON.stringify(['blocked', 'denied', 'error']));
});

test('用量统计:denied/blocked 计入总调用数但不进错误率分母', () => {
  store.initStore();
  store.saveConversation({
    id: 'c-den',
    engine: 'direct',
    model: '',
    cwd: '/tmp',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    customTitle: null,
    directHistory: [],
    engineSessionId: null,
    turns: [],
    turnsLoaded: false,
    status: 'ready',
    statusNote: null,
    cost: 0,
    tokens: 0,
    tokensIn: 0,
    tokensOut: 0,
  } as never);
  store.appendEvent('c-den', 't1', { type: 'tool/call', name: 'shell', args: '{}', result: 'ok', outcome: 'ok' });
  store.appendEvent('c-den', 't1', { type: 'tool/call', name: 'shell', args: '{}', result: '[exit 1] boom', outcome: 'error', errorKind: 'exit_code' });
  store.appendEvent('c-den', 't1', { type: 'tool/call', name: 'shell', args: '{}', result: '❌ 用户拒绝执行: rm -rf /', outcome: 'denied' });
  store.appendEvent('c-den', 't1', { type: 'tool/call', name: 'read_file', args: '{}', result: '🚫 沙箱模式 [workspaceWrite]: 只能在工作目录内写入。', outcome: 'blocked' });

  const st = store.usageStats(7, 20);
  const shell = st.tools.find((x) => x.name === 'shell');
  const read = st.tools.find((x) => x.name === 'read_file');
  assert.ok(!!shell && !!read);
  assert.equal(shell!.calls, 3, 'shell 总调用含被拒绝那次');
  assert.equal(shell!.measured, 2, '分母只含 ok/error');
  assert.equal(shell!.errors, 1);
  assert.equal(shell!.rate, 0.5);
  assert.equal(read!.calls, 1);
  assert.equal(read!.measured, 0, '被沙箱拦下的不算失败也不算成功');
  assert.equal(read!.errors, 0);
  assert.equal(st.toolCalls, 4);
  assert.equal(st.toolCallsMeasured, 2);
  assert.equal(st.toolErrors, 1);
});

void run();
