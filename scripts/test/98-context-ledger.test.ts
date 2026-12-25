// OPT-11: 上下文账单 —— 每次请求前把窗口占用拆成六节(system/tools/memory/summaries/toolResults/history)。
// 钉四件事:①消息归类 ②分节/总量/利用率计算 ③AgentLoop 真的在请求前发 context/ledger 事件
// ④OTLP span 与指标(kinetaios.context.tokens / usage_ratio)落地。
import { assert, test, run } from './harness';
import { buildContextLedger, classifyContextMessage, CONTEXT_LEDGER_KEYS } from '../../src/main/context-ledger';
import { runAgentLoop } from '../../src/main/AgentLoop';
import { contextWindowFor } from '../../src/main/model-caps';
import { buildTurnSpans, buildOtlpMetricsPayload, type OtlpMetric } from '../../src/main/otlp';
import type { AgentEvent, ChatMsg, ConfigSnapshot } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { Tool, ToolCtx } from '../../src/main/tools';
import type { EventRow } from '../../src/main/store';

test('消息归类:system / _memory / 摘要 / tool / 普通对话各归其节', () => {
  assert.equal(classifyContextMessage({ role: 'system', content: 'sys' }), 'system');
  assert.equal(classifyContextMessage({ role: 'user', content: '记忆块', _memory: true } as ChatMsg), 'memory');
  assert.equal(classifyContextMessage({ role: 'user', content: '[早期对话摘要]\n过去' }), 'summaries');
  assert.equal(classifyContextMessage({ role: 'tool', content: 'out', tool_call_id: 'x' } as ChatMsg), 'toolResults');
  assert.equal(classifyContextMessage({ role: 'user', content: 'hi' }), 'history');
  assert.equal(classifyContextMessage({ role: 'assistant', content: 'yo' }), 'history');
});

const tokOf = (ms: ChatMsg[]): number =>
  ms.reduce((n, m) => n + (typeof m.content === 'string' ? Math.ceil(m.content.length / 2) : 10), 0);

test('buildContextLedger:六节固定顺序、分节求和、利用率保留 4 位小数', () => {
  const msgs: ChatMsg[] = [
    { role: 'system', content: '12345678' }, // 4
    { role: 'user', content: '1234' }, // 2
    { role: 'assistant', content: '123456' }, // 3
    { role: 'tool', content: '1234567890', tool_call_id: 't' } as ChatMsg, // 5
    { role: 'user', content: '记忆..', _memory: true } as ChatMsg, // 2
    { role: 'user', content: '[早期对话摘要]\n1234' }, // 11
  ];
  const led = buildContextLedger({ messages: msgs, toolsTokens: 7, tokensOf: tokOf, windowTokens: 100 });
  assert.equal(JSON.stringify(led.sections.map((s) => s.key)), JSON.stringify([...CONTEXT_LEDGER_KEYS]));
  const byKey = Object.fromEntries(led.sections.map((s) => [s.key, s.tokens]));
  assert.equal(byKey.system, 4);
  assert.equal(byKey.tools, 7);
  assert.equal(byKey.memory, 2);
  assert.equal(byKey.summaries, 7); // '[早期对话摘要]\n1234' 13 字符 / 2 → 7
  assert.equal(byKey.toolResults, 5);
  assert.equal(byKey.history, 5); // user 2 + assistant 3
  assert.equal(led.totalTokens, 4 + 7 + 2 + 7 + 5 + 5);
  assert.equal(led.windowTokens, 100);
  assert.equal(led.usage, 0.3); // 30/100
  // 空消息:仍有六节(值为 0),窗口未知 → usage 0
  const empty = buildContextLedger({ messages: [], toolsTokens: -5, tokensOf: tokOf, windowTokens: 0 });
  assert.equal(empty.sections.length, 6);
  assert.equal(empty.totalTokens, 0);
  assert.equal(empty.usage, 0);
});

test('AgentLoop:发起请求前发出 context/ledger,字段与六节自洽(记忆块/工具/摘要/工具结果都归对)', async () => {
  const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
  const provider: Provider = {
    async streamComplete(): Promise<Completion> {
      return { content: 'done', toolCalls: [], tokensIn: 0, tokensOut: 0, rawAssistant: { role: 'assistant', content: 'done' } };
    },
  };
  const echoTool: Tool = {
    name: 'echo_test', description: 'echo', parameters: { type: 'object', properties: {} },
    readOnly: true, async run() { return 'ok'; },
  };
  const events: AgentEvent[] = [];
  await runAgentLoop({
    provider, tools: [echoTool], systemPrompt: '你是测试助手。', memoryBlock: '【长期记忆】\n- 用户偏好中文',
    snapshot: snap, userInput: '你好', history: [
      { role: 'user', content: '[早期对话摘要]\n以前聊过 A' },
      { role: 'assistant', content: '好的' },
    ] as ChatMsg[],
    ctx: { cwd: process.cwd(), confirm: async () => true } as unknown as ToolCtx,
    signal: new AbortController().signal, maxTurns: 5,
    policy: {
      trimBudget: 1_000_000, interStepCompactBudget: 1_000_000, truncateThreshold: 1_000_000,
      appendStepSummary: false, stepSummaryMaxChars: 0, stepResultMaxChars: 0, subAgentScope: 'none',
    },
    onEvent: (e) => events.push(e),
  });
  const ledgers = events.filter((e) => e.type === 'context/ledger') as Array<Extract<AgentEvent, { type: 'context/ledger' }>>;
  assert.equal(ledgers.length, 1, '一轮无工具调用的请求应只发 1 条账单单据');
  const L = ledgers[0]!;
  assert.equal(L.sections.length, 6);
  const byKey = Object.fromEntries(L.sections.map((s) => [s.key, s.tokens]));
  assert.ok(byKey.system! > 0, 'system 有值');
  assert.ok(byKey.tools! > 0, 'tools schema 有值');
  assert.ok(byKey.memory! > 0, '记忆块有值');
  assert.ok(byKey.summaries! > 0, '压缩摘要有值');
  assert.ok(byKey.history! > 0, '普通对话有值');
  assert.equal(byKey.toolResults, 0);
  assert.equal(L.totalTokens, L.sections.reduce((n, s) => n + s.tokens, 0));
  assert.equal(L.windowTokens, contextWindowFor(snap.model));
  assert.ok(L.windowTokens > 0);
  assert.ok(L.usage > 0 && L.usage < 1, `usage 合理:${L.usage}`);
});

test('OTLP:context/ledger → context.ledger span + context.tokens / usage_ratio 指标', () => {
  const sections = CONTEXT_LEDGER_KEYS.map((key, i) => ({ key, tokens: (i + 1) * 100 }));
  const total = sections.reduce((n, s) => n + s.tokens, 0);
  const evs: EventRow[] = [
    { seq: 1, turnId: 't1', type: 'context/ledger', ts: 1000, data: { type: 'context/ledger', totalTokens: total, windowTokens: 10000, usage: 0.21, sections } },
  ];
  const spans = buildTurnSpans('c1', 't1', evs);
  const span = spans.find((s) => s.name === 'context.ledger');
  assert.ok(!!span, '应有 context.ledger span');
  const attr = (key: string): unknown => {
    const a = span!.attributes.find((x) => x.key === key);
    if (!a) return undefined;
    const v = a.value as Record<string, unknown>;
    return v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue);
  };
  assert.equal(attr('kinetaios.context.total_tokens'), total);
  assert.equal(attr('kinetaios.context.window_tokens'), 10000);
  assert.equal(attr('kinetaios.context.usage'), 0.21);
  assert.equal(attr('kinetaios.context.section.memory.tokens'), 300);
  assert.equal(attr('kinetaios.context.section.history.tokens'), 600);

  const mp = buildOtlpMetricsPayload('c1', 't1', evs);
  assert.ok(!!mp);
  const metrics = mp!.resourceMetrics[0]!.scopeMetrics[0]!.metrics as OtlpMetric[];
  const tokensM = metrics.find((m) => m.name === 'kinetaios.context.tokens');
  assert.ok(!!tokensM, '应有 kinetaios.context.tokens');
  const g = (tokensM as unknown as { gauge: { dataPoints: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }>; asInt: string }> } }).gauge;
  assert.equal(g.dataPoints.length, 6);
  assert.equal(g.dataPoints[0]!.attributes.find((a) => a.key === 'kinetaios.context.section')!.value.stringValue, 'system');
  assert.equal(g.dataPoints[0]!.asInt, '100');
  assert.equal(g.dataPoints[5]!.asInt, '600');
  const usageM = metrics.find((m) => m.name === 'kinetaios.context.usage_ratio');
  assert.ok(!!usageM);
});

void run();
