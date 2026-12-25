// team-review — 评审打回循环(团队进化 4)。
// 解决的问题:代码评审阶段 reviewer 即使输出 CHANGES_REQUESTED,此前也只是"一条回答"——没人会去改。
// 现在:阶段可声明 review 配置(authors / reviewers / maxRounds):
//   reviewer 输出 `VERDICT: CHANGES_REQUESTED` → 把评审意见回灌给 authors 修订 → reviewers 复审,
//   最多 maxRounds 轮(默认 1,上限 3);作者修订后复审 PASS → 通过;轮次用尽仍未通过 → 阶段标 failed(评审未通过)。
// 纯函数(verdict 解析/决策/prompt 组装),便于无 LLM 单测;执行在 workflow-job.ts / tools.ts 两个编排器里。

export type ReviewVerdict = 'pass' | 'changes' | null;

export interface StageReview {
  /** 被打回后需要修订的成员名(原作者) */
  authors: string[];
  /** 评审成员名;省略 = 本阶段全部成员(其中输出 VERDICT 的) */
  reviewers?: string[];
  /** 最多打回(修订+复审)轮数,默认 1,上限 3;0 = 关闭打回 */
  maxRounds?: number;
}

export const MAX_REVIEW_ROUNDS = 3;
export const DEFAULT_REVIEW_ROUNDS = 1;

/**
 * 解析评审回答里的结构化 verdict:
 * `VERDICT: PASS` / `VERDICT: CHANGES_REQUESTED`(兼容 markdown 粗体、全角冒号、FAIL/REJECT/APPROVED 变体)。
 * 取第一处匹配;没有 verdict 行 → null(不阻断)。
 */
export function parseVerdict(answer: string): ReviewVerdict {
  const text = String(answer ?? '');
  const m = text.match(/\*{0,2}VERDICT\*{0,2}\s*[:：]\s*\*{0,2}\s*(CHANGES[_ \-]+REQUESTED|PASS|FAIL|REJECT(?:ED)?|APPROVE(?:D)?)/i);
  if (!m) return null;
  const v = (m[1] ?? '').toUpperCase();
  if (v === 'PASS' || v.startsWith('APPROVE')) return 'pass';
  return 'changes';
}

export interface NormalizedReview {
  authors: string[];
  reviewers: string[];
  maxRounds: number;
}

/**
 * 规范化阶段评审配置:过滤空名/去重;reviewers 省略 → 取阶段成员;maxRounds clamp 到 [0, MAX_REVIEW_ROUNDS]。
 * 无配置 / 无作者 / maxRounds=0 → null(不打回)。
 */
export function normalizeReview(review: StageReview | undefined | null, stageMemberNames: string[]): NormalizedReview | null {
  if (!review) return null;
  const authors = [...new Set((review.authors ?? []).map((s) => String(s ?? '').trim()).filter(Boolean))];
  if (!authors.length) return null;
  const reviewers = review.reviewers?.length
    ? [...new Set(review.reviewers.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [...new Set(stageMemberNames.map((s) => String(s ?? '').trim()).filter(Boolean))];
  const raw = review.maxRounds === undefined ? DEFAULT_REVIEW_ROUNDS : Math.floor(Number(review.maxRounds));
  const maxRounds = Math.max(0, Math.min(MAX_REVIEW_ROUNDS, Number.isFinite(raw) ? raw : DEFAULT_REVIEW_ROUNDS));
  if (maxRounds === 0) return null;
  return { authors, reviewers, maxRounds };
}

export interface ReviewVerdicts {
  pass: string[];
  /** 判 CHANGES_REQUESTED 的评审(带意见正文) */
  changes: Array<{ reviewer: string; body: string }>;
  noVerdict: string[];
}

/** 收集评审成员的 verdict(按 reviewers 顺序;缺回答视为无 verdict)。 */
export function collectReviewVerdicts(reviewers: string[], getAnswer: (name: string) => string | undefined): ReviewVerdicts {
  const out: ReviewVerdicts = { pass: [], changes: [], noVerdict: [] };
  for (const r of reviewers) {
    const body = getAnswer(r) ?? '';
    const v = parseVerdict(body);
    if (v === 'pass') out.pass.push(r);
    else if (v === 'changes') out.changes.push({ reviewer: r, body: body.trim() || '(评审未给出正文)' });
    else out.noVerdict.push(r);
  }
  return out;
}

/**
 * 打回决策:
 * - 没有 CHANGES_REQUESTED → 'pass'(含无 verdict:视为不阻断)
 * - 还有修订轮次可用(revisedRounds < maxRounds)→ 'revise'
 * - 轮次用尽仍未通过 → 'exhausted'
 */
export function reviewDecision(args: {
  changes: Array<{ reviewer: string; body: string }>;
  revisedRounds: number;
  maxRounds: number;
}): 'pass' | 'revise' | 'exhausted' {
  if (!args.changes.length) return 'pass';
  return args.revisedRounds < args.maxRounds ? 'revise' : 'exhausted';
}

/** 作者修订 prompt:把评审意见回灌给原作者。 */
export function buildRevisionPrompt(args: { round: number; comments: Array<{ reviewer: string; body: string }> }): string {
  const comments = args.comments.map((c) => `### 评审意见(from ${c.reviewer})\n${c.body}`).join('\n\n');
  return (
    `# 评审打回 · 第 ${args.round} 轮修订\n` +
    `上一轮评审给出了 CHANGES_REQUESTED。请只针对下列问题修订你的产出(已通过的部分保持不动):\n\n${comments}\n\n` +
    `修订完成后请简述改了什么、还遗留什么。`
  );
}

/** 复审 prompt:作者修订后让 reviewer 重新给 verdict。 */
export function buildReReviewPrompt(args: { round: number; revised: Array<{ name: string; answer: string }> }): string {
  const revised = args.revised.map((r) => `### ${r.name} 的修订说明\n${r.answer || '(未给出说明)'}`).join('\n\n');
  return (
    `# 复审 · 第 ${args.round} 轮\n` +
    `作者已按你的评审意见修订。请核验修订是否解决了你提出的问题(可读文件/看 diff 验证),` +
    `然后再次按交付物格式输出:第一行 \`VERDICT: PASS\` 或 \`VERDICT: CHANGES_REQUESTED\`,随后给出说明。\n\n` +
    `${revised}`
  );
}
