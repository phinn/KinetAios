// 设置页「工具」分组开关(C 方案)回归:
//   1) disabledTools 里的工具从 allTools / 懒加载目录 / 只读/团队工具包中消失,includeDisabled 仍可列出(便于再打开);
//   2) 关闭后重新打开即恢复(开关是持久设置,不是卸载);
//   3) 细分组:内置工具全部有组,文档/硬件/调研从 ext 拆出,ext 只剩极少数未归类工具。
import { assert, test, run } from './harness';
import { allTools, readOnlyTools, memberTools, filterDisabledTools, type Tool } from '../../src/main/tools';
import { getSettings, saveSettings } from '../../src/main/settings';
import { planToolset, uiToolGroupOf, UI_TOOL_GROUP_ORDER, buildToolListPayload } from '../../src/main/tool-catalog';

function setDisabled(names: string[]): void {
  saveSettings({ ...getSettings(), disabledTools: names });
}

test('工具开关:disabledTools 过滤 allTools / 懒加载目录 / 只读与团队工具包,且可再打开', () => {
  try {
    setDisabled(['browser_click', 'team_send', 'recall_memory']);
    const names = allTools().map((t) => t.name);
    assert.ok(!names.includes('browser_click'), '关闭的浏览器工具不进主工具表');
    assert.ok(!names.includes('team_send'), '关闭的团队工具不进主工具表');
    assert.ok(!names.includes('recall_memory'), '关闭的记忆工具不进主工具表');
    assert.ok(names.includes('shell') && names.includes('read_file'), '未关闭的核心工具照常可用');

    // 设置页目录:includeDisabled 拿全量,否则关掉后 UI 里就再也找不到它
    const all = allTools(undefined, { includeDisabled: true }).map((t) => t.name);
    assert.ok(all.includes('browser_click') && all.includes('team_send') && all.includes('recall_memory'));

    // 懒加载目录(planToolset)基于过滤后的工具表:tool_search 搜不到、也不会被激活
    const plan = planToolset(allTools(), { lazy: true });
    assert.equal(plan.lazy, true, '默认内置工具集应触发懒加载');
    assert.ok(!plan.catalog.extended.some((e) => ['browser_click', 'team_send', 'recall_memory'].includes(e.tool.name)), '目录里不含被关闭工具');
    const ts = plan.tools.find((t) => t.name === 'tool_search')!;
    assert.ok(!String(ts.description).includes('browser_click'), 'tool_search 描述里的目录摘要同步剔除被关闭工具');

    // 子 agent 只读集 / 团队成员工具包同样受控
    assert.ok(!readOnlyTools().some((t) => t.name === 'recall_memory'), 'readOnlyTools 过滤被关闭工具');
    assert.ok(!memberTools({ teamId: 't-sw', toolkit: 'readonly' }).some((t) => t.name === 'recall_memory'));
    assert.ok(!memberTools({ toolkit: 'visual' }).some((t) => t.name === 'browser_click'), 'visual 工具包过滤被关闭的浏览器工具');
    assert.ok(memberTools({ toolkit: 'visual' }).some((t) => t.name === 'browser_navigate'), '同组未关闭的工具仍保留');

    // 直接过滤 helper 幂等 / 空列表原样返回
    const one: Tool = { name: 'shell', description: 'x', parameters: {}, async run() { return ''; } };
    assert.deepEqual(filterDisabledTools([one]), [one]);
  } finally {
    setDisabled([]);
  }
  assert.ok(allTools().some((t) => t.name === 'browser_click'), '重新打开 → 工具恢复');
  assert.ok(readOnlyTools().some((t) => t.name === 'recall_memory'));
});

test('设置页细分组:核心/团队/桌面/记忆/文档/硬件/调研/自动化/IM/媒体/MCP 各自归类,内置工具全部有组', () => {
  assert.equal(uiToolGroupOf('shell'), 'core');
  assert.equal(uiToolGroupOf('codemode'), 'core');
  assert.equal(uiToolGroupOf('browser_click'), 'computer');
  assert.equal(uiToolGroupOf('screenshot'), 'computer');
  assert.equal(uiToolGroupOf('team_send'), 'agents');
  assert.equal(uiToolGroupOf('assemble_team'), 'agents');
  assert.equal(uiToolGroupOf('remember_fact'), 'memory');
  assert.equal(uiToolGroupOf('excel_read'), 'docs');
  assert.equal(uiToolGroupOf('pdf_extract_text'), 'docs');
  assert.equal(uiToolGroupOf('outlook_send_mail'), 'docs');
  assert.equal(uiToolGroupOf('arduino_compile'), 'hardware');
  assert.equal(uiToolGroupOf('modbus_read'), 'hardware');
  assert.equal(uiToolGroupOf('serial_scan'), 'hardware');
  assert.equal(uiToolGroupOf('market_search'), 'research');
  assert.equal(uiToolGroupOf('seo_audit'), 'research');
  assert.equal(uiToolGroupOf('cron_list'), 'automation');
  assert.equal(uiToolGroupOf('git_diff'), 'automation');
  assert.equal(uiToolGroupOf('wecom_approval_list'), 'im');
  assert.equal(uiToolGroupOf('video_gen'), 'media');
  assert.equal(uiToolGroupOf('mcp__github__create_issue'), 'mcp');
  assert.equal(uiToolGroupOf('echo_args'), 'ext');

  const tools = allTools(undefined, { includeDisabled: true });
  const counts = new Map<string, string[]>();
  for (const t of tools) {
    const g = uiToolGroupOf(t.name);
    assert.ok(UI_TOOL_GROUP_ORDER.includes(g), `${t.name} 分了非法组 ${g}`);
    counts.set(g, [...(counts.get(g) ?? []), t.name]);
  }
  assert.ok((counts.get('core') ?? []).length >= 16, '核心组含全部常驻工具');
  assert.ok((counts.get('docs') ?? []).length >= 15, '文档办公组已从 ext 拆出');
  assert.ok((counts.get('hardware') ?? []).length >= 40, '硬件/物联网组已从 ext 拆出');
  assert.ok((counts.get('research') ?? []).length >= 8, '调研/营销组已从 ext 拆出');
  assert.ok((counts.get('ext') ?? []).length <= 3, `ext 只剩未归类工具,实际:${(counts.get('ext') ?? []).join(',')}`);
});

test('设置页目录数据(buildToolListPayload):分组/去重/排序/核心标记/token 估算', () => {
  const mk = (name: string): Tool => ({ name, description: `${name} 描述`, parameters: { type: 'object', properties: {} }, async run() { return ''; } });
  const payload = buildToolListPayload([mk('shell'), mk('browser_click'), mk('excel_read'), mk('mcp__srv__do'), mk('shell')]);
  assert.equal(payload.total, 4, '按名字去重');
  assert.deepEqual(payload.groups.map((g) => g.id), ['core', 'computer', 'docs', 'mcp'], '按 UI_TOOL_GROUP_ORDER 排序且空组省略');
  const core = payload.groups.find((g) => g.id === 'core')!;
  assert.equal(core.tools[0].name, 'shell');
  assert.equal(core.tools[0].core, true, '核心工具带 core 标记');
  const browser = payload.groups.find((g) => g.id === 'computer')!;
  assert.equal(browser.tools[0].core, false);
  assert.ok(browser.tools[0].tokens > 0 && browser.tokens > 0);
  assert.equal(payload.totalTokens, payload.groups.reduce((n, g) => n + g.tokens, 0));
});

void run();
