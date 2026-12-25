// P1-4:自动标题建议(不静默覆盖用户命名)。
//
// 首轮 done 后(以及每 6 轮)后台调 summarize 路由,输入「当前标题 + 首条 prompt + 最近 3 轮摘要」,
// 让便宜模型输出 ≤12 字短标题,写进 conv.suggestedTitle(不改 customTitle),由用户一键采纳/忽略。
// 手动 rename() 后永不再建议;同一会话最多调用 2 次(成本控制);失败静默。
import type { ChatMsg } from '../shared/types';
import { supervisorComplete } from './glm';
import { resolveModelRoute } from './model-router';
import { getSettings } from './settings';

export const MAX_TITLE_ATTEMPTS = 2;
export const SUGGEST_EVERY_TURNS = 6;
export const TITLE_MAX_CHARS = 12;

export interface TitleSource {
  customTitle?: string | null;
  firstPrompt?: string;
  turns?: Array<{ prompt?: string; answer?: string; done?: boolean }>;
}

/** 归一化模型输出:取首条非空行、去编号/引号/书名号/「标题:」前缀/尾部标点,截到 maxChars 字 */
export function normalizeTitleSuggestion(raw: string, maxChars = TITLE_MAX_CHARS): string {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  s = s.replace(/^[-*•\d.)、]+\s*/, '');
  s = s.replace(/^(标题|title)\s*[:：]\s*/i, '');
  s = s.replace(/[。.!！?？,，;；:：]+$/g, '').trim();
  s = s.replace(/^["'`“”‘’《》【】\[\]()（）]+|["'`“”‘’《》【】\[\]()（）]+$/g, '').trim();
  s = s.replace(/[。.!！?？,，;；:：]+$/g, '').trim();
  s = s.replace(/\s+/g, ' ');
  const chars = Array.from(s);
  if (chars.length > maxChars) s = chars.slice(0, maxChars).join('').trim();
  return s;
}

/** 是否该为这个会话生成标题建议:未手动命名、未超次数、首轮或每 6 轮一次 */
export function shouldSuggestTitle(conv: TitleSource, attempts: number): boolean {
  if (conv.customTitle) return false; // 手动 rename 后永不再建议
  if (attempts >= MAX_TITLE_ATTEMPTS) return false;
  const turns = conv.turns ?? [];
  const n = turns.length;
  if (n < 1) return false;
  if (n === 1) return attempts === 0;
  return n % SUGGEST_EVERY_TURNS === 0;
}

/** 构造标题生成消息:只带元数据摘要(答案截断 300 字),成本可控 */
export function buildTitleMessages(conv: TitleSource): ChatMsg[] {
  const first = (conv.firstPrompt || conv.turns?.[0]?.prompt || '').trim().slice(0, 300);
  const recent = (conv.turns ?? []).slice(-3).map((t, i) => {
    const p = (t.prompt ?? '').replace(/\s+/g, ' ').slice(0, 200);
    const a = (t.answer ?? '').replace(/\s+/g, ' ').slice(0, 300);
    return `第${i + 1}轮: 用户="${p}" / 助手="${a}"`;
  }).join('\n');
  const current = conv.customTitle || first;
  return [
    {
      role: 'system',
      content: '你是会话标题生成器。根据对话内容生成一个简洁、准确、便于在侧栏辨认的标题。要求:中文不超过12个字(英文不超过6个单词);不要引号、书名号、编号或解释;只输出标题本身。',
    },
    {
      role: 'user',
      content: `当前标题(或首条消息截断): ${current}\n最近对话摘要:\n${recent || first}\n\n请只输出不超过12个字的标题:`,
    },
  ];
}

/** 调 summarize 路由生成标题建议;任何失败返回 null(静默) */
export async function suggestTitleFor(conv: TitleSource): Promise<string | null> {
  try {
    const settings = getSettings();
    const route = resolveModelRoute({ capability: 'summarize', settings, baseModel: settings.model });
    const comp = await supervisorComplete(
      buildTitleMessages(conv),
      route.profileId ?? null,
      AbortSignal.timeout(8000),
      route.model || undefined,
    );
    const title = normalizeTitleSuggestion(comp.content);
    if (!title) return null;
    // 与当前默认标题相同 → 没必要建议
    const fallback = (conv.firstPrompt || conv.turns?.[0]?.prompt || '').trim();
    if (fallback && title === fallback.slice(0, Array.from(title).length)) return null;
    return title;
  } catch {
    return null;
  }
}
