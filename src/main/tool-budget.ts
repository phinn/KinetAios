// P1-5: 工具输出 token 预算 + 按工具配额(统一计量口径)。
// 旧口径是「字符数阈值」:truncateForModel 8000 字符 / shell 独立 20000 字符硬截 / spill 8000 字符,
// 对中文/代码偏差大,且所有工具一视同仁(shell 刷屏 8K 字符 ≈ 6K token,grep 只该拿 2.5K)。
// 现在统一用 token 计:
//   - 按工具给 token 配额(TOOL_TOKEN_BUDGETS),用校准后的 token/char 系数反推字符上限;
//   - 旧字符阈值仍作为兜底上限传入(策略包 truncateThreshold / hifi 翻倍),兼容既有行为;
//   - spill 阈值跟随「该工具配额」(超预算即落盘全文,模型可用 grep_tool_output 回捞);
//   - 观测字段 rawBytes / rawTokens / budgetTokens / spilled 随 tool 事件落库(OTLP 可直接读)。
//   - OPT-8: 配额按当前模型 contextWindow 缩放(sqrt 缩放,0.5x~1.5x,上下限 clamp),小窗口不再被单个工具输出挤爆。
// 纯函数、零运行时依赖(不 import electron),便于单测。

/** 默认工具输出预算(token) */
export const DEFAULT_TOOL_TOKEN_BUDGET = 3000;

/** 按工具的输出 token 配额(P1-5 报告口径:shell 3000 / read_file 4000 / grep 2500 / repo_map 2500 / diagnostics 3000 / web_fetch 2500 / 默认 3000) */
export const TOOL_TOKEN_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  shell: 3000,
  read_file: 4000,
  grep: 2500,
  grep_tool_output: 3000,
  repo_map: 2500,
  diagnostics: 3000,
  web_fetch: 2500,
  // 小结果工具给更紧的配额:它们正常输出本就不大,超了基本是误用(全盘 find / 递归列目录)
  glob: 2000,
  web_search: 2500,
});

/** 折算字符上限时的下限:配额再紧也至少保留头尾可读的一点内容(避免系数异常把输出砍没) */
export const MIN_OUTPUT_CHARS = 200;

// OPT-8: 工具配额随模型上下文窗口伸缩。
// 静态配额是在 1M 窗口默认模型下调的;换 128K 窗口时一个 shell 3000 token 就吃掉 2.3% 窗口,
// 几次工具调用即触发折叠/压缩;换 2M+ 窗口时又过于保守。按 sqrt(窗口/基准窗口) 平滑缩放:
//   128K → 0.5(下限)  200K → 0.5(下限)  400K → 0.632  1M → 1.0  4M+ → 1.5(上限)
// 不传窗口 / 非法窗口 → 系数 1(与旧行为完全一致)。
export const TOOL_BUDGET_BASE_WINDOW = 1_000_000;
export const TOOL_BUDGET_MIN_FACTOR = 0.5;
export const TOOL_BUDGET_MAX_FACTOR = 1.5;
export const TOOL_BUDGET_MIN_TOKENS = 1000;
export const TOOL_BUDGET_MAX_TOKENS = 12000;

/** 窗口 → 配额缩放系数(未传/非法窗口返回 1,基准 1M 返回 1) */
export function toolBudgetFactor(contextWindow?: number): number {
  const w = Number(contextWindow);
  if (!Number.isFinite(w) || w <= 0) return 1;
  const raw = Math.sqrt(w / TOOL_BUDGET_BASE_WINDOW);
  return Math.max(TOOL_BUDGET_MIN_FACTOR, Math.min(TOOL_BUDGET_MAX_FACTOR, raw));
}

/** 头尾各占 cap 的比例(与旧 truncateForModel 一致:头尾各 37.5%,中间 25% 留给省略注记) */
export const HEAD_TAIL_RATIO = 0.375;

/** 某工具的 token 预算(未在配额表里的工具用默认 3000;传 contextWindow 时按窗口缩放并夹在上下限内) */
export function toolTokenBudget(toolName: string, contextWindow?: number): number {
  const k = String(toolName || '').trim();
  const base = TOOL_TOKEN_BUDGETS[k] ?? DEFAULT_TOOL_TOKEN_BUDGET;
  const factor = toolBudgetFactor(contextWindow);
  if (factor === 1) return base;
  const scaled = Math.round(base * factor);
  return Math.max(TOOL_BUDGET_MIN_TOKENS, Math.min(TOOL_BUDGET_MAX_TOKENS, scaled));
}

/** 字符数 → 估算 token 数:floor(chars × 系数),系数非法时按默认 0.75 */
export function tokensForChars(chars: number, coef = 0.75): number {
  const c = Number.isFinite(coef) && coef > 0 ? coef : 0.75;
  return Math.max(0, Math.floor(Math.max(0, chars) * c));
}

/**
 * token 预算 → 字符上限:floor(tokenBudget / 系数)。
 * legacyCharCap 传入旧字符阈值(策略包 truncateThreshold 等)时取二者较小值作为兜底上限。
 */
export function charCapForTokens(tokenBudget: number, coef = 0.75, legacyCharCap?: number): number {
  const c = Number.isFinite(coef) && coef > 0 ? coef : 0.75;
  const byTokens = Math.max(MIN_OUTPUT_CHARS, Math.floor(Math.max(1, tokenBudget) / c));
  return legacyCharCap && legacyCharCap > 0 ? Math.min(legacyCharCap, byTokens) : byTokens;
}

/** 某工具在当前系数/策略下实际生效的 char 上限 + token 配额(contextWindow 传入时配额随窗口伸缩) */
export function toolCharBudget(
  toolName: string,
  coef = 0.75,
  legacyCharCap?: number,
  contextWindow?: number,
): { budgetTokens: number; charCap: number } {
  const budgetTokens = toolTokenBudget(toolName, contextWindow);
  return { budgetTokens, charCap: charCapForTokens(budgetTokens, coef, legacyCharCap) };
}

/**
 * 头尾保留式截断(不发散到 DB:调用方决定截断后的字符串去向)。
 * s 长度 ≤ cap 原样返回;超限时保留头尾各 37.5%,中间给出「省略 N 字符」注记。
 */
export function truncateByCharCap(s: string, cap: number): string {
  if (!Number.isFinite(cap) || cap <= 0 || s.length <= cap) return s;
  const edge = Math.max(1, Math.floor(cap * HEAD_TAIL_RATIO));
  if (s.length <= 2 * edge) return s;
  const omitted = s.length - 2 * edge;
  return `${s.slice(0, edge)}\n\n…[省略 ${omitted} 字符;UI 步骤详情可见完整结果]…\n\n${s.slice(-edge)}`;
}

export type ToolOutputStats = {
  rawBytes: number;   // 原始输出 UTF-8 字节数
  rawTokens: number;  // 原始输出估算 token 数
  budgetTokens: number; // 该工具 token 配额
  spilled: boolean;   // 是否被预算截断(超配额)
};

/** 工具输出观测统计(随 tool 事件落库;OTLP 可读) */
export function toolOutputStats(
  raw: string,
  toolName: string,
  coef = 0.75,
  legacyCharCap?: number,
  contextWindow?: number,
): ToolOutputStats {
  const { budgetTokens, charCap } = toolCharBudget(toolName, coef, legacyCharCap, contextWindow);
  return {
    rawBytes: Buffer.byteLength(raw, 'utf8'),
    rawTokens: tokensForChars(raw.length, coef),
    budgetTokens,
    spilled: raw.length > charCap,
  };
}
