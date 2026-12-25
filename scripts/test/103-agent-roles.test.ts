// 团队进化 1:角色库 —— 内置角色目录 + 用户级/项目级自定义角色 + 角色提示词注入。
// 钉五件事:①内置角色完整(至少覆盖 dev/marketing),id 唯一,字段齐备
// ②getRole 按 id/中文名/含 id 的复合文本命中;未命中返回 null ③用户级/项目级 .md 解析与优先级覆盖
// ④扫描边界(超大/空正文跳过、每目录上限)⑤spawn_team/dispatch_agent 描述注入角色目录 + runMember 端到端套用角色提示词。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-agent-roles-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import {
  BUILTIN_ROLES, listRoles, getRole, roleCatalogText, rolePromptAddon,
  invalidateRoles, MAX_ROLE_FILE_BYTES, MAX_ROLES_PER_DIR,
} from '../../src/main/agent-roles';
import { builtinTools } from '../../src/main/tools';
import { runMember } from '../../src/main/teams';
import type { ChatMsg, ConfigSnapshot } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { TeamMember } from '../../src/main/store';

const USER_ROLES = path.join(tmpHome, '.kinetaios', 'agents');

function writeRole(dir: string, slug: string, md: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${slug}.md`);
  fs.writeFileSync(f, md, 'utf8');
  return f;
}

test('内置角色目录:覆盖 dev/marketing/research/general,id 唯一且字段齐备', () => {
  const ids = BUILTIN_ROLES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, '角色 id 不应重复');
  for (const must of ['architect', 'backend-dev', 'frontend-dev', 'code-reviewer', 'qa', 'marketing-strategist', 'market-researcher', 'copywriter', 'visual-designer', 'channel-analyst', 'researcher', 'planner', 'data-analyst']) {
    assert.ok(ids.includes(must), `应内置角色 ${must}`);
  }
  const domains = new Set(BUILTIN_ROLES.map((r) => r.domain));
  for (const d of ['dev', 'marketing', 'research', 'general']) assert.ok(domains.has(d), `应覆盖领域 ${d}`);
  for (const r of BUILTIN_ROLES) {
    assert.ok(r.name.trim().length > 0 && r.description.trim().length > 0, `${r.id} 应有 name/description`);
    assert.ok(r.systemPrompt.trim().length > 20, `${r.id} 应有实质 systemPrompt`);
    assert.ok(r.deliverables.trim().length > 0, `${r.id} 应有 deliverables`);
    assert.ok(['readonly', 'research', 'visual', 'dev'].includes(r.toolkit), `${r.id} toolkit 合法`);
    assert.ok(['cheap', 'standard', 'deep'].includes(r.modelTier), `${r.id} modelTier 合法`);
    assert.equal(r.source, 'builtin');
  }
  // 营销团队的角色工具包都属于 readonly/research/visual(不误发写权限)
  for (const id of ['copywriter', 'market-researcher', 'channel-analyst']) {
    assert.notEqual(getRole(id)!.toolkit, 'dev', `${id} 不应是 dev 工具包`);
  }
  // code-reviewer 交付物含结构化 verdict
  assert.ok(getRole('code-reviewer')!.deliverables.includes('VERDICT'));
});

test('getRole:按 id / 中文名 / 复合职责文本命中,未知角色返回 null;rolePromptAddon 仅命中时追加', () => {
  assert.equal(getRole('backend-dev')!.id, 'backend-dev');
  assert.equal(getRole('BACKEND-DEV')!.id, 'backend-dev', '应大小写不敏感');
  assert.equal(getRole('代码评审')!.id, 'code-reviewer', '中文名精确命中');
  assert.equal(getRole('copywriter(主打落地页)')!.id, 'copywriter', '含 id 的复合文本命中');
  assert.equal(getRole('安全评审,重点看权限边界'), null, '自定义职责文本不强行匹配');
  assert.equal(getRole(''), null);
  assert.equal(rolePromptAddon('前端模块探查'), '', '未命中返回空串(兼容旧行为)');
  const addon = rolePromptAddon('copywriter');
  assert.ok(addon.includes('角色设定') && addon.includes('文案策划') && addon.includes('交付物要求'), addon);
  assert.ok(addon.includes(getRole('copywriter')!.deliverables));
});

test('用户级/项目级自定义角色:frontmatter 解析、project > user > builtin 覆盖、~/.claude/agents 兼容', () => {
  // 用户级覆写内置 copywriter
  writeRole(USER_ROLES, 'copywriter', `---\nname: copywriter\ndescription: 自定义文案\ndomain: marketing\ntools: research\nmodel: deep\ndeliverables: 三条备选标题\n---\n你是公司的专属文案,风格克制。\n`);
  // 用户级新角色
  writeRole(USER_ROLES, 'sec-reviewer', `---\nname: security-reviewer\ndescription: 安全评审\ndomain: dev\ntools: readonly\nmodel: deep\ndeliverables: 风险清单(严重度/位置/修复)\n---\n你是安全评审员,重点检查权限与注入。\n`);
  // CC 风格 frontmatter:model: opus → deep
  writeRole(path.join(tmpHome, '.claude', 'agents'), 'cc-auditor', `---\nname: cc-auditor\ndescription: CC 审计角色\nmodel: opus\ntools: Read, Grep\n---\n你是审计员。\n`);
  // 项目级覆写 security-reviewer
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-agent-roles-proj-'));
  writeRole(path.join(proj, '.kinetaios', 'agents'), 'security-reviewer', `---\nname: security-reviewer\ndescription: 项目安全评审\ndomain: dev\ntools: dev\n---\n你是本项目专属安全评审,熟悉本地权限模型。\n`);
  invalidateRoles();

  const cw = getRole('copywriter')!;
  assert.equal(cw.source, 'user', '用户级应覆盖内置');
  assert.equal(cw.toolkit, 'research');
  assert.equal(cw.modelTier, 'deep');
  assert.ok(cw.systemPrompt.includes('公司的专属文案'));

  const sr = getRole('security-reviewer', proj)!;
  assert.equal(sr.source, 'project', '项目级应覆盖用户级');
  assert.equal(sr.toolkit, 'dev');
  assert.ok(sr.systemPrompt.includes('本项目专属'));
  // 不传 cwd → 看不到项目级,回落到用户级
  assert.equal(getRole('security-reviewer')!.source, 'user');

  const cc = getRole('cc-auditor')!;
  assert.equal(cc.modelTier, 'deep', 'opus 映射 deep');
  assert.equal(cc.toolkit, 'readonly', '不认识的工具列表回落 readonly');

  // 清理用户级覆写,后续用例不受影响
  fs.rmSync(USER_ROLES, { recursive: true, force: true });
  invalidateRoles();
});

test('扫描边界:超大文件/空正文跳过,每目录最多 200 条;roleCatalogText 受 domain 与 maxChars 约束', () => {
  assert.equal(MAX_ROLE_FILE_BYTES, 128 * 1024);
  assert.equal(MAX_ROLES_PER_DIR, 200);
  const dir = path.join(tmpHome, '.kinetaios', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'huge.md'), `---\nname: huge-role\n---\n${'x'.repeat(MAX_ROLE_FILE_BYTES + 1024)}`, 'utf8');
  fs.writeFileSync(path.join(dir, 'empty.md'), `---\nname: empty-role\ndescription: 没正文\n---\n   \n`, 'utf8');
  for (let i = 0; i < MAX_ROLES_PER_DIR + 3; i++) {
    fs.writeFileSync(path.join(dir, `cap-${String(i).padStart(3, '0')}.md`), `---\nname: zcap-${i}\n---\nbody ${i}\n`, 'utf8');
  }
  invalidateRoles();
  const ids = listRoles().map((r) => r.id);
  assert.ok(!ids.includes('huge-role'), '超大角色文件应跳过');
  assert.ok(!ids.includes('empty-role'), '空正文角色应跳过');
  const capped = ids.filter((id) => id.startsWith('zcap-'));
  assert.equal(capped.length, MAX_ROLES_PER_DIR, `每目录最多 ${MAX_ROLES_PER_DIR} 条`);
  assert.ok(ids.includes('zcap-0'), '排序靠前的保留');
  assert.ok(!ids.includes('zcap-202'), '超出上限的丢弃');

  const devCat = roleCatalogText(undefined, { domain: 'dev' });
  assert.ok(devCat.includes('architect') && !devCat.includes('copywriter'), 'domain 过滤只保留 dev');
  const short = roleCatalogText(undefined, { maxChars: 120 });
  assert.ok(short.length > 0 && short.length <= 130, `maxChars 截断:${short.length}`);
  assert.ok(short.split('\n').every((l) => l.startsWith('- [')), '输出一行一个角色');
  // 恢复干净的用户角色目录
  fs.rmSync(dir, { recursive: true, force: true });
  invalidateRoles();
});

test('spawn_team / dispatch_agent 的工具描述注入角色目录(模型选角色时无需先探查)', () => {
  invalidateRoles();
  const tools = builtinTools();
  const spawn = tools.find((t) => t.name === 'spawn_team')!;
  const dispatch = tools.find((t) => t.name === 'dispatch_agent')!;
  assert.ok(spawn.description.includes('可用角色目录') && spawn.description.includes('code-reviewer') && spawn.description.includes('copywriter'), 'spawn_team 描述应带角色目录');
  assert.ok(dispatch.description.includes('可用角色目录') && dispatch.description.includes('market-researcher'), 'dispatch_agent 描述应带角色目录');
  const props = (dispatch.parameters as { properties: Record<string, unknown> }).properties;
  assert.ok('role' in props, 'dispatch_agent 应有 role 参数');
});

test('runMember 端到端:role 命中角色→system prompt 追加角色设定与交付物;未知角色保持原样', async () => {
  const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
  let captured: ChatMsg[] = [];
  const provider: Provider = {
    async streamComplete(messages): Promise<Completion> {
      captured = messages;
      const content = 'VERDICT: PASS\n无阻塞问题。';
      return { content, toolCalls: [], tokensIn: 10, tokensOut: 5, rawAssistant: { role: 'assistant', content } };
    },
  };
  const mk = (role: string): TeamMember => ({
    team_id: 't-r', member_id: 'm1', name: '评审员', role, history: '[]',
    last_message: null, last_result: null, status: 'idle', created_at: 0, updated_at: 0,
  });
  const runOpts = {
    provider, snap, signal: new AbortController().signal, cwd: process.cwd(),
    confirm: async () => true, convId: 'c-role',
  };

  const r1 = await runMember({ member: mk('code-reviewer'), userMessage: '评审这次改动', runOpts });
  assert.ok(r1.answer.includes('VERDICT: PASS'));
  const sys1 = String(captured[0]?.content ?? '');
  assert.ok(sys1.includes('角色设定:代码评审'), '命中角色应注入角色设定');
  assert.ok(sys1.includes('VERDICT: PASS'), '应注入交付物格式要求');
  assert.ok(sys1.includes('你是子 agent'), '仍保留 SUBAGENT_PROMPT 基础');

  const r2 = await runMember({ member: mk('前端模块探查'), userMessage: '看看结构', runOpts });
  const sys2 = String(captured[0]?.content ?? '');
  assert.ok(!sys2.includes('角色设定'), '自定义职责文本不追加角色设定');
  assert.ok(r2.answer.includes('VERDICT: PASS'), '正常返回');
});

void run();
