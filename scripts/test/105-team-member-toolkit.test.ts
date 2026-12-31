// 团队进化 3:角色工具包与写权限分层(方案 B:dev 成员在独立 worktree 中可写)。
// 钉六件事:①memberTools 工具矩阵(readonly/visual/dev 各自工具,且任何工具包都不含递归组队工具)
// ②dev 成员端到端:write_file 落在 worktree 而非源仓库,回答附改动摘要,worktree 信息随返回值带出
// ③非 git 仓库 / 无 teamId → dev 成员退回只读并明确告知 ④visual 成员拿到浏览器/截图工具
// ⑤team_diff 看补丁、team_merge 合回主工作区并清理 worktree(冲突/重复合回有明确回报)⑥cleanup 清理。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-toolkit-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import { memberTools, builtinTools } from '../../src/main/tools';
import { runMember } from '../../src/main/teams';
import { setWorktreeRoot } from '../../src/main/worktree';
import { cleanupTeamWorktrees, resetTeamWorktreesForTest, memberWorktree } from '../../src/main/team-worktree';
import type { ChatMsg, ConfigSnapshot } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { TeamMember } from '../../src/main/store';

const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-wt-'));
setWorktreeRoot(wtRoot);

const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
const FORBIDDEN = ['dispatch_agent', 'assemble_team', 'spawn_team', 'team_broadcast', 'team_send', 'team_merge', 'team_diff', 'team_close', 'workflow_run', 'workflow_job'];

function makeMember(teamId: string, role: string, name = 'm1'): TeamMember {
  return {
    team_id: teamId, member_id: name, name, role, history: '[]',
    last_message: null, last_result: null, status: 'idle', created_at: 0, updated_at: 0,
  };
}

type Step = { content?: string; tool?: { name: string; args: Record<string, unknown> } };
function makeProvider(script: Step[]): { provider: Provider; calls: Array<{ messages: ChatMsg[]; toolNames: string[] }> } {
  let i = 0;
  const calls: Array<{ messages: ChatMsg[]; toolNames: string[] }> = [];
  const provider: Provider = {
    async streamComplete(messages, tools): Promise<Completion> {
      calls.push({ messages, toolNames: tools.map((t) => t.function.name) });
      const step = script[Math.min(i, script.length - 1)];
      i++;
      if (step.tool) {
        const args = JSON.stringify(step.tool.args);
        const id = `c${i}`;
        return {
          content: '',
          toolCalls: [{ id, name: step.tool.name, arguments: args }],
          tokensIn: 10, tokensOut: 5,
          rawAssistant: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: step.tool.name, arguments: args } }] },
        };
      }
      const content = step.content ?? '';
      return { content, toolCalls: [], tokensIn: 10, tokensOut: 5, rawAssistant: { role: 'assistant', content } };
    },
  };
  return { provider, calls };
}

function baseRunOpts(provider: Provider, cwd: string, teamId?: string) {
  return {
    provider, snap, signal: new AbortController().signal, cwd,
    confirm: async () => true, convId: 'c-toolkit', teamId,
  };
}

test('memberTools 工具矩阵:readonly/visual/dev 各取所需,任何工具包都不含递归组队工具', () => {
  const namesOf = (toolkit: 'readonly' | 'research' | 'visual' | 'dev', writable = false): string[] =>
    memberTools({ teamId: 't-x', toolkit, writable }).map((t) => t.name);
  const ro = namesOf('readonly');
  assert.ok(ro.includes('read_file') && ro.includes('web_search') && ro.includes('git_diff'));
  assert.ok(!ro.includes('write_file') && !ro.includes('shell') && !ro.includes('edit_file'));
  assert.deepEqual(namesOf('research').sort(), ro.sort(), 'research 与 readonly 同一只读集(含 web_fetch/web_search)');
  // 未传 writable 的 dev 仍是只读(非隔离环境不可写)
  assert.deepEqual(namesOf('dev', false).sort(), ro.sort());
  const devW = namesOf('dev', true);
  assert.ok(devW.includes('write_file') && devW.includes('edit_file') && devW.includes('shell'));
  assert.ok(devW.includes('read_file') && devW.includes('kinet_bb_read'), '可写成员仍保留读与黑板');
  const vis = namesOf('visual');
  for (const t of ['browser_navigate', 'browser_screenshot', 'screenshot', 'verify_visual', 'video_gen']) {
    assert.ok(vis.includes(t), `visual 工具包应含 ${t}`);
  }
  assert.ok(!vis.includes('write_file') && !vis.includes('shell'), 'visual 工具包不给写/shell');
  for (const [toolkit, writable] of [['readonly', false], ['visual', false], ['dev', true]] as const) {
    const names = namesOf(toolkit, writable);
    for (const f of FORBIDDEN) assert.ok(!names.includes(f), `${toolkit} 工具包不应含 ${f}(防递归组队/自行合回)`);
  }
});

test('dev 成员端到端(git 仓库):write_file 落在独立 worktree;sandbox=workspaceWrite;回答带改动摘要;team_diff/team_merge 合回', async () => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { return; } // 无 git 环境跳过
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-repo-'));
  const git = (args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@t.local']);
  git(['config', 'user.name', 'tester']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  const teamId = 'conv:c-toolkit:team:dev1';
  resetTeamWorktreesForTest();
  const { provider, calls } = makeProvider([
    { tool: { name: 'write_file', args: { path: 'src/new.txt', content: 'hello from member\n' } } },
    { content: '已完成实现:新增 src/new.txt。' },
  ]);
  const r = await runMember({
    member: makeMember(teamId, 'backend-dev', 'backend'),
    userMessage: '在 src/new.txt 写一段内容',
    runOpts: baseRunOpts(provider, repo, teamId),
  });

  // 1) 工具与沙箱:可写成员有 write_file/shell 且不含递归工具;system prompt 说明在独立 worktree 工作
  assert.ok(calls[0]!.toolNames.includes('write_file') && calls[0]!.toolNames.includes('shell'), 'dev 成员应拿到写工具');
  for (const f of FORBIDDEN) assert.ok(!calls[0]!.toolNames.includes(f), `成员不应有 ${f}`);
  const sys = String(calls[0]!.messages[0]?.content ?? '');
  assert.ok(sys.includes('独立 git worktree'), 'system prompt 应说明 worktree 隔离');
  assert.ok(sys.includes('角色设定:后端工程师'), '仍套用角色提示词(进化 1)');

  // 2) 写落在 worktree,源仓库未被改动
  assert.ok(!!r.worktree, '应返回 worktree 概况');
  assert.ok(r.worktree!.cwd.startsWith(wtRoot), `worktree 应在隔离根下: ${r.worktree!.cwd}`);
  assert.ok(fs.existsSync(path.join(r.worktree!.cwd, 'src', 'new.txt')), '文件写在 worktree 内');
  assert.ok(!fs.existsSync(path.join(repo, 'src', 'new.txt')), '源仓库在合回前不应出现该文件');
  assert.equal(r.worktree!.files, 1);
  assert.equal(r.worktree!.added, 1);
  assert.equal(r.worktree!.deleted, 0);

  // 3) 回答带改动摘要(下一阶段 reviewer / 主 agent 可见)
  assert.ok(r.answer.includes('已完成实现'));
  assert.ok(r.answer.includes('[工作区改动] 1 个文件 +1/-0'), r.answer);
  assert.ok(r.answer.includes('src/new.txt') && r.answer.includes('team_merge'));

  // 4) team_diff 看得到补丁;team_merge 合回主工作区并清理 worktree
  const tools = builtinTools();
  const diffTool = tools.find((t) => t.name === 'team_diff')!;
  const mergeTool = tools.find((t) => t.name === 'team_merge')!;
  const ctx = { cwd: repo, confirm: async () => true };
  const diffOut = await diffTool.run({ team_id: teamId, member_name: 'backend' }, ctx);
  assert.ok(diffOut.includes('src/new.txt') && diffOut.includes('+hello from member'), diffOut);

  const m1 = await mergeTool.run({ team_id: teamId, member_name: 'backend' }, ctx);
  assert.ok(m1.startsWith('✅ 已把 backend 的改动合回主工作区(1 个文件)'), m1);
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'new.txt'), 'utf8'), 'hello from member\n');
  assert.ok(!fs.existsSync(r.worktree!.path), '合回成功后 worktree 目录应被清理');
  assert.equal(memberWorktree(teamId, 'backend'), undefined, '注册表条目应删除');

  // 5) 无 worktree 时 team_diff / team_merge 给明确说明
  const m2 = await mergeTool.run({ team_id: teamId, member_name: 'backend' }, ctx);
  assert.ok(m2.includes('没有可合回的 worktree'), m2);
  const d2 = await diffTool.run({ team_id: teamId, member_name: 'backend' }, ctx);
  assert.ok(d2.includes('没有 worktree'), d2);
});

test('非 git 仓库 / 无 teamId:dev 成员退回只读(不创建 worktree,不提供写工具),system prompt 明确告知', async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-plain-'));
  const teamId = 'conv:c-toolkit:team:nogit';
  resetTeamWorktreesForTest();
  const { provider, calls } = makeProvider([{ content: '只读模式:建议新增 src/new.txt(补丁略)' }]);
  const r = await runMember({
    member: makeMember(teamId, 'backend-dev', 'backend'),
    userMessage: '改代码',
    runOpts: baseRunOpts(provider, plain, teamId),
  });
  assert.equal(r.worktree, null);
  assert.ok(!calls[0]!.toolNames.includes('write_file') && !calls[0]!.toolNames.includes('shell'), '非 git 仓库不提供写工具');
  const sys = String(calls[0]!.messages[0]?.content ?? '');
  assert.ok(sys.includes('无法为你隔离工作区') && sys.includes('只读方式'), sys.slice(0, 200));
  assert.equal(memberWorktree(teamId, 'backend'), undefined);

  // 无 teamId(不在团队上下文)同样退回只读
  const { provider: p2, calls: c2 } = makeProvider([{ content: '只读' }]);
  const r2 = await runMember({
    member: makeMember('t-free', 'frontend-dev', 'frontend'),
    userMessage: '改代码',
    runOpts: baseRunOpts(p2, plain),
  });
  assert.equal(r2.worktree, null);
  assert.ok(!c2[0]!.toolNames.includes('write_file'));
  assert.ok(String(c2[0]!.messages[0]?.content ?? '').includes('无法隔离工作区'));
});

test('visual 角色(visual-designer)工具包走目录懒加载:首轮核心+检索,tool_search 后拿到截图/浏览器工具;copywriter 仍是纯只读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-vis-'));
  // B 方案后成员统一走 planToolset:visual 包扩展工具多 → 首轮只暴露核心只读 + tool_search/tool_help,
  // 模型经两次 tool_search 启用截图/浏览器工具后,下一轮 toolDefs 就能看到它们。
  const { provider, calls } = makeProvider([
    { tool: { name: 'tool_search', args: { query: 'screenshot' } } },
    { tool: { name: 'tool_search', args: { query: 'browser_navigate' } } },
    { content: '视觉方案:...' },
  ]);
  await runMember({
    member: makeMember('t-vis', 'visual-designer', 'designer'),
    userMessage: '看一眼首页',
    runOpts: baseRunOpts(provider, dir, 't-vis'),
  });
  const visTools = calls[0]!.toolNames;
  assert.ok(visTools.includes('tool_search') && visTools.includes('read_file'), 'visual 成员首轮含核心只读 + tool_search');
  assert.ok(!visTools.includes('screenshot') && !visTools.includes('browser_navigate'), 'visual 专属工具初始收进目录(不再一次性全量暴露)');
  assert.ok(!visTools.includes('write_file') && !visTools.includes('shell'));
  const after = calls[calls.length - 1]!.toolNames;
  assert.ok(after.includes('screenshot') && after.includes('browser_navigate'), 'tool_search 后 visual 专属工具启用并暴露给模型');
  assert.ok(String(calls[0]!.messages[0]?.content ?? '').includes('角色设定:视觉设计'));

  const { provider: p2, calls: c2 } = makeProvider([{ content: '文案' }]);
  await runMember({
    member: makeMember('t-vis', 'copywriter', 'writer'),
    userMessage: '写标题',
    runOpts: baseRunOpts(p2, dir, 't-vis'),
  });
  const cwTools = c2[0]!.toolNames;
  assert.ok(cwTools.includes('web_search') && !cwTools.includes('screenshot') && !cwTools.includes('write_file'));
});

test('cleanupTeamWorktrees:清理团队全部成员 worktree(team_close 调用),不影响其他团队', async () => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { return; }
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-repo2-'));
  const git = (args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 't@t.local']);
  git(['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);

  resetTeamWorktreesForTest();
  const { provider } = makeProvider([{ content: 'done' }]);
  const r1 = await runMember({ member: makeMember('t-clean-1', 'backend-dev', 'be'), userMessage: 'x', runOpts: baseRunOpts(provider, repo, 't-clean-1') });
  const r2 = await runMember({ member: makeMember('t-clean-1', 'qa', 'qa'), userMessage: 'x', runOpts: baseRunOpts(provider, repo, 't-clean-1') });
  const r3 = await runMember({ member: makeMember('t-clean-2', 'frontend-dev', 'fe'), userMessage: 'x', runOpts: baseRunOpts(provider, repo, 't-clean-2') });
  assert.ok(!!r1.worktree && !!r2.worktree && !!r3.worktree);
  assert.notEqual(r1.worktree!.path, r2.worktree!.path, '同团队不同成员各自独立 worktree');
  assert.ok(fs.existsSync(r1.worktree!.path) && fs.existsSync(r2.worktree!.path) && fs.existsSync(r3.worktree!.path));

  const n = cleanupTeamWorktrees('t-clean-1');
  assert.equal(n, 2, '只清理 t-clean-1 的两个成员');
  assert.ok(!fs.existsSync(r1.worktree!.path) && !fs.existsSync(r2.worktree!.path));
  assert.ok(fs.existsSync(r3.worktree!.path), '其他团队的 worktree 不动');
  assert.equal(memberWorktree('t-clean-1', 'be'), undefined);
  assert.ok(!!memberWorktree('t-clean-2', 'fe'));
  cleanupTeamWorktrees('t-clean-2');
  resetTeamWorktreesForTest();
});

void run();
