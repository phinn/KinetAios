// P2-1:压缩失败可见化 + 摘要模型回退(summarize → exec → 默认)+ transcript 上限按窗口×0.5 推导。
import { assert, test, run } from './harness';
import {
  compactHistory,
  summaryModelChain,
  transcriptTokenCapForWindow,
  MAX_TRANSCRIPT_TOKENS,
} from '../../src/main/AgentLoop';
import { applyEvent } from '../../src/shared/types';
import type { AgentEvent, AppSettings, ChatMsg, ConfigSnapshot, Conversation } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';

const snap = {
  apiProtocol: 'openai', model: 'main-model', apiKey: 'k', baseURL: 'http://localhost',
} as unknown as ConfigSnapshot;
const signal = new AbortController().signal;

function bigMsgs(tag: string, n: number): ChatMsg[] {
  return Array.from({ length: n }, (_, i) => ({
    role: 'user' as const,
    content: `${tag}-消息${i}:${'细节内容'.repeat(40)}`,
  }));
}

function mkProvider(opts: {
  failModels?: string[];
  emptyFor?: string[];
  okContent?: string;
  calls?: string[];
}): Provider {
  return {
    async streamComplete(messages, _tools, s): Promise<Completion> {
      const model = (s as ConfigSnapshot | undefined)?.model ?? '';
      opts.calls?.push(model);
      if (opts.emptyFor?.includes(model)) {
        return { content: '   ', toolCalls: [], tokensIn: 0, tokensOut: 0, rawAssistant: { role: 'assistant', content: '' } };
      }
      if (opts.failModels?.includes(model)) throw new Error(`model ${model} down`);
      const content = opts.okContent ?? '【任务目标】压缩后的摘要';
      return { content, toolCalls: [], tokensIn: 12, tokensOut: 6, rawAssistant: { role: 'assistant', content } };
    },
  };
}

test('summaryModelChain:summarize → exec → 默认,按 model+baseURL 去重', () => {
  const settings = { modelRouting: { summarize: 'cheap-model', exec: 'exec-model' } } as unknown as AppSettings;
  const chain = summaryModelChain(snap, { settings, profileSnapshot: () => null });
  assert.deepEqual(
    chain.map((c) => `${c.capability}:${c.snap.model}`),
    ['summarize:cheap-model', 'exec:exec-model', 'default:main-model'],
  );
  // 无任何路由覆盖 → 只有会话模型一个候选(不重复试同一模型)
  const plain = summaryModelChain(snap, { settings: {} as AppSettings, profileSnapshot: () => null });
  assert.equal(plain.length, 1);
  assert.equal(plain[0].snap.model, 'main-model');
  // 仅 exec 覆盖:summarize 未覆盖跟随会话模型 → [main-model, exec-model]
  const onlyExec = summaryModelChain(snap, {
    settings: { modelRouting: { exec: 'exec-model' } } as unknown as AppSettings,
    profileSnapshot: () => null,
  });
  assert.deepEqual(onlyExec.map((c) => c.snap.model), ['main-model', 'exec-model']);
});

test('transcriptTokenCapForWindow:模型有效窗口 × 0.5,受上限封顶、下限保护', () => {
  assert.equal(MAX_TRANSCRIPT_TOKENS, 18_000);
  assert.equal(transcriptTokenCapForWindow(8_000), 4_000, '小窗口摘要模型收紧到窗口一半');
  assert.equal(transcriptTokenCapForWindow(32_000), 16_000);
  assert.equal(transcriptTokenCapForWindow(128_000), 18_000, '大窗口受 MAX_TRANSCRIPT_TOKENS 封顶');
  assert.equal(transcriptTokenCapForWindow(1_000_000), 18_000);
  assert.equal(transcriptTokenCapForWindow(128_000, 4_000), 4_000, '自定义 ceiling 生效');
  assert.equal(transcriptTokenCapForWindow(128_000, 500), 2_000, '不低于 2000 token 下限');
});

test('compactHistory:全部候选摘要模型失败 → 发 fallback context 事件 + status,不静默', async () => {
  const prevSum = process.env.KINET_MODEL_SUMMARIZE;
  const prevExec = process.env.KINET_MODEL_EXEC;
  process.env.KINET_MODEL_SUMMARIZE = 'cheap-model';
  process.env.KINET_MODEL_EXEC = 'exec-model';
  try {
    const calls: string[] = [];
    const events: AgentEvent[] = [];
    const msgs = bigMsgs('allfail', 8);
    const out = await compactHistory(
      msgs, 500, mkProvider({ failModels: ['cheap-model', 'exec-model', 'main-model'], calls }), snap, signal,
      (e) => events.push(e),
    );
    assert.deepEqual(calls, ['cheap-model', 'exec-model', 'main-model'], '三级候选各试一次(summarize → exec → 默认)');
    assert.ok(!out.some((m) => typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]')), '失败时不产摘要');
    const ctx = events.find((e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context');
    assert.ok(ctx, '必须发 context 事件(不再静默)');
    assert.equal(ctx!.action, 'compacted');
    assert.equal(ctx!.fallback, true);
    assert.ok(String(ctx!.reason).includes('cheap-model down'), 'reason 带失败原因');
    assert.ok(ctx!.beforeTokens > ctx!.afterTokens, 'before/after 为真实 token 估算');
    const st = events.find((e): e is Extract<AgentEvent, { type: 'status' }> => e.type === 'status');
    assert.ok(st && st.text.includes('上下文压缩失败'), 'status 文本明示失败');
  } finally {
    if (prevSum === undefined) delete process.env.KINET_MODEL_SUMMARIZE; else process.env.KINET_MODEL_SUMMARIZE = prevSum;
    if (prevExec === undefined) delete process.env.KINET_MODEL_EXEC; else process.env.KINET_MODEL_EXEC = prevExec;
  }
});

test('compactHistory:summarize 模型失败 → 自动回退 exec 模型成功,事件标记 modelFallback', async () => {
  const prevSum = process.env.KINET_MODEL_SUMMARIZE;
  const prevExec = process.env.KINET_MODEL_EXEC;
  process.env.KINET_MODEL_SUMMARIZE = 'cheap-model';
  process.env.KINET_MODEL_EXEC = 'exec-model';
  try {
    const calls: string[] = [];
    const events: AgentEvent[] = [];
    const out = await compactHistory(
      bigMsgs('retry', 8), 500, mkProvider({ failModels: ['cheap-model'], calls }), snap, signal,
      (e) => events.push(e),
    );
    assert.deepEqual(calls, ['cheap-model', 'exec-model'], 'summarize 失败一次后回退 exec,不再打到默认模型');
    const sum = out.find((m) => typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]'));
    assert.ok(sum, '回退成功 → 产出摘要');
    const ctx = events.find((e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context');
    assert.ok(ctx && ctx.action === 'compacted');
    assert.equal(ctx!.fallback, undefined, '成功路径不是失败回退');
    assert.equal(ctx!.model, 'exec-model', '记录实际摘要模型');
    assert.equal(ctx!.modelFallback, true);
    const costs = events.filter((e): e is Extract<AgentEvent, { type: 'cost' }> => e.type === 'cost');
    assert.ok(costs.some((c) => c.source === 'compact'), 'cost 按实际摘要模型上报');
    const sts = events.filter((e): e is Extract<AgentEvent, { type: 'status' }> => e.type === 'status').map((e) => e.text);
    assert.ok(sts.some((t) => t.includes('已回退到 exec-model')), 'status 说明摘要模型回退');
  } finally {
    if (prevSum === undefined) delete process.env.KINET_MODEL_SUMMARIZE; else process.env.KINET_MODEL_SUMMARIZE = prevSum;
    if (prevExec === undefined) delete process.env.KINET_MODEL_EXEC; else process.env.KINET_MODEL_EXEC = prevExec;
  }
});

test('compactHistory:摘要模型返回空内容 → 按失败处理(fallback 事件,不产空摘要)', async () => {
  const prevSum = process.env.KINET_MODEL_SUMMARIZE;
  const prevExec = process.env.KINET_MODEL_EXEC;
  delete process.env.KINET_MODEL_SUMMARIZE;
  delete process.env.KINET_MODEL_EXEC;
  try {
    const events: AgentEvent[] = [];
    const out = await compactHistory(
      bigMsgs('empty', 8), 500, mkProvider({ emptyFor: ['main-model'] }), snap, signal,
      (e) => events.push(e),
    );
    assert.ok(!out.some((m) => typeof m.content === 'string' && m.content.startsWith('[早期对话摘要]')));
    const ctx = events.find((e): e is Extract<AgentEvent, { type: 'context' }> => e.type === 'context');
    assert.ok(ctx && ctx.fallback === true);
    assert.ok(String(ctx!.reason).includes('空内容'));
  } finally {
    if (prevSum !== undefined) process.env.KINET_MODEL_SUMMARIZE = prevSum;
    if (prevExec !== undefined) process.env.KINET_MODEL_EXEC = prevExec;
  }
});

test('applyEvent:压缩失败写常驻 compactWarning;成功压缩清除;trimmed 不影响', () => {
  const conv = {
    turns: [{ answer: '', steps: [], costUSD: 0, tokensIn: 0, tokensOut: 0, ts: 1, prompt: '' }],
    statusNote: null,
  } as unknown as Conversation;
  applyEvent(conv, { type: 'context', action: 'compacted', beforeTokens: 10_000, afterTokens: 3_000, fallback: true, reason: 'boom' });
  assert.ok(conv.compactWarning, '失败 → 常驻提示');
  assert.equal(conv.compactWarning!.reason, 'boom');
  assert.match(conv.statusNote ?? '', /压缩失败.*boom/);
  applyEvent(conv, { type: 'context', action: 'compacted', beforeTokens: 9_000, afterTokens: 2_500, model: 'main-model' });
  assert.equal(conv.compactWarning, null, '成功压缩 → 清除旧失败提示');
  assert.match(conv.statusNote ?? '', /main-model/);
  // 普通裁剪(statusNote 会被 token 清掉)不应重新点燃或清除常驻提示
  applyEvent(conv, { type: 'context', action: 'compacted', beforeTokens: 5_000, afterTokens: 2_000, fallback: true, reason: 'r2' });
  applyEvent(conv, { type: 'context', action: 'trimmed', beforeTokens: 5_000, afterTokens: 3_000 });
  assert.equal(conv.compactWarning!.reason, 'r2', 'trimmed 不覆盖失败提示');
});

void run();
