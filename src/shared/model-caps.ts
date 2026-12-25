// 模型能力目录(2026-12 P0-3,借鉴 Codex models-manager/catalog.rs + protocol/openai_models.rs)。
//
// 现实问题:KinetAiosWin 的上下文预算/折叠线/主动压缩线/价格全部锚在「全局一对值」上
// (v2ModelWindow=1M、FOLD_TRIGGER=80K、priceUSD 只按 glm* 猜价)。换成 128K 窗口的模型时,
// 80K 折叠线 / 160K 主动压缩线会先撞 API 400 再走三级兜底;1M 窗口模型又可能被静态策略过早压缩;
// 非 GLM 模型成本按 GLM 价算,完全失真。
//
// 本文件是纯函数层(无 electron/fs,renderer 与主进程共用):
//   - BUILTIN_MODEL_CAPS:常见模型的窗口 / 最大输出 / 参考价 / 视觉 / 推理档(参考值,可被覆盖);
//   - matchModelCaps:按 id 与 keys(子串)最长匹配,模型名可带 provider 前缀(openai/gpt-4o);
//   - deriveBudgetFromCaps:由有效窗口推导 trim / 折叠触发线 / 折叠目标线 / 主动压缩线 / 步间预算。
//     1M 窗口的推导结果与历史默认值完全一致(80K / 40K / 160K / 30K / 15K),小窗口按比例收紧。
// 用户覆盖走 <userData>/model-caps.json(主进程 model-caps.ts 读取),与内置表合并时用户条目优先。
//
// ⚠️ 价格是 2026-12 的公开参考价(USD / 1M tokens),只用于成本估算;实际以账单为准,
//    可在 model-caps.json 里按 id 覆盖。

export interface ModelCaps {
  id: string;
  label?: string;
  /** 匹配键(小写):模型名(去掉 provider/ 前缀后)等于某个键,或以键开头,或包含键;最长命中优先 */
  keys: string[];
  /** 上下文窗口(token) */
  contextWindow: number;
  /** 单次最大输出(token) —— 取代 glm.ts 的 maxTokensFor 硬编码 */
  maxOutput: number;
  /** USD per 1M input tokens */
  priceIn: number;
  /** USD per 1M output tokens */
  priceOut: number;
  supportsVision: boolean;
  /** 是否支持推理档(reasoning_effort / thinking) */
  reasoning: boolean;
}

export const BUILTIN_MODEL_CAPS: ModelCaps[] = [
  // ── 智谱 GLM ──
  { id: 'glm-5.2', label: 'GLM-5.2', keys: ['glm-5', 'glm5', 'glm-4.7'], contextWindow: 1_000_000, maxOutput: 16_384, priceIn: 0.07, priceOut: 0.21, supportsVision: false, reasoning: true },
  { id: 'glm-4.6', label: 'GLM-4.6', keys: ['glm-4.6', 'glm-4.5'], contextWindow: 128_000, maxOutput: 16_384, priceIn: 0.07, priceOut: 0.21, supportsVision: false, reasoning: true },
  { id: 'glm-4.6v', label: 'GLM-4.6V', keys: ['glm-4.6v', 'glm-4.5v', 'glm-4v'], contextWindow: 128_000, maxOutput: 16_384, priceIn: 0.07, priceOut: 0.21, supportsVision: true, reasoning: false },
  { id: 'glm-4.5-air', label: 'GLM-4.5-Air', keys: ['glm-4.5-air', 'glm-4-air', 'glm-4-flash'], contextWindow: 128_000, maxOutput: 8_192, priceIn: 0.014, priceOut: 0.014, supportsVision: false, reasoning: true },
  // ── DeepSeek ──
  { id: 'deepseek-chat', label: 'DeepSeek V3', keys: ['deepseek-chat', 'deepseek-v3', 'deepseek-coder'], contextWindow: 128_000, maxOutput: 8_192, priceIn: 0.27, priceOut: 1.1, supportsVision: false, reasoning: false },
  { id: 'deepseek-reasoner', label: 'DeepSeek R1', keys: ['deepseek-reasoner', 'deepseek-r1'], contextWindow: 128_000, maxOutput: 65_536, priceIn: 0.55, priceOut: 2.19, supportsVision: false, reasoning: true },
  // ── 通义千问 ──
  { id: 'qwen-max', label: 'Qwen Max', keys: ['qwen-max', 'qwen3-max'], contextWindow: 128_000, maxOutput: 8_192, priceIn: 0.33, priceOut: 1.33, supportsVision: false, reasoning: false },
  { id: 'qwen-plus', label: 'Qwen Plus', keys: ['qwen-plus', 'qwen3-plus', 'qwen-turbo'], contextWindow: 128_000, maxOutput: 8_192, priceIn: 0.11, priceOut: 0.28, supportsVision: false, reasoning: false },
  // ── Anthropic Claude ──
  { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', keys: ['claude-sonnet-4', 'claude-3-7-sonnet', 'claude-3-5-sonnet', 'claude-sonnet'], contextWindow: 200_000, maxOutput: 64_000, priceIn: 3, priceOut: 15, supportsVision: true, reasoning: true },
  { id: 'claude-opus-4', label: 'Claude Opus 4', keys: ['claude-opus-4', 'claude-opus', 'claude-3-opus'], contextWindow: 200_000, maxOutput: 32_000, priceIn: 15, priceOut: 75, supportsVision: true, reasoning: true },
  { id: 'claude-haiku', label: 'Claude Haiku', keys: ['claude-haiku', 'claude-3-5-haiku', 'claude-3-haiku'], contextWindow: 200_000, maxOutput: 8_192, priceIn: 0.8, priceOut: 4, supportsVision: true, reasoning: false },
  // ── OpenAI ──
  { id: 'gpt-4o', label: 'GPT-4o', keys: ['gpt-4o'], contextWindow: 128_000, maxOutput: 16_384, priceIn: 2.5, priceOut: 10, supportsVision: true, reasoning: false },
  { id: 'gpt-4.1', label: 'GPT-4.1', keys: ['gpt-4.1'], contextWindow: 1_000_000, maxOutput: 32_768, priceIn: 2, priceOut: 8, supportsVision: true, reasoning: false },
  { id: 'gpt-5', label: 'GPT-5', keys: ['gpt-5', 'o3', 'o4-mini', 'o1'], contextWindow: 400_000, maxOutput: 128_000, priceIn: 1.25, priceOut: 10, supportsVision: true, reasoning: true },
  // ── 月之暗面 Kimi ──
  { id: 'kimi-k2', label: 'Kimi K2', keys: ['kimi-k2', 'kimi-k1', 'moonshot-v1'], contextWindow: 128_000, maxOutput: 8_192, priceIn: 0.6, priceOut: 2.5, supportsVision: false, reasoning: false },
  // ── MiniMax ──
  { id: 'minimax-m1', label: 'MiniMax M1', keys: ['minimax-m1', 'minimax-text', 'abab'], contextWindow: 245_000, maxOutput: 8_192, priceIn: 0.2, priceOut: 1.1, supportsVision: false, reasoning: true },
];

/** 模型名归一:小写、去首尾空白、去 provider/ 前缀(取最后一段)。 */
export function normalizeModelName(model: string): string {
  const m = String(model ?? '').trim().toLowerCase();
  if (!m) return '';
  const slash = m.lastIndexOf('/');
  return slash >= 0 && slash < m.length - 1 ? m.slice(slash + 1) : m;
}

/**
 * 在目录里找模型能力:先精确(id / key 相等),再按 key 子串最长匹配。
 * catalog 顺序即优先级:长度相同取先出现者(调用方把用户覆盖表放前面)。
 */
export function matchModelCaps(model: string, catalog: ModelCaps[] = BUILTIN_MODEL_CAPS): ModelCaps | null {
  const m = normalizeModelName(model);
  if (!m) return null;
  for (const c of catalog) {
    if (c.id.toLowerCase() === m) return c;
    if (c.keys.some((k) => k.toLowerCase() === m)) return c;
  }
  let best: ModelCaps | null = null;
  let bestLen = 0;
  for (const c of catalog) {
    for (const rawKey of c.keys) {
      const k = rawKey.toLowerCase();
      if (!k) continue;
      if (m.startsWith(k) || m.includes(k)) {
        if (k.length > bestLen) { best = c; bestLen = k.length; }
      }
    }
  }
  return best;
}

// ── 由窗口推导上下文预算 ──
// 比例以 1M 窗口的历史默认值为锚(80K 折叠触发 / 40K 目标 / 160K 主动压缩 / 30K 步间 / 15K trim),
// 小窗口有下限(避免几步就折),大窗口有上限(避免把 1M 窗口省成 200K 以下)。
export const CAPS_FOLD_RATIO = 0.08;
export const CAPS_FOLD_MIN = 24_000;
export const CAPS_FOLD_MAX = 200_000;
export const CAPS_INTERSTEP_RATIO = 0.03;
export const CAPS_INTERSTEP_MIN = 12_000;
export const CAPS_INTERSTEP_MAX = 80_000;
export const CAPS_TRIM_RATIO = 0.015;
export const CAPS_TRIM_MIN = 10_000;
export const CAPS_TRIM_MAX = 30_000;

export interface DerivedBudget {
  /** turn 内工具结果折叠触发线(估算 token) */
  foldTriggerTokens: number;
  /** 滞后折叠目标线 */
  foldTargetTokens: number;
  /** 主动结构化压缩触发线(估超此值先压缩,不等 API 400) */
  proactiveCompactTrigger: number;
  /** 步间/压缩保留预算 */
  interStepCompactBudget: number;
  /** reactive trim 预算 */
  trimBudget: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export function deriveBudgetFromCaps(
  caps: Pick<ModelCaps, 'contextWindow'>,
  opts: { hifi?: boolean; ratio?: number } = {},
): DerivedBudget {
  const w = Math.max(8_000, Number(caps?.contextWindow) || 128_000);
  const hifi = !!opts.hifi;
  const ratio = typeof opts.ratio === 'number' && opts.ratio > 0 ? opts.ratio : CAPS_FOLD_RATIO;
  const foldTrigger = clamp(Math.round(w * ratio), CAPS_FOLD_MIN, CAPS_FOLD_MAX);
  const foldTarget = Math.round(foldTrigger / 2);
  // 主动压缩线:≥ 折叠线×2,且不超过窗口的 60%(避免压缩完仍超窗);
  // 小窗口(如 128K:折叠 24K → 48K)也留出足够缓冲。hifi 模式放宽,但最多到窗口的 80%。
  const proactiveBase = Math.min(Math.round(w * 0.6), Math.max(foldTrigger * 2, foldTrigger + 8_000));
  const proactive = hifi ? Math.min(Math.round(w * 0.8), proactiveBase * 2) : proactiveBase;
  const interStep = clamp(Math.round(w * CAPS_INTERSTEP_RATIO), CAPS_INTERSTEP_MIN, CAPS_INTERSTEP_MAX);
  const trim = clamp(Math.round(w * CAPS_TRIM_RATIO), CAPS_TRIM_MIN, CAPS_TRIM_MAX);
  const mul = hifi ? 2 : 1;
  return {
    foldTriggerTokens: foldTrigger * mul,
    foldTargetTokens: foldTarget * mul,
    proactiveCompactTrigger: proactive,
    interStepCompactBudget: interStep * mul,
    trimBudget: trim * mul,
  };
}
