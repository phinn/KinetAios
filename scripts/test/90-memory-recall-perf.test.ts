// OPT-2: 记忆检索提速 —— 向量读取缓存 + 预计算范数 + embedding 请求缓存(批次去重/LRU)。
import { assert, test, run } from './harness';
import * as store from '../../src/main/store';
import { embedCached, clearEmbedCache, embedCacheSize, EMBED_CACHE_MAX } from '../../src/main/embed-cache';
import { recallMemories, type EmbedFn } from '../../src/main/memory-recall';

store.initStore();

const CONV = 'conv-perf-a';
const OTHER = 'conv-perf-b';

function wait(): Promise<void> {
  return new Promise((r) => setTimeout(r, 2));
}

test('embedCached:同文本第二次直接命中缓存,不再发请求;批内重复只请求一次', async () => {
  clearEmbedCache();
  let fetchCalls = 0;
  let fetchedTexts: string[] = [];
  const fetcher = async (missing: string[]): Promise<number[][]> => {
    fetchCalls++;
    fetchedTexts = missing.slice();
    return missing.map((t) => [t.length, 1]);
  };
  const keyOf = (t: string): string => `ep|m|${t}`;
  const first = await embedCached(['你好', '世界', '你好'], keyOf, fetcher);
  assert.equal(fetchCalls, 1, '一批只发一次请求');
  assert.equal(fetchedTexts.length, 2, '批内重复文本去重后再请求');
  assert.deepEqual(first[0], first[2], '重复文本结果一致');
  assert.equal(first[0][0], 2);
  // 第二次全命中
  const second = await embedCached(['你好', '世界'], keyOf, fetcher);
  assert.equal(fetchCalls, 1, '全部命中缓存,不再 fetch');
  assert.deepEqual(second[1], first[1]);
  // 部分命中:只请求缺失的那条
  const third = await embedCached(['你好', '新文本'], keyOf, fetcher);
  assert.equal(fetchCalls, 2);
  assert.deepEqual(fetchedTexts, ['新文本']);
  assert.deepEqual(third[0], first[0]);
  assert.equal(third[1][0], 3);
});

test('embedCached:key 含 endpoint/model 则同文本跨配置不串用;空输入不发请求', async () => {
  clearEmbedCache();
  let calls = 0;
  const fetcher = async (missing: string[]): Promise<number[][]> => {
    calls++;
    return missing.map(() => [1, 2]);
  };
  await embedCached(['abc'], (t) => `epA|m1|${t}`, fetcher);
  await embedCached(['abc'], (t) => `epB|m1|${t}`, fetcher);
  assert.equal(calls, 2, '不同 endpoint/model 各自请求');
  const empty = await embedCached([], (t) => t, fetcher);
  assert.deepEqual(empty, []);
  assert.equal(calls, 2, '空输入不发请求');
});

test('embedCached:超过上限按 LRU 淘汰最久未用条目', async () => {
  clearEmbedCache();
  const fetcher = async (missing: string[]): Promise<number[][]> => missing.map(() => [7]);
  // 塞满并多塞 1 条 → 最早的 t0 被淘汰
  const all = Array.from({ length: EMBED_CACHE_MAX + 1 }, (_, i) => `t${i}`);
  for (const t of all) await embedCached([t], (x) => x, fetcher);
  assert.equal(embedCacheSize(), EMBED_CACHE_MAX);
  let calls = 0;
  const count = async (missing: string[]): Promise<number[][]> => {
    calls++;
    return missing.map(() => [9]);
  };
  await embedCached(['t1'], (x) => x, count);
  assert.equal(calls, 0, '新条目仍在缓存');
  await embedCached(['t0'], (x) => x, count);
  assert.equal(calls, 1, '最旧的 t0 已被淘汰,需重新请求');
});

test('store 向量缓存:重复读取不重建,写路径(增/删/改/删会话)后自动失效', () => {
  const idA = store.addMemory('缓存测试记忆 A', CONV);
  store.setMemoryEmbedding(idA, [1, 0, 0], 'test-model');
  const idB = store.addMemory('缓存测试记忆 B', OTHER);
  store.setMemoryEmbedding(idB, [0, 1, 0], 'test-model');

  const b0 = store.memoryEmbeddingCacheBuilds();
  const r1 = store.listMemoryEmbeddings();
  const b1 = store.memoryEmbeddingCacheBuilds();
  assert.equal(b1, b0 + 1, '首次读取构建一次');
  const r2 = store.listMemoryEmbeddings();
  assert.equal(store.memoryEmbeddingCacheBuilds(), b1, '二次读取命中缓存不重建');
  assert.equal(r1.length, r2.length);
  assert.equal(r1.find((r) => r.memoryId === idA)!.content, '缓存测试记忆 A');

  // restrict 过滤:只看本会话 + 全局
  const scoped = store.listMemoryEmbeddings(CONV);
  assert.ok(scoped.some((r) => r.memoryId === idA));
  assert.ok(!scoped.some((r) => r.memoryId === idB), '其它会话记忆不出现');
  assert.equal(store.memoryEmbeddingCacheBuilds(), b1, '过滤视图复用同一份缓存');

  // 新增 embedding → 失效重建
  const idC = store.addMemory('缓存测试记忆 C', CONV);
  store.setMemoryEmbedding(idC, [0, 0, 1], 'test-model');
  const r3 = store.listMemoryEmbeddings();
  assert.ok(r3.some((r) => r.memoryId === idC), '新增后可见');
  assert.equal(store.memoryEmbeddingCacheBuilds(), b1 + 1, '写入后缓存重建一次');

  // updateMemory 删旧 embedding → 失效;deleteMemory → 失效
  store.updateMemory(idC, '缓存测试记忆 C 改');
  assert.ok(!store.listMemoryEmbeddings().some((r) => r.memoryId === idC), '内容更新后旧向量被清');
  store.deleteMemory(idB);
  assert.ok(!store.listMemoryEmbeddings().some((r) => r.memoryId === idB), '删除后不再出现');

  // deleteConversation 级联清该会话向量
  store.deleteConversation(CONV);
  assert.ok(!store.listMemoryEmbeddings().some((r) => r.memoryId === idA));
});

test('cosinePre:与 cosine 结果一致;范数预计算正确;维度不符/零向量返回 0', () => {
  const a = new Float32Array([1, 2, 3]);
  const b = new Float32Array([4, 5, 6]);
  const na = Math.sqrt(1 + 4 + 9);
  const nb = Math.sqrt(16 + 25 + 36);
  const pre = store.cosinePre(a, na, b, nb);
  const plain = store.cosine(a, b);
  assert.ok(Math.abs(pre - plain) < 1e-6, '两种 cosine 结果一致');
  assert.ok(Math.abs(store.cosinePre(a, na, b) - plain) < 1e-6, '未传 bNorm 时现算范数');
  assert.equal(store.cosinePre(new Float32Array([1, 0]), 1, new Float32Array([1, 0, 0]), 1), 0, '维度不符返回 0');
  assert.equal(store.cosinePre(a, 0, b, nb), 0, '零向量返回 0');
  // listMemoryEmbeddings 行上的 norm 为真实 L2 范数
  const id = store.addMemory('范数测试', CONV);
  store.setMemoryEmbedding(id, [3, 4], 'test-model');
  const row = store.listMemoryEmbeddings().find((r) => r.memoryId === id)!;
  assert.ok(Math.abs(row.norm - 5) < 1e-5, `norm=${row.norm} 应为 5`);
});

test('recallMemories:向量缓存到位后检索行为不变(高相关第一,restrict 不越界)', async () => {
  const C3 = 'conv-perf-c';
  const idA = store.addMemory('Tailwind 偏好 perf', C3, 6);
  store.setMemoryEmbedding(idA, [1, 0], 'test-model');
  // 嵌入路径要达到 ≥3 个候选才进入 scoredMemories 重排(否则回落 FTS/recent)
  const idB = store.addMemory('Tailwind 习惯 B', C3, 4);
  store.setMemoryEmbedding(idB, [1, 0], 'test-model');
  const idC = store.addMemory('Tailwind 习惯 C', C3, 3);
  store.setMemoryEmbedding(idC, [0.8, 0.6], 'test-model');
  const idOther = store.addMemory('其它会话 Tailwind', OTHER, 9);
  store.setMemoryEmbedding(idOther, [1, 0], 'test-model');
  const embed: EmbedFn = async (texts) => texts.map((t) => (t.includes('tailwind') ? [1, 0] : [0, 1]));
  const out = await recallMemories({ query: 'tailwind 偏好', limit: 10, restrictConvId: C3, embed });
  assert.equal(out[0].id, idA, '高相关排第一');
  assert.ok(!out.some((r) => r.id === idOther), '其它会话不越界');
  assert.ok(out[0].score > 0, 'scoredMemories 返回加权综合分(>0)');
});

void run();
