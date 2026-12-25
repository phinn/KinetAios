// OPT-11: 上下文账单 —— 每次请求前把「模型窗口被谁占了」拆开计量。
// 对标 codex #70406(rendered payload sizes by section),按**实际发送**的视图分组:
//   system     系统提示词(role=system)
//   tools      工具 schema(全部激活工具,由调用方用 estimateToolTokens 算好传入)
//   memory     长期记忆注入块(_memory 标记的消息)
//   summaries  压缩摘要([早期对话摘要] 开头)
//   toolResults 工具结果(role=tool)
//   history    其余对话(user/assistant/其他)
// 只报 token 估算与分节名,绝不报正文 —— 与 OTLP 隐私铁律一致。
// 纯函数 + 注入 tokensOf,零 electron / AgentLoop 依赖,便于单测。
import type { ChatMsg, ContextLedgerSection, ContextLedgerSectionKey } from '../shared/types';

/** 固定输出顺序(system → tools → … → history):dashboard / 测试按此顺序断言稳定 */
export const CONTEXT_LEDGER_KEYS: readonly ContextLedgerSectionKey[] = [
  'system', 'tools', 'memory', 'summaries', 'toolResults', 'history',
];

/** 与 AgentLoop 的压缩摘要前缀保持一致(compactHistory 生成的摘要消息) */
export const COMPACT_SUMMARY_PREFIX = '[早期对话摘要]';

/** 单条消息归到哪一节。memory 最先判:记忆块是 user 角色但带 _memory 标记,不是普通对话。 */
export function classifyContextMessage(m: Pick<ChatMsg, 'role' | 'content'> & { _memory?: boolean }): Exclude<ContextLedgerSectionKey, 'tools'> {
  if (m._memory) return 'memory';
  if (m.role === 'system') return 'system';
  if (m.role === 'tool') return 'toolResults';
  if (typeof m.content === 'string' && m.content.startsWith(COMPACT_SUMMARY_PREFIX)) return 'summaries';
  return 'history';
}

export interface ContextLedgerInput {
  /** 本次请求真实发送的消息视图(折叠/裁剪后的 view) */
  messages: ReadonlyArray<ChatMsg>;
  /** 全部激活工具的 schema 估算 token(estimateToolTokens) */
  toolsTokens: number;
  /** 用引擎同一套估算器计数(AgentLoop 里传 estTokenCount(msgs, proto)) */
  tokensOf: (msgs: ChatMsg[]) => number;
  /** 模型上下文窗口;0/未传 = 不计算利用率 */
  windowTokens?: number;
}

export interface ContextLedger {
  sections: ContextLedgerSection[];
  totalTokens: number;
  windowTokens: number;
  /** 估算占用 / 窗口(0~1+,保留 4 位小数);窗口未知时为 0 */
  usage: number;
}

export function buildContextLedger(input: ContextLedgerInput): ContextLedger {
  const buckets = new Map<ContextLedgerSectionKey, ChatMsg[]>();
  for (const k of CONTEXT_LEDGER_KEYS) buckets.set(k, []);
  for (const m of input.messages) buckets.get(classifyContextMessage(m))!.push(m);
  const sections: ContextLedgerSection[] = CONTEXT_LEDGER_KEYS.map((key) => {
    const raw = key === 'tools' ? Number(input.toolsTokens) || 0 : Number(input.tokensOf(buckets.get(key)!)) || 0;
    return { key, tokens: Math.max(0, Math.round(raw)) };
  });
  const totalTokens = sections.reduce((n, s) => n + s.tokens, 0);
  const windowTokens = Math.max(0, Math.round(Number(input.windowTokens) || 0));
  const usage = windowTokens > 0 ? Math.round((totalTokens / windowTokens) * 10000) / 10000 : 0;
  return { sections, totalTokens, windowTokens, usage };
}
