// OPT-14: 子代理预算与可观测 —— dispatch_agent / team member 默认(20 轮 / 20 万 token / $1)封顶,
// 超限 abort;结算事件 subagent → 持久化 subagent/run → OTLP span + 指标。
// 钉五件事:①limits 配置语义(省略/0=默认,负数=不设限) ②guard 累计与超限只触发一次
// ③OTLP span/指标 ④runMember 端到端:超 token 预算 → outcome=budget 并中止 ⑤maxTurns 真的封顶。
import { assert, test, run } from './harness';
import {
  SUBAGENT_DEFAULT_MAX_TURNS, SUBAGENT_DEFAULT_MAX_TOKENS, SUBAGENT_DEFAULT_MAX_COST_USD,
  resolveSubagentLimits, subagentMaxTurnsOpt, createSubagentGuard,
} from '../../src/main/subagent-budget';
import { runMember } from '../../src/main/teams';
import { getSettings, saveSettings } from '../../src/main/settings';
import { buildTurnSpans, buildOtlpMetricsPayload, type OtlpMetric } from '../../src/main/otlp';
import type { AgentEvent, ConfigSnapshot } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { TeamMember } from '../../src/main/store';
import type { EventRow } from '../../src/main/store';

test('resolveSubagentLimits:省略/0→默认值,正数→显式上限,负数→不设限(0)', () => {
  const def = resolveSubagentLimits();
  assert.equal(def.maxTurns, SUBAGENT_DEFAULT_MAX_TURNS);
  assert.equal(def.maxTokens, SUBAGENT_DEFAULT_MAX_TOKENS);
  assert.equal(def.maxCostUSD, SUBAGENT_DEFAULT_MAX_COST_USD);
  assert.equal(SUBAGENT_DEFAULT_MAX_TURNS, 20);
  assert.equal(SUBAGENT_DEFAULT_MAX_TOKENS, 200_000);
  assert.equal(SUBAGENT_DEFAULT_MAX_COST_USD, 1.0);
  // 显式 0 等同省略(JSON 里常写 0 表示"用默认")
  const zero = resolveSubagentLimits({ subAgentMaxTurns: 0, subAgentMaxTokens: 0, subAgentMaxCostUSD: 0 });
  assert.equal(zero.maxTurns, 20);
  assert.equal(zero.maxTokens, 200_000);
  assert.equal(zero.maxCostUSD, 1);
  // 正数原样生效(小数轮数向下取整)
  const custom = resolveSubagentLimits({ subAgentMaxTurns: 7.9, subAgentMaxTokens: 1234, subAgentMaxCostUSD: 0.5 });
  assert.equal(custom.maxTurns, 7);
  assert.equal(custom.maxTokens, 1234);
  assert.equal(custom.maxCostUSD, 0.5);
  // 负数 = 不设限(内部用 0 表示)
  const off = resolveSubagentLimits({ subAgentMaxTurns: -1, subAgentMaxTokens: -1, subAgentMaxCostUSD: -1 });
  assert.equal(off.maxTurns, 0);
  assert.equal(off.maxTokens, 0);
  assert.equal(off.maxCostUSD, 0);
  assert.equal(subagentMaxTurnsOpt(custom), 7);
  assert.equal(subagentMaxTurnsOpt(off), Infinity);
});

test('createSubagentGuard:累计 cost/tool,超 token 或超 $ 时只触发一次 abort 并给出原因', () => {
  const cost = (tokens: number, usd: number): AgentEvent => ({ type: 'cost', usd, tokens, tokensIn: tokens, tokensOut: 0 });
  const tool = (): AgentEvent => ({ type: 'tool', name: 'x', args: '{}', result: 'ok', durationMs: 1, outcome: 'ok' });
  // 未超限:累积正确、不触发
  let aborts = 0;
  const g1 = createSubagentGuard({ maxTurns: 20, maxTokens: 1000, maxCostUSD: 100 }, () => aborts++);
  g1.observe(cost(400, 0.2));
  g1.observe(tool());
  g1.observe(tool());
  assert.equal(g1.usage().llmCalls, 1);
  assert.equal(g1.usage().tokens, 400);
  assert.equal(g1.usage().toolCalls, 2);
  assert.ok(Math.abs(g1.usage().costUSD - 0.2) < 1e-9);
  assert.equal(aborts, 0);
  assert.equal(g1.exceeded(), null);
  // 边界值:等于上限不算超
  g1.observe(cost(600, 0.8));
  assert.equal(g1.exceeded(), null);
  assert.equal(aborts, 0);
  // 超过 token 上限 → 触发一次
  g1.observe(cost(1, 0.001));
  assert.equal(aborts, 1);
  assert.ok((g1.exceeded() ?? '').includes('tokens'));
  assert.ok((g1.exceeded() ?? '').includes('1,001'));
  g1.observe(cost(9999, 99)); // 再超也不重复触发
  assert.equal(aborts, 1);
  assert.equal(g1.usage().llmCalls, 4);
  // 超成本上限 → 原因含 $
  let aborts2 = 0;
  const g2 = createSubagentGuard({ maxTurns: 20, maxTokens: 0, maxCostUSD: 0.25 }, () => aborts2++);
  g2.observe(cost(10, 0.30));
  assert.equal(aborts2, 1);
  assert.ok((g2.exceeded() ?? '').includes('$0.300 超过上限 $0.25'));
  // 不设限(三者皆 0):永不触发
  let aborts3 = 0;
  const g3 = createSubagentGuard({ maxTurns: 0, maxTokens: 0, maxCostUSD: 0 }, () => aborts3++);
  g3.observe(cost(10_000_000, 500));
  assert.equal(aborts3, 0);
  assert.equal(g3.exceeded(), null);
  // usage() 返回快照,外部改不到内部状态
  const u = g3.usage();
  u.tokens = -1;
  assert.equal(g3.usage().tokens, 10_000_000);
});

test('OTLP:subagent/run → subagent.run span + runs/tokens/cost 指标(按 outcome)', () => {
  const mk = (seq: number, outcome: string, tokens: number, usd: number, dur: number): EventRow => ({
    seq, turnId: 't1', type: 'subagent/run', ts: 10_000 + seq * 1000,
    data: { type: 'subagent/run', name: 'dispatch_agent', engine: 'direct', outcome, llmCalls: 3, tokens, costUSD: usd, toolCalls: 2, durationMs: dur },
  });
  const evs: EventRow[] = [mk(1, 'done', 1000, 0.2, 500), mk(2, 'budget', 3000, 1.2, 4000), mk(3, 'failed', 10, 0.01, 100)];
  const spans = buildTurnSpans('c1', 't1', evs);
  const subSpans = spans.filter((s) => s.name === 'subagent.run');
  assert.equal(subSpans.length, 3);
  const attr = (sp: (typeof subSpans)[number], key: string): unknown => {
    const a = sp.attributes.find((x) => x.key === key);
    if (!a) return undefined;
    const v = a.value as Record<string, unknown>;
    return v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue);
  };
  const budgetSpan = subSpans[1]!;
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.outcome'), 'budget');
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.engine'), 'direct');
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.name'), 'dispatch_agent');
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.tokens'), 3000);
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.llm_calls'), 3);
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.tool_calls'), 2);
  assert.equal(attr(budgetSpan, 'kinetaios.subagent.duration_ms'), 4000);
  // 只有 failed 标 error(status 2);budget 不算错误
  assert.equal(subSpans[0]!.status.code, 0);
  assert.equal(budgetSpan.status.code, 0);
  assert.equal(subSpans[2]!.status.code, 2);

  const mp = buildOtlpMetricsPayload('c1', 't1', evs);
  assert.ok(!!mp);
  const metrics = mp!.resourceMetrics[0]!.scopeMetrics[0]!.metrics as OtlpMetric[];
  const runsM = metrics.find((m) => m.name === 'kinetaios.subagent.runs');
  assert.ok(!!runsM, '应有 kinetaios.subagent.runs');
  const sum = (runsM as unknown as { sum: { dataPoints: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }>; asInt: string }> } }).sum;
  assert.equal(sum.dataPoints.length, 3);
  const countOf = (oc: string): string | undefined =>
    sum.dataPoints.find((d) => d.attributes.find((a) => a.key === 'kinetaios.subagent.outcome')?.value.stringValue === oc)?.asInt;
  assert.equal(countOf('done'), '1');
  assert.equal(countOf('budget'), '1');
  assert.equal(countOf('failed'), '1');

  const tokM = metrics.find((m) => m.name === 'kinetaios.subagent.tokens');
  assert.ok(!!tokM, '应有 kinetaios.subagent.tokens');
  const tokH = (tokM as unknown as { histogram: { dataPoints: Array<{ count: string; sum: number }> } }).histogram;
  assert.equal(tokH.dataPoints[0]!.count, '3');
  assert.equal(tokH.dataPoints[0]!.sum, 1000 + 3000 + 10);

  const costM = metrics.find((m) => m.name === 'kinetaios.subagent.cost.usd');
  assert.ok(!!costM, '应有 kinetaios.subagent.cost.usd');
  const costH = (costM as unknown as { histogram: { dataPoints: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }>; count: string; sum: number }> } }).histogram;
  assert.equal(costH.dataPoints.length, 3);
  const budgetCost = costH.dataPoints.find((d) => d.attributes.find((a) => a.key === 'kinetaios.subagent.outcome')?.value.stringValue === 'budget');
  assert.ok(!!budgetCost);
  assert.equal(budgetCost!.count, '1');
  assert.ok(Math.abs(budgetCost!.sum - 1.2) < 1e-9);
});

const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;

function makeMember(): TeamMember {
  return {
    team_id: 't-x', member_id: 'm1', name: '小明', role: 'explorer', history: '[]',
    last_message: null, last_result: null, status: 'idle', created_at: 0, updated_at: 0,
  };
}

test('runMember 端到端:token 超预算 → 中止并结算 outcome=budget(usage 来自真实 cost 流)', async () => {
  const orig = getSettings();
  saveSettings({ ...orig, subAgentMaxTurns: 0, subAgentMaxTokens: 500, subAgentMaxCostUSD: -1 });
  try {
    let calls = 0;
    const provider: Provider = {
      async streamComplete(): Promise<Completion> {
        calls++;
        const args = JSON.stringify({ path: 'nope.txt' });
        return {
          content: '', toolCalls: [{ id: `c${calls}`, name: 'read_file', arguments: args }],
          tokensIn: 350, tokensOut: 150, // 每次 500 tokens → 第 2 次累计 1000 > 500
          rawAssistant: { role: 'assistant', content: '', tool_calls: [{ id: `c${calls}`, type: 'function', function: { name: 'read_file', arguments: args } }] },
        };
      },
    };
    const events: AgentEvent[] = [];
    const r = await runMember({
      member: makeMember(), userMessage: '去看看',
      runOpts: {
        provider, snap, signal: new AbortController().signal, cwd: process.cwd(),
        confirm: async () => true, convId: 'c-x',
        onEvent: (e) => events.push(e),
      },
    });
    assert.equal(calls, 2, '第 2 次 cost 累计超预算后应 abort,不再发起第 3 次');
    assert.equal(r.answer, '[已中断]');
    const subs = events.filter((e) => e.type === 'subagent') as Array<Extract<AgentEvent, { type: 'subagent' }>>;
    assert.equal(subs.length, 1);
    const ev = subs[0]!;
    assert.equal(ev.outcome, 'budget');
    assert.equal(ev.engine, 'team');
    assert.equal(ev.name, '小明');
    assert.equal(ev.tokens, 1000);
    assert.equal(ev.llmCalls, 2);
    assert.ok(ev.durationMs >= 0);
  } finally {
    saveSettings(orig);
  }
});

test('runMember 端到端:maxTurns 预算真的传给 AgentLoop(默认 20 轮封顶不再吃全局 0=无限)', async () => {
  const orig = getSettings();
  saveSettings({ ...orig, maxTurns: 0, subAgentMaxTurns: 2, subAgentMaxTokens: -1, subAgentMaxCostUSD: -1 });
  try {
    let calls = 0;
    const provider: Provider = {
      async streamComplete(): Promise<Completion> {
        calls++;
        const args = JSON.stringify({ command: 'echo hi' });
        return {
          content: '', toolCalls: [{ id: `c${calls}`, name: 'shell', arguments: args }],
          tokensIn: 1, tokensOut: 1,
          rawAssistant: { role: 'assistant', content: '', tool_calls: [{ id: `c${calls}`, type: 'function', function: { name: 'shell', arguments: args } }] },
        };
      },
    };
    const events: AgentEvent[] = [];
    await runMember({
      member: makeMember(), userMessage: '一直跑',
      runOpts: {
        provider, snap, signal: new AbortController().signal, cwd: process.cwd(),
        confirm: async () => true, convId: 'c-y',
        onEvent: (e) => events.push(e),
      },
    });
    assert.ok(calls >= 2 && calls <= 4, `maxTurns=2 应很快耗尽(实际调用 ${calls} 次)`);
    const ev = events.find((e) => e.type === 'subagent') as Extract<AgentEvent, { type: 'subagent' }> | undefined;
    assert.ok(!!ev, '应有 subagent 结算事件');
    assert.equal(ev!.outcome, 'budget'); // 轮数预算耗尽 → budget(不是 done / failed)
    assert.equal(ev!.llmCalls, calls);
  } finally {
    saveSettings(orig);
  }
});

test('runMember 端到端:正常完成 → outcome=done,usage 准确', async () => {
  const orig = getSettings();
  saveSettings({ ...orig, subAgentMaxTurns: 20, subAgentMaxTokens: 200_000, subAgentMaxCostUSD: -1 });
  try {
    const provider: Provider = {
      async streamComplete(): Promise<Completion> {
        return { content: '结论:一切正常', toolCalls: [], tokensIn: 120, tokensOut: 80, rawAssistant: { role: 'assistant', content: '结论:一切正常' } };
      },
    };
    const events: AgentEvent[] = [];
    const r = await runMember({
      member: makeMember(), userMessage: '看一下',
      runOpts: {
        provider, snap, signal: new AbortController().signal, cwd: process.cwd(),
        confirm: async () => true, convId: 'c-z',
        onEvent: (e) => events.push(e),
      },
    });
    assert.equal(r.answer, '结论:一切正常');
    const ev = events.find((e) => e.type === 'subagent') as Extract<AgentEvent, { type: 'subagent' }> | undefined;
    assert.ok(!!ev);
    assert.equal(ev!.outcome, 'done');
    assert.equal(ev!.tokens, 200);
    assert.equal(ev!.llmCalls, 1);
    assert.equal(ev!.toolCalls, 0);
  } finally {
    saveSettings(orig);
  }
});

void run();
