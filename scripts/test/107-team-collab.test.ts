// 团队进化 5:成员间协作 —— 黑板受控写(kinet_bb_write)/ 成员间提问(team_ask 宿主转发)/ 跨阶段结构化 handoff。
// 钉六件事:①memberTools 协作工具矩阵(所有工具包带 kinet_bb_write + team_ask;被转问成员 ask=false 不给 team_ask;无 teamId 不给)
// ②kinet_bb_write 受控:from 强制取 ctx.memberName(不能冒充)、只追加不改他人内容、重复去重、超长拒绝
// ③team_ask 端到端:宿主转发给目标成员 → 目标成员回答作为工具结果返回;被问成员 history 持久化 + 回答沉淀黑板 + 成本入团队统计
// ④team_ask 边界:不能问自己/不存在成员/每次执行最多 3 次/被问成员不能再提问(无嵌套)
// ⑤buildStageHandoff 结构化交接(角色/状态/截断/黑板交付物序号/交接约定)⑥workflow_run 下一阶段收到结构化交接而非原文拼接。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-team-collab-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import * as store from '../../src/main/store';
import { memberTools, builtinTools } from '../../src/main/tools';
import { runMember } from '../../src/main/teams';
import { ensureBoard, getBoard } from '../../src/main/blackboard';
import { buildStageHandoff } from '../../src/main/team-handoff';
import { getTeamStats, resetTeamMetaForTest } from '../../src/main/team-meta';
import { resetTeamWorktreesForTest } from '../../src/main/team-worktree';
import type { ChatMsg, ConfigSnapshot, AgentEvent } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { TeamMember } from '../../src/main/store';

store.initStore();
resetTeamMetaForTest();
resetTeamWorktreesForTest();

const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
const FORBIDDEN = ['dispatch_agent', 'assemble_team', 'spawn_team', 'team_broadcast', 'team_send', 'team_merge', 'team_diff', 'team_close', 'workflow_run', 'workflow_job'];

function saveMember(teamId: string, name: string, role: string): TeamMember {
  const m: TeamMember = {
    team_id: teamId, member_id: name, name, role, history: '[]',
    last_message: null, last_result: null, status: 'idle', created_at: Date.now(), updated_at: Date.now(),
  };
  store.upsertTeamMember(m);
  return m;
}

type Step = { content?: string; tool?: { name: string; args: Record<string, unknown> } };
function makeProvider(script: Step[]): { provider: Provider; calls: Array<{ messages: ChatMsg[]; toolNames: string[] }> } {
  let i = 0;
  const calls: Array<{ messages: ChatMsg[]; toolNames: string[] }> = [];
  const provider: Provider = {
    async streamComplete(messages, tools): Promise<Completion> {
      calls.push({ messages, toolNames: tools.map((t) => t.function.name) });
      const step = script[Math.min(i, script.length - 1)] ?? { content: '' };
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

function baseRunOpts(provider: Provider, cwd: string, teamId: string) {
  return {
    provider, snap, signal: new AbortController().signal, cwd,
    confirm: async () => true, convId: 'c-collab', teamId,
  };
}

function toolResults(history: ChatMsg[]): string[] {
  return history.filter((m) => m.role === 'tool').map((m) => String(m.content ?? ''));
}

test('memberTools 协作工具矩阵:黑板受控写 + 成员提问按条件发放,仍不含递归组队/合回工具', () => {
  for (const [toolkit, writable] of [['readonly', false], ['research', false], ['visual', false], ['dev', false], ['dev', true]] as const) {
    const names = memberTools({ teamId: 't-collab', toolkit, writable }).map((t) => t.name);
    assert.ok(names.includes('kinet_bb_read') && names.includes('kinet_bb_write'), `${toolkit}/${writable}: 应带黑板读写`);
    assert.ok(names.includes('team_ask'), `${toolkit}/${writable}: 应带 team_ask`);
    for (const f of FORBIDDEN) assert.ok(!names.includes(f), `${toolkit}/${writable} 不应含 ${f}`);
  }
  // 被转问成员(ask=false):保留黑板写,不给 team_ask(防嵌套提问)
  const asked = memberTools({ teamId: 't-collab', toolkit: 'readonly', ask: false }).map((t) => t.name);
  assert.ok(asked.includes('kinet_bb_write') && asked.includes('kinet_bb_read'));
  assert.ok(!asked.includes('team_ask'), '被问成员不能再提问');
  // 无 teamId(非团队上下文):既无黑板写也无 team_ask
  const free = memberTools({ toolkit: 'readonly' }).map((t) => t.name);
  assert.ok(!free.includes('kinet_bb_write') && !free.includes('team_ask'));
  // 主 agent 内置工具不含成员专用的 kinet_bb_write / team_ask(由成员工具包构建)
  const builtinNames = builtinTools().map((t) => t.name);
  assert.ok(!builtinNames.includes('kinet_bb_write') && !builtinNames.includes('team_ask'));
  const bbw = memberTools({ teamId: 't-collab' }).find((t) => t.name === 'kinet_bb_write')!;
  assert.equal(bbw.readOnly, undefined, '写黑板是写操作(串行)');
  assert.ok(bbw.description.includes('只能以你自己的成员名追加'));
  const ask = memberTools({ teamId: 't-collab' }).find((t) => t.name === 'team_ask')!;
  assert.ok(ask.description.includes('最多提问 3 次'));
});

test('kinet_bb_write 受控写:from 强制取 ctx.memberName,只追加不改他人内容,去重/超长/冒充被处理', async () => {
  const teamId = 't-bb-1';
  ensureBoard(teamId);
  const tool = memberTools({ teamId }).find((t) => t.name === 'kinet_bb_write')!;
  const ctxOf = (memberName?: string) => ({ cwd: tmpHome, confirm: async () => true, teamId, ...(memberName ? { memberName } : {}) }) as never;

  // ① backend 写 artifact:from=backend,即使 args 里塞了 from 冒充 frontend 也被忽略
  const r1 = await tool.run({ title: 'SSO 接口约定', body: 'POST /auth/sso 换 token', kind: 'artifact', from: 'frontend' }, ctxOf('backend'));
  assert.ok(r1.includes('✅ 已写入黑板 [0] 📦 SSO 接口约定 (by backend, artifact'), r1);
  let notes = getBoard(teamId)!.listNotes();
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.from, 'backend', '冒充无效:作者只看 ctx.memberName');
  assert.equal(notes[0]!.kind, 'artifact');

  // ② frontend 写 note(默认 kind):只追加,不改 backend 已写内容
  const r2 = await tool.run({ title: '前端接入备忘', body: '登录按钮跳转 /auth/sso' }, ctxOf('frontend'));
  assert.ok(r2.includes('✅ 已写入黑板 [1] 📝 前端接入备忘 (by frontend, note'), r2);
  notes = getBoard(teamId)!.listNotes();
  assert.equal(notes.length, 2);
  assert.equal(notes[0]!.body, 'POST /auth/sso 换 token', '他人内容不被修改');
  assert.equal(notes[1]!.from, 'frontend');

  // ③ 同作者+同标题+同正文 → 去重不新增
  const r3 = await tool.run({ title: 'SSO 接口约定', body: 'POST /auth/sso 换 token', kind: 'artifact' }, ctxOf('backend'));
  assert.ok(r3.includes('未重复写入'), r3);
  assert.equal(getBoard(teamId)!.listNotes().length, 2);

  // ④ 同一标题不同正文(同作者) → 追加为新条目,旧条目仍在(不能覆盖)
  const r4 = await tool.run({ title: 'SSO 接口约定', body: '补充:回调地址 /auth/sso/callback', kind: 'artifact' }, ctxOf('backend'));
  assert.ok(r4.includes('✅ 已写入黑板 [2]'), r4);
  notes = getBoard(teamId)!.listNotes();
  assert.equal(notes.length, 3);
  assert.equal(notes[0]!.body, 'POST /auth/sso 换 token', '旧条目不被覆盖');
  assert.equal(notes[2]!.body, '补充:回调地址 /auth/sso/callback');

  // ⑤ 无成员身份 → 拒绝
  const noId = await tool.run({ title: 'x', body: 'y' }, ctxOf());
  assert.ok(noId.includes('没有成员身份,拒绝写黑板'), noId);
  assert.equal(getBoard(teamId)!.listNotes().length, 3);
  // ⑥ 参数校验:缺 title/body、title 过长、body 超 20000 → 明确拒绝且不写
  assert.ok((await tool.run({ title: '', body: 'b' }, ctxOf('backend'))).includes('缺少 title'));
  assert.ok((await tool.run({ title: 't', body: '  ' }, ctxOf('backend'))).includes('缺少 body'));
  assert.ok((await tool.run({ title: 'x'.repeat(121), body: 'b' }, ctxOf('backend'))).includes('title 过长(121 字符,上限 120)'));
  assert.ok((await tool.run({ title: 't', body: 'x'.repeat(20_001) }, ctxOf('backend'))).includes('body 过长(20001 字符,上限 20000)'));
  assert.equal(getBoard(teamId)!.listNotes().length, 3, '非法写入不落黑板');
  // ⑦ 黑板不存在
  const ghost = memberTools({ teamId: 't-no-board' }).find((t) => t.name === 'kinet_bb_write')!;
  assert.ok((await ghost.run({ title: 't', body: 'b' }, ctxOf('backend'))).includes('黑板不存在'));
});

test('team_ask 端到端:宿主转发给目标成员,回答作为工具结果返回;目标 history 持久化 + 回答沉淀黑板 + 成本入团队统计', async () => {
  const teamId = 'conv:c-ask:team:1';
  resetTeamMetaForTest();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-collab-ask-'));
  saveMember(teamId, 'backend', 'backend-dev');
  saveMember(teamId, 'architect', 'architect');
  ensureBoard(teamId);

  const { provider, calls } = makeProvider([
    { tool: { name: 'team_ask', args: { member: 'architect', question: 'SSO 用哪个方案?约束:不能改业务代码' } } },
    { content: '用 oauth2-proxy 侧车,无需改业务代码' },
    { content: '已确认:采用 oauth2-proxy 侧车方案,接下来我按此实现。' },
  ]);
  const backend = store.loadTeamMember(teamId, 'backend')!;
  const r = await runMember({ member: backend, userMessage: '实现 SSO 登录', runOpts: baseRunOpts(provider, cwd, teamId) });

  assert.equal(calls.length, 3, '外层调工具 → 内层回答 → 外层收尾');
  // 外层 backend 拿到协作工具;内层 architect 不能再 team_ask(无嵌套),但有黑板写
  assert.ok(calls[0]!.toolNames.includes('team_ask') && calls[0]!.toolNames.includes('kinet_bb_write'));
  assert.ok(!calls[1]!.toolNames.includes('team_ask'), '被问成员不能再提问');
  assert.ok(calls[1]!.toolNames.includes('kinet_bb_write'));
  for (const f of FORBIDDEN) assert.ok(!calls[0]!.toolNames.includes(f) && !calls[1]!.toolNames.includes(f));
  // 外层 system prompt 说明协作方式;内层收到「来自成员 backend 的提问」+ 角色提示
  assert.ok(String(calls[0]!.messages[0]!.content).includes('# 团队协作') && String(calls[0]!.messages[0]!.content).includes('team_ask'));
  const innerUser = calls[1]!.messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
  assert.ok(innerUser.includes('来自成员 backend 的提问') && innerUser.includes('SSO 用哪个方案'), innerUser.slice(0, 300));
  assert.ok(String(calls[1]!.messages[0]!.content).includes('角色设定'), '被问成员仍套用其角色设定');

  // 回答返回给 backend(工具结果),外层最终回答正常
  assert.ok(r.answer.includes('已确认:采用 oauth2-proxy 侧车方案'), r.answer);
  const toolMsgs = toolResults(r.newHistory);
  assert.ok(toolMsgs.some((t) => t.includes('用 oauth2-proxy 侧车,无需改业务代码')), toolMsgs.join('\n---\n'));

  // 目标成员 history / last_* 持久化(下次 team_send 或阶段执行能续上下文)
  const arch = store.loadTeamMember(teamId, 'architect')!;
  assert.ok(arch.history.includes('oauth2-proxy 侧车'), 'architect 的 history 已持久化');
  assert.ok((arch.last_result ?? '').includes('oauth2-proxy'));
  assert.ok((arch.last_message ?? '').includes('SSO 用哪个方案'));

  // 被问成员的回答自动沉淀黑板(artifact)
  const notes = getBoard(teamId)!.listNotes();
  assert.ok(notes.some((n) => n.from === 'architect' && n.kind === 'artifact' && n.body.includes('oauth2-proxy 侧车')), notes.map((n) => `${n.from}:${n.title}`).join(', '));
  assert.ok(notes.some((n) => n.from === 'backend'), 'backend 的最终结论也沉淀');

  // 成本入团队统计:外层 + 被问成员各计一次成员执行
  const stats = getTeamStats(teamId);
  assert.equal(stats.memberRuns, 2, '被问成员的执行也计入团队运行统计');
  assert.equal(stats.tokens, 45, '外层 2 次调用 30 + 被问成员 1 次 15 = 45 token 全部入账(无 onTeamEvent 也记账)');
});

test('team_ask 边界:不能问自己 / 不存在成员给名册 / 每次执行最多 3 次 / 无提问上下文明确告知', async () => {
  const teamId = 'conv:c-ask:team:2';
  resetTeamMetaForTest();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-collab-ask2-'));
  const backend = saveMember(teamId, 'backend', 'backend-dev');
  saveMember(teamId, 'architect', 'architect');
  ensureBoard(teamId);

  // ① 问自己 + 问不存在成员:工具直接返回说明,不发起内层执行
  {
    const { provider, calls } = makeProvider([
      { tool: { name: 'team_ask', args: { member: 'backend', question: '自己问自己?' } } },
      { tool: { name: 'team_ask', args: { member: 'ghost', question: '有人在吗' } } },
      { tool: { name: 'team_ask', args: { member: 'architect', question: '' } } },
      { content: '完成提问测试' },
    ]);
    const r = await runMember({ member: backend, userMessage: '测试边界', runOpts: baseRunOpts(provider, cwd, teamId) });
    assert.equal(calls.length, 4, '边界错误不触发内层成员执行');
    const trs = toolResults(r.newHistory);
    assert.ok(trs.some((t) => t.includes('不能向自己提问')), trs.join('\n'));
    assert.ok(trs.some((t) => t.includes('成员不存在: ghost') && t.includes('backend') && t.includes('architect')), trs.join('\n'));
    assert.ok(trs.some((t) => t.includes('缺少必填参数') && t.includes('question')), trs.join('\n'));
  }

  // ② 每次执行最多 3 次 team_ask:第 4 次被拒(不再触发内层调用),并提示基于已有信息完成
  {
    const ask = (n: number) => ({ tool: { name: 'team_ask', args: { member: 'architect', question: `方案定了吗?第 ${n} 次确认` } } });
    const { provider, calls } = makeProvider([
      ask(1), { content: 'A-1' },
      ask(2), { content: 'A-2' },
      ask(3), { content: 'A-3' },
      ask(4), { content: '已达到上限,基于已有信息完成' },
    ]);
    const r = await runMember({ member: backend, userMessage: '连续提问', runOpts: baseRunOpts(provider, cwd, teamId) });
    assert.equal(calls.length, 8, '3 次真实提问(每次 1 次内层)+ 4 次外层工具轮 + 1 次外层收尾 = 8 次调用');
    // 第 4 次(参数不同,不走 DedupeGuard)由宿主拒绝:不再触发内层调用
    const askToolMsgs = r.newHistory.filter((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('A'));
    assert.equal(askToolMsgs.length, 3, '3 次成功拿到回答 A-1/A-2/A-3');
    const trs = toolResults(r.newHistory);
    assert.ok(trs.some((t) => t.includes('已达到本次成员执行的提问上限(3 次)')), trs.join('\n'));
    assert.ok(r.answer.includes('已达到上限,基于已有信息完成'));
  }

  // ③ 无 ctx.teamAsk(直接调用工具而非经成员执行):明确告知不支持,建议由主 agent 转问
  {
    const tool = memberTools({ teamId }).find((t) => t.name === 'team_ask')!;
    const out = await tool.run({ member: 'architect', question: 'x' }, { cwd, confirm: async () => true, teamId, memberName: 'backend' } as never);
    assert.ok(out.includes('当前成员上下文不支持提问') && out.includes('主 agent'), out);
    const noName = await tool.run({ member: 'architect', question: 'x' }, { cwd, confirm: async () => true, teamId } as never);
    assert.ok(noName.includes('没有成员身份'), noName);
  }
});

test('buildStageHandoff 结构化交接:角色/状态/超长截断/黑板交付物序号(note 不列)/交接约定', () => {
  const teamId = 't-ho-1';
  ensureBoard(teamId).writeNote('backend', '实现说明', '后端改了什么', 'artifact');
  ensureBoard(teamId).writeNote('qa', '测试记录', '只是普通笔记', 'note');
  const long = 'A'.repeat(3500);
  const ho = buildStageHandoff({
    teamId,
    stageLabel: '实现',
    members: [
      { name: 'backend', role: 'backend-dev', status: 'done', answer: long },
      { name: 'frontend', role: 'frontend-dev', status: 'failed' },
      { name: 'docs', role: '', status: 'done', answer: '  文档摘要  ' },
    ],
    nextMembers: ['qa', 'reviewer'],
  });
  assert.ok(ho.startsWith('---\n# 上一阶段结构化交接: 实现'), ho.slice(0, 60));
  assert.ok(ho.includes('## 成员产出'));
  assert.ok(ho.includes('### backend · 角色: backend-dev · 状态: done'));
  assert.ok(ho.includes(long.slice(0, 3000)) && !ho.includes(long), '超出 3000 字符截断');
  assert.ok(ho.includes('已截断,共 3500 字符') && ho.includes('kinet_bb_read'), ho.slice(-700));
  assert.ok(ho.includes('### frontend · 角色: frontend-dev · 状态: failed(未产出)'));
  assert.ok(ho.includes('(无回答:该成员本阶段未产出'));
  assert.ok(ho.includes('### docs · 状态: done') && ho.includes('文档摘要'), '空角色不显示角色段');
  assert.ok(ho.includes('## 黑板交付物(kinet_bb_read read [序号] 可取全文)'));
  assert.ok(ho.includes('- [0] 📦 实现说明 (by backend)'), ho);
  assert.ok(!ho.includes('测试记录'), 'note 不是交付物,不列入');
  assert.ok(ho.includes('## 交接约定') && ho.includes('- 接手成员: qa, reviewer') && ho.includes('只读参考'));
  assert.equal(buildStageHandoff({ teamId, stageLabel: '空', members: [] }), '', '无成员返回空串');
  // 无 teamId 仅成员产出,不报错也不列黑板
  const noTeam = buildStageHandoff({ stageLabel: 'x', members: [{ name: 'a', role: 'r', status: 'done', answer: 'ok' }] });
  assert.ok(noTeam.includes('### a · 角色: r · 状态: done') && !noTeam.includes('黑板交付物'), noTeam);
});

test('workflow_run 跨阶段交接:下一阶段成员收到结构化 handoff(状态 + 黑板交付物序号 + 接手成员),阶段失败在交接中标注', async () => {
  resetTeamMetaForTest();
  const teamId = 'conv:c-wf-ho:team:1';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-collab-wf-'));
  for (const [n, r] of [['backend', 'backend-dev'], ['frontend', 'frontend-dev'], ['qa', 'qa']] as const) saveMember(teamId, n, r);
  ensureBoard(teamId);

  const calls: Array<{ names: string[]; message: string }> = [];
  const events: AgentEvent[] = [];
  const teamRun = async ({ teamId: tid, memberNames, message }: { teamId: string; memberNames: string[]; message: string }) => {
    calls.push({ names: memberNames, message });
    const answers = new Map<string, string>();
    if (memberNames.includes('backend')) answers.set('backend', '实现完成:新增 /auth/sso,改动 3 个文件'); // frontend 不给回答(模拟失败成员)
    if (memberNames.includes('qa')) answers.set('qa', '测试通过');
    for (const [n, a] of answers) {
      if (!a) continue;
      ensureBoard(tid).writeNote(n, `${n} 结论`, a, 'artifact');
    }
    return { text: 'joined', answers };
  };
  const ctx = { cwd, confirm: async () => true, convId: 'c-collab-wf', emit: (e: AgentEvent) => { events.push(e); }, teamRun };

  const tool = builtinTools().find((x) => x.name === 'workflow_run')!;
  const out = await tool.run({
    team_id: teamId,
    title: '交接流水线',
    stages: [
      { label: '实现', members: [{ name: 'backend', prompt: '写后端' }, { name: 'frontend', prompt: '写前端' }] },
      { label: '验证', members: [{ name: 'qa', prompt: '跑测试' }] },
    ],
  }, ctx as never);

  assert.equal(calls.length, 2);
  const msg2 = calls[1]!.message;
  assert.ok(msg2.includes('# 上一阶段结构化交接: 实现'), msg2);
  assert.ok(msg2.includes('### backend · 角色: backend-dev · 状态: done'), msg2);
  assert.ok(msg2.includes('实现完成:新增 /auth/sso'), msg2);
  assert.ok(msg2.includes('### frontend · 角色: frontend-dev · 状态: failed(未产出)'), '缺回答的成员在交接中标 failed');
  assert.ok(msg2.includes('## 黑板交付物') && msg2.includes('📦 backend 结论 (by backend)'), msg2);
  assert.ok(msg2.includes('- 接手成员: qa'), msg2);
  assert.ok(!msg2.includes('上一阶段产出(只读参考)'), '不再使用旧原文拼接格式');
  assert.ok(out.includes('# 工作流「交接流水线」完成'));

  // 事件里 workflow 最终态:第二阶段成员拿到回答正常收尾;失败成员照常标 failed
  const wf = events.filter((e) => e.type === 'workflow').pop() as { state: { stages: Array<{ members: Array<{ name: string; status: string }> }> } };
  assert.equal(wf.state.stages[0]!.members.find((m) => m.name === 'frontend')!.status, 'failed');
  assert.equal(wf.state.stages[1]!.members[0]!.status, 'done');
});

void run();
