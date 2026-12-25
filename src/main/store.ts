// SQLite + FTS5 persistence. Port of Swift Store.swift, MVP schema only:
// history(FTS, recall_memory) + conversations + turns + memories.
// better-sqlite3 is synchronous — no dispatch-queue locking needed (unlike the Swift port).
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { ChatMsg, Conversation, DbCompactResult, DbHealth, EngineKind, Turn, UsageStats } from '../shared/types';
import { newTurn, BUILTIN_ENGINE_KINDS, isPluginEngine, type BuiltinEngineKind, type ConvEvent } from '../shared/types';
import { getBoard as getBoardExternal } from './blackboard'; // 团队看板读黑板 stats/notes(黑板不依赖本模块,无环)
import { parseStoredAssertions, type AssertionDsl } from './assertions'; // 契约断言(可执行完成定义)

let db: Database.Database;

function dbFile(): string {
  return path.join(app.getPath('userData'), 'history.db');
}

// Mirror Swift hasColumn(): check before ALTER so re-runs don't spam errors.
// 白名单校验表名:此函数只服务内部固定表名,但拼进 PRAGMA 的字符串必须不可能是注入载体。
function hasColumn(table: string, column: string): boolean {
  if (!/^[A-Za-z0-9_]+$/.test(table)) throw new Error(`hasColumn: illegal table name ${table}`);
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

// DDL 列名/类型断言:ALTER TABLE 拼接的字面量必须符合标识符/类型语法。
// migration 清单是代码内字面量,当前全安全;断言防的是未来手滑把外部输入拼进清单。
function assertDdlIdent(s: string, kind: 'column' | 'type'): void {
  // type 允许尾随 "DEFAULT <数字字面量>"(如 INTEGER DEFAULT 0)——置顶列迁移经此通道,
  // 其余大写类型词/空格不变;数字与小数点无法构成注入面。
  const ok = kind === 'column'
    ? /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)
    : /^[A-Z ]+(?: DEFAULT -?[0-9.]+)?$/.test(s);
  if (!ok) throw new Error(`initStore: illegal DDL ${kind}: ${s}`);
}

// 检查表是否存在(旧版 DB 可能未迁移,memory_embeddings/memory_meta 等表缺失)
function hasTable(table: string): boolean {
  return (db.prepare("SELECT count(*) as n FROM sqlite_master WHERE type='table' AND name=?;").get(table) as { n: number }).n > 0;
}

export function initStore(): void {
  const file = dbFile();
  const fresh = !fs.existsSync(file);
  db = new Database(file);
  // OPT-13: 新建库开启 incremental auto_vacuum(必须在建表前设才生效)——
  // 之后 DELETE 释放的页可被 incremental_vacuum 增量还给 OS,不阻塞。
  // 旧库保持原模式,可用 compactStore({full:true}) 做一次 VACUUM 切换(auto_vacuum 不能原地改)。
  if (fresh) db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.pragma('journal_mode = WAL');
  // ponytail: multi-statement .exec runs the whole batch (like sqlite3_exec) —
  // .prepare would only run the first statement and silently skip the rest.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS history USING fts5(role, content);
    CREATE TABLE IF NOT EXISTS conversations(
      id TEXT PRIMARY KEY, engine TEXT, cwd TEXT, created_at REAL);
    -- cost/tokens_in/tokens_out 是 data 的聚合冗余列(2026-11-19):启动时若走
    -- SUM(json_extract(data,'$.costUSD')) 要解析全表(1.2GB / 8737 行,实测 11.4s)。
    -- 由 saveTurn 同事务从 turn 对象直写,读时 SUM 数值列 → 毫秒级。见下方回填迁移。
    CREATE TABLE IF NOT EXISTS turns(
      id TEXT PRIMARY KEY, conv_id TEXT, data TEXT, created_at REAL,
      cost REAL DEFAULT 0, tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS turns_conv ON turns(conv_id);
    CREATE TABLE IF NOT EXISTS conv_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT,
      ts REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_events_conv ON conv_events(conv_id, seq);
    -- pruneOldConvEvents 按 ts 范围 DELETE(90 天保留):无此索引时每 5 次 done 全表扫 60 万+行。
    -- Range index for the 90-day prune DELETE (else a full-table scan every 5th done).
    CREATE INDEX IF NOT EXISTS idx_events_ts ON conv_events(ts);
    CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, content TEXT, created_at REAL);
    CREATE TABLE IF NOT EXISTS memory_triples(
      id TEXT PRIMARY KEY, subject TEXT, predicate TEXT, object TEXT,
      conversation_id TEXT, created_at REAL);
    CREATE TABLE IF NOT EXISTS cron_tasks(
      id TEXT PRIMARY KEY, cron TEXT, prompt TEXT, cwd TEXT, model TEXT,
      enabled INTEGER DEFAULT 1, last_run INTEGER, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS memory_embeddings(
      memory_id TEXT PRIMARY KEY, vec BLOB, model TEXT, created_at REAL);
    CREATE TABLE IF NOT EXISTS pipelines(
      id TEXT PRIMARY KEY, name TEXT, data TEXT, cwd TEXT, created_at REAL);
    CREATE TABLE IF NOT EXISTS prompt_templates(
      id TEXT PRIMARY KEY, name TEXT, data TEXT, created_at REAL);
    CREATE TABLE IF NOT EXISTS cost_log(
      id TEXT PRIMARY KEY, conv_id TEXT, engine TEXT, amount REAL, tokens INTEGER, ts REAL,
      tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
      cache_read INTEGER DEFAULT 0, cache_creation INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS custom_tools(
      id TEXT PRIMARY KEY, name TEXT, description TEXT, parameters TEXT, command_tpl TEXT, timeout_ms INTEGER, created_at REAL);
    CREATE TABLE IF NOT EXISTS memory_meta(
      memory_id TEXT PRIMARY KEY, weight REAL DEFAULT 1.0, last_used REAL DEFAULT 0, use_count INTEGER DEFAULT 0);
    -- 跨会话引用:用户在一个会话里 @conv:xxx 引用另一个会话的结果。
    -- ref_conv 是被引用的会话,source_conv 是引用方(可空 = 临时引用未持久化)。
    CREATE TABLE IF NOT EXISTS conv_refs(
      id TEXT PRIMARY KEY, source_conv TEXT, ref_conv TEXT, ref_turn_idx INTEGER,
      created_at REAL);
    -- 会话级 KV 锚点(P0-2):remember_fact / recall_fact 用。
    -- key 在同一 conv 内唯一,value 是 JSON 或纯文本。sub-agent 也可以 recall_fact 跨子任务共享。
    CREATE TABLE IF NOT EXISTS conv_facts(
      conv_id TEXT, key TEXT, value TEXT, updated_at REAL,
      PRIMARY KEY(conv_id, key));
    -- P2:AgentTeams — 团队成员 + 他们的历史。每个 team 挂在主 conv 下,多个 member 各自独立 history。
    CREATE TABLE IF NOT EXISTS team_members(
      team_id TEXT, member_id TEXT, name TEXT, role TEXT,
      history TEXT, last_message TEXT, last_result TEXT,
      status TEXT, created_at REAL, updated_at REAL,
      PRIMARY KEY(team_id, member_id));
    -- V2 逐步持久化:每步完成后存 plan JSON + execHistory JSON。
    -- crash 后 resume 时读取最后一条 v2_state 恢复执行进度。
    -- row_type = 'step_checkpoint':逐步 checkpoint; row_type = 'final':最终结果。
    CREATE TABLE IF NOT EXISTS v2_state(
      conv_id TEXT, step_id TEXT, row_type TEXT,
      plan_json TEXT, history_json TEXT, created_at REAL,
      PRIMARY KEY(conv_id, step_id));
    -- 后台 Job(V3 deep Job 化):payload/checkpoint/result 均 JSON 整体存取,
    -- checkpoint 由 executeDAG 节点迁移时整体覆写(节点级写放大可接受,DAG <30 节点)。
    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, turn_id TEXT,
      kind TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT DEFAULT '', payload TEXT DEFAULT '', checkpoint TEXT,
      result TEXT, error TEXT, cost_usd REAL DEFAULT 0,
      created_at INTEGER, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_jobs_conv ON jobs(conv_id);
    -- P0: Memory Blocks — 结构化核心记忆(借鉴 Letta Memory Blocks)。
    -- label 是 block 类型(persona/user_profile/project_context/active_goals),
    -- value 是内容,char_limit 防膨胀,read_only 标记不可被 agent 编辑。
    -- 与 memories 的区别:memories 是追加式事实流,memory_blocks 是结构化、可原地编辑的常驻块。
    CREATE TABLE IF NOT EXISTS memory_blocks(
      label TEXT PRIMARY KEY, value TEXT, char_limit INTEGER DEFAULT 2000,
      read_only INTEGER DEFAULT 0, updated_at REAL);
    -- P2: Episodic Memory — 会话摘要(每次 done 后自动提取)。
    -- 与 memories(facts)的区别:episodic 是"这次会话做了什么"的叙事摘要,
    -- memories 是"关于用户的持久事实"。episodic 用于跨会话回忆"上次那个 bug 怎么修的"。
    CREATE TABLE IF NOT EXISTS episodic_memories(
      id TEXT PRIMARY KEY, conv_id TEXT, summary TEXT,
      importance INTEGER DEFAULT 5, tags TEXT,
      created_at REAL);
    -- FTS history 的 rowid → conv_id 映射。旁表而非给 FTS5 加列:ALTER 语义不透明,
    -- 旁表 O(1) 查,旧数据无映射 → 搜索命中但无"所属会话"链接(可接受降级)。
    -- / rowid → conv_id side map for FTS history; replaces the 50× full-table LIKE scan.
    CREATE TABLE IF NOT EXISTS history_conv(id INTEGER PRIMARY KEY, conv_id TEXT);
    -- P0 隐式反馈仪表(2026-11-18):turn_feedback 早就有表有字段,但代码里零引用 ——
    -- 从来没写过一个字节。"哪个 turn 被用户否掉"是能力进化唯一免费的真信号
    -- (技能淘汰 / 基因选择 / 私有基准集全靠它),这里由 TaskManager 落账:
    --   correction/tags 用户下一轮带着不满回来(「你又/我说过/还是错」)
    --   reask          用户把差不多的话再问一遍(上一轮等于白干)
    --   error/aborted  引擎侧失败或用户点停止(用户没得到结果,不接受)
    -- rating: -1 = 否定/失败;+1 = 显式肯定(UI 点赞入口,当前无)。
    CREATE TABLE IF NOT EXISTS turn_feedback(turn_id TEXT PRIMARY KEY, rating INTEGER, tags TEXT);
    -- 一次性后台迁移的完成标记(2026-11-19)。放独立小表而不是塞进 settings:
    -- 这类标记由数据体量决定(跑完 8766 轮才可以置位),和用户配置无关。
    -- Flags for one-shot background backfills (resumable across restarts).
    CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY, value TEXT);
    -- 蒸馏溯源(2026-11-18):每个蒸馏技能记它出自哪一轮。没有这张表,"这个技能到底从
    -- 哪次任务长出来的"无从考证,也就没法在来源轮次被用户否决时把它降级 —— 50 个技能
    -- 垒在一起,好坏同权,劣币驱逐良币。
    -- Provenance: which turn produced this distilled skill. Enables demotion when the
    -- source turn was rejected by the user.
    CREATE TABLE IF NOT EXISTS skill_origin(
      slug TEXT PRIMARY KEY,      -- distilled/<slug> 的目录名
      name TEXT,                  -- frontmatter name(引擎里的名字)
      turn_id TEXT, conv_id TEXT, -- 来源轮次 / 会话(旧数据可能为空)
      created_at REAL);
    CREATE INDEX IF NOT EXISTS idx_skill_origin_turn ON skill_origin(turn_id);
    -- 技能加载计数:淘汰的第二类判据(0 次加载 = 死技能)。做成增量计数而不是每次扫
    -- turns 的 JSON —— 2GB 库上 json_each 一次约 11s,不能放主线程。
    CREATE TABLE IF NOT EXISTS skill_usage(
      name TEXT PRIMARY KEY, loads INTEGER DEFAULT 0, last_load_at REAL);
    -- Intent 账本(2026-11):把「用户要什么 / 什么算完成 / 花了多少」从聊天记录里
    -- 提成独立对象。contract 是可验收的完成定义(不是愿望);status 只有
    -- open/done/dropped 三态,done 必须由 intent_done 的证据闸放行。
    -- The intent ledger: the durable "what was asked / what counts as done / what it cost" object.
    -- 断言列(2026-11 契约可执行化):JSON 数组,存 AssertionDsl。空 = 只走证据闸。
    CREATE TABLE IF NOT EXISTS intents(
      id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, turn_id TEXT,
      title TEXT NOT NULL DEFAULT '', contract TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      budget_usd REAL DEFAULT 0, spent_usd REAL DEFAULT 0,
      assertions TEXT,
      created_at REAL, updated_at REAL);
    CREATE INDEX IF NOT EXISTS idx_intents_conv ON intents(conv_id, created_at);
    -- 证据账本:每条"可核验的事实"(诊断通过/测试通过/视觉通过)落一行。
    -- ok=0 也记 —— 失败证据是拒绝完成的理由,不能只存好话。
    CREATE TABLE IF NOT EXISTS intent_evidence(
      id TEXT PRIMARY KEY, intent_id TEXT NOT NULL,
      kind TEXT NOT NULL, ref TEXT, ok INTEGER NOT NULL,
      detail TEXT, at REAL);
    CREATE INDEX IF NOT EXISTS idx_intent_evidence_intent ON intent_evidence(intent_id, at);
    -- Guardian 审查记录(2026-12):每条本会弹窗的命令由便宜模型审一次,人工决定后回填对照。
    -- 影子模式只写不改行为;半自动模式据此统计一致率,人工没点头前永远只是记录。
    CREATE TABLE IF NOT EXISTS guardian_reviews(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id TEXT, ts REAL NOT NULL, cmd TEXT NOT NULL, cwd TEXT, mode TEXT NOT NULL,
      verdict TEXT, risk TEXT, confidence REAL, reason TEXT,
      model TEXT, ms INTEGER, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL,
      human TEXT NOT NULL, agrees INTEGER);
    CREATE INDEX IF NOT EXISTS idx_guardian_ts ON guardian_reviews(ts);
  `);
  // 老库补列:契约断言(2026-11)。hasColumn 先查后 ALTER,重跑不报错。
  if (!hasColumn('intents', 'assertions'))
    db.exec(`ALTER TABLE intents ADD COLUMN assertions TEXT;`);
  // ts 列补迁移:最早的库只有 (turn_id, rating, tags) 三列。
  if (!hasColumn('turn_feedback', 'ts'))
    db.exec(`ALTER TABLE turn_feedback ADD COLUMN ts REAL;`);
  for (const [col, def] of [
    ['custom_title', 'TEXT'],
    ['direct_history', 'TEXT'],
    ['engine_session_id', 'TEXT'],
    ['model', 'TEXT'],
    ['branch_info', 'TEXT'],   // JSON: BranchInfo(branchFrom 的来源信息),null = 原创会话
    ['pipeline_id', 'TEXT'],   // pipeline 创建的会话标记,null = 非 pipeline
    ['goal', 'TEXT'],          // 会话目标(/goal 设置,持续注入 systemPrompt),null = 无目标
    ['profile_id', 'TEXT'],    // 绑定的模型配置档 ID,null = 用全局默认配置
    ['high_fidelity', 'INTEGER'], // deprecated: 旧列,保留做 migration 兼容(见 context_mode)
    ['context_mode', 'TEXT'],     // 上下文模式:standard(默认) / hifi(不截断+大预算) / 未来可扩展
    ['persona_enabled', 'INTEGER'], // 替身画像开关:1 = 注入(默认), 0 = 本会话关闭
    ['loop_ralph', 'INTEGER'],    // V5 Ralph 自迭代开关:1 = 该会话 DirectV5 走 Ralph 循环(默认 0/NULL = 关)
    ['cross_project_memory', 'INTEGER'], // 跨项目记忆开关:1 = 全局检索, 0/NULL = 仅本会话(默认)
    ['updated_at', 'REAL'],       // 最后活动时间:每次 saveTurn / saveConversation 时更新。用于侧栏"按最近活动排序"
    ['sub_agent_model', 'TEXT'],  // 子 agent 模型(空 = 跟随主模型),每会话独立保存
    ['wecom_key', 'TEXT'],        // 企微会话来源 key(userid),用于按用户复用会话
    ['feishu_key', 'TEXT'],       // 飞书会话来源 key(open_id),用于按用户复用会话
    ['suggested_title', 'TEXT'],  // P1-4:后台自动生成的标题建议(未采纳前不改 custom_title)
  ] as const) {
    assertDdlIdent(col, 'column'); assertDdlIdent(def, 'type');
    if (!hasColumn('conversations', col)) db.exec(`ALTER TABLE conversations ADD COLUMN ${col} ${def};`);
  }
  // conversations.first_prompt 冗余列(2026-11-20):loadConversations 原来对每个会话单独跑
  // `SELECT json_extract(data,'$.prompt') FROM turns WHERE conv_id=? ORDER BY created_at LIMIT 1`
  // —— 394 个会话实测 364ms,占启动加载 450ms 的 70%,且每查一次都要读整行 ~150KB 的 JSON。
  // 侧栏标题只需要首条 prompt 的开头,所以存前 500 字符足够。列刚建时一次性回填。
  // First-prompt denormalization: removes a 394× N+1 that re-parsed full turn bodies on startup.
  if (!hasColumn('conversations', 'first_prompt')) {
    db.exec('ALTER TABLE conversations ADD COLUMN first_prompt TEXT;');
    db.exec(`UPDATE conversations SET first_prompt = (
      SELECT substr(json_extract(data,'$.prompt'),1,500) FROM turns
       WHERE turns.conv_id = conversations.id ORDER BY created_at LIMIT 1);`);
  }
  // cost_log 加输入/输出拆分列(v3.6.4):旧行默认 0。
  for (const col of ['tokens_in', 'tokens_out'] as const) {
    if (!hasColumn('cost_log', col)) db.exec(`ALTER TABLE cost_log ADD COLUMN ${col} INTEGER DEFAULT 0;`);
  }
  // 会话置顶(2026-10-30):pinned 1 = 置顶;pinned_at = 置顶时间(置顶组内部排序)。
  for (const col of [['pinned', 'INTEGER DEFAULT 0'], ['pinned_at', 'REAL']] as const) {
    const [cn, cd] = col;
    assertDdlIdent(cn, 'column'); assertDdlIdent(cd, 'type');
    if (!hasColumn('conversations', cn)) db.exec(`ALTER TABLE conversations ADD COLUMN ${cn} ${cd};`);
  }
  // cost_log 加缓存拆分列(v3.9.7):cache_read(~10% 价)/ cache_creation(~125% 价),
  // 看板真口径命中率与计价修正的数据源;旧行默认 0。
  for (const col of ['cache_read', 'cache_creation'] as const) {
    if (!hasColumn('cost_log', col)) db.exec(`ALTER TABLE cost_log ADD COLUMN ${col} INTEGER DEFAULT 0;`);
  }
  // cron_tasks 加 conv_id 列:定时任务绑定固定频道(每次触发复用同一会话,防侧栏滚雪球)。
  // cron_tasks.conv_id: bind each task to one persistent channel (reused on every fire).
  if (!hasColumn('cron_tasks', 'conv_id'))
    db.exec(`ALTER TABLE cron_tasks ADD COLUMN conv_id TEXT;`);
  // cron_tasks 加 model 列:任务级模型配置档 ID(ModelProfile.id),NULL = 跟随全局默认。
  // cron_tasks.model: per-task model profile id; NULL = follow the global default.
  if (!hasColumn('cron_tasks', 'model'))
    db.exec(`ALTER TABLE cron_tasks ADD COLUMN model TEXT;`);
  // memories 加 conversation_id(nullable:历史行 + 全局导入的都为 NULL,意为「来源频道未知/全局」)。
  if (!hasColumn('memories', 'conversation_id'))
    db.exec(`ALTER TABLE memories ADD COLUMN conversation_id TEXT;`);
  // P1: memories 加 importance 列(1-10 分,LLM 提取时输出,默认 5)。
  // 检索排序:importance * 0.5 + recency * 0.3 + relevance * 0.2。
  if (!hasColumn('memories', 'importance'))
    db.exec(`ALTER TABLE memories ADD COLUMN importance INTEGER DEFAULT 5;`);
  // 记忆分型(2026-09 纠错闭环):kind = fact(默认)/ rule(约束/铁律)/ preference(偏好,暂与 fact 同权)。
  // rule 带 trigger(分号分隔的场景关键词,如 "git push;push origin")与 strikes(违反计数),
  // struck_at = 最近一次被纠正时间戳(热区依据),cooled_at = 降温完成时间戳。
  // 老数据不动(隐式 fact),rule 不参与检索式召回 —— 规则靠常驻注入,不靠相关性抢 top-15。
  if (!hasColumn('memories', 'kind'))
    db.exec(`ALTER TABLE memories ADD COLUMN kind TEXT DEFAULT 'fact';`);
  if (!hasColumn('memories', 'trigger_kw'))
    db.exec(`ALTER TABLE memories ADD COLUMN trigger_kw TEXT;`);
  if (!hasColumn('memories', 'strikes'))
    db.exec(`ALTER TABLE memories ADD COLUMN strikes INTEGER DEFAULT 0;`);
  if (!hasColumn('memories', 'struck_at'))
    db.exec(`ALTER TABLE memories ADD COLUMN struck_at REAL;`);
  // lessons 层(2026-10,hindsight 启发): kind='lesson' 存「任务/工程教训」(踩坑复盘),
  // 与 fact(用户事实)分流。scope_cwd = 教训适用的仓库根(绝对路径);
  // NULL = 全局教训(任何项目可注入)。不进检索式召回池 —— 教训靠 cwd 匹配的常驻注入。
  if (!hasColumn('memories', 'scope_cwd'))
    db.exec(`ALTER TABLE memories ADD COLUMN scope_cwd TEXT;`);
  // turns 聚合冗余列(2026-11-19 启动体检):loadConversations 的侧栏聚合原先对全表
  // SUM(json_extract(data,'$.costUSD')) —— 8737 行 / 均值 122KB 的 JSON 全部 C 侧解析,
  // 在本机 3GB 库上实测 11.38s,且是冷启动同步执行(期间所有 IPC 排不上队)。
  // 列由 saveTurn 在同一条 INSERT 里从 turn 对象直写,与 data 同事务落库 ——
  // 这不是"增量维护"(那种才会漂移),data 与列永远同生共死。
  const backfillTurnAgg = !hasColumn('turns', 'cost');
  for (const [col, def] of [
    ['cost', 'REAL DEFAULT 0'],
    ['tokens_in', 'INTEGER DEFAULT 0'],
    ['tokens_out', 'INTEGER DEFAULT 0'],
  ] as const) {
    assertDdlIdent(col, 'column'); assertDdlIdent(def, 'type');
    if (!hasColumn('turns', col)) db.exec(`ALTER TABLE turns ADD COLUMN ${col} ${def};`);
  }
  // 存量回填:仅列刚建时跑一次(单条 UPDATE 原子)。老行不填 → 侧栏成本/ token 显示 0。
  // 代价:本机 8737 行 / 1.2GB 实测 ~33s(读 JSON + 重写整行)。一次性,之后永久走索引。
  // One-shot backfill (atomic single statement) when the columns are freshly added.
  if (backfillTurnAgg) {
    const rows = (db.prepare('SELECT COUNT(*) AS n FROM turns;').get() as { n: number }).n;
    if (rows > 0) console.log(`[store] 首次迁移:为 ${rows} 条 turn 回填 cost/tokens 聚合列(库越大越久,一次性)…`);
    db.exec(`UPDATE turns SET
      cost       = COALESCE(json_extract(data,'$.costUSD'),0),
      tokens_in  = COALESCE(json_extract(data,'$.tokensIn'),0),
      tokens_out = COALESCE(json_extract(data,'$.tokensOut'),0);`);
    if (rows > 0) console.log('[store] 回填完成');
  }
  // 覆盖索引:光有冗余列不够 —— SUM 仍要扫全表的行页(行存,读一列也要载入整行 122KB),
  // 实测只从 11.38s 降到 6.08s。加上本索引后聚合只扫 500KB 索引 → 6ms(实测)。
  // 必须建在回填之后:否则 8737 次索引维护白做一遍。
  // Covering index: the aggregation reads only this 500KB index instead of 1.2GB of rows.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_agg ON turns(conv_id, cost, tokens_in, tokens_out);`);
  // P0: 初始化 Memory Blocks 默认值
  initMemoryBlocks();
}

// P1: 退出前截断 WAL(WAL 通常几 MB,毫秒级)。VACUUM 不做 —— 433MB 库会分钟级阻塞,
// 删除释放的空间不回收;库真过大时手动 VACUUM 一次即可。
export function checkpointWal(): void {
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* busy:有未完成事务时忽略 */ }
}

// ── OPT-13: 数据库体积治理 ──
// 旧行为:只靠 pruneOldConvEvents 清行,SQLite 删除释放的页进 freelist 不还给 OS;
// VACUUM 在 400MB+ 库上会分钟级阻塞,所以从不自动做。现在四层:
//   ① 新建库 auto_vacuum=INCREMENTAL(见 initStore)
//   ② 启动时 incrementalVacuumOnBoot(≤2000 页/次,毫秒级)+ WAL checkpoint
//   ③ storeHealth():文件/WAL 体积、freelist 可回收量、各表行数、模式 → 体检 + 告警
//   ④ compactStore(full?) / cleanupOrphans():手动入口;full=VACUUM(顺带把旧库切成 INCREMENTAL)

function fileBytes(p: string): number {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function pragmaInt(name: string): number {
  try {
    const row = db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown> | undefined;
    const v = row ? Object.values(row)[0] : 0;
    return Number(v) || 0;
  } catch {
    return 0;
  }
}

/** 数据库体检:体积、页统计、可回收空间、各表行数、告警。只读,毫秒级。 */
export function storeHealth(): DbHealth {
  const file = dbFile();
  const sizeBytes = fileBytes(file);
  const walBytes = fileBytes(file + '-wal');
  const shmBytes = fileBytes(file + '-shm');
  const pageSize = pragmaInt('page_size') || 4096;
  const pageCount = pragmaInt('page_count');
  const freelistPages = pragmaInt('freelist_count');
  const autoVacuum = pragmaInt('auto_vacuum'); // 0 off / 1 full / 2 incremental
  let journalMode = 'unknown';
  try {
    const row = db.prepare('PRAGMA journal_mode;').get() as Record<string, unknown> | undefined;
    journalMode = String(row ? Object.values(row)[0] ?? 'unknown' : 'unknown');
  } catch { /* ignore */ }
  const tables: Array<{ name: string; rows: number }> = [];
  for (const name of [
    'conversations', 'turns', 'conv_events', 'memories', 'memory_embeddings', 'episodic_memories',
    'history', 'history_conv', 'cost_log', 'jobs', 'intents', 'guardian_reviews', 'team_members',
  ]) {
    try {
      if (!hasTable(name)) continue;
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM "${name}";`).get() as { n: number }).n;
      tables.push({ name, rows: Number(n) || 0 });
    } catch { /* 单表统计失败不影响整体体检 */ }
  }
  const reclaimableBytes = freelistPages * pageSize;
  const sizeMB = Math.round((sizeBytes / 1048576) * 10) / 10;
  const warnings: string[] = [];
  if (sizeMB >= 200) warnings.push(`数据库 ${sizeMB}MB 偏大:可运行 compact(db-compact) 清理孤儿并按需 VACUUM(大库会阻塞数十秒到数分钟)`);
  if (reclaimableBytes >= 32 * 1048576) warnings.push(`有 ${(reclaimableBytes / 1048576).toFixed(0)}MB 空闲页可回收(compactStore 增量回收即可)`);
  if (autoVacuum === 0) warnings.push('旧库未开启增量回收(auto_vacuum=0):可选一次完整 VACUUM 切换(之后删除页自动可回收)');
  if (walBytes >= 64 * 1048576) warnings.push(`WAL 文件 ${(walBytes / 1048576).toFixed(0)}MB 偏大:checkpointWal() 可截断`);
  return {
    file, sizeBytes, walBytes, shmBytes, sizeMB,
    pageSize, pageCount, freelistPages, reclaimableBytes,
    autoVacuum, journalMode, tables, warnings,
  };
}

/**
 * 启动时增量回收:仅对 auto_vacuum=INCREMENTAL 的库有效,最多回收 maxPages 页(毫秒级)。
 * 返回实际回收页数(0 = 旧库/无空闲页)。
 */
export function incrementalVacuumOnBoot(maxPages = 2000): number {
  try {
    if (pragmaInt('auto_vacuum') !== 2) return 0;
    const free = pragmaInt('freelist_count');
    if (free <= 0) return 0;
    const n = Math.min(Math.max(1, Math.floor(maxPages)), free);
    db.exec(`PRAGMA incremental_vacuum(${n});`);
    return n;
  } catch {
    return 0;
  }
}

/**
 * 手动压缩。
 * - 默认 incremental:只回收空闲页(auto_vacuum=2 才有效),快、不阻塞;
 * - full=true:VACUUM 整库重写(旧库 auto_vacuum=0 时先切 INCREMENTAL,趁这次重写生效)。大库会阻塞。
 */
export function compactStore(opts: { full?: boolean } = {}): Omit<DbCompactResult, 'orphans'> {
  const file = dbFile();
  const mode: 'incremental' | 'full' = opts.full ? 'full' : 'incremental';
  const beforeBytes = fileBytes(file) + fileBytes(file + '-wal');
  try {
    if (opts.full) {
      if (pragmaInt('auto_vacuum') !== 2) db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      db.exec('VACUUM;');
    } else if (pragmaInt('auto_vacuum') === 2) {
      db.exec('PRAGMA incremental_vacuum;');
    }
    checkpointWal();
    const afterBytes = fileBytes(file) + fileBytes(file + '-wal');
    return { ok: true, mode, beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes) };
  } catch (e) {
    return {
      ok: false, mode, beforeBytes, afterBytes: beforeBytes, reclaimedBytes: 0,
      error: String((e as Error)?.message ?? e),
    };
  }
}

/**
 * 清理孤儿行:conv_id 已不在 conversations 表里的残留(turns / conv_events / cost_log / 历史索引 /
 * jobs / v2_state / episodic / conv_facts / guardian_reviews),以及没有对应 memory 的向量/meta。
 * 幂等;空串/NULL 的 conv_id 视为全局数据不动。
 */
export function cleanupOrphans(): { total: number; tables: Record<string, number> } {
  const tables: Record<string, number> = {};
  const del = (label: string, sql: string): void => {
    try {
      const r = db.prepare(sql).run() as { changes: number };
      const n = Number(r.changes) || 0;
      if (n > 0) tables[label] = n;
    } catch { /* 表不存在/列缺失 → 跳过 */ }
  };
  const orphanConv = `SELECT id FROM conversations`;
  db.transaction(() => {
    if (hasTable('history_conv')) {
      // FTS 行必须先按旁表删,再删旁表本身(否则 rowid 映射丢失后 FTS 行永远清不掉)
      del('history', `DELETE FROM history WHERE rowid IN (SELECT id FROM history_conv WHERE conv_id IS NOT NULL AND conv_id <> '' AND conv_id NOT IN (${orphanConv}));`);
      del('history_conv', `DELETE FROM history_conv WHERE conv_id IS NOT NULL AND conv_id <> '' AND conv_id NOT IN (${orphanConv});`);
    }
    for (const [t, col] of [
      ['turns', 'conv_id'], ['conv_events', 'conv_id'], ['cost_log', 'conv_id'], ['v2_state', 'conv_id'],
      ['jobs', 'conv_id'], ['conv_facts', 'conv_id'], ['episodic_memories', 'conv_id'], ['guardian_reviews', 'conv_id'],
    ] as const) {
      if (!hasTable(t)) continue;
      del(t, `DELETE FROM ${t} WHERE ${col} IS NOT NULL AND ${col} <> '' AND ${col} NOT IN (${orphanConv});`);
    }
    if (hasTable('intents')) del('intents', `DELETE FROM intents WHERE conv_id IS NOT NULL AND conv_id <> '' AND conv_id NOT IN (${orphanConv});`);
    if (hasTable('intent_evidence')) {
      del('intent_evidence', `DELETE FROM intent_evidence WHERE intent_id NOT IN (SELECT id FROM intents);`);
    }
    if (hasTable('memory_embeddings') && hasTable('memories')) {
      del('memory_embeddings', `DELETE FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories);`);
    }
    if (hasTable('memory_meta') && hasTable('memories')) {
      del('memory_meta', `DELETE FROM memory_meta WHERE memory_id NOT IN (SELECT id FROM memories);`);
    }
  })();
  const total = Object.values(tables).reduce((a, b) => a + b, 0);
  return { total, tables };
}

// Prepared statement 缓存:热路径函数(appendMessage/saveTurn 等)每次调用都 prepare,
// 产生大量临时 Statement JS 对象 + GC 压力。缓存复用,避免内存抖动。
const stmtCache = new Map<string, Database.Statement>();
/** 缓存式 prepare(web-companion 复用同一缓存,避免重复 prepare)。 */
export function stmt(sql: string): Database.Statement {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}

// MARK: message-level FTS (recall_memory searches this)
// ponytail: FTS 只服务搜索,行内容封顶 —— 工具结果全文(8-12KB)曾是 433MB 库的主要增长源;
// 搜索命中需要全文去 turns 里看。
// 2026-10-30 二次瘦身:cap 4000→1200。实测消费链(recall_memory)最多只读 content 前 500 字符
// (embedding 重排 hitTexts slice(0,500))+ 200 字符预览,4K 是 3 倍冗余;history_content 曾占 567MB。
// 1200 = 重排 500 × 2 余量 + 预览 200。匹配召回范围同步缩到前 1200 字符 —— 关键词集中于
// 开头/上下文头部,实测尾部样本 61% 行本就 ≤1K,召回质量无感知差异。
// ponytail: FTS is search-only; rows capped. recall_memory reads ≤500 chars (rerank) +
// 200 (preview); 1200 covers both with headroom. history_content was 567MB at cap=4000.
const FTS_CONTENT_CAP = 1_200;

// ── 存量重缩(2026-10-30):旧 cap=4000 时代写入的超长行,分批压到新 cap ──
// 启动后异步跑(app idle 不抢启动);批间 setTimeout 让事件循环呼吸,better-sqlite3 同步
// 事务单批 <100ms 不冻结 UI。截断只去尾部 → 各行前 500 字符不变,已存的
// memory_embeddings(按前 500 字符算的向量)全部保持有效,无需重建。
// 已完成后的开销 = 启动时一次 EXISTS 探测(索引内极限快),零常驻成本。
// One-shot backfill: rows written under the old 4K cap get re-trimmed to the new cap in
// background batches. Tail-only truncation keeps each row's first 500 chars intact, so
// existing memory_embeddings stay valid.
const SLIM_BATCH = 800;
export function startHistorySlim(): void {
  try {
    // 快速探测:是否还有超长行(扫描到第一行即返回,已完成时全表跳过)。
    const hasLong = db
      .prepare('SELECT 1 FROM history WHERE length(content) > ? LIMIT 1;')
      .get(FTS_CONTENT_CAP);
    if (!hasLong) return;
    let cursor = 0;
    const tick = (): void => {
      try {
        const rows = db
          .prepare(
            'SELECT rowid AS rid, content FROM history WHERE rowid > ? AND length(content) > ? ORDER BY rowid LIMIT ?;',
          )
          .all(cursor, FTS_CONTENT_CAP, SLIM_BATCH) as Array<{ rid: number; content: string }>;
        if (rows.length === 0) return; // 全部完成
        cursor = rows[rows.length - 1].rid;
        const upd = db.prepare('UPDATE history SET content = ? WHERE rowid = ?;');
        db.transaction(() => {
          for (const r of rows) upd.run(r.content.slice(0, FTS_CONTENT_CAP), r.rid);
        })();
        setTimeout(tick, 30);
      } catch {
        // 单批失败静默放弃:下轮启动自动续跑(EXISTS 仍会命中剩余行)。
      }
    };
    setTimeout(tick, 3_000); // 等 app 完全起来再动手,不抢启动窗口
  } catch {
    // 探测失败(表未建/旧库)直接跳过,不阻塞初始化。
  }
}

// turns 持久化的 steps[].result 截断阈值(2026-10-30 库体检):超过才截,只留头部。
// 内存态/广播/conv_events 全文不受影响 — 此常量只约束 turns.data 落盘版本。
// Truncation cap for persisted step results (turns.data only). In-memory, broadcast,
// and conv_events keep full text.
const RESULT_PERSIST_CAP = 4_000;
const RESULT_PERSIST_KEEP_HEAD = 2_000;

export function appendMessage(role: string, content: string, convId?: string): void {
  const capped = content.length > FTS_CONTENT_CAP ? content.slice(0, FTS_CONTENT_CAP) + '\n…[FTS 截断,全文见会话]' : content;
  // 事务包裹:FTS 行 + conv 映射行必须同生共死,否则崩溃后留无映射的孤儿 FTS 行。
  db.transaction(() => {
    const r = stmt('INSERT INTO history(role, content) VALUES (?, ?);').run(role, capped);
    // convId 映射入旁表 —— searchEnriched 用它 O(1) 反查,替代 turns LIKE 全表扫(380ms/次)。
    if (convId) stmt('INSERT OR REPLACE INTO history_conv(id, conv_id) VALUES (?, ?);').run(Number(r.lastInsertRowid), convId);
  })();
}

// ── memory-sync 会话导出/导入(2026-10-24):conversations + turns 跨设备 ──
// 全部流式(iterate/readline):库可到 GB 级,一次性 .all()/join 会撞 V8 字符串上限
// ("Invalid string length")或直接撑爆堆。Export/import stream line-by-line.

/** 导出全部会话行(惰性 generator,调用方 for-of 逐行消费,勿 Array.from) */
export function* exportConversationsIter(): Generator<Record<string, unknown>> {
  const iter = db.prepare(
    `SELECT id, engine, cwd, created_at, custom_title, direct_history, engine_session_id, model,
            branch_info, pipeline_id, goal, profile_id, context_mode, persona_enabled, loop_ralph,
            updated_at, sub_agent_model, wecom_key, feishu_key, cross_project_memory, pinned, pinned_at
     FROM conversations ORDER BY created_at ASC;`,
  ).iterate() as IterableIterator<Record<string, unknown>>;
  for (const row of iter) yield row;
}

/** 导出全部 turns(惰性流式;data 即 saveTurn 写入的整 turn JSON 原文;字段名对齐同步协议 conv_id/created_at) */
export function* exportTurns(): Generator<{ id: string; conv_id: string; data: string; created_at: number }> {
  const iter = db.prepare(
    `SELECT id, conv_id, data, created_at FROM turns ORDER BY created_at ASC;`,
  ).iterate() as IterableIterator<{ id: string; conv_id: string; data: string; created_at: number }>;
  for (const row of iter) yield row;
}

/**
 * 导入单条远端会话行:已存在(id 命中)返回 false(本地为准,防覆盖本地更新的 direct_history)。
 */
export function importConversationRow(r: Record<string, unknown>): boolean {
  if (typeof r.id !== 'string' || !r.id) return false;
  const exists = db.prepare('SELECT 1 FROM conversations WHERE id = ?;').get(r.id);
  if (exists) return false;
  db.prepare(
    `INSERT INTO conversations(id, engine, cwd, created_at, custom_title, direct_history, engine_session_id, model,
                               branch_info, pipeline_id, goal, profile_id, context_mode, persona_enabled, loop_ralph,
                               updated_at, sub_agent_model, wecom_key, feishu_key, cross_project_memory, pinned, pinned_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?);`,
  ).run(
    r.id, r.engine ?? 'direct', r.cwd ?? '', r.created_at ?? Date.now() / 1000,
    r.custom_title ?? null, r.direct_history ?? null, r.engine_session_id ?? null, r.model ?? null,
    r.branch_info ?? null, r.pipeline_id ?? null, r.goal ?? null, r.profile_id ?? null,
    r.context_mode ?? null, r.persona_enabled ?? null, r.loop_ralph ?? null,
    r.updated_at ?? null, r.sub_agent_model ?? null, r.wecom_key ?? null, r.feishu_key ?? null,
    r.cross_project_memory ?? null, r.pinned ?? 0, r.pinned_at ?? null,
  );
  return true;
}

/** turns 总行数(同步进度百分比分母) */
export function countTurns(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM turns;').get() as { n: number }).n;
}

/**
 * 导入单行远端 turn(ndjson 一行):已存在(id 命中)返回 false;
 * 新建时顺带回填 FTS(appendMessage 同款截断:每 turn 贡献 user prompt + assistant answer 两条,
 * 保证跨设备 recall_memory 能搜到同步来的对话)。坏 JSON 返回 false 不炸整批。
 */
export function importTurnsLine(line: string): boolean {
  let r: { id?: string; conv_id?: string; data?: string; created_at?: number };
  try {
    r = JSON.parse(line) as typeof r;
  } catch {
    return false;
  }
  if (!r.id || !r.data || !r.conv_id) return false;
  const exists = db.prepare('SELECT 1 FROM turns WHERE id = ?;').get(r.id);
  if (exists) return false;
  // 聚合列一并解析:导入路径不走 saveTurn,漏填会让侧栏成本/ token 长期少算。
  let meta: { prompt?: string; answer?: string; costUSD?: number; tokensIn?: number; tokensOut?: number } = {};
  try {
    meta = JSON.parse(r.data) as typeof meta;
  } catch { /* 坏 turn JSON:落 NULL 聚合列,内容照样入表 */ }
  db.transaction(() => {
    db.prepare('INSERT INTO turns(id, conv_id, data, created_at, cost, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?);')
      .run(r.id, r.conv_id, r.data, r.created_at ?? 0, meta.costUSD ?? 0, meta.tokensIn ?? 0, meta.tokensOut ?? 0);
    // FTS 回填:坏 turn JSON 单条跳过不炸整批
    try {
      const t = JSON.parse(r.data!) as { prompt?: string; answer?: string };
      if (t.prompt) appendMessage('user', t.prompt, r.conv_id!);
      if (t.answer) appendMessage('assistant', t.answer, r.conv_id!);
      // 首轮 prompt 冗余列:导入路径不走 saveTurn,漏填会让该会话标题在重启后退化。
      if (t.prompt) {
        db.prepare(`UPDATE conversations SET first_prompt=? WHERE id=? AND (first_prompt IS NULL OR first_prompt='');`)
          .run(t.prompt.slice(0, 500), r.conv_id);
      }
    } catch { /* 跳过坏行 */ }
  })();
  return true;
}


export function search(q: string, limit = 20, restrictConvId?: string): Array<{ role: string; content: string }> {
  const fts = sanitize(q);
  if (!fts) return [];
  try {
    if (restrictConvId) {
      // 跨项目记忆关闭:JOIN 旁表把 FTS 命中限制在本会话(rowid → conv_id 映射)。
      const rows = db
        .prepare(
          `SELECT h.role, h.content FROM history h
           JOIN history_conv hc ON hc.id = h.rowid
           WHERE history MATCH ? AND hc.conv_id = ? ORDER BY h.rowid DESC LIMIT ?;`,
        )
        .all(fts, restrictConvId, limit) as Array<{ role: string; content: string }>;
      if (rows.length) return rows;
      // history Match 语法歧义时 SQLite 报错会走 catch;无命中则正常落空 → 继续走转义重试逻辑。
    } else {
      const rows = db
        .prepare('SELECT role, content FROM history WHERE history MATCH ? ORDER BY rowid DESC LIMIT ?;')
        .all(fts, limit) as Array<{ role: string; content: string }>;
      if (rows.length) return rows;
    }
  } catch {
    // FTS5 语法错误 → 用转义后的查询重试
  }
  const safe = q.replace(/["*]/g, ' ').trim();
  if (!safe) return [];
  try {
    if (restrictConvId) {
      return db
        .prepare(
          `SELECT h.role, h.content FROM history h
           JOIN history_conv hc ON hc.id = h.rowid
           WHERE history MATCH ? AND hc.conv_id = ? ORDER BY h.rowid DESC LIMIT ?;`,
        )
        .all(sanitize(safe), restrictConvId, limit) as Array<{ role: string; content: string }>;
    }
    return db
      .prepare('SELECT role, content FROM history WHERE history MATCH ? ORDER BY rowid DESC LIMIT ?;')
      .all(sanitize(safe), limit) as Array<{ role: string; content: string }>;
  } catch {
    return [];
  }
}

// FTS5 查询构建:英文按空格分词 + 中文按 bigram 分词。
// FTS5 默认 tokenizer (unicode61) 对中文按字符切分,搜"乱码"无法命中"中文乱码问题"。
// bigram 分词把"乱码"拆成 "乱码"(整词匹配),同时用 OR 连接提高召回率。
function sanitize(q: string): string {
  const tokens: string[] = [];
  for (const part of q.split(/\s+/)) {
    if (!part) continue;
    // 英文/数字 token 直接加引号
    if (/^[\x00-\x7F]+$/.test(part)) {
      tokens.push(`"${part.replace(/"/g, '""')}"`);
    } else {
      // 中文:整词匹配 + bigram 子串(提高 FTS5 召回率)
      tokens.push(`"${part.replace(/"/g, '""')}"`);
      if (part.length > 2) {
        for (let i = 0; i < part.length - 1; i++) {
          tokens.push(`"${part.slice(i, i + 2)}"`);
        }
      }
    }
  }
  // 用 OR 连接:任意 token 命中即召回,后续由 embedding 重排保证精确度
  return tokens.length ? tokens.join(' OR ') : '';
}

// MARK: conversations + turns (restart recovery)
type ConvRow = {
  id: string;
  engine: string;
  cwd: string;
  created_at: number;
  custom_title: string | null;
  direct_history: string | null;
  engine_session_id: string | null;
  model: string | null;
  branch_info: string | null;
  pipeline_id: string | null;
  goal: string | null;
  profile_id: string | null;
  high_fidelity: number;
  context_mode: string | null;
  persona_enabled: number | null;
  loop_ralph: number | null;
  cross_project_memory: number | null;
  updated_at: number | null;
  sub_agent_model: string | null;
  wecom_key: string | null;
  feishu_key: string | null;
  pinned: number | null;
  pinned_at: number | null;
  /** 首轮 prompt(前 500 字符),侧栏标题兜底用;由 saveTurn/importTurnsLine 维护。 */
  first_prompt: string | null;
  suggested_title: string | null;
};

export function saveConversation(c: Conversation): void {
  db.prepare(
    `INSERT INTO conversations(id, engine, cwd, created_at, custom_title, engine_session_id, model, branch_info, pipeline_id, goal, profile_id, high_fidelity, context_mode, persona_enabled, loop_ralph, updated_at, sub_agent_model, wecom_key, feishu_key, cross_project_memory, pinned, pinned_at, suggested_title)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET engine=excluded.engine, cwd=excluded.cwd,
       custom_title=excluded.custom_title, suggested_title=excluded.suggested_title, engine_session_id=excluded.engine_session_id, model=excluded.model,
       branch_info=excluded.branch_info, pipeline_id=excluded.pipeline_id, goal=excluded.goal, profile_id=excluded.profile_id,
       high_fidelity=excluded.high_fidelity, context_mode=excluded.context_mode, persona_enabled=excluded.persona_enabled,
       updated_at=excluded.updated_at, sub_agent_model=excluded.sub_agent_model, wecom_key=excluded.wecom_key, feishu_key=excluded.feishu_key,
       loop_ralph=excluded.loop_ralph, cross_project_memory=excluded.cross_project_memory,
       pinned=excluded.pinned, pinned_at=excluded.pinned_at;`,
  ).run(c.id, c.engine, c.cwd, c.createdAt, c.customTitle, c.engineSessionId, c.model,
    c.branchInfo ? JSON.stringify(c.branchInfo) : null,
    c.pipelineId ?? null,
    c.goal ?? null,
    c.profileId ?? null,
    c.contextMode === 'hifi' ? 1 : 0,
    c.contextMode ?? 'standard',
    c.personaEnabled === false ? 0 : 1,
    c.loopRalph === true ? 1 : 0,
    c.updatedAt ?? Date.now(),
    c.subAgentModel ?? null,
    c.wecomKey ?? null,
    c.feishuKey ?? null,
    c.crossProjectMemory === true ? 1 : 0,
    c.pinned === true ? 1 : 0,
    c.pinnedAt ?? null,
    c.suggestedTitle ?? null);
}

export function updateConversationMeta(c: Conversation): void {
  db.prepare('UPDATE conversations SET custom_title=?, suggested_title=? WHERE id=?;').run(c.customTitle, c.suggestedTitle ?? null, c.id);
}

/** 置顶状态单列更新(2026-10-30):轻量只写 pinned/pinned_at 两列,不整行重写,避免覆盖并发中的其它字段。 */
export function setConversationPinned(id: string, pinned: boolean): void {
  db.prepare('UPDATE conversations SET pinned=?, pinned_at=? WHERE id=?;').run(
    pinned ? 1 : 0, pinned ? Date.now() : null, id,
  );
}

export function updateConversationCwd(c: Conversation): void {
  db.prepare('UPDATE conversations SET cwd=? WHERE id=?;').run(c.cwd, c.id);
}

export function updateConversationSession(c: Conversation): void {
  db.prepare('UPDATE conversations SET engine_session_id=? WHERE id=?;').run(c.engineSessionId, c.id);
}

export function saveDirectHistory(c: Conversation): void {
  stmt('UPDATE conversations SET direct_history=? WHERE id=?;').run(
    JSON.stringify(c.directHistory ?? []),
    c.id,
  );
}

/** 更新会话最后活动时间(侧栏"按最近活动排序"依赖此列)。轻量,只写一列。 */
export function touchConversation(convId: string): void {
  stmt('UPDATE conversations SET updated_at=? WHERE id=?;').run(Date.now(), convId);
}

export function saveTurn(convId: string, t: Turn): void {
  // 截图 base64(step.images,单张可达数百 KB)只活在内存/广播 — 不落库,
  // 防止 SQLite turns.data 与事件重放被图片撑爆。renderer 会话内仍可渲染。
  // Screenshot base64 stays in-memory/broadcast only — never persisted.
  const hasImages = t.steps?.some((s) => s.images?.length) ?? false;
  // 工具结果持久化截断(2026-10-30 库体检):turns 表 942MB 里 55% 是 steps[].result 全文
  // (头部大会话单 turn 250KB),且与 conv_events tool/call 双份存全文。result 从不进 LLM
  // 上下文(directHistory 才是;AgentLoop 重放也只取 prompt+answer)→ 截断零影响 agent,
  // 全文回查走 conv_events。>RESULT_PERSIST_CAP 截断,留头 + 长度注记。内存态不动。
  // 2026-11-06 修正:conv_events 侧原也截 4000(TaskManager tool/call),「全文见事件日志」
  // 名不副实 — 两层都截 → 导出/回查拿到的是双重截断版。事件层 cap 提到 50000(对齐
  // read_file 工具输出上限,存的是工具层已截断的完整结果),本层 4000 保持,导出经
  // convs.ts export-conversation 从事件按 turn+startId 回填全文。
  // Persist-side result truncation: 55% of the 942MB turns table is step results, which
  // never enter LLM context (directHistory holds that). Full text remains in conv_events
  // (event-side cap raised to 50k to make that claim true; export refills from there).
  const hasFatResults = t.steps?.some((s) => (s.result?.length ?? 0) > RESULT_PERSIST_CAP) ?? false;
  const slim: Turn = hasImages || hasFatResults
    ? {
        ...t,
        steps: t.steps?.map((s) => {
          let st = s;
          if (st.images?.length) st = { ...st, images: undefined };
          if ((st.result?.length ?? 0) > RESULT_PERSIST_CAP) {
            st = {
              ...st,
              result:
                st.result.slice(0, RESULT_PERSIST_KEEP_HEAD) +
                `\n…[已截断,略去 ${(st.result.length - RESULT_PERSIST_KEEP_HEAD).toLocaleString()} 字符,全文见事件日志]`,
            };
          }
          return st;
        }),
      }
    : t;
  // 事务包裹:turn UPSERT + 活动时间戳同生共死。
  // cost/tokens 列与 data 同一条 INSERT 落库 —— 侧栏聚合靠它们,漏写就会和 data 漂移。
  db.transaction(() => {
    stmt(
      `INSERT INTO turns(id, conv_id, data, created_at, cost, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET data=excluded.data, cost=excluded.cost,
         tokens_in=excluded.tokens_in, tokens_out=excluded.tokens_out;`,
    ).run(t.id, convId, JSON.stringify(slim), t.ts, t.costUSD ?? 0, t.tokensIn ?? 0, t.tokensOut ?? 0);
    // 首轮 prompt 落到 conversations(侧栏标题兜底),只填一次:WHERE 命中即空写,主键查找 ~μs。
    // 与上面同事务 —— 漏写会让该会话重启后标题退化成"新会话"。
    if (t.prompt) {
      stmt(`UPDATE conversations SET first_prompt=? WHERE id=? AND (first_prompt IS NULL OR first_prompt='');`)
        .run(t.prompt.slice(0, 500), convId);
    }
    // 同步更新会话最后活动时间(persist() 也会调 touchConversation,但 saveTurn 单独调用时也覆盖)。
    touchConversation(convId);
  })();
}

// ── turn_feedback:隐式成败标签(能力进化的唯一免费真信号)──
// 不打断用户、不弹窗:从「用户下一轮怎么说话」和「这一轮自己怎么收场」里读。
// Implicit feedback: derived from the user's next message and how the turn itself ended.

/** 记一条 turn 反馈。同一 turn 多次触发 → rating 取更负、tags 合并去重。
 *  先被「重问」再被「纠正」是同一个不满的两种说法,不该互相覆盖成更轻的那条;
 *  负分只升不降:用户一旦返工过,这轮就已经不可信。 */
export function recordTurnFeedback(turnId: string, rating: number, tags: string[], atMs?: number): void {
  if (!turnId) return;
  const prev = stmt('SELECT rating, tags FROM turn_feedback WHERE turn_id=?;').get(turnId) as
    | { rating: number | null; tags: string | null }
    | undefined;
  const merged = new Set((prev?.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  for (const tag of tags) {
    const v = tag.trim();
    if (v) merged.add(v);
  }
  const next = prev?.rating == null ? rating : Math.min(prev.rating, rating);
  stmt(
    `INSERT INTO turn_feedback(turn_id, rating, tags, ts) VALUES(?,?,?,?)
     ON CONFLICT(turn_id) DO UPDATE SET rating=excluded.rating, tags=excluded.tags, ts=excluded.ts;`,
  ).run(turnId, next, [...merged].join(','), atMs ?? Date.now());
}

export type TurnFeedback = { turnId: string; rating: number; tags: string[]; ts: number };

/** 读一轮的隐式反馈(V5 追溯选择:下一轮开头判断上一轮是否被用户否决)。 */
export function getTurnFeedback(turnId: string): TurnFeedback | null {
  if (!turnId) return null;
  const r = stmt('SELECT turn_id, rating, tags, ts FROM turn_feedback WHERE turn_id=?;').get(turnId) as
    | { turn_id: string; rating: number | null; tags: string | null; ts: number }
    | undefined;
  if (!r) return null;
  return {
    turnId: r.turn_id,
    rating: r.rating ?? 0,
    tags: (r.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ts: r.ts,
  };
}

/** 一次性后台迁移的完成标记(如历史 feedback 回填)。存 app_meta,重复启动不再跑。
 *  / One-shot migration flags. Keep them out of schema migrations so a partial run can resume. */
export function getMeta(key: string): string | null {
  if (!db) return null;
  try {
    const row = db.prepare('SELECT value FROM app_meta WHERE key=?;').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch { return null; }
}

export function setMeta(key: string, value: string): void {
  if (!db) return;
  try {
    db.prepare('INSERT INTO app_meta(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value;')
      .run(key, value);
  } catch { /* 迁移标记写失败不影响主流程 */ }
}

export type BackfillTurnRow = {
  rowid: number; id: string; convId: string; ts: number;
  prompt: string; error: string | null; done: boolean | null;
};

/** 回填用分页读:只取判定需要的字段,不把 1.2GB 的 steps 拽进内存。
 *  按 rowid 游标翻页,每页由调用方 setTimeout 让出事件循环(8766 行全量 JSON 解析不能一口气做)。 */
/** turns 当前最大 rowid。回填先取一个快照上界,只补历史、不追新写入的行 ——
 *  否则用户边聊边回填,WHERE rowid > ? 会一直追着新轮次跑,永远收不了尾。
 *  / Upper bound snapshot for the backfill so it never chases newly written turns. */
export function maxTurnRowid(): number {
  if (!db) return 0;
  const row = db.prepare('SELECT COALESCE(MAX(rowid),0) AS m FROM turns;').get() as { m: number } | undefined;
  return Number(row?.m ?? 0);
}

export function turnsForBackfill(afterRowid: number, limit: number): BackfillTurnRow[] {
  if (!db) return [];
  const rows = db.prepare(
    `SELECT rowid AS rid, id, conv_id,
            CAST(COALESCE(json_extract(data,'$.ts'), created_at, 0) AS REAL) AS ts,
            COALESCE(json_extract(data,'$.prompt'), '') AS prompt,
            json_extract(data,'$.error') AS err,
            json_extract(data,'$.done') AS done
       FROM turns WHERE rowid > ? ORDER BY rowid LIMIT ?;`,
  ).all(afterRowid, limit) as Array<{ rid: number; id: string; conv_id: string; ts: number; prompt: string; err: string | null; done: number | null }>;
  return rows.map((r) => ({
    rowid: r.rid,
    id: r.id,
    convId: r.conv_id,
    ts: Number(r.ts) || 0,
    prompt: String(r.prompt ?? ''),
    error: r.err ? String(r.err) : null,
    done: r.done === null || r.done === undefined ? null : Boolean(r.done),
  }));
}

/** 按时间倒序列出反馈。since 是毫秒时间戳(0 = 全部),limit 上限 5000。 */
export function listTurnFeedback(opts: { since?: number; limit?: number } = {}): TurnFeedback[] {
  const since = opts.since ?? 0;
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 5000));
  const rows = stmt(
    `SELECT turn_id, rating, tags, ts FROM turn_feedback
     WHERE COALESCE(ts, 0) >= ? ORDER BY COALESCE(ts, 0) DESC LIMIT ?;`,
  ).all(since, limit) as Array<{ turn_id: string; rating: number | null; tags: string | null; ts: number | null }>;
  return rows.map((r) => ({
    turnId: r.turn_id,
    rating: r.rating ?? 0,
    tags: (r.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ts: r.ts ?? 0,
  }));
}

// ── skill_origin / skill_usage:蒸馏溯源 + 淘汰依据 ──
// 只写不删:归档是文件层动作(.archive/),账本保留历史 —— 恢复后溯源仍然存在。
// Provenance + usage counters. Never deleted: archiving moves files, the ledger stays.

export type SkillOrigin = { slug: string; name: string; turnId: string; convId: string; createdAt: number };

/** 记一个蒸馏技能的来源 turn。同名 slug 覆盖(重新蒸馏同一技能时更新来源)。 */
export function recordSkillOrigin(o: { slug: string; name?: string; turnId?: string; convId?: string }): void {
  if (!o.slug || !db) return;
  stmt(
    `INSERT INTO skill_origin(slug, name, turn_id, conv_id, created_at) VALUES(?,?,?,?,?)
     ON CONFLICT(slug) DO UPDATE SET name=excluded.name, turn_id=excluded.turn_id,
       conv_id=excluded.conv_id, created_at=excluded.created_at;`,
  ).run(o.slug, o.name ?? o.slug, o.turnId ?? '', o.convId ?? '', Date.now());
}

export function listSkillOrigins(): SkillOrigin[] {
  if (!db) return [];
  const rows = stmt('SELECT slug, name, turn_id, conv_id, created_at FROM skill_origin ORDER BY created_at DESC;').all() as Array<{
    slug: string; name: string | null; turn_id: string | null; conv_id: string | null; created_at: number | null;
  }>;
  return rows.map((r) => ({
    slug: r.slug,
    name: r.name || r.slug,
    turnId: r.turn_id || '',
    convId: r.conv_id || '',
    createdAt: r.created_at ?? 0,
  }));
}

export function getSkillOrigin(slug: string): SkillOrigin | null {
  if (!db) return null;
  const r = stmt('SELECT slug, name, turn_id, conv_id, created_at FROM skill_origin WHERE slug=?;').get(slug) as
    | { slug: string; name: string | null; turn_id: string | null; conv_id: string | null; created_at: number | null }
    | undefined;
  return r ? { slug: r.slug, name: r.name || r.slug, turnId: r.turn_id || '', convId: r.conv_id || '', createdAt: r.created_at ?? 0 } : null;
}

/** 来源 turn 被用户否决过的蒸馏技能:slug → 否定标签。
 *  这是"自动降级"的唯一判据 —— 蒸馏自一次返工/报错的任务,步骤大概率是错的。 */
export function demotedSkillOrigins(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!db) return out;
  const rows = stmt(
    `SELECT o.slug AS slug, f.tags AS tags FROM skill_origin o
     JOIN turn_feedback f ON f.turn_id = o.turn_id
     WHERE o.turn_id <> '' AND f.rating < 0;`,
  ).all() as Array<{ slug: string; tags: string | null }>;
  for (const r of rows) {
    out.set(r.slug, (r.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

/** load_skill 命中一次 → 计数 +1。主线程热路径:单条 upsert,无查询。 */
export function recordSkillUse(name: string): void {
  if (!name || !db) return;
  stmt(
    `INSERT INTO skill_usage(name, loads, last_load_at) VALUES(?,1,?)
     ON CONFLICT(name) DO UPDATE SET loads=loads+1, last_load_at=excluded.last_load_at;`,
  ).run(name.toLowerCase(), Date.now());
}

export type SkillUsage = { loads: number; lastLoadAt: number };

/** 蒸馏技能 → 来源会话的 cwd(可能多个)。键同时含 slug 与小写 name。
 *  用途:技能目录按当前项目加权 —— 在 KinetBrief 干活时,从 KinetBrief 会话蒸馏出来的
 *  技能优先带简介(2026-11-23 实测:首图那几条正解技能名字都在,但目录里全是裸名字,
 *  模型扫不出来,于是一整天只 load_skill 了 1 次)。 */
export function skillOriginCwds(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!db) return out;
  let rows: Array<{ slug: string; name: string | null; cwd: string | null }> = [];
  try {
    rows = stmt(
      `SELECT o.slug AS slug, o.name AS name, c.cwd AS cwd FROM skill_origin o
       JOIN conversations c ON c.id = o.conv_id
       WHERE c.cwd IS NOT NULL AND c.cwd <> '';`,
    ).all() as typeof rows;
  } catch {
    return out;
  }
  for (const r of rows) {
    if (!r.cwd) continue;
    for (const key of [r.slug, r.name].filter(Boolean) as string[]) {
      const k = String(key).toLowerCase();
      const list = out.get(k) ?? [];
      if (!list.includes(r.cwd)) list.push(r.cwd);
      out.set(k, list);
    }
  }
  return out;
}

export function skillUsage(): Map<string, SkillUsage> {
  const out = new Map<string, SkillUsage>();
  if (!db) return out;
  const rows = stmt('SELECT name, loads, last_load_at FROM skill_usage;').all() as Array<{
    name: string; loads: number | null; last_load_at: number | null;
  }>;
  for (const r of rows) out.set(r.name, { loads: r.loads ?? 0, lastLoadAt: r.last_load_at ?? 0 });
  return out;
}

// ── conv_events:append-only 事件日志 ──
// ── 使用统计(近 N 天)──
// 注意:conv_events.ts 是**毫秒**时间戳(appendEvent 写 Date.now()),
// 早期按秒查询会得出一个荒谬的"全库一周几十万次"数字。这里统一自己算窗口。
export function usageStats(days = 7, limit = 12): UsageStats {
  const since = Date.now() - Math.max(1, days) * 86_400_000;
  const rows = stmt("SELECT type, data FROM conv_events WHERE ts >= ? AND type IN ('tool/call','turn/error','cost');").all(since) as Array<{ type: string; data: string }>;
  const byTool = new Map<string, { calls: number; measured: number; errors: number; kinds: Record<string, number> }>();
  let turnErrors = 0;
  let rateLimited = 0;
  let costUSD = 0;

  for (const row of rows) {
    if (row.type === 'turn/error') {
      turnErrors++;
      if (/429|rate.?limit|quota/i.test(row.data)) rateLimited++;
      continue;
    }
    if (row.type === 'cost') {
      try { costUSD += Number(JSON.parse(row.data)?.usd) || 0; } catch { /* 坏行忽略 */ }
      continue;
    }
    if (row.type !== 'tool/call') continue;
    let data: { name?: string; result?: string; outcome?: string; errorKind?: string } = {};
    try { data = JSON.parse(row.data) ?? {}; } catch { continue; }
    const name = data.name || 'unknown';
    const cur = byTool.get(name) ?? { calls: 0, measured: 0, errors: 0, kinds: {} };
    cur.calls++;
    // 老事件没有 outcome:不能当成"成功",否则错误率被稀释。只用有结论的调用做分母。
    // OPT-10: denied/blocked(用户拒绝 / 策略沙箱拦截)同样不是工具质量信号 → 不计入分母。
    if (data.outcome === 'ok' || data.outcome === 'error') {
      cur.measured++;
      if (data.outcome === 'error') {
        cur.errors++;
        const kind = data.errorKind || 'unclassified';
        cur.kinds[kind] = (cur.kinds[kind] ?? 0) + 1;
      }
    }
    byTool.set(name, cur);
  }

  const tools = [...byTool.entries()]
    .map(([name, v]) => ({ name, calls: v.calls, measured: v.measured, errors: v.errors, rate: v.measured ? v.errors / v.measured : 0, kinds: v.kinds }))
    .sort((a, b) => b.errors - a.errors || b.calls - a.calls)
    .slice(0, limit);
  const toolCalls = [...byTool.values()].reduce((n, v) => n + v.calls, 0);
  const toolCallsMeasured = [...byTool.values()].reduce((n, v) => n + v.measured, 0);
  const toolErrors = [...byTool.values()].reduce((n, v) => n + v.errors, 0);
  return {
    days,
    turnErrors,
    rateLimited,
    costUSD,
    toolCalls,
    toolCallsMeasured,
    toolErrors,
    toolErrorRate: toolCallsMeasured ? toolErrors / toolCallsMeasured : 0,
    tools,
  };
}

// 某会话自 sinceMs 起、至 untilMs(不含)止的成本合计(Intent 账本的 spent_usd)。
// 时间片语义(2026-11-27):传 untilMs 时窗口为 [since, until),多意图并存互不重叠,
// 同一段成本只归一次 —— 旧口径 [createdAt,∞) 会让 A 意图的花费把 B 的预算硬闸顶爆。
// 直接 SUM json_extract,不把事件行搬到 JS 里解析 —— 大会话单次几千条 turn/meta。
export function sumTurnCostSince(convId: string, sinceMs: number, untilMs?: number): number {
  try {
    const sql =
      `SELECT COALESCE(SUM(CAST(COALESCE(json_extract(data,'$.costUSD'), json_extract(data,'$.usd')) AS REAL)), 0) AS usd
         FROM conv_events WHERE conv_id=? AND type IN ('turn/meta','cost') AND ts>=?${untilMs !== undefined ? ' AND ts<?' : ''};`;
    const row = (untilMs !== undefined
      ? stmt(sql).get(convId, sinceMs, untilMs)
      : stmt(sql).get(convId, sinceMs)) as { usd: number | null } | undefined;
    return Number(row?.usd) || 0;
  } catch {
    return 0; // 老库无 JSON1 时降级为"不统计",不阻塞完成闸
  }
}

// 只增不改:写入点把事件 append 进来,快照(turns)由各写入点照旧维护。
// 衍生统计/回放/排查全部走这里,不再依赖"快照恰好对得上"的假设。
export function appendEvent(convId: string, turnId: string, ev: ConvEvent): void {
  stmt('INSERT INTO conv_events(conv_id, turn_id, type, data, ts) VALUES(?,?,?,?,?);').run(
    convId,
    turnId,
    ev.type,
    JSON.stringify(ev),
    Date.now(),
  );
}

// ── Guardian 审查记录(2026-12)──
// 写入点两处:半自动自动放行(human='auto')与人工弹窗回执(human=allow*/deny/timeout)。
// 影子模式的结果在人工决定到达后才落库(一次调用只写一行),所以这里不需要 UPDATE。
const GUARDIAN_REVIEW_CAP = 2000; // 只留最近 2000 条:审查记录是统计/抽检用,不是审计账本

export function recordGuardianReview(r: {
  convId?: string | null;
  cmd: string;
  cwd?: string | null;
  mode: string;
  verdict?: string | null;
  risk?: string | null;
  confidence?: number | null;
  reason?: string | null;
  model?: string | null;
  ms?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costUSD?: number | null;
  human: string;
  agrees: number | null;
}): void {
  try {
    stmt(
      `INSERT INTO guardian_reviews(conv_id, ts, cmd, cwd, mode, verdict, risk, confidence, reason, model, ms, tokens_in, tokens_out, cost_usd, human, agrees)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?);`,
    ).run(
      r.convId ?? null,
      Date.now(),
      String(r.cmd ?? '').slice(0, 4000),
      r.cwd ?? null,
      r.mode,
      r.verdict ?? null,
      r.risk ?? null,
      r.confidence ?? null,
      r.reason ? String(r.reason).slice(0, 500) : null,
      r.model ?? null,
      r.ms ?? null,
      r.tokensIn ?? null,
      r.tokensOut ?? null,
      r.costUSD ?? null,
      r.human,
      r.agrees,
    );
    db.exec(`DELETE FROM guardian_reviews WHERE id NOT IN (SELECT id FROM guardian_reviews ORDER BY id DESC LIMIT ${GUARDIAN_REVIEW_CAP});`);
  } catch (e) {
    console.warn('[store] recordGuardianReview failed:', (e as Error)?.message ?? e);
  }
}

export function guardianStats(recentLimit = 12): import('../shared/types').GuardianStatsInfo {
  const empty: import('../shared/types').GuardianStatsInfo = {
    total: 0, compared: 0, agreed: 0, agreeRate: null, shadowTotal: 0, semiAutoTotal: 0, autoApproved: 0, recent: [],
  };
  try {
    const total = Number((stmt('SELECT COUNT(*) AS n FROM guardian_reviews;').get() as { n: number }).n);
    const compared = Number((stmt('SELECT COUNT(*) AS n FROM guardian_reviews WHERE agrees IS NOT NULL;').get() as { n: number }).n);
    const agreed = Number((stmt('SELECT COUNT(*) AS n FROM guardian_reviews WHERE agrees = 1;').get() as { n: number }).n);
    const byMode = (mode: string) => Number((stmt('SELECT COUNT(*) AS n FROM guardian_reviews WHERE mode=?;').get(mode) as { n: number }).n);
    const autoApproved = Number((stmt("SELECT COUNT(*) AS n FROM guardian_reviews WHERE human='auto';").get() as { n: number }).n);
    const rows = stmt(
      `SELECT id, ts, cmd, cwd, mode, verdict, risk, confidence, reason, model, ms, tokens_in, tokens_out, cost_usd, human, agrees
       FROM guardian_reviews ORDER BY id DESC LIMIT ?;`,
    ).all(Math.max(1, Math.min(100, recentLimit))) as Array<Record<string, unknown>>;
    return {
      total,
      compared,
      agreed,
      agreeRate: compared > 0 ? agreed / compared : null,
      shadowTotal: byMode('shadow'),
      semiAutoTotal: byMode('semiAuto'),
      autoApproved,
      recent: rows.map((x) => ({
        id: Number(x.id), ts: Number(x.ts), cmd: String(x.cmd ?? ''), cwd: (x.cwd as string | null) ?? null,
        mode: String(x.mode ?? ''), verdict: (x.verdict as string | null) ?? null, risk: (x.risk as string | null) ?? null,
        confidence: x.confidence == null ? null : Number(x.confidence), reason: (x.reason as string | null) ?? null,
        model: (x.model as string | null) ?? null, ms: x.ms == null ? null : Number(x.ms),
        tokensIn: x.tokens_in == null ? null : Number(x.tokens_in), tokensOut: x.tokens_out == null ? null : Number(x.tokens_out),
        costUSD: x.cost_usd == null ? null : Number(x.cost_usd), human: String(x.human ?? ''), agrees: x.agrees == null ? null : Number(x.agrees),
      })),
    };
  } catch {
    return empty;
  }
}

/** 事件行(已解析):conv_events 的对外形状。 */
export type EventRow = { seq: number; turnId: string; type: string; data: ConvEvent; ts: number };
type RawEventRow = { seq: number; turn_id: string; type: string; data: string; ts: number };

// 容错:一条脏数据(JSON 损坏)不能炸穿 projectGoal/rebuildTurnsFromEvents/loadTurns 整条链。
function foldEventRows(rows: RawEventRow[]): EventRow[] {
  const out: EventRow[] = [];
  for (const r of rows) {
    try {
      out.push({ seq: r.seq, turnId: r.turn_id, type: r.type, data: JSON.parse(r.data) as ConvEvent, ts: r.ts });
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

export function loadEvents(convId: string, afterSeq = 0): EventRow[] {
  return foldEventRows(
    stmt('SELECT seq, turn_id, type, data, ts FROM conv_events WHERE conv_id=? AND seq>? ORDER BY seq;')
      .all(convId, afterSeq) as RawEventRow[],
  );
}

// ── 事件分页(2026-11-20):补库后最大会话 68,490 条 / 39.7MB,事件面板若一次全量拉
// 再 rows.map 建 DOM,等于 40MB 跨进程 + 6.8 万个节点,直接卡死。改成尾部 N 条 + 向前翻页。
// Paged reads for the events panel — large sessions have tens of thousands of rows.
/** 最近 limit 条(升序返回,便于直接渲染)。 */
export function loadEventsTail(convId: string, limit = 800): EventRow[] {
  const rows = stmt('SELECT seq, turn_id, type, data, ts FROM conv_events WHERE conv_id=? ORDER BY seq DESC LIMIT ?;')
    .all(convId, limit) as RawEventRow[];
  return foldEventRows(rows.reverse());
}

/** beforeSeq 之前的最近 limit 条(升序)。配合 loadEventsTail 做「加载更早」。 */
export function loadEventsBefore(convId: string, beforeSeq: number, limit = 800): EventRow[] {
  const rows = stmt(
    'SELECT seq, turn_id, type, data, ts FROM conv_events WHERE conv_id=? AND seq<? ORDER BY seq DESC LIMIT ?;',
  ).all(convId, beforeSeq, limit) as RawEventRow[];
  return foldEventRows(rows.reverse());
}

/** 该会话事件总数(分页提示 "已显示 N / 总数")。 */
export function countEvents(convId: string): number {
  return Number((stmt('SELECT COUNT(*) AS n FROM conv_events WHERE conv_id=?;').get(convId) as { n: number }).n);
}

/** 单个 turn 的事件(Token 明细浮层):只回该轮的 cost + 工具调用。
 *  原来为了显示 3~5 行明细要把整个会话 40MB 事件搬过 IPC 再 filter。 */
export function loadTurnEvents(convId: string, turnId: string): EventRow[] {
  const rows = stmt(
    `SELECT seq, turn_id, type, data, ts FROM conv_events
      WHERE conv_id=? AND turn_id=? AND type IN ('turn/meta','tool/call') ORDER BY seq;`,
  ).all(convId, turnId) as RawEventRow[];
  return foldEventRows(rows);
}

/** 某时刻之后的全部事件(Intent 证据闸:覆盖该意图从创建到现在的所有轮次)。 */
export function loadEventsSince(convId: string, sinceMs: number): EventRow[] {
  const rows = stmt('SELECT seq, turn_id, type, data, ts FROM conv_events WHERE conv_id=? AND ts>=? ORDER BY seq;')
    .all(convId, sinceMs) as RawEventRow[];
  return foldEventRows(rows);
}

// ── Goal 投影(参考 deepseek-harness goal 域):goal 状态 = 事件日志的严格 fold,不单独建表。
// goal/set|clear|complete|limit + user/message 是唯一事实源;conversations.goal 列是热缓存(写路径双写)。
// rounds:当前目标下被 admitted 的 user/message 数(goal loop 自动 continue 也算 —— 它们同样在推进目标)。
// 每次从头全量重放(不用 afterSeq 增量 —— 增量无法跨段携带 rounds/phase,且单会话事件量级小,重放成本可忽略)。
export type GoalProjection = {
  goal: string | null;              // 当前目标(null = 无活跃目标)
  phase: 'active' | 'complete' | 'limit' | 'cleared';
  rounds: number;                   // 当前目标下已推进的轮数
};
export function projectGoal(convId: string): GoalProjection {
  const events = loadEvents(convId);
  const p: GoalProjection = { goal: null, phase: 'cleared', rounds: 0 };
  for (const e of events) {
    switch (e.data.type) {
      case 'goal/set':
        p.goal = e.data.goal;
        p.phase = 'active';
        p.rounds = 0;
        break;
      case 'goal/clear':
        p.goal = null;
        p.phase = 'cleared';
        break;
      case 'goal/complete':
        p.phase = 'complete';
        break;
      case 'goal/limit':
        p.phase = 'limit';
        break;
      case 'user/message':
        if (p.goal && p.phase === 'active') p.rounds++;
        break;
    }
  }
  return p;
}

export function deleteConversation(id: string): void {
  bumpEmbeddingGen();
  // 事务保证原子性 —— 崩溃不会留孤儿 turns
  db.transaction(() => {
    stmt('DELETE FROM turns WHERE conv_id=?;').run(id);
    stmt('DELETE FROM conv_events WHERE conv_id=?;').run(id);
    stmt('DELETE FROM cost_log WHERE conv_id=?;').run(id);
    stmt('DELETE FROM memory_triples WHERE conversation_id=?;').run(id);
    // FTS 级联清理:此前从不清 history/history_conv,已删会话的消息永远留在全文索引里,
    // recall_memory 仍可搜出(隐私残留 + 索引膨胀)。FTS5 无外键,需经旁表反查 rowid 手动删。
    stmt('DELETE FROM history WHERE rowid IN (SELECT id FROM history_conv WHERE conv_id=?);').run(id);
    stmt('DELETE FROM history_conv WHERE conv_id=?;').run(id);
    // 级联清理该会话产生的记忆 + 向量 + meta(避免孤儿数据)
    if (hasTable('memory_embeddings')) stmt('DELETE FROM memory_embeddings WHERE memory_id IN (SELECT id FROM memories WHERE conversation_id=?);').run(id);
    if (hasTable('memory_meta')) stmt('DELETE FROM memory_meta WHERE memory_id IN (SELECT id FROM memories WHERE conversation_id=?);').run(id);
    stmt('DELETE FROM memories WHERE conversation_id=?;').run(id);
    // P2: 级联清理 episodic memories
    if (hasTable('episodic_memories')) stmt('DELETE FROM episodic_memories WHERE conv_id=?;').run(id);
    // P1: 级联清理会话事实锚点(2026-09-22 补:漏了 → 已删会话的 remember_fact 永久残留)
    stmt('DELETE FROM conv_facts WHERE conv_id=?;').run(id);
    stmt('DELETE FROM conversations WHERE id=?;').run(id);
  })();
}

export function deleteTurns(convId: string): void {
  // 同 deleteConversation:turns 重建前先把对应 FTS 行一并清掉,不留可搜残留。
  db.transaction(() => {
    stmt('DELETE FROM history WHERE rowid IN (SELECT id FROM history_conv WHERE conv_id=?);').run(convId);
    stmt('DELETE FROM history_conv WHERE conv_id=?;').run(convId);
    stmt('DELETE FROM turns WHERE conv_id=?;').run(convId);
    stmt('DELETE FROM conv_events WHERE conv_id=?;').run(convId);
  })();
}

function loadTurns(convId: string): Turn[] {
  const rows = stmt('SELECT data FROM turns WHERE conv_id=? ORDER BY created_at;').all(convId) as Array<{
    data: string;
  }>;
  const cached = rows.map((r) => parseTurn(r.data));
  // 派生化自愈:turns.data 只是缓存(事件流才是事实源)。事件流重建版只用来「补洞」——
  // 缓存可解析的轮原样保留(它是超集:含 pinned/traj 等不入事件流的字段),
  // 缓存缺失/残废的轮由事件流顶上;事件流覆盖不到的(阶段1之前的本地历史)也保留。
  // Self-heal: event-rebuilt turns only fill holes; parseable cache wins (superset with pinned/traj).
  //
  // 2026-11-20:先做一次便宜的「有没有洞」判断 —— 原来无条件重建,等于每次打开会话都把该会话
  // 全部事件读出来逐条 JSON.parse(最大会话 68,490 条 / 244ms,补库后翻倍),而绝大多数时候
  // 缓存是完好的,重建结果被 merged 原样丢弃。现在只在真缺洞时才付这个代价。
  // Cheap hole check first: the rebuild used to run unconditionally and get thrown away by `merged`.
  // 只数「有对话内容」的事件轮(user/message・assistant/message)。
  // 补库把 9-04 以来的事件全部补回后,有 42 个轮只存在于事件流里(turn/error 33、
  // turn/status 6、tool/call 3),它们的 turn_id 在 turns 表里从来没有过。按
  // COUNT(DISTINCT turn_id) 判缺口,这 24 个会话就永远"有洞"——每次打开全量重放事件
  // (最贵 27,145 条 / 100ms+),换来的只是几张 prompt 为空、连「重试」都点不动的报错卡。
  // 这两类事件同为 7 天保留,所以 7 天内真丢的轮一定能照出来;更早的轮即使重建也拿不到
  // 提问原文,检测它没有意义。事件本身永久留在 conv_events,复盘随时可查。
  const evTurnCount = Number(
    (stmt(
      `SELECT COUNT(DISTINCT turn_id) AS n FROM conv_events
        WHERE conv_id=? AND turn_id<>''
          AND type IN ('user/message','assistant/message');`,
    ).get(convId) as { n: number }).n,
  );
  if (evTurnCount === 0) return cached;
  const hasHole = cached.length < evTurnCount || cached.some((t) => !t.prompt && !t.error && !t.answer);
  if (!hasHole) return cached;
  const healed = rebuildTurnsFromEvents(convId);
  if (healed.length === 0) return cached;
  // 防丢账:仅按 prompt 非空过滤会把「纯 error 轮」(prompt='')滤掉 → 重启后报错轮消失。
  // 改为:可解析缓存一律保留(prompt 或 error 任一存在即有效)。Keep parseable cache turns; pure-error turns must survive.
  const merged = new Map(
    cached.filter((t) => t.prompt || t.error || t.answer).map((t) => [t.id, t] as const),
  );
  for (const t of healed) {
    if (merged.get(t.id)) continue;
    // 与上面的缺口口径保持一致:事件流重建出来的轮必须有提问或回答才算一轮。
    // 只有 tool/call、只有 turn/error、只有 turn/status 的孤儿不补(UI 里是空卡)。
    if (!t.prompt && !t.answer) continue;
    merged.set(t.id, t);
  }
  return [...merged.values()].sort((a, b) => a.ts - b.ts);
}

// ── 事件流 → turns 重建(派生缓存自愈):按 turn_id 分组 fold conv_events。
// 用途:loadTurns 里给缓存缺失/残废的轮「补洞」(缓存可解析的轮优先,它含 pinned/traj)。
// 能恢复的:user/message→prompt、assistant/message→answer、tool/call→steps、
//          turn/error、turn/meta(cost/tokens)。
// 恢复不了的:pinned(用户锁定标记,属 UI 元数据不在事件流)、traj(体积大,当时就没入事件流)。
export function rebuildTurnsFromEvents(convId: string): Turn[] {
  const events = loadEvents(convId);
  if (events.length === 0) return [];
  const byTurn = new Map<string, Turn>();
  const order: string[] = [];
  const ensure = (turnId: string): Turn => {
    let t = byTurn.get(turnId);
    if (!t) {
      t = newTurn('');
      t.id = turnId;
      byTurn.set(turnId, t);
      order.push(turnId);
    }
    return t;
  };
  for (const e of events) {
    const t = ensure(e.turnId);
    switch (e.data.type) {
      case 'user/message':
        t.prompt = e.data.text || t.prompt;
        break;
      case 'assistant/message':
        t.answer = e.data.text;
        t.done = true;
        break;
      case 'tool/call':
        t.steps.push({ id: `${e.seq}`, name: e.data.name, args: e.data.args, result: e.data.result, ts: e.ts, durationMs: e.data.durationMs, outcome: e.data.outcome, errorKind: e.data.errorKind, errorSummary: e.data.errorSummary });
        break;
      case 'turn/error':
        t.error = e.data.message;
        t.done = true;
        break;
      case 'turn/meta':
        t.costUSD = e.data.costUSD;
        t.tokensIn = e.data.tokensIn;
        t.tokensOut = e.data.tokensOut;
        break;
      // compaction/spill / context/edit / goal/* / session/*:不映射进 turns
    }
  }
  // ts:按组内最早事件时间
  const firstTs = new Map<string, number>();
  for (const e of events) {
    const cur = firstTs.get(e.turnId);
    if (cur === undefined || e.ts < cur) firstTs.set(e.turnId, e.ts);
  }
  return order.map((id) => ({ ...byTurn.get(id)!, ts: firstTs.get(id) ?? byTurn.get(id)!.ts }));
}

export function loadConversationsFull(): Conversation[] {
  // 全量加载(仅 generatePersona / 需要逐频道 turns 的分析场景用;UI 启动不要用)。
  const convs = loadConversations();
  for (const c of convs) {
    c.turns = loadTurns(c.id);
    c.turnsLoaded = true;
  }
  return convs;
}

// Tolerant decode — old blobs may miss cost/token fields (mirrors Swift init(from:)).
function parseTurn(data: string): Turn {
  try {
    const o = JSON.parse(data) as Partial<Turn> & { prompt: string };
    const t = newTurn(o.prompt ?? '');
    // 数组字段归一化:老版本序列化可能写 null/undefined 覆盖模板的 [],下游 .length / for-of 直接炸
    // (2026-10-25 老会话 "list is not iterable" 的根修)。Normalize array fields: null → [].
    const merged = { ...t, ...o, id: o.id ?? t.id, ts: o.ts ?? t.ts, error: o.error ?? null } as Turn;
    merged.steps = Array.isArray(merged.steps) ? merged.steps : [];
    if (merged.todos && !Array.isArray(merged.todos)) merged.todos = undefined;
    return merged;
  } catch {
    return newTurn('(unparseable turn)');
  }
}

// 懒加载:按需读取单个频道的全部 turns(启动不再全量加载 —— turns 表可能上百 MB)。
// Lazy load: fetch all turns of one conv on demand (startup no longer loads everything).
export function loadConvTurns(convId: string): Turn[] {
  return loadTurns(convId);
}

export function loadConversations(): Conversation[] {
  const rows = db
    .prepare(
      'SELECT id, engine, cwd, created_at, custom_title, suggested_title, direct_history, engine_session_id, model, branch_info, pipeline_id, goal, profile_id, high_fidelity, context_mode, persona_enabled, loop_ralph, updated_at, sub_agent_model, wecom_key, feishu_key, first_prompt FROM conversations ORDER BY created_at DESC;',
    )
    .all() as ConvRow[];
  // turns 元数据一次 SQL 聚合(计数/成本/token),不逐频道拉全文 —— 103MB 级 turns 只取标量。
  // Aggregate turn meta (count/cost/tokens) in one SQL pass — never load turn bodies here.
  // 2026-11-19: 改读 saveTurn 冗余列(SUM 数值列),不再 json_extract 全表 —— 后者在本机
  // 1.2GB turns 上实测 11.38s,慢到把冷启动卡住;现在同口径查询是毫秒级。
  // Reads the denormalized columns written by saveTurn instead of parsing every turn body.
  const metaRows = db
    .prepare(
      `SELECT conv_id,
              COUNT(*) AS n,
              SUM(cost) AS cost,
              SUM(tokens_in + tokens_out) AS tokens,
              SUM(tokens_in) AS tokens_in,
              SUM(tokens_out) AS tokens_out
       FROM turns GROUP BY conv_id;`,
    )
    .all() as Array<{ conv_id: string; n: number; cost: number | null; tokens: number | null; tokens_in: number | null; tokens_out: number | null }>;
  const meta = new Map(metaRows.map((m) => [m.conv_id, m]));
  return rows.map((r) => {
    let directHistory: ChatMsg[] = [];
    try {
      const parsed = JSON.parse(r.direct_history ?? '[]');
      if (Array.isArray(parsed)) directHistory = parsed as ChatMsg[];
    } catch {
      /* leave empty */
    }
    // 首条 prompt 只取标题所需(侧栏/NEXUS 标题兜底),走 conversations 冗余列,不再回表读 turns。
    // 旧库未回填(列刚加且该会话无首轮)时给空串,下一次 saveTurn 会补上。
    const m = meta.get(r.id);
    const firstPrompt = r.first_prompt ?? '';
    // 引擎白名单:内置 5 种直接放行;plugin:<name> 放行(引擎不存在时 send 会报 unknownEngine,
    // 不会崩)。其余未知字符串降级 direct(旧库脏数据防御)。
    // Builtin kinds pass; plugin: ids pass (missing engine surfaces as unknownEngine on send,
    // never a crash). Anything else degrades to direct (dirty-db defense).
    const engine: EngineKind = BUILTIN_ENGINE_KINDS.includes(r.engine as BuiltinEngineKind) || isPluginEngine(r.engine)
      ? (r.engine as EngineKind)
      : 'direct';
    const conv: Conversation = {
      id: r.id,
      engine,
      model: r.model || '',
      cwd: r.cwd || '',
      createdAt: r.created_at ?? 0,
      updatedAt: r.updated_at ?? r.created_at ?? 0, // 旧数据 fallback 到创建时间
      customTitle: r.custom_title || null,
      directHistory,
      engineSessionId: r.engine_session_id || null,
      turns: [],
      turnsLoaded: false, // head 模式:turns 未加载,消费方按需 loadConvTurns hydrate
      turnCount: m?.n ?? 0,
      firstPrompt,
      status: 'ready',
      statusNote: null,
      // Backfill aggregate cost/tokens on load — SQL 聚合 turns 的真实数字。
      cost: m?.cost ?? 0,
      tokens: m?.tokens ?? 0,
      tokensIn: m?.tokens_in ?? 0,
      tokensOut: m?.tokens_out ?? 0,
      // 恢复分支信息(branchFrom 创建的关系)和 pipeline 标记 —— 重启后任务图边不丢。
      branchInfo: r.branch_info ? (() => { try { return JSON.parse(r.branch_info); } catch { return null; } })() : null,
      pipelineId: r.pipeline_id ?? null,
      goal: r.goal ?? null,
      profileId: r.profile_id ?? null,
      contextMode: r.context_mode === 'hifi' ? 'hifi' : (r.high_fidelity ? 'hifi' : 'standard'), // 优先读 context_mode,旧数据从 high_fidelity 迁移
      personaEnabled: r.persona_enabled === 0 ? false : true, // 0 = 显式关闭,其余(含 null/旧数据) = 默认开
      loopRalph: r.loop_ralph === 1, // 1 = Ralph 自迭代拓扑开;NULL/0 = 关(默认,走普通单轮)
      crossProjectMemory: r.cross_project_memory === 1, // 1 = 开;NULL/0 = 关(每频道默认关)
      subAgentModel: r.sub_agent_model ?? null,
      wecomKey: r.wecom_key ?? null,
      feishuKey: r.feishu_key ?? null,
      pinned: r.pinned === 1,
      pinnedAt: r.pinned_at ?? undefined,
      suggestedTitle: r.suggested_title ?? null,
    };
    return conv;
  });
}

// 批量读取最近的 turns(prompt + answer),供替身画像分析用。
// Load recent turns (prompt + answer) for persona generation.
export function loadRecentTurns(limit: number): Array<{ prompt: string; answer: string; engine: string; cwd: string }> {
  // 画像防串味(2026-10-25):纯时间序 LIMIT 200 会被单一项目密集期淹没(如 CubeCraft 连测两周
  // → 200 轮全是 iOS 模拟器话题 → 画像变成"iOS 工程师"导致其它项目会话说话带偏)。
  // 改为按项目 cwd 归并配额采样:每项目最多 ceil(limit/项目数) 轮,项目数上限 8(超出的极旧项目不进画像)。
  // Anti-drift: per-project quota sampling so one project's sprint can't drown out the rest.
  const rows = db.prepare(
    `WITH recent AS (
       SELECT t.data, t.created_at AS ca, c.engine, c.cwd
       FROM turns t JOIN conversations c ON t.conv_id = c.id
       ORDER BY t.created_at DESC LIMIT 2000
     ),
     nproj AS (SELECT count(DISTINCT cwd) AS n FROM recent),
     ranked AS (
       SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.cwd ORDER BY r.ca DESC) AS rn
       FROM recent r
     )
     SELECT data, engine, cwd FROM ranked
     WHERE rn <= max(8, ? / max((SELECT n FROM nproj), 1))  -- 每项目(cwd)配额;项目极少时单项目仍可到 limit
     ORDER BY ca DESC LIMIT ?;`,
  ).all(limit, limit) as Array<{ data: string; engine: string; cwd: string }>;
  const results: Array<{ prompt: string; answer: string; engine: string; cwd: string }> = [];
  for (const r of rows) {
    try {
      const t = JSON.parse(r.data) as { prompt?: string; answer?: string };
      if (t.prompt && t.answer && t.answer.length > 20) {
        results.push({ prompt: t.prompt, answer: t.answer, engine: r.engine, cwd: r.cwd });
      }
    } catch { /* skip malformed */ }
  }
  return results;
}

// MARK: long-term memory (injected into the system prompt)
// convId 过滤:有值只返回该频道产生的;undefined 返回全部。
// 取会话 cwd(记忆注入打标用:解析记忆归属项目)。会话不存在返回 null。
// Conversation cwd lookup — used by memory injection to tag which project a memory came from.
export function getConversationCwd(convId: string): string | null {
  const row = db.prepare('SELECT cwd FROM conversations WHERE id = ?;').get(convId) as { cwd: string } | undefined;
  return row?.cwd ?? null;
}

// 取会话绑定的模型配置档 + 模型覆盖(工具内发独立 LLM 调用时用:必须跟主对话同一个模型)。
// 会话不存在返回 null → 调用方回退全局默认配置。
export function getConversationModelProfile(convId: string): { profileId: string | null; model: string | null } | null {
  const row = db.prepare('SELECT profile_id, model FROM conversations WHERE id = ?;').get(convId) as { profile_id: string | null; model: string | null } | undefined;
  return row ? { profileId: row.profile_id ?? null, model: row.model ?? null } : null;
}

export function loadMemories(convId?: string): Array<{ id: string; content: string; conversation_id: string | null; importance: number; kind: string | null }> {
  if (convId === undefined) {
    return db.prepare('SELECT id, content, conversation_id, importance, kind FROM memories ORDER BY created_at DESC;').all() as Array<{
      id: string;
      content: string;
      conversation_id: string | null;
      importance: number;
      kind: string | null;
    }>;
  }
  return db.prepare('SELECT id, content, conversation_id, importance, kind FROM memories WHERE conversation_id=? ORDER BY created_at DESC;').all(convId) as Array<{
    id: string;
    content: string;
    conversation_id: string | null;
    importance: number;
    kind: string | null;
  }>;
}

export function allMemoryContents(): string[] {
  return (db.prepare('SELECT content FROM memories;').all() as Array<{ content: string }>).map((r) => r.content);
}

/** 快速返回记忆总数(不做全量 load,只 COUNT)。 */
export function memoryCount(): number {
  return (db.prepare('SELECT count(*) as n FROM memories;').get() as { n: number }).n;
}

// 关键词搜索 memories 表(LIKE 模糊匹配,不依赖 FTS5 也不依赖 embedding)。
// 无 embedding 接口时 recall_memory 用此作为记忆搜索的 fallback。
// restrictConvId:传入时只返回该会话产生的记忆或无归属的全局记忆(跨项目记忆关闭时用)。
  // restrictConvId:传入时只返回该会话产生的记忆或无归属的全局记忆(跨项目记忆关闭时用)。
export function searchMemories(q: string, limit = 20, restrictConvId?: string): Array<{ id: string; content: string; conversation_id: string | null; importance: number }> {
  const like = `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;
  // rule 不进检索结果(铁律区常驻注入,检索命中只会重复占位)
  if (restrictConvId) {
    return db.prepare(
      `SELECT id, content, conversation_id, importance FROM memories
       WHERE kind NOT IN ('rule', 'lesson') AND content LIKE ? ESCAPE '\\' AND (conversation_id IS NULL OR conversation_id = ?)
       ORDER BY importance DESC, created_at DESC LIMIT ?;`,
    ).all(like, restrictConvId, limit) as Array<{ id: string; content: string; conversation_id: string | null; importance: number }>;
  }
  return db.prepare(
    `SELECT id, content, conversation_id, importance FROM memories WHERE kind NOT IN ('rule', 'lesson') AND content LIKE ? ESCAPE '\\' ORDER BY importance DESC, created_at DESC LIMIT ?;`,
  ).all(like, limit) as Array<{ id: string; content: string; conversation_id: string | null; importance: number }>;
}

// 关键词搜索 memory_triples 表(subject / predicate / object 三列任意 LIKE 匹配)。
// recall_memory 和 memoryBlock 注入时调用,让知识图谱不再只写不读。
// restrictConvId:传入时只返回该会话产生或无归属(conversation_id IS NULL)的三元组。
export function searchMemoryTriples(q: string, limit = 10, restrictConvId?: string): Array<{ subject: string; predicate: string; object: string }> {
  const like = `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;
  if (restrictConvId) {
    return db.prepare(
      `SELECT subject, predicate, object FROM memory_triples
       WHERE (subject LIKE ? ESCAPE '\\' OR predicate LIKE ? ESCAPE '\\' OR object LIKE ? ESCAPE '\\')
         AND (conversation_id IS NULL OR conversation_id = ?)
       ORDER BY created_at DESC LIMIT ?;`,
    ).all(like, like, like, restrictConvId, limit) as Array<{ subject: string; predicate: string; object: string }>;
  }
  return db.prepare(
    `SELECT subject, predicate, object FROM memory_triples
     WHERE subject LIKE ? ESCAPE '\\' OR predicate LIKE ? ESCAPE '\\' OR object LIKE ? ESCAPE '\\'
     ORDER BY created_at DESC LIMIT ?;`,
  ).all(like, like, like, limit) as Array<{ subject: string; predicate: string; object: string }>;
}

// (memTextSimilarity 已并入 dedupMemories 的预计算 —— 旧版每对重建,是卡死根因)

// ⚠️ 历史事故(2026-08):旧版每「对」都重新归一化+分词(3 正则 + 2 个 Set),1 万条记忆
// = 6000 万对 × 重建 → 主进程分钟级纯 JS 忙转,UI 卡死(每 5 次 done 自动触发一次)。
// 修法:① 每条记忆只归一化/分词一次;② Jaccard ≤ min/max,尺寸比预过滤跳过绝大多数对;
// ③ async + 定期 setImmediate 让事件循环喘气,跑着的时候 UI 不冻结。
// ⚠️ 二次事故(2026-11-11):预过滤只降了单对成本,平方复杂度没变——记忆涨到 4.5 万条
// (fact 3.6 万)后,~7.8 亿对在每次 idle reflection 烧回分钟级满负荷 CPU(实测 83% × 2min,
// 主进程 IPC 排队 = 输入框顿挫)。修法:cap 只取最新 N 条参与配对(cap²/2 ≈ 450 万对,
// 亚秒级);cap 外的老记忆交给 decayMemories / pruneLowImportanceMemories 自然 GC。
// / 2nd incident (2026-11-11): prefilter cut per-pair cost, not the quadratic — at 45K
// memories the full scan burned ~2min @83% CPU again. Cap the working set to newest N.
export async function dedupMemories(threshold = 0.65, cap = 3000): Promise<number> {
  bumpEmbeddingGen();
  // 2026-09 修复(保留新值):修前 ASC 排序 → 相似对删后者留最旧,用户改偏好后旧记忆永远存活。
  // 改 DESC(最新在前):i 是更新者,相似对删 b(更旧)→ 记忆系统偏向最新信息。
  const all = db.prepare(`SELECT id, content, created_at FROM memories WHERE kind IS NULL OR kind != 'rule' ORDER BY created_at DESC LIMIT ?;`).all(cap) as Array<{
    id: string; content: string; created_at: number;
  }>;

  // 与旧 memTextSimilarity 同一套归一化/分词,只是每条只做一次。
  const items = all.map((m) => {
    const s = m.content
      .replace(/^用户/, '')
      .trim()
      .replace(/[（(].*?[)）]/g, '')
      .replace(/\s+/g, '')
      .toLowerCase();
    const tokens = new Set<string>();
    for (const w of s.match(/[a-z0-9]+/g) ?? []) tokens.add(w);
    for (let i = 0; i < s.length - 1; i++) tokens.add(s.slice(i, i + 2));
    return { id: m.id, size: tokens.size, tokens };
  });

  const toDelete = new Set<string>();
  let lastYield = Date.now();
  for (let i = 0; i < items.length; i++) {
    if (toDelete.has(items[i].id)) continue;
    // ponytail: 每憋满 50ms 就让出事件循环 —— 主进程单次阻塞 ≤50ms,UI 不冻结
    if (Date.now() - lastYield > 50) {
      await new Promise((r) => setImmediate(r));
      lastYield = Date.now();
    }
    const a = items[i];
    for (let j = i + 1; j < items.length; j++) {
      if (toDelete.has(items[j].id)) continue;
      const b = items[j];
      // Jaccard ≤ min/max:token 数比例达不到阈值的不可能命中,跳过交集计算
      const lo = a.size < b.size ? a : b;
      const hi = a.size < b.size ? b : a;
      if (lo.size < hi.size * threshold) continue;
      let inter = 0;
      for (const t of lo.tokens) if (hi.tokens.has(t)) inter++;
      if (inter / (a.size + b.size - inter) >= threshold) {
        toDelete.add(b.id); // b 更旧(DESC 序),删旧留新
      }
    }
  }

  let pruned = 0;
  const hasEmbed = hasTable('memory_embeddings');
  const hasMeta = hasTable('memory_meta');
  const stmtDelMem = db.prepare('DELETE FROM memories WHERE id=?;');
  const stmtDelEmbed = hasEmbed ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;') : null;
  const stmtDelMeta = hasMeta ? db.prepare('DELETE FROM memory_meta WHERE memory_id=?;') : null;
  db.transaction(() => {
    for (const id of toDelete) {
      stmtDelMem.run(id);
      if (stmtDelEmbed) stmtDelEmbed.run(id);
      if (stmtDelMeta) stmtDelMeta.run(id);
      pruned++;
    }
  })();
  return pruned;
}

export function addMemory(content: string, convId?: string, importance = 5): string {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare('INSERT INTO memories(id, content, created_at, conversation_id, importance) VALUES(?,?,?,?,?);').run(
    id,
    content,
    Date.now() / 1000,
    convId ?? null,
    Math.max(1, Math.min(10, importance)),
  );
  return id;
}

// ── 规则型记忆(铁律)— 2026-09 纠错闭环 ─────────────────────────────
// 设计动机:事实(fact)靠相关性召回即可,规则(rule)必须无条件在场。
// rule 不进检索池(scoredMemories/embedding 召回侧需过滤 kind='rule'),
// 走独立的常驻注入(铁律区)+ 动作时刻闸(confirm 弹窗)两条通道。
export interface RuleMemory {
  id: string;
  content: string;
  triggerKw: string | null;   // 分号分隔的场景关键词,如 "git push;push origin;推官网"
  strikes: number;            // 被纠正次数(注入时展示「犯过 N 次」提高显著性)
  struckAt: number | null;    // 最近一次被纠正的 ms 时间戳(热区判定)
  createdAt: number;          // 秒
}

/** 新增/覆盖一条规则(按内容精确去重:同一规则不重复累积)。 */
export function upsertRule(content: string, triggerKw: string | null, convId?: string, importance = 9): string {
  const existing = db.prepare(`SELECT id FROM memories WHERE kind='rule' AND content = ?;`).get(content) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare(`INSERT INTO memories(id, content, created_at, conversation_id, importance, kind, trigger_kw, strikes)
              VALUES(?,?,?,?,?, 'rule', ?, 0);`).run(
    id, content, Date.now() / 1000, convId ?? null, Math.max(1, Math.min(10, importance)), triggerKw,
  );
  return id;
}

/** 全部规则(铁律区注入用,按 strikes 降序 + 新近度)。 */
export function listRules(): RuleMemory[] {
  const rows = db.prepare(
    `SELECT id, content, trigger_kw, strikes, struck_at, created_at FROM memories
     WHERE kind='rule' ORDER BY strikes DESC, created_at DESC;`).all() as Array<{
    id: string; content: string; trigger_kw: string | null; strikes: number; struck_at: number | null; created_at: number;
  }>;
  return rows.map((r) => ({ id: r.id, content: r.content, triggerKw: r.trigger_kw, strikes: r.strikes ?? 0, struckAt: r.struck_at, createdAt: r.created_at }));
}

/** 违规计数 +1,进入热区。被用户纠正(「你又…」「我说过…」)时调用。 */
export function strikeRule(id: string): void {
  db.prepare(`UPDATE memories SET strikes = COALESCE(strikes,0) + 1, struck_at = ? WHERE id = ?;`).run(Date.now(), id);
}

// ── lessons 层(2026-10,hindsight 启发)──
// kind='lesson':任务/工程教训(踩坑→根因→对策),与 fact(关于用户的事实)分流。
// 注入走 cwd 匹配的常驻小节,不进检索式召回池(教训必须确定性出现,不能被相关性挤掉)。

/** 新增教训。scopeCwd = 适用仓库根(绝对路径),null = 全局。内容精确去重。 */
export function addLesson(content: string, convId?: string, scopeCwd?: string | null, importance = 7): string {
  const existing = db.prepare(`SELECT id FROM memories WHERE kind='lesson' AND content = ?;`).get(content) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare(`INSERT INTO memories(id, content, created_at, conversation_id, importance, kind, scope_cwd)
              VALUES(?,?,?,?,?, 'lesson', ?);`).run(
    id, content, Date.now() / 1000, convId ?? null, Math.max(1, Math.min(10, importance)), scopeCwd ?? null,
  );
  return id;
}

export interface LessonMemory {
  id: string;
  content: string;
  scopeCwd: string | null;
  importance: number;
  createdAt: number;
}

// ── memory-sync 导出/导入(2026-10-22,Git 仓库方案,见 memory-sync.ts 头注释)──

/** memories 全量导出(含 lessons/rules,按时间升序,导出物稳定可 diff) */
export function exportMemoryRows(): import('../shared/types').MemoryRow[] {
  const rows = db.prepare(
    `SELECT id, content, created_at, conversation_id, importance, kind, trigger_kw, strikes, struck_at, scope_cwd
     FROM memories ORDER BY created_at ASC, id ASC;`,
  ).all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    content: String(r.content ?? ''),
    createdAt: Number(r.created_at ?? 0),
    conversationId: (r.conversation_id as string | null) ?? null,
    importance: Number(r.importance ?? 5),
    kind: String(r.kind ?? 'fact'),
    triggerKw: (r.trigger_kw as string | null) ?? null,
    strikes: Number(r.strikes ?? 0),
    struckAt: (r.struck_at as number | null) ?? null,
    scopeCwd: (r.scope_cwd as string | null) ?? null,
  }));
}

/** 按 id 幂等并入:存在即跳过(追加式事实流,内容以本地为准,不覆盖 strikes/struck_at 等本地状态) */
export function importMemoryRows(rows: import('../shared/types').MemoryRow[]): number {
  let added = 0;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO memories(id, content, created_at, conversation_id, importance, kind, trigger_kw, strikes, struck_at, scope_cwd)
     VALUES(?,?,?,?,?,?,?,?,?,?);`,
  );
  const tx = db.transaction((items: import('../shared/types').MemoryRow[]) => {
    for (const r of items) {
      const res = ins.run(r.id, r.content, r.createdAt, r.conversationId, r.importance,
        r.kind, r.triggerKw, r.strikes, r.struckAt, r.scopeCwd);
      if (res.changes > 0) added++;
    }
  });
  tx(rows);
  return added;
}

/** memory_blocks 全量(结构化常驻块,label→{content,updatedAt}) */
export function exportMemoryBlocksData(): Array<{ label: string; value: string; updatedAt: number }> {
  return db.prepare(`SELECT label, value, updated_at FROM memory_blocks ORDER BY label ASC;`)
    .all() as Array<{ label: string; value: string; updatedAt: number }>;
}

/** memory-sync 的 MemoryStoreApi 工厂:字段名对齐 shared/types 的 MemoryRow/MemoryBlock 数据形状 */
export function memoryStoreApi() {
  return {
    exportMemories: exportMemoryRows,
    importMemories: importMemoryRows,
    exportBlocks: () => exportMemoryBlocksData().map((b) => ({ label: b.label, value: b.value, updatedAt: b.updatedAt })),
    importBlock: (label: string, value: string, updatedAt: number): boolean => {
      const cur = db.prepare(`SELECT updated_at FROM memory_blocks WHERE label = ?;`).get(label) as { updated_at: number } | undefined;
      if (cur && cur.updated_at >= updatedAt) return false; // 本地不旧,不动
      const r = updateMemoryBlock(label, value);
      return r.ok;
    },
    exportConversations: exportConversationsIter,
    importConversationRow,
    exportTurns,
    importTurnsLine,
    countTurns,
  };
}

/** lessons 按仓库分组(memories 里 kind='lesson',按 scope_cwd 聚合,NULL=全局) */
export function exportLessonsGrouped(): Record<string, string[]> {
  const rows = db.prepare(
    `SELECT content, scope_cwd FROM memories WHERE kind='lesson'
     ORDER BY importance DESC, created_at ASC;`,
  ).all() as Array<{ content: string; scope_cwd: string | null }>;
  const out: Record<string, string[]> = {};
  for (const r of rows) {
    const key = r.scope_cwd ?? '_global_';
    (out[key] ??= []).push(r.content);
  }
  return out;
}

/**
 * 对当前 cwd 生效的教训:scope_cwd 为 NULL(全局)或等于 cwd(仓库级)。
 * 仓库级按 importance 优先 —— 同一仓库教训比全局教训更具体,先占注入位。
 */
export function loadLessons(cwd: string, limit = 12): LessonMemory[] {
  const rows = db.prepare(
    `SELECT id, content, scope_cwd, importance, created_at FROM memories
     WHERE kind='lesson' AND (scope_cwd IS NULL OR scope_cwd = ?)
     ORDER BY (scope_cwd IS NOT NULL) DESC, importance DESC, created_at DESC
     LIMIT ?;`).all(cwd, limit) as Array<{
    id: string; content: string; scope_cwd: string | null; importance: number; created_at: number;
  }>;
  return rows.map((r) => ({ id: r.id, content: r.content, scopeCwd: r.scope_cwd, importance: r.importance ?? 7, createdAt: r.created_at }));
}

/**
 * 热区规则:最近被纠正、仍在高显著期的规则(每轮必注入,不看相关性)。
 * 显著期 = max(3天, strikes×2天) —— 犯的次数越多,盯得越久。
 * @param excludeIds 已在铁律区常驻展示的 id,避免重复注入。
 */
export function hotRules(excludeIds: Set<string>, limit = 3): RuleMemory[] {
  const now = Date.now();
  return listRules()
    .filter((r) => !excludeIds.has(r.id) && r.struckAt !== null && now - r.struckAt < Math.max(3, r.strikes * 2) * 86400_000)
    .slice(0, limit);
}

/** 动作闸:按命令文本匹配触发词命中的规则(confirm 弹窗用,跨会话全局)。 */
export function rulesMatching(text: string, limit = 3): RuleMemory[] {
  const lower = text.toLowerCase();
  const hits: Array<RuleMemory & { pos: number }> = [];
  for (const r of listRules()) {
    if (!r.triggerKw) continue;
    for (const kw of r.triggerKw.split(/[;；]/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      const pos = lower.indexOf(kw);
      if (pos >= 0) { hits.push({ ...r, pos }); break; } // 一条规则命中一次即可
    }
  }
  // 先命中的触发词位置更靠前 = 与动作更直接相关,排前
  hits.sort((a, b) => a.pos - b.pos);
  return hits.slice(0, limit).map(({ pos: _pos, ...r }) => r);
}

// MARK: P0 — Memory Blocks (结构化核心记忆,借鉴 Letta)
// 与 memories 的区别:memories 是追加式事实流,memory_blocks 是结构化、可原地编辑的常驻块。
// 注入格式:XML-like <memory_blocks><persona>...</persona><user_profile>...</user_profile></memory_blocks>

export interface MemoryBlock {
  label: string;
  value: string;
  charLimit: number;
  readOnly: boolean;
  updatedAt: number;
}

const DEFAULT_BLOCKS: Array<{ label: string; value: string; charLimit: number; readOnly: boolean }> = [
  { label: 'persona', value: '', charLimit: 2000, readOnly: true },
  { label: 'user_profile', value: '', charLimit: 3000, readOnly: false },
  { label: 'project_context', value: '', charLimit: 3000, readOnly: false },
  { label: 'active_goals', value: '', charLimit: 1500, readOnly: false },
];

/** 初始化默认 blocks(首次启动时调用,已有则跳过)。 */
export function initMemoryBlocks(): void {
  for (const b of DEFAULT_BLOCKS) {
    db.prepare('INSERT OR IGNORE INTO memory_blocks(label, value, char_limit, read_only, updated_at) VALUES(?,?,?,?,?);')
      .run(b.label, b.value, b.charLimit, b.readOnly ? 1 : 0, Date.now() / 1000);
  }
}

export function loadMemoryBlocks(): MemoryBlock[] {
  initMemoryBlocks(); // 确保默认 blocks 存在
  return (db.prepare('SELECT label, value, char_limit AS charLimit, read_only AS readOnly, updated_at AS updatedAt FROM memory_blocks ORDER BY label;').all() as Array<{ label: string; value: string; charLimit: number; readOnly: number; updatedAt: number }>)
    .map((r) => ({ ...r, readOnly: !!r.readOnly, updatedAt: r.updatedAt * 1000 }));
}

export function loadMemoryBlock(label: string): MemoryBlock | null {
  const r = db.prepare('SELECT label, value, char_limit AS charLimit, read_only AS readOnly, updated_at AS updatedAt FROM memory_blocks WHERE label=?;').get(label) as { label: string; value: string; charLimit: number; readOnly: number; updatedAt: number } | undefined;
  return r ? { ...r, readOnly: !!r.readOnly, updatedAt: r.updatedAt * 1000 } : null;
}

/** 按需创建 block(不进的默认集用这个):已存在则不改配置。 */
export function ensureMemoryBlock(label: string, charLimit: number, readOnly = false): void {
  db.prepare('INSERT OR IGNORE INTO memory_blocks(label, value, char_limit, read_only, updated_at) VALUES(?,?,?,?,?);')
    .run(label, '', charLimit, readOnly ? 1 : 0, Date.now() / 1000);
}

/** Agent 原地替换 block 内容(类似 Letta core_memory_replace)。 */
// 2026-09 修复:超 char_limit 时此前静默截尾且返回 true(工具回"✅ 已更新")—— 模型以为存全了。
// 现返回结构化结果,截断量如实上报,由工具层回执给模型。
export interface MemoryBlockWriteResult {
  ok: boolean;
  /** 实际入库后的块总长度(字符)。 */
  stored: number;
  /** append 滚动淘汰的头部字符数(保留最新尾部)。 */
  droppedHead?: number;
  /** update 截掉的尾部字符数。 */
  droppedTail?: number;
}

export function updateMemoryBlock(label: string, value: string): MemoryBlockWriteResult {
  const block = loadMemoryBlock(label);
  if (!block) return { ok: false, stored: 0 };
  if (block.readOnly) return { ok: false, stored: 0 };
  const droppedTail = value.length > block.charLimit ? value.length - block.charLimit : undefined;
  const truncated = value.slice(0, block.charLimit);
  db.prepare('UPDATE memory_blocks SET value=?, updated_at=? WHERE label=?;')
    .run(truncated, Date.now() / 1000, label);
  return { ok: true, stored: truncated.length, ...(droppedTail != null ? { droppedTail } : {}) };
}

/** Agent 追加内容到 block 末尾(类似 Letta core_memory_append)。 */
// 2026-09 修复:旧实现 (old+'\n'+content).slice(0, charLimit) 满块时截掉的恰是新追加的内容,
// 却返回 true(工具回"✅ 已追加")。现在滚动淘汰头部、保留最新尾部,淘汰量如实上报。
export function appendMemoryBlock(label: string, content: string): MemoryBlockWriteResult {
  const block = loadMemoryBlock(label);
  if (!block) return { ok: false, stored: 0 };
  if (block.readOnly) return { ok: false, stored: 0 };
  const combined = block.value + '\n' + content;
  const droppedHead = combined.length > block.charLimit ? combined.length - block.charLimit : undefined;
  // slice(-0) 语义陷阱:charLimit=0 时会返回全串,这里显式防一手。
  const newValue = block.charLimit > 0
    ? (combined.length > block.charLimit ? combined.slice(-block.charLimit) : combined)
    : '';
  db.prepare('UPDATE memory_blocks SET value=?, updated_at=? WHERE label=?;')
    .run(newValue, Date.now() / 1000, label);
  return { ok: true, stored: newValue.length, ...(droppedHead != null ? { droppedHead } : {}) };
}

// MARK: P2 — Episodic Memory (会话摘要,每次 done 后自动提取)
// 与 memories(facts)的区别:episodic 记录"这次会话做了什么"(叙事摘要),
// memories 记录"关于用户的持久事实"(原子命题)。episodic 用于跨会话回忆"上次那个 bug 怎么修的"。

export interface EpisodicMemory {
  id: string;
  convId: string | null;
  summary: string;
  importance: number;
  tags: string | null;
  createdAt: number;
}

export function addEpisodicMemory(e: { convId: string; summary: string; importance: number; tags?: string }): string {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare('INSERT INTO episodic_memories(id, conv_id, summary, importance, tags, created_at) VALUES(?,?,?,?,?,?);')
    .run(id, e.convId, e.summary, Math.max(1, Math.min(10, e.importance)), e.tags ?? null, Date.now() / 1000);
  return id;
}

// 2026-09 修复:会话摘要此前每轮 done 都新增一条 —— 20 轮的会话产生 ~16 条近乎重复的摘要,
// 注入的"最近会话摘要"全是同一会话复读,还污染 recall_memory 检索。改为每会话滚动 upsert:
// 已有摘要被新摘要合并覆盖(合并逻辑在提取 prompt 侧,store 只负责"更新最新一条或插入")。
export function upsertEpisodicMemory(e: { convId: string; summary: string; importance: number; tags?: string }): string {
  const existing = db.prepare('SELECT id FROM episodic_memories WHERE conv_id=? ORDER BY created_at DESC LIMIT 1;')
    .get(e.convId) as { id: string } | undefined;
  if (existing) {
    db.prepare('UPDATE episodic_memories SET summary=?, importance=?, tags=?, created_at=? WHERE id=?;')
      .run(e.summary.slice(0, 500), Math.max(1, Math.min(10, e.importance)), e.tags ?? null, Date.now() / 1000, existing.id);
    return existing.id;
  }
  return addEpisodicMemory(e);
}

export function loadEpisodicMemories(limit = 20): EpisodicMemory[] {
  return (db.prepare('SELECT id, conv_id AS convId, summary, importance, tags, created_at AS createdAt FROM episodic_memories ORDER BY created_at DESC LIMIT ?;').all(limit) as Array<{ id: string; convId: string; summary: string; importance: number; tags: string | null; createdAt: number }>)
    .map((r) => ({ ...r, createdAt: r.createdAt * 1000 }));
}

export function searchEpisodicMemories(q: string, limit = 5, restrictConvId?: string): EpisodicMemory[] {
  const like = `%${q.replace(/[%_]/g, (m) => '\\' + m)}%`;
  if (restrictConvId) {
    return (db.prepare('SELECT id, conv_id AS convId, summary, importance, tags, created_at AS createdAt FROM episodic_memories WHERE (summary LIKE ? ESCAPE \'\\\' OR tags LIKE ? ESCAPE \'\\\') AND conv_id = ? ORDER BY importance DESC, created_at DESC LIMIT ?;').all(like, like, restrictConvId, limit) as Array<{ id: string; convId: string; summary: string; importance: number; tags: string | null; createdAt: number }>)
      .map((r) => ({ ...r, createdAt: r.createdAt * 1000 }));
  }
  return (db.prepare('SELECT id, conv_id AS convId, summary, importance, tags, created_at AS createdAt FROM episodic_memories WHERE summary LIKE ? ESCAPE \'\\\' OR tags LIKE ? ESCAPE \'\\\' ORDER BY importance DESC, created_at DESC LIMIT ?;').all(like, like, limit) as Array<{ id: string; convId: string; summary: string; importance: number; tags: string | null; createdAt: number }>)
    .map((r) => ({ ...r, createdAt: r.createdAt * 1000 }));
}

export function episodicMemoryCount(): number {
  return (db.prepare('SELECT count(*) as n FROM episodic_memories;').get() as { n: number }).n;
}
// 设计目的:v2 多步任务的关键产出(文件路径列表、关键决策)存这里,不被 trim/compact 砍掉。
// key 在 conv 内唯一;value 纯文本或 JSON 字符串。
// 不参与跨会话同步(每个 conv 独立),后续可加 namespace 机制。
export function saveFact(convId: string, key: string, value: string): void {
  // INSERT OR REPLACE 实现 upsert,同 conv 同 key 覆盖更新。
  db.prepare(
    'INSERT INTO conv_facts(conv_id, key, value, updated_at) VALUES(?,?,?,?) ON CONFLICT(conv_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at;'
  ).run(convId, key, value, Date.now() / 1000);
}

export function loadFact(convId: string, key: string): string | null {
  const row = db.prepare('SELECT value FROM conv_facts WHERE conv_id=? AND key=?;').get(convId, key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function listFacts(convId: string): Array<{ key: string; value: string; updated_at: number }> {
  return db.prepare('SELECT key, value, updated_at FROM conv_facts WHERE conv_id=? ORDER BY updated_at DESC;').all(convId) as Array<{ key: string; value: string; updated_at: number }>;
}

export function deleteFact(convId: string, key: string): boolean {
  const info = db.prepare('DELETE FROM conv_facts WHERE conv_id=? AND key=?;').run(convId, key);
  return info.changes > 0;
}

// 加载会话所有 fact 拼成一段文本(给 systemPrompt 注入用,作为锚点参考)。
// 与 recall_memory 的区别:facts 是结构化锚点(v2 步骤间共享),memories 是跨轮长期记忆。
export function factsAsBlock(convId: string): string {
  const facts = listFacts(convId);
  if (facts.length === 0) return '';
  return facts.map((f) => `- ${f.key}: ${f.value}`).join('\n');
}

// conv_events 保留策略(2026-09 引入,2026-11-20 定型):
//
// 事件分成两类, 保留期完全不同 ——
//   · **证据类(永久保留)**: tool/call(完整参数+返回)、compaction/spill(上下文压缩时被折叠
//     掉的原文, 全库唯一一份)、goal/*(投影从头 fold, 删早期 goal/set 会破坏状态重建)、
//     turn/error、team/*。这些删了就再也找不回来, 用户明确要求"历史数据尽量保留"。
//   · **冗余类(7 天)**: user/message / assistant/message —— 与 turns 里的 prompt/answer
//     是同一份内容, 这里只是给 UI 回放提供的便捷副本。留 7 天足够覆盖"刚发生的事",
//     之后一律以 turns 为准。
//
// 早先的实现是"90 天一刀切", 会把 compaction/spill 这种唯一存档一起删掉; 换成 30 天后
// 删得更狠(实测一次清掉 48 万条 / 321MB, 含大量 tool/call 证据)。这里改为按类型分层。
// nowMs 可注入(测试)。
// 判别标准(用户 2026-11-20 定):删掉的必须是「同一信息的重复副本」,不是「唯一的那一份」。
// 冗余类只放与 turns 表 prompt/answer 同源的两类,其余一律永久。
// 用白名单 DELETE(type IN ...) 而不是黑名单,保证**新增事件类型默认是保留**,不会被未来的清理逻辑顺手扫掉。
export const REDUNDANT_EVENT_TYPES = ['user/message', 'assistant/message'] as const;

/** 永久保留:唯一副本,删了不可恢复。这张表是声明,不只是注释 —— pruneOldConvEvents 会真的照它做防御。 */
export const RETAINED_EVENT_TYPES = [
  'tool/call', // 完整参数 + 返回的唯一存证(全文只在事件流里)
  'compaction/spill', // 压缩时折叠掉的原文,全库唯一
  'turn/meta', // 逐次 LLM 调用的 cost/token 明细 —— UI「Token 明细」浮层的唯一数据源,用户指定保留
  'turn/status', // 路由决策 / 引擎相位轨迹,复盘「为什么走这条路」的唯一依据,用户指定保留
  'turn/error',
  'legis/compile',
  'context/edit',
  'goal/set',
  'goal/clear',
  'goal/complete',
  'goal/limit',
  'goal/supervisor',
  'goal/failover',
  'session/started',
  'team/status',
  'team/tool',
  'team/done',
] as const;

export function pruneOldConvEvents(redundantKeepDays = 7, nowMs = Date.now()): number {
  // 防御:即使以后有人把唯一副本误塞进 REDUNDANT_EVENT_TYPES,也删不掉。
  // Defense in depth: a type that is declared retained can never be pruned, whatever the other list says.
  const retained = new Set<string>(RETAINED_EVENT_TYPES);
  const victims = REDUNDANT_EVENT_TYPES.filter((t) => !retained.has(t));
  if (!victims.length) return 0;
  const cutoff = nowMs - redundantKeepDays * 86400_000;
  const ph = victims.map(() => '?').join(',');
  const info = stmt(`DELETE FROM conv_events WHERE ts < ? AND type IN (${ph});`)
    .run(cutoff, ...victims);
  return Number(info.changes);
}

// MARK: AgentTeams 持久化(P2)
// 设计:一个 team 是一组 named agent,member 各自独立 history,但都挂在主 conv 下。
// 不复用 conversations 表 —— member 不是"独立会话",而是"team 的局部状态"。
export interface TeamMember {
  team_id: string;
  member_id: string;
  name: string;
  role: string; // 'explorer' / 'reviewer' / 'integrator' 等,描述职责
  history: string; // JSON: ChatMsg[] 序列化的成员本地 history
  last_message: string | null; // 最近发给它的 message(用于 UI 显示"我在做什么")
  last_result: string | null; // 最近一次回答(用于 UI 显示"我做了什么")
  status: string; // 'idle' / 'running' / 'done' / 'failed'
  created_at: number;
  updated_at: number;
}

export function upsertTeamMember(m: TeamMember): void {
  db.prepare(
    `INSERT INTO team_members(team_id, member_id, name, role, history, last_message, last_result, status, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(team_id, member_id) DO UPDATE SET
       name=excluded.name, role=excluded.role, history=excluded.history,
       last_message=excluded.last_message, last_result=excluded.last_result,
       status=excluded.status, updated_at=excluded.updated_at;`
  ).run(m.team_id, m.member_id, m.name, m.role, m.history, m.last_message, m.last_result, m.status, m.created_at, m.updated_at);
}

export function loadTeamMember(teamId: string, memberId: string): TeamMember | null {
  const row = db.prepare('SELECT * FROM team_members WHERE team_id=? AND member_id=?;').get(teamId, memberId) as TeamMember | undefined;
  return row ?? null;
}

export function listTeamMembers(teamId: string): TeamMember[] {
  return db.prepare('SELECT * FROM team_members WHERE team_id=? ORDER BY created_at ASC;').all(teamId) as TeamMember[];
}

export function deleteTeam(teamId: string): number {
  return db.prepare('DELETE FROM team_members WHERE team_id=?;').run(teamId).changes;
}

export function listTeamsForConv(convId: string): Array<{ team_id: string; member_count: number; updated_at: number }> {
  // ponytail:team_id 与 convId 约定用 "conv:<convId>" 前缀,方便 JOIN 查询。
  return db.prepare(
    `SELECT team_id, COUNT(*) as member_count, MAX(updated_at) as updated_at
     FROM team_members WHERE team_id LIKE ? GROUP BY team_id ORDER BY updated_at DESC;`
  ).all(`conv:${convId}%`) as Array<{ team_id: string; member_count: number; updated_at: number }>;
}

function convTitleFromTurns(convId: string): string {
  const t = db.prepare(`SELECT data FROM turns WHERE conv_id=? ORDER BY created_at ASC LIMIT 1;`).get(convId) as { data: string } | undefined;
  if (!t) return '—';
  try { return (JSON.parse(t.data)?.prompt || '').slice(0, 40) || '—'; } catch { return '—'; }
}

/** 从 team_id 解析出 conv_id("conv:<convId>:team:<ts>" → "<convId>") */
export function convIdFromTeamId(teamId: string): string | null {
  const m = teamId.match(/^conv:(.+):team:[^:]+$/);
  return m ? m[1] : null;
}

// ── 团队看板数据源(活跃团队聚合:成员状态+黑板统计,给 dashboard 直接渲染)──
// Team board data source: aggregate active teams (member status + blackboard stats).
export interface TeamBoardTeam {
  teamId: string;
  convId: string;
  title: string;
  updatedAt: number;
  members: Array<{ name: string; role: string; status: string; lastMessage: string | null; lastResult: string | null; updatedAt: number }>;
  board: { notes: number; cachedFiles: number; cacheHits: number } | null; // null = 黑板已关(team_close 后仍留存的行)
  recentNotes: Array<{ from: string; kind: string; title: string; ts: number }>;
}
export function teamBoardData(limit = 6): { teams: TeamBoardTeam[] } {
  const rows = db.prepare(
    `SELECT team_id, COUNT(*) as member_count, MAX(updated_at) as updated_at
     FROM team_members GROUP BY team_id ORDER BY MAX(updated_at) DESC LIMIT ?;`,
  ).all(limit) as Array<{ team_id: string; member_count: number; updated_at: number }>;
  const teams: TeamBoardTeam[] = rows.map((r) => {
    const members = listTeamMembers(r.team_id);
    const board = getBoardExternal(r.team_id);
    const convId = convIdFromTeamId(r.team_id) ?? '';
    return {
      teamId: r.team_id,
      convId,
      title: convId ? convTitleFromTurns(convId) : '—',
      updatedAt: r.updated_at * 1000,
      members: members.map((m) => ({
        name: m.name, role: m.role, status: m.status,
        lastMessage: m.last_message, lastResult: m.last_result, updatedAt: m.updated_at * 1000,
      })),
      board: board ? board.stats() : null,
      recentNotes: board ? board.listNotes().slice(-6).reverse().map((n) => ({ from: n.from, kind: n.kind, title: n.title, ts: n.ts })) : [],
    };
  });
  return { teams };
}

// MARK: V2 逐步持久化(P2-1)
// 每次 step 完成后存 checkpoint(plan JSON + execHistory JSON)。
// crash 后 resume 时读取最后一条 checkpoint 恢复执行进度。
export function saveV2Checkpoint(convId: string, stepId: string, planJson: string, historyJson: string, rowType = 'step_checkpoint'): void {
  db.prepare(
    `INSERT INTO v2_state(conv_id, step_id, row_type, plan_json, history_json, created_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(conv_id, step_id) DO UPDATE SET
       row_type=excluded.row_type, plan_json=excluded.plan_json,
       history_json=excluded.history_json, created_at=excluded.created_at;`
  ).run(convId, stepId, rowType, planJson, historyJson, Date.now()); // H4-fix: 毫秒精度,避免同秒 tie 使 final 墓碑行输给 step 行
}

export function loadV2Checkpoint(convId: string, stepId: string): { plan_json: string; history_json: string; row_type: string; created_at: number } | null {
  const row = db.prepare('SELECT plan_json, history_json, row_type, created_at FROM v2_state WHERE conv_id=? AND step_id=?;').get(convId, stepId) as { plan_json: string; history_json: string; row_type: string; created_at: number } | undefined;
  return row ?? null;
}

export function loadLatestV2Checkpoint(convId: string): { step_id: string; plan_json: string; history_json: string; row_type: string; created_at: number } | null {
  // H4-fix: 顺序必须让 final 墓碑行(用户 abort/正常结束)优先于同秒的 step checkpoint。
  // 旧版 created_at 是秒级精度:abort 写入的 final 行与最后一个 step 行常落在同一秒,
  // tie 时可能返回 step 行 → 误触发 crash recovery,把用户刚取消的旧 plan 恢复续跑。
  // 修复:① created_at 改毫秒精度(新值 >> 旧秒值,排序仍兼容);② tie 时用 rowid DESC 决胜。
  const row = db.prepare('SELECT step_id, plan_json, history_json, row_type, created_at FROM v2_state WHERE conv_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1;').get(convId) as { step_id: string; plan_json: string; history_json: string; row_type: string; created_at: number } | undefined;
  return row ?? null;
}

export function clearV2State(convId: string): void {
  db.prepare('DELETE FROM v2_state WHERE conv_id=?;').run(convId);
}

export function updateMemory(id: string, content: string): void {
  bumpEmbeddingGen();
  db.prepare('UPDATE memories SET content=? WHERE id=?;').run(content, id);
  // content 变了 → 删旧 embedding;memory-update IPC handler 会同步重建新 embedding。
  if (hasTable('memory_embeddings')) db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;').run(id);
}

/** 查记忆的 kind(lesson_manage 校验用)。不存在返回 null。 */
export function getMemoryKind(id: string): string | null {
  const r = db.prepare('SELECT kind FROM memories WHERE id=?;').get(id) as { kind: string | null } | undefined;
  return r?.kind ?? null;
}

export function deleteMemory(id: string): void {  // 级联清理孤儿数据(embeddings + meta)——没有外键约束,手动删。
  bumpEmbeddingGen();
  // 事务保证原子性。
  db.transaction(() => {
    db.prepare('DELETE FROM memories WHERE id=?;').run(id);
    if (hasTable('memory_embeddings')) db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;').run(id);
    if (hasTable('memory_meta')) db.prepare('DELETE FROM memory_meta WHERE memory_id=?;').run(id);
  })();
}

// MARK: memory graph(实体关系三元组;与 memories 并行,不互依)
// 提取器从对话里抽 (subject, predicate, object),例:(用户, 偏好, Tailwind) / (用户, 在做, Halo 项目)。
// ponytail: 不做 entity 字典/归一化 —— 直接存原文,模型自己处理同义;后续可加规范化层。
export function loadMemoryTriples(convId?: string): Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null; created_at: number }> {
  // ponytail: LIMIT 500 —— 超过时只取最新 500 条,后续可加翻页
  if (convId === undefined) {
    return db
      .prepare('SELECT id, subject, predicate, object, conversation_id, created_at FROM memory_triples ORDER BY created_at DESC LIMIT 500;')
      .all() as Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null; created_at: number }>;
  }
  return db
    .prepare('SELECT id, subject, predicate, object, conversation_id, created_at FROM memory_triples WHERE conversation_id=? ORDER BY created_at DESC LIMIT 500;')
    .all(convId) as Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null; created_at: number }>;
}

// MARK: 记忆溯源 — 查找三元组来自哪次对话的哪条 turn / Provenance lookup
// 返回会话 id、engine、原始 prompt(触发记忆提取的那条用户消息)。
export function tripleProvenance(convId: string | null): { convId: string | null; engine: string | null; prompt: string | null; turnId: string | null } {
  if (!convId) return { convId: null, engine: null, prompt: null, turnId: null };
  // 拿会话 engine
  const conv = db.prepare('SELECT engine FROM conversations WHERE id=?;').get(convId) as { engine: string } | undefined;
  // 拿该会话的第一条 turn 的 prompt(通常是触发记忆提取的那条)
  const turn = db.prepare('SELECT id, data FROM turns WHERE conv_id=? ORDER BY created_at ASC LIMIT 1;').get(convId) as { id: string; data: string } | undefined;
  let prompt: string | null = null;
  let turnId: string | null = null;
  if (turn) {
    turnId = turn.id;
    try {
      const parsed = JSON.parse(turn.data) as { prompt?: string };
      prompt = parsed.prompt ?? null;
    } catch { /* ignore */ }
  }
  return { convId, engine: conv?.engine ?? null, prompt, turnId };
}

export function allMemoryTripleKeys(): Set<string> {
  const rows = db.prepare('SELECT subject, predicate, object FROM memory_triples;').all() as Array<{
    subject: string;
    predicate: string;
    object: string;
  }>;
  return new Set(rows.map((r) => `${r.subject}|${r.predicate}|${r.object}`.toLowerCase()));
}

export function addMemoryTriple(subject: string, predicate: string, object: string, convId?: string): string {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare(
    'INSERT INTO memory_triples(id, subject, predicate, object, conversation_id, created_at) VALUES(?,?,?,?,?,?);',
  ).run(id, subject, predicate, object, convId ?? null, Date.now() / 1000);
  return id;
}

export function deleteMemoryTriple(id: string): void {
  db.prepare('DELETE FROM memory_triples WHERE id=?;').run(id);
}

// MARK: cron_tasks —— 定时任务调度器持久化(每分钟 tick 一遍,匹配 cron 字段就派发)
export interface CronRow {
  id: string;
  cron: string;
  prompt: string;
  cwd: string | null;
  // 任务级模型:ModelProfile id,null = 跟随全局默认(每次触发钉到该 profile)。
  // Per-task model: ModelProfile id; null = follow global default (pinned each fire).
  model: string | null;
  enabled: boolean;
  lastRun: number | null;
  createdAt: number;
  // 绑定的会话 id:同一定时任务固定复用一个频道,避免每次触发新建会话把侧栏撑爆。
  // 会话被用户删除后由 dispatcher 检测并重建(null = 尚未建立)。
  // Bound conversation id: one cron task reuses one channel. Dispatcher recreates
  // it if the user deleted the conversation (null = not created yet).
  convId: string | null;
}
export function listCronTasks(): CronRow[] {
  const rows = db.prepare('SELECT id, cron, prompt, cwd, model, enabled, last_run, created_at, conv_id FROM cron_tasks ORDER BY created_at DESC;').all() as Array<{
    id: string; cron: string; prompt: string; cwd: string | null; model: string | null; enabled: number; last_run: number | null; created_at: number; conv_id: string | null;
  }>;
  return rows.map((r) => ({ id: r.id, cron: r.cron, prompt: r.prompt, cwd: r.cwd, model: r.model, enabled: !!r.enabled, lastRun: r.last_run, createdAt: r.created_at, convId: r.conv_id }));
}
// 更新定时任务绑定的会话 id(dispatcher 建/换频道时调用)。
// Update the bound conversation id (called by the dispatcher when creating/rebinding).
export function setCronConvId(id: string, convId: string | null): void {
  db.prepare('UPDATE cron_tasks SET conv_id=? WHERE id=?;').run(convId, id);
}
export function addCronTask(t: { id: string; cron: string; prompt: string; cwd?: string; model?: string | null }): void {
  db.prepare('INSERT INTO cron_tasks(id, cron, prompt, cwd, model, enabled, created_at) VALUES(?,?,?,?,?,1,?);')
    .run(t.id, t.cron, t.prompt, t.cwd ?? null, t.model ?? null, Date.now());
}
export function updateCronTask(id: string, patch: { cron?: string; prompt?: string; cwd?: string; model?: string | null; enabled?: boolean }): void {
  const cur = db.prepare('SELECT * FROM cron_tasks WHERE id=?;').get(id) as { cron: string; prompt: string; cwd: string | null; model: string | null; enabled: number } | undefined;
  if (!cur) return;
  const next = {
    cron: patch.cron ?? cur.cron,
    prompt: patch.prompt ?? cur.prompt,
    cwd: patch.cwd !== undefined ? (patch.cwd || null) : cur.cwd,
    // model 允许显式置 null(切回跟随全局默认),所以判 undefined 而非 falsy。
    model: patch.model !== undefined ? (patch.model || null) : cur.model,
    enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
  };
  db.prepare('UPDATE cron_tasks SET cron=?, prompt=?, cwd=?, model=?, enabled=? WHERE id=?;')
    .run(next.cron, next.prompt, next.cwd, next.model, next.enabled, id);
}
export function deleteCronTask(id: string): void {
  db.prepare('DELETE FROM cron_tasks WHERE id=?;').run(id);
}
export function touchCronLastRun(id: string, ts: number): void {
  db.prepare('UPDATE cron_tasks SET last_run=? WHERE id=?;').run(ts, id);
}

// MARK: memory_embeddings —— Float32Array 存 BLOB。recall_memory 用 cosine 暴力 top-K。
export interface MemoryEmbeddingRow {
  memoryId: string;
  content: string;
  vec: Float32Array;
  /** OPT-2: 预计算 L2 范数(缓存构建时算一次,cosine 不再每轮重算两遍范数) */
  norm: number;
  // 记忆归属会话 id(null = 全局)。注入时用于解析"来自哪个项目",防跨项目语境串台。
  conversationId: string | null;
}

// OPT-2: 向量读取缓存。
// 现状痛点:每轮注入前 listMemoryEmbeddings 都要全表 JOIN memories 取 content + 重新包 Float32Array,
// 18k 条记忆时每轮毫秒级到十毫秒级纯浪费,且 cosine 每次连范数一起重算(2× 乘加)。
// 缓存策略:单进程内只有一个写入方,所有写路径(setMemoryEmbedding/deleteMemoryEmbedding/
// deleteConversation/dedupMemories/updateMemory/deleteMemory/decayMemories/pruneLowImportanceMemories)
// 调 bumpEmbeddingGen() 失效;读取走整体缓存 + 按会话过滤(与旧 SQL 的 restrict 条件逐字等价)。
let embeddingCache: { gen: number; rows: MemoryEmbeddingRow[] } | null = null;
let embeddingGen = 0;
let embeddingCacheBuilds = 0;
export function bumpEmbeddingGen(): void {
  embeddingGen++;
}
/** 测试/诊断:清缓存并统计重建次数 */
export function invalidateMemoryEmbeddingCache(): void {
  embeddingGen++;
  embeddingCache = null;
}
export function memoryEmbeddingCacheBuilds(): number {
  return embeddingCacheBuilds;
}

export function setMemoryEmbedding(memoryId: string, vec: number[], model: string): void {
  const buf = Buffer.from(new Float32Array(vec).buffer);
  db.prepare('INSERT OR REPLACE INTO memory_embeddings(memory_id, vec, model, created_at) VALUES(?,?,?,?);')
    .run(memoryId, buf, model, Date.now());
  bumpEmbeddingGen();
}
export function deleteMemoryEmbedding(memoryId: string): void {
  if (hasTable('memory_embeddings')) db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;').run(memoryId);
  bumpEmbeddingGen();
}

function buildEmbeddingRows(raw: Array<{ memoryId: string; vec: Uint8Array; content: string; conversation_id: string | null }>): MemoryEmbeddingRow[] {
  return raw.map((r) => {
    // 拷贝出独立 Float32Array:缓存不能引用驱动返回的临时 buffer(语句重置后失效)
    const view = new Float32Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength / 4);
    const vec = new Float32Array(view);
    let sq = 0;
    for (let i = 0; i < vec.length; i++) sq += vec[i] * vec[i];
    return { memoryId: r.memoryId, content: r.content, conversationId: r.conversation_id, vec, norm: Math.sqrt(sq) };
  });
}

export function listMemoryEmbeddings(restrictConvId?: string): MemoryEmbeddingRow[] {
  // restrictConvId:只取本会话产生的记忆或无归属的全局记忆(跨项目记忆关闭时)。
  // rule 除外:规则走铁律区常驻注入,混进检索结果只会重复占位(与 scoredMemories/searchMemories 同规则)。
  if (!embeddingCache || embeddingCache.gen !== embeddingGen) {
    const raw = db.prepare(
      `SELECT e.memory_id AS memoryId, e.vec AS vec, m.content AS content, m.conversation_id AS conversation_id FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id WHERE m.kind IS NULL OR m.kind != 'rule';`,
    ).all() as Array<{ memoryId: string; vec: Uint8Array; content: string; conversation_id: string | null }>;
    embeddingCache = { gen: embeddingGen, rows: buildEmbeddingRows(raw) };
    embeddingCacheBuilds++;
  }
  const rows = embeddingCache.rows;
  if (!restrictConvId) return rows.slice();
  // 与旧 SQL 完全等价:(conversation_id IS NULL OR conversation_id = ?)
  return rows.filter((r) => r.conversationId === null || r.conversationId === restrictConvId);
}
// cosine similarity,两个向量必须同维度。ponytail: 暴力 O(n),记忆规模(~几百条)够用。
export function cosine(a: Float32Array, b: Float32Array): number {
  // 维度不匹配(换 embedding 模型后常见)→ 返回 0 而非 NaN
  if (a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** OPT-2: 预计算范数版 cosine(配合 MemoryEmbeddingRow.norm;维度不匹配/零向量返回 0) */
export function cosinePre(a: Float32Array, aNorm: number, b: Float32Array, bNorm?: number): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  let nb = bNorm;
  if (nb === undefined) {
    let s = 0;
    for (let i = 0; i < b.length; i++) s += b[i] * b[i];
    nb = Math.sqrt(s);
  }
  if (aNorm === 0 || nb === 0) return 0;
  return dot / (aNorm * nb);
}

// MARK: pipelines — 跨引擎编排流水线持久化
export function savePipeline(p: { id: string; name: string; data: string; cwd: string }): void {
  db.prepare('INSERT OR REPLACE INTO pipelines(id, name, data, cwd, created_at) VALUES(?,?,?,?,?);')
    .run(p.id, p.name, p.data, p.cwd, Date.now());
}
export function loadPipelines(): Array<{ id: string; name: string; data: string; cwd: string; createdAt: number }> {
  return db.prepare('SELECT id, name, data, cwd, created_at AS createdAt FROM pipelines ORDER BY created_at DESC;').all() as Array<{ id: string; name: string; data: string; cwd: string; createdAt: number }>;
}
export function deletePipeline(id: string): void {
  db.prepare('DELETE FROM pipelines WHERE id=?;').run(id);
}

// MARK: prompt templates
export function saveTemplate(t: { id: string; name: string; data: string }): void {
  db.prepare('INSERT OR REPLACE INTO prompt_templates(id, name, data, created_at) VALUES(?,?,?,?);')
    .run(t.id, t.name, t.data, Date.now());
}
export function loadTemplates(): Array<{ id: string; name: string; data: string }> {
  return db.prepare('SELECT id, name, data FROM prompt_templates ORDER BY created_at DESC;').all() as Array<{ id: string; name: string; data: string }>;
}
export function deleteTemplate(id: string): void {
  db.prepare('DELETE FROM prompt_templates WHERE id=?;').run(id);
}

// MARK: usageAggregate — 用量看板聚合(对齐 Juejin Usage 的口径)
// Usage dashboard aggregation (aligned with Juejin Usage):
// - KPI 4 卡:总费用/总 Token/输入/输出,带环比(对比前一个等长窗口)
// - 热力图:按日 token 总量,5 档 = 分位数 50/75/90(与 Juejin Usage levelFor 一致)
// - 模型/引擎/会话排行:cost_log JOIN conversations 取 model
export interface UsageAggregate {
  range: { cost: number; totalTokens: number; inputTokens: number; outputTokens: number; requests: number; cacheRead: number; cacheCreation: number };
  prev: { cost: number; totalTokens: number; inputTokens: number; outputTokens: number; requests: number; cacheRead: number; cacheCreation: number };
  daily: Array<{ date: string; tokens: number; cost: number; requests: number; inputTokens: number; outputTokens: number }>;
  byModel: Array<{ model: string; tokens: number; cost: number; requests: number }>;
  byEngine: Array<{ engine: string; tokens: number; cost: number; requests: number }>;
  byProject: Array<{ project: string; tokens: number; cost: number; requests: number }>;
  byConv: Array<{ convId: string; title: string; model: string; tokens: number; cost: number; requests: number }>;
}
// cwd → 项目名:取末段目录名(兼容 / 与 \ 分隔符,尾斜杠归一),无 cwd 归入 '—'。
// cwd → project display name: basename of the path (both separators), missing cwd → '—'.
function projName(cwd: string | null | undefined): string {
  if (!cwd) return '—';
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || '—';
}
export function usageAggregate(rangeDays: number): UsageAggregate {
  const dayMs = 86400_000;
  const rangeStart = Date.now() - rangeDays * dayMs;
  const prevStart = rangeStart - rangeDays * dayMs;
  type Row = { engine: string; amount: number; tokens: number; ts: number; tokens_in: number; tokens_out: number; cache_read: number; cache_creation: number; conv_id: string };
  // 全量 cost_log 拉 JS 聚合(1.4 万行,内存可忽略;SQL date() 无法对齐本地时区且做不了双窗口)
  const rows = db.prepare(
    `SELECT engine, amount, tokens, ts, tokens_in, tokens_out, cache_read, cache_creation, conv_id FROM cost_log WHERE ts >= ? ORDER BY ts ASC;`,
  ).all(prevStart) as Array<Row>;
  const empty = { cost: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, requests: 0, cacheRead: 0, cacheCreation: 0 };
  const cur = { ...empty }, prev = { ...empty };
  // 按日聚合用本地时区(热力图以「日」为单位,UTC 切日会错位 8 小时)
  // Daily buckets use local time — the heatmap is day-granular and UTC would shift days.
  const dayMap = new Map<string, { tokens: number; cost: number; requests: number; inputTokens: number; outputTokens: number }>();
  const modelMap = new Map<string, { tokens: number; cost: number; requests: number }>();
  const engineMap = new Map<string, { tokens: number; cost: number; requests: number }>();
  const convMap = new Map<string, { tokens: number; cost: number; requests: number }>();
  const projMap = new Map<string, { tokens: number; cost: number; requests: number }>();
  // 会话元数据一次查全 —— 标题/模型/cwd(项目维度)。必须在聚合循环前声明(byProject 依赖)。
  // Session metadata (title/model/cwd) fetched once; declared before the loop since byProject needs cwd.
  const convMeta = db.prepare(`SELECT id, model, custom_title, cwd FROM conversations;`).all() as Array<{ id: string; model: string | null; custom_title: string | null; cwd: string | null }>;
  const metaMap = new Map(convMeta.map((c) => [c.id, c]));
  const loc = (ts: number) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  for (const r of rows) {
    const t = r.tokens || 0, c = r.amount || 0, i = r.tokens_in || 0, o = r.tokens_out || 0;
    const cr = r.cache_read || 0, cc = r.cache_creation || 0;
    const bucket = r.ts >= rangeStart ? cur : prev;
    bucket.cost += c; bucket.totalTokens += t; bucket.inputTokens += i; bucket.outputTokens += o; bucket.requests += 1;
    bucket.cacheRead += cr; bucket.cacheCreation += cc;
    if (r.ts >= rangeStart) {
      const dk = loc(r.ts);
      const d = dayMap.get(dk) ?? { tokens: 0, cost: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
      d.tokens += t; d.cost += c; d.requests += 1; d.inputTokens += i; d.outputTokens += o;
      dayMap.set(dk, d);
      const model = dbModelOf(r.conv_id);
      const m = modelMap.get(model) ?? { tokens: 0, cost: 0, requests: 0 };
      m.tokens += t; m.cost += c; m.requests += 1; modelMap.set(model, m);
      const e = engineMap.get(r.engine) ?? { tokens: 0, cost: 0, requests: 0 };
      e.tokens += t; e.cost += c; e.requests += 1; engineMap.set(r.engine, e);
      const cv = convMap.get(r.conv_id) ?? { tokens: 0, cost: 0, requests: 0 };
      cv.tokens += t; cv.cost += c; cv.requests += 1; convMap.set(r.conv_id, cv);
      // 项目维度:cost_log 无 cwd,借 convMeta 映射(conv_id → cwd → 项目名)
      const pj = projMap.get(projName(metaMap.get(r.conv_id)?.cwd)) ?? { tokens: 0, cost: 0, requests: 0 };
      pj.tokens += t; pj.cost += c; pj.requests += 1; projMap.set(projName(metaMap.get(r.conv_id)?.cwd), pj);
    }
  }
  // 补齐热力图日期轴:起点 = min(最早数据日, 窗口首日),缺日补 0。
  // 长档位(180D/1Y)即使数据不足也向左补 0 铺满整窗 —— 热力图才能铺开 12 个月份格,
  // 趋势图各档位时间轴宽度才有区分(否则 90/180/1Y 渲染完全相同)。
  const daily: UsageAggregate['daily'] = [];
  if (dayMap.size || rangeDays > 0) {
    const today = loc(Date.now());
    const keys = [...dayMap.keys()].sort();
    const windowStart = loc(Date.now() - (rangeDays - 1) * dayMs);
    // 最早数据日 vs 窗口首日取更早者;无数据时直接用窗口首日(全 0 网格)
    const startKey = keys.length ? (keys[0] < windowStart ? keys[0] : windowStart) : windowStart;
    let cursor = new Date(startKey + 'T00:00:00');
    const end = new Date(today + 'T00:00:00');
    while (cursor <= end) {
      const k = loc(cursor.getTime());
      const v = dayMap.get(k);
      daily.push({ date: k, tokens: v?.tokens ?? 0, cost: v?.cost ?? 0, requests: v?.requests ?? 0, inputTokens: v?.inputTokens ?? 0, outputTokens: v?.outputTokens ?? 0 });
      cursor = new Date(cursor.getTime() + dayMs);
    }
  }
  // byConv 标题复用循环前的 convMeta/metaMap(不再重复查库)
  const byConv = [...convMap.entries()]
    .map(([convId, v]) => {
      const meta = metaMap.get(convId);
      const title = meta?.custom_title || convTitleFromTurns(convId);
      return { convId, title, model: meta?.model || '—', ...v };
    })
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10);
  return {
    range: cur,
    prev,
    daily,
    byModel: [...modelMap.entries()].map(([model, v]) => ({ model, ...v })).sort((a, b) => b.tokens - a.tokens),
    byEngine: [...engineMap.entries()].map(([engine, v]) => ({ engine, ...v })).sort((a, b) => b.tokens - a.tokens),
    byProject: [...projMap.entries()].map(([project, v]) => ({ project, ...v })).sort((a, b) => b.tokens - a.tokens),
    byConv,
  };
}
// 会话模型回退:conversations.model 为空时从首条 turn 取(老会话常见)。
function dbModelOf(convId: string): string {
  const r = db.prepare(`SELECT model FROM conversations WHERE id=?;`).get(convId) as { model: string | null } | undefined;
  if (r?.model) return r.model;
  const t = db.prepare(`SELECT data FROM turns WHERE conv_id=? ORDER BY created_at ASC LIMIT 1;`).get(convId) as { data: string } | undefined;
  if (t) { try { const m = JSON.parse(t.data)?.model; if (m) return m; } catch { /* ignore */ } }
  return '—';
}
// 会话标题回退:首条 turn 的 prompt 截断(与 nexus 列表口径一致)。
/** 从 team_id 解析出 conv_id("conv:<convId>:team:<ts>" → "<convId>") */

// ── 5h 窗口消耗解剖(turn 粒度,聚合好给 dashboard 直接渲染)──
// Token 诊断视图数据源:最近 5h 每个 turn 的 input/cache/output/费用 + 汇总。
// 诊断口径:input 越肥的 turn 越吃窗口(长会话×工具往返全量重发前缀);
// cache_read 计费打 1 折但按原始 token 吃窗口 —— 所以显示「cache 占比」而不只是费用。
// 5h-window per-turn breakdown, pre-aggregated for the dashboard diagnostics view.
export interface TurnTokenRow { ts: number; input: number; cache: number; output: number; cost: number; title: string; engine: string; model: string }
export interface Window5hStat { turns: TurnTokenRow[]; totalIn: number; totalCache: number; totalOut: number; totalCost: number }
export function turnTokens5h(): Window5hStat {
  const since = Date.now() - 5 * 3600_000;
  const rows = db.prepare(
    `SELECT ts, conv_id, engine, tokens_in, tokens_out, cache_read, cache_creation, amount
     FROM cost_log WHERE ts >= ? ORDER BY ts ASC;`,
  ).all(since) as Array<{ ts: number; conv_id: string; engine: string; tokens_in: number; tokens_out: number; cache_read: number; cache_creation: number; amount: number }>;
  const mapped: TurnTokenRow[] = rows.map((r) => ({
    ts: r.ts,
    input: (r.tokens_in ?? 0) + (r.cache_read ?? 0) + (r.cache_creation ?? 0), // 真实发出去的 input(含缓存部分)
    cache: r.cache_read ?? 0,
    output: r.tokens_out ?? 0,
    cost: r.amount ?? 0,
    title: convTitleFromTurns(r.conv_id),
    engine: r.engine,
    model: dbModelOf(r.conv_id),
  }));
  return {
    turns: mapped.sort((a, b) => b.input - a.input).slice(0, 20), // 排行只取 top20;汇总按全量,概览口径不缩水
    totalIn: mapped.reduce((s, t) => s + t.input, 0),
    totalCache: mapped.reduce((s, t) => s + t.cache, 0),
    totalOut: mapped.reduce((s, t) => s + t.output, 0),
    totalCost: mapped.reduce((s, t) => s + t.cost, 0),
  };
}

// MARK: cost_log — 每次会话完成时记一笔,用于成本看板趋势图
export function logCost(convId: string, engine: string, amount: number, tokens: number, tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0): void {
  stmt('INSERT INTO cost_log(id, conv_id, engine, amount, tokens, ts, tokens_in, tokens_out, cache_read, cache_creation) VALUES(?,?,?,?,?,?,?,?,?,?);')
    .run(rid(), convId, engine, amount, tokens, Date.now(), tokensIn, tokensOut, cacheRead, cacheCreation);
}
export function costStats(): { today: number; week: number; month: number; byEngine: Record<string, number>; byDay: Array<{ date: string; cost: number }> } {
  const now = Date.now();
  const dayMs = 86400_000;
  const all = (db.prepare('SELECT engine, amount, ts FROM cost_log ORDER BY ts ASC;').all()) as Array<{ engine: string; amount: number; ts: number }>;
  let today = 0, week = 0, month = 0;
  const byEngine: Record<string, number> = {};
  const dayMap = new Map<string, number>();
  for (const r of all) {
    byEngine[r.engine] = (byEngine[r.engine] ?? 0) + r.amount;
    if (r.ts >= now - dayMs) today += r.amount;
    if (r.ts >= now - 7 * dayMs) week += r.amount;
    if (r.ts >= now - 30 * dayMs) month += r.amount;
    const d = new Date(r.ts).toISOString().slice(0, 10);
    dayMap.set(d, (dayMap.get(d) ?? 0) + r.amount);
  }
  // 取最近 14 天
  const byDay: Array<{ date: string; cost: number }> = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now - i * dayMs).toISOString().slice(0, 10);
    byDay.push({ date: d, cost: dayMap.get(d) ?? 0 });
  }
  return { today, week, month, byEngine, byDay };
}

// 轻量 id 生成 —— 复用 shared/types 的 rid()。
import { rid } from '../shared/types';

// MARK: custom_tools — 用户通过 UI 注册的自定义工具
export function saveCustomTool(t: { id: string; name: string; description: string; parameters: string; commandTpl: string; timeoutMs: number }): void {
  db.prepare('INSERT OR REPLACE INTO custom_tools(id, name, description, parameters, command_tpl, timeout_ms, created_at) VALUES(?,?,?,?,?,?,?);')
    .run(t.id, t.name, t.description, t.parameters, t.commandTpl, t.timeoutMs, Date.now());
}
export function loadCustomTools(): Array<{ id: string; name: string; description: string; parameters: string; commandTpl: string; timeoutMs: number; createdAt: number }> {
  return db.prepare('SELECT id, name, description, parameters, command_tpl AS commandTpl, timeout_ms AS timeoutMs, created_at AS createdAt FROM custom_tools ORDER BY created_at DESC;').all() as Array<{ id: string; name: string; description: string; parameters: string; commandTpl: string; timeoutMs: number; createdAt: number }>;
}
export function deleteCustomTool(id: string): void {
  db.prepare('DELETE FROM custom_tools WHERE id=?;').run(id);
}

// MARK: memory_meta — 记忆权重/衰减/时间线
export function loadMemoryTimeline(): Array<{ id: string; content: string; conversation_id: string | null; created_at: number; weight: number; lastUsed: number; useCount: number; importance: number }> {
  const mems = (db.prepare('SELECT id, content, conversation_id, created_at, importance FROM memories ORDER BY created_at DESC LIMIT 500;').all()) as Array<{ id: string; content: string; conversation_id: string | null; created_at: number; importance: number }>;
  const metas = new Map<string, { weight: number; last_used: number; use_count: number }>();
  for (const m of (db.prepare('SELECT memory_id, weight, last_used, use_count FROM memory_meta;').all()) as Array<{ memory_id: string; weight: number; last_used: number; use_count: number }>) {
    metas.set(m.memory_id, { weight: m.weight, last_used: m.last_used, use_count: m.use_count });
  }
  return mems.map((m) => {
    const meta = metas.get(m.id) ?? { weight: 1.0, last_used: 0, use_count: 0 };
    return { ...m, created_at: m.created_at * 1000, weight: meta.weight, lastUsed: meta.last_used, useCount: meta.use_count, importance: m.importance ?? 5 };
  });
}

// 触摸一条记忆的 lastUsed(被 recall 命中时调用)
// 使用 INSERT ... ON CONFLICT 避免 read-then-write 竞态
export function touchMemoryUsed(id: string): void {
  stmt(`INSERT INTO memory_meta(memory_id, weight, last_used, use_count)
    VALUES(?, 1.0, ?, 1)
    ON CONFLICT(memory_id) DO UPDATE SET last_used=excluded.last_used, use_count=use_count+1;`)
    .run(id, Date.now());
}

// P1: 加权排序检索 —— importance * 0.5 + recency * 0.3 + relevance * 0.2
// relevance 来自调用方(embedding cosine 或 FTS5 BM25,归一化到 0-1)。
// recency = exp(-Δt / half_life),half_life = 30天(ms)。
// 返回按 final_score 降序排列的记忆列表。
// 2026-09 修复:① 加 restrictConvId(会话限制模式与全局共用同一条链);
// ② relevanceFn 增加 id 参数 —— 修前调用方按 content 关联召回分数,重复文本会互相污染。
export function scoredMemories(
  query: string,
  limit: number,
  relevanceFn?: (content: string, id: string) => number,
  restrictConvId?: string,
  onlyIds?: Set<string>,
): Array<{ id: string; content: string; conversation_id: string | null; importance: number; score: number }> {
  const halfLife = 30 * 86400_000; // 30 天(ms)
  const now = Date.now();
  // restrictConvId:只参与本会话产生的记忆 + 无归属的全局记忆(与 recall 注入的会话限制同规则)。
  // rule / lesson 不进检索池:两者都是常驻注入(铁律区 / 项目教训区),检索命中只会重复占位。
  let mems = restrictConvId
    ? loadMemories().filter((m) => (m.conversation_id === null || m.conversation_id === restrictConvId) && m.kind !== 'rule' && m.kind !== 'lesson')
    : loadMemories().filter((m) => m.kind !== 'rule' && m.kind !== 'lesson');
  // onlyIds(2026-09):只在召回候选集内重排 —— 修前从全池选 top-N,importance 高但与当前
  // 无关的记忆(relevance=0)能挤掉真正相关的候选,检索式记忆名存实亡。
  if (onlyIds) mems = mems.filter((m) => onlyIds.has(m.id));
  const metas = new Map<string, { weight: number; last_used: number; use_count: number }>();
  for (const m of (db.prepare('SELECT memory_id, weight, last_used, use_count FROM memory_meta;').all() as Array<{ memory_id: string; weight: number; last_used: number; use_count: number }>)) {
    metas.set(m.memory_id, { weight: m.weight, last_used: m.last_used, use_count: m.use_count });
  }
  const scored = mems.map((m) => {
    const meta = metas.get(m.id);
    const importanceNorm = (m.importance ?? 5) / 10; // 0-1
    // recency: 无 meta → 用 created_at;有 meta → 用 last_used
    const refTs = meta?.last_used || (m as { created_at?: number }).created_at || now;
    // created_at 存秒,last_used 存毫秒 → 统一到毫秒
    const refMs = refTs < 1e12 ? refTs * 1000 : refTs;
    const recency = Math.exp(-(now - refMs) / halfLife);
    // relevance: 外部传入(embedding cosine)或简单 LIKE 匹配
    const relevance = relevanceFn ? relevanceFn(m.content, m.id) : (m.content.includes(query) ? 0.5 : 0);
    const score = importanceNorm * 0.5 + recency * 0.3 + relevance * 0.2;
    return { ...m, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// 执行衰减:weight *= 0.95^(days_since_last_used),衰减到 importance 分档阈值以下连同 memory 一起删除。
// 返回被清除的条数。
// 未被 recall 命中过(无 memory_meta 行)的记忆按 weight=1.0 / last_used=created_at 参与。
// 2026-09 修复:衰减/删除此前完全不看 importance —— importance=10 的核心事实与边缘噪声
// 同样在 ~45 天后被删,而"被 recall"主要靠检索链路(存在漏召回)。现在按 importance 分档:
//   ≤3(边缘噪声):阈值 0.2,~32 天清除(比旧版更快,noise 不该活一个半月)
//   4-7(一般):阈值 0.1,~45 天(与旧版一致)
//   ≥8(核心事实):永不自动删除 —— 只衰减权重,退出靠 dedup/手动清理
const DECAY_BASE = 0.95;
function decayThreshold(importance: number): number {
  if (importance >= 8) return 0;      // 0 = 永不自动删除
  if (importance <= 3) return 0.2;    // 噪声加速清除
  return 0.1;                         // 默认档(与旧版一致)
}
export function decayMemories(nowMs = Date.now()): number {  bumpEmbeddingGen();
  const now = nowMs;
  const dayMs = 86400_000;
  const hasEmbed = hasTable('memory_embeddings');
  const hasMeta = hasTable('memory_meta');
  // 预编译 statement(避免循环内重复 prepare)
  const stmtDel = db.prepare('DELETE FROM memories WHERE id=?;');
  const stmtDelMeta = hasMeta ? db.prepare('DELETE FROM memory_meta WHERE memory_id=?;') : null;
  const stmtDelEmbed = hasEmbed ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;') : null;
  const stmtUpdate = db.prepare('UPDATE memory_meta SET weight=? WHERE memory_id=?;');
  // 从 memories 表出发 LEFT JOIN meta,覆盖所有记忆(含从未被 recall 的长尾记忆)。
  // rule 除外:规则走 strike/热区治理,decay 删掉等于永久遗忘铁律。
  const all = (db.prepare(
    `SELECT mem.id AS memory_id, mem.created_at AS created_at, mem.importance AS importance,
       m.weight AS weight, m.last_used AS last_used
     FROM memories mem
     LEFT JOIN memory_meta m ON m.memory_id = mem.id
     WHERE mem.kind IS NULL OR mem.kind != 'rule';`,
  ).all()) as Array<{ memory_id: string; weight: number | null; last_used: number | null; created_at: number | null; importance: number | null }>;
  let pruned = 0;
  const tx = db.transaction(() => {
    for (const m of all) {
      const weight = m.weight ?? 1.0;      // 无 meta → 初始权重 1.0
      // last_used 存毫秒;created_at 存秒。统一到毫秒。
      const refTs = m.last_used || (m.created_at ?? now / 1000) * 1000;
      const days = (now - refTs) / dayMs;
      const decayed = weight * Math.pow(DECAY_BASE, days);
      const threshold = decayThreshold(m.importance ?? 5);
      if (threshold > 0 && decayed < threshold) {
        stmtDel.run(m.memory_id);
        if (stmtDelMeta) stmtDelMeta.run(m.memory_id);
        if (stmtDelEmbed) stmtDelEmbed.run(m.memory_id);
        pruned++;
      } else if (m.weight !== null) {
        // 有 meta 行才更新;无 meta 的不自动创建(下次 recall 命中时 touchMemoryUsed 会创建)
        stmtUpdate.run(decayed, m.memory_id);
      }
    }
  });
  tx();
  return pruned;
}

// P1: 删除 importance ≤ threshold 且从未被 recall 命中(use_count = 0)的低价值记忆。
// 防止大量噪声记忆(临时路径、一次性数据)堆积。
export function pruneLowImportanceMemories(threshold = 2): number {
  bumpEmbeddingGen();
  // 找到 importance 低 + 从未被 recall 的记忆
  const candidates = db.prepare(`
    SELECT m.id FROM memories m
    LEFT JOIN memory_meta meta ON meta.memory_id = m.id
    WHERE COALESCE(m.importance, 5) <= ? 
      AND (meta.use_count IS NULL OR meta.use_count = 0)
  `).all(threshold) as Array<{ id: string }>;
  if (!candidates.length) return 0;
  const hasEmbed = hasTable('memory_embeddings');
  const hasMeta = hasTable('memory_meta');
  const stmtDel = db.prepare('DELETE FROM memories WHERE id=?;');
  const stmtDelEmbed = hasEmbed ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id=?;') : null;
  const stmtDelMeta = hasMeta ? db.prepare('DELETE FROM memory_meta WHERE memory_id=?;') : null;
  let pruned = 0;
  db.transaction(() => {
    for (const c of candidates) {
      stmtDel.run(c.id);
      if (stmtDelEmbed) stmtDelEmbed.run(c.id);
      if (stmtDelMeta) stmtDelMeta.run(c.id);
      pruned++;
    }
  })();
  return pruned;
}

// MARK: 睡眠期固化 —— 晋升/降权的候选查询
// 晋升:importance ≥ 8 且被 recall 命中 ≥ 3 次 → 说明这条事实反复有用,写进常驻 consolidated 块。
// 降权:从未被 recall(use_count=0)、创建超过 30 天、importance > 1 → importance 减 1(加速自然衰减)。
// rule 类记忆永不参与(规则走 strike/热区治理,见 decayMemories 注释)。

export interface ImportanceCandidate {
  id: string;
  content: string;
  importance: number;
  useCount: number;
}

/** 晋升候选:importance 高且被 recall 反复命中。无 memory_meta 表 → 空(没使用记录就谈不上"反复有用")。 */
export function loadPromotionCandidates(minImportance = 8, minUses = 3, limit = 20): ImportanceCandidate[] {
  if (!hasTable('memory_meta')) return [];
  return db.prepare(
    `SELECT mem.id AS id, mem.content AS content,
       COALESCE(mem.importance, 5) AS importance, COALESCE(meta.use_count, 0) AS useCount
     FROM memories mem JOIN memory_meta meta ON meta.memory_id = mem.id
     WHERE (mem.kind IS NULL OR mem.kind != 'rule')
       AND COALESCE(mem.importance, 5) >= ?
       AND COALESCE(meta.use_count, 0) >= ?
     ORDER BY importance DESC, useCount DESC, mem.created_at DESC
     LIMIT ?;`,
  ).all(minImportance, minUses, limit) as ImportanceCandidate[];
}

/** 降权候选:长期存在、从未被召回、importance 仍高于 1。 */
export function loadDemotionCandidates(olderThanSec: number, importanceAbove = 1, limit = 200): Array<{ id: string }> {
  const hasMeta = hasTable('memory_meta');
  const metaJoin = hasMeta ? 'LEFT JOIN memory_meta meta ON meta.memory_id = mem.id' : '';
  const metaCond = hasMeta ? 'AND COALESCE(meta.use_count, 0) = 0' : '';
  return db.prepare(
    `SELECT mem.id AS id FROM memories mem ${metaJoin}
     WHERE (mem.kind IS NULL OR mem.kind != 'rule')
       AND COALESCE(mem.importance, 5) > ?
       AND COALESCE(mem.created_at, 0) < ? ${metaCond}
     ORDER BY mem.created_at ASC
     LIMIT ?;`,
  ).all(importanceAbove, olderThanSec, limit) as Array<{ id: string }>;
}

/** 批量调整 importance(delta 可负),结果夹在 1..10。返回实际改动行数。 */
export function bumpMemoryImportance(ids: string[], delta: number): number {
  if (!ids.length) return 0;
  const stmt = db.prepare('UPDATE memories SET importance = MAX(1, MIN(10, COALESCE(importance, 5) + ?)) WHERE id = ?;');
  let n = 0;
  db.transaction(() => {
    for (const id of ids) n += stmt.run(delta, id).changes;
  })();
  return n;
}

// MARK: conv_refs — 跨会话引用记录 / Cross-conversation references
// 用户用 @conv:xxx 引用另一个会话时,记录引用关系(用于任务图 / 可追溯性)。
export function addConvRef(sourceConv: string | null, refConv: string, refTurnIdx?: number): string {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
  db.prepare('INSERT INTO conv_refs(id, source_conv, ref_conv, ref_turn_idx, created_at) VALUES(?,?,?,?,?);')
    .run(id, sourceConv, refConv, refTurnIdx ?? null, Date.now() / 1000);
  return id;
}

export function loadConvRefs(convId?: string): Array<{ id: string; sourceConv: string | null; refConv: string; refTurnIdx: number | null; createdAt: number }> {
  if (convId === undefined) {
    return (db.prepare('SELECT id, source_conv AS sourceConv, ref_conv AS refConv, ref_turn_idx AS refTurnIdx, created_at AS createdAt FROM conv_refs ORDER BY created_at DESC;').all()) as Array<{ id: string; sourceConv: string | null; refConv: string; refTurnIdx: number | null; createdAt: number }>;
  }
  return (db.prepare('SELECT id, source_conv AS sourceConv, ref_conv AS refConv, ref_turn_idx AS refTurnIdx, created_at AS createdAt FROM conv_refs WHERE source_conv=? OR ref_conv=? ORDER BY created_at DESC;').all(convId, convId)) as Array<{ id: string; sourceConv: string | null; refConv: string; refTurnIdx: number | null; createdAt: number }>;
}

export function deleteConvRef(id: string): void {
  db.prepare('DELETE FROM conv_refs WHERE id=?;').run(id);
}

// MARK: 任务图(Task Graph)— 查询会话间的 DAG 关系
// 一个会话可以:① 分支自另一个会话(branchInfo);② 引用另一个会话(conv_refs);
// ③ 作为 pipeline 的一个 stage;④ 通过 dispatch_agent 派发子任务。
// 这里提供查询会话间关系的函数,renderer 用它画 DAG 图。
export interface TaskGraphNode {
  id: string;
  engine: string;
  cwd: string;
  createdAt: number;
  customTitle: string | null;
  turns: number;
  cost: number;
}

export interface TaskGraphEdge {
  from: string; // 源节点 conv id
  to: string;   // 目标节点 conv id
  type: 'branch' | 'reference' | 'pipeline' | 'dispatch';
  meta?: Record<string, unknown>;
}

export function loadTaskGraph(): { nodes: TaskGraphNode[]; edges: TaskGraphEdge[] } {
  // 节点:所有会话
  const convs = loadConversations();
  const nodes: TaskGraphNode[] = convs.map((c) => ({
    id: c.id,
    engine: c.engine,
    cwd: c.cwd,
    createdAt: c.createdAt,
    customTitle: c.customTitle,
    turns: c.turnCount ?? c.turns.length, // head 模式:SQL 聚合计数,不拉 turns
    cost: c.cost,
  }));
  // 边:分支 + 引用(pipeline/dispatch 从 branchInfo 和 conv_refs 推断)
  const edges: TaskGraphEdge[] = [];
  for (const c of convs) {
    if (c.branchInfo) {
      edges.push({ from: c.branchInfo.sourceConvId, to: c.id, type: 'branch', meta: { turnIdx: c.branchInfo.sourceTurnIdx } });
    }
  }
  const refs = loadConvRefs();
  for (const r of refs) {
    if (r.sourceConv) {
      edges.push({ from: r.sourceConv, to: r.refConv, type: 'reference', meta: { turnIdx: r.refTurnIdx } });
    }
  }
  return { nodes, edges };
}

// MARK: searchEnriched — FTS5 全文搜索 + 关联会话信息
// conv_id 从 history_conv 旁表 O(1) 查(旧数据无映射 → convId null,仅缺"跳会话"链接)。
export function searchEnriched(q: string, limit = 50): Array<{ role: string; content: string; convId: string | null; convTitle: string | null }> {
  const fts = sanitize(q);
  if (!fts) return [];
  const results = db
    .prepare('SELECT rowid, role, content FROM history WHERE history MATCH ? ORDER BY rowid DESC LIMIT ?;')
    .all(fts, limit) as Array<{ rowid: number; role: string; content: string }>;
  const stmtConv = db.prepare('SELECT conv_id FROM history_conv WHERE id=?;');
  const stmtTitle = db.prepare('SELECT engine, cwd, custom_title FROM conversations WHERE id=?;');
  return results.map((r) => {
    let convId: string | null = null;
    let convTitle: string | null = null;
    try {
      convId = (stmtConv.get(r.rowid) as { conv_id: string } | undefined)?.conv_id ?? null;
      if (convId) {
        const meta = stmtTitle.get(convId) as { engine: string; cwd: string; custom_title: string | null } | undefined;
        if (meta?.custom_title) convTitle = meta.custom_title;
      }
    } catch { /* best-effort */ }
    return { role: r.role, content: r.content, convId, convTitle };
  });
}

// MARK: arenaAggregate — 按引擎聚合统计(给 Arena 深度仪表盘用)
// 从 cost_log + conversations + turns 聚合:总成本/总 token/总耗时/工具调用数/会话数。
export function arenaAggregate(): Array<{
  engine: string;
  sessions: number;
  totalCost: number;
  totalTokens: number;
  totalTools: number;
  avgCost: number;
  avgTokens: number;
  avgTools: number;
  avgTurnDurationMs: number;
  costByDay: Array<{ date: string; cost: number }>;
}> {
  // 1. cost_log 聚合
  const costRows = db.prepare('SELECT engine, amount, tokens, ts FROM cost_log ORDER BY ts ASC;').all() as Array<{ engine: string; amount: number; tokens: number; ts: number }>;
  // 2. turns 里的 steps(工具调用)统计 —— 全 SQL 聚合(json_each),不把 160MB data 拉进 JS。
  //    实测 427MB 库:SQL 367ms / 旧 JS 全读+parse 秒级且瞬时 +2×库大小内存。
  const convRows = db.prepare('SELECT id, engine FROM conversations;').all() as Array<{ id: string; engine: string }>;
  const turnStats = new Map(
    (db.prepare(
      `SELECT c.engine AS engine, COUNT(DISTINCT t.id) AS turnCount,
              COUNT(js.value) AS totalTools,
              COALESCE(SUM(COALESCE(json_extract(js.value,'$.durationMs'),0)),0) AS totalDuration
       FROM turns t JOIN conversations c ON c.id=t.conv_id
       LEFT JOIN json_each(COALESCE(json_extract(t.data,'$.steps'),'[]')) js
       GROUP BY c.engine;`,
    ).all() as Array<{ engine: string; turnCount: number; totalTools: number; totalDuration: number }>)
      .map((s) => [s.engine, s]),
  );
  // 按 engine 聚合
  const engines = new Set<string>(['direct', 'claudeCode', 'codex']);
  for (const r of costRows) engines.add(r.engine);
  for (const c of convRows) engines.add(c.engine);
  const result: Array<{
    engine: string; sessions: number; totalCost: number; totalTokens: number;
    totalTools: number; avgCost: number; avgTokens: number; avgTools: number;
    avgTurnDurationMs: number; costByDay: Array<{ date: string; cost: number }>;
  }> = [];
  for (const engine of engines) {
    const sessions = convRows.filter((c) => c.engine === engine).length;
    const costs = costRows.filter((r) => r.engine === engine);
    const totalCost = costs.reduce((s, r) => s + r.amount, 0);
    const totalTokens = costs.reduce((s, r) => s + r.tokens, 0);
    // 工具调用数/耗时:SQL 聚合结果直读
    const st = turnStats.get(engine);
    const totalTools = st?.totalTools ?? 0;
    const totalDuration = st?.totalDuration ?? 0;
    const turnCount = st?.turnCount ?? 0;
    // cost by day (最近 7 天)
    const now = Date.now();
    const dayMs = 86400_000;
    const dayMap = new Map<string, number>();
    for (const r of costs) {
      if (r.ts >= now - 7 * dayMs) {
        const d = new Date(r.ts).toISOString().slice(0, 10);
        dayMap.set(d, (dayMap.get(d) ?? 0) + r.amount);
      }
    }
    const costByDay: Array<{ date: string; cost: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now - i * dayMs).toISOString().slice(0, 10);
      costByDay.push({ date: d, cost: dayMap.get(d) ?? 0 });
    }
    result.push({
      engine, sessions, totalCost, totalTokens, totalTools,
      avgCost: sessions ? totalCost / sessions : 0,
      avgTokens: sessions ? totalTokens / sessions : 0,
      avgTools: sessions ? totalTools / sessions : 0,
      avgTurnDurationMs: turnCount ? totalDuration / turnCount : 0,
      costByDay,
    });
  }
  return result;
}

// ── Jobs(后台 Job 持久化)──
// JobManager 拥有全部写入;store 只做行存取。payload/checkpoint/result 为 JSON 整体列。
// JobManager owns all writes; this section is row storage only.

export interface JobRow {
  id: string;
  convId: string;
  turnId: string | null;
  kind: string;
  status: string;
  title: string;
  payload: string;
  checkpoint: string | null;
  result: string | null;
  error: string | null;
  costUSD: number;
  createdAt: number;
  updatedAt: number;
}

function rowToJob(r: {
  id: string; conv_id: string; turn_id: string | null; kind: string; status: string;
  title: string; payload: string; checkpoint: string | null; result: string | null;
  error: string | null; cost_usd: number | null; created_at: number | null; updated_at: number | null;
}): JobRow {
  return {
    id: r.id, convId: r.conv_id, turnId: r.turn_id, kind: r.kind, status: r.status,
    title: r.title, payload: r.payload, checkpoint: r.checkpoint, result: r.result,
    error: r.error, costUSD: r.cost_usd ?? 0, createdAt: r.created_at ?? 0, updatedAt: r.updated_at ?? 0,
  };
}

export function insertJob(j: JobRow): void {
  stmt(`INSERT INTO jobs(id, conv_id, turn_id, kind, status, title, payload, checkpoint, result, error, cost_usd, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?);`).run(
    j.id, j.convId, j.turnId, j.kind, j.status, j.title, j.payload,
    j.checkpoint, j.result, j.error, j.costUSD, j.createdAt, j.updatedAt);
}

export function updateJobFields(id: string, fields: Partial<Pick<JobRow, 'status' | 'checkpoint' | 'result' | 'error' | 'costUSD'>>): void {
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [Date.now()];
  if (fields.status !== undefined) { sets.push('status = ?'); vals.push(fields.status); }
  if (fields.checkpoint !== undefined) { sets.push('checkpoint = ?'); vals.push(fields.checkpoint); }
  if (fields.result !== undefined) { sets.push('result = ?'); vals.push(fields.result); }
  if (fields.error !== undefined) { sets.push('error = ?'); vals.push(fields.error); }
  if (fields.costUSD !== undefined) { sets.push('cost_usd = ?'); vals.push(fields.costUSD); }
  vals.push(id);
  stmt(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?;`).run(...(vals as never[]));
}

export function getJob(id: string): JobRow | null {
  const r = stmt('SELECT * FROM jobs WHERE id = ?;').get(id) as Parameters<typeof rowToJob>[0] | undefined;
  return r ? rowToJob(r) : null;
}

export function listJobRows(convId?: string, statuses?: string[]): JobRow[] {
  const where: string[] = [];
  const vals: unknown[] = [];
  if (convId) { where.push('conv_id = ?'); vals.push(convId); }
  if (statuses?.length) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); vals.push(...statuses); }
  const sql = `SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200;`;
  const rows = stmt(sql).all(...(vals as never[])) as Array<Parameters<typeof rowToJob>[0]>;
  return rows.map(rowToJob);
}

// 启动 hydrate:崩溃/重启后 running/queued 已无进程持有 → 标 failed(M3 落地后改 paused 可恢复)。
export function failOrphanJobs(reason: string): void {
  stmt("UPDATE jobs SET status='failed', error=?, updated_at=? WHERE status IN ('running','queued');")
    .run(reason, Date.now());
}

/** 启动自愈:收尾「job 已终态、turn 却还挂在 handoffPending」的孤儿交接轮。
 *  handoff turn 的 done 靠 appendJobResult 补,但取消/崩溃/旧版本 bug 会让它永远挂着:
 *  UI 上表现为该轮一直转圈(灰点永不转正),重启也带不走(handoffPending 是持久化字段)。
 *  不做全表 json_extract:先按 jobs 表的 conv_id 收窄(有后台 job 的会话才可能有交接轮),
 *  再只对这些会话 hydrate 逐轮判断。返回修掉的 turn 数。
 *  Startup self-heal: close handoff turns whose job already reached a terminal state. */
export function healOrphanHandoffs(): number {
  const convIds = stmt(
    "SELECT DISTINCT conv_id FROM jobs WHERE status IN ('done','failed','killed') LIMIT 500;",
  ).all() as Array<{ conv_id: string }>;
  const live = new Set(
    (stmt("SELECT DISTINCT conv_id FROM jobs WHERE status IN ('running','queued','paused');").all() as Array<{ conv_id: string }>)
      .map((r) => r.conv_id),
  );
  let healed = 0;
  for (const { conv_id } of convIds) {
    if (live.has(conv_id)) continue; // 还有 job 在跑 → 交接轮可能真的还没回贴,别抢
    for (const t of loadTurns(conv_id)) {
      if (!t.handoffPending) continue;
      t.done = true;
      t.handoffPending = false;
      saveTurn(conv_id, t);
      healed++;
    }
  }
  return healed;
}

export function deleteJobsByConv(convId: string): void {
  stmt('DELETE FROM jobs WHERE conv_id = ?;').run(convId);
}

// ── Intent 账本(2026-11)──
// 只存事实行;判定逻辑(证据闸/预算/能否完成)在 intent-ledger.ts 里,纯函数可测。
export type IntentStatus = 'open' | 'done' | 'dropped';

export interface IntentRow {
  id: string;
  convId: string;
  turnId: string | null;
  title: string;
  contract: string;
  status: IntentStatus;
  budgetUSD: number;
  spentUSD: number;
  /** 可执行完成断言(空 = 只走证据闸)。 */
  assertions: AssertionDsl[];
  createdAt: number;
  updatedAt: number;
}

export interface IntentEvidenceRow {
  id: string;
  intentId: string;
  kind: string;
  ref: string | null;
  ok: boolean;
  detail: string;
  at: number;
}

type RawIntentRow = {
  id: string; conv_id: string; turn_id: string | null; title: string; contract: string;
  status: string; budget_usd: number | null; spent_usd: number | null;
  assertions: string | null;
  created_at: number | null; updated_at: number | null;
};
type RawIntentEvidenceRow = {
  id: string; intent_id: string; kind: string; ref: string | null;
  ok: number; detail: string | null; at: number | null;
};

function rowToIntent(r: RawIntentRow): IntentRow {
  const status = r.status === 'done' || r.status === 'dropped' ? r.status : 'open';
  return {
    id: r.id,
    convId: r.conv_id,
    turnId: r.turn_id,
    title: r.title ?? '',
    contract: r.contract ?? '',
    status,
    budgetUSD: Number(r.budget_usd) || 0,
    spentUSD: Number(r.spent_usd) || 0,
    assertions: parseStoredAssertions(r.assertions),
    createdAt: Number(r.created_at) || 0,
    updatedAt: Number(r.updated_at) || 0,
  };
}

function rowToIntentEvidence(r: RawIntentEvidenceRow): IntentEvidenceRow {
  return {
    id: r.id,
    intentId: r.intent_id,
    kind: r.kind,
    ref: r.ref,
    ok: Number(r.ok) === 1,
    detail: r.detail ?? '',
    at: Number(r.at) || 0,
  };
}

export function createIntent(opts: {
  convId: string;
  turnId?: string | null;
  title: string;
  contract: string;
  budgetUSD?: number;
  assertions?: AssertionDsl[];
}): IntentRow {
  const now = Date.now();
  const id = `int_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const budgetUSD = Math.max(0, Number(opts.budgetUSD) || 0);
  const assertions = opts.assertions ?? [];
  stmt(`INSERT INTO intents(id, conv_id, turn_id, title, contract, status, budget_usd, spent_usd, assertions, created_at, updated_at)
        VALUES(?,?,?,?,?, 'open', ?, 0, ?, ?, ?);`).run(
    id,
    opts.convId,
    opts.turnId ?? null,
    opts.title,
    opts.contract,
    budgetUSD,
    assertions.length ? JSON.stringify(assertions) : null,
    now,
    now,
  );
  return {
    id, convId: opts.convId, turnId: opts.turnId ?? null, title: opts.title, contract: opts.contract,
    status: 'open', budgetUSD, spentUSD: 0, assertions,
    createdAt: now, updatedAt: now,
  };
}

export function getIntent(id: string): IntentRow | null {
  const r = stmt('SELECT * FROM intents WHERE id = ?;').get(id) as RawIntentRow | undefined;
  return r ? rowToIntent(r) : null;
}

/** 该会话最近一个 open 意图(intent_done 不传 id 时的默认识别对象)。 */
export function latestOpenIntent(convId: string): IntentRow | null {
  const r = stmt("SELECT * FROM intents WHERE conv_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1;")
    .get(convId) as RawIntentRow | undefined;
  return r ? rowToIntent(r) : null;
}

export function listIntents(convId: string, opts: { statuses?: IntentStatus[]; limit?: number } = {}): IntentRow[] {
  const where = ['conv_id = ?'];
  const vals: unknown[] = [convId];
  if (opts.statuses?.length) {
    where.push(`status IN (${opts.statuses.map(() => '?').join(',')})`);
    vals.push(...opts.statuses);
  }
  vals.push(Math.max(1, Math.min(200, opts.limit ?? 50)));
  const rows = stmt(`SELECT * FROM intents WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?;`)
    .all(...(vals as never[])) as RawIntentRow[];
  return rows.map(rowToIntent);
}

/** 更新意图字段(status/title/contract/budget/spent/assertions)。 */
export function updateIntent(id: string, fields: Partial<Pick<IntentRow, 'title' | 'contract' | 'status' | 'budgetUSD' | 'spentUSD' | 'assertions'>>): void {
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [Date.now()];
  if (fields.title !== undefined) { sets.push('title = ?'); vals.push(fields.title); }
  if (fields.contract !== undefined) { sets.push('contract = ?'); vals.push(fields.contract); }
  if (fields.status !== undefined) { sets.push('status = ?'); vals.push(fields.status); }
  if (fields.budgetUSD !== undefined) { sets.push('budget_usd = ?'); vals.push(Math.max(0, Number(fields.budgetUSD) || 0)); }
  if (fields.spentUSD !== undefined) { sets.push('spent_usd = ?'); vals.push(Math.max(0, Number(fields.spentUSD) || 0)); }
  if (fields.assertions !== undefined) {
    sets.push('assertions = ?');
    vals.push(fields.assertions.length ? JSON.stringify(fields.assertions) : null);
  }
  vals.push(id);
  stmt(`UPDATE intents SET ${sets.join(', ')} WHERE id = ?;`).run(...(vals as never[]));
}

export function addIntentEvidence(opts: {
  intentId: string;
  kind: string;
  ref?: string | null;
  ok: boolean;
  detail?: string;
  at?: number;
}): IntentEvidenceRow {
  const at = opts.at ?? Date.now();
  const id = `ev_${at.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const detail = opts.detail ?? '';
  stmt('INSERT INTO intent_evidence(id, intent_id, kind, ref, ok, detail, at) VALUES(?,?,?,?,?,?,?);').run(
    id, opts.intentId, opts.kind, opts.ref ?? null, opts.ok ? 1 : 0, detail.slice(0, 500), at,
  );
  return { id, intentId: opts.intentId, kind: opts.kind, ref: opts.ref ?? null, ok: opts.ok, detail, at };
}

export function listIntentEvidence(intentId: string, limit = 100): IntentEvidenceRow[] {
  const rows = stmt('SELECT * FROM intent_evidence WHERE intent_id = ? ORDER BY at ASC LIMIT ?;')
    .all(intentId, Math.max(1, Math.min(1000, limit))) as RawIntentEvidenceRow[];
  return rows.map(rowToIntentEvidence);
}
