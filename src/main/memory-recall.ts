// 检索式记忆召回 —— 全局(recallForInjection)与会话限制(recallForInjectionSession)的统一实现。
//
// 2026-09 修复:会话限制模式(跨项目记忆关闭,即默认)原先只要库里有 embedding 就直接
// `listMemoryEmbeddings(convId).slice(0, N)` 返回 —— 不计算与 query 的相似度、SQL 无 ORDER BY
// (按 rowid 即最旧优先)。注入的"检索式记忆"与当前对话完全无关,且与全局路径行为不一致。
// 现在两种模式走同一条链,只差 restrictConvId:
//   1. embedding cosine 召回 top-30(宽召回)
//   2. scoredMemories 加权重排(importance/recency/relevance,池子按会话限制过滤)
//   3. FTS/LIKE 关键词兜底 → 4. recent-N 兜底
import * as store from './store';

/**
 * 构造记忆检索 query(2026-09 修复主题稀释):修前把最近 3 条用户消息拼接 500 字符送去
 * embedding — 多主题互相稀释,召回的信噪比很差。现以最新一条为主(截 300);
 * 最新消息过短(<20 字符,如「继续」「好的」)时并入上一条补充语境(截 400)。
 */
export function buildRecallQuery(prompts: string[]): string {
  const list = prompts.filter((p) => p && p.trim());
  if (!list.length) return '';
  const last = list[list.length - 1];
  let q = last.slice(0, 300);
  if (list.length >= 2 && last.trim().length < 20) {
    q = (list[list.length - 2].slice(0, 200) + ' ' + q).slice(0, 400);
  }
  return q;
}

export type RecalledMemory = {
  id: string;
  content: string;
  conversationId: string | null;
  /** 语义相关性(0-1);非 embedding 路径为 0。 */
  score: number;
};

/** embedding 可注入:生产传 glm.embed 包装,测试传 fake。 */
export type EmbedFn = (texts: string[]) => Promise<number[][]>;

export async function recallMemories(opts: {
  query: string;
  limit: number;
  /** undefined = 全局;传入 = 只召回该会话产生的记忆 + 无归属的全局记忆。 */
  restrictConvId?: string;
  embed: EmbedFn;
}): Promise<RecalledMemory[]> {
  const { query, limit, restrictConvId, embed } = opts;

  if (query) {
    // 1. embedding cosine 召回(有 embedding 且 query 非空时)
    try {
      const embedRows = store.listMemoryEmbeddings(restrictConvId);
      if (embedRows.length) {
        const qVecArr = await embed([query]);
        if (qVecArr[0]?.length) {
          const qVec = new Float32Array(qVecArr[0]);
          // OPT-2: query 范数只算一次;行向量范数由 store 缓存预计算(cosinePre),每轮不再重算 2×范数
          let qsq = 0;
          for (let i = 0; i < qVec.length; i++) qsq += qVec[i] * qVec[i];
          const qNorm = Math.sqrt(qsq);
          // 宽召回 top-30(score>0.2),修前会话模式完全没有这一步
          // (listMemoryEmbeddings 不带 kind,rule 若有 embedding 也会出现在这 ——
          //  稍后 candidateIds 处统一过滤,不在排序池内即不会入选)
          const candidates = embedRows
            .filter((r) => r.vec.length === qVec.length) // 换过 embedding 模型的历史向量维度不符,直接跳过
            .map((r) => ({ memoryId: r.memoryId, content: r.content, conversationId: r.conversationId, score: store.cosinePre(qVec, qNorm, r.vec, r.norm) }))
            .filter((r) => r.score > 0.2)
            .sort((a, b) => b.score - a.score)
            .slice(0, 30);
          if (candidates.length >= 3) {
            // 加权重排:① 只在召回候选集内重排(2026-09 修复排序池错位 —— 修前从全池选,
            // importance 高但与当前无关的记忆能挤掉相关候选);② relevance 按 memoryId 精确关联
            // ③ rule 不参与检索竞争(铁律区常驻,见 TaskManager 注入端)
            const candidateIds = new Set(candidates.filter((c) => (c as { kind?: string }).kind !== 'rule').map((c) => c.memoryId));
            const relevanceById = new Map(candidates.map((c) => [c.memoryId, c.score]));
            const scored = store.scoredMemories(
              query,
              limit,
              (_content, id) => relevanceById.get(id) ?? 0,
              restrictConvId,
              candidateIds,
            );
            if (scored.length >= 3) {
              // 2026-09 修复(反馈回路):注入路径不再 touchMemoryUsed。修前每轮注入 touch 15 条 →
              // last_used=now → recency≈1 → 下轮继续霸榜,检索退化成"固定 15 条轮播",还污染 decay 的
              // "被用过"信号。last_used 现在只由 agent 主动调用 recall_memory 工具时更新(tools.ts)。
              return scored.map(({ id, content, conversation_id, score }) => ({ id, content, conversationId: conversation_id, score }));
            }
            return candidates.slice(0, limit).map(({ memoryId: id, content, conversationId, score }) => ({ id, content, conversationId, score }));
          }
        }
      }
    } catch {
      /* embedding 失败 → FTS 兜底 */
    }

    // 2. FTS/LIKE 关键词兜底(≥2 条命中才算有效召回)
    try {
      const ftsHits = store.searchMemories(query, limit, restrictConvId);
      if (ftsHits.length >= 2) {
        return ftsHits.map(({ id, content, conversation_id }) => ({ id, content, conversationId: conversation_id, score: 0 }));
      }
    } catch {
      /* → recent-N 兜底 */
    }
  }

  // 3. recent-N 兜底:restrict 时仍含无归属全局记忆(会话内无历史时冷启动需要基本上下文)。
  // rule 不进检索池:规则走铁律区常驻注入(TaskManager),混进 top-15 只会挤掉相关事实。
  const rows = restrictConvId
    ? store.loadMemories().filter((m) => m.conversation_id === null || m.conversation_id === restrictConvId)
    : store.loadMemories();
  return rows
    .filter((m) => (m as { kind?: string }).kind !== 'rule')
    .slice(0, limit)
    .map(({ id, content, conversation_id }) => ({ id, content, conversationId: conversation_id, score: 0 }));
}
