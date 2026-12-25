// OPT-9: (a) 文件快照截断可见化 —— 快照/遍历被上限截断时 grep/glob 在结果里明确提示
//        「只扫描/只匹配了前 N 个文件」,不再把「仓库太大没扫全」静默伪装成「无匹配」;
//        (b) 发起模型请求前再查一次排队 steer(codex #70124: 压缩准备期间迟到的打断随本次请求带上)。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  walkFilesEx,
  getFileSnapshotInfo,
  globFiles,
  invalidateFileSnapshot,
} from '../../src/main/file-snapshot';
import { builtinTools, type ToolCtx } from '../../src/main/tools';
import { runAgentLoop } from '../../src/main/AgentLoop';
import { pushSteer, listSteer } from '../../src/main/steer';
import * as store from '../../src/main/store';
import type { ConfigSnapshot, ChatMsg } from '../../src/shared/types';
import type { Provider, Completion } from '../../src/main/glm';

function mkTree(files: string[], body = 'x\n'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-opt9-'));
  for (const rel of files) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return root;
}

test('walkFilesEx:超 limit 截断时报 truncated=true;恰好收满无剩余不算截断', async () => {
  const root = mkTree(['a.ts', 'b.ts', 'sub/c.ts']);
  const exact = mkTree(['a.ts', 'b.ts']);
  try {
    const all = await walkFilesEx(root, 100);
    assert.equal(all.files.length, 3);
    assert.equal(all.truncated, false, '3 个文件 < limit 100 → 未截断');
    const cut = await walkFilesEx(root, 2);
    assert.equal(cut.files.length, 2);
    assert.equal(cut.truncated, true, 'sub/c.ts 未收集 → 截断可见');
    const exactRes = await walkFilesEx(exact, 2);
    assert.equal(exactRes.files.length, 2);
    assert.equal(exactRes.truncated, false, '恰好收满且无剩余目录 → 不算截断');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(exact, { recursive: true, force: true });
  }
});

test('getFileSnapshotInfo / globFiles:快照截断标记 + 切片请求也视为不完整', async () => {
  invalidateFileSnapshot();
  const root = mkTree(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  try {
    const small = await getFileSnapshotInfo(root, { limit: 2 });
    assert.equal(small.files.length, 2);
    assert.equal(small.limit, 2);
    assert.equal(small.truncated, true, '4 个文件按 limit=2 建快照 → 截断');

    const full = await getFileSnapshotInfo(root, { limit: 100 });
    assert.equal(full.files.length, 4);
    assert.equal(full.truncated, false, 'limit 100 重建后完整');

    // 命中 limit=100 的快照,但请求 limit=3 → 切片丢掉文件,也要报截断
    const sliced = await getFileSnapshotInfo(root, { limit: 3 });
    assert.equal(sliced.files.length, 3);
    assert.equal(sliced.truncated, true, '切片请求丢掉的后面文件也应视为截断');

    const gTrunc = await globFiles(root, '*.txt', { snapshotLimit: 2 });
    assert.equal(gTrunc.snapshotTruncated, true, 'globFiles 透出快照截断');
    assert.equal(gTrunc.snapshotLimit, 2);
    assert.ok(gTrunc.total <= 2, '只基于前 2 个文件匹配');
    const gFull = await globFiles(root, '*.txt', { snapshotLimit: 100 });
    assert.equal(gFull.snapshotTruncated, false);
    assert.equal(gFull.total, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

test('grep 工具:快照截断时「无匹配」也明确提示只搜索了前 2000 个文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-opt9-grepbig-'));
  try {
    for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'hello\n');
    const grep = builtinTools().find((t) => t.name === 'grep')!;
    const ctx = { cwd: root, confirm: async () => true, sandbox: 'fullAccess' } as unknown as ToolCtx;
    const out = String(await grep.run({ pattern: 'zzz-not-present' }, ctx));
    assert.ok(out.includes('无匹配「zzz-not-present」'), `仍应报无匹配,实际: ${out.slice(0, 120)}`);
    assert.ok(out.includes('[快照截断]'), '必须带截断提示');
    assert.ok(out.includes('2000'), '提示上限 2000');
    assert.ok(out.includes('可能不完整'), '说明结果可能不完整');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

test('grep 工具:小目录正常命中不带截断提示;命中封顶 800 条时提示 [命中截断]', async () => {
  const small = mkTree(['a.ts'], 'needle here\nother line\n');
  const many = mkTree(['big.log'], Array.from({ length: 900 }, (_, i) => `needle line ${i}`).join('\n') + '\n');
  try {
    const grep = builtinTools().find((t) => t.name === 'grep')!;
    const ctxSmall = { cwd: small, confirm: async () => true, sandbox: 'fullAccess' } as unknown as ToolCtx;
    const okOut = String(await grep.run({ pattern: 'needle' }, ctxSmall));
    assert.ok(okOut.includes('命中 1 条'), `实际: ${okOut.slice(0, 120)}`);
    assert.ok(!okOut.includes('截断'), '未截断时不应出现截断提示');

    const ctxMany = { cwd: many, confirm: async () => true, sandbox: 'fullAccess' } as unknown as ToolCtx;
    const capOut = String(await grep.run({ pattern: 'needle' }, ctxMany));
    assert.ok(capOut.includes('命中 800+ 条'), `应提示 800+,实际: ${capOut.slice(0, 120)}`);
    assert.ok(capOut.includes('[命中截断]'), '命中封顶要明确提示');
    assert.ok(capOut.includes('收紧 pattern'), '给出可操作建议');
  } finally {
    fs.rmSync(small, { recursive: true, force: true });
    fs.rmSync(many, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

test('glob 工具:快照截断(仓库 > 8000 文件)时结果明确提示不完整(命中/无匹配两种分支)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-opt9-globbig-'));
  try {
    for (let i = 0; i < 8001; i++) fs.writeFileSync(path.join(root, `g${i}.txt`), 'x');
    const glob = builtinTools().find((t) => t.name === 'glob')!;
    const ctx = { cwd: root, confirm: async () => true, sandbox: 'fullAccess' } as unknown as ToolCtx;
    const out = String(await glob.run({ pattern: '*.txt' }, ctx));
    assert.ok(out.includes('[快照截断]'), '命中结果也要带快照截断提示');
    assert.ok(out.includes('8000'), '提示快照上限 8000');
    const none = String(await glob.run({ pattern: 'zzz*.none' }, ctx));
    assert.ok(none.includes('无匹配「zzz*.none」'));
    assert.ok(none.includes('[快照截断]'), '无匹配分支同样要带提示,避免误读成不存在');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

// ── (b) steer 复查 ──────────────────────────────────────────────

const snap = { apiProtocol: 'openai', model: 'test-model', apiKey: 'k', baseURL: 'http://localhost' } as unknown as ConfigSnapshot;
const doneCompletion = (): Completion => ({
  content: 'done', toolCalls: [], tokensIn: 0, tokensOut: 0,
  rawAssistant: { role: 'assistant', content: 'done' },
});
const textOf = (msgs: ChatMsg[]): string =>
  msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const basePolicy = {
  trimBudget: 1_000_000, interStepCompactBudget: 1_000_000, truncateThreshold: 1_000_000,
  appendStepSummary: false, stepSummaryMaxChars: 0, stepResultMaxChars: 0, subAgentScope: 'none',
  codemodeNudge: false,
};

test('steer:首轮请求前已排队的打断随本次请求进入上下文(原行为不回归)', async () => {
  const CONV = 'conv-opt9-steer-early';
  pushSteer(CONV, '早期打断指令A');
  const seen: ChatMsg[][] = [];
  const provider: Provider = {
    async streamComplete(messages) { seen.push(messages); return doneCompletion(); },
  };
  await runAgentLoop({
    provider, tools: [], systemPrompt: 'sys', snapshot: snap, userInput: 'go', history: [],
    ctx: { cwd: process.cwd(), confirm: async () => true, convId: CONV } as unknown as ToolCtx,
    signal: new AbortController().signal, maxTurns: 5, policy: basePolicy as never, onEvent: () => {},
  });
  assert.equal(seen.length, 1);
  assert.ok(textOf(seen[0]!).includes('早期打断指令A'), '轮首注入的打断应出现在请求上下文');
  assert.equal(listSteer(CONV).length, 0, '已消费清除');
});

test('steer:主动压缩期间迟到的打断,发起本次模型请求前再查一次并随请求带上(codex #70124)', async () => {
  store.initStore();
  const CONV = 'conv-opt9-steer-late';
  const calls: Array<{ kind: 'compact' | 'main'; text: string }> = [];
  const provider: Provider = {
    async streamComplete(messages): Promise<Completion> {
      const sysText = typeof messages[0]?.content === 'string' ? messages[0]!.content as string : '';
      if (sysText.includes('对话摘要器')) {
        calls.push({ kind: 'compact', text: '' });
        // 模拟:压缩摘要的 LLM 调用进行中,用户插话(此时轮首的 steer 检查已过)
        pushSteer(CONV, '压缩期间到达的打断B');
        return {
          content: '【任务目标】测试压缩\n【关键决策】无\n【已验收规格】无\n【已改文件】无\n【执行命令】无\n【重要结论】无\n【待办事项】无',
          toolCalls: [], tokensIn: 0, tokensOut: 0,
          rawAssistant: { role: 'assistant', content: 'summary' },
        };
      }
      calls.push({ kind: 'main', text: textOf(messages) });
      return doneCompletion();
    },
  };
  const history: ChatMsg[] = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: 'user', content: `历史用户消息 ${i} ` + 'x'.repeat(300) });
    history.push({ role: 'assistant', content: `历史助手回复 ${i} ` + 'y'.repeat(300) });
  }
  await runAgentLoop({
    provider, tools: [], systemPrompt: 'sys', snapshot: snap, userInput: '现在开始', history,
    ctx: { cwd: process.cwd(), confirm: async () => true, convId: CONV } as unknown as ToolCtx,
    signal: new AbortController().signal, maxTurns: 5,
    policy: { ...basePolicy, interStepCompactBudget: 100, proactiveCompactTrigger: 50 } as never,
    onEvent: () => {},
  });
  const compactIdx = calls.findIndex((c) => c.kind === 'compact');
  const mainIdx = calls.findIndex((c) => c.kind === 'main');
  assert.ok(compactIdx >= 0, '应触发主动压缩(摘要 LLM 调用)');
  assert.ok(mainIdx > compactIdx, '主请求在压缩之后');
  assert.ok(calls[mainIdx]!.text.includes('压缩期间到达的打断B'),
    '压缩期间迟到的打断应在发起主请求前被复查到并随本次请求带上,而不是留到下一轮');
  assert.equal(listSteer(CONV).length, 0, '已消费清除');
});

void run();
