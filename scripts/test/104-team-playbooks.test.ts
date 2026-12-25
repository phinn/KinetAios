// 团队进化 2:团队模板 + assemble_team —— 一个要求自动组建领域团队(成员绑定角色库 + 阶段计划 + 验收标准)。
// 钉五件事:①模板解析(显式 template > domain > goal 关键词;四领域各命中)②模板自洽性(角色存在/阶段引用成员/依赖合法)
// ③planTeamAssembly(goal 替换/预算截断/验收标准)④system prompt 路由规则 + 工具注册
// ⑤assemble_team 端到端:实例化团队成员/黑板/元数据,返回可直接交给 workflow_run 的 stages。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-playbook-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import * as store from '../../src/main/store';
import {
  BUILTIN_PLAYBOOKS, listPlaybooks, getPlaybook, resolvePlaybook,
  planTeamAssembly, playbookCatalogText, teamPlaybookSection, DEFAULT_TEAM_BUDGET,
} from '../../src/main/team-playbooks';
import { getRole } from '../../src/main/agent-roles';
import { validateStages } from '../../src/main/workflow-job';
import { getBoard } from '../../src/main/blackboard';
import { getTeamMeta, resetTeamMetaForTest } from '../../src/main/team-meta';
import { builtinTools } from '../../src/main/tools';
import { toolGroupOf } from '../../src/main/tool-catalog';

store.initStore();

test('resolvePlaybook:显式 template > domain > goal 关键词;四个领域各命中;无关目标返回 null', () => {
  assert.equal(resolvePlaybook({ template: 'content', domain: 'dev', goal: 'x' })!.id, 'content', 'template 优先于 domain');
  assert.equal(resolvePlaybook({ domain: 'dev', goal: '写篇推广文章' })!.id, 'dev', 'domain 优先于关键词');
  // goal 关键词路由(用户原话风格)
  assert.equal(resolvePlaybook({ goal: '给新品做上市推广,把落地页文案也写出来' })!.id, 'marketing');
  assert.equal(resolvePlaybook({ goal: '把登录模块改成支持 SSO' })!.id, 'dev');
  assert.equal(resolvePlaybook({ goal: '帮我调研一下 2026 年 AI 编程助手的行业格局,要可行性分析' })!.id, 'research');
  assert.equal(resolvePlaybook({ goal: '写一篇关于远程办公的长文文章' })!.id, 'content');
  assert.equal(resolvePlaybook({ goal: '你好' }), null, '无关键词不硬凑');
  assert.equal(resolvePlaybook({ domain: 'unknown', goal: '' }), null);
  assert.equal(getPlaybook('DEV')!.id, 'dev', '大小写不敏感');
  assert.equal(getPlaybook('nope'), null);
  assert.equal(listPlaybooks().length, BUILTIN_PLAYBOOKS.length);
});

test('模板自洽性:每个模板成员 role 都能在角色库命中;阶段引用的成员存在;stages 通过 workflow 校验', () => {
  for (const pb of BUILTIN_PLAYBOOKS) {
    const names = new Set(pb.members.map((m) => m.name));
    assert.equal(names.size, pb.members.length, `${pb.id}: 成员名不重复`);
    assert.ok(pb.members.length <= pb.budget.maxMembers, `${pb.id}: 成员数不超过模板预算`);
    assert.ok(pb.stages.length <= pb.budget.maxStages, `${pb.id}: 阶段数不超过模板预算`);
    assert.ok(pb.acceptance.length > 0, `${pb.id}: 应有验收标准`);
    for (const m of pb.members) {
      const role = getRole(m.role);
      assert.ok(!!role, `${pb.id}: 成员 ${m.name} 的角色 ${m.role} 应在角色库`);
      assert.equal(role!.id, m.role, `${pb.id}: role 字段应直接是角色 id`);
    }
    for (const st of pb.stages) {
      assert.ok(st.members.length > 0, `${pb.id}/${st.label}: 阶段非空`);
      for (const n of st.members) assert.ok(names.has(n), `${pb.id}/${st.label}: 成员 ${n} 必须已声明`);
      assert.ok(st.prompt.includes('{goal}'), `${pb.id}/${st.label}: prompt 含 {goal} 占位符`);
    }
    const v = validateStages(pb.stages.map((s) => ({ label: s.label, members: s.members.map((n) => ({ name: n, prompt: 'p' })), depends_on: s.depends_on })), 't');
    assert.equal(v.error, undefined, `${pb.id}: 阶段图应通过 validateStages(${v.error ?? ''})`);
  }
});

test('planTeamAssembly:goal 替换、分工与验收标准写入 stage prompt、预算截断、标题生成', () => {
  const dev = getPlaybook('dev')!;
  const plan = planTeamAssembly(dev, '把登录模块改成支持 SSO', { roleTitleOf: (id) => getRole(id)?.name ?? null });
  assert.equal(plan.playbookId, 'dev');
  assert.ok(plan.title.startsWith('开发团队: ') && plan.title.includes('SSO'), plan.title);
  assert.equal(plan.members.length, 5);
  assert.equal(plan.members.find((m) => m.name === 'reviewer')!.roleTitle, '代码评审');
  const impl = plan.stages.find((s) => s.label === '实现')!;
  assert.ok(impl.members.length === 2, '实现阶段应有 backend+frontend');
  for (const m of impl.members) {
    assert.ok(m.prompt.includes('把登录模块改成支持 SSO'), 'goal 应替换进 stage prompt');
    assert.ok(m.prompt.includes('本阶段分工'), '应含分工');
    assert.ok(m.prompt.includes('验收标准'), '应含验收标准');
  }

  // 预算截断:maxMembers=2 → 只留前 2 个成员(architect/backend) → 仅"方案设计"(architect) 有成员;"实现"含 backend 仍在(只剩 backend)
  const small = planTeamAssembly(dev, 'x', { budget: { maxMembers: 2, maxStages: 2 } });
  assert.equal(small.members.length, 2);
  assert.ok(small.stages.length <= 2);
  assert.ok(small.stages.every((s) => s.members.every((m) => ['architect', 'backend'].includes(m.name))), '被裁掉的成员不出现在阶段里');
  assert.ok(small.stages.some((s) => s.label === '方案设计'));

  // budget 语义:省略字段回落默认,0/非法(负数/NaN)回落默认;maxUsd=0 保留为不设限
  const b = planTeamAssembly(dev, 'x', { budget: { maxUsd: 0, maxMembers: -3, maxStages: NaN } }).budget;
  assert.equal(b.maxUsd, 0);
  assert.equal(b.maxMembers, DEFAULT_TEAM_BUDGET.maxMembers);
  assert.equal(b.maxStages, DEFAULT_TEAM_BUDGET.maxStages);
});

test('system prompt 路由规则 + 工具注册:assemble_team 在 agents 分组,描述含四个模板', () => {
  const sec = teamPlaybookSection();
  for (const s of ['assemble_team', 'domain: "dev"', 'domain: "marketing"', 'domain: "research"', 'domain: "content"', 'workflow_run']) {
    assert.ok(sec.includes(s), `路由规则应含 ${s}`);
  }
  assert.ok(playbookCatalogText().includes('开发团队') && playbookCatalogText().includes('市场营销团队'));
  const tools = builtinTools();
  const t = tools.find((x) => x.name === 'assemble_team');
  assert.ok(!!t, '应注册 assemble_team');
  assert.ok(t!.description.includes('开发团队') && t!.description.includes('research'), '描述含模板目录');
  assert.equal(toolGroupOf('assemble_team'), 'agents');
  assert.equal(toolGroupOf('spawn_team'), 'agents');
});

test('assemble_team 端到端:营销目标 → 实例化 5 人团队(角色 id 落库)+ 黑板 + 元数据 + 可交 workflow_run 的 stages', async () => {
  resetTeamMetaForTest();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-proj-'));
  const t = builtinTools().find((x) => x.name === 'assemble_team')!;
  const ctx = { cwd, confirm: async () => true, convId: 'c-assemble' };
  const raw = await t.run({ goal: '给新品做上市推广,把落地页文案也写出来', domain: 'marketing' }, ctx);
  const out = JSON.parse(raw) as {
    team_id: string; template: string; domain: string; title: string;
    members: Array<{ name: string; role: string; roleTitle: string | null }>;
    stages: Array<{ label: string; members: Array<{ name: string; prompt: string }>; depends_on?: string[] }>;
    acceptance: string[]; budget: { maxMembers: number; maxStages: number; maxUsd: number };
  };
  assert.ok(out.team_id.startsWith('conv:c-assemble:team:'), out.team_id);
  assert.equal(out.template, 'marketing');
  assert.equal(out.domain, 'marketing');
  assert.equal(out.members.length, 5);
  assert.deepEqual(out.members.map((m) => m.role), ['marketing-strategist', 'market-researcher', 'copywriter', 'visual-designer', 'channel-analyst']);
  assert.equal(out.members[0]!.roleTitle, '营销策略');
  assert.equal(out.stages.length, 4);
  assert.ok(out.stages[0]!.members.some((m) => m.prompt.includes('给新品做上市推广')), 'stage prompt 含 goal');
  assert.ok(out.acceptance.length >= 2);
  assert.equal(out.budget.maxMembers, 6);

  // 落库:5 个 member,role 列存角色 id(后续 runMember 据此套用角色提示词)
  const rows = store.listTeamMembers(out.team_id);
  assert.equal(rows.length, 5);
  assert.equal(rows.find((r) => r.name === 'copywriter')!.role, 'copywriter');
  assert.ok(!!getBoard(out.team_id), '应预建共享黑板');
  const meta = getTeamMeta(out.team_id)!;
  assert.equal(meta.template, 'marketing');
  assert.equal(meta.domain, 'marketing');
  assert.equal(meta.convId, 'c-assemble');
  assert.equal(meta.budget.maxUsd, 3);
  assert.ok(meta.goal.includes('上市推广'));
  // stages 可直接通过 workflow 校验
  const v = validateStages(out.stages.map((s) => ({ label: s.label, members: s.members, depends_on: s.depends_on })), out.team_id);
  assert.equal(v.error, undefined, v.error ?? '');

  // team_close 清理元数据与成员
  const closeTool = builtinTools().find((x) => x.name === 'team_close')!;
  await closeTool.run({ team_id: out.team_id }, ctx);
  assert.equal(getTeamMeta(out.team_id), undefined);
  assert.equal(store.listTeamMembers(out.team_id).length, 0);

  // 无模板命中 → 明确回报可选模板,不静默造队
  const miss = await t.run({ goal: '打个招呼', domain: 'unknown' }, ctx);
  assert.ok(miss.includes('没有匹配的团队模板') && miss.includes('dev') && miss.includes('marketing'), miss);
  // budget 参数覆盖生效
  const custom = JSON.parse(await t.run({ goal: '写代码修 bug', template: 'dev', title: '自定义名', budget: { maxUsd: 1.5, maxStages: 2 } }, ctx)) as typeof out;
  assert.equal(custom.title, '自定义名');
  assert.equal(custom.budget.maxUsd, 1.5);
  assert.equal(custom.stages.length, 2);
});

void run();
