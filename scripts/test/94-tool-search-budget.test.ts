// OPT-6: tool_search 结果按 schema token 预算排名装填(对标 codex #70114)+ 激活顺序稳定(#68728)+ MCP 工具可检索。
import { assert, test, run } from './harness';
import {
  buildToolCatalog,
  searchTools,
  packSearchHits,
  planToolset,
  mergeDynamicTools,
  estimateToolTokens,
  toolGroupOf,
  TOOL_SEARCH_SCHEMA_BUDGET_TOKENS,
  type ToolSearchHit,
} from '../../src/main/tool-catalog';
import type { Tool } from '../../src/main/tools';

function mkTool(name: string, description = `${name} 工具说明`, runResult = `${name}-ok`): Tool {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { q: { type: 'string', description: '参数' } } },
    readOnly: true,
    async run() { return runResult; },
  };
}

const PAD = '（扩展工具详细说明:' + '用于低频场景的扩展能力描述。'.repeat(28) + '）';
function mkExtendedSet(): Tool[] {
  return [
    mkTool('browser_click', `点击 ${PAD}`),
    mkTool('browser_screenshot', `截图 ${PAD}`),
    mkTool('wecom_send_file', `发文件 ${PAD}`),
    mkTool('team_send', `团队消息 ${PAD}`),
    mkTool('recall_memory', `检索记忆 ${PAD}`),
    mkTool('cron_list', `定时任务 ${PAD}`),
    mkTool('screenshot', `桌面截图 ${PAD}`),
    mkTool('verify_visual', `视觉验收 ${PAD}`),
  ];
}

test('packSearchHits:按排名装填,装不下的跳过且不占结果位,后续候选继续补位', () => {
  const small = mkTool('s1', '小描述');
  const huge = mkTool('h1', 'x'.repeat(40_000)); // ~30000 tokens, 远超预算
  const small2 = mkTool('s2', '小描述');
  const small3 = mkTool('s3', '小描述');
  const smallCost = estimateToolTokens([small]);
  const hits: ToolSearchHit[] = [small, huge, small2, small3].map((tool) => ({ tool, group: 'ext' as const, score: 100 }));
  // 预算 = 2.5 个小工具 → 装下 s1;h1 装不下 → 跳过不占位;s2 装下;总 2 个 + s3 因 limit=2 停
  const packed = packSearchHits(hits, 2, Math.floor(smallCost * 2.5));
  assert.deepEqual(packed.hits.map((h) => h.tool.name), ['s1', 's2'], '巨型 schema 被跳过,不占结果位');
  assert.equal(packed.skipped, 1);
  // limit 足够但预算只够 2 个小工具:s3 也被预算跳过
  const packed2 = packSearchHits(hits, 10, Math.floor(smallCost * 2.5));
  assert.deepEqual(packed2.hits.map((h) => h.tool.name), ['s1', 's2']);
  assert.equal(packed2.skipped, 2, 'h1 与 s3 都因预算跳过');
  // 排名第一无论多大都保留(否则查不到东西)
  const packed3 = packSearchHits([hits[1]], 3, 10);
  assert.deepEqual(packed3.hits.map((h) => h.tool.name), ['h1']);
  assert.equal(packed3.skipped, 0);
});

test('tool_search:超预算的命中不展开也不激活;结果末尾提示可缩小关键词/tool_help', async () => {
  // 扩展集里塞一个是巨型 schema;按名排序小工具在前、巨型在后(排第一的永远保留,所以把大的放后面)
  const tools: Tool[] = [
    mkTool('shell'),
    mkTool('aa_tool_small_a', '小工具 A'),
    mkTool('aa_tool_small_b', '小工具 B'),
    mkTool('ab_tool_big', 'z'.repeat(40_000)), // ~30k tokens, 超出 3000 token 预算
    mkTool('zz_filler_1', `填充 ${PAD}`),
    mkTool('zz_filler_2', `填充 ${PAD}`),
    mkTool('zz_filler_3', `填充 ${PAD}`),
    mkTool('zz_filler_4', `填充 ${PAD}`),
  ];
  const plan = planToolset(tools, { lazy: true });
  assert.equal(plan.lazy, true, '扩展工具足够多 → 启用懒加载');
  const ts = plan.tools.find((t) => t.name === 'tool_search')!;
  assert.ok(TOOL_SEARCH_SCHEMA_BUDGET_TOKENS >= 1000);
  const out = await ts.run({ query: 'tool', limit: 6 });
  // 命中按名排序: aa_tool_small_a → aa_tool_small_b → ab_tool_big(巨型被跳过)
  assert.ok(out.includes('已启用 2 个工具'), out.slice(0, 80));
  assert.ok(out.includes('### aa_tool_small_a') && out.includes('### aa_tool_small_b'));
  assert.ok(!out.includes('### ab_tool_big'), '巨型 schema 未展开');
  assert.ok(out.includes('因 schema 预算未展开'), '提示有命中被跳过');
  const activated = plan.dynamicTools().map((t) => t.name);
  assert.deepEqual(activated, ['aa_tool_small_a', 'aa_tool_small_b'], '只有真正展开的才激活,且按排名顺序');
  // tool_help 单独点名巨型工具 → 仍可直接取(激活)
  const help = plan.tools.find((t) => t.name === 'tool_help')!;
  const hout = await help.run({ name: 'ab_tool_big' });
  assert.ok(hout.includes('### ab_tool_big') && hout.includes('已启用'));
  assert.ok(plan.dynamicTools().some((t) => t.name === 'ab_tool_big'));
});

test('工具激活顺序稳定:二次检索追加新工具不改变已有顺序,mergeDynamicTools 不重排', async () => {
  const tools: Tool[] = [
    mkTool('shell'),
    mkTool('browser_click', `点击 ${PAD}`),
    mkTool('browser_navigate', `导航 ${PAD}`),
    mkTool('wecom_send_file', `发文件 ${PAD}`),
    mkTool('team_send', `团队 ${PAD}`),
    mkTool('recall_memory', `记忆 ${PAD}`),
    mkTool('cron_list', `定时 ${PAD}`),
    mkTool('screenshot', `桌面 ${PAD}`),
    mkTool('verify_visual', `验收 ${PAD}`),
  ];
  const plan = planToolset(tools, { lazy: true });
  assert.equal(plan.lazy, true, '8 个扩展工具 → 启用懒加载');
  const ts = plan.tools.find((t) => t.name === 'tool_search')!;
  const base = plan.tools.map((t) => t.name);
  await ts.run({ query: 'browser', limit: 6 });
  const after1 = plan.dynamicTools().map((t) => t.name);
  assert.deepEqual(after1, ['browser_click', 'browser_navigate']);
  const merged1 = mergeDynamicTools(plan.tools, plan.dynamicTools()).map((t) => t.name);
  assert.deepEqual(merged1, [...base, ...after1], '动态工具追加在末尾');
  // 再搜一次别的组:已有顺序不动,新工具追加其后
  await ts.run({ query: 'wecom', limit: 6 });
  const after2 = plan.dynamicTools().map((t) => t.name);
  assert.deepEqual(after2, ['browser_click', 'browser_navigate', 'wecom_send_file']);
  const merged2 = mergeDynamicTools(plan.tools, plan.dynamicTools()).map((t) => t.name);
  assert.deepEqual(merged2, [...base, ...after2], '二次激活不重排已有工具(前缀声明稳定)');
  // 重复激活已启用工具:无新增、顺序不变
  await ts.run({ query: 'browser_click', limit: 6 });
  assert.deepEqual(plan.dynamicTools().map((t) => t.name), after2);
});

test('MCP 工具(mcp__server__tool):归入扩展目录、可按服务名/工具名检索并激活', async () => {
  const tools: Tool[] = [
    mkTool('shell'),
    mkTool('mcp__github__create_issue', `[MCP:local/github] 创建 issue ${PAD}`),
    mkTool('mcp__github__list_prs', `[MCP:local/github] 列出 PR ${PAD}`),
    mkTool('mcp__weather__forecast', `[MCP:remote/weather] 查询天气 ${PAD}`),
    mkTool('cron_list', `定时 ${PAD}`),
    mkTool('recall_memory', `记忆 ${PAD}`),
    mkTool('team_send', `团队 ${PAD}`),
  ];
  assert.equal(toolGroupOf('mcp__github__create_issue'), 'ext');
  const cat = buildToolCatalog(tools);
  assert.ok(cat.groups.ext.includes('mcp__github__create_issue'), 'MCP 工具进入扩展目录 ext 组');
  assert.equal(searchTools('github', cat).length, 2, '按服务名可搜到该服务下全部工具');
  assert.ok(searchTools('forecast', cat).some((h) => h.tool.name === 'mcp__weather__forecast'));
  const plan = planToolset(tools, { lazy: true });
  assert.equal(plan.lazy, true);
  const ts = plan.tools.find((t) => t.name === 'tool_search')!;
  const out = await ts.run({ query: 'github', limit: 6 });
  assert.ok(out.includes('### mcp__github__create_issue') && out.includes('已启用 2 个工具'));
  assert.deepEqual(plan.dynamicTools().map((t) => t.name), ['mcp__github__create_issue', 'mcp__github__list_prs']);
});

void run();
