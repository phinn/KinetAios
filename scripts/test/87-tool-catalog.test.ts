// P2-3:按需工具检索 / 工具目录预算(核心常驻 + 扩展工具经 tool_search/tool_help 按需启用)。
import { assert, test, run } from './harness';
import {
  CORE_TOOL_NAMES,
  buildToolCatalog,
  estimateToolTokens,
  toolGroupOf,
  searchTools,
  formatToolSchema,
  planToolset,
  mergeDynamicTools,
  LAZY_TOOL_MIN_EXTENDED,
  LAZY_TOOL_MIN_EXTENDED_TOKENS,
  type ToolCatalog,
} from '../../src/main/tool-catalog';
import { runAgentLoop } from '../../src/main/AgentLoop';
import type { ConfigSnapshot } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';
import type { Tool, ToolCtx } from '../../src/main/tools';

const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
const noopCtx = { cwd: process.cwd(), confirm: async () => true } as unknown as ToolCtx;

function mkTool(name: string, description = `${name} 工具说明`, runResult = `${name}-ok`): Tool {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { q: { type: 'string', description: '参数' } } },
    readOnly: true,
    async run() { return runResult; },
  };
}

// 足够大的描述,让 8 个扩展工具的 schema 估算超过 2500 token 阈值
const BIG_DESC_PAD = '（扩展工具详细说明:' + '用于低频场景的扩展能力描述。'.repeat(28) + '）';
function mkExtendedSet(): Tool[] {
  return [
    mkTool('browser_click', `在浏览器页面点击元素 ${BIG_DESC_PAD}`, 'clicked!'),
    mkTool('browser_screenshot', `截取浏览器页面截图 ${BIG_DESC_PAD}`),
    mkTool('wecom_send_file', `发送文件到企业微信 ${BIG_DESC_PAD}`),
    mkTool('team_send', `给团队成员发送消息 ${BIG_DESC_PAD}`),
    mkTool('recall_memory', `按语义检索长期记忆 ${BIG_DESC_PAD}`),
    mkTool('cron_list', `列出定时任务 ${BIG_DESC_PAD}`),
    mkTool('screenshot', `截取桌面屏幕 ${BIG_DESC_PAD}`),
    mkTool('verify_visual', `视觉验收对比 ${BIG_DESC_PAD}`),
  ];
}

test('分组与核心集:系统提示点名的工具都在核心集,扩展工具按前缀归组', () => {
  for (const n of ['shell', 'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'repo_map', 'load_skill', 'codemode', 'todo_write', 'grep_tool_output']) {
    assert.ok(CORE_TOOL_NAMES.has(n), `${n} 应在核心常驻集`);
  }
  assert.equal(toolGroupOf('browser_click'), 'computer');
  assert.equal(toolGroupOf('screenshot_window'), 'computer');
  assert.equal(toolGroupOf('mouse_drag'), 'computer');
  assert.equal(toolGroupOf('team_send'), 'agents');
  assert.equal(toolGroupOf('workflow_run'), 'agents');
  assert.equal(toolGroupOf('recall_memory'), 'memory');
  assert.equal(toolGroupOf('wecom_send_file'), 'im');
  assert.equal(toolGroupOf('cron_list'), 'automation');
  assert.equal(toolGroupOf('video_gen'), 'media');
  assert.equal(toolGroupOf('mcp_some_tool'), 'ext');

  const cat = buildToolCatalog([mkTool('shell'), mkTool('read_file'), ...mkExtendedSet()]);
  assert.deepEqual(cat.core.map((t) => t.name), ['shell', 'read_file']);
  assert.equal(cat.extended.length, 8);
  assert.equal(cat.groups.computer.length, 4);
  assert.ok(cat.groups.computer.includes('browser_click'));
  assert.ok(cat.groups.im.includes('wecom_send_file'));
});

test('工具表 token 估算:扩展工具占大头时 planToolset 启用懒加载,暴露 token 显著下降', () => {
  const full = [mkTool('shell'), mkTool('read_file'), mkTool('edit_file'), ...mkExtendedSet()];
  const total = estimateToolTokens(full);
  const plan = planToolset(full, { lazy: true });
  assert.equal(plan.lazy, true, '扩展 8 个且 token 超阈值 → 懒加载');
  assert.equal(plan.stats.extendedCount, 8);
  assert.equal(plan.stats.coreCount, 3);
  assert.equal(plan.stats.totalTokens, total);
  assert.ok(plan.stats.extendedTokens >= LAZY_TOOL_MIN_EXTENDED_TOKENS, `扩展 schema 估算 ${plan.stats.extendedTokens}`);
  assert.ok(plan.stats.extendedCount >= LAZY_TOOL_MIN_EXTENDED);
  assert.ok(plan.stats.exposedTokens < plan.stats.totalTokens * 0.5, `暴露 ${plan.stats.exposedTokens} 应远小于全量 ${total}`);
  // 初始暴露 = 核心 + tool_search + tool_help
  assert.deepEqual(plan.tools.map((t) => t.name), ['shell', 'read_file', 'edit_file', 'tool_search', 'tool_help']);
  // tool_search 描述里带目录摘要(组 + 工具名),模型不用额外 prompt 就知道有什么扩展工具
  const ts = plan.tools.find((t) => t.name === 'tool_search')!;
  assert.ok(ts.description.includes('browser_click') && ts.description.includes('computer['));
  assert.ok(ts.description.includes('recall_memory'));
});

test('阈值与开关:小工具集/关闭开关时保持全量暴露(行为不变)', () => {
  const small = [mkTool('shell'), mkTool('read_file'), mkTool('browser_click'), mkTool('cron_list')];
  assert.equal(planToolset(small, { lazy: true }).lazy, false, '扩展不足 6 个 → 不懒加载');
  assert.deepEqual(planToolset(small, { lazy: true }).tools.map((t) => t.name), ['shell', 'read_file', 'browser_click', 'cron_list']);

  const full = [mkTool('shell'), mkTool('read_file'), ...mkExtendedSet()];
  const off = planToolset(full, { lazy: false });
  assert.equal(off.lazy, false, '显式关闭 → 全量暴露');
  assert.equal(off.tools.length, full.length);
  assert.deepEqual(off.dynamicTools(), []);
});

test('searchTools:名称/描述/分组/中文组名/子序列模糊都能命中,无匹配返回空', () => {
  const cat: ToolCatalog = buildToolCatalog([
    mkTool('shell'),
    mkTool('browser_click', '在浏览器页面点击指定元素(按选择器)'),
    mkTool('browser_screenshot', '截取浏览器页面截图'),
    mkTool('recall_memory', '按语义检索长期记忆'),
    mkTool('wecom_send_file', '发送文件到企业微信会话'),
    mkTool('mcp_weather', '查询天气预报的 MCP 扩展工具'),
  ]);
  const byName = searchTools('browser_click', cat);
  assert.equal(byName[0].tool.name, 'browser_click', '名称精准命中排第一');
  const byGroup = searchTools('browser', cat, { limit: 10 });
  assert.deepEqual(byGroup.map((h) => h.tool.name).sort(), ['browser_click', 'browser_screenshot']);
  const byDesc = searchTools('天气', cat);
  assert.equal(byDesc[0].tool.name, 'mcp_weather', '描述中文命中');
  const byGroupLabel = searchTools('记忆', cat);
  assert.ok(byGroupLabel.some((h) => h.tool.name === 'recall_memory'), '中文组名「记忆」命中');
  const byExt = searchTools('ext', cat);
  assert.ok(byExt.some((h) => h.tool.name === 'mcp_weather'), '分组 ext 命中 MCP 工具');
  const fuzzy = searchTools('bshot', cat);
  assert.ok(fuzzy.some((h) => h.tool.name === 'browser_screenshot'), '子序列模糊命中 browser_screenshot');
  assert.deepEqual(searchTools('完全不存在的关键词zzz', cat), []);
  // 只搜扩展工具,不返回核心工具
  assert.deepEqual(searchTools('shell', cat), []);
});

test('tool_search / tool_help:返回完整 schema 并激活扩展工具;未知工具给出相近建议', async () => {
  const full = [mkTool('shell', '执行命令'), ...mkExtendedSet()];
  const plan = planToolset(full, { lazy: true });
  assert.equal(plan.lazy, true);
  const ts = plan.tools.find((t) => t.name === 'tool_search')!;
  const th = plan.tools.find((t) => t.name === 'tool_help')!;

  // tool_search 按关键词 → 完整 schema + 激活
  const out = await ts.run({ query: 'browser_click' }, noopCtx);
  assert.ok(out.includes('已启用'), '提示已启用');
  assert.ok(out.includes('参数(JSON Schema)'), '返回完整参数 schema');
  assert.ok(out.includes('browser_click'));
  assert.deepEqual(plan.dynamicTools().map((t) => t.name), ['browser_click'], '命中工具被激活');
  // 重复调用不重复激活
  await ts.run({ query: 'browser_click' }, noopCtx);
  assert.equal(plan.dynamicTools().length, 1);

  // tool_help 按名查询 → 完整 schema + 激活
  const help = await th.run({ name: 'cron_list' }, noopCtx);
  assert.ok(help.includes('cron_list') && help.includes('已启用'));
  assert.ok(plan.dynamicTools().some((t) => t.name === 'cron_list'));
  // tool_help 查核心工具:不激活、也能看 schema
  const shellHelp = await th.run({ name: 'shell' }, noopCtx);
  assert.ok(shellHelp.includes('执行命令'));
  assert.equal(plan.dynamicTools().length, 2);
  // 未知工具 → 给相近建议,不抛错
  const miss = await th.run({ name: 'browser_clik' }, noopCtx);
  assert.ok(miss.includes('未找到工具') && miss.includes('browser_click'), '未知工具给出相近名');
  // 空查询不抛错
  assert.ok((await ts.run({ query: '' }, noopCtx)).length > 0);
});

test('mergeDynamicTools:按 name 去重合并,不改变已有顺序', () => {
  const a = mkTool('shell');
  const b = mkTool('browser_click');
  const merged = mergeDynamicTools([a], [b, mkTool('shell')]);
  assert.deepEqual(merged.map((t) => t.name), ['shell', 'browser_click']);
  assert.equal(mergeDynamicTools([a], []).length, 1, '无新增时原样返回');
});

test('端到端:懒加载下首轮只暴露核心+检索工具,模型 tool_search 后下一轮 defs 出现新工具并可执行', async () => {
  const defsPerStep: string[][] = [];
  let step = 0;
  const provider: Provider = {
    async streamComplete(_messages, defs): Promise<Completion> {
      defsPerStep.push((defs ?? []).map((d: { function: { name: string } }) => d.function.name));
      step++;
      if (step === 1) {
        const args = JSON.stringify({ query: 'browser_click' });
        return {
          content: '', toolCalls: [{ id: 'c1', name: 'tool_search', arguments: args }], tokensIn: 0, tokensOut: 0,
          rawAssistant: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'tool_search', arguments: args } }] },
        };
      }
      if (step === 2) {
        const args = '{}';
        return {
          content: '', toolCalls: [{ id: 'c2', name: 'browser_click', arguments: args }], tokensIn: 0, tokensOut: 0,
          rawAssistant: { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'browser_click', arguments: args } }] },
        };
      }
      return { content: '完成', toolCalls: [], tokensIn: 0, tokensOut: 0, rawAssistant: { role: 'assistant', content: '完成' } };
    },
  };
  const all = [mkTool('shell', 'shell core', 'shell-ok'), mkTool('read_file', 'read core', 'read-ok'), ...mkExtendedSet()];
  const history = await runAgentLoop({
    provider, tools: all, systemPrompt: 'sys', snapshot: snap, userInput: 'go', history: [],
    ctx: noopCtx, signal: new AbortController().signal, maxTurns: 8, lazyTools: true,
    policy: {
      trimBudget: 200_000, interStepCompactBudget: 200_000, truncateThreshold: 1_000_000,
      appendStepSummary: false, stepSummaryMaxChars: 0, stepResultMaxChars: 0, subAgentScope: 'none',
      foldTriggerTokens: 200_000, foldTargetTokens: 0,
    },
    onEvent: () => {},
  });
  assert.equal(defsPerStep.length, 3);
  assert.deepEqual(defsPerStep[0], ['shell', 'read_file', 'tool_search', 'tool_help'], '首轮只暴露核心 + 检索工具(扩展工具不占 schema)');
  assert.ok(defsPerStep[1].includes('browser_click'), 'tool_search 之后下一轮 defs 出现已启用工具');
  assert.ok(!defsPerStep[1].includes('cron_list'), '未被检索的扩展工具仍不暴露');
  // browser_click 真实执行结果进入工具结果消息
  const toolMsg = history.find((m) => m.role === 'tool' && m.tool_call_id === 'c2');
  assert.ok(toolMsg && String(toolMsg.content).includes('clicked!'), '激活后的扩展工具可被真实执行');
  // tool_search 自身结果里带 schema 文本
  const searchMsg = history.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  assert.ok(searchMsg && String(searchMsg.content).includes('已启用'));

  // 关闭开关:首轮 defs 直接是全量工具
  defsPerStep.length = 0; step = 10;
  await runAgentLoop({
    provider, tools: all, systemPrompt: 'sys', snapshot: snap, userInput: 'go', history: [],
    ctx: noopCtx, signal: new AbortController().signal, maxTurns: 4, lazyTools: false,
    policy: {
      trimBudget: 200_000, interStepCompactBudget: 200_000, truncateThreshold: 1_000_000,
      appendStepSummary: false, stepSummaryMaxChars: 0, stepResultMaxChars: 0, subAgentScope: 'none',
      foldTriggerTokens: 200_000, foldTargetTokens: 0,
    },
    onEvent: () => {},
  });
  assert.ok(defsPerStep[0].includes('browser_click') && defsPerStep[0].includes('cron_list'), '关闭懒加载 → 全量工具直接暴露');
  assert.ok(!defsPerStep[0].includes('tool_search'));
  assert.equal(formatToolSchema(all[0]).includes('参数(JSON Schema)'), true);
});

void run();
