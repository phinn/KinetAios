// P1-4:自动标题建议。覆盖:输出归一化(去引号/前缀/标点、截 12 字)、触发条件
// (首轮/每 6 轮、手动命名后不再建议、同会话最多 2 次)、prompt 构造(截断控成本)、
// suggested_title 落库读写(不覆盖 customTitle)。
import { assert, test, run } from './harness';
import {
  normalizeTitleSuggestion,
  shouldSuggestTitle,
  buildTitleMessages,
  MAX_TITLE_ATTEMPTS,
  TITLE_MAX_CHARS,
} from '../../src/main/title-suggest';
import * as store from '../../src/main/store';
import type { Conversation } from '../../src/shared/types';

store.initStore();

test('归一化:去编号/「标题:」前缀/引号书名号/尾部标点,空白折叠', () => {
  assert.equal(normalizeTitleSuggestion('修复登录超时问题'), '修复登录超时问题');
  assert.equal(normalizeTitleSuggestion('标题: “修复登录超时问题”。'), '修复登录超时问题');
  assert.equal(normalizeTitleSuggestion('1. 《部署脚本重构》'), '部署脚本重构');
  assert.equal(normalizeTitleSuggestion('- **修复  登录**'), '**修复 登录**'); // 去列表编号 + 空白折叠
  assert.equal(normalizeTitleSuggestion('Title: Deploy'), 'Deploy');
  assert.equal(normalizeTitleSuggestion('Title: Deploy Pipeline'), 'Deploy Pipel', '英文也按 12 字符上限截断');
  assert.equal(normalizeTitleSuggestion(''), '');
  assert.equal(normalizeTitleSuggestion('第一行\n第二行解释'), '第一行', '只取第一行非空文本');
});

test('归一化:超过 12 字截断(中文按字符计)', () => {
  const long = '这是一个非常非常非常长的会话标题需要被截断';
  const out = normalizeTitleSuggestion(long);
  assert.equal(Array.from(out).length, TITLE_MAX_CHARS);
  assert.equal(out, Array.from(long).slice(0, 12).join(''));
  assert.equal(normalizeTitleSuggestion(long, 6), Array.from(long).slice(0, 6).join(''));
});

test('触发条件:未手动命名 + 首轮一次 + 每 6 轮一次 + 最多 2 次', () => {
  const mk = (n: number, customTitle: string | null = null) => ({
    customTitle,
    firstPrompt: '帮我看看',
    turns: Array.from({ length: n }, (_, i) => ({ prompt: `p${i}`, answer: `a${i}`, done: true })),
  });
  assert.equal(shouldSuggestTitle(mk(0), 0), false, '没有轮次不建议');
  assert.equal(shouldSuggestTitle(mk(1), 0), true, '首轮 done 后建议');
  assert.equal(shouldSuggestTitle(mk(1), 1), false, '首轮只试一次');
  assert.equal(shouldSuggestTitle(mk(2), 0), false, '非首轮/非 6 的倍数不建议');
  assert.equal(shouldSuggestTitle(mk(6), 1), true, '第 6 轮可再建议一次');
  assert.equal(shouldSuggestTitle(mk(6), 2), false, '达到 2 次上限不再建议');
  assert.equal(shouldSuggestTitle(mk(12), 2), false);
  assert.equal(shouldSuggestTitle(mk(1, '我命名的标题'), 0), false, '手动命名后永不再建议');
  assert.equal(MAX_TITLE_ATTEMPTS, 2);
});

test('prompt 构造:带首条 prompt + 最近 3 轮摘要且截断(成本可控,不泄漏长正文)', () => {
  const longAnswer = 'x'.repeat(5000);
  const msgs = buildTitleMessages({
    firstPrompt: '帮我重构部署脚本',
    turns: [
      { prompt: '第1轮问题', answer: '第1轮回答' },
      { prompt: '第2轮问题', answer: longAnswer },
      { prompt: '第3轮问题', answer: '第3轮回答' },
      { prompt: '第4轮问题', answer: '第4轮回答' },
    ],
  });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]!.role, 'system');
  assert.match(String(msgs[0]!.content), /不超过12个字/);
  const user = String(msgs[1]!.content);
  assert.match(user, /帮我重构部署脚本/);
  assert.ok(!user.includes('第1轮问题'), '只取最近 3 轮');
  assert.ok(user.includes('第4轮问题') && user.includes('第2轮问题'));
  assert.ok(!user.includes('x'.repeat(400)), '长答案被截断(不把 5000 字喂给模型)');
});

test('持久化:suggested_title 读写往返,不改 custom_title', () => {
  const conv = {
    id: 'conv-title-1', engine: 'direct', cwd: '/tmp', createdAt: 1, customTitle: null,
    engineSessionId: null, model: 'glm-5.2', suggestedTitle: '部署脚本重构', turns: [],
  } as unknown as Conversation;
  store.saveConversation(conv);
  const loaded = store.loadConversations().find((c) => c.id === 'conv-title-1');
  assert.ok(loaded, '应能读回会话');
  assert.equal(loaded!.customTitle, null, '建议不写入 customTitle');
  assert.equal(loaded!.suggestedTitle, '部署脚本重构');

  // 采纳:customTitle 落为建议值,suggestedTitle 清空
  loaded!.customTitle = '部署脚本重构';
  loaded!.suggestedTitle = null;
  store.updateConversationMeta(loaded!);
  const again = store.loadConversations().find((c) => c.id === 'conv-title-1')!;
  assert.equal(again.customTitle, '部署脚本重构');
  assert.equal(again.suggestedTitle, null);
});

void run();
