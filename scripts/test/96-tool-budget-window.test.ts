// OPT-8: 工具输出 token 配额随模型上下文窗口伸缩(sqrt 缩放,0.5x~1.5x,上下限 clamp)。
import { assert, test, run } from './harness';
import {
  TOOL_BUDGET_BASE_WINDOW,
  TOOL_BUDGET_MIN_FACTOR,
  TOOL_BUDGET_MAX_FACTOR,
  TOOL_BUDGET_MIN_TOKENS,
  TOOL_BUDGET_MAX_TOKENS,
  toolBudgetFactor,
  toolTokenBudget,
  toolCharBudget,
  toolOutputStats,
  TOOL_TOKEN_BUDGETS,
  DEFAULT_TOOL_TOKEN_BUDGET,
} from '../../src/main/tool-budget';

test('toolBudgetFactor:未传/非法 → 1(旧行为);基准 1M → 1;128K/200K 触下限 0.5;4M 触上限 1.5', () => {
  assert.equal(toolBudgetFactor(), 1);
  assert.equal(toolBudgetFactor(0), 1);
  assert.equal(toolBudgetFactor(NaN), 1);
  assert.equal(toolBudgetFactor(-128_000), 1);
  assert.equal(toolBudgetFactor(TOOL_BUDGET_BASE_WINDOW), 1);
  assert.equal(toolBudgetFactor(128_000), TOOL_BUDGET_MIN_FACTOR, 'sqrt(0.128)=0.358 → 下限 0.5');
  assert.equal(toolBudgetFactor(200_000), TOOL_BUDGET_MIN_FACTOR, 'sqrt(0.2)=0.447 → 下限 0.5');
  assert.ok(Math.abs(toolBudgetFactor(400_000) - Math.sqrt(0.4)) < 1e-9, '400K → 0.632(平滑缩放)');
  assert.equal(toolBudgetFactor(4_000_000), TOOL_BUDGET_MAX_FACTOR, 'sqrt(4)=2 → 上限 1.5');
  assert.ok(toolBudgetFactor(400_000) > TOOL_BUDGET_MIN_FACTOR && toolBudgetFactor(400_000) < 1, '中间窗口单调');
});

test('toolTokenBudget:小窗口收紧、大窗口放宽;不传窗口保持静态配额', () => {
  // 静态基线(不传窗口/1M 窗口)
  assert.equal(toolTokenBudget('shell'), 3000);
  assert.equal(toolTokenBudget('shell', 1_000_000), 3000);
  assert.equal(toolTokenBudget('read_file', 1_000_000), 4000);
  // 128K 窗口:配额减半
  assert.equal(toolTokenBudget('shell', 128_000), 1500);
  assert.equal(toolTokenBudget('read_file', 128_000), 2000);
  assert.equal(toolTokenBudget('grep', 128_000), 1250);
  assert.equal(toolTokenBudget('glob', 128_000), 1000, '2000×0.5=1000');
  assert.equal(toolTokenBudget('unknown_tool', 128_000), 1500, '默认 3000×0.5');
  // 4M 窗口:配额放宽到 1.5x
  assert.equal(toolTokenBudget('shell', 4_000_000), 4500);
  assert.equal(toolTokenBudget('read_file', 4_000_000), 6000);
  assert.equal(toolTokenBudget('unknown_tool', 4_000_000), 4500);
  // 单调:窗口越大配额不降
  const w = [64_000, 128_000, 200_000, 400_000, 1_000_000, 2_000_000];
  const vals = w.map((x) => toolTokenBudget('shell', x));
  for (let i = 1; i < vals.length; i++) assert.ok(vals[i]! >= vals[i - 1]!, `窗口 ${w[i]} 配额应 ≥ 前一档`);
  // 上下限:所有工具在任何窗口下都夹在 [MIN, MAX]
  for (const name of [...Object.keys(TOOL_TOKEN_BUDGETS), 'unknown_tool']) {
    for (const win of [8_000, 128_000, 1_000_000, 64_000_000]) {
      const v = toolTokenBudget(name, win);
      assert.ok(v >= TOOL_BUDGET_MIN_TOKENS && v <= TOOL_BUDGET_MAX_TOKENS, `${name}@${win}=${v} 越界`);
    }
  }
  assert.equal(TOOL_BUDGET_MIN_TOKENS, 1000);
  assert.equal(TOOL_BUDGET_MAX_TOKENS, 12000);
  assert.equal(DEFAULT_TOOL_TOKEN_BUDGET, 3000, '默认配额常量不变');
});

test('toolCharBudget:字符上限随窗口缩放,旧字符阈值兜底仍取较小值', () => {
  assert.deepEqual(toolCharBudget('shell', 0.75, 8000), { budgetTokens: 3000, charCap: 4000 });
  const small = toolCharBudget('shell', 0.75, 8000, 128_000);
  assert.equal(small.budgetTokens, 1500);
  assert.equal(small.charCap, 2000, '1500 / 0.75');
  const big = toolCharBudget('read_file', 0.75, 8000, 4_000_000);
  assert.equal(big.budgetTokens, 6000);
  assert.equal(big.charCap, 8000, '6000/0.75=8000,legacyCharCap=8000 取小仍是 8000');
  const bigNoLegacy = toolCharBudget('read_file', 0.75, undefined, 4_000_000);
  assert.equal(bigNoLegacy.charCap, 8000, '6000/0.75=8000(无 legacy 兜底)');
  const capped = toolCharBudget('shell', 0.75, 1000, 128_000);
  assert.equal(capped.charCap, 1000, '策略包 truncateThreshold=1000 仍兜底');
  // 中文保守系数 1.0
  assert.equal(toolCharBudget('grep', 1.0, undefined, 128_000).charCap, 1250);
});

test('toolOutputStats:同一输出在小窗口下计入 spill,在 1M 窗口下不 spill', () => {
  const mid = 'a'.repeat(2400); // @0.75 = 1800 token
  assert.equal(toolOutputStats(mid, 'shell', 0.75, 8000).spilled, false, '1M:1800 ≤ 3000');
  const st = toolOutputStats(mid, 'shell', 0.75, 8000, 128_000);
  assert.equal(st.budgetTokens, 1500);
  assert.equal(st.rawTokens, 1800);
  assert.equal(st.spilled, true, '128K:1800 > 1500 → 超预算即落盘全文');
  // 大窗口下原本超 1M 配额的长输出不再 spill
  const long = 'b'.repeat(5200); // @0.75 = 3900 token
  assert.equal(toolOutputStats(long, 'shell', 0.75, 8000, 128_000).spilled, true, '3900 > 1500');
  assert.equal(toolOutputStats(long, 'shell', 0.75, 8000, 1_000_000).spilled, true, '3900 > 3000');
  assert.equal(toolOutputStats(long, 'shell', 0.75, 8000, 4_000_000).spilled, false, '3900 ≤ 4500(4M 窗口放宽)');
});

void run();
