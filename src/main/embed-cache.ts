// OPT-2: embedding 请求缓存 + 批次去重。
//
// 背景:每轮注入前 recallForInjection 都发一次 /embeddings HTTP;同一文本(同一条用户消息重发、
// 多会话共用 query、AgentTeams 并行成员同时首轮)会反复发同一请求。embedding 对给定
// (endpoint, model, text) 是确定性的,缓存命中直接返回即可。
//
// 策略:Map 插入序做 LRU(命中重插到队尾,超上限从队头淘汰);同批次重复文本只请求一次;
// 缓存缺失/条数不足时与旧实现同样抛错,由上层降级 FTS(不吞异常语义)。
export const EMBED_CACHE_MAX = 256;

const cache = new Map<string, number[]>();

export function clearEmbedCache(): void {
  cache.clear();
}

export function embedCacheSize(): number {
  return cache.size;
}

/**
 * @param texts 待求向量的文本(可含重复)
 * @param keyOf 文本 → 缓存键(应包含 endpoint/model,避免跨模型串用)
 * @param fetchVectors 仅对未命中文本发请求(顺序 = 首次出现顺序,已去重)
 */
export async function embedCached(
  texts: string[],
  keyOf: (text: string) => string,
  fetchVectors: (missing: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  if (!texts.length) return [];
  const keys = texts.map(keyOf);
  const out: Array<number[] | undefined> = new Array(texts.length);
  const missing: string[] = [];
  const missingIdx = new Map<string, number>();

  for (let i = 0; i < texts.length; i++) {
    const k = keys[i];
    const hit = cache.get(k);
    if (hit) {
      // LRU 触达:重插到队尾
      cache.delete(k);
      cache.set(k, hit);
      out[i] = hit;
    } else if (!missingIdx.has(k)) {
      missingIdx.set(k, missing.length);
      missing.push(texts[i]);
    }
  }

  if (missing.length) {
    const vecs = await fetchVectors(missing);
    for (let j = 0; j < missing.length; j++) {
      const v = vecs[j];
      if (!v || !v.length) continue;
      const k = keyOf(missing[j]);
      cache.set(k, Array.from(v));
      while (cache.size > EMBED_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    for (let i = 0; i < texts.length; i++) {
      if (!out[i]) {
        const v = cache.get(keys[i]);
        if (v) out[i] = v;
      }
    }
  }

  const res = out.filter((v): v is number[] => Array.isArray(v));
  if (res.length !== texts.length) throw new Error('embeddings 返回条数不足');
  return res;
}
