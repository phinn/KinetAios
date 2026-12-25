// OPT-14: 子代理预算 —— dispatch_agent / team 成员默认(20 轮 / 20 万 token / $1)封顶。
// 背景:此前子代理不传 maxTurns → 跟主 agent 一样吃用户全局设置(0 = 无限),只靠 8 分钟超时兜底;
// 8 分钟里无限轮 ReAct 既烧钱又不可见(工具事件只透传一行 [子任务] xxx,没有独立 span/指标)。
// 现在:① 轮数显式封顶 ② 从 cost 事件累计 token/$ ,超限即 abort ③ 结束后发 subagent 事件(OTLP span+指标)。
// 纯函数 + 注入回调,零 electron / AgentLoop 依赖,便于单测。
import type { AgentEvent, AppSettings } from '../shared/types';

export const SUBAGENT_DEFAULT_MAX_TURNS = 20;
export const SUBAGENT_DEFAULT_MAX_TOKENS = 200_000;
export const SUBAGENT_DEFAULT_MAX_COST_USD = 1.0;

export interface SubagentLimits {
  /** 最大轮数;0 = 不设限 */
  maxTurns: number;
  /** 最大累计 token;0 = 不设限 */
  maxTokens: number;
  /** 最大累计成本 USD;0 = 不设限 */
  maxCostUSD: number;
}

type LimitSettings = Pick<AppSettings, 'subAgentMaxTurns' | 'subAgentMaxTokens' | 'subAgentMaxCostUSD'>;

/** 配置语义:省略/0 → 默认值;正数 → 显式上限;负数 → 不设限(0)。 */
function pick(v: number | undefined, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return def;
  return n < 0 ? 0 : n;
}

export function resolveSubagentLimits(settings?: LimitSettings | null): SubagentLimits {
  const s = settings ?? ({} as LimitSettings);
  return {
    maxTurns: Math.floor(pick(s.subAgentMaxTurns, SUBAGENT_DEFAULT_MAX_TURNS)),
    maxTokens: Math.floor(pick(s.subAgentMaxTokens, SUBAGENT_DEFAULT_MAX_TOKENS)),
    maxCostUSD: pick(s.subAgentMaxCostUSD, SUBAGENT_DEFAULT_MAX_COST_USD),
  };
}

/** 传给 runAgentLoop 的 maxTurns(0 = 不设限 → Infinity,让 AgentLoop 不再读全局设置里的 0=无限) */
export function subagentMaxTurnsOpt(limits: SubagentLimits): number {
  return limits.maxTurns > 0 ? limits.maxTurns : Infinity;
}

export interface SubagentUsage {
  /** LLM 调用次数(按 cost 事件计;0 token 的本地模型/测试桩可能少于真实调用数) */
  llmCalls: number;
  tokens: number;
  costUSD: number;
  toolCalls: number;
}

export interface SubagentGuard {
  /** 把子代理的每个事件喂进来记账;超限时触发 onExceeded(仅一次) */
  observe(e: AgentEvent): void;
  usage(): SubagentUsage;
  /** 超限原因(未超限 = null) */
  exceeded(): string | null;
}

export function createSubagentGuard(limits: SubagentLimits, onExceeded: () => void): SubagentGuard {
  const u: SubagentUsage = { llmCalls: 0, tokens: 0, costUSD: 0, toolCalls: 0 };
  let reason: string | null = null;
  const check = (): void => {
    if (reason) return;
    if (limits.maxCostUSD > 0 && u.costUSD > limits.maxCostUSD) {
      reason = `成本 $${u.costUSD.toFixed(3)} 超过上限 $${limits.maxCostUSD}`;
    } else if (limits.maxTokens > 0 && u.tokens > limits.maxTokens) {
      reason = `tokens ${u.tokens.toLocaleString()} 超过上限 ${limits.maxTokens.toLocaleString()}`;
    }
    if (reason) onExceeded();
  };
  return {
    observe(e: AgentEvent): void {
      if (e.type === 'cost') {
        u.llmCalls++;
        const usd = Number(e.usd);
        if (Number.isFinite(usd) && usd > 0) u.costUSD += usd;
        const tk = Number(e.tokens);
        if (Number.isFinite(tk) && tk > 0) u.tokens += tk;
        check();
      } else if (e.type === 'tool') {
        u.toolCalls++;
      }
    },
    usage: () => ({ ...u }),
    exceeded: () => reason,
  };
}
