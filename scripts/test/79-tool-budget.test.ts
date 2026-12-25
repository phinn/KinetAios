// P1-5:工具输出 token 预算 + 按工具配额。
// 覆盖:配额表 / token↔字符折算(含旧字符阈值兜底) / 头尾截断 / 按工具阈值 spill / OTLP 读取预算观测字段。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_TOOL_TOKEN_BUDGET,
  TOOL_TOKEN_BUDGETS,
  MIN_OUTPUT_CHARS,
  toolTokenBudget,
  tokensForChars,
  charCapForTokens,
  toolCharBudget,
  truncateByCharCap,
  toolOutputStats,
} from '../../src/main/tool-budget';
import { spillToolOutput, TOOL_OUTPUT_SPILL_THRESHOLD } from '../../src/main/tool-spill';
import { buildTurnSpans } from '../../src/main/otlp';
import type { EventRow } from '../../src/main/store';

const attr = (span: { attributes: Array<{ key: string; value: Record<string, unknown> }> }, key: string): unknown => {
  const a = span.attributes.find((x) => x.key === key);
  if (!a) return undefined;
  return a.value.stringValue ?? (a.value.intValue !== undefined ? Number(a.value.intValue) : a.value.doubleValue ?? a.value.boolValue);
};

test('按工具 token 配额表:报告口径逐项对齐,未知工具回退默认 3000', () => {
  assert.equal(toolTokenBudget('shell'), 3000);
  assert.equal(toolTokenBudget('read_file'), 4000);
  assert.equal(toolTokenBudget('grep'), 2500);
  assert.equal(toolTokenBudget('repo_map'), 2500);
  assert.equal(toolTokenBudget('diagnostics'), 3000);
  assert.equal(toolTokenBudget('web_fetch'), 2500);
  assert.equal(toolTokenBudget('some_new_tool'), DEFAULT_TOOL_TOKEN_BUDGET);
  assert.equal(toolTokenBudget(''), 3000);
  assert.equal(DEFAULT_TOOL_TOKEN_BUDGET, 3000);
  assert.equal(TOOL_TOKEN_BUDGETS.shell, 3000);
});

test('token ↔ 字符折算:用校准系数反推,旧字符阈值作为兜底上限', () => {
  // 3000 token @0.75 → 4000 字符
  assert.equal(charCapForTokens(3000, 0.75), 4000);
  // 4000 token @0.75 → 5333 字符
  assert.equal(charCapForTokens(4000, 0.75), Math.floor(4000 / 0.75));
  // 系数 1.0(中文偏保守)→ 3000 字符
  assert.equal(charCapForTokens(3000, 1.0), 3000);
  // 旧字符阈值更小 → 取较小值(策略包 truncateThreshold=100 仍生效)
  assert.equal(charCapForTokens(3000, 0.75, 100), 100);
  // 旧字符阈值更大 → 仍按 token 预算走
  assert.equal(charCapForTokens(3000, 0.75, 8000), 4000);
  // 系数非法/极小预算 → 不低于下限
  assert.equal(charCapForTokens(1, 0.75), MIN_OUTPUT_CHARS);
  assert.equal(charCapForTokens(3000, 0), 4000);
  assert.equal(tokensForChars(4000, 0.75), 3000);
  assert.equal(tokensForChars(10, 0), 7);
});

test('toolCharBudget / toolOutputStats:rawBytes/rawTokens/budgetTokens/spilled 口径', () => {
  const q = toolCharBudget('shell', 0.75, 8000);
  assert.equal(q.budgetTokens, 3000);
  assert.equal(q.charCap, 4000);
  const big = 'a'.repeat(10_000);
  const st = toolOutputStats(big, 'shell', 0.75, 8000);
  assert.equal(st.rawBytes, 10_000);
  assert.equal(st.rawTokens, 7500);
  assert.equal(st.budgetTokens, 3000);
  assert.equal(st.spilled, true, '10K 字符 @0.75 = 7500 token > 3000 配额 → 超预算');
  const small = toolOutputStats('hello 世界', 'read_file', 0.75, 8000);
  assert.equal(small.rawBytes, Buffer.byteLength('hello 世界', 'utf8'));
  assert.equal(small.rawTokens, tokensForChars('hello 世界'.length, 0.75));
  assert.equal(small.budgetTokens, 4000);
  assert.equal(small.spilled, false);
  // 同一输出对 grep(2500) 与 shell(3000) 的预算不同
  const mid = 'b'.repeat(3800); // @0.75 = 2850 token
  assert.equal(toolOutputStats(mid, 'grep', 0.75, 8000).spilled, true, '2850 > 2500');
  assert.equal(toolOutputStats(mid, 'shell', 0.75, 8000).spilled, false, '2850 ≤ 3000');
});

test('truncateByCharCap:短串原样,超限保留头尾各 37.5% 并给出省略字符数', () => {
  assert.equal(truncateByCharCap('short', 4000), 'short');
  const s = 'H'.repeat(1500) + 'M'.repeat(7000) + 'T'.repeat(1500);
  const out = truncateByCharCap(s, 4000);
  assert.match(out, /^H{1500}\n\n…\[省略 7000 字符;UI 步骤详情可见完整结果\]…\n\nT{1500}$/);
  assert.ok(!out.includes('M'), '中段被省略');
  // 非法 cap 不截断;极小 cap 仍至少保留头尾各 1 字符(不会输出空串)
  assert.equal(truncateByCharCap('abcdef', 0), 'abcdef');
  assert.equal(truncateByCharCap('abcdef', 2), 'a\n\n…[省略 4 字符;UI 步骤详情可见完整结果]…\n\nf');
});

test('spillToolOutput:thresholdChars 跟随工具配额(超预算即落盘全文),缺省仍 8000 兼容', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-budget-'));
  const prev = process.env.KINET_TOOL_OUTPUT_DIR;
  process.env.KINET_TOOL_OUTPUT_DIR = tmp;
  try {
    assert.equal(TOOL_OUTPUT_SPILL_THRESHOLD, 8000);
    const body = 'x'.repeat(5000);
    // 默认阈值 8000:5000 字符不落盘(旧行为)
    assert.equal(spillToolOutput('conv-budget', 'shell', body), null);
    // 按 shell 配额 @0.75 = 4000 字符:5000 超预算 → 落盘
    const f = spillToolOutput('conv-budget', 'shell', body, { thresholdChars: 4000 });
    assert.ok(f, '超过工具配额应落盘');
    assert.equal(fs.readFileSync(f!, 'utf8'), body, '落盘的是完整原文');
    // 未超配额 → 不落盘
    assert.equal(spillToolOutput('conv-budget', 'shell', 'y'.repeat(3999), { thresholdChars: 4000 }), null);
  } finally {
    if (prev === undefined) delete process.env.KINET_TOOL_OUTPUT_DIR;
    else process.env.KINET_TOOL_OUTPUT_DIR = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OTLP:优先读 tool/call 事件上的预算观测字段,老事件回退文本推断', () => {
  const events: EventRow[] = [
    { seq: 1, turnId: 't1', type: 'session/started', data: { type: 'session/started', engine: 'direct', sessionId: 's' }, ts: 1000 },
    {
      seq: 2, turnId: 't1', type: 'tool/call',
      data: {
        type: 'tool/call', name: 'shell', args: 'ls', result: 'short output', durationMs: 100, outcome: 'ok',
        rawBytes: 120_000, rawTokens: 30_000, budgetTokens: 3000, spilled: true,
      },
      ts: 1200,
    },
    {
      seq: 3, turnId: 't1', type: 'tool/call',
      data: { type: 'tool/call', name: 'read_file', args: 'a.ts', result: 'x'.repeat(9000), durationMs: 50, outcome: 'ok' },
      ts: 1300,
    },
  ];
  const spans = buildTurnSpans('c-budget', 't1', events, { sampleRate: 1, engine: 'direct' });
  const tools = spans.filter((s) => s.name === 'execute_tool');
  assert.equal(tools.length, 2);
  const first = tools.find((s) => attr(s, 'gen_ai.tool.name') === 'shell')!;
  assert.equal(attr(first, 'kinetaios.tool.output_raw_bytes'), 120_000);
  assert.equal(attr(first, 'kinetaios.tool.output_raw_tokens'), 30_000);
  assert.equal(attr(first, 'kinetaios.tool.output_budget_tokens'), 3000);
  assert.equal(attr(first, 'kinetaios.tool.output_spilled'), true, '以事件 spilled 为准,不靠文本猜');
  const legacy = tools.find((s) => attr(s, 'gen_ai.tool.name') === 'read_file')!;
  assert.equal(attr(legacy, 'kinetaios.tool.output_raw_bytes'), 9000, '老事件回退 result 字节数');
  assert.equal(attr(legacy, 'kinetaios.tool.output_spilled'), false);
  assert.equal(attr(legacy, 'kinetaios.tool.output_raw_tokens'), undefined, '无预算字段不硬造');
});

void run();
