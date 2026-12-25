// OPT-1: 记忆注入按节预算 + 按节计量。
// 覆盖:配额/优先级表 / 单节 token 截断与省略提示 / 总预算按优先级整节省略 / 代理对不被切坏 / OTLP context.inject 属性。
import { assert, test, run } from './harness';
import {
  MEMORY_SECTION_BUDGETS,
  MEMORY_TOTAL_BUDGET_TOKENS,
  DEFAULT_MEMORY_SECTION_BUDGET,
  memorySectionBudget,
  memorySectionPriority,
  capMemorySection,
  buildMemoryBlock,
  sectionAttrKey,
} from '../../src/main/memory-budget';
import { buildTurnSpans } from '../../src/main/otlp';
import type { EventRow } from '../../src/main/store';

const attr = (span: { attributes: Array<{ key: string; value: Record<string, unknown> }> }, key: string): unknown => {
  const a = span.attributes.find((x) => x.key === key);
  if (!a) return undefined;
  return a.value.stringValue ?? (a.value.intValue !== undefined ? Number(a.value.intValue) : a.value.doubleValue ?? a.value.boolValue);
};

test('分节配额与优先级表:已知节有配额,未知节回退默认;goal 最高优先', () => {
  assert.equal(memorySectionBudget('goal'), MEMORY_SECTION_BUDGETS.goal);
  assert.equal(memorySectionBudget('memories'), 1200);
  assert.equal(memorySectionBudget('unknown_section'), DEFAULT_MEMORY_SECTION_BUDGET);
  assert.equal(memorySectionPriority('goal'), 1);
  assert.ok(memorySectionPriority('rules') < memorySectionPriority('episodes'), '铁律比摘要优先保留');
  assert.equal(memorySectionPriority('unknown'), 50);
  assert.ok(MEMORY_TOTAL_BUDGET_TOKENS >= 6000, '总预算至少能装下默认配额合计');
});

test('buildMemoryBlock:未超限时原样拼接,统计与估算口径一致', () => {
  const built = buildMemoryBlock([
    { key: 'goal', content: '# 目标\n做 A' },
    { key: 'cwd', content: '## 当前工作目录\n/tmp' },
    { key: 'facts', content: '' }, // 空节跳过
  ]);
  assert.equal(built.block, '# 目标\n做 A\n\n## 当前工作目录\n/tmp');
  assert.equal(built.stats.length, 2);
  assert.equal(built.stats[0].key, 'goal');
  assert.equal(built.stats[0].chars, '# 目标\n做 A'.length);
  assert.equal(built.stats[0].bytes, Buffer.byteLength('# 目标\n做 A', 'utf8'));
  assert.equal(built.stats[0].tokens, Math.floor('# 目标\n做 A'.length * 0.75));
  assert.equal(built.stats[0].truncated, false);
  assert.equal(built.stats[0].omitted, false);
  assert.equal(built.totalTokens, built.stats[0].tokens + built.stats[1].tokens);
  assert.equal(built.rawTotalTokens, built.totalTokens);
  assert.deepEqual(built.truncatedKeys, []);
  assert.deepEqual(built.omittedKeys, []);
});

test('单节超配额:截断到配额内并附「用 recall 取全文」提示,原文长度保留在统计里', () => {
  const long = 'x'.repeat(10_000);
  const built = buildMemoryBlock([{ key: 'memories', content: long }]);
  const st = built.stats[0];
  assert.equal(st.truncated, true);
  assert.equal(st.omitted, false);
  assert.equal(st.rawTokens, Math.floor(10_000 * 0.75));
  assert.ok(st.tokens <= st.budgetTokens + 1, `注入 token ${st.tokens} 不超过配额 ${st.budgetTokens}`);
  assert.ok(built.block.length < 10_000, '块被截短');
  assert.ok(built.block.includes('本节超出注入预算'), '有省略提示');
  assert.ok(built.block.includes('recall_memory'), '提示告诉模型去哪取全文');
  assert.deepEqual(built.truncatedKeys, ['memories']);
  // memoryBlocks 用专属提示(memory_view)
  const mb = capMemorySection('memoryBlocks', 'y'.repeat(5000), 100);
  assert.ok(mb.truncated && mb.content.includes('memory_view'));
});

test('总预算超限:从最低优先级整节省略,goal/铁律保留,块尾列出被省略节', () => {
  const built = buildMemoryBlock(
    [
      { key: 'goal', content: 'G'.repeat(100) }, // 75 tok
      { key: 'rules', content: 'R'.repeat(100) }, // 75 tok
      { key: 'memories', content: 'M'.repeat(100) }, // 75 tok
      { key: 'episodes', content: 'E'.repeat(400) }, // 300 tok (<=520 不截断)
      { key: 'cwd', content: 'C'.repeat(40) }, // 30 tok
    ],
    { totalBudgetTokens: 400 },
  );
  assert.ok(built.totalTokens <= 400, `totalTokens=${built.totalTokens} 应不超过总预算`);
  assert.equal(built.totalTokens, 225, 'goal+rules+memories 共 225 tok');
  // 优先级最低的 episodes / cwd 被省略;goal/rules/memories 保留
  assert.deepEqual(built.omittedKeys, ['episodes', 'cwd']);
  const byKey = Object.fromEntries(built.stats.map((s) => [s.key, s]));
  assert.equal(byKey.episodes.omitted, true);
  assert.equal(byKey.episodes.tokens, 0);
  assert.equal(byKey.goal.omitted, false);
  assert.equal(byKey.rules.omitted, false);
  assert.equal(byKey.memories.omitted, false);
  assert.ok(built.block.includes('G'.repeat(100)), 'goal 原样保留');
  assert.ok(!built.block.includes('EEEE'), '被省略节正文不进块');
  assert.ok(built.block.includes('因总预算被整节省略:episodes, cwd'), '块尾有省略线索');
});

test('capMemorySection:代理对不被切成半个字符', () => {
  const emoji = '😀'.repeat(2000);
  const { content, truncated } = capMemorySection('memories', emoji, 50);
  assert.equal(truncated, true);
  // 无孤立代理项
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(content), false, '不能留下高位孤立代理');
  assert.equal(/(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(content), false, '不能留下低位孤立代理');
});

test('OTLP:context/inject 事件折出 context.inject span,按节带 tokens/bytes 与截断标记', () => {
  const sections = [
    { key: 'goal', chars: 20, bytes: 32, rawTokens: 15, tokens: 15, budgetTokens: 600, truncated: false, omitted: false },
    { key: 'memories', chars: 5000, bytes: 5200, rawTokens: 3750, tokens: 1198, budgetTokens: 1200, truncated: true, omitted: false },
    { key: 'episodes', chars: 800, bytes: 800, rawTokens: 600, tokens: 0, budgetTokens: 520, truncated: false, omitted: true },
  ];
  const events: EventRow[] = [
    { seq: 1, turnId: 't1', type: 'session/started', data: { type: 'session/started', engine: 'direct', sessionId: 's' }, ts: 1000 },
    { seq: 2, turnId: 't1', type: 'context/inject', data: { type: 'context/inject', totalTokens: 1213, rawTokens: 4365, sections }, ts: 1050 },
    { seq: 3, turnId: 't1', type: 'turn/meta', data: { type: 'turn/meta', costUSD: 0.01, tokensIn: 1000, tokensOut: 100, cacheRead: 0 }, ts: 1100 },
  ];
  const spans = buildTurnSpans('c-opt1', 't1', events, { sampleRate: 1, engine: 'direct' });
  const inj = spans.find((s) => s.name === 'context.inject');
  assert.ok(!!inj, '应有 context.inject span');
  assert.equal(attr(inj!, 'kinetaios.memory.total_tokens'), 1213);
  assert.equal(attr(inj!, 'kinetaios.memory.raw_tokens'), 4365);
  assert.equal(attr(inj!, 'kinetaios.memory.section_count'), 3);
  assert.equal(attr(inj!, 'kinetaios.memory.truncated_sections'), 1);
  assert.equal(attr(inj!, 'kinetaios.memory.omitted_sections'), 1);
  assert.equal(attr(inj!, 'kinetaios.memory.section.memories.tokens'), 1198);
  assert.equal(attr(inj!, 'kinetaios.memory.section.memories.bytes'), 5200);
  assert.equal(attr(inj!, 'kinetaios.memory.section.memories.truncated'), true);
  assert.equal(attr(inj!, 'kinetaios.memory.section.episodes.omitted'), true);
  assert.equal(attr(inj!, 'kinetaios.memory.section.goal.truncated'), undefined, '未截断不硬造标记');
  assert.equal(sectionAttrKey('bad key!'), 'bad_key_');
  assert.equal(sectionAttrKey(''), 'section');
});

void run();
