// OPT-1: 记忆注入按节预算 + 按节计量(对标 codex WorldState 分节字节直方图 #70406 + 延迟注入 #69573)。
//
// 背景:TaskManager.memoryBlock() 过去把 10 个节拼成一条字符串直接注入(memory_blocks / 事实锚点 /
// 铁律 / 热区 / 教训 / 检索记忆 / 知识图谱 / 会话摘要 / cwd)。只有"条数"上限,没有 token 预算,
// 也从不测量每节实际花了多少 —— 内容一多就静默吃预算,且没人知道钱花在哪一节。
//
// 本模块是纯函数:输入各节 {key, content},输出:
//   1) 每节按 token 配额截断(超出部分省略并附「用 recall_* 取全文」提示,保留语义可恢复);
//   2) 总预算超限时按优先级整节省略(goal/铁律 最先保,摘要/cwd 最先让);
//   3) 每节计量 {chars,bytes,tokens,rawTokens,budgetTokens,truncated,omitted} 供事件流/OTLP 落库。
//
// 口径与 P1-5 tool-budget 一致:tokens ≈ chars × coef(默认 0.75)。
import { tokensForChars } from './tool-budget';

export interface MemorySectionInput {
  key: string;
  content: string;
}

export interface MemorySectionStat {
  key: string;
  chars: number; // 原始内容字符数
  bytes: number; // 原始内容 UTF-8 字节数
  rawTokens: number; // 截断前估算 token
  tokens: number; // 实际注入后的估算 token(省略 = 0)
  budgetTokens: number; // 该节 token 配额
  truncated: boolean; // 是否因单节超配额被截断
  omitted: boolean; // 是否因总预算被整节省略
}

export interface BuiltMemoryBlock {
  block: string;
  stats: MemorySectionStat[];
  totalTokens: number;
  rawTotalTokens: number;
  truncatedKeys: string[];
  omittedKeys: string[];
}

/** 每节 token 配额(coef=0.75 时 1 token ≈ 1.33 字符) */
export const MEMORY_SECTION_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  goal: 600,
  memoryBlocks: 1600,
  facts: 450,
  rules: 800,
  hotRules: 400,
  lessons: 600,
  memories: 1200,
  triples: 260,
  episodes: 520,
  cwd: 80,
});

/** 未列出的节默认配额 */
export const DEFAULT_MEMORY_SECTION_BUDGET = 500;

/** 全部注入节合计上限(正常内容远小于此值;防止异常膨胀时整块失控) */
export const MEMORY_TOTAL_BUDGET_TOKENS = 7000;

/**
 * 总预算超限时的保留优先级(数值越小越优先保留)。
 * goal 永远第一(目标压制条款);其次是铁律与 memory_blocks(跨项目核心记忆);
 * 摘要/三元组/cwd 最低,最先让位。
 */
export const MEMORY_SECTION_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  goal: 1,
  rules: 2,
  memoryBlocks: 3,
  facts: 4,
  hotRules: 5,
  lessons: 6,
  memories: 7,
  triples: 8,
  episodes: 9,
  cwd: 10,
});

const DEFAULT_PRIORITY = 50;

/** 各节省略时的提示语(告诉模型去哪取全文,而不是让信息无声消失) */
const OMIT_HINT: Readonly<Record<string, (n: number) => string>> = Object.freeze({
  goal: (n) => `\n…(目标文本超出注入预算,已省略 ${n} 字符 — 完整目标仍保存在会话中,可用 /goal 查看)`,
  memoryBlocks: (n) => `\n…(本节超出注入预算,已省略 ${n} 字符 — 用 memory_view / memory_replace 查看或精简)`,
  facts: (n) => `\n…(本节超出注入预算,已省略 ${n} 字符 — 用 recall_fact(key) 取全文)`,
});
const DEFAULT_OMIT_HINT = (n: number): string => `\n…(本节超出注入预算,已省略 ${n} 字符 — 需要时用 recall_memory / recall_fact 取全文)`;

export function memorySectionBudget(key: string): number {
  const v = MEMORY_SECTION_BUDGETS[key];
  return typeof v === 'number' && v > 0 ? v : DEFAULT_MEMORY_SECTION_BUDGET;
}

export function memorySectionPriority(key: string): number {
  const v = MEMORY_SECTION_PRIORITY[key];
  return typeof v === 'number' ? v : DEFAULT_PRIORITY;
}

/** 不切坏代理对(emoji)的截断 */
function safeSlice(s: string, n: number): string {
  if (n <= 0) return '';
  if (n >= s.length) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** 单节按 token 配额截断;返回截断后的内容与是否发生截断 */
export function capMemorySection(
  key: string,
  content: string,
  budgetTokens: number,
  coef = 0.75,
): { content: string; truncated: boolean } {
  const c = Number.isFinite(coef) && coef > 0 ? coef : 0.75;
  const budget = Math.max(1, Math.floor(budgetTokens));
  if (tokensForChars(content.length, c) <= budget) return { content, truncated: false };
  const hintFor = OMIT_HINT[key] ?? DEFAULT_OMIT_HINT;
  // 提示语本身长度随省略字符数变化,留足余量(取省略字符数上限的十进制位数)
  const maxHint = hintFor(content.length).length;
  const keepChars = Math.max(0, Math.floor(budget / c) - maxHint);
  const kept = safeSlice(content, keepChars);
  const omitted = content.length - kept.length;
  if (omitted <= 0) return { content, truncated: false };
  return { content: kept + hintFor(omitted), truncated: true };
}

/**
 * 组装分节记忆块:单节配额截断 → 总预算按优先级整节省略 → 拼成 '\n\n' 连接的一段文本。
 * 空内容节直接跳过(不占配额、不进 stats)。
 */
export function buildMemoryBlock(
  sections: MemorySectionInput[],
  opts: { coef?: number; totalBudgetTokens?: number; budgets?: Record<string, number> } = {},
): BuiltMemoryBlock {
  const coef = Number.isFinite(opts.coef) && (opts.coef as number) > 0 ? (opts.coef as number) : 0.75;
  const totalBudget = Math.max(1, Math.floor(opts.totalBudgetTokens ?? MEMORY_TOTAL_BUDGET_TOKENS));
  const nonEmpty = sections.filter((s) => s && typeof s.content === 'string' && s.content.length > 0);

  const stats: MemorySectionStat[] = [];
  const capped: Array<{ stat: MemorySectionStat; content: string }> = [];
  let rawTotalTokens = 0;

  for (const s of nonEmpty) {
    const rawTokens = tokensForChars(s.content.length, coef);
    rawTotalTokens += rawTokens;
    const budgetTokens = opts.budgets?.[s.key] ?? memorySectionBudget(s.key);
    const { content, truncated } = capMemorySection(s.key, s.content, budgetTokens, coef);
    const stat: MemorySectionStat = {
      key: s.key,
      chars: s.content.length,
      bytes: Buffer.byteLength(s.content, 'utf8'),
      rawTokens,
      tokens: tokensForChars(content.length, coef),
      budgetTokens,
      truncated,
      omitted: false,
    };
    stats.push(stat);
    capped.push({ stat, content });
  }

  // 总预算:超限时从最低优先级的节开始整节省略,直到装进预算(至少保留最高优先级那一节)
  let totalTokens = stats.reduce((n, st) => n + st.tokens, 0);
  if (totalTokens > totalBudget) {
    const order = stats
      .map((st, i) => ({ st, i }))
      .sort((a, b) => memorySectionPriority(b.st.key) - memorySectionPriority(a.st.key) || b.i - a.i);
    for (const { st } of order) {
      if (totalTokens <= totalBudget) break;
      if (st.omitted) continue;
      st.omitted = true;
      totalTokens -= st.tokens;
      st.tokens = 0;
    }
  }

  const parts: string[] = [];
  const omittedKeys: string[] = [];
  const truncatedKeys: string[] = [];
  for (const { stat, content } of capped) {
    if (stat.omitted) {
      omittedKeys.push(stat.key);
      continue;
    }
    if (stat.truncated) truncatedKeys.push(stat.key);
    parts.push(content);
  }
  if (omittedKeys.length) {
    // 被总预算省略的节在块尾留一行线索(不进 stats 配额,极短)
    parts.push(`…(以下记忆节因总预算被整节省略:${omittedKeys.join(', ')} — 需要时用 recall_memory / recall_fact 取)`);
  }

  return {
    block: parts.join('\n\n'),
    stats,
    totalTokens,
    rawTotalTokens,
    truncatedKeys,
    omittedKeys,
  };
}

/** OTLP 属性名后缀:节 key 仅保留 [A-Za-z0-9_] 防注入非法属性名 */
export function sectionAttrKey(key: string): string {
  return String(key || '').replace(/[^A-Za-z0-9_]/g, '_') || 'section';
}
