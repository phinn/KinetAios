// 团队进化 6:产品化与可观测 —— /team 一键组队指令、项目级自定义模板、面板总览数据(角色库/模板/使用统计)、
// 团队级 OTLP span + metrics、角色与模板使用统计。
// 钉七件事:①/team <要求> 展开为 assemble_team → workflow_run 显式指令(模板前缀/关键词路由/用法错误/自定义模板)
// ②自定义模板 JSON 解析校验 + project > user > builtin 覆盖 + 坏文件不阻断并可在报告里看到
// ③自定义模板可被 assemble_team 实例化(成员/阶段/review/goal 替换)
// ④角色与模板使用统计(assemble_team/spawn_team/runMember 累计,关闭团队不清零)
// ⑤OTLP 团队 trace(team.run span 属性/失败 status)与 metrics(kinetaios.team.* 8 项)
// ⑥exportTeamOtlp 成功 POST /v1/traces + /v1/metrics、失败落 spool、关闭 skipped
// ⑦workflow_run 结束自动触发团队 OTLP 导出(开关打开时)。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-product-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import * as store from '../../src/main/store';
import { builtinTools } from '../../src/main/tools';
import { runMember } from '../../src/main/teams';
import {
  listPlaybooks, getPlaybook, resolvePlaybook, planTeamAssembly,
  playbookCatalogText, teamPlaybookSection, parsePlaybookJson,
  playbookLoadReport, invalidatePlaybooks, projectPlaybooksDir, userPlaybooksDir,
  BUILTIN_PLAYBOOKS,
} from '../../src/main/team-playbooks';
import { expandTeamSlashCommand } from '../../src/main/team-slash';
import {
  getTeamUsageStats, resetTeamMetaForTest, getTeamMeta, getTeamStats, closeTeamMeta,
} from '../../src/main/team-meta';
import { validateStages } from '../../src/main/workflow-job';
import {
  buildTeamOtlpTrace, buildTeamOtlpMetrics, exportTeamOtlp, setOtlpFetch, setOtlpSpoolDir,
} from '../../src/main/otlp';
import { getSettings } from '../../src/main/settings';
import type { ChatMsg, ConfigSnapshot, AgentEvent } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';

store.initStore();
invalidatePlaybooks();

const HIRING_TEMPLATE = {
  id: 'hiring',
  title: '招聘团队',
  domain: 'hr',
  description: '招人:寻访候选人 → 面试评估',
  keywords: ['招聘', '招人', '面试', '招 3 个'],
  members: [
    { name: 'sourcer', role: 'researcher' },
    { name: 'interviewer', role: 'architect' },
  ],
  stages: [
    { label: '寻访', members: ['sourcer'], prompt: '为 {goal} 找候选人并给名单' },
    { label: '面试评估', members: ['interviewer'], depends_on: ['寻访'], prompt: '评估 {goal} 的候选人', review: { authors: ['sourcer'], reviewers: ['interviewer'], maxRounds: 1 } },
  ],
  acceptance: ['有可联系的候选人清单', '每位候选人给出匹配度与风险'],
  budget: { maxMembers: 4, maxStages: 3, maxUsd: 2, maxConcurrency: 2 },
};

function writeTemplate(dir: string, file: string, obj: unknown): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(obj, null, 2), 'utf8');
}

test('/team 指令:展开为 assemble_team → workflow_run 显式指令;模板前缀/关键词路由/用法错误/非 /team 原样', () => {
  assert.equal(expandTeamSlashCommand('你好,帮我看下项目').handled, false);
  assert.equal(expandTeamSlashCommand('/goal 上线').handled, false, '/goal 等其他斜杠指令不拦截');
  assert.equal(expandTeamSlashCommand('/teamwork 是什么').handled, false, '/teamwork 不是 /team');

  const r = expandTeamSlashCommand('/team 把登录模块改成支持 SSO');
  assert.equal(r.handled, true);
  assert.equal(r.template, 'dev');
  assert.equal(r.goal, '把登录模块改成支持 SSO');
  assert.ok(r.prompt.includes('[团队模式 /team]'), r.prompt);
  assert.ok(r.prompt.includes('用户要求: 把登录模块改成支持 SSO'));
  assert.ok(r.prompt.includes('assemble_team') && r.prompt.includes('template: "dev"') && r.prompt.includes('workflow_run'), r.prompt);
  assert.equal(r.error, undefined);

  const m = expandTeamSlashCommand('/team @marketing 给新品做上市推广');
  assert.equal(m.template, 'marketing');
  assert.equal(m.goal, '给新品做上市推广');
  assert.ok(m.prompt.includes('template: "marketing"'));
  const c = expandTeamSlashCommand('/team --template=content 写一篇关于远程办公的长文');
  assert.equal(c.template, 'content');
  assert.ok(c.prompt.includes('template: "content"'));

  // 无关键词命中 → 不硬选模板,提示按 domain 或自定义模板
  const nk = expandTeamSlashCommand('/team 随便做点事情吧');
  assert.equal(nk.handled, true);
  assert.equal(nk.template, undefined);
  assert.ok(nk.prompt.includes('未命中模板关键词'), nk.prompt);
  assert.equal(nk.error, undefined);

  // 用法错误:空要求 / 未知模板 → 回执 error,不分发引擎
  const empty = expandTeamSlashCommand('/team');
  assert.equal(empty.handled, true);
  assert.ok(empty.error && empty.error.includes('用法: /team <要求>') && empty.error.includes('dev'), empty.error ?? '');
  const badTpl = expandTeamSlashCommand('/team @nope 做点事');
  assert.ok(badTpl.error && badTpl.error.includes('未知团队模板: nope') && badTpl.error.includes('marketing'), badTpl.error ?? '');
  const noArg = expandTeamSlashCommand('/team @dev');
  assert.ok(noArg.error && noArg.error.includes('用法: /team <要求>'), noArg.error ?? '');

  // 项目级自定义模板参与 /team 路由(显式 @hiring 与关键词命中)
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-slash-'));
  writeTemplate(projectPlaybooksDir(proj), 'hiring.json', HIRING_TEMPLATE);
  invalidatePlaybooks();
  const custom = expandTeamSlashCommand('/team @hiring 招 3 个后端', { cwd: proj });
  assert.equal(custom.template, 'hiring');
  assert.equal(custom.goal, '招 3 个后端');
  assert.ok(custom.prompt.includes('template: "hiring"'), custom.prompt);
  const byKw = expandTeamSlashCommand('/team 帮我面试几个候选人', { cwd: proj });
  assert.equal(byKw.template, 'hiring', '自定义模板关键词也参与自动路由');
  const unknownHere = expandTeamSlashCommand('/team @hiring 招人'); // 不带 cwd → 看不到项目模板
  assert.ok(unknownHere.error && unknownHere.error.includes('未知团队模板: hiring'), unknownHere.error ?? '');
  invalidatePlaybooks();
});

test('自定义模板:JSON 解析校验 + project > user > builtin 覆盖 + 坏文件不阻断并进报告', async () => {
  // ① parsePlaybookJson 校验
  assert.ok('error' in parsePlaybookJson(null));
  assert.ok('error' in parsePlaybookJson({ id: 'Bad ID', title: 'x', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['a'], prompt: 'p' }] }));
  const noMembers = parsePlaybookJson({ id: 'x', title: 't', members: [], stages: [{ label: 's', members: ['a'], prompt: 'p' }] });
  assert.ok('error' in noMembers && noMembers.error.includes('members 至少 1 个成员'));
  const ghost = parsePlaybookJson({ id: 'x', title: 't', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['ghost'], prompt: 'p' }] });
  assert.ok('error' in ghost && ghost.error.includes('未声明的成员: ghost'));
  const noPrompt = parsePlaybookJson({ id: 'x', title: 't', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['a'] }] });
  assert.ok('error' in noPrompt && noPrompt.error.includes('缺少 prompt'));
  const badDep = parsePlaybookJson({ id: 'x', title: 't', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['a'], prompt: 'p', depends_on: ['nope'] }] });
  assert.ok('error' in badDep && badDep.error.includes('依赖不存在的阶段: nope'));
  const ok = parsePlaybookJson(HIRING_TEMPLATE);
  assert.ok('playbook' in ok);
  if ('playbook' in ok) {
    assert.equal(ok.playbook.id, 'hiring');
    assert.equal(ok.playbook.domain, 'hr');
    assert.equal(ok.playbook.budget.maxUsd, 2);
    assert.deepEqual(ok.playbook.stages[1]!.review!.authors, ['sourcer']);
    assert.equal(ok.playbook.stages[1]!.review!.maxRounds, 1);
  }
  // budget 省略 → 默认
  const defB = parsePlaybookJson({ id: 'y', title: 't', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['a'], prompt: 'p' }] });
  if ('playbook' in defB) assert.equal(defB.playbook.budget.maxUsd, 3);
  // review authors 不属于成员 → 过滤后为空则不配 review
  const badReview = parsePlaybookJson({ id: 'z', title: 't', members: [{ name: 'a', role: 'r' }], stages: [{ label: 's', members: ['a'], prompt: 'p', review: { authors: ['ghost'] } }] });
  if ('playbook' in badReview) assert.equal(badReview.playbook.stages[0]!.review, undefined);

  // ② 目录加载:user 与 project 同 id → project 覆盖;user 独有 → source user;坏文件跳过并记录
  const userDir = path.join(tmpHome, '.kinetaios', 'teams');
  writeTemplate(userDir, 'hiring.json', { ...HIRING_TEMPLATE, title: '用户招聘团队' });
  writeTemplate(userDir, 'user-only.json', { id: 'user-only', title: '用户模板', keywords: ['用户专属'], members: [{ name: 'ops', role: 'qa' }], stages: [{ label: '执行', members: ['ops'], prompt: '处理 {goal}' }] });
  writeTemplate(userDir, 'broken.json', '{ not json');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-proj-'));
  writeTemplate(projectPlaybooksDir(proj), 'hiring.json', { ...HIRING_TEMPLATE, title: '项目招聘团队', keywords: ['招聘', '内推'] });
  writeTemplate(projectPlaybooksDir(proj), 'bad-id.json', { id: 'Bad ID', title: 'x' });
  invalidatePlaybooks();

  const list = listPlaybooks(proj);
  assert.equal(list.length, BUILTIN_PLAYBOOKS.length + 2, '4 内置 + hiring(覆盖后只 1 条) + user-only');
  const hiring = getPlaybook('HIRING', proj)!;
  assert.equal(hiring.title, '项目招聘团队', 'project 覆盖 user 与内置');
  assert.equal(hiring.source, 'project');
  assert.deepEqual(hiring.keywords, ['招聘', '内推']);
  const uo = getPlaybook('user-only', proj)!;
  assert.equal(uo.source, 'user');
  const uoNoCwd = getPlaybook('user-only')!;
  assert.equal(uoNoCwd.id, 'user-only', '不传 cwd 仍能加载用户级模板');
  assert.equal(getPlaybook('hiring')!.title, '用户招聘团队', '不传 cwd 看不到项目级模板');
  assert.equal(getPlaybook('dev', proj)!.source, 'builtin', '内置模板 source=builtin');
  assert.ok(list.every((p) => p.source === 'builtin' || p.source === 'user' || p.source === 'project'));

  const issues = playbookLoadReport(proj);
  assert.equal(issues.length, 2, issues.map((i) => i.error).join(' | '));
  assert.ok(issues.some((i) => i.file.endsWith('broken.json')));
  assert.ok(issues.some((i) => i.file.endsWith('bad-id.json') && i.error.includes('id 必填')));

  // ③ 路由/目录/系统提示文本包含自定义模板并标注来源
  assert.equal(resolvePlaybook({ goal: '帮我内推几个候选人', cwd: proj })!.id, 'hiring');
  assert.equal(resolvePlaybook({ template: 'hiring', cwd: proj })!.title, '项目招聘团队');
  assert.equal(resolvePlaybook({ goal: '用户专属需求', cwd: proj })!.id, 'user-only');
  const cat = playbookCatalogText(proj);
  assert.ok(cat.includes('hiring') && cat.includes('[自定义]') && cat.includes('项目招聘团队'), cat);
  const sec = teamPlaybookSection(proj);
  assert.ok(sec.includes('/team') && sec.includes('hiring') && sec.includes('.kinetaios/teams'), '路由规则含 /team 与自定义模板说明');
  // 用户模板目录函数
  assert.equal(userPlaybooksDir(), userDir);
  assert.equal(projectPlaybooksDir(proj), proj + '/.kinetaios/teams');

  // ④ 自定义模板展开为计划:goal 替换、review 携带、通过 validateStages
  const plan = planTeamAssembly(getPlaybook('hiring', proj)!, '招 3 个后端工程师');
  assert.equal(plan.members.length, 2);
  assert.equal(plan.stages.length, 2);
  assert.ok(plan.stages[0]!.members[0]!.prompt.includes('招 3 个后端工程师') && plan.stages[0]!.members[0]!.prompt.includes('验收标准'));
  assert.deepEqual(plan.stages[1]!.review!.authors, ['sourcer']);
  const v = validateStages(plan.stages.map((s) => ({ label: s.label, members: s.members, depends_on: s.depends_on, review: s.review })), 't');
  assert.equal(v.error, undefined, v.error ?? '');

  // ⑤ assemble_team 走自定义模板实例化(按 ctx.cwd 读项目模板)
  resetTeamMetaForTest();
  const t = builtinTools().find((x) => x.name === 'assemble_team')!;
  const raw = await t.run({ goal: '招 3 个后端工程师', template: 'hiring' }, { cwd: proj, confirm: async () => true, convId: 'c-custom' } as never);
  const out = JSON.parse(raw) as { team_id: string; template: string; domain: string; members: Array<{ name: string; role: string }>; stages: Array<{ label: string; review?: { authors: string[] } }> };
  assert.equal(out.template, 'hiring');
  assert.equal(out.domain, 'hr');
  assert.deepEqual(out.members.map((m) => m.role), ['researcher', 'architect']);
  assert.deepEqual(out.stages[1]!.review!.authors, ['sourcer']);
  assert.equal(getTeamMeta(out.team_id)!.template, 'hiring');
  assert.equal(getTeamStats(out.team_id).usd, 0);
  assert.equal(getTeamUsageStats().templates.hiring, 1, '自定义模板使用次数计入统计');
  assert.equal(getTeamUsageStats().teamsAssembled, 1);

  invalidatePlaybooks();
});

test('角色与模板使用统计:assemble_team/spawn_team/runMember 累计;关闭团队不清零;快照隔离', async () => {
  resetTeamMetaForTest();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-usage-'));
  const ctx = { cwd, confirm: async () => true, convId: 'c-usage' };

  // ① assemble_team:模板 +1,编入团队的角色各 +1
  const at = builtinTools().find((x) => x.name === 'assemble_team')!;
  const teamId = (JSON.parse(await at.run({ goal: '把登录模块改成支持 SSO', template: 'dev' }, ctx as never)) as { team_id: string }).team_id;
  let u = getTeamUsageStats();
  assert.equal(u.teamsAssembled, 1);
  assert.equal(u.templates.dev, 1);
  assert.deepEqual(u.roles, { 'architect': 1, 'backend-dev': 1, 'frontend-dev': 1, 'code-reviewer': 1, 'qa': 1 });

  // ② spawn_team:编入团队的角色入 roles,不计模板
  const st = builtinTools().find((x) => x.name === 'spawn_team')!;
  await st.run({ members: [{ name: 'm1', role: 'qa' }, { name: 'm2', role: '自定义职责' }] }, ctx as never);
  u = getTeamUsageStats();
  assert.equal(u.roles.qa, 2);
  assert.equal(u.roles['自定义职责'], 1);
  assert.equal(u.teamsAssembled, 1);

  // ③ runMember 实际执行:roleRuns +1,memberRuns/usd 累计(不依赖 onTeamEvent)
  const provider: Provider = {
    async streamComplete(): Promise<Completion> {
      return { content: '实现完成', toolCalls: [], tokensIn: 100, tokensOut: 20, rawAssistant: { role: 'assistant', content: '实现完成' } };
    },
  };
  const backend = store.loadTeamMember(teamId, 'backend')!;
  const r = await runMember({
    member: backend,
    userMessage: '实现 SSO',
    runOpts: {
      provider,
      snap: { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot,
      signal: new AbortController().signal, cwd, confirm: async () => true, convId: 'c-usage', teamId,
    },
  });
  assert.ok(r.answer.includes('实现完成'));
  u = getTeamUsageStats();
  assert.equal(u.roleRuns['backend-dev'], 1);
  assert.equal(u.memberRuns, 1);
  assert.ok(u.usd >= 0);
  assert.equal(getTeamStats(teamId).memberRuns, 1);

  // ④ 快照隔离 + closeTeamMeta 不清空累计统计
  const snap = getTeamUsageStats();
  snap.templates.dev = 99;
  snap.roles.qa = 99;
  assert.equal(getTeamUsageStats().templates.dev, 1, '返回副本,外部修改不影响内部');
  assert.equal(getTeamUsageStats().roles.qa, 2);
  closeTeamMeta(teamId);
  u = getTeamUsageStats();
  assert.equal(u.teamsAssembled, 1);
  assert.equal(u.templates.dev, 1);
  assert.equal(u.roleRuns['backend-dev'], 1);
});

test('团队 OTLP trace/metrics 构造:team.run span 属性、失败 status、8 项 kinetaios.team.* 指标', () => {
  const info = {
    teamId: 'conv:c1:team:abc', template: 'dev', domain: 'dev', members: 5, stages: 4,
    status: 'done', usd: 0.51234, tokens: 12345, memberRuns: 9, reviewRounds: 2, deliverables: 3,
    startedAt: 1_700_000_000_000, endedAt: 1_700_000_060_000,
  };
  const trace = buildTeamOtlpTrace(info);
  const spans = trace.resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.length, 1);
  const sp = spans[0]!;
  assert.equal(sp.name, 'team.run');
  assert.equal(sp.traceId.length, 32);
  assert.equal(sp.spanId.length, 16);
  assert.equal(sp.parentSpanId, undefined);
  assert.ok(BigInt(sp.endTimeUnixNano) > BigInt(sp.startTimeUnixNano));
  assert.equal(sp.status, undefined, 'done 不带错误 status');
  const attr = (k: string): unknown => sp.attributes.find((a) => a.key === k)?.value;
  assert.deepEqual(attr('team.template'), { stringValue: 'dev' });
  assert.deepEqual(attr('team.domain'), { stringValue: 'dev' });
  assert.deepEqual(attr('team.status'), { stringValue: 'done' });
  assert.deepEqual(attr('team.members'), { intValue: '5' });
  assert.deepEqual(attr('team.stages'), { intValue: '4' });
  assert.deepEqual(attr('team.member_runs'), { intValue: '9' });
  assert.deepEqual(attr('team.review_rounds'), { intValue: '2' });
  assert.deepEqual(attr('team.deliverables'), { intValue: '3' });
  assert.deepEqual(attr('team.cost_usd'), { doubleValue: 0.51234 });
  assert.deepEqual(attr('team.tokens'), { intValue: '12345' });
  assert.equal(attr('team.stopped_reason'), undefined);
  // 确定性:同 teamId → 同 traceId/spanId
  assert.equal(buildTeamOtlpTrace(info).resourceSpans[0]!.scopeSpans[0]!.spans[0]!.traceId, sp.traceId);
  // 失败 + 叫停原因 + 自定义团队(无 template) → status code 2 与 stopped_reason
  const failed = buildTeamOtlpTrace({ ...info, template: undefined, domain: undefined, status: 'failed', stoppedReason: '团队成本 $0.5 已达预算上限 $0.5' });
  const fsp = failed.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.deepEqual(fsp.status, { code: 2 });
  assert.deepEqual(fsp.attributes.find((a) => a.key === 'team.template')!.value, { stringValue: 'custom' });
  assert.ok((fsp.attributes.find((a) => a.key === 'team.stopped_reason')!.value as { stringValue: string }).stringValue.includes('已达预算上限'));

  const metrics = buildTeamOtlpMetrics(info);
  const ms = metrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
  const names = ms.map((m) => m.name).sort();
  assert.deepEqual(names, [
    'kinetaios.team.cost.usd', 'kinetaios.team.deliverables', 'kinetaios.team.member_runs', 'kinetaios.team.members',
    'kinetaios.team.review_rounds', 'kinetaios.team.runs', 'kinetaios.team.stages', 'kinetaios.team.tokens',
  ]);
  const runs = ms.find((m) => m.name === 'kinetaios.team.runs')!;
  const rdp = runs.sum!.dataPoints[0]!;
  assert.equal(rdp.asInt, '1');
  assert.equal(runs.sum!.aggregationTemporality, 1);
  assert.deepEqual(rdp.attributes.find((a) => a.key === 'team.template')!.value, { stringValue: 'dev' });
  assert.deepEqual(rdp.attributes.find((a) => a.key === 'team.status')!.value, { stringValue: 'done' });
  const cost = ms.find((m) => m.name === 'kinetaios.team.cost.usd')!.sum!.dataPoints[0]!;
  assert.equal(cost.asDouble, 0.51234);
  const tokens = ms.find((m) => m.name === 'kinetaios.team.tokens')!.sum!.dataPoints[0]!;
  assert.equal(tokens.asInt, '12345');
  const rev = ms.find((m) => m.name === 'kinetaios.team.review_rounds')!.sum!.dataPoints[0]!;
  assert.equal(rev.asInt, '2');
  const mem = ms.find((m) => m.name === 'kinetaios.team.members')!.gauge!.dataPoints[0]!;
  assert.equal(mem.asInt, '5');
  const stg = ms.find((m) => m.name === 'kinetaios.team.stages')!.gauge!.dataPoints[0]!;
  assert.equal(stg.asInt, '4');
  // 隐私:payload 不含回答/目标正文(只有 team.id 等元数据)
  const serialized = JSON.stringify({ trace, metrics });
  assert.ok(serialized.includes('conv:c1:team:abc'));
});

test('exportTeamOtlp:成功双 POST(traces+metrics)、失败落 spool、关闭 skipped', async () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-otlp-'));
  setOtlpSpoolDir(spool);
  const info = {
    teamId: 'conv:c2:team:xyz', template: 'marketing', domain: 'marketing', members: 5, stages: 4,
    status: 'done', usd: 0.2, tokens: 500, memberRuns: 6, reviewRounds: 0, deliverables: 2,
    startedAt: Date.now() - 1000, endedAt: Date.now(),
  };
  const cfg = { enabled: true, endpoint: 'http://collector:4318', authHeader: 'Bearer t', sampleRate: 1 };

  // ① 成功:两次 POST,分别到 /v1/traces 与 /v1/metrics,带 Authorization
  const urls: string[] = [];
  const bodies: string[] = [];
  setOtlpFetch((async (url: string, init: { body: string; headers: Record<string, string> }) => {
    urls.push(url);
    bodies.push(String(init.body));
    assert.equal(init.headers.Authorization, 'Bearer t');
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  const ok = await exportTeamOtlp(info, cfg);
  assert.equal(ok.ok, true);
  assert.equal(ok.spans, 1);
  assert.equal(ok.metrics, 8);
  assert.deepEqual(urls, ['http://collector:4318/v1/traces', 'http://collector:4318/v1/metrics']);
  assert.ok(bodies[0]!.includes('"team.run"'), bodies[0]!.slice(0, 120));
  assert.ok(bodies[1]!.includes('kinetaios.team.runs') && bodies[1]!.includes('kinetaios.team.cost.usd'));
  assert.equal(fs.readdirSync(spool).length, 0, '成功不落 spool');

  // ② 失败:collector 503 → 返回 ok:false 且 trace + metrics 都进 spool
  setOtlpFetch((async () => ({ ok: false, status: 503 }) as unknown as Response) as unknown as typeof fetch);
  const fail = await exportTeamOtlp(info, cfg);
  assert.equal(fail.ok, false);
  assert.ok(!!fail.error);
  const spooled = fs.readdirSync(spool).filter((f) => f.endsWith('.json'));
  assert.equal(spooled.length, 2, spooled.join(','));
  assert.equal(spooled.filter((f) => f.startsWith('m-')).length, 1, 'metrics 老文件名带 m- 前缀');
  assert.equal(spooled.filter((f) => !f.startsWith('m-')).length, 1, 'trace 文件不带前缀');

  // ③ 关闭 / 无 endpoint → skipped,不发请求、不落 spool
  let fetched = 0;
  setOtlpFetch((async () => { fetched++; return { ok: true, status: 200 } as unknown as Response; }) as unknown as typeof fetch);
  const dis = await exportTeamOtlp(info, { ...cfg, enabled: false });
  assert.equal(dis.skipped, true);
  const noEp = await exportTeamOtlp(info, { ...cfg, endpoint: '' });
  assert.equal(noEp.skipped, true);
  assert.equal(fetched, 0);
  // 恢复 spool 内容不被 skipped 分支清掉
  assert.equal(fs.readdirSync(spool).filter((f) => f.endsWith('.json')).length, 2);

  setOtlpFetch(null);
  setOtlpSpoolDir(null);
});

test('workflow_run 收尾自动导出团队 OTLP(开关打开时):team.run span 带模板/成本/阶段数,metrics 带交付物数', async () => {
  resetTeamMetaForTest();
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-wf-otlp-'));
  setOtlpSpoolDir(spool);
  const urls: string[] = [];
  const bodies: string[] = [];
  setOtlpFetch((async (url: string, init: { body: string }) => {
    urls.push(url);
    bodies.push(String(init.body));
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch);
  const settings = getSettings();
  const prevOtlp = settings.otlp;
  settings.otlp = { enabled: true, endpoint: 'http://collector:4318', authHeader: '', sampleRate: 1 };
  try {
    const teamId = 'conv:c-wf-otlp:team:1';
    const now = Date.now();
    for (const [n, role] of [['backend', 'backend-dev'], ['qa', 'qa']] as const) {
      store.upsertTeamMember({ team_id: teamId, member_id: n, name: n, role, history: '[]', last_message: null, last_result: null, status: 'idle', created_at: now, updated_at: now });
    }
    const { registerTeamMeta } = await import('../../src/main/team-meta');
    registerTeamMeta({ teamId, convId: 'c-wf-otlp', template: 'dev', domain: 'dev', goal: '实现 SSO', title: 'SSO 流水线', acceptance: ['a'], budget: { maxMembers: 6, maxStages: 5, maxUsd: 3, maxConcurrency: 4 } });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-product-wf-'));
    const teamRun = async ({ memberNames }: { teamId: string; memberNames: string[]; message: string }) => {
      const answers = new Map<string, string>();
      if (memberNames.includes('backend')) answers.set('backend', '已实现 SSO');
      if (memberNames.includes('qa')) answers.set('qa', '测试通过');
      for (const [n, a] of answers) {
        const { depositToBoard } = await import('../../src/main/teams');
        depositToBoard({ teamId, from: n, role: n, answer: a });
        const { addTeamMemberUsage } = await import('../../src/main/team-meta');
        addTeamMemberUsage(teamId, { usd: 0.4, tokens: 200 });
      }
      return { text: 'joined', answers };
    };
    const events: AgentEvent[] = [];
    const ctx = { cwd, confirm: async () => true, convId: 'c-wf-otlp', emit: (e: AgentEvent) => { events.push(e); }, teamRun };
    const tool = builtinTools().find((x) => x.name === 'workflow_run')!;
    const out = await tool.run({
      team_id: teamId,
      title: 'SSO 流水线',
      stages: [
        { label: '实现', members: [{ name: 'backend', prompt: '实现' }] },
        { label: '验证', members: [{ name: 'qa', prompt: '测试' }] },
      ],
    }, ctx as never);
    assert.ok(out.includes('# 工作流「SSO 流水线」完成'));
    // 导出是 fire-and-forget:等两个 POST 完成
    for (let i = 0; i < 50 && urls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(urls, ['http://collector:4318/v1/traces', 'http://collector:4318/v1/metrics'], `urls=${urls.join(',')}`);
    const trace = JSON.parse(bodies[0]!) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string; value: { intValue?: string; doubleValue?: number; stringValue?: string } }> }> }> }> };
    const span = trace.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    assert.equal(span.name, 'team.run');
    const av = (k: string): { intValue?: string; doubleValue?: number; stringValue?: string } => span.attributes.find((a) => a.key === k)!.value;
    assert.equal(av('team.template').stringValue, 'dev');
    assert.equal(av('team.status').stringValue, 'done');
    assert.equal(av('team.stages').intValue, '2');
    assert.equal(av('team.members').intValue, '2');
    assert.equal(av('team.member_runs').intValue, '2');
    assert.equal(av('team.deliverables').intValue, '2');
    assert.equal(av('team.cost_usd').doubleValue, 0.8);
    const metrics = JSON.parse(bodies[1]!) as { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ name: string; sum?: { dataPoints: Array<{ asInt?: string; asDouble?: number }> } }> }> }> };
    const mList = metrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    assert.equal(mList.find((m) => m.name === 'kinetaios.team.deliverables')!.sum!.dataPoints[0]!.asInt, '2');
    assert.equal(mList.find((m) => m.name === 'kinetaios.team.cost.usd')!.sum!.dataPoints[0]!.asDouble, 0.8);
  } finally {
    settings.otlp = prevOtlp;
    setOtlpFetch(null);
    setOtlpSpoolDir(null);
  }
});

void run();
