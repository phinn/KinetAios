// 团队进化 4:编排闭环 —— 评审打回循环 / 轮次用尽阶段 failed / 团队级预算早停 / 交付物统一落盘 / 团队执行摘要 / 团队卡字段。
// 钉八件事:①verdict 解析与打回决策(normalize/collect/decision/prompt)②模板 plan 携带 review 配置(预算裁剪保留/过滤)
// ③workflow_run 端到端:CHANGES_REQUESTED → 作者修订 → 复审 PASS,阶段通过且展示修订稿、统计打回轮次、交付物落盘
// ④无 verdict 不阻断 ⑤打回轮次用尽 → 阶段 failed ⑥团队预算耗尽 → 停止后续阶段(stoppedReason + 成员拒绝执行)
// ⑦validateStages 对 review 的校验 ⑧collectTeamDeliverables 落盘 / formatDeliverablesSummary / buildWorkflowSummaryText。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-review-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import * as store from '../../src/main/store';
import { builtinTools } from '../../src/main/tools';
import {
  parseVerdict, normalizeReview, collectReviewVerdicts, reviewDecision,
  buildRevisionPrompt, buildReReviewPrompt, MAX_REVIEW_ROUNDS, DEFAULT_REVIEW_ROUNDS,
} from '../../src/main/team-review';
import { getPlaybook, planTeamAssembly, DEFAULT_TEAM_BUDGET } from '../../src/main/team-playbooks';
import {
  registerTeamMeta, getTeamMeta, getTeamStats, addTeamMemberUsage, addTeamReviewRound,
  teamBudgetStopReason, markTeamStopped, closeTeamMeta, resetTeamMetaForTest,
} from '../../src/main/team-meta';
import { validateStages, buildWorkflowSummaryText } from '../../src/main/workflow-job';
import { ensureBoard } from '../../src/main/blackboard';
import {
  collectTeamDeliverables, formatDeliverablesSummary, deliverablesDir, teamDeliverableSlug,
} from '../../src/main/team-deliverables';
import { depositToBoard, runMember } from '../../src/main/teams';
import type { AgentEvent, ConfigSnapshot, WorkflowState } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { TeamMember } from '../../src/main/store';

store.initStore();

// ── 测试夹具:assemble_team 建团队 + 假 teamRun(模拟 runMember 的副作用:团队记账 + 黑板沉淀) ──
async function assemble(convId: string, budget?: { maxUsd?: number }): Promise<string> {
  const t = builtinTools().find((x) => x.name === 'assemble_team')!;
  const ctx = { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-rv-proj-')), confirm: async () => true, convId };
  const raw = await t.run({ goal: '把登录模块改成支持 SSO', template: 'dev', ...(budget ? { budget } : {}) }, ctx as never);
  return (JSON.parse(raw) as { team_id: string }).team_id;
}

type TeamRunFn = (a: { teamId: string; memberNames: string[]; message: string }) => Promise<{ text: string; answers: Map<string, string> }>;

function makeTeamCtx(cwd: string, script: (names: string[], message: string, callIndex: number) => Record<string, string>, usageUsd = 0.01) {
  const calls: Array<{ names: string[]; message: string }> = [];
  const events: AgentEvent[] = [];
  const teamRun: TeamRunFn = async ({ teamId, memberNames, message }) => {
    calls.push({ names: memberNames, message });
    const rec = script(memberNames, message, calls.length - 1);
    const answers = new Map<string, string>();
    for (const n of memberNames) if (rec[n] !== undefined) answers.set(n, rec[n]!);
    // 与真实 teamRun(runMember)一致的副作用:团队成本累加 + 成功回答沉淀黑板 artifact
    addTeamMemberUsage(teamId, { usd: usageUsd, tokens: 100 });
    for (const [n, a] of answers) depositToBoard({ teamId, from: n, role: n, answer: a });
    return { text: 'joined', answers };
  };
  const ctx = { cwd, confirm: async () => true, convId: 'c-wf', emit: (e: AgentEvent) => { events.push(e); }, teamRun };
  const lastWorkflow = (): WorkflowState => {
    const wf = events.filter((e) => e.type === 'workflow');
    assert.ok(wf.length > 0, '应至少发出一次 workflow 状态事件');
    return (wf[wf.length - 1] as { type: 'workflow'; state: WorkflowState }).state;
  };
  return { ctx, calls, events, lastWorkflow };
}

test('parseVerdict:VERDICT 变体(markdown 粗体/全角冒号/FAIL/REJECT/APPROVED),无 verdict → null,取第一处', () => {
  assert.equal(parseVerdict('VERDICT: PASS\n看起来没问题'), 'pass');
  assert.equal(parseVerdict('**VERDICT:** CHANGES_REQUESTED\n缺少单测'), 'changes');
  assert.equal(parseVerdict('verdict：changes requested'), 'changes');
  assert.equal(parseVerdict('VERDICT: FAIL'), 'changes');
  assert.equal(parseVerdict('VERDICT: REJECTED'), 'changes');
  assert.equal(parseVerdict('VERDICT: APPROVED'), 'pass');
  assert.equal(parseVerdict('结论:很好,没有结构化判定'), null);
  assert.equal(parseVerdict(''), null);
  assert.equal(parseVerdict('VERDICT: PASS 先前已通过\nVERDICT: CHANGES_REQUESTED 后又反悔'), 'pass', '取第一处');
});

test('normalizeReview / collectReviewVerdicts / reviewDecision / prompt 组装', () => {
  assert.equal(normalizeReview(undefined, ['a', 'b']), null);
  assert.equal(normalizeReview({ authors: [] }, ['a']), null, '无作者不打回');
  assert.equal(normalizeReview({ authors: ['a'], maxRounds: 0 }, ['a']), null, 'maxRounds=0 关闭打回');
  assert.equal(normalizeReview({ authors: ['a'], maxRounds: -5 }, ['a']), null, '负数 clamp 到 0');
  const d = normalizeReview({ authors: ['a', 'a', ' ', 'b'] }, ['a', 'b', 'c'])!;
  assert.deepEqual(d.authors, ['a', 'b'], 'authors 去重去空');
  assert.deepEqual(d.reviewers, ['a', 'b', 'c'], 'reviewers 省略 = 阶段成员');
  assert.equal(d.maxRounds, DEFAULT_REVIEW_ROUNDS);
  assert.equal(normalizeReview({ authors: ['a'], maxRounds: 99 }, ['a'])!.maxRounds, MAX_REVIEW_ROUNDS, '上限 clamp');
  assert.deepEqual(normalizeReview({ authors: ['a'], reviewers: ['r', 'r'] }, ['a', 'r'])!.reviewers, ['r']);

  const answers: Record<string, string> = {
    r1: 'VERDICT: PASS\nok',
    r2: 'VERDICT: CHANGES_REQUESTED\n请补单测',
    r3: '没有 verdict',
  };
  const v = collectReviewVerdicts(['r1', 'r2', 'r3', 'missing'], (n) => answers[n]);
  assert.deepEqual(v.pass, ['r1']);
  assert.deepEqual(v.changes.map((c) => c.reviewer), ['r2']);
  assert.ok(v.changes[0]!.body.includes('请补单测'));
  assert.deepEqual(v.noVerdict, ['r3', 'missing']);

  assert.equal(reviewDecision({ changes: [], revisedRounds: 0, maxRounds: 1 }), 'pass');
  assert.equal(reviewDecision({ changes: v.changes, revisedRounds: 0, maxRounds: 1 }), 'revise');
  assert.equal(reviewDecision({ changes: v.changes, revisedRounds: 1, maxRounds: 1 }), 'exhausted');
  assert.equal(reviewDecision({ changes: v.changes, revisedRounds: 1, maxRounds: 3 }), 'revise');

  const rev = buildRevisionPrompt({ round: 2, comments: v.changes });
  assert.ok(rev.includes('第 2 轮修订') && rev.includes('from r2') && rev.includes('请补单测'), rev);
  const re = buildReReviewPrompt({ round: 2, revised: [{ name: 'backend', answer: '已补 3 个用例' }] });
  assert.ok(re.includes('复审 · 第 2 轮') && re.includes('VERDICT: PASS') && re.includes('已补 3 个用例'), re);
});

test('planTeamAssembly:开发模板“代码评审”阶段携带 review 配置;预算裁剪保留/过滤 review 阶段', () => {
  const dev = getPlaybook('dev')!;
  const plan = planTeamAssembly(dev, '把登录改成 SSO');
  const rvStage = plan.stages.find((s) => s.label === '代码评审')!;
  assert.ok(!!rvStage && !!rvStage.review, '应有带 review 的代码评审阶段');
  assert.deepEqual(rvStage.review!.authors, ['backend', 'frontend']);
  assert.deepEqual(rvStage.review!.reviewers, ['reviewer']);
  assert.equal(rvStage.review!.maxRounds, 1);
  assert.deepEqual(rvStage.members.map((m) => m.name), ['reviewer']);
  // 裁剪到 4 人(architect/backend/frontend/reviewer):评审阶段仍在,authors/reviewers 均保留
  const p4 = planTeamAssembly(dev, 'x', { budget: { maxMembers: 4 } });
  const r4 = p4.stages.find((s) => s.label === '代码评审')!;
  assert.ok(!!r4);
  assert.deepEqual(r4.review!.authors, ['backend', 'frontend']);
  assert.deepEqual(r4.review!.reviewers, ['reviewer']);
  // 裁剪到 2 人(architect/backend):reviewer 不在 → 评审阶段被过滤;实现阶段只剩 backend
  const p2 = planTeamAssembly(dev, 'x', { budget: { maxMembers: 2 } });
  assert.ok(!p2.stages.some((s) => s.label === '代码评审'), '无评审成员的阶段应被过滤');
  const impl = p2.stages.find((s) => s.label === '实现')!;
  assert.deepEqual(impl.members.map((m) => m.name), ['backend']);
  assert.equal(p2.budget.maxConcurrency, DEFAULT_TEAM_BUDGET.maxConcurrency);
});

test('workflow_run 端到端:CHANGES_REQUESTED → 作者修订 → 复审 PASS;状态事件/摘要/交付物落盘全闭环', async () => {
  resetTeamMetaForTest();
  const teamId = await assemble('c-wf-pass');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-rv-run-'));
  const { ctx, calls, events, lastWorkflow } = makeTeamCtx(cwd, (names, msg) => {
    if (msg.startsWith('# 评审打回')) return { backend: '修订版实现:已补 3 个单元测试' };
    if (msg.startsWith('# 复审')) return { reviewer: 'VERDICT: PASS\n已复核:单测覆盖到位' };
    if (names.includes('qa')) return { qa: '测试通过:冒烟 + 回归全绿' };
    return { backend: '初版实现:登录支持 SSO', reviewer: 'VERDICT: CHANGES_REQUESTED\n缺少单元测试' };
  });
  const tool = builtinTools().find((x) => x.name === 'workflow_run')!;
  const text = await tool.run({
    team_id: teamId,
    title: 'SSO 评审闭环',
    stages: [
      {
        label: '实现并评审',
        members: [{ name: 'backend', prompt: '实现 SSO 登录' }, { name: 'reviewer', prompt: '评审实现' }],
        review: { authors: ['backend'], reviewers: ['reviewer'], maxRounds: 1 },
      },
      { label: '测试验证', members: [{ name: 'qa', prompt: '跑测试' }] },
    ],
  }, ctx as never);

  // 调用序列:初始阶段 → 作者修订 → reviewer 复审 → qa 阶段
  assert.equal(calls.length, 4, calls.map((c) => c.names.join(',')).join(' | '));
  assert.deepEqual(calls[0]!.names, ['backend', 'reviewer']);
  assert.deepEqual(calls[1]!.names, ['backend']);
  assert.ok(calls[1]!.message.includes('第 1 轮修订') && calls[1]!.message.includes('缺少单元测试'), calls[1]!.message);
  assert.deepEqual(calls[2]!.names, ['reviewer']);
  assert.ok(calls[2]!.message.includes('复审 · 第 1 轮') && calls[2]!.message.includes('修订版实现'), calls[2]!.message);
  assert.deepEqual(calls[3]!.names, ['qa']);

  // 输出:阶段 1 展示修订稿与复审结论(初版被替代);含团队执行摘要
  assert.ok(text.startsWith('# 工作流「SSO 评审闭环」完成'), text.slice(0, 80));
  assert.ok(text.includes('## 阶段 1:实现并评审') && text.includes('## 阶段 2:测试验证'));
  assert.ok(text.includes('修订版实现:已补 3 个单元测试'), '作者修订稿回写阶段产出');
  assert.ok(text.includes('已复核:单测覆盖到位'), '评审复审结论回写');
  assert.ok(!text.includes('初版实现'), '初版被修订稿替代');
  assert.ok(text.includes('# 团队执行摘要'), '应有团队执行摘要');
  assert.ok(text.includes('- 模板/领域: dev / dev'), text);
  assert.ok(text.includes('成员执行 4 次') && text.includes('评审打回 1 轮'), text);
  assert.ok(text.includes('$0.0400 / 预算上限 $3'), text);
  assert.ok(text.includes('共 5 件交付物'), text);
  assert.ok(text.includes('已落盘至') && text.includes('01-backend-'), text);

  // 交付物落盘:5 个文件,含 frontmatter
  const dir = deliverablesDir(cwd, teamId);
  assert.equal(path.basename(dir), teamDeliverableSlug(teamId));
  assert.match(teamDeliverableSlug(teamId), /^team-[0-9a-f]{8}$/);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 5, files.join(','));
  const first = fs.readFileSync(path.join(dir, files[0]!), 'utf8');
  assert.ok(first.startsWith('---\nfrom: "backend"\n'), first.slice(0, 80));
  assert.ok(first.includes('content') || first.includes('初版实现'));

  // 状态事件:打回提示 + 最终 workflow 状态带评审轮次/结论/模板/成本/交付物数
  assert.ok(events.some((e) => e.type === 'status' && e.text.includes('评审打回(第 1 轮)')), '应有打回状态提示');
  const st = lastWorkflow();
  assert.equal(st.status, 'done');
  assert.equal(st.template, 'dev');
  assert.equal(st.domain, 'dev');
  assert.equal(st.budgetUsd, 3);
  assert.equal(st.stages[0]!.reviewRounds, 1);
  assert.equal(st.stages[0]!.reviewStatus, 'pass');
  assert.equal(st.stages[0]!.status, 'done');
  assert.ok(st.stages[0]!.members.find((m) => m.name === 'backend')!.summary!.includes('修订版实现'), '阶段胶囊摘要同步为修订稿');
  assert.ok(st.stages[0]!.members.find((m) => m.name === 'reviewer')!.summary!.includes('PASS'));
  assert.equal(st.stages[1]!.status, 'done');
  assert.equal(st.stages[1]!.reviewStatus, undefined, '未声明 review 的阶段无评审结论');
  assert.equal(st.usd, 0.04);
  assert.equal(st.reviewRounds, 1);
  assert.equal(st.deliverables, 5);
  assert.equal(st.stoppedReason, undefined);

  // 团队统计并轨
  const stats = getTeamStats(teamId);
  assert.equal(stats.memberRuns, 4);
  assert.equal(stats.reviewRounds, 1);
  assert.equal(stats.deliverables, 5);
  assert.equal(getTeamMeta(teamId)!.template, 'dev');
});

test('workflow_run:评审无 VERDICT 视为通过不阻断;review 引用不存在的成员被拒;打回轮次用尽 → 阶段 failed', async () => {
  resetTeamMetaForTest();
  const teamId = await assemble('c-wf-noverdict');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-rv-nv-'));
  const tool = builtinTools().find((x) => x.name === 'workflow_run')!;

  // ① 无 VERDICT → pass(不打回,调用次数 1)
  {
    const { ctx, calls, lastWorkflow } = makeTeamCtx(cwd, () => ({ backend: '实现完成', reviewer: '我觉得挺好,但没写 verdict' }));
    const out = await tool.run({
      team_id: teamId,
      title: '无结论评审',
      stages: [{ label: '实现并评审', members: [{ name: 'backend', prompt: 'p' }, { name: 'reviewer', prompt: 'r' }], review: { authors: ['backend'], reviewers: ['reviewer'] } }],
    }, ctx as never);
    assert.equal(calls.length, 1, '无 CHANGES_REQUESTED 不打回');
    assert.ok(out.includes('# 工作流「无结论评审」完成'));
    const st = lastWorkflow();
    assert.equal(st.status, 'done');
    assert.equal(st.stages[0]!.reviewStatus, 'pass');
    assert.equal(st.stages[0]!.reviewRounds, undefined);
  }

  // ② review 引用不存在的成员 → 校验拒绝,不执行任何成员
  {
    const { ctx, calls } = makeTeamCtx(cwd, () => ({}));
    const bad = await tool.run({
      team_id: teamId,
      title: 'x',
      stages: [{ label: '实现', members: [{ name: 'backend', prompt: 'p' }], review: { authors: ['ghost'] } }],
    }, ctx as never);
    assert.ok(bad.includes('阶段「实现」的 review 引用了不存在的成员: ghost'), bad);
    assert.equal(calls.length, 0);
    const bad2 = await tool.run({
      team_id: teamId,
      title: 'x',
      stages: [{ label: '实现', members: [{ name: 'backend', prompt: 'p' }], review: { authors: ['backend'], reviewers: ['nobody'] } }],
    }, ctx as never);
    assert.ok(bad2.includes('review 引用了不存在的成员: nobody'), bad2);
  }

  // ③ 轮次用尽:reviewer 始终 CHANGES_REQUESTED,maxRounds=2 → 2 轮后 exhausted → 阶段 failed(后续阶段照常执行)
  {
    const { ctx, calls, lastWorkflow } = makeTeamCtx(cwd, (names, msg) => {
      if (msg.startsWith('# 评审打回')) return { backend: `第 ${calls.length} 次修订` };
      if (msg.startsWith('# 复审')) return { reviewer: 'VERDICT: CHANGES_REQUESTED\n还是不行' };
      if (names.includes('qa')) return { qa: '后续阶段照常执行' };
      return { backend: '初版', reviewer: 'VERDICT: CHANGES_REQUESTED\n第一轮打回' };
    });
    const out = await tool.run({
      team_id: teamId,
      title: '打回用尽',
      stages: [
        { label: '实现并评审', members: [{ name: 'backend', prompt: 'p' }, { name: 'reviewer', prompt: 'r' }], review: { authors: ['backend'], reviewers: ['reviewer'], maxRounds: 2 } },
        { label: '测试验证', members: [{ name: 'qa', prompt: 'q' }] },
      ],
    }, ctx as never);
    // 初始 1 次 + 2 轮(修订 + 复审)= 5 次,+ 后续 qa 阶段 1 次 = 6 次
    assert.equal(calls.length, 6, calls.map((c) => c.names.join(',')).join(' | '));
    assert.deepEqual(calls[5]!.names, ['qa']);
    assert.ok(out.includes('评审打回 2 轮'), out);
    const st = lastWorkflow();
    assert.equal(st.stages[0]!.reviewRounds, 2);
    assert.equal(st.stages[0]!.reviewStatus, 'exhausted');
    assert.equal(st.stages[0]!.status, 'failed', '轮次用尽 → 阶段 failed');
    assert.equal(st.stages[1]!.status, 'done', '阶段失败不阻断后续阶段(沿用原 workflow 语义)');
    assert.equal(st.status, 'failed');
    assert.equal(getTeamStats(teamId).reviewRounds, 2);
  }
});

test('团队级预算:teamBudgetStopReason 语义 + workflow_run 预算耗尽停止后续阶段 + 成员拒绝执行', async () => {
  resetTeamMetaForTest();
  const base = { convId: 'c-x', template: 'dev', domain: 'dev', goal: 'g', title: 't', acceptance: [], budget: { ...DEFAULT_TEAM_BUDGET, maxUsd: 0.1 } };

  // ① 纯函数语义
  registerTeamMeta({ ...base, teamId: 't-budget' });
  assert.equal(teamBudgetStopReason('t-budget'), null, '未花钱不叫停');
  assert.equal(teamBudgetStopReason(undefined), null);
  assert.equal(teamBudgetStopReason('t-unknown'), null, '无 meta 不设限');
  addTeamMemberUsage('t-budget', { usd: 0.06, tokens: 10 });
  addTeamMemberUsage('t-budget', { usd: 0.06, tokens: 20 });
  const r = teamBudgetStopReason('t-budget')!;
  assert.ok(r.includes('$0.1200') && r.includes('上限 $0.1'), r);
  assert.equal(getTeamStats('t-budget').stoppedReason, r, '命中后标记叫停');
  assert.equal(getTeamStats('t-budget').memberRuns, 2);
  assert.equal(addTeamMemberUsage(undefined, { usd: 1, tokens: 1 }), undefined, '无 teamId 忽略');
  closeTeamMeta('t-budget');
  assert.equal(teamBudgetStopReason('t-budget'), null, '关闭后元数据/统计清理');
  assert.equal(getTeamStats('t-budget').usd, 0);
  markTeamStopped('t-m', '手动叫停');
  assert.equal(teamBudgetStopReason('t-m'), '手动叫停');
  registerTeamMeta({ ...base, teamId: 't-nolimit', budget: { ...DEFAULT_TEAM_BUDGET, maxUsd: 0 } });
  addTeamMemberUsage('t-nolimit', { usd: 999, tokens: 1 });
  assert.equal(teamBudgetStopReason('t-nolimit'), null, 'maxUsd=0 不设限');

  // ② workflow_run:每阶段成员运行花 $0.6,预算 $1 → 第 1 阶段后 $0.6,第 2 阶段后 $1.2,第 3 阶段开始前叫停
  resetTeamMetaForTest();
  const teamId = await assemble('c-wf-budget', { maxUsd: 1 });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-rv-budget-'));
  const { ctx, calls, events, lastWorkflow } = makeTeamCtx(cwd, (names) => ({ [names[0]!]: `${names[0]} 的产出` }), 0.6);
  const tool = builtinTools().find((x) => x.name === 'workflow_run')!;
  const out = await tool.run({
    team_id: teamId,
    title: '预算受限流水线',
    stages: [
      { label: '方案', members: [{ name: 'architect', prompt: 'p' }] },
      { label: '实现', members: [{ name: 'backend', prompt: 'p' }] },
      { label: '验证', members: [{ name: 'qa', prompt: 'p' }] },
    ],
  }, ctx as never);

  assert.equal(calls.length, 2, '第 3 阶段不应执行');
  assert.ok(out.includes('> ⚠ 团队预算耗尽,已停止后续阶段:'), out);
  assert.ok(out.includes('上限 $1'), out);
  assert.ok(out.includes('## 阶段 2:实现') && out.includes('## 阶段 3:验证'));
  assert.ok(!out.includes('qa 的产出'));
  assert.ok(events.some((e) => e.type === 'status' && e.text.includes('团队预算耗尽,停止后续阶段')), '应有叫停状态提示');
  const st = lastWorkflow();
  assert.equal(st.status, 'failed');
  assert.equal(st.stages[0]!.status, 'done');
  assert.equal(st.stages[1]!.status, 'done');
  assert.equal(st.stages[2]!.status, 'failed', '被叫停时当前阶段标 failed');
  assert.equal(st.stages[2]!.members[0]!.status, 'pending', '被叫停阶段的成员未运行');
  assert.ok(st.stoppedReason && st.stoppedReason.includes('已达预算上限 $1'), st.stoppedReason ?? '');
  assert.equal(st.budgetUsd, 1);

  // ③ 叫停后成员直接拒绝执行,不再调用 LLM
  const stopReason = teamBudgetStopReason(teamId);
  assert.ok(!!stopReason);
  let llmCalls = 0;
  const provider: Provider = {
    async streamComplete(): Promise<Completion> {
      llmCalls++;
      return { content: '不应被调用', toolCalls: [], tokensIn: 0, tokensOut: 0, rawAssistant: { role: 'assistant', content: '' } };
    },
  };
  const member: TeamMember = {
    team_id: teamId, member_id: 'qa', name: 'qa', role: 'qa', history: '[]',
    last_message: null, last_result: null, status: 'idle', created_at: 0, updated_at: 0,
  };
  const subEvents: AgentEvent[] = [];
  const refused = await runMember({
    member,
    userMessage: '继续测试',
    runOpts: {
      provider,
      snap: { apiProtocol: 'openai', model: 'm', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot,
      signal: new AbortController().signal,
      cwd,
      confirm: async () => true,
      convId: 'c-wf-budget',
      teamId,
      onEvent: (e) => subEvents.push(e),
    },
  });
  assert.equal(llmCalls, 0, '叫停后不调 LLM');
  assert.ok(refused.answer.startsWith('错误: 团队预算已耗尽,已停止'), refused.answer);
  assert.equal(refused.usd, 0);
  assert.ok(refused.answer.startsWith('错误:'), '错误前缀(不沉淀黑板)');
  assert.ok(subEvents.some((e) => e.type === 'subagent' && e.outcome === 'budget'), '应发 budget 结算事件');
  assert.equal(getTeamStats(teamId).memberRuns, 2, '被拒执行不计入成员执行次数');
  // 拒绝执行的回答不会沉淀到黑板
  assert.ok(!ensureBoard(teamId).listNotes().some((n) => n.from === 'qa'), '被拒成员不写黑板');
});

test('validateStages 对 review 的校验与透传', () => {
  const base = [{ label: '实现', members: [{ name: 'x', prompt: 'p' }] }];
  const noAuthors = validateStages([{ ...base[0]!, review: { authors: [] } }], 't');
  assert.ok(noAuthors.error && noAuthors.error.includes('review 需要 authors'), noAuthors.error ?? '');
  const blankAuthors = validateStages([{ ...base[0]!, review: { authors: ['  '] } }], 't');
  assert.ok(blankAuthors.error && blankAuthors.error.includes('review 需要 authors'));
  const badRounds = validateStages([{ ...base[0]!, review: { authors: ['x'], maxRounds: -1 } }], 't');
  assert.ok(badRounds.error && badRounds.error.includes('maxRounds 必须是非负数字'), badRounds.error ?? '');
  const ok = validateStages([{ ...base[0]!, review: { authors: ['x'], reviewers: ['x'], maxRounds: 2 } }], 't');
  assert.equal(ok.error, undefined);
  const kept = (ok as { stages: Array<{ review?: { authors: string[]; maxRounds?: number } }> }).stages[0]!.review!;
  assert.deepEqual(kept.authors, ['x']);
  assert.equal(kept.maxRounds, 2);
});

test('交付物收集落盘 + 摘要 + buildWorkflowSummaryText(模板/成本/评审/交付物/叫停提示)', () => {
  resetTeamMetaForTest();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-rv-deliv-'));
  const teamId = 'conv:c-deliv:team:1';
  ensureBoard(teamId).writeNote('writer', '文案终稿', '这是最终文案正文', 'artifact');
  ensureBoard(teamId).writeNote('writer', '过程讨论', '这只是普通记录', 'note');
  assert.equal(collectTeamDeliverables(teamId, { cwd }).items.length, 1, '只收 artifact');
  assert.equal(collectTeamDeliverables(teamId, { cwd }).dir, null, '未 write 不落盘');

  const res = collectTeamDeliverables(teamId, { cwd, write: true });
  assert.equal(res.items.length, 1);
  assert.equal(res.written.length, 1);
  assert.equal(res.dir, deliverablesDir(cwd, teamId));
  assert.ok(teamDeliverableSlug(teamId).startsWith('team-') && teamDeliverableSlug(teamId).length === 13);
  const f = res.written[0]!;
  assert.equal(path.basename(f), '01-writer-文案终稿.md');
  const content = fs.readFileSync(f, 'utf8');
  assert.ok(content.startsWith('---\nfrom: "writer"\ntitle: "文案终稿"\nts: '), content.slice(0, 80));
  assert.ok(content.includes('这是最终文案正文'));
  const summary = formatDeliverablesSummary(res, { cwd });
  assert.ok(summary.includes('共 1 件交付物，已落盘至') && summary.includes('01. [writer] 文案终稿'), summary);
  assert.ok(summary.includes(path.join('.kinetaios', 'deliverables')), '摘要带相对路径');
  // 幂等:重复收集覆盖同名文件不新增
  const res2 = collectTeamDeliverables(teamId, { cwd, write: true });
  assert.equal(fs.readdirSync(res.dir!).length, 1);
  assert.equal(res2.written[0], f);
  assert.ok(formatDeliverablesSummary(collectTeamDeliverables('t-empty', { cwd })).includes('（无交付物'));

  // buildWorkflowSummaryText:模板/领域、成本/预算/成员执行/打回轮次、叫停提示、阶段全文
  registerTeamMeta({
    teamId: 't-sum', convId: 'c', template: 'marketing', domain: 'marketing', goal: 'g', title: '推广',
    acceptance: ['a'], budget: { ...DEFAULT_TEAM_BUDGET, maxUsd: 2.5 },
  });
  addTeamMemberUsage('t-sum', { usd: 0.3, tokens: 1200 });
  addTeamMemberUsage('t-sum', { usd: 0, tokens: 0 });
  addTeamReviewRound('t-sum', 2);
  ensureBoard('t-sum').writeNote('writer', '推广文案', '正文', 'artifact');
  const dsum = collectTeamDeliverables('t-sum', { cwd, write: true });
  const txt = buildWorkflowSummaryText({
    teamId: 't-sum',
    title: '推广',
    stages: [{ label: '调研', members: [{ name: 'researcher' }] }],
    answersByLabel: new Map([['调研', { researcher: '调研结论 A' }]]),
    stoppedReason: '团队成本 $0.5000 已达预算上限 $2.5',
    cwd,
    deliverables: dsum,
  });
  assert.ok(txt.startsWith('# 工作流「推广」完成'), txt.slice(0, 40));
  assert.ok(txt.includes('> ⚠ 团队预算耗尽,已停止后续阶段: 团队成本 $0.5000 已达预算上限 $2.5'), txt);
  assert.ok(txt.includes('## 阶段 1:调研') && txt.includes('### researcher\n调研结论 A'));
  assert.ok(txt.includes('- 模板/领域: marketing / marketing'), txt);
  assert.ok(txt.includes('- 团队成本: $0.3000 / 预算上限 $2.5 · tokens 1200 · 成员执行 2 次 · 评审打回 2 轮'), txt);
  assert.ok(txt.includes('- 交付物: 共 1 件交付物，已落盘至'), txt);

  // 自定义团队(无 meta):不显示模板/预算上限,成本仍统计
  const txt2 = buildWorkflowSummaryText({
    teamId: 't-custom', title: 'c', stages: [], answersByLabel: new Map(), cwd,
    deliverables: collectTeamDeliverables('t-custom', { cwd }),
  });
  assert.ok(txt2.includes('- 模板/领域: (自定义团队)'), txt2);
  assert.ok(txt2.includes('- 团队成本: $0.0000 · tokens 0 · 成员执行 0 次'), txt2);
  assert.ok(!txt2.includes('预算耗尽'), '未叫停不显示告警');
  assert.ok(txt2.includes('- 交付物: （无交付物'), txt2);
});

void run();
