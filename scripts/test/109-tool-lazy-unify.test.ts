// A+B 方案回归:工具声明与各引擎统一走懒加载口径。
// 钉四件事:
//   1) codemodePromptSection 在懒加载开启时只展开核心工具签名,扩展工具退化为分组名字索引;
//   2) 关闭懒加载 / 工具集低于阈值时,声明与旧版一致(全量完整签名);
//   3) V5 bodyplan 首轮 toolDefs 只有核心 + tool_search/tool_help,模型 tool_search 后下一步出现被激活工具;
//   4) 团队 visual 成员工具包(扩展工具多)同样按目录折叠,小工具包(readonly)保持全量可见。
import { assert, test, run } from './harness';
import { codemodePromptSection, warmCodemode } from '../../src/main/codemode';
import { runBodyPlan, type ToolDefLike } from '../../src/main/V5/bodyplan';
import { express } from '../../src/main/V5/express';
import { planToolset } from '../../src/main/tool-catalog';
import { memberTools } from '../../src/main/tools';
import type { Tool } from '../../src/main/tools';
import type { Completion } from '../../src/main/glm';

const PAD = '（扩展工具说明:' + '这是一段很长的低频扩展能力描述,用来把 schema 体积推过懒加载阈值。'.repeat(12) + '）';

function mkTool(name: string, description = `${name} 工具说明`, runResult = `${name}-ok`): Tool {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { q: { type: 'string', description: '参数' } } },
    readOnly: true,
    async run() { return runResult; },
  };
}

function mkSet(): Tool[] {
  return [
    mkTool('shell', '执行 shell 命令'),
    mkTool('read_file', '读取文件'),
    mkTool('browser_click', `在浏览器页面点击元素 ${PAD}`, 'clicked!'),
    mkTool('browser_screenshot', `截取浏览器页面截图 ${PAD}`),
    mkTool('browser_navigate', `打开网页 ${PAD}`),
    mkTool('cron_list', `列出定时任务 ${PAD}`),
    mkTool('cron_manage', `管理定时任务 ${PAD}`),
    mkTool('recall_memory', `检索长期记忆 ${PAD}`),
    mkTool('wecom_send_file', `发企业微信文件 ${PAD}`),
    mkTool('video_gen', `生成视频 ${PAD}`),
  ];
}

test('codemode 声明懒加载:核心给完整签名,扩展只给分组名字索引(不出现扩展的长描述)', async () => {
  const tools = mkSet();
  await warmCodemode(tools, { lazy: true });
  const lazy = codemodePromptSection(tools, { lazy: true });
  assert.ok(lazy.includes('## 嵌套工具声明'), '仍带声明段');
  assert.ok(lazy.includes('扩展工具索引'), '懒加载模式带扩展工具索引');
  assert.ok(lazy.includes('browser_click') && lazy.includes('cron_list'), '索引里列出扩展工具名');
  assert.ok(lazy.includes('// computer'), '按组给出索引行');
  assert.ok(lazy.includes('tool_help'), '提示可用 tool_help 查看完整 schema');
  assert.ok(!lazy.includes(PAD), '扩展工具的完整描述/schema 不再进 prompt');
  assert.ok(lazy.includes('shell(args: unknown)'), '核心工具仍展开完整 TS 签名');

  await warmCodemode(tools, { lazy: false });
  const full = codemodePromptSection(tools, { lazy: false });
  assert.ok(full.includes(PAD), '关闭懒加载 → 扩展工具完整签名照旧');
  assert.ok(!full.includes('扩展工具索引'), '全量模式不加索引段');
});

test('codemode 声明阈值:工具集很小 / 懒加载开关关 → 全量完整签名(行为不变)', async () => {
  const small = [mkTool('shell', '执行命令'), mkTool('cron_list', `列定时任务 ${PAD}`)];
  await warmCodemode(small, { lazy: true });
  const sec = codemodePromptSection(small, { lazy: true });
  assert.ok(sec.includes(PAD), '扩展不足阈值 → 不折叠,仍展开完整签名');
  assert.ok(!sec.includes('扩展工具索引'));
});

test('V5 bodyplan 懒加载:首轮只暴露核心+检索工具,tool_search 后下一步出现被激活工具并可直接执行', async () => {
  const all = mkSet();
  const genome = { genomeId: 'g', generation: 1, routing: { maxSteps: 8, successPrior: 0.5 }, affinity: {}, assertions: [] } as never;
  const body = express(genome, all, [], 0);
  const defsPerStep: string[][] = [];
  let step = 0;
  let ran = 0;
  const chat = async (_messages: unknown, defs: ToolDefLike[]): Promise<Completion> => {
    defsPerStep.push(defs.map((d) => d.function.name));
    step++;
    if (step === 1) {
      return { content: '', toolCalls: [{ id: 'c1', name: 'tool_search', arguments: JSON.stringify({ query: 'browser_click' }) }], tokensIn: 0, tokensOut: 0 } as unknown as Completion;
    }
    if (step === 2) {
      return { content: '', toolCalls: [{ id: 'c2', name: 'browser_click', arguments: '{}' }], tokensIn: 0, tokensOut: 0 } as unknown as Completion;
    }
    return { content: '完成', toolCalls: [], tokensIn: 0, tokensOut: 0 } as unknown as Completion;
  };
  const r = await runBodyPlan({ task: '测试', cwd: process.cwd(), body, genome, chat, tools: all, lazyTools: true });
  assert.equal(r.success, true, `bodyplan 应成功: ${r.detail}`);
  assert.deepEqual(defsPerStep[0], ['shell', 'read_file', 'tool_search', 'tool_help'], '首轮只暴露核心 + 检索工具');
  assert.ok(defsPerStep[1].includes('browser_click'), 'tool_search 之后下一步 defs 出现被激活工具');
  assert.ok(!defsPerStep[1].includes('cron_list'), '未被检索的扩展工具仍不暴露');
  assert.ok(r.trace && r.trace.length >= 1, '工具被执行');
  ran = r.trace ? r.trace.length : 0;
  assert.ok(ran >= 1);
});

test('V5 bodyplan 关闭懒加载:首轮直接全量工具(实验/开关关闭行为不变)', async () => {
  const all = mkSet();
  const genome = { genomeId: 'g', generation: 1, routing: { maxSteps: 4, successPrior: 0.5 }, affinity: {}, assertions: [] } as never;
  const body = express(genome, all, [], 0);
  let first: string[] = [];
  const chat = async (_messages: unknown, defs: ToolDefLike[]): Promise<Completion> => {
    if (!first.length) first = defs.map((d) => d.function.name);
    return { content: '完成', toolCalls: [], tokensIn: 0, tokensOut: 0 } as unknown as Completion;
  };
  await runBodyPlan({ task: '测试', cwd: process.cwd(), body, genome, chat, tools: all, lazyTools: false });
  assert.equal(first.length, all.length, '全量工具直接暴露');
  assert.ok(first.includes('browser_click') && first.includes('cron_list'));
});

test('团队 visual 成员工具包(扩展工具多)按目录折叠,readonly 小工具包保持全量可见', () => {
  const visual = memberTools({ teamId: 't-x', toolkit: 'visual' });
  const pv = planToolset(visual, { lazy: true });
  assert.equal(pv.lazy, true, 'visual 工具包扩展工具超阈值 → 折叠');
  assert.ok(pv.tools.some((t) => t.name === 'read_file'), '核心只读工具仍常驻');
  assert.ok(pv.tools.some((t) => t.name === 'tool_search'), '带 tool_search 供启用扩展工具');
  assert.ok(!pv.tools.some((t) => t.name === 'browser_click'), '浏览器工具收进目录');

  const readonly = memberTools({ teamId: 't-x', toolkit: 'readonly' });
  const pr = planToolset(readonly, { lazy: true });
  assert.equal(pr.lazy, false, 'readonly 工具包很小 → 不折叠');
  assert.equal(pr.tools.length, readonly.length);
});

void run();
