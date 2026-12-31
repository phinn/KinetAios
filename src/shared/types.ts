// Shared types + pure state logic. Imported by main (CJS) and renderer (bundled).
// Type-only and pure-function — no Node- or DOM-only APIs in here.
import type { Lang } from './i18n';
import type { ProviderKind } from './providerEndpoints';
import { deriveBudgetFromCaps, type ModelCaps } from './model-caps';

// 版本更新检查结构(main/updater.ts 产出,KinetAPI 引用)
import type { UpdateInfo } from './version';
export type { UpdateInfo };

// OpenAI chat-message shape (loose — tool_calls / tool_call_id optional). Both
// providers normalize to this so AgentLoop history is protocol-agnostic.
// content 支持 string(纯文本) 或 ContentPart[](多模态:文本+图片)。
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export type ChatMsg = {
  role: string;
  content: string | ContentPart[] | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  [k: string]: unknown; // _memory, _pinned, _transient(仅本轮 in-flight 可见,不持久化)等标记字段
};

export type APIProtocol = 'openai' | 'anthropic';
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
// shell 执行确认档位(2026-12 P0-2 扩档,从二值升级为五档;与 Trust Dial 分类 + 前缀白名单配合):
//   never      全部放行(不弹窗)
//   onRequest  仅「策略 ask 命中 / 不可逆 / 系统级」才弹窗;可回滚的写(构建、测试、git 本地提交)直接放行
//   onFailure  异常才问:可回滚的写先放行,只有该动作近期失败率超阈值(Trust Dial 判 ask 且有 ≥5 次样本)才弹窗
//   untrusted  不可信才问(最保守的自动档):仅「白名单前缀命中 / 可回滚写且近 30 天样本≥5、失败率≤15%」放行
//   always     每次都问(只读白名单与已授权前缀仍放行)
// policy 的 deny 与不可逆/系统级动作在除 never 外的所有档位仍要人工确认。
export type ApprovalPolicy = 'always' | 'never' | 'onRequest' | 'onFailure' | 'untrusted';

// ── 确认桥的附属信息(2026-12)──
// 工具调用 ctx.confirm 时把「为什么问」带给主进程:Guardian 影子审查、前缀白名单、弹窗展示都要用。
// ruleAction: agent.policy.json / 内置规则对这条命令的判定('deny' 不会走到 confirm,只可能是 ask/allow/none)。
export interface ConfirmMeta {
  cwd?: string;
  ruleAction?: 'deny' | 'ask' | 'allow' | 'none';
  ruleReason?: string;
  ruleSource?: string;
  /** sandbox = shell 被沙箱拒绝后请求「脱离沙箱重跑一次」(必须人工确认,不走只读/前缀快捷放行) */
  source?: 'shell' | 'wait_for' | 'computer-use' | 'sandbox' | 'other';
  /** 所属会话 id(session 级前缀白名单按会话隔离;缺省 = 全局) */
  convId?: string;
  /** 原始命令文本(display 文本可能带「⚠️ 策略要求确认…」前缀;前缀匹配/信任分类/Guardian 都用原始命令) */
  rawCmd?: string;
  /** P2-4: 强制弹窗确认(绕过 approval=never / 只读白名单 / 前缀白名单 / Guardian 自动放行;完全访问守卫二次确认用) */
  forcePrompt?: boolean;
}
// 用户在确认弹窗里的选择粒度:一次 / 本会话不再问(整会话) / 本会话允许该命令前缀 / 总是允许该前缀。
// 'timeout' 仅用于 Guardian 记录(弹窗 5 分钟无响应自动拒绝),不会从 renderer 传来。
export type ConfirmScope = 'once' | 'session' | 'session_prefix' | 'always_prefix' | 'timeout';
// Guardian 审查模式:off 关闭 / shadow 影子(只记录不改行为) / semiAuto 半自动(低风险高置信自动放行一次)。
export type GuardianMode = 'off' | 'shadow' | 'semiAuto';
// 半自动放行后推给 renderer 的提示(让用户知道哪条命令被 Guardian 放行了)。
export interface GuardianNotice {
  cmd: string;
  risk: string;
  confidence: number;
  reason: string;
}
// 弹窗里展示的 Guardian 建议(semiAuto 模式未达自动放行门槛时附上,供人参考)。
export interface GuardianSuggestionInfo {
  verdict: string;
  risk: string;
  confidence: number;
  reason: string;
  /** 未自动放行的原因(shouldAutoApprove 的 why) */
  blocked?: string;
}
// Guardian 审查记录(store.guardian_reviews 一行;统计面板与抽检用)。
export interface GuardianReviewInfo {
  id: number;
  ts: number;
  cmd: string;
  cwd?: string | null;
  mode: string;
  verdict: string | null;
  risk: string | null;
  confidence: number | null;
  reason?: string | null;
  model?: string | null;
  ms?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costUSD?: number | null;
  /** 人工决定:allow / allow_session / allow_prefix_session / allow_prefix_always / deny / timeout / auto */
  human: string;
  /** 1 = 一致, 0 = 不一致, null = 不计入对照(abstain / 超时 / 无结论) */
  agrees: number | null;
}
// 模型能力卡(P0-3):目录解析结果 + 目录表(设置页展示用)
export interface ModelCapsView extends ModelCaps {
  matched: boolean;
  source: 'builtin' | 'user' | 'fallback';
  resolvedFrom?: string;
}
export interface ModelCapsResponse {
  current: ModelCapsView;
  catalog: ModelCaps[];
}
export interface GuardianStatsInfo {
  total: number;
  compared: number;
  agreed: number;
  /** 0..1;compared=0 时为 null */
  agreeRate: number | null;
  shadowTotal: number;
  semiAutoTotal: number;
  autoApproved: number;
  recent: GuardianReviewInfo[];
}

// 内置引擎种类。插件引擎(Plugin SDK v3)用 `plugin:<name>` 前缀,不在此穷举。
// Builtin engine kinds. Plugin engines use the `plugin:<name>` prefix (Plugin SDK v3).
export type BuiltinEngineKind = 'direct' | 'directV2' | 'directV3' | 'directV4' | 'directV5' | 'claudeCode' | 'codex';
export const BUILTIN_ENGINE_KINDS: readonly BuiltinEngineKind[] = ['direct', 'directV2', 'directV3', 'directV4', 'directV5', 'claudeCode', 'codex'];
export type EngineKind = BuiltinEngineKind | `plugin:${string}`;

// ── 后台 Job(V3 deep 路径 Job 化)──
// Job 是引擎无关的后台执行单元:提交后立即可继续对话,完成/失败/取消状态经 IPC 通知。
// Job is an engine-agnostic background execution unit; the session stays usable after submit.
export type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'killed';
export type JobKind = 'v3-deep' | 'v4-legis' | 'dispatch' | 'workflow' | 'remote';
// renderer 可见的 Job 摘要(payload/checkpoint 不出主进程,体积大且无展示价值)
export interface JobInfo {
  id: string;
  convId: string;
  turnId: string | null;
  kind: JobKind;
  status: JobStatus;
  title: string;          // 展示名(V3 deep = 用户 prompt 前 60 字)
  error: string | null;
  costUSD: number;        // job 执行期累计 cost 事件求和
  createdAt: number;
  updatedAt: number;
}

// Intent 账本(渲染层卡片):主进程 intent-ledger.intentViews 产出。
export interface IntentEvidenceInfo { kind: string; ok: boolean; detail: string; at: number }
export interface IntentInfo {
  id: string;
  convId: string;
  title: string;
  contract: string;
  status: 'open' | 'done' | 'dropped';
  budgetUSD: number;
  spentUSD: number;
  createdAt: number;
  updatedAt: number;
  passed: number;
  failed: number;
  evidence: IntentEvidenceInfo[];
}

// 插件引擎 id ↔ 插件名。plugin:foo ↔ foo。 / Plugin engine id ↔ plugin name.
export function pluginEngineName(engine: string): string {
  return engine.startsWith('plugin:') ? engine.slice('plugin:'.length) : engine;
}
export function isPluginEngine(engine: string): engine is `plugin:${string}` {
  return engine.startsWith('plugin:');
}

// 上下文模式 —— 控制工具结果截断策略与上下文预算。以后可扩展更多模式(如 deep-research)。
// Context mode — controls tool result truncation + context budget. Extensible for future modes.
// 注意:ContextMode 是用户级覆盖开关,真正的默认策略来自 ENGINE_POLICIES (按 engine 独立配置)。
// 关系:用户设置 contextMode='hifi' → 对应 engine 策略的 budget/threshold 翻倍;设置 'standard' → 严格按默认策略。
export type ContextMode = 'standard' | 'hifi';
export const CONTEXT_MODES: ContextMode[] = ['standard', 'hifi'];

// 引擎上下文策略包 —— 不同 engine 对上下文的需求完全不同,统一用策略对象描述。
// v1 Direct 是单 ReAct 短对话;v2 DirectV2 是多步累积,plan 上下文必须留住;
// sub-agent 完全独立,只信 prompt 不信 history。
// 一个策略里把所有"上下文相关魔数"集中,改一处生效全部 engine。
export type EngineContextPolicy = {
  /** reactive trim 预算(history 字符总和超过则砍旧消息)。hifi 模式翻倍。 */
  trimBudget: number;
  /** step 间 compact 预算(v2 才用:每步完成后,多步累积的 history 摘要后塞回的字符上限)。 */
  interStepCompactBudget: number;
  /** 工具结果截断阈值(单条 tool 输出的最大字符数)。hifi 模式翻倍。 */
  truncateThreshold: number;
  /** v2 步骤完成时是否往 history 追加"步骤摘要消息"(否则下一步靠 read_file 拿产物)。 */
  appendStepSummary: boolean;
  /** 摘要消息最大保留字数(超过则截短,逼模型用 remember_fact 存关键数据)。 */
  stepSummaryMaxChars: number;
  /** 步骤完整结果的最大保留字数(存 PlanStep.result,不进 prompt 但 Judge/replan 可引用)。0 = 不截断。 */
  stepResultMaxChars: number;
  /** V3 deep 同层只读节点的并行上限(M4)。缺省 3,防 provider 限流;写节点始终串行。 */
  dagConcurrency?: number;
  /** sub-agent 接收 history 的默认范围(给 dispatch_agent 的默认 scope.mode)。 */
  subAgentScope: 'none' | 'last_n_turns' | 'summary_only' | 'full_history';
  /**
   * turn 内工具结果折叠的触发线(估算 token)。缺省 80K(历史常量 FOLD_TRIGGER_TOKENS)。
   * 上下文估超此值 → 折叠旧工具结果。仅影响喂给模型的视图,原始历史不动。
   */
  foldTriggerTokens?: number;
  /**
   * codemode 主动引导的覆盖位。undefined(常态)= 读 settings.codemodeNudgeEnabled。
   * 显式 false 供测试/插件关闭轮内引导(只保留工具本身,模型完全自主)。
   */
  codemodeNudge?: boolean;
  /**
   * 折叠回落的目视线(估算 token)。设了才启用**滞后折叠**:破触发线时一次折到目标线以下,
   * 之后边界冻结直到再次破线。
   *
   * 为什么需要:折叠改写的是消息数组中段,自动前缀缓存从改写点往后全部失效。
   * 「每步只多折一条」= 每步推一次边界 = 每步重算一次中后段。2026-11 全库审计实测:
   * 22.7% 的调用落在「部分失效」桶,单周 71M 输入 token 按全价重算(占全部未命中量 42%),
   * 未命中调用的前序上下文 p50 = 81K,正好压在 80K 触发线上。
   * 滞后折叠把「每步一次失效」摊成「每 N 步一次」。缺省 0 = 旧行为(逐条推进)。
   */
  foldTargetTokens?: number;
  /**
   * 主动结构化压缩的触发线(估算 token)。P0-3 起由模型能力目录的有效窗口推导(resolveEnginePolicy 填),
   * 缺省 = FOLD_TRIGGER_TOKENS * 2(=160K,旧行为)。
   */
  proactiveCompactTrigger?: number;
};

// 插件引擎无静态策略(不进 Direct 家族 history 管理),回落 direct 兜底。
// Plugin engines fall back to the Direct policy — they manage context like a black box.
export const ENGINE_POLICIES: Record<BuiltinEngineKind, EngineContextPolicy> = {
  // v1 Direct:单 ReAct,短对话快响应,默认轻量。
  // interStepCompactBudget: v1 单轮 ReAct 不需要多步累积压缩,但 compactHistory 需要一个显式预算。
  // 设 30K(与旧版 fallback 一致):历史 <30K 直接保留尾部,超出才调 LLM 摘要。
  direct: {
    trimBudget: 15_000,
    interStepCompactBudget: 30_000,
    truncateThreshold: 4000,
    appendStepSummary: false,
    stepSummaryMaxChars: 0,
    stepResultMaxChars: 0,
    subAgentScope: 'none',
    // 滞后折叠(2026-11 缓存审计):80K 破线 → 一次折到 40K,之后约 8 步不动边界。
    // 旧行为是「每步多折一条」,让上下文死钉在 80K 且每步重算 20K 中后段。
    foldTriggerTokens: 80_000,
    foldTargetTokens: 40_000,
  },
  // v2 DirectV2:Plan-Verify 多步累积。这里的值仅作 fallback —— 实际预算由
  // resolveEnginePolicy 根据 v2ModelWindow * v2BudgetRatio 动态计算(见下方)。
  directV2: {
    trimBudget: 80_000,
    interStepCompactBudget: 80_000,
    truncateThreshold: 12_000,
    appendStepSummary: true,
    stepSummaryMaxChars: 800,
    stepResultMaxChars: 6000,
    subAgentScope: 'last_n_turns',
  },
  // v3 DirectV3:自适应流水线。Fast path 轻量(与 v1 类似),Std path 中等,
  // Deep path 大量累积。这里给一个中等偏大的默认值,实际由 path 动态调整。
  directV3: {
    trimBudget: 60_000,
    interStepCompactBudget: 60_000,
    truncateThreshold: 10_000,
    appendStepSummary: true,
    stepSummaryMaxChars: 600,
    stepResultMaxChars: 4000,
    subAgentScope: 'last_n_turns',
  },
  // Claude Code / Codex:外部 CLI 各自管自己的 context,这里只给个保底值(目前未触发)。
  claudeCode: {
    trimBudget: 15_000,
    interStepCompactBudget: 0,
    truncateThreshold: 4000,
    appendStepSummary: false,
    stepSummaryMaxChars: 0,
    stepResultMaxChars: 0,
    subAgentScope: 'none',
  },
  codex: {
    trimBudget: 15_000,
    interStepCompactBudget: 0,
    truncateThreshold: 4000,
    appendStepSummary: false,
    stepSummaryMaxChars: 0,
    stepResultMaxChars: 0,
    subAgentScope: 'none',
  },
  // v4 DirectV4(Legis):LLM 编译计划图后退场;Runtime 0-LLM 执行,replay 节点
  // 直跑工具链。上下文按"每节点摘要"累积,和 V3 deep 一致的保守值。
  directV4: {
    trimBudget: 60_000,
    interStepCompactBudget: 60_000,
    truncateThreshold: 10_000,
    appendStepSummary: true,
    stepSummaryMaxChars: 600,
    stepResultMaxChars: 4000,
    subAgentScope: 'last_n_turns',
  },
  // v5 DirectV5(Phylum):个体短命、单任务执行,不看 conv 历史;工具结果截断保守。
  // bodyplan 自管步数(maxSteps 基因表达),这里的 trimBudget 只兜底极长工具输出。
  directV5: {
    trimBudget: 30_000,
    interStepCompactBudget: 0,
    truncateThreshold: 4_000,
    appendStepSummary: false,
    stepSummaryMaxChars: 0,
    stepResultMaxChars: 0,
    subAgentScope: 'none',
  },
};

// v2 动态预算计算:根据用户配置的模型窗口大小和预算比例,算出 trim/compact/truncate 阈值。
// 这样切换模型(GLM-4.6 128K → GLM-5.2 1M)只需改设置,不用改代码。
// 默认:1M 窗口 * 8% = 80K trim/compact 预算,hifi 翻倍到 160K。
export const V2_DEFAULT_MODEL_WINDOW = 1_000_000;
export const V2_DEFAULT_BUDGET_RATIO = 0.08;

export function v2BudgetFromWindow(modelWindow: number, ratio: number): { trim: number; compact: number; truncate: number } {
  const trim = Math.floor(modelWindow * ratio);
  return {
    trim,
    compact: trim,                         // trim 和 compact 保持一致(同一个预算池)
    truncate: Math.floor(trim * 0.15),      // 单条工具结果 = 总预算的 15%
  };
}

/**
 * 把 EngineContextPolicy + ContextMode 合成最终生效的策略。
 * hifi 模式:trimBudget / truncateThreshold 翻倍;appendStepSummary / stepSummaryMaxChars / subAgentScope 不动。
 * 让用户能"加预算"但不破坏 v2 的策略设计。
 *
 * directV2 特殊处理:trim/compact/truncate 由 v2ModelWindow * v2BudgetRatio 动态计算,
 * 覆盖 ENGINE_POLICIES 里的 fallback 值。其他 engine 仍走静态策略。
 *
 * hifiBudget(2026-09 接线,修前是死设置):hifi 模式下作为 trim/compact 预算的**下限**
 * (用户在设置页承诺的预算必须给足):实际预算 = max(翻倍/动态值, hifiBudget)。
 * ≤0 或未传 → 忽略。truncateThreshold 不跟(单条工具结果上限是另一码事)。
 */
export function resolveEnginePolicy(
  engine: EngineKind,
  mode: ContextMode | undefined,
  v2ModelWindow?: number,
  v2BudgetRatio?: number,
  hifiBudget?: number,
  caps?: ModelCaps,
): EngineContextPolicy {
  // 插件引擎:没有静态策略条目 → 回落 direct 兜底(与 store 读档降级一致)。
  // Plugin engines have no static entry → Direct fallback (same as store load degradation).
  const base = ENGINE_POLICIES[engine as BuiltinEngineKind] || ENGINE_POLICIES.direct;
  const hifiFloor = hifiBudget && hifiBudget > 0 ? hifiBudget : 0;

  // ── P0-3:有模型能力目录时,窗口/折叠线/主动压缩线/步间预算全部由有效窗口推导 ──
  // 1M 窗口的推导结果与历史默认值一致(80K/40K/160K/30K/15K);128K 窗口收紧到 24K/12K/48K/12K/10K。
  if (caps && caps.contextWindow > 0) {
    const hifi = mode === 'hifi';
    const d = deriveBudgetFromCaps(caps, { hifi, ratio: v2BudgetRatio && v2BudgetRatio > 0.02 && v2BudgetRatio <= 0.25 ? v2BudgetRatio : undefined });
    if (engine === 'directV2' || engine === 'directV3') {
      const ratio = v2BudgetRatio ?? V2_DEFAULT_BUDGET_RATIO;
      const { trim, compact, truncate } = v2BudgetFromWindow(caps.contextWindow, ratio);
      const hifiMul = hifi ? 2 : 1;
      return {
        ...base,
        trimBudget: Math.max(trim * hifiMul, hifiFloor),
        interStepCompactBudget: Math.max(compact * hifiMul, hifiFloor),
        truncateThreshold: truncate * hifiMul,
        foldTriggerTokens: d.foldTriggerTokens,
        foldTargetTokens: d.foldTargetTokens,
        proactiveCompactTrigger: d.proactiveCompactTrigger,
      };
    }
    return {
      ...base,
      trimBudget: Math.max(d.trimBudget, hifiFloor),
      // 步间压缩预算:原本不用的引擎(claudeCode/codex/directV5 为 0)保持 0
      interStepCompactBudget: base.interStepCompactBudget > 0 ? d.interStepCompactBudget : 0,
      truncateThreshold: base.truncateThreshold * (hifi ? 2 : 1),
      foldTriggerTokens: d.foldTriggerTokens,
      foldTargetTokens: d.foldTargetTokens,
      proactiveCompactTrigger: d.proactiveCompactTrigger,
    };
  }

  // 以下为无目录时的旧行为(向后兼容:调用方不传 caps / 目录未就绪)
  // directV2/directV3:动态预算
  if ((engine === 'directV2' || engine === 'directV3') && v2ModelWindow) {
    const ratio = v2BudgetRatio ?? V2_DEFAULT_BUDGET_RATIO;
    const { trim, compact, truncate } = v2BudgetFromWindow(v2ModelWindow, ratio);
    const hifiMul = mode === 'hifi' ? 2 : 1;
    return {
      ...base,
      trimBudget: Math.max(trim * hifiMul, hifiFloor),
      interStepCompactBudget: Math.max(compact * hifiMul, hifiFloor),
      truncateThreshold: truncate * hifiMul,
    };
  }

  // 其他 engine:静态策略 + hifi 翻倍
  if (mode === 'hifi') {
    return {
      ...base,
      trimBudget: Math.max(base.trimBudget * 2, hifiFloor),
      interStepCompactBudget: Math.max(base.interStepCompactBudget * 2, hifiFloor),
      truncateThreshold: base.truncateThreshold * 2,
      // 折叠线跟着涨:hifi 要留住更多原文,触发线与目标线同步翻倍(比例不变 → 滞后行为一致)
      ...(base.foldTriggerTokens ? { foldTriggerTokens: base.foldTriggerTokens * 2 } : {}),
      ...(base.foldTargetTokens ? { foldTargetTokens: base.foldTargetTokens * 2 } : {}),
    };
  }
  return base;
}
// 引擎显示名(内置)。插件引擎的 label 走 engineLabel() 的 plugin: 分支。
// Display names (builtin). Plugin engines label via engineLabel()'s plugin: branch.
export const ENGINE_LABELS: Record<BuiltinEngineKind, string> = {
  direct: 'Kaios (Direct)',
  directV2: 'Kaios v2 (Plan·Verify)',
  directV3: 'Kaios v3 (Adaptive)',
  directV4: 'Kaios v4 (Legis)',
  directV5: 'Kaios v5 (Phylum)',
  claudeCode: 'Claude Code',
  codex: 'Codex',
};
// Sandbox controls what spawned CLIs (claude --permission-mode / codex -s) may do.
export type SandboxMode = 'readOnly' | 'workspaceWrite' | 'fullAccess';
// web_search 搜索引擎:bing(默认) / sogou / google / duckduckgo
export type SearchEngine = 'bing' | 'sogou' | 'google' | 'duckduckgo';

// 模型配置档 — 保存完整 LLM 连接信息,聊天界面可快速切换。
// A saved model profile — contains everything needed to connect to an LLM provider.
export type ModelProfile = {
  id: string;
  name: string;           // 显示名 (e.g. "GLM-5.2", "DeepSeek-V3")
  apiKey: string;
  baseURL: string;
  model: string;
  apiProtocol: APIProtocol;
  reasoning: ReasoningEffort;
  priceInPerMTok: number;
  priceOutPerMTok: number;
  createdAt: number;
  // ── 余额查询独立配置(留空 = 走系统默认推断 baseURL → MiniMax/智谱/Coding Plan)──
  // 一些 provider 的余额接口和 chat 接口不在同一 host,或者需要单独的 admin key(比如
  // MiniMax 普通 key 调不了 /v1/account/余额),给每个 profile 单独配 url/key/auth 是最干净的方案。
  balanceUrl: string;                  // '' = 按 baseURL 自动推断
  balanceApiKey: string;               // '' = 复用主 apiKey
  balanceAuthScheme: 'bearer' | 'raw' | 'x-api-key'; // Auth 头格式:'bearer' = "Bearer <key>";'raw' = "<key>"(裸 token,智谱 quota 模式);'x-api-key' = 走 x-api-key header
  balanceMode?: 'auto' | 'minimax-plan'; // 余额接口模式:'auto' = 按 baseURL/key 自动推断;'minimax-plan' = 强制走 MiniMax 订阅 /v1/token_plan/remains(5h/weekly 窗口)。2026-11-15:MiniMax 订阅 key 也是 sk- 形态,无法按 key 前缀区分订阅/按量,必须显式选。
};

/** 余额查询快照:profile 显式配置 > baseURL 自动推断。 */
export type BalanceSnapshot = {
  url: string;
  apiKey: string;
  authScheme: 'bearer' | 'raw' | 'x-api-key';
  /** provider 标签:MiniMax / zhipu-coding-plan / zhipu-open / aliyun-token-plan,给 UI/日志识别用。 */
  provider: 'minimax' | 'minimax-plan' | 'zhipu-coding-plan' | 'zhipu-open' | 'aliyun-token-plan' | 'custom';
};

// ── 使用统计(usage_stats 工具 / 设置页共用)──
export interface ToolUsageRow {
  name: string;
  calls: number;
  /** 有 outcome 的调用数(遥测上线后的口径) */
  measured: number;
  errors: number;
  rate: number;
  kinds: Record<string, number>;
}

export interface UsageStats {
  days: number;
  turnErrors: number;
  rateLimited: number;
  costUSD: number;
  toolCalls: number;
  toolCallsMeasured: number;
  toolErrors: number;
  toolErrorRate: number;
  tools: ToolUsageRow[];
}

// P1-1:OTLP 导出配置(可观测:发给 Langfuse / OpenTelemetry Collector)
export interface OtlpSettings {
  enabled: boolean;
  /** 完整 traces 地址(如 https://cloud.langfuse.com/api/public/otel/v1/traces)或 collector 基址(自动补 /v1/traces) */
  endpoint: string;
  /** 可选 Authorization 头原文(Basic xxx / Bearer xxx) */
  authHeader?: string;
  /** 采样率 0..1 */
  sampleRate: number;
}

// ── 登录门禁(P0:本地访问门禁)。enabled=true 时启动先过登录窗,未解锁期间
// IPC 闸门只放行 auth.*,TaskManager 拒绝一切派发(cron/企微/飞书/伴侣全部被 choke)。
// passHash/salt 为 scrypt 散列(明文密码永不落盘);unlockTokenHash 用于「自动解锁」
// 令牌的校验,令牌明文经 safeStorage 加密存于 unlockTokenEnc(Keychain/DPAPI 背书)。
// Auth gate settings. enabled=true → app boots into the login window; while locked,
// the IPC gate only lets auth.* through and TaskManager refuses all dispatches.
export interface AuthSettings {
  enabled: boolean;
  username: string;          // 记住的用户名(上次登录),明文,仅用于回填展示
  passHash: string;          // scrypt 散列 hex;'' = 未设置密码
  salt: string;              // scrypt 盐 hex
  autoUnlock: boolean;       // 自动解锁(便利 vs 安全的显式取舍,默认关)
  unlockTokenHash: string;   // 令牌 sha256 hex;'' = 未签发
  unlockTokenEnc: string;    // safeStorage 加密的令牌明文(@enc: 前缀,同 settings 凭据通路)
  lockOnIdleMin: number;     // 空闲自动锁定分钟数;0 = 不自动锁
  lastLoginAt: number;       // 上次成功登录时间戳(展示用)
}

export type AppSettings = {
  apiKey: string;
  baseURL: string;
  model: string;
  apiProtocol: APIProtocol;
  reasoning: ReasoningEffort;
  approval: ApprovalPolicy;
  sandbox: SandboxMode;
  /**
   * OPT-3: 沙箱完全访问授权存证(由主进程 full-access-guard 独占维护,随设置落盘)。
   * 作用:进程重启后校验授权是否仍在有效期内 —— 过期/缺失则自动回落,
   * 仍有效则恢复倒计时与到期回落定时器。缺省/null = 无授权。
   * 2026-12 起只管 sandbox='fullAccess';审批「自动」(approval='never')持久生效不占用存证。
   */
  fullAccessGrant?: { until: number; prevApproval: ApprovalPolicy; prevSandbox: SandboxMode } | null;
  planMode: boolean;
  /** Guardian 审查模式(2026-12):off 关闭 / shadow 影子只记录 / semiAuto 低风险高置信自动放行一次。默认 shadow。 */
  guardianMode?: GuardianMode;
  /** Guardian 用的模型(空 = 走 summarize 路由 / 会话默认模型) */
  guardianModel?: string;
  // Claude Code + Codex shell out to locally-installed CLIs. Off by default — turn on only after
  // installing the CLI, else the engine just errors "找不到 CLI". Direct never needs this.
  defaultEngine: EngineKind; // 新会话默认引擎(direct / directV2 / claudeCode / codex)
  subAgentModel: string;    // 子 agent (dispatch_agent) 默认模型(空 = 跟随主 agent 模型)
  /** OPT-14: 子代理预算(dispatch_agent / team 成员);省略或 0 = 默认(20 轮 / 20 万 token / $1),负数 = 不设限 */
  subAgentMaxTurns?: number;
  subAgentMaxTokens?: number;
  subAgentMaxCostUSD?: number;
  // 子任务模型路由(空/缺省 = 跟随会话模型)。四类能力可各自指定模型:
  // plan 规划 / exec 执行 / summarize 摘要 / vision 视觉验收。
  // 环境变量 KINET_MODEL_{PLAN,EXEC,SUMMARIZE,VISION} 优先级更高(临时实验不用改设置)。
  modelRouting?: Partial<Record<'plan' | 'exec' | 'summarize' | 'vision', string>>;
  priceInPerMTok: number; // USD per 1M tokens; 0 = use built-in default
  priceOutPerMTok: number;
  presetId: string;
  lang: Lang; // UI 语言(en / zh-CN / zh-TW / ja),默认 zh-CN;给模型看的字符串不译
  theme: 'auto' | 'dark' | 'light' | 'aurora' | 'serene' | 'tahoe' | 'sierra' | 'craft' | 'seed'; // auto = 跟随系统深浅色 // 暗 / 淡色 / 极光 / 高雅淡色 / Tahoe 液态玻璃 / Sierra 暖色液态玻璃 / 我的世界像素风 / 高达SEED军事风
  townStyle: 'classic' | 'minecraft'; // 小镇视图风格:经典等距小房子 / 我的世界方块风
  fontScale: number; // 全局字号缩放(%):100 = 默认 13px,112/125/150 放大字号
  appIcon: string;   // 应用图标选择: 'default' | 'bluepurple' | 'k' | 'd1' ...对应 build/icon-*.png
  // ── 模型配置档:保存多套完整 LLM 配置(含 apiKey/baseURL/model/protocol 等),聊天界面可快速切换 ──
  // 当前生效的配置 = 活跃 profile(若有),否则回退到全局 apiKey/baseURL/model 等(向后兼容)。
  modelProfiles: ModelProfile[];
  activeProfileId: string | null; // null = 使用全局默认配置(无 profile)
  // ── Embedding 接口配置(独立于主 LLM 接口)──
  // 默认留空 = 跟随主接口(baseURL/apiKey 复用主 LLM 的),填了则独立走自己的 endpoint。
  embedBaseURL: string;    // '' = 复用主 baseURL
  embedApiKey: string;     // '' = 复用主 apiKey
  embedModel: string;      // 'embedding-3' 等 OpenAI 兼容模型 id
  budget: BudgetAlert;     // 成本预算 / 熔断
  otlp?: OtlpSettings;     // P1-1:OTLP/HTTP 导出(可观测)
  auth?: AuthSettings;     // 登录门禁(可选;enabled 才生效,缺省 = 无门禁)
  maxTurns: number;        // Direct 引擎单轮对话最大 ReAct 循环数(防 tool_call 死循环;0 = 无限)
  ollamaParallel: number;  // Ollama 同模型最大在途请求数(对齐服务端 OLLAMA_NUM_PARALLEL;1 = 串行,防 runner 复制)
  ollamaNumCtx: number;    // Ollama 每请求上下文窗口(KV cache 按 slot×num_ctx 预分配;0/缺省 = 32768)
  computerUseBackground: boolean; // Computer Use 后台模式:PostMessage 投递,不动真实光标/焦点(仅 Windows 生效)
  // ── 窗口关闭行为 ── quit = 退出应用(默认);minimize = 最小化到任务栏;tray = 最小化到系统托盘。
  closeBehavior: 'quit' | 'minimize' | 'tray';
  // ── 多机协作:本机 MCP Server 配置(把自己暴露为远程工具节点)──
  // 开启后,局域网内其它机器可通过 SSE transport 连接,调用本机工具(shell / read_file / web_fetch 等)。
  localMcpServer: { enabled: boolean; port: number; token: string };
  // ── 手机伴侣:局域网 HTTP server + 二维码扫码接入(手机浏览器看会话/继续对话)──
  // token 复用 MCP 的安全思路:必须非空才能启动,空 token = 任何局域网设备都能操控本机 Agent。
  webRemote: { enabled: boolean; port: number; token: string };
  // ── 多机协作:远程 MCP Server 列表(把别的 KinetAios 节点当工具用)──
  remoteMcpServers: Array<{ name: string; url: string; token?: string }>;
  // ── 插件管理:被禁用的插件 name 列表(空 = 全部启用) ──
  disabledPlugins: string[];
  // ── MCP 管理:被禁用的外部 server name 列表(空 = 全部启用;连接保留,仅工具收集时过滤)──
  disabledMcpServers?: string[];
  // ── MCP 管理:应用自有 server 配置(面板内增删,一等公民;同名优先于外部扫描)──
  mcpServers?: Array<{ name: string; type?: 'stdio' | 'sse'; command: string; args?: string[]; env?: Record<string, string>; token?: string }>;
  // ── MCP 管理:是否扫描外部配置 ~/.claude.json / Claude Desktop / ~/.codex(默认开)──
  mcpExternalScan?: boolean;
  // ── 插件引擎设置(v3.1):用户在插件卡片填的占位符值 { pluginName: { key: value } } ──
  // 引擎注册时对 bin/args/cwdFlags/systemFlag 做 {key} 插值;{cwd} 保留给运行时。
  pluginSettings: Record<string, Record<string, string>>;
  // ── 记忆 Git 仓库同步(2026-10-22)── remote 空 = 未启用;
  // gitee/github 皆可(就是个 git remote,凭证走系统 git credential);
  // 同步内容:lessons.md + facts.ndjson + blocks.json(对话原文不出本地,隐私分级 L2)。
  memorySync: { remote: string; branch: string; autoSyncMinutes: number };
  // 启动动画: none=关 / default|orbit=内置款 / plugin:<name>=插件贡献。showMs=内置动画最短展示时长。
  splash: { kind: string; showMs: number };
  // 桌面宠物:透明置顶小窗,头/眼跟随鼠标,表情随 Agent 状态变化(默认关)。
  // Desktop pet: transparent always-on-top companion whose eyes track the cursor.
  petEnabled: boolean;
  // ── 语音实时输入(Web Speech API)── 开启后语音按钮切到实时模式:
  // 说话时实时显示文字(VAD 检测静音后自动发送,无需手动点"发送")。
  // 默认关闭 — 走旧的 MediaRecorder 录音 → 转写 → 填入 composer 模式。
  voiceAutoSend: boolean;
  /** 根据任务自动加载 Skills:开 → system 注入目录 + 模型可用 load_skill 工具按需拉正文;关 → 仅手动 /name 生效 */
  autoLoadSkills: boolean;
  /** P2-3: 按需工具检索 — 开(默认):核心工具常驻,扩展工具(MCP/插件/低频内置)经 tool_search/tool_help 按需启用;关:全量工具直接暴露 */
  lazyToolLoading: boolean;
  /** 工具开关:被关闭的工具名列表(空 = 全部开启)。关闭后该工具不进模型工具表/目录/子 agent 工具包/codemode 嵌套工具表 */
  disabledTools?: string[];
  /** 紧凑模式:hover 才显示 turn 元信息行(耗时/token/费用),默认常驻 */
  compactMeta: boolean;
  /** 侧栏频道速览 tooltip:hover 任务条目弹出全景浮层;关闭则不弹(默认开) */
  convPeekTip: boolean;
  /** V3 deep 任务转后台执行:开 → deep 路径提交 JobManager,会话立即解锁;关 → 同步阻塞执行(旧行为) */
  v3DeepBackground: boolean;
  // ── 任务完成通知 ── 最小化/失焦时任务完成发系统通知 + 任务栏闪烁。
  // 默认关闭(不影响现有用户),稳定后再改默认开。
  notifyOnDone: boolean;
  // ── 高保真模式上下文预算(token)── 控制高保真模式的 reactive trim / compactHistory 预算上限。
  // 默认 200000(GLM-5.2 有 1M 窗口,留余量给 system prompt + 多轮对话)。
  hifiContextBudget: number;
  // ── V2 引擎上下文配置 ── 根据模型窗口大小动态计算 trim/compact 预算。
  // 切换模型时只需改这里,不用改代码。默认适配 GLM-5.2 的 1M 窗口。
  v2ModelWindow: number;     // 模型上下文窗口大小(token)。默认 1000000(GLM-5.2)。GLM-4.6 = 128000。
  v2BudgetRatio: number;     // V2 预算比例(占窗口的百分比,0-1)。默认 0.08(8%)。trim/compact = window * ratio。
  // ── 替身画像(Persona)── 从历史对话中提取的用户做事风格 Markdown 文本。
  // 替身模式开启后注入 Direct 引擎 systemPrompt,让 AI 模仿用户风格自主执行任务。
  // 空字符串 = 未生成,替身功能不可用。
  persona: string;
  // ── 隐私闸(数据出网敏感检测)── 开启后 read_file/shell 结果在进入对话(→随 API 出网)
  // 前过敏感检测(密钥正则+高熵+敏感文件名),命中走 confirm 弹窗,用户放行才发。默认关。
  privacyGateEnabled: boolean;
  /** P0-2 技能自沉淀:turn 成功后自动判定是否蒸馏成可复用 skill(默认开) */
  distillAutoEnabled?: boolean;
  /**
   * V1 折叠「滞后模式」开关(默认开)。关 = 回到 2026-11 之前的行为:破触发线后
   * 每步只多折一条,折叠边界逐步前移。开 = 一次折到目标线以下、边界冻结。
   * 用途:若滞后折叠在现场出问题(上下文反复顶满、模型抱怨"看不到历史"),
   * 关掉即恢复旧行为,无需回滚代码。
   */
  foldHysteresisEnabled?: boolean;
  /**
   * codemode 主动引导开关(默认开)。开 = systemPrompt 里带数量阈值判定规则,
   * 且一轮内只读探查累计 ≥3 次仍未用 codemode 时注入一次提示。
   * 关 = 只保留工具本身,模型完全自主决定是否使用(旧行为)。
   */
  codemodeNudgeEnabled?: boolean;
  /**
   * 蒸馏技能自动归档开关(默认开)。开 = 每轮结束后(节流 6h)扫一遍 distilled/,
   * 把空胎(正文 <200B)、来源轮次被否且从未被加载、存满 14 天 0 加载的技能
   * 移进 distilled/.archive/(不删除,可恢复)。关 = 只由 report 脚本手动 --apply。
   */
  skillAutoArchiveEnabled?: boolean;
  // ── Goal 监工模式(Supervisor ↔ Worker)── 替身画像当监工,逐轮验收 Worker 产物并
  // 提出新要求;配 failover 模型链支持过夜长跑(额度尽/5h 上限自动切下一个模型)。
  goalSupervisorEnabled: boolean;   // true = Supervisor 验收制(需 persona 非空);false = 旧自检模式
  goalSupervisorModel: string;      // Supervisor 用的模型(如 glm-4.5-air,便宜快)。空 = 跟随当前会话模型
  goalProfileChain: string[];       // failover 链:profileId 有序列表。当前模型 quota/auth 错 → 按序切换
  goalMaxIterations: number;        // goal loop 轮数上限(默认 20;过夜建议 100+)
  goalMaxHours: number;             // 最长运行小时数(0 = 不限时)。超时自动停,防过夜烧穿
  goalMaxCostUSD: number;           // 成本硬顶 USD(0 = 不限)。目标累计 cost 超过即停
  goalFailover5hEnabled: boolean;   // true = Coding Plan 5h 窗口用满 → 报错前主动切链上下一个(主动 failover)
  goalFailover5hPct: number;        // 主动切换阈值(默认 100 = 窗口用满;设 90 = 用到九成就提前切)
  // ── 实时语音助手(豆包实时语音大模型)── WebSocket 双向音频流,实时说话→实时回复。
  // 配置火山引擎实时语音 API 凭据和音色。
  voiceChat: VoiceChatConfig;
  // ── MiniMax 文生视频 API Key ── 留空 = 工具调用时提示用户去设置。
  minimaxApiKey: string;
  // ── 语音转写(ASR)独立配置 ── 语音输入走的 /audio/transcriptions 是 OpenAI 风格端点,
  // 与主 provider 的 apiProtocol 无关(anthropic 协议端点没有此路径,必 404)。
  // 留空 = 跟随主 provider(仅 openai 协议主 provider 可用);配置后优先走此配置。
  asr: { baseURL: string; apiKey: string; model: string };
  // ── web_search 搜索引擎选择 ── 'bing'(默认,大陆直连质量稳) | 'sogou' | 'google'(需科学上网) | 'duckduckgo'。
  // 所选引擎优先,失败自动回退到其余引擎,不影响可用性。
  searchEngine: SearchEngine;
  // ── Jina Reader 回退(P2 隐私)── web_fetch 优先把 URL 交给第三方 r.jina.ai 抓取(返回干净 Markdown)。
  // 默认开(大陆网络下原生 fetch 常被反爬挡,Jina 是可用性兜底);关 = 内容只经本机直连。
  // 注意:开启时目标 URL(可能含敏感 query)会出网到 Jina,隐私敏感用户可关。
  jinaReaderFallback: boolean;
  // ── 企业微信智能机器人 ── WebSocket 长连接模式,接收企信消息并路由到 Agent 引擎处理。
  wecomBot: WeComBotConfig;
  wecomOA: WeComOAConfig;
  // ── 飞书机器人 ── WebSocket 长连接模式,接收飞书消息并路由到 Agent 引擎处理。
  feishuBot: FeishuBotConfig;
};

/** 企业微信智能机器人配置 / WeCom AI Bot config (WebSocket long-connection mode) */
export type WeComBotConfig = {
  enabled: boolean;       // 是否启用(默认 false)
  botId: string;          // 机器人 ID(企业微信后台获取)
  secret: string;         // 机器人 Secret(企业微信后台获取)
  defaultCwd: string;     // 默认工作目录(空 = 用户主目录)
  engine: EngineKind;     // 处理企信消息使用的引擎(默认 direct)
  model: string;          // 该频道使用的模型(空 = 使用全局默认模型)
  subAgentModel: string;  // 子 agent / dispatch_agent 使用的模型(空 = 跟随主模型)
  streamReply: boolean;   // 是否流式回复(默认 true;false = 等待完整结果再回复)
};

/** 企业微信 OA 服务端 API 配置(审批数据) / WeCom OA server API config (approval data).
 *  与 wecomBot(智能机器人 WS 通道)独立:审批数据走 corpid+corpsecret → access_token 的服务端 API。
 *  需在管理后台「审批-API-审批数据权限」给自建应用授权。 */
export type WeComOAConfig = {
  corpid: string;     // 企业 ID(我的企业 → 企业信息页)
  corpsecret: string; // 自建应用 Secret(应用需加入「审批-可调用接口的应用」)
};

/** 飞书机器人配置 / Feishu Bot config (WebSocket long-connection mode) */export type FeishuBotConfig = {
  enabled: boolean;       // 是否启用(默认 false)
  appId: string;          // 飞书应用 App ID(开发者后台获取)
  appSecret: string;      // 飞书应用 App Secret(开发者后台获取)
  defaultCwd: string;     // 默认工作目录(空 = 用户主目录)
  engine: EngineKind;     // 处理飞书消息使用的引擎(默认 direct)
  model: string;          // 该频道使用的模型(空 = 使用全局默认模型)
  subAgentModel: string;  // 子 agent / dispatch_agent 使用的模型(空 = 跟随主模型)
  streamReply: boolean;   // 是否流式回复(默认 true;false = 等待完整结果再回复)
};

// 实时语音配置 / Realtime voice chat config (Volcengine / Doubao realtime voice API)
export type VoiceChatConfig = {
  appId: string;        // 火山引擎 AppID
  accessToken: string;  // 火山引擎 Access Token
  wsUrl: string;        // WebSocket 连接地址(含 region 路由),默认走火山引擎官方地址
  voiceType: string;    // 音色 ID(Voice Type),如 'zh_female_wanwanxiaohe_moon_bigtts'
  enable: boolean;      // 是否在聊天界面启用语音入口(关闭 = 只用文字)
  contextHint?: string; // 上下文提示(当前项目名/最近对话摘要),注入 system_role
};

// A discoverable skill from ~/.claude/skills or ~/.codex/skills (SKILL.md frontmatter). The slash
// menu lists these; the Direct engine injects the body when the user invokes /<name>.
export type SkillType = 'skill' | 'command' | 'agent';
export type SkillInfo = {
  name: string;
  description: string;
  source: 'kinetaios' | 'claude' | 'codex' | 'plugin' | 'builtin';
  type: SkillType;
  category?: string; // 自动推断的分类(marketing/dev/design/review/ops/docs/media/other)
  /** 蒸馏来源轮次被用户否决 → 降级:列表排尾部、不进目录文本、加载时带警示。
   *  只对 distilled/ 下的技能可能为 true。— Demoted: distilled from a rejected turn. */
  demoted?: boolean;
  /** 降级原因标签(correction / reask / error / aborted)。 */
  demotedTags?: string[];
  /** 是否落在 ~/.kinetaios/skills/distilled/ 下(自动蒸馏产物)。
   *  目录文本按它分层:手写技能永远带简介,蒸馏技能按使用次数决定要不要简介。 */
  distilled?: boolean;
  /** 技能依赖(frontmatter requires):cmd:git / env:FOO / file:scripts/x.sh / skill:other。 */
  requires?: string[];
};

// Snapshot of endpoint config for one request (mirrors Swift ConfigSnapshot).
export type ConfigSnapshot = {
  baseURL: string;
  model: string;
  apiKey: string; // '' = none
  apiProtocol: APIProtocol;
  reasoning: ReasoningEffort;
  provider?: ProviderKind; // 从 baseURL 派生(可选,旧构造点不传 = 'generic')。system prompt 分流/余额路由用。
};

// Embedding 接口快照 —— embed() 用这个,字段解析优先于主 ConfigSnapshot。
// embedBaseURL / embedApiKey 为空时回退到主接口。model 默认 embedding-3。
export type EmbedSnapshot = {
  baseURL: string;
  apiKey: string;
  model: string;
};

// The unified event model — every engine emits these; the dashboard renders them.
export type AgentEvent =
  // channel:'reasoning' = 思维链增量(GLM reasoning_content / Anthropic thinking / Ollama thinking)。
  // 渲染层据此进独立折叠卡,不混入正文。不带 channel = 正文 token(兼容旧事件/CLI 引擎)。
  | { type: 'token'; text: string; channel?: 'reasoning' }
  // outcome: 工具执行结果三档(2026-10 埋点,复盘 Computer Use 失败模式用)。
  // ok=业务成功;error=执行失败(抛错/参数坏/工具报错);aborted=用户中止。旧事件/CLI 引擎不带 → undefined。
  // P1-5 观测字段: rawBytes(原始字节) / rawTokens(原始估算 token) / budgetTokens(该工具配额) / spilled(是否超预算被截断)
  | { type: 'tool'; name: string; args: string; result: string; durationMs?: number; startId?: string; images?: string[]; outcome?: ToolOutcome; errorKind?: ToolErrorKind; errorSummary?: string; rawBytes?: number; rawTokens?: number; budgetTokens?: number; spilled?: boolean }
  // 工具开始执行(runToolBatch 执行前发)→ renderer 先挂"运行中"卡片,结果到达后原位替换。
  // startId = 模型的 tool_call_id,与完成事件配对;CLI 引擎/子任务转发没有此事件(降级为旧行为)。
  | { type: 'tool_start'; name: string; args: string; startId: string }
  | { type: 'cost'; usd: number; tokens: number; tokensIn?: number; tokensOut?: number; cacheRead?: number; cacheCreation?: number; source?: string }
  | { type: 'status'; text: string }
  | { type: 'legis/compile'; nodes: number; edges: number; durationMs: number; degraded: boolean; reason?: string } // 立法编译结果(V4):编译成功 N 节点 / 退化 std + 原因
  | { type: 'sessionStarted'; id: string } // CLI engines (claude/codex) report their session id for --resume
  // P2-1: fallback=true 表示压缩失败/摘要为空 → 已跳过摘要仅保留最近消息;reason=原因;model=实际摘要模型;modelFallback=摘要模型发生回退
  | { type: 'context'; action: 'compacted' | 'trimmed'; beforeTokens: number; afterTokens: number; fallback?: boolean; reason?: string; model?: string; modelFallback?: boolean } // 上下文压缩事件 → renderer 可视化
  // OPT-1: 记忆注入分节计量(每轮注入前发一次;不改变 UI 状态,只进事件流/OTLP)
  | { type: 'context/injected'; totalTokens: number; rawTokens: number; sections: ContextSectionStat[] }
  // OPT-11: 上下文账单(每次发起模型请求前发一次;把窗口拆成 system/tools/memory/summaries/toolResults/history 六节;不改 UI 状态,只进事件流/OTLP)
  | { type: 'context/ledger'; totalTokens: number; windowTokens: number; usage: number; sections: ContextLedgerSection[] }
  // OPT-14: 子代理运行结算(dispatch_agent 结束发一次;预算/用量/结果 → 事件流 + OTLP subagent.run span)
  | { type: 'subagent'; name?: string; engine?: string; outcome: 'done' | 'budget' | 'failed'; llmCalls: number; tokens: number; costUSD: number; toolCalls: number; durationMs: number }
  | { type: 'traj'; records: TrajRecord[] } // 轨迹:本轮模型真实看到的 messages 快照(含 system/记忆注入/压缩摘要)
  // 任务清单卡(DSH 式):引擎调 todo_write 时整表替换,renderer 渲染逐项状态卡
  | { type: 'todo'; todos: TodoItem[] }
  // Workflow(team 超集):阶段化多 agent 编排。每次状态推进整表替换(与 todo 同语义),
  // 随 turn 持久化 → 历史回放可见最终态;流式期间实时驱动聊天流内嵌工作流卡。
  | { type: 'workflow'; state: WorkflowState }
  // OPT-14: reason='maxTurns' = 收尾总结是在轮数耗尽后补的(子代理据此判 budget)
  | { type: 'done'; handoff?: boolean; reason?: 'maxTurns' }
  // kind 用于下游区分失败原因(可选,缺省时按旧逻辑只看 message):
  //   'maxTurns'      — 达到轮次上限(可续跑,非致命)
  //   'transient'     — 瞬时 API 错误(限流/网络/5xx),已退避重试耗尽
  //   'contextTooLong'— 上下文超窗口(即便 nuclear 裁剪后仍超)
  | { type: 'error'; message: string; kind?: 'maxTurns' | 'transient' | 'contextTooLong' };

/** OPT-1: 记忆注入单节计量(只报长度/token,不带正文) */
export interface ContextSectionStat {
  key: string;
  chars: number;
  bytes: number;
  rawTokens: number;
  tokens: number;
  budgetTokens: number;
  truncated: boolean;
  omitted: boolean;
}

/** OPT-11: 上下文账单分节 —— 一次请求实际发送内容的组成(只报 token 估算,不含正文) */
export type ContextLedgerSectionKey = 'system' | 'tools' | 'memory' | 'summaries' | 'toolResults' | 'history';
export interface ContextLedgerSection {
  key: ContextLedgerSectionKey;
  tokens: number;
}

/** OPT-13: 数据库体检快照(store.storeHealth) */
export interface DbHealth {
  file: string;
  sizeBytes: number;
  walBytes: number;
  shmBytes: number;
  sizeMB: number;
  pageSize: number;
  pageCount: number;
  freelistPages: number;
  reclaimableBytes: number;
  autoVacuum: number; // 0=off / 1=full / 2=incremental
  journalMode: string;
  tables: Array<{ name: string; rows: number }>;
  warnings: string[];
}

/** OPT-13: 手动压缩 + 孤儿清理结果 */
export interface DbCompactResult {
  ok: boolean;
  mode: 'incremental' | 'full';
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  orphans: { total: number; tables: Record<string, number> };
  error?: string;
}

// 任务清单条目。status 语义:pending 待做 / in_progress 进行中(一次最好只有一个)/ completed 完成。
export interface TodoItem {
  content: string;
  // failed/skipped 仅由 V3 DAG 执行器发出(节点失败/依赖跳过);todo_write 工具 schema 仍是 3 枚举
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
}

// ── Workflow:AgentTeam 的超集(阶段化编排)──
// team 是"一轮 broadcast 全并行";workflow 在其上加「阶段 × 成员」二维结构:
// 阶段串行,阶段内成员并行(fanOut),上一阶段汇总输出注入下一阶段 prompt。
// 数据模型刻意与 todo 同构(整表替换、随 turn 持久化、无新表、无新 IPC 通道)。
export type WorkflowMemberStatus = 'pending' | 'running' | 'done' | 'failed';

export interface WorkflowMember {
  name: string;      // 成员名(team 内唯一)
  role: string;      // 职责描述
  status: WorkflowMemberStatus;
  summary?: string;  // 完成后的回答摘要(截断,完整回答在 team member 的 last_result)
}

export interface WorkflowStage {
  label: string;           // 阶段名,如 "并行事实核查"
  status: 'pending' | 'running' | 'done' | 'failed';
  members: WorkflowMember[];
  /** 团队进化 4:评审打回轮次(阶段声明了 review 且实际发生过打回) */
  reviewRounds?: number;
  /** 团队进化 4:评审结论(pass=通过或未打回;exhausted=打回轮次用尽仍未通过) */
  reviewStatus?: 'pass' | 'exhausted';
}

export interface WorkflowState {
  workflowId: string;      // 挂靠的 team_id(工作流跑在 team 的 members 上)
  title: string;           // 工作流名,如 "深度事实核查流水线"
  stages: WorkflowStage[];
  activeStage: number;     // 当前(或最后完成的)阶段索引
  status: 'running' | 'done' | 'failed' | 'cancelled';
  usd: number;             // 累计成本(团队运行统计)
  /** 团队进化 4:团队卡展示字段(来自 team-meta / 运行统计;老事件可缺省) */
  domain?: string;
  template?: string;
  budgetUsd?: number;
  reviewRounds?: number;
  deliverables?: number;
  stoppedReason?: string;
}

/** 远程 Agent 事件 —— 当本机 MCP Server 被远程调用 run_agent 时,转发到 dashboard UI。 */
export type RemoteAgentEvent =
  | { type: 'start'; prompt: string }
  | { type: 'status'; text: string }
  | { type: 'tool'; name: string }
  // channel:'reasoning' 与 AgentEvent 同构(远程转发思维链增量)。
  | { type: 'token'; text: string; channel?: 'reasoning' }
  | { type: 'cost'; usd: number; tokens: number; tokensIn?: number; tokensOut?: number; cacheRead?: number; cacheCreation?: number; source?: string }
  | { type: 'done'; summary: string }
  | { type: 'error'; message: string };

// 实时语音事件(IPC 传输用,音频以 base64 编码)
// Voice chat event for IPC transport (audio as base64 since IPC can't transfer Buffer directly)
export type VoiceChatEventPayload =
  | { type: 'state'; state: 'idle' | 'connecting' | 'connected' | 'speaking' | 'listening' | 'error' }
  | { type: 'userText'; text: string }
  | { type: 'aiText'; text: string }
  | { type: 'aiAudio'; data: string }  // base64 PCM 16kHz 16-bit mono
  | { type: 'aiAudioEnd' }
  | { type: 'error'; message: string }
  | { type: 'ready' };

// 工具执行结果五档埋点(2026-10;OPT-10 扩为五档):
// ok=业务成功;error=执行失败(抛错/参数坏/工具自报错);aborted=用户中止;
// denied=用户/Hook 确认弹窗点了拒绝;blocked=策略/沙箱拦截(Hook deny / agent.policy / 沙箱档位 / 只读模式)。
// denied/blocked **不是工具故障**:不计错误率、不进教训抽取、不算 turn 失败归因、OTLP 不标 error。
// 判定在 tool-telemetry.toolTelemetryOf(基于原始 result 前缀);CLI/MCP 引擎不标(undefined)。
export type ToolOutcome = 'ok' | 'error' | 'aborted' | 'denied' | 'blocked';

// 工具错误分类(2026-11 工具级遥测):失败原因可聚合,「哪个工具失败」之外还能回答「为什么失败」。
// 判定在 tool-telemetry.toolTelemetryOf(基于原始 result 前缀/特征);旧数据/CLI 引擎无此字段。
export type ToolErrorKind =
  | 'timeout'        // 执行超时(含保留部分输出)
  | 'exception'      // 工具抛错(AgentLoop 包成「工具出错:」)
  | 'unknown_tool'   // 模型调了不存在的工具
  | 'bad_args'       // 参数缺失/解析失败/输入不合法
  | 'edit_mismatch'  // edit_file 的 old_string 没匹配上(最容易"以为改好了")
  | 'not_found'      // 目标文件/资源不存在
  | 'io'             // 读写失败(磁盘/权限以外的 IO 错误)
  | 'permission'     // 权限不足(EACCES/EPERM/未授权)
  | 'unsupported'    // 二进制/编码/大小/类型不支持
  | 'exit_code'      // shell 退出码非 0
  | 'reported'       // 工具以 ❌ 自报失败,但无更具体的类
  | 'other';

export type TaskStep = {
  id: string;
  name: string;
  args: string;
  result: string;
  ts: number;
  durationMs?: number; // 工具执行耗时(回放用)
  outcome?: ToolOutcome; // 执行结果五档埋点(复盘失败模式;旧数据/CLI 引擎无此字段)
  errorKind?: ToolErrorKind; // 失败分类(工具级遥测;仅 outcome='error' 时有值)
  errorSummary?: string; // 一行失败摘要(便于不看全文也知道为什么失败)
  // ── 工具卡片可视化(DSH 式运行中态)──
  pending?: boolean; // tool_start 已到、tool 结果未到 → 卡片显示 spinner
  interrupted?: boolean; // turn 结束时仍是 pending(出错/取消)→ 卡片标灰不再转圈
  startId?: string; // 配对键:tool_start 与 tool 事件用模型的 tool_call_id 对上
  images?: string[]; // 截图工具的 base64 图片(仅内存/广播;saveTurn 持久化时剥离,防 DB 膨胀)
};

// ── Trajectory(轨迹):把"模型真实看到的 messages"可见化 ──
// 参考 deepseek-harness 的 Trajectory 视图:按轮次记录 system / user / context(记忆注入等隐形消息)
// / compacted(压缩摘要)/ message(assistant)/ tool(工具往返),供前端检查器透视。
// Trajectory records: make invisible context injections / compaction / tool turns inspectable.
export type TrajRecord = {
  kind: 'system' | 'user' | 'context' | 'compacted' | 'message' | 'tool';
  role: string; // 原始 role(system/user/assistant/tool)
  text: string; // 内容预览(截断)
};

export type Turn = {
  id: string;
  prompt: string;
  answer: string;
  // 思维链:流式 reasoning 增量累积;回合结束收进折叠卡(不进持久历史渲染主体)。
  // 只在 direct 系引擎 + 模型支持时非空;undefined = 无思维链(不渲染折叠卡)。
  reasoning?: string;
  steps: TaskStep[];
  error: string | null;
  done: boolean;
  handoffPending?: boolean; // deep→后台 Job 交接的 turn:done 保持 false,appendJobResult 回贴时收尾为 done(防死转圈)
  ts: number;
  costUSD: number;
  tokensIn: number;
  tokensOut: number;
  // 缓存拆分累计(cost 事件逐次累加):cache_read ~10% 价 / cache_creation ~125% 价。
  // 供 done 时 logCost 落 cost_log 拆分列 + 看板真口径命中率;旧 turn 无此字段(undefined → 0)。
  cacheRead?: number;
  cacheCreation?: number;
  pinned?: boolean; // 用户锁定此 turn → compact 时永远保留(不被摘要压缩)
  /** 失败原因分类(来自 AgentEvent.error.kind):renderer 据此区分展示 — maxTurns 可续跑(amber 警示而非红色报错)。 */
  errorKind?: 'maxTurns' | 'transient' | 'contextTooLong' | 'cancelled';
  // 本 turn 在 directHistory 中的消息区间起点(send 时记录)。
  // pinTurn 由此把 turn 级锁定映射到消息级 _pinned 标记(trim/compact 保护读的是消息标记)。
  // 旧数据/压缩重排后无此值或失配 → applyPin 拒绝标记并说明原因,不会假装生效。
  histStart?: number;
  traj?: TrajRecord[]; // 轨迹:本 turn 最终发给模型的完整 messages 快照(system+memory+history+user)
  todos?: TodoItem[]; // 本 turn 的任务清单最终状态(todo_write 整表替换;随 turn 持久化,历史回放可见)
  workflow?: WorkflowState; // 本 turn 的工作流最终快照(workflow_run 整表替换;随 turn 持久化,历史回放可见)
};

// ── conv_events:append-only 事件日志(参考 deepseek-harness Session)──
// 事实源 = 事件流;turns.data 是派生快照缓存,conv_events 是"到底发生过什么"的权威存证。
// 与 harness 的差异(有意收窄):不存 token 级 chunk(直接落 SQLite,流式碎片纯浪费),
// done 时一条完整 assistant/message;tool result 截 4K(全文在 turns 快照)。
// conv_events: append-only event log — the source of truth; turns.data stays as derived cache.
export type ConvEvent =
  | { type: 'user/message'; text: string }
  | { type: 'assistant/message'; text: string }
  | { type: 'tool/call'; name: string; args: string; result: string; durationMs?: number; outcome?: ToolOutcome; errorKind?: ToolErrorKind; errorSummary?: string; rawBytes?: number; rawTokens?: number; budgetTokens?: number; spilled?: boolean; approvalWaitMs?: number }
  | { type: 'turn/error'; message: string }
  | { type: 'turn/status'; text: string } // 路由决策/引擎相位存证(路由→LEGIS、立法失败退化等):复盘"为什么走这条路"
  | { type: 'legis/compile'; nodes: number; edges: number; durationMs: number; degraded: boolean; reason?: string } // 立法编译结果存证(2026-10):成功/退化不再黑盒
  | { type: 'turn/meta'; costUSD: number; tokensIn: number; tokensOut: number; cacheRead?: number; cacheCreation?: number; source?: string }
  // spill 存证(v3.6.3 瘦身):dropped 截断为前 20 条×500 字符,droppedTotal 记录真实条数
  | { type: 'compaction/spill'; dropped: ChatMsg[]; droppedTotal?: number; summary?: string }
  | { type: 'context/edit'; before: number; after: number } // 手动编辑上下文:记条数变化(前后文不入事件流,见 turns.traj)
  // P2-1: 自动压缩结果存证(含失败回退:fallback=true + reason;model=实际摘要模型;modelFallback=摘要模型回退)
  | { type: 'context/compact'; action: 'compacted' | 'trimmed'; beforeTokens: number; afterTokens: number; fallback?: boolean; reason?: string; model?: string; modelFallback?: boolean }
  // OPT-1: 记忆注入分节计量事件(每轮一条;考古/OTLP 可见「钱花在哪一节」)
  | { type: 'context/inject'; totalTokens: number; rawTokens: number; sections: ContextSectionStat[] }
  // OPT-11: 上下文账单(每轮每步一条;把窗口占用拆成六节;只含 token 数值,不含正文)
  | { type: 'context/ledger'; totalTokens: number; windowTokens: number; usage: number; sections: ContextLedgerSection[] }
  // OPT-14: 子代理结算(dispatch_agent 每次一条;预算/用量/结果;只含数值与短名,不含正文)
  | { type: 'subagent/run'; name?: string; engine?: string; outcome: 'done' | 'budget' | 'failed'; llmCalls: number; tokens: number; costUSD: number; toolCalls: number; durationMs: number }
  | { type: 'goal/set'; goal: string }
  | { type: 'goal/clear' }
  | { type: 'goal/complete'; rounds: number } // goal loop 检测到 [GOAL_COMPLETE]:持久存证(rounds = 实际推进的轮数)
  | { type: 'goal/limit'; rounds: number } // goal loop 触及最大轮数上限未完成:持久存证
  | { type: 'goal/supervisor'; verdict: 'continue' | 'complete'; requirement: string } // Supervisor(替身监工)验收结果存证
  | { type: 'goal/failover'; from: string; to: string; reason: string } // 模型接力存证:from/to = profile 名,reason = 触发原因
  | { type: 'session/started'; engine: string; sessionId: string }
  // AgentTeams 过程存证:成员状态/工具调用入库,考古面板可回放子代理轨迹。
  // Agent teams forensics: member lifecycle + tool calls land in the event stream.
  | { type: 'team/status'; member: string; status: string }
  | { type: 'team/tool'; member: string; name: string; args: string; result: string; durationMs?: number }
  | { type: 'team/done'; member: string; answer: string };

export type ConvStatus = 'ready' | 'running';

// ── AgentTeams:多 agent 团队协作 ──
// 一个 team 挂在主 conv 下,由 N 个 named member agent 组成。
// Member 各自独立 history,串行/并行执行,通过 broadcast / send 通信。
export type MemberStatus = 'idle' | 'running' | 'done' | 'failed';

export type TeamMemberInfo = {
  team_id: string;
  member_id: string;
  name: string;
  role: string;
  status: MemberStatus;
  last_message: string | null;
  last_result: string | null;
  created_at: number;
  updated_at: number;
};

export type TeamInfo = {
  team_id: string;
  conv_id: string;
  member_count: number;
  updated_at: number;
};

// 团队进化 6:团队面板总览(角色库 / 模板 / 使用统计 / 各 team 运行态)
export type TeamOverviewRole = {
  id: string; name: string; domain: string; description: string; deliverables: string;
  toolkit: string; modelTier: string; source: string;
};
export type TeamOverviewPlaybook = {
  id: string; title: string; domain: string; description: string;
  members: number; stages: number;
  budget: { maxMembers: number; maxStages: number; maxUsd: number; maxConcurrency: number };
  source: string; keywords: string[];
};
export type TeamOverviewTeam = {
  team_id: string; member_count: number; updated_at: number;
  template?: string; domain?: string; goal?: string; title?: string; budgetUsd?: number;
  usd: number; tokens: number; memberRuns: number; reviewRounds: number; deliverables: number;
  stoppedReason?: string | null;
};
export type TeamOverviewUsage = {
  templates: Record<string, number>;
  roles: Record<string, number>;
  roleRuns: Record<string, number>;
  teamsAssembled: number;
  memberRuns: number;
  usd: number;
  since: number;
};
export type TeamOverview = {
  roles: TeamOverviewRole[];
  playbooks: TeamOverviewPlaybook[];
  issues: Array<{ file: string; error: string }>;
  usage: TeamOverviewUsage;
  teams: TeamOverviewTeam[];
};

// Team 实时事件(独立 IPC 通道 onTeamEvent,不走 AgentEvent)
export type TeamEvent =
  | { type: 'memberStatus'; memberName: string; status: MemberStatus }
  | { type: 'memberToken'; memberName: string; text: string }
  | { type: 'memberTool'; memberName: string; toolName: string; toolResult: string; toolArgs?: string; durationMs?: number }
  | { type: 'memberCost'; memberName: string; usd: number; tokens: number; tokensIn?: number; tokensOut?: number }
  | { type: 'memberDone'; memberName: string; answer: string };

// ── Pipeline 跨引擎编排 ──
// 一个 pipeline 由多个 stage 组成,每个 stage 指定引擎 + prompt。
// 上一个 stage 的输出自动拼到下一个 stage 的 prompt 前面(链式传递)。
export type PipelineStage = {
  engine: EngineKind;
  prompt: string;
  label?: string; // 可选 stage 名称(显示用)
};

export type Pipeline = {
  id: string;
  name: string;
  stages: PipelineStage[];
  cwd: string;
  createdAt: number;
};

// ── 会话分支 ──
// 从任意历史 turn 分叉出新会话(类似 git branch)。
export type BranchInfo = {
  id: string;
  sourceConvId: string;
  sourceTurnIdx: number; // 从哪个 turn 分叉(0-based)
  createdAt: number;
};

// ── 成本预算 ──
export type BudgetAlert = {
  enabled: boolean;
  perSessionLimit: number; // 单次会话上限(USD),0 = 不限
  dailyLimit: number;      // 日上限(USD),0 = 不限
};

// ── 模板 ──
export type PromptTemplate = {
  id: string;
  name: string;
  description: string;
  engine: EngineKind;
  systemPrompt?: string;
  prompt: string;
  category: string;
  icon: string;
  builtin: boolean;
};

// ── 可视化规则 ──
export type RuleConfig = {
  codeStyle: string;     // 'typescript' | 'python' | 'rust' | ...
  namingConvention: string; // 'camelCase' | 'snake_case' | ...
  commentStyle: 'bilingual' | 'chinese' | 'english' | 'none';
  indent: 'tabs' | '2spaces' | '4spaces';
  bannedApis: string;    // 禁用的 API(逗号分隔)
  extraRules: string;    // 自定义额外规则
};

// ── 自定义工具(用户通过 UI 注册,持久化到 SQLite)──
// name: 工具名(英文+下划线),description: 给模型看的描述,
// parameters: JSON Schema,commandTpl: shell 命令模板(支持 $ARG_<param> 占位)
export type CustomTool = {
  id: string;
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
  commandTpl: string; // e.g. "echo $ARG_text" — $ARG_<param_name> 替换为实际参数值
  timeoutMs: number;
  createdAt?: number;
};

// ── 记忆时间线 + 衰减 ──
// 每条 memory 带权重(久未引用 → 权重低),recall 时按权重排序。
export type MemoryWithMeta = {
  id: string;
  content: string;
  conversation_id: string | null;
  created_at: number;
  weight: number;    // 衰减权重 0~1,新 fact = 1.0
  lastUsed: number;  // 最后一次被 recall 命中的时间戳
  useCount: number;  // 累计命中次数
  importance: number; // P1: 重要性评分 1-10
};

// P0: Memory Block — 结构化核心记忆(借鉴 Letta Memory Blocks)
export type MemoryBlockData = {
  label: string;
  value: string;
  charLimit: number;
  readOnly: boolean;
  updatedAt: number;
};

// P2: Episodic Memory — 会话摘要
export type EpisodicMemoryData = {
  id: string;
  convId: string | null;
  summary: string;
  importance: number;
  tags: string | null;
  createdAt: number;
};

// ── 会话导出 ──
export type ExportFormat = 'markdown' | 'html' | 'json';

// ── 记忆 Git 仓库同步(memory-sync,2026-10-22)──
/** 同步设置:存 AppSettings,remote 空 = 未启用 */
export type MemorySyncSettings = {
  remote: string; // git 仓库地址(https/ssh,gitee/github 皆可)
  branch: string; // 默认 main
  autoSyncMinutes: number; // 0 = 关闭自动同步;>0 = 每 N 分钟一次
};

export type MemorySyncStepLog = { step: string; detail: string; at: string };

/** memories 表行(store ↔ memory-sync 共用,列对齐 memories 全部 10 列) */
export type MemoryRow = {
  id: string;
  content: string;
  createdAt: number; // created_at,秒
  conversationId: string | null;
  importance: number;
  kind: string; // fact | rule | lesson | preference
  triggerKw: string | null;
  strikes: number;
  struckAt: number | null;
  scopeCwd: string | null;
};

/** 一次同步的结果:ok=整体成功;steps 是逐步日志(UI 展示用) */
export type MemorySyncResult = {
  ok: boolean;
  error?: string;
  exported: number; // 本次导出的 memories 条数
  imported: number; // 从远端并回的新增条数
  commits: number;
  pushed: boolean;
  steps: MemorySyncStepLog[];
};

// ── Arena Diff 对比 ──
export type ArenaDiffResult = {
  leftEngine: EngineKind;
  rightEngine: EngineKind;
  leftText: string;
  rightText: string;
  leftConvId: string;
  rightConvId: string;
};

export type Conversation = {
  id: string;
  engine: EngineKind;
  model: string; // Direct 引擎用的模型,每会话独立;claudeCode/codex 由各自 CLI 配置
  profileId?: string | null; // 绑定的模型配置档(切换 profile 时更新;null = 用全局 settings)
  ctxTokens?: number; // 上下文占用估算(direct 系 done 时按 directHistory 估算;CLI 引擎无法估,不设)
  ctxMax?: number;    // 上下文窗口上限(与 ctxTokens 配对,给 gauge 算百分比;v3.6.3 实时化)
  ctxPct?: number;    // 上下文占用百分比(0-100,运行中实时刷新)
  ctxAdvised?: boolean; // 上下文满劝导 banner 已弹过(每会话一次,≥90% 时弹)
  goal?: string | null; // 会话目标(通过 /goal 设置,持续注入 systemPrompt 直到清除)
  contextMode?: ContextMode; // 上下文模式:standard(默认省 token) / hifi(不截断+大预算) / 未来可扩展
  cwd: string;
  createdAt: number;
  updatedAt?: number; // 最后活动时间(saveTurn 时更新),用于侧栏排序和时间显示
  pinned?: boolean; // 置顶:侧栏排序时置顶组恒在最新组之前;持久化到 conversations.pinned
  pinnedAt?: number; // 置顶时间:置顶组内部按此倒序(后置顶的在上)
  customTitle: string | null;
  /** P1-4:后台自动生成的标题建议(不直接改 customTitle;用户采纳后才落为标题) */
  suggestedTitle?: string | null;
  // P2-1: 最近一次上下文压缩失败的回退提示(常驻显示,直到下次成功压缩或用户关闭)
  compactWarning?: { reason: string; at: number } | null;
  directHistory: ChatMsg[]; // Direct-only OpenAI-format, persisted for cross-turn + restart context
  engineSessionId: string | null; // claude/codex session id → --resume next turn (persisted)
  turns: Turn[];
  // 懒加载标记:turns 未加载(head 模式)时消费方需先 hydrate(loadConvTurns)。
  // undefined = 旧路径/新频道,视为已加载(turns 本来就是空的)。
  turnsLoaded?: boolean;
  turnCount?: number; // 频道总轮数(head 模式下侧栏/NEXUS 直接用,不用拉 turns)
  firstPrompt?: string; // 首条 prompt(标题兜底,替代 turns[0]?.prompt)
  status: ConvStatus;
  statusNote: string | null;
  /** P1-2:主进程排队中的输入(运行中 send 入队,回合结束按序消费;UI 画 chip 可撤回) */
  queuedInputs?: Array<{ id: string; text: string; at: number }>;
  cost: number;
  tokens: number;
  /** 聚合输入/输出 token(启动时 SQL 从 turns 汇总;运行时随 cost 事件累加;旧数据无值) */
  tokensIn?: number;
  tokensOut?: number;
  branchInfo?: BranchInfo | null; // 分支来源(null/undefined = 原创会话)
  pipelineId?: string | null; // 如果由 pipeline 创建,记录 pipeline id
  personaEnabled?: boolean; // 替身画像开关(默认 true;false = 本会话不注入 persona)
  /** 跨项目记忆开关(默认 true;false = 本会话只看自己的数据,不检索其他会话的
   *  历史/摘要/长期事实/图谱 —— 防多任务线串扰)。
   *  Cross-project memory switch: false = recall + auto-injection stay session-local. */
  crossProjectMemory?: boolean;
  /** 跨引擎切换时自动生成的上下文摘要(让新引擎知道之前做了什么)。
   *  首次 run 后消费并清除。null = 无待注入摘要。 */
  crossEngineContext?: string | null;
  /** Ralph 自迭代拓扑(仅 DirectV5 引擎消费;2026-10)。true = 单轮 run 外面再包一层
   *  任务级验收循环:验收断言不过 → 结构化反馈重进,直到通过或轮数熔断。
   *  基因断言(after_each_tool)与 Ralph 验收不同层:前者拦每步,后者裁整轮交付物。 */
  loopRalph?: boolean;
  /** 企信会话映射 key(格式: `wecom:${userid}`)。
   *  非空 = 该会话由企信机器人创建,用于按用户复用会话避免每条消息新建频道。 */
  wecomKey?: string | null;
  /** 飞书会话映射 key(格式: `feishu:${open_id}`)。
   *  非空 = 该会话由飞书机器人创建,用于按用户复用会话避免每条消息新建频道。 */
  feishuKey?: string | null;
  /** 子 agent (dispatch_agent) 使用的模型覆盖。
   *  来源:频道配置(飞书/企微)或全局设置。空 = 跟随主 agent 模型。 */
  subAgentModel?: string | null;
};

// 一个目录条目(files 窗口的文件树用)。path 是绝对路径(下次 listDir 的入参)。
export type DirEntry = { name: string; path: string; isDir: boolean };

// ── Visual Inspector:圈选标注后从 webview 内收集的元素信息 ──
// 由注入的 inspect 脚本通过 executeJavaScript 返回,用于构建 AI prompt。
export interface ElementInfo {
  tag: string;               // 标签名(div / span / h1 …)
  id: string;                // #id(空则 '')
  className: string;         // .class1.class2(空则 '')
  textPreview: string;       // 元素内可见文本(截断 300 字)
  outerHTML: string;         // 元素 + 子节点的 HTML(截断 2000 字,给 AI 看结构)
  computedStyle: Record<string, string>; // 关键 computed style(color/font-size/width/height/…)
  domPath: string;           // CSS 选择器路径(如 div.card > h3.title)
  rect: { x: number; y: number; w: number; h: number }; // 视口坐标 + 尺寸
}

// Git 快照(状态 + 最近提交),git tab 用。code 是单字符状态码(M/A/D/R/?/…)。
export type GitChange = { path: string; code: string; staged: boolean };
export type GitCommit = { hash: string; author: string; date: string; subject: string };
export type GitSnapshot = {
  ok: boolean;
  branch?: string;
  changes?: GitChange[];
  log?: GitCommit[];
  /** 本地领先远程的 commit 数 */
  ahead?: number;
  /** 本地落后远程的 commit 数 */
  behind?: number;
  /** 上游跟踪分支名 (如 origin/main) */
  upstream?: string;
  /** 远程仓库是否存在 */
  hasRemote?: boolean;
  error?: string;
};
export type GitDiffResult = { ok: boolean; diff?: string; error?: string };

// Git 操作（stage/unstage/commit/pull/push/fetch/stash/branch 等）。
// ponytail: commit message 由 renderer 传入（弹输入框），main 不做 UI。
export type GitActionKind =
  | 'stageAll' | 'unstageAll' | 'stageFile' | 'unstageFile'
  | 'commit' | 'amend' | 'pull' | 'push' | 'fetch'
  | 'stash' | 'stashPop' | 'checkout' | 'discard';

export type GitActionResult = { ok: boolean; message?: string; error?: string };

// ── 推广 PR/渠道状态追踪(promo dashboard)──
// Promo tracking item: one upstream PR / issue / Discourse topic / manual channel entry.
export interface PromoItem {
  id: string; // 稳定 id:URL slug(host+path 小写),删除/导入去重按此定位
  name: string; // 展示名,如 "owner/repo #123"(示例为占位,非真实追踪条目)
  url: string;
  kind: 'pr' | 'issue' | 'discourse' | 'url' | 'manual';
  group?: string; // 分组:open-active / open-silent / merged / review / self-recommend / directory / manual
  note?: string; // 备注:跟进策略、阻塞点、下次行动
  nextAction?: string | null; // 下次行动日期 YYYY-MM-DD(panel 逾期高亮)
  addedAt: string; // ISO 添加时间
  status?: string; // 最新状态:open / merged / closed / live / review 等
  title?: string; // 刷新时从远端拉到的标题
  updatedAt?: string; // 远端最后动态
  checkedAt?: string; // 本次刷新成功时间(有值=刷新成功)
  detail?: string; // 刷新摘要:评论数、最后动态、HTTP 码等
  error?: string; // 最近一次刷新失败原因(网络/限流)
}

// ── 收入渠道追踪(revenue dashboard)──
// Revenue tracking item: one income source (App Store Connect / freelance platform / digital goods).
// metrics 为自由 KV(每渠道指标不同),快照式手动更新(asc → asc_to_panel.py 产出,其余渠道人工巡检)。
// metrics is free-form per channel; numbers are snapshots updated via import or quick-edit.
export interface RevenueItem {
  id: string; // 稳定 id(asc 固定为 'asc';其它 rv-<rand>),删除/导入去重按此定位
  name: string; // 展示名(自由命名,如 "App Store Connect" / "直销页")
  kind: 'asc' | 'manual'; // 渠道类型:asc=App Store Connect(导入 JSON 渲染 per-app 明细);manual=任意人工快照渠道(metrics 自由 KV)
  url?: string; // 渠道后台链接(可点开)
  metrics?: Record<string, unknown>; // 指标快照:usd/cny/views/orders/leads/apps[]… 每渠道自由定义
  note?: string; // 备注:定价、渠道背景、核对口径
  addedAt: string; // ISO 添加时间
  checkedAt?: string; // 最近一次改数/导入时间(汇总卡「快照日期」)
}

// The API the preload exposes to the renderer via contextBridge (window.kinet).
/** 设置页「工具」面板的目录项与分组(main 侧 tool-list IPC 产出)。 */
export interface ToolCatalogItem {
  name: string;
  description: string;
  readOnly: boolean;
  /** 该工具 schema 估算 token(与上下文账单同口径) */
  tokens: number;
  /** 是否属于核心常驻集(CORE_TOOL_NAMES + codemode) */
  core: boolean;
}
export interface ToolCatalogGroup {
  id: string;
  label: string;
  count: number;
  tokens: number;
  tools: ToolCatalogItem[];
}
export interface ToolCatalogPayload {
  total: number;
  totalTokens: number;
  groups: ToolCatalogGroup[];
}

export interface KinetAPI {
  getConversations(): Promise<Conversation[]>;
  // 卡死取证:启动 renderer 心跳(main 侧停摆 >5s 抓调用栈,见 freeze watchdog)
  startHeartbeat(): void;

  // 懒加载:按需拉取单个频道的全部 turns(head 模式启动后,切频道时调用)
  getTurns(convId: string): Promise<Turn[]>;
  newConversation(cwd?: string, engine?: EngineKind): Promise<Conversation>;
  /** 从某条 turn 处分叉出新会话(复制该 turn 及之前的历史,原会话不动) */
  forkConversation(sourceId: string, uptoTurnId: string): Promise<Conversation | null>;
  send(id: string, text: string): Promise<boolean>;
  /** 硬清除会话目标:不走 send/turn 链,任何状态立即生效(goal 条 ✕ 专用)。 */
  clearGoal(id: string): Promise<void>;
  cancel(id: string): Promise<boolean>;
  /** 用户打断(Steer):运行中会话原地转向,文本注入引擎下一轮上下文。仅 Direct 系引擎支持。 */
  interrupt(id: string, text: string): Promise<boolean>;
  /** P1-2:撤回排队输入(queuedId 省略 = 最早一条);返回剩余队列 */
  dequeueInput(id: string, queuedId?: string): Promise<Array<{ id: string; text: string; at: number }>>;
  /** P1-4:采纳/忽略自动标题建议 */
  acceptSuggestedTitle(id: string): Promise<boolean>;
  dismissSuggestedTitle(id: string): Promise<boolean>;
  /** P1-3:生命周期 hooks 管理 */
  getUserHooksRaw(): Promise<string>;
  saveUserHooksRaw(raw: string): Promise<{ ok: boolean; count?: number; error?: string }>;
  hooksProjectStatus(cwd: string): Promise<{ exists: boolean; trusted: boolean; count: number; file: string }>;
  hooksTrustProject(cwd: string): Promise<boolean>;
  hooksUntrustProject(cwd: string): Promise<boolean>;
  /** OPT-12: 项目级 .mcp.json 信任管理(内容 hash 绑定;信任后按会话 cwd 懒连接) */
  mcpProjectStatus(cwd: string): Promise<{ exists: boolean; trusted: boolean; count: number; file: string; root: string | null; servers: string[] }>;
  mcpTrustProject(cwd: string): Promise<boolean>;
  mcpUntrustProject(cwd: string): Promise<boolean>;
  /** OPT-13: 数据库体检 / 压缩(清理孤儿 + 增量回收或 VACUUM) */
  dbHealth(): Promise<DbHealth>;
  dbCompact(full?: boolean): Promise<DbCompactResult & { health: DbHealth }>;
  deleteConversation(id: string): Promise<boolean>;
  clearConversation(id: string): Promise<boolean>;
  rename(id: string, title: string): Promise<boolean>;
  /** 置顶/取消置顶(2026-10-30):落库 conversations.pinned,侧栏置顶组渲染 */
  setPinned(id: string, pinned: boolean): Promise<boolean>;
  setCwd(id: string, cwd: string): Promise<boolean>;
  setEngine(id: string, engine: EngineKind): Promise<boolean>;
  setModel(id: string, model: string): Promise<boolean>;
  setSubModel(id: string, model: string): Promise<boolean>;
  /** 切换会话使用的模型配置档(写入 profileId,引擎运行时读取 profile 配置) */
  setConvProfile(id: string, profileId: string | null): Promise<boolean>;
  /** 切换会话的上下文模式(standard / hifi) */
  setContextMode(id: string, mode: ContextMode): Promise<boolean>;
  /** 切换会话的跨项目记忆开关(true = 默认全局检索;false = 仅本会话) */
  setCrossProjectMemory(id: string, enabled: boolean): Promise<boolean>;
  getSettings(): Promise<AppSettings>;
  saveSettings(s: AppSettings): Promise<boolean>;
  /** 热切换应用图标(立即生效,无需重启) */
  setAppIcon(iconKey: string): Promise<boolean>;
  /** 解析 icon 文件的 file:// URL(供 renderer <img> 使用,兼容打包/开发) */
  resolveIconUrl(file: string): Promise<string>;
  testConnection(s?: AppSettings): Promise<{ ok: boolean; message: string }>;
  /** 列出本地(Ollama 等)已安装的模型 */
  listLocalModels(baseURL?: string): Promise<{ ok: boolean; models: string[]; message: string }>;
  /** 查询智谱 API 账户状态: Coding Plan 用量或钱包余额(profileId = 会话级配置档,空 = 全局) */
  getBalance(profileId?: string | null): Promise<{
    ok: boolean;
    codingPlan?: boolean;
    level?: string;                        // 套餐等级 Lite/Pro/Max
    tiers?: Array<{ window: string; pct: number; reset?: string }>;
    balance?: string;
    left?: string;
    gift?: string;
    message?: string;
    provider?: 'minimax' | 'minimax-plan' | 'zhipu-coding-plan' | 'zhipu-open' | 'aliyun-token-plan' | 'custom';  // 失败/成功都透传,前端决定 UI 路径
    webUrl?: string;                       // provider=minimax 时,token_type_mismatch 引导用户去网页控制台看余额
  }>;
  listSkills(): Promise<SkillInfo[]>;
  // 技能市场:anthropics/skills 官方库搜索/安装 — Marketplace: search / install from official repo.
  listMarketSkills(query: string): Promise<{ items: Array<{ name: string; path: string; description: string; installed: boolean }>; error?: string }>;
  installMarketSkill(path: string): Promise<{ ok: true; file: string; files: number } | { ok: false; error: string }>;
  // 技能面板:读源文件全文 / 保存(插件与 builtin 只读)。— Skills panel: read full source / save.
  readSkillSource(name: string): Promise<{ source: SkillInfo['source']; type: SkillType; dir: string; file: string; content: string } | null>;
  saveSkillSource(name: string, content: string): Promise<{ ok: true; file: string } | { ok: false; error: string }>;
  listMcp(): Promise<Array<{ source: string; name: string; tools: string[]; enabled: boolean }>>;
  mcpRescan(): Promise<Array<{ source: string; name: string; tools: string[]; enabled: boolean }>>;
  // ── 多机协作:本机 MCP Server 启停 + 状态 ──
  startMcpServer(port: number, token: string): Promise<{ ok: boolean; error?: string }>;
  stopMcpServer(): Promise<{ ok: boolean }>;
  mcpServerStatus(): Promise<{ running: boolean; port: number; url: string }>;
  // ── 手机伴侣:启动/停止 + 生成接入二维码(SVG,内含 http://ip:port/?token=xxx)──
  // 手机扫码或浏览器打开 URL → 局域网内查看会话 / 继续对话 / 新建会话。
  webRemoteStart(port: number, token: string): Promise<{ ok: boolean; error?: string; qrSvg?: string; url?: string }>;
  webRemoteStop(): Promise<{ ok: boolean }>;
  webRemoteStatus(): Promise<{ running: boolean; port: number; urls: string[] }>;
  // ── 多机协作:远程节点信息 + 远程任务调用 ──
  listRemoteNodes(): Promise<Array<{ name: string; url?: string; online: boolean; toolCount: number }>>;
  callRemoteAgent(serverName: string, prompt: string): Promise<string>;
  pickDirectory(): Promise<string>;
  readFile(rel: string, cwd: string): Promise<{ ok: boolean; name?: string; content?: string; error?: string }>;
  fileRead(abs: string): Promise<{ ok: boolean; content?: string; error?: string }>;
  /** 图片预览:绝对路径(或相对 cwd)→ base64 data URL。扩展白名单 + 20MB 上限 */
  mediaRead(abs: string, cwd?: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  fileWrite(abs: string, content: string): Promise<{ ok: boolean; error?: string }>;
  getBrand(): Promise<{
    productName: string; homeDir: string; version: string;
    familyHidden?: boolean; familyUrl?: string; familyLabel?: string; familyLabelZh?: string;
  }>;
  quickSubmit(text: string): Promise<string>;
  // 桌面宠物:开关/状态(主进程 pet.ts)。Toggle the desktop pet on/off.
  petToggle(): Promise<{ visible: boolean }>;
  openDashboard(): Promise<void>;
  openFiles(cwd?: string): Promise<void>;
  openArena(cwd?: string): Promise<void>;
  shellOpen(url: string): Promise<void>;
  // ── 推广 PR/渠道状态追踪(promo dashboard;见 main/ipc/promo.ts)──
  /** 列出全部追踪条目((userData)/promo-items.json;仓库不带种子,数据经 promoImport 导入) */
  promoList(): Promise<PromoItem[]>;
  /** 刷新状态:GitHub API 拉全部 PR/issue,Discourse 拉帖子;返回更新后的列表。net 永不抛错,失败条目带 error */
  promoRefresh(): Promise<PromoItem[]>;
  /** 动态添加追踪条目(自动识别 github pr/issue 与 discourse topic URL) */
  promoAdd(input: { url: string; label?: string }): Promise<{ ok: boolean; item?: PromoItem; error?: string }>;
  /** 删除追踪条目 */
  promoRemove(id: string): Promise<{ ok: boolean }>;
  /** 导入条目 JSON(整体替换;格式=promoExport 原样) */
  promoImport(payload: string | PromoItem[]): Promise<{ ok: boolean; items?: PromoItem[]; error?: string }>;
  /** 导出全部条目为 JSON 字符串(个人数据,仓库不携带) */
  promoExport(): Promise<{ ok: boolean; json?: string; error?: string }>;
  // ── 收入渠道追踪(revenue dashboard;见 main/ipc/revenue.ts)──
  /** 列出全部收入条目((userData)/revenue-items.json;仓库不带种子,数据经 revenueImport 导入) */
  revenueList(): Promise<RevenueItem[]>;
  /** 动态添加收入条目(name+kind 必填,metrics 可选) */
  revenueAdd(input: { name: string; kind: RevenueItem['kind']; metrics?: Record<string, unknown>; note?: string; url?: string }): Promise<{ ok: boolean; item?: RevenueItem; error?: string }>;
  /** 快捷改数:整体替换某条 metrics(面板「改数」弹层用) */
  revenueUpdate(id: string, metrics: Record<string, unknown>): Promise<{ ok: boolean; item?: RevenueItem; error?: string }>;
  /** 删除收入条目 */
  revenueRemove(id: string): Promise<{ ok: boolean }>;
  /** 导入条目 JSON(整体替换;格式=revenueExport 原样,asc_to_panel.py 产出可直接导入) */
  revenueImport(payload: string | RevenueItem[]): Promise<{ ok: boolean; items?: RevenueItem[]; error?: string }>;
  /** 导出全部条目为 JSON 字符串(个人数据,仓库不携带) */
  revenueExport(): Promise<{ ok: boolean; json?: string; error?: string }>;
  // ── 版本更新检查(GitHub Releases;见 main/updater.ts)──
  /** 检查更新:force=true 强制走网络;false 时 24h 内吃本地缓存。错误放返回值的 error 字段,不抛异常 */
  checkUpdate(force?: boolean): Promise<UpdateInfo>;
  /** 本机应用版本(package.json version) */
  getAppVersion(): Promise<string>;
  // ── 登录门禁(auth):主进程 IPC 闸门白名单,锁定期间仅此组可用 ──
  /** 当前锁定状态 + 记住的用户名 + 防爆破剩余等待(auth:status) */
  authStatus(): Promise<{ locked: boolean; username: string; enabled: boolean; retryInMs: number; autoUnlockTried?: boolean; autoUnlockOk?: boolean }>;
  /** 口令登录(auth:login)。失败含 retryInMs;成功后 main 走解锁恢复流程 */
  authLogin(username: string, password: string): Promise<{ ok: boolean; error?: string; retryInMs?: number }>;
  /** 锁定(auth:lock):立即回登录窗,杀运行中任务 */
  authLock(): Promise<{ ok: boolean }>;
  /** 设置新凭据(auth:setup;首次启用或改密)。password 空 = 关闭门禁 */
  authSetup(opts: { enabled: boolean; username?: string; password?: string; lockOnIdleMin?: number }): Promise<{ ok: boolean; error?: string }>;
  /** 自动解锁开关(auth:auto-unlock;签发/吊销令牌)。on=true 签发并落 safeStorage */
  authAutoUnlock(on: boolean): Promise<{ ok: boolean; error?: string }>;
  /** 启动静默检查发现新版本时推送(每次启动最多推一次) */
  onUpdateAvailable(cb: (info: UpdateInfo) => void): void;
  listDir(absPath: string): Promise<{ ok: boolean; entries?: DirEntry[]; error?: string }>;
  gitSnapshot(cwd: string): Promise<GitSnapshot>;
  gitDiff(cwd: string, opts: { file?: string; hash?: string; staged?: boolean }): Promise<GitDiffResult>;
  gitAction(cwd: string, action: GitActionKind, opts?: { message?: string; file?: string; branch?: string }): Promise<GitActionResult>;
  readRules(cwd: string): Promise<{ ok: boolean; content?: string; error?: string }>;
  writeRules(cwd: string, content: string): Promise<{ ok: boolean; error?: string }>;
  readContext(cwd: string): Promise<{ ok: boolean; content?: string; error?: string }>;
  writeContext(cwd: string, content: string): Promise<{ ok: boolean; error?: string }>;
  // 长期记忆导入/导出(JSON 文件;main 进程走原生 dialog 选路径)
  memoryExport(): Promise<{ ok: boolean; path?: string; count?: number; error?: string }>;
  memoryImport(): Promise<{ ok: boolean; imported?: number; skipped?: number; error?: string }>;
  // 长期记忆面板:列出 / 编辑 / 删除单条。convId 省略 = 全部。
  memoryList(convId?: string): Promise<{ ok: boolean; items?: Array<{ id: string; content: string; conversation_id: string | null }>; error?: string }>;
  memoryUpdate(id: string, content: string): Promise<{ ok: boolean; error?: string }>;
  memoryDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  // Memory Graph(主谓宾三元组):列出 / 删除。convId 省略 = 全部。
  memoryTriples(convId?: string): Promise<{ ok: boolean; items?: Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null }>; error?: string }>;
  memoryTripleDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  // P0-2:会话级 KV 锚点(renderer debug 面板用)。工具本身直接调 store(),不走 IPC。
  factList(convId: string): Promise<{ ok: boolean; items?: Array<{ key: string; value: string; updated_at: number }>; error?: string }>;
  factDelete(convId: string, key: string): Promise<{ ok: boolean; error?: string }>;
  // 快照面板:列出 / 还原(写入前自动快照的文件原文)。
  snapshotList(cwd: string, convId?: string): Promise<{ ok: boolean; items?: Array<{ id: string; convId: string; absPath: string; tool: string; ts: number }>; error?: string }>;
  snapshotRestore(cwd: string, id: string): Promise<{ ok: boolean; error?: string }>;
  // 预览回滚会改掉什么(unified diff:当前文件 → 快照原文)
  snapshotDiff(cwd: string, id: string): Promise<{ ok: boolean; error?: string; diff?: string; added?: number; removed?: number; truncated?: boolean; absPath?: string; fileMissing?: boolean }>;
  // 使用统计(工具错误率/限流/成本),设置页展示
  toolUsageStats(days?: number): Promise<{ ok: boolean; stats?: UsageStats; error?: string }>;
  // Intent 账本(意图 + 证据):会话级任务卡数据源。
  convIntents(convId: string): Promise<IntentInfo[]>;
  // Plugin SDK v2:<userData>/plugins/* 下的扩展, 贡献 tools / slashCommands / systemPrompt / panel。列出 + 重载 + 安装 + 卸载。
  pluginList(): Promise<{ ok: boolean; items?: Array<{ name: string; version: string; description?: string; author?: string; category: string; icon?: string; permissions: string[]; engines: string[]; toolCount: number; slashCommandCount: number; tools: { name: string; description: string }[]; slashCommands: { name: string; description: string }[]; systemPrompt?: string; hasPanel?: boolean; panelTitle?: string; panelIcon?: string; enabled: boolean; error?: string; dir: string; engine?: { bin?: string; id?: string; label?: string; protocol?: string }; engineError?: string; engineSettings?: Array<{ key: string; label?: string; placeholder?: string; default?: string; secret?: boolean }>; engineSettingsValues?: Record<string, string> }>; error?: string }>;
  pluginReload(): Promise<{ ok: boolean; count?: number; error?: string }>;
  pluginInstall(sourcePath: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  pluginUninstall(name: string): Promise<{ ok: boolean; error?: string }>;
  // 启用/禁用插件(不删除,只是从工具/prompt/命令注入中排除)。
  pluginToggle(name: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  // v3.1: 保存插件引擎设置(占位符值)。保存后主进程热重建引擎表,插值立即生效。
  pluginEngineSettingsSave(name: string, values: Record<string, string>): Promise<{ ok: boolean; error?: string }>;
  // Plugin SDK v2.1: 渲染层扩展 —— 插件声明 panel.html, 返回 HTML 内容供 renderer 注入。
  // Panel 插件获得一个独立的全屏视图 (像 workbench / town 一样), 由插件自己管理 UI。
  pluginPanels(): Promise<{ ok: boolean; items?: Array<{ name: string; title: string; icon?: string; html: string }>; error?: string }>;
  // Cron 定时任务:每分钟 tick,匹配的自动起会话发 prompt。
  cronList(): Promise<{ ok: boolean; items?: Array<{ id: string; cron: string; prompt: string; cwd: string | null; model: string | null; enabled: boolean; lastRun: number | null; createdAt: number }>; error?: string }>;
  cronAdd(t: { id: string; cron: string; prompt: string; cwd?: string; model?: string | null }): Promise<{ ok: boolean; error?: string }>;
  cronUpdate(id: string, patch: { cron?: string; prompt?: string; cwd?: string; model?: string | null; enabled?: boolean }): Promise<{ ok: boolean; error?: string }>;
  cronDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  cronValidate(expr: string): Promise<{ ok: boolean; error?: string }>;
  // Watch 模式:<cwd>/.kinet-watch.json 配置 glob + prompt,自动触发会话。
  watchList(): Promise<{ ok: boolean; items?: string[]; error?: string }>;
  watchStart(cwd: string): Promise<{ ok: boolean; error?: string }>;
  watchStop(cwd: string): Promise<{ ok: boolean; error?: string }>;
  // ── Pipeline 跨引擎编排 ──
  pipelineRun(p: { name: string; stages: PipelineStage[]; cwd: string }): Promise<{ ok: boolean; convId?: string; error?: string }>;
  pipelineTemplates(): Promise<Pipeline[]>;
  pipelineSave(p: Pipeline): Promise<{ ok: boolean; error?: string }>;
  pipelineDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  // ── 会话分支 ──
  branchFromTurn(convId: string, turnIdx: number): Promise<{ ok: boolean; convId?: string; error?: string }>;
  // ── 成本预算 ──
  getBudget(): Promise<BudgetAlert>;
  saveBudget(b: BudgetAlert): Promise<{ ok: boolean; error?: string }>;
  getCostStats(): Promise<{ today: number; week: number; month: number; byEngine: Record<string, number>; byDay: Array<{ date: string; cost: number }> }>;
  // ── Prompt 模板 ──
  templateList(): Promise<PromptTemplate[]>;
  templateSave(t: PromptTemplate): Promise<{ ok: boolean; error?: string }>;
  templateDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  // ── 可视化规则生成 ──
  rulesGenerate(cfg: RuleConfig): Promise<{ ok: boolean; content?: string; error?: string }>;
  // ── 自定义工具 ──
  customToolList(): Promise<{ ok: boolean; items?: CustomTool[]; error?: string }>;
  /** 设置页「工具」面板:按细分组列出全部可用工具(含内置/插件/自定义/codemode/MCP),供逐个开关 */
  listTools(): Promise<ToolCatalogPayload>;
  customToolSave(t: CustomTool): Promise<{ ok: boolean; error?: string }>;
  customToolDelete(id: string): Promise<{ ok: boolean; error?: string }>;
  // ── 记忆时间线 ──
  memoryTimeline(): Promise<{ ok: boolean; items?: MemoryWithMeta[]; error?: string }>;
  memoryDecay(): Promise<{ ok: boolean; pruned?: number; error?: string }>;
  memoryDedup(): Promise<{ ok: boolean; pruned?: number; error?: string }>;
  /** memory-sync:导出 SQLite 记忆 → git 仓库 commit+push;远端新条目并回本地 */
  memorySyncRun(cfg?: MemorySyncSettings): Promise<MemorySyncResult>;
  /** memory-sync 同步进度(阶段 phase + 可选 0~1 百分比,-1=无百分比) */
  onMemorySyncProgress(cb: (p: { phase: string; p: number }) => void): void;
  /** memory-sync:连通性测试(clone/pull dry-run) */
  memorySyncTest(cfg: MemorySyncSettings): Promise<{ ok: boolean; error?: string; detail?: string }>;
  // ── P0: Memory Blocks(结构化核心记忆)──
  memoryBlocksList(): Promise<{ ok: boolean; blocks?: MemoryBlockData[]; error?: string }>;
  memoryBlockUpdate(label: string, value: string): Promise<{ ok: boolean; error?: string; droppedTail?: number; stored?: number }>;
  // ── P2: Episodic Memory(会话摘要)──
  episodicMemories(limit?: number): Promise<{ ok: boolean; items?: EpisodicMemoryData[]; error?: string }>;
  // ── P3: Idle Reflection(记忆 GC)──
  memoryReflection(): Promise<{ ok: boolean; result?: { deduped: number; decayed: number; lowImportancePruned: number; eventsPruned?: number; promoted?: number; demoted?: number; skipped?: string }; error?: string }>;
  // ── 会话导出 ──
  exportConversation(convId: string, format: ExportFormat): Promise<{ ok: boolean; path?: string; error?: string }>;
  // ── Arena Diff ──
  arenaDiff(leftConvId: string, rightConvId: string): Promise<{ ok: boolean; diff?: string; leftEngine?: string; rightEngine?: string; error?: string }>;
  // ── 上下文压缩可视化 ──
  // 估算指定会话的当前 token 使用量(用校准系数,和 trim/compact 同源)。
  estContextTokens(convId: string): Promise<{ tokens: number; modelMax: number; pct: number }>;
  // 锁定/解锁一个 turn → pinned turn 在 compact 时永远保留(不被摘要压缩)。
  pinTurn(convId: string, turnId: string, pinned: boolean): Promise<{ ok: boolean; error?: string }>;
  // ── 上下文检查器:查看 / 编辑 Direct 引擎的 directHistory(实际发给 LLM 的消息列表)──
  // 获取指定会话的 directHistory(OpenAI ChatMsg[] 格式,含 role/content/tool_calls)。
  getDirectHistory(convId: string): Promise<{ ok: boolean; history?: ChatMsg[]; engine?: EngineKind; tokens?: number; modelMax?: number; error?: string }>;
  // 保存编辑后的 directHistory 回会话(持久化到 DB,下一轮 send 用新的上下文)。
  saveDirectHistory(convId: string, history: ChatMsg[]): Promise<{ ok: boolean; error?: string }>;
  // ── 跨会话引用 + Agent 任务图 ──
  // 任务图:返回所有会话间的 DAG 关系(分支/引用/pipeline)。
  taskGraph(): Promise<{ nodes: Array<{ id: string; engine: string; cwd: string; createdAt: number; customTitle: string | null; turns: number; cost: number }>; edges: Array<{ from: string; to: string; type: string; meta?: Record<string, unknown> }> }>;
  // 搜索会话(按标题/prompt 内容模糊匹配,给 @conv: 引用补全用)。
  searchConversations(query: string): Promise<Array<{ id: string; title: string; engine: string; turns: number; lastActive: number }>>;
  // ── 全局对话搜索(跨所有会话搜内容)──
  searchHistory(query: string): Promise<Array<{ role: string; content: string; convId: string | null; convTitle: string | null }>>;
  // ── 记忆图谱数据(给力导向图渲染,含溯源+冲突)──
  memoryGraphData(): Promise<{
    nodes: Array<{ id: string; label: string; idx: number }>;
    edges: Array<{ source: string; target: string; predicate: string; tripleId: string; convId: string | null; createdAt: number }>;
    triples: Array<{ id: string; subject: string; predicate: string; object: string; convId: string | null; createdAt: number; sourceEngine: string | null; sourcePrompt: string | null }>;
    conflicts: Array<{ subject: string; predicate: string; entries: Array<{ tripleId: string; object: string; convId: string | null; createdAt: number }> }>;
  }>;
  // ── 删除记忆三元组 ──
  deleteMemoryTriple(tripleId: string): Promise<{ ok: boolean }>;
  // ── Arena 深度统计 ──
  arenaStats(): Promise<Array<{ engine: string; sessions: number; totalCost: number; totalTokens: number; totalTools: number; avgCost: number; avgTokens: number; avgTools: number; avgTurnDurationMs: number; costByDay: Array<{ date: string; cost: number }> }>>;
  // Arena worktree 隔离(P0-5):起跑建独立 detached worktree / 每引擎 diff 统计 / 回并 / 清理
  arenaStartRun(cwd: string, engines: string[]): Promise<ArenaStartRunResult>;
  arenaRunDiff(runId: string): Promise<ArenaRunDiffResult>;
  arenaRunMerge(runId: string, engine: string): Promise<ArenaMergeResult>;
  arenaRunCleanup(runId: string): Promise<{ ok: boolean; removed: string[]; error?: string }>;
  // ── 用量看板聚合(KPI/环比/热力图/模型/引擎/会话)──
  usageStats(rangeDays: number): Promise<{
    range: { cost: number; totalTokens: number; inputTokens: number; outputTokens: number; requests: number; cacheRead: number; cacheCreation: number };
    prev: { cost: number; totalTokens: number; inputTokens: number; outputTokens: number; requests: number; cacheRead: number; cacheCreation: number };
    daily: Array<{ date: string; tokens: number; cost: number; requests: number; inputTokens: number; outputTokens: number }>;
    byModel: Array<{ model: string; tokens: number; cost: number; requests: number }>;
    byEngine: Array<{ engine: string; tokens: number; cost: number; requests: number }>;
    byProject: Array<{ project: string; tokens: number; cost: number; requests: number }>;
    byConv: Array<{ convId: string; title: string; model: string; tokens: number; cost: number; requests: number }>;
  }>;
  // ── 5h 窗口消耗解剖(Token 诊断视图)──
  // 窗口内 turn 粒度 token 明细(input 含 cache,降序 top20)+ 汇总;
  // quotaWindowState = 智谱 Coding Plan 实时百分比 + 距重置分钟(null = 非 coding-plan)。
  turnTokens5h(): Promise<{ turns: Array<{ ts: number; input: number; cache: number; output: number; cost: number; title: string; engine: string; model: string }>; totalIn: number; totalCache: number; totalOut: number; totalCost: number }>;
  quotaWindowState(): Promise<{ usedPct: number | null; minsLeft: number | null }>;
  // ── 团队看板:活跃团队聚合(成员状态/最近结果/黑板统计+最新 notes)──
  teamBoard(): Promise<{ teams: Array<{ teamId: string; convId: string; title: string; updatedAt: number; members: Array<{ name: string; role: string; status: string; lastMessage: string | null; lastResult: string | null; updatedAt: number }>; board: { notes: number; cachedFiles: number; cacheHits: number } | null; recentNotes: Array<{ from: string; kind: string; title: string; ts: number }> }> }>;
  // ── 记忆图谱窗口 ──
  openMemoryGraph(): Promise<boolean>;
  // ── 上下文考古:读取会话事件流(conv_events,append-only 事实源)──
  convEvents(convId: string, afterSeq?: number): Promise<Array<{ seq: number; turnId: string; type: string; data: ConvEvent; ts: number }>>;
  /** 事件面板分页:尾部 limit 条 + 该会话事件总数(大会话不再全量传输)。 */
  convEventsTail(convId: string, limit?: number): Promise<{ total: number; rows: Array<{ seq: number; turnId: string; type: string; data: ConvEvent; ts: number }> }>;
  /** 「加载更早」:beforeSeq 之前的 limit 条(升序)。 */
  convEventsBefore(convId: string, beforeSeq: number, limit?: number): Promise<Array<{ seq: number; turnId: string; type: string; data: ConvEvent; ts: number }>>;
  /** Token 明细浮层:只取某一轮的 turn/meta + tool/call。 */
  convTurnEvents(convId: string, turnId: string): Promise<Array<{ seq: number; turnId: string; type: string; data: ConvEvent; ts: number }>>;
  // ── 远程 Agent 直播状态 ──
  remoteAgentStatus(): Promise<{ active: boolean; events: Array<{ type: string; ts: number; text?: string; name?: string; usd?: number; tokens?: number; message?: string; prompt?: string; summary?: string }>; eventCount: number }>;
  // ── 会话交接(多机协作)──
  exportSessionState(convId: string): Promise<{ ok: boolean; json?: string; error?: string }>;
  importSessionState(sessionJson: string): Promise<{ ok: boolean; convId?: string; error?: string }>;
  // ── 记忆同步(多机共享记忆)──
  syncMemoriesWithRemote(serverName: string): Promise<{ ok: boolean; added?: number; total?: number; error?: string }>;
  // ── 系统级截图(renderer getDisplayMedia → canvas 截帧;hideSelf=先最小化自身窗口)──
  captureScreen(hideSelf?: boolean): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  // ── 语音转写(renderer 录音 → main 调 /audio/transcriptions)──
  transcribeAudio(base64: string, mime: string): Promise<{ ok: boolean; text?: string; error?: string }>;
  // ── 剪贴板(走主进程 clipboard 模块,绕过 contextIsolation 下 navigator.clipboard 失效问题)──
  clipboardWriteText(text: string): Promise<{ ok: boolean; error?: string }>;
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  // ── 链接预览:拉取 html/md 链接原文(main 侧 SSRF 防护+512KB/30s/15跳 上限),renderer 渲染 ──
  fetchText(url: string): Promise<{ ok: boolean; text?: string; error?: string }>;
  // ── viz-card 拍帧导出:main 开离屏窗口渲染卡片 HTML → capturePage → PNG dataUrl ──
  vizCapture(html: string, width: number, height: number): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  // ── 启动动画: 选项列表(内置款+插件贡献) / 加载器 HTML(sandbox iframe 用) / 立即预览 ──
  splashOptions(): Promise<Array<{ kind: string; label: string }>>;
  splashLoaderHtml(kind: string): Promise<string>;
  splashPreview(kind: string): Promise<void>;
  // ── Visual Inspector:向 webview 注入 inspect 脚本,执行后返回元素信息 ──
  // 安全:白名单 action 模式,不接受任意脚本字符串 / Security: whitelist action, no arbitrary script string.
  // renderer 传 webview 的 guestInstanceId + action 名 + 结构化参数 → main 组装脚本 → executeJavaScript。
  webviewInspect(guestInstanceId: number, action: string, params?: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }>;
  // ── Visual Inspector:获取 webview 的 guestInstanceId ──
  // webview 嵌在 renderer,但 guestInstanceId 只有通过 Electron webview API 才能拿到。
  // preload 直接暴露无返回值的桥即可,renderer 自己 webview.getGuestInstanceId()。
  // ── 替身画像(Persona)── 分析历史对话生成风格画像 / 读取 / 保存 ──
  /** 分析历史对话 + 记忆,生成用户做事风格画像(markdown) */
  generatePersona(): Promise<{ ok: boolean; persona?: string; stats?: { conversations: number; turns: number; memories: number }; error?: string }>;
  /** 读取已保存的画像(settings.persona 的便捷接口) */
  getPersona(): Promise<{ ok: boolean; persona?: string; error?: string }>;
  /** 保存画像(用户编辑后回写) */
  savePersona(persona: string): Promise<{ ok: boolean; error?: string }>;
  /** 设置会话级替身画像开关 */
  setPersonaEnabled(convId: string, enabled: boolean): Promise<boolean>;
  /** 设置会话级 Ralph 自迭代开关(true = DirectV5 走 Ralph 循环拓扑) */
  setLoopRalph(convId: string, enabled: boolean): Promise<boolean>;
  onAgentEvent(cb: (convId: string, ev: AgentEvent) => void): void;
  // ── 后台 Job ──
  listJobs(convId?: string): Promise<JobInfo[]>;
  getJob(id: string): Promise<JobInfo | null>;
  killJob(id: string, reason?: string): Promise<boolean>;
  resumeJob(id: string): Promise<boolean>;
  // workflow job 重启续跑(rewire:DB 行重建 worker 再入队;失败返回原因给 UI 提示)
  resumeWorkflowJob(id: string): Promise<{ ok: boolean; error?: string }>;
  dispatchJob(opts: { convId: string; engine: 'claudeCode' | 'codex'; prompt: string; cwd: string; timeoutMs?: number }): Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  onJobUpdate(cb: (info: JobInfo) => void): void;
  onJobEvent(cb: (convId: string, jobId: string, ev: { type: string; [k: string]: unknown }) => void): void;
  onFilesCwd(cb: (cwd: string) => void): void;
  onArenaCwd(cb: (cwd: string) => void): void;
  onConversation(cb: (conv: Conversation) => void): void;
  onConversationRemoved(cb: (convId: string) => void): void;
  // 系统通知点击 → 主进程要求聚焦并切换到对应会话(notifyOnDone 链路)
  onFocusConversation(cb: (convId: string) => void): void;
  onConfirmRequest(cb: (req: {
    id: string; cmd: string; rulesNote?: string; guardian?: GuardianSuggestionInfo;
    /** P0-2:可加入白名单的命令前缀(仅可回滚写类命令才有) */
    prefix?: string;
    /** agent.policy.json / 内置规则命中 */
    rule?: { action: string; reason?: string; source?: string };
    /** Trust Dial 分类与判定理由 */
    trust?: { action: string; risk: string; decision: string; why: string };
  }) => void): void;
  /** Guardian 半自动放行通知(主进程自动放行了一条命令时推给 renderer 做 toast)。 */
  onGuardianNotice(cb: (n: GuardianNotice) => void): void;
  /** P2-4: 切 never/fullAccess 的二次确认被拒 → 主进程已保留旧档位(renderer 重置控件 + toast)。 */
  onFullAccessBlocked(cb: (info: { settings: AppSettings; scopes: string[]; message: string }) => void): void;
  /** P2-4: 完全访问授权到期 → 已自动回落到安全档位(renderer 同步控件 + toast)。 */
  onFullAccessExpired(cb: (info: { settings: AppSettings; scopes: string[] }) => void): void;
  /** Guardian 审查统计(设置页 Guardian 区块)。 */
  getGuardianStats(): Promise<GuardianStatsInfo>;
  /** 模型能力卡(P0-3):不传 model = 当前全局默认模型;返回解析结果与目录表。 */
  getModelCaps(model?: string): Promise<ModelCapsResponse>;
  // ask_user 决策卡:agent 需要用户拍板时 main 推卡片,renderer 回选中项
  onAskRequest(cb: (req: { id: string; question: string; options: { label: string; description?: string }[]; multiSelect: boolean }) => void): void;
  askResponse(id: string, answer: string): void;
  /** main 侧超时/中止解脱决策卡时通知 renderer 同步关卡(防卡片残留锁焦点) */
  onAskDismiss(cb: (msg: { id: string }) => void): void;
  // 隐私闸独立弹窗:与 shell confirm 分离,不受「不再询问」/approval 短路影响。
  onPrivacyRequest(cb: (req: { id: string; msg: string }) => void): void;
  onRemoteAgentEvent(cb: (ev: RemoteAgentEvent) => void): void;
  confirmResponse(id: string, approved: boolean, scope?: ConfirmScope): void;
  // 隐私闸独立回执通道(privacy-confirm-response)
  confirmResponse2(id: string, approved: boolean): void;
  // P2: 撤销 Computer Use 会话级授权(返回撤销的会话数;不传 convId = 撤全部)
  revokeComputerUseApproval(convId?: string): Promise<number>;

  // ── 实时语音助手(豆包实时语音大模型)──
  /** 启动语音会话(连接 WebSocket) */
  voiceChatStart(convId: string): Promise<{ ok: boolean; error?: string }>;
  /** 停止语音会话(断开 WebSocket) */
  voiceChatStop(): Promise<{ ok: boolean }>;
  /** 发送麦克风音频(PCM 16kHz 16-bit mono Buffer) */
  voiceChatSendAudio(pcm: ArrayBuffer): Promise<{ ok: boolean }>;
  /** 当前语音状态 */
  voiceChatState(): Promise<{ state: string }>;
  /** 语音事件回调(状态变化/ASR文本/AI文本/AI音频/错误) */
  onVoiceChatEvent(cb: (ev: VoiceChatEventPayload) => void): void;

  // ── AgentTeams:多 agent 团队协作 ──
  /** 列出当前会话下的所有 team */
  listTeams(convId: string): Promise<TeamInfo[]>;
  /** 创建 team(返回 team_id) */
  createTeam(convId: string, members: Array<{ name: string; role: string }>): Promise<{ ok: boolean; team_id?: string; error?: string }>;
  /** 删除 team(含所有 member) */
  deleteTeamById(teamId: string): Promise<boolean>;
  /** 列出 team 下所有 member */
  listTeamMembers(teamId: string): Promise<TeamMemberInfo[]>;
  /** 给单个 member 发消息(手动操控) */
  sendToTeamMember(teamId: string, memberName: string, message: string): Promise<{ ok: boolean; answer?: string; error?: string }>;
  /** 广播给所有 member */
  broadcastToTeam(teamId: string, message: string): Promise<{ ok: boolean; results?: Record<string, string>; error?: string }>;
  /** Team 实时事件流 */
  onTeamEvent(cb: (teamId: string, ev: TeamEvent) => void): void;
  /** 团队面板总览:角色库 / 模板(含项目级自定义)/ 使用统计 / 当前会话各 team 运行态(团队进化 6) */
  teamOverview(convId: string, cwd?: string): Promise<TeamOverview>;

  // ── 企业微信智能机器人 ──
  /** 获取企信机器人的运行状态(连接状态、活跃会话数等) */
  wecomBotStatus(): Promise<{ connected: boolean; pendingCount: number }>;
  /** 手动连接企信 WebSocket(settings 变更后调用) */
  wecomBotConnect(): Promise<{ ok: boolean; error?: string }>;
  /** 手动断开企信 WebSocket */
  wecomBotDisconnect(): Promise<{ ok: boolean }>;
  /** 企信事件回调(连接状态变化、消息收发日志) */
  onWeComBotEvent(cb: (ev: { type: string; data?: unknown }) => void): void;

  // ── 飞书机器人 ──
  /** 获取飞书机器人的运行状态 */
  feishuBotStatus(): Promise<{ connected: boolean; pendingCount: number }>;
  /** 手动连接飞书 WebSocket */
  feishuBotConnect(): Promise<{ ok: boolean; error?: string }>;
  /** 手动断开飞书 WebSocket */
  feishuBotDisconnect(): Promise<{ ok: boolean }>;
  /** 飞书事件回调 */
  onFeishuBotEvent(cb: (ev: { type: string; data?: unknown }) => void): void;
}

export function newTurn(prompt: string): Turn {
  return {
    id: rid(),
    prompt,
    answer: '',
    reasoning: '',
    steps: [],
    error: null,
    done: false,
    ts: Date.now(),
    costUSD: 0,
    tokensIn: 0,
    tokensOut: 0,
  };
}

// ponytail: 用 crypto.randomUUID() 如果可用(Node/main 进程),否则回退 Math.random(renderer)。
// shared/types.ts 是纯模块,不能 import node:crypto —— 两边都用,运行时检测。
export function rid(): string {
  try {
    // Node 环境(Electron main)有 globalThis.crypto.randomUUID
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
      return globalThis.crypto.randomUUID();
    }
  } catch { /* fallthrough */ }
  // renderer / 旧环境回退
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// 会话显示标题:customTitle → firstPrompt → 已加载的 turns[0] → ''。
// loadConversations 是 head 模式(turns: []),直接读 turns[0]?.prompt 在侧栏/NEXUS/宠物/通知/导出
// 里全是空串(2026-12-09 宠物右键菜单实测「(未命名)」)。所有要标题的地方统一走这里。
// Display title: customTitle → firstPrompt → hydrated turns[0] → ''.
// loadConversations returns head-mode rows (turns: []), so turns[0]?.prompt alone is always empty.
export function convTitle(c: Pick<Conversation, 'customTitle' | 'firstPrompt' | 'turns'>, max = 40): string {
  const t = c.customTitle || c.firstPrompt || c.turns[0]?.prompt || '';
  return t.length > max ? t.slice(0, max) : t;
}

// 单 turn traj 记录上限(条)。每条文本截断 2K,200 条 ≈ 400KB 封顶。
const TRAJ_MAX_RECORDS = 200;

// Apply one streaming event to a conversation's current (last) turn. Single source of truth —
// main calls it then persists; renderer calls it to update the view. Mirrors Swift apply().
export function applyEvent(conv: Conversation, ev: AgentEvent): void {
  const t = conv.turns[conv.turns.length - 1];
  if (!t) return;
  switch (ev.type) {
    case 'token':
      conv.statusNote = null;
      // 思维链增量走独立通道,不污染正文;回合结束由渲染层收折叠卡。
      if (ev.channel === 'reasoning') t.reasoning = (t.reasoning ?? '') + ev.text;
      else t.answer += ev.text;
      break;
    case 'tool_start': {
      // 运行中卡片:先占位(spinner),结果到达时按 startId 原位替换。
      // 并发只读批次会产生多个 pending 卡 — startId(tool_call_id)保证一一配对。
      t.steps.push({ id: rid(), name: ev.name, args: ev.args, result: '', ts: Date.now(), pending: true, startId: ev.startId });
      break;
    }
    case 'tool': {
      const imgs = ev.images;
      // 内存泄漏修(2026-11-04):新图落地时剥同 turn 更早 steps 的 images。
      // computer-use 高频截图路径每张数百 KB~1MB,renderer 三窗口 + main 各持一份,
      // 长会话线性膨胀(renderer RSS 峰值 744M)。与 FOLD_KEEP_RECENT_IMAGES=1 的
      // 用户定调一致:只保最新 1 张可见,旧图 UI 显示为占位文本(需要时重截)。
      // 注意:main 侧 applyAndPersist 也走这里 — 内存态同步瘦身,saveTurn 本就不存图。
      if (imgs?.length) {
        const cur = [...t.steps].reverse().find((s) => s.pending && s.startId === ev.startId);
        const curId = cur?.id;
        for (const s of t.steps) {
          if (s.images?.length && s.id !== curId) s.images = undefined;
        }
      }
      // 有 startId → 找到对应 pending 卡原位补全(保持卡片位置 = 执行发起顺序)
      if (ev.startId) {
        const pending = [...t.steps].reverse().find((s) => s.pending && s.startId === ev.startId);
        if (pending) {
          pending.name = ev.name;
          pending.args = ev.args;
          pending.result = ev.result;
          pending.durationMs = ev.durationMs;
          pending.pending = false;
          if (ev.outcome) pending.outcome = ev.outcome; // 埋点透传(旧引擎无 → 保持 undefined)
          if (ev.errorKind) pending.errorKind = ev.errorKind;
          if (ev.errorSummary) pending.errorSummary = ev.errorSummary;
          if (imgs?.length) pending.images = imgs;
          break;
        }
      }
      // 无 startId(CLI 引擎/子任务转发)或配对失败 → 追加(旧行为)
      t.steps.push({ id: rid(), name: ev.name, args: ev.args, result: ev.result, ts: Date.now(), durationMs: ev.durationMs, outcome: ev.outcome, errorKind: ev.errorKind, errorSummary: ev.errorSummary, images: imgs });
      break;
    }
    case 'cost':
      conv.cost += ev.usd;
      conv.tokens += ev.tokens;
      conv.tokensIn = (conv.tokensIn ?? 0) + (ev.tokensIn ?? 0);
      conv.tokensOut = (conv.tokensOut ?? 0) + (ev.tokensOut ?? 0);
      t.costUSD += ev.usd;
      // Prefer the real in/out split carried on the event (Direct + Codex usage path). Engines
      // that only know the sum (Claude, which reports cost but no per-turn tokens) leave both 0.
      // 拆分字段存在就累加(多模型调用逐次上报);只有总数的引擎(旧 MCP/子进程)拆分为 0,
      // 不再把总数硬塞进 tokensIn —— 那会让"输入"虚高、"输出"恒为 0。
      t.tokensIn += ev.tokensIn ?? 0;
      t.tokensOut += ev.tokensOut ?? 0;
      // 缓存拆分逐次累加(与 tokensIn 同口径;缺省引擎为 undefined,不污染)。
      if (ev.cacheRead) t.cacheRead = (t.cacheRead ?? 0) + ev.cacheRead;
      if (ev.cacheCreation) t.cacheCreation = (t.cacheCreation ?? 0) + ev.cacheCreation;
      break;
    case 'status':
      conv.statusNote = ev.text;
      break;
    case 'legis/compile':
      // 立法编译结果:更新 statusNote 短暂可见,不改 conv 状态(编译失败已由 V4 发 status 兜底)。
      conv.statusNote = ev.degraded
        ? `📜 立法失败 → 退化 std(${ev.reason ?? '未知原因'})`
        : `📜 立法完成 — ${ev.nodes} 节点/${ev.edges} 边(${Math.round(ev.durationMs / 100) / 10}s)`;
      break;
    case 'context':
      // 压缩事件:在 statusNote 里显示(可视化提示)。UI 可额外渲染进度条。
      // P2-1: 压缩失败回退不再静默 —— 常驻提示(compactWarning)直到下次成功压缩或用户关闭;
      // 成功压缩时清除旧失败提示。
      if (ev.action === 'compacted' && ev.fallback) {
        const reason = ev.reason || '未知原因';
        conv.statusNote = `⚠️ 上下文压缩失败(${reason}),已跳过摘要仅保留最近消息 ${ev.beforeTokens} → ${ev.afterTokens} tokens`;
        conv.compactWarning = { reason, at: Date.now() };
      } else {
        if (ev.action === 'compacted') conv.compactWarning = null;
        conv.statusNote = ev.action === 'compacted'
          ? `已自动压缩 ${ev.beforeTokens} → ${ev.afterTokens} tokens(早期对话摘要${ev.model ? ` · ${ev.model}${ev.modelFallback ? '(回退)' : ''}` : ''})`
          : `上下文过长,已裁剪 ${ev.beforeTokens} → ${ev.afterTokens} tokens`;
      }
      break;
    case 'context/injected':
      // OPT-1: 注入计量只进事件流/OTLP,不改 UI 状态(statusNote/traj 不动)
      break;
    case 'context/ledger':
      // OPT-11: 上下文账单只进事件流/OTLP,不改 UI 状态
      break;
    case 'subagent':
      // OPT-14: 子代理结算只进事件流/OTLP,不改 UI 状态
      break;
    case 'sessionStarted':
      conv.engineSessionId = ev.id;
      break;
    case 'traj': {
      // 多次 runAgentLoop(v2 planner/executor/replan)各自快照 → 拼接保留全程轨迹。
      // 总量护栏:实测 977 个 turn 的 traj 占 83MB,长任务多轮快照拼接会滚雪球。
      // 超限保留「最早的 system/context + 最新的全部」——透视价值集中在新轨迹。
      // 修 2026-10-20 卡顿(心跳停摆 15 份样本):原实现每轮 API 调用都
      // [...(t.traj??[]), ...ev.records] 全量复制 200 条×16K(单 turn 实测 272KB traj/
      // 1.4MB turn JSON),主进程+renderer 每事件各跑一遍,renderer 心跳被堵到 30s+。
      // 改 O(1) 原地 push + 滑窗:预算内直接 push;超限一次性 shift 到窗口,不再整份复制。
      if (!t.traj) t.traj = [];
      for (const r of ev.records) t.traj.push(r);
      const overflow = t.traj.length - TRAJ_MAX_RECORDS;
      if (overflow > 0) t.traj.splice(4, overflow); // 保留最早 4 条锚点,挤掉锚点后最旧一批
      break;
    }
    case 'todo':
      // 任务清单整表替换(DSH 语义):挂在当前 turn 上,随 turn 持久化 + 增量渲染
      t.todos = ev.todos;
      break;
    case 'workflow':
      // 工作流状态整表替换(与 todo 同语义):流式实时驱动聊天流内嵌卡 + 随 turn 持久化
      t.workflow = ev.state;
      break;
    case 'done':
    case 'error': {
      conv.statusNote = null;
      // 残留的 pending 卡(出错/取消导致工具没跑到完成)→ 标中断,不再转圈
      for (const s of t.steps) {
        if (s.pending) { s.pending = false; s.interrupted = true; }
      }
      if (ev.type === 'done') {
        // deep 任务已交接后台 Job 的 turn 不算终态:后续 job 事件还会折进本 turn,
        // turn 保持未完(pill 灰点),conv 回到 running — 直至 appendJobResult 补真正的终局。
        const handedOff = ev.handoff === true;
        t.done = handedOff ? false : true;
        t.handoffPending = handedOff || undefined;
        conv.status = handedOff ? 'running' : 'ready';
      } else {
        t.error = ev.message;
        t.errorKind = ev.kind; // 2026-09:失败分类透传(renderer 区分 maxTurns 可续跑等)
        t.done = true;
        conv.status = 'ready'; // one failed turn doesn't lock the whole conversation
      }
      break;
    }
  }
}

// ── Arena worktree 隔离(P0-5)──
export interface ArenaWorktreeEntry {
  /** 引擎在该 worktree 里的工作目录(源 cwd 是仓库子目录时保留相对路径) */
  cwd: string;
  /** worktree 根目录(git worktree add 的目标) */
  path: string;
}
export interface ArenaStartRunResult {
  runId: string;
  isolated: boolean;
  baseSha?: string;
  repoRoot?: string;
  reason?: string;
  engines: Record<string, ArenaWorktreeEntry>;
}
export interface ArenaFileDiff {
  path: string;
  added: number;
  deleted: number;
  binary?: boolean;
}
export interface ArenaEngineDiff {
  engine: string;
  files: ArenaFileDiff[];
  fileCount: number;
  added: number;
  deleted: number;
  error?: string;
}
export interface ArenaRunDiffResult {
  ok: boolean;
  runId: string;
  baseSha?: string;
  engines: Record<string, ArenaEngineDiff>;
  error?: string;
}
export interface ArenaMergeResult {
  ok: boolean;
  engine: string;
  files: number;
  error?: string;
  output?: string;
}
