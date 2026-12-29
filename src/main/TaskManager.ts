// Conversation manager. Port of Swift TaskManager (engine dispatch + persistence + memory).
// Three engines now (Direct / Claude Code / Codex); each implements the Engine interface.
import fs from 'node:fs';
import type { AgentEvent, ChatMsg, Conversation, ContextMode, EngineKind, Turn } from '../shared/types';
import { applyEvent, newTurn, rid } from '../shared/types';
import { estTokenCount, getTokenCoef } from './AgentLoop';
import { buildMemoryBlock, type BuiltMemoryBlock, type MemorySectionInput } from './memory-budget';
import * as store from './store';
import { getSettings, snapshot } from './settings';
import { drainApprovalWaits } from './approval-timing';
import { runPromptHooks } from './hooks';
import { shouldSuggestTitle, suggestTitleFor, MAX_TITLE_ATTEMPTS } from './title-suggest';
import { exportTurnOtlp } from './otlp';
import { expandTeamSlashCommand } from './team-slash';
import { t } from '../shared/i18n';
import { currentProvider, embed, GLMError, supervisorComplete } from './glm';
import { buildEngines, type Engine, loadRulesBlock, loadContextBlock } from './engines';
import { loadSkillBody } from './skills';
import { distillSkill } from './skill-distill';
import { sweepSkillArchive } from './skill-archive';
import { applyPin } from './pin-history';
import { codingPlan5hPct } from './quota';
import { pushSteer, clearSteer, clearKillHook, triggerKill, pushCorrection, clearCorrection, pullCorrection, peekCorrection, correctionText, enqueueInput, listQueuedInputs, pullQueuedInput, removeQueuedInput, clearQueuedInputs, type QueuedInput } from './steer';
import { CORRECTION_RE, isReask } from './turn-signal';
import { attributeTurnFailure } from './turn-attribution';
import { decideFailureResponse, pushFailureDirective, cooldownTool, clearFailureState } from './failure-policy';
import { runMemorySleep } from './memory-sleep';
import { failureDigest, repeatedFailurePatterns, patternLesson } from './lesson-signal';
import { applyV5UserRejection } from './V5';
import { isAuthGateEnabled, isUnlocked } from './auth';

// P1: 主进程同时驻留 turns 的会话上限(单 conv turns 可达 25MB,8 个 ≈ 最坏 200MB 封顶)
const MAIN_TURNS_LRU_MAX = 8;
// OPT-2: 每轮注入前的 embedding 请求超时上限 —— 超时即降级 FTS/recent-N(不会把首 token 拖到 30s)
const INJECT_EMBED_TIMEOUT_MS = 4000;
// tool/call 事件存证 result 上限(2026-11-06:4000→50000,与 read_file 工具输出上限对齐,
// 使「全文见事件日志」成立;导出回填、FTS 建索引都吃这里)。Event-side result cap.
const EVENT_RESULT_CAP = 50_000;

/**
 * 从截断丢弃的尾部回收 [exit:N] 标记(2026-11-27)。shell 结果以
 * "[exit 0]" / "[exit:N]" 收尾,超限截断会把它丢掉;断言层 parseExitCode
 * 读不到就按 outcome 兜底(截断路径 outcome 常是 ok),真实失败被判通过。
 * 这里把退出码追加到截断注记之后,保住「最后 shell 退出码」这个验收锚点。
 * Recover the trailing [exit:N] marker lost to truncation so downstream
 * assertions keep seeing the real exit code.
 */
function preserveExitMark(fullResult: string): string {
  const m = /\[exit[:\s]\s*(-?\d+)\]\s*$/.exec(fullResult.trimEnd());
  return m ? `\n[exit ${m[1]}]` : '';
}

export interface TaskManagerEmitter {
  emitEvent(convId: string, ev: AgentEvent): void;
  emitConversation(conv: Conversation): void;
  emitRemoved(convId: string): void;
  confirm(cmd: string): Promise<boolean>;
  // ask_user 决策卡回调(main 的 ask 桥);可缺省(feilv/测试环境无 UI)
  ask?(a: { question: string; options: { label: string; description?: string }[]; multiSelect?: boolean; signal?: AbortSignal }): Promise<string>;
  // 任务完成通知钩子:turn 真正结束(done/error)且非用户主动取消时调用。
  // 由 main.ts 实现系统通知(最小化/失焦时才发)。TaskManager 不关心窗口状态。
  notifyDone(conv: Conversation, kind: 'done' | 'error', wasCancelled: boolean): void;
}

// P1-1:一轮结束(turn 完成/失败)后,如开启 OTLP 导出则把该轮事件折成 span 发送;
// 审批等待时长在 confirm() 中逐次记录,这里 drain 进 span 维度。任何失败都不得拖累主流程。
function maybeExportOtlp(convId: string, turnId: string, engine: string): void {
  try {
    if (!getSettings().otlp?.enabled) return;
    const approval = drainApprovalWaits(convId);
    void exportTurnOtlp(convId, turnId, { approval, engine }).catch(() => {});
  } catch { /* 遥测失败静默 */ }
}

export class TaskManager {
  private convs = new Map<string, Conversation>();
  private order: string[] = []; // newest first
  private aborts = new Map<string, AbortController>();
  // P1-3:SessionStart hook 每会话只跑一次(记录已跑过的 convId)
  private hookStarted = new Set<string>();
  // P1-4:自动标题建议已尝试次数(同会话 ≤2 次;手动 rename 后记为上限永不再试)
  private titleAttempts = new Map<string, number>();
  // Goal loop 取消标志:cancel() 设置后,runGoalLoop 的下一轮检查时退出。
  private goalLoopStopped = new Set<string>();
  // Goal loop 存活标志:从 runGoalLoop 进入到退出全程置位(含监工评估窗口)。
  // sendCore 用它判定"消息应走修正队列":监工 await 期间 status 短暂回 'ready',
  // 只看 status 会让用户消息在此窗口走正常 dispatch,与循环下一轮并发跑同一会话
  // (历史交错的根源)。以存活标志为准,不看 status。
  private goalLoopLive = new Set<string>();
  // 上下文估算缓存(estContextTokens):directHistory 引用+长度不变 → 复用上次结果,
  // 避免每秒 UI 轮询对 MB 级历史全量 stringify。会话删除时一并清理。
  private ctxEstCache = new Map<string, { ref: ChatMsg[]; len: number; val: { tokens: number; modelMax: number; pct: number } }>();
  // 追踪每个会话切换前的引擎(用于判断同族切换是否需要清空上下文)。
  private lastEngine: Record<string, EngineKind> = {};
  // P3: done 事件计数器,用于触发周期性 idle reflection(每 5 次 done 触发一次记忆 GC)
  private doneCounter = 0;
  // 归因→策略闭环:每个会话已自动重试上游抖动的次数(done 后清零)
  private transientRetries = new Map<string, number>();
  // 已排期的自动重试定时器(cancel / 删除会话时要能撤掉)
  private pendingRetries = new Map<string, ReturnType<typeof setTimeout>>();
  // 蒸馏技能归档的节流时间戳(判据里有"存活天数",跑得比一天一次还勤没意义)
  private lastSkillArchiveAt = 0;
  // P1: turns LRU —— hydrate 过的会话按最近使用排序,超上限逐出回 head 模式
  private turnsLru: string[] = [];
  private engines: Map<EngineKind, Engine>;

  constructor(private emit: TaskManagerEmitter) {
    this.engines = buildEngines(emit.confirm, emit.ask);
  }

  // 插件引擎热注册(Plugin SDK v3):plugin-reload / install / uninstall / toggle 后
  // 由 main.ts 调用,重建引擎表。运行中的会话不受影响(aborts 持有旧 engine 引用,
  // run 到完为止);新 send 走新表。builtin id 不变,已注册的 plugin: 项增删覆盖。
  // Hot-reregister plugin engines after plugin cache invalidation. In-flight runs
  // keep their old engine reference; new sends dispatch through the fresh table.
  rebuildEngines(): void {
    this.engines = buildEngines(this.emit.confirm, this.emit.ask);
  }

  load(): void {
    for (const c of store.loadConversations()) {
      this.convs.set(c.id, c);
      this.order.push(c.id);
    }
  }

  list(): Conversation[] {
    return this.order.map((id) => this.convs.get(id)!).filter(Boolean);
  }

  get(id: string): Conversation | undefined {
    return this.convs.get(id);
  }

  // 懒加载 hydrate:send 前 turns 必须就位(engine 取 lastTurn.prompt / applyEvent 追加 turn)。
  // Hydrate before send — engines read the last turn and applyEvent appends to it.
  private ensureTurns(id: string): void {
    this.hydrate(id);
  }

  // 公开 hydrate:renderer/IPC 消费点(export、voice、arena-diff)按需拉 turns。
  // P1:hydrate 后跑 LRU 逐出 —— 之前 hydrate 过的 turns 终身驻留主进程,
  // 多会话长会话下内存单调上涨(单 conv turns 可达 25MB)。
  hydrate(id: string): Conversation | undefined {
    const conv = this.convs.get(id);
    if (conv && conv.turnsLoaded === false) {
      conv.turns = store.loadConvTurns(id);
      conv.turnsLoaded = true;
    }
    if (conv) {
      const i = this.turnsLru.indexOf(id);
      if (i >= 0) this.turnsLru.splice(i, 1);
      this.turnsLru.push(id);
      this.evictTurnsLRU(id);
    }
    return conv;
  }

  // LRU 淘汰:超出上限的非 running 会话置回 head 模式(turns=[], turnsLoaded=false),
  // 切回时 get-turns 会重新 hydrate。全 running 时本次不淘汰,下次 hydrate 再试。
  private evictTurnsLRU(keep: string): void {
    for (const id of [...this.turnsLru]) {
      if (this.turnsLru.length <= MAIN_TURNS_LRU_MAX) break;
      if (id === keep) continue;
      const c = this.convs.get(id);
      if (!c || c.turnsLoaded !== true || c.status === 'running') continue;
      this.turnsLru.splice(this.turnsLru.indexOf(id), 1);
      c.turns = [];
      c.turnsLoaded = false;
    }
  }

  newConversation(cwd: string, engine?: EngineKind): Conversation {
    const eng = engine ?? getSettings().defaultEngine ?? 'direct';
    const conv: Conversation = {
      id: rid(),
      engine: eng,
      model: getSettings().model,
      subAgentModel: getSettings().subAgentModel || null,
      cwd,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      customTitle: null,
      directHistory: [],
      engineSessionId: null,
      turns: [],
      status: 'ready',
      statusNote: null,
      cost: 0,
      tokens: 0,
      tokensIn: 0,
      tokensOut: 0,
    };
    store.saveConversation(conv);
    this.convs.set(conv.id, conv);
    this.order.unshift(conv.id);
    this.emit.emitConversation(conv);
    return conv;
  }

  // 从某条 turn 处分叉:复制该 turn 及之前的全部历史到新会话(原会话不动)。
  // 用途:走岔了想回退重试,又不想丢掉前面的上下文。
  // 历史近似:directHistory 只重放 user prompt + assistant answer(工具调用轮次不重放 —
  // 协议各异无法通用还原);对模型来说是"精读版前情提要",足够延续上下文。
  // turn.id 全部重新生成 —— store 的 turns 表按 id upsert,复用旧 id 会把原会话的行偷走。
  forkConversation(sourceId: string, uptoTurnId: string): Conversation | null {
    const src = this.convs.get(sourceId);
    if (!src) return null;
    const idx = src.turns.findIndex((t) => t.id === uptoTurnId);
    if (idx < 0) return null;
    const keep = src.turns.slice(0, idx + 1);
    const conv = this.newConversation(src.cwd, src.engine);
    // 继承源会话的模型相关配置(新会话构造时取的是全局默认,这里覆盖)
    conv.model = src.model;
    conv.subAgentModel = src.subAgentModel;
    if (src.profileId != null) conv.profileId = src.profileId;
    if (src.contextMode) conv.contextMode = src.contextMode;
    if (src.crossProjectMemory != null) conv.crossProjectMemory = src.crossProjectMemory;
    if (src.goal) conv.goal = src.goal;
    // 种子历史:prompt 清掉图片 base64 标记(体积大且重放图片意义不大),answer 保留
    for (const t of keep) {
      if (t.error && !t.answer.trim()) continue; // 失败且无输出的 turn 不进历史
      const prompt = t.prompt.replace(/\x00IMAGES[\s\S]*?\x00/g, '').trimEnd();
      if (!prompt) continue;
      conv.directHistory.push({ role: 'user', content: prompt });
      if (t.answer.trim()) conv.directHistory.push({ role: 'assistant', content: t.answer });
    }
    // 持久化 + 展示:turn 深拷贝换新 id(保护源会话的行),steps 原样保留
    for (const t of keep) {
      const copy: Turn = { ...t, id: rid(), steps: t.steps.map((s) => ({ ...s })) };
      store.saveTurn(conv.id, copy);
      conv.turns.push(copy);
    }
    conv.customTitle = ((src.customTitle ?? keep[0]?.prompt.slice(0, 30) ?? '') + ' ↗').slice(0, 60);
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
    return conv;
  }

  // Switch engine mid-conversation. Clears cross-protocol context (directHistory + CLI session),
  // same as Swift AgentTask.setEngine — a Claude session id is meaningless to Codex, etc.
  // Direct 家族(direct ↔ directV2)共享 directHistory,切换不清空。
  // 跨族切换时:把已有 turns 摘要存入 crossEngineContext,让新引擎首次 run 时注入。
  setEngine(id: string, engine: EngineKind): void {
    const conv = this.convs.get(id);
    if (!conv || conv.engine === engine) return;
    if (!this.engines.has(engine)) return; // 插件关闭 → 引擎未注册 → 拒绝 / unregistered → refuse
    const oldEngine = conv.engine;
    conv.engine = engine;
    // 跨族切换才清空上下文(同族 direct ↔ directV2 保留)
    if (!isDirectFamily(engine) || !isDirectFamily(this.lastEngine[id] ?? engine)) {
      // 生成上下文摘要,让新引擎知道之前做了什么(仅当有实质性对话时)
      this.ensureTurns(id); // 摘要需要读全部 turns
      const validTurns = conv.turns.filter((t) => t.prompt || t.answer);
      if (validTurns.length > 0) {
        conv.crossEngineContext = buildCrossEngineSummary(validTurns, oldEngine);
      }
      conv.directHistory = [];
      conv.engineSessionId = null;
    }
    this.lastEngine[id] = engine;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // Direct engine model is per-conversation — multi-session can each use a different model.
  setModel(id: string, model: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.model = model.trim();
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }
  setSubModel(id: string, model: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.subAgentModel = model.trim() || null;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // 绑定/解绑会话的模型配置档 —— DirectEngine 运行时按 profileId 读取完整配置。
  setConvProfile(id: string, profileId: string | null): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.profileId = profileId;
    // 同步更新 model 显示名(让 header 里看到当前用的模型)
    if (profileId) {
      const profile = getSettings().modelProfiles.find((p) => p.id === profileId);
      if (profile) conv.model = profile.model;
    }
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // 上下文模式切换 —— standard(默认) / hifi(不截断+大预算)。以后可扩展更多模式。
  setContextMode(id: string, mode: ContextMode): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.contextMode = mode;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // 会话级替身画像开关 —— false = 本会话不注入 persona。
  setPersonaEnabled(id: string, enabled: boolean): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.personaEnabled = enabled;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // 会话级 Ralph 自迭代开关 —— true = DirectV5 会话走 Ralph 循环拓扑(验收不过带反馈重进)。
  setLoopRalph(id: string, enabled: boolean): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.loopRalph = enabled;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // 会话级跨项目记忆开关 —— false = 检索/注入只看本会话,防止多任务线串扰。
  setCrossProjectMemory(id: string, enabled: boolean): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.crossProjectMemory = enabled;
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  // P1: 退出前取消所有运行中会话 —— abort 触发各引擎 kill 子进程,防孤儿 CLI 继续计费。
  cancelAll(): void {
    for (const [id, c] of this.convs) {
      if (c.status === 'running') this.cancel(id);
    }
  }

  // ── 后台 Job 结果回贴(JobManager 在 deep job 完成时调用)──
  // 新建一个已完成 turn 承载结果;directHistory 仅在会话空闲时整体采纳
  // (用户在 job 期间发过新消息 → 历史分叉,只贴结果不动历史,避免吞掉后续轮次上下文)。
  appendJobResult(convId: string, opts: { title: string; answer: string; updatedHistory: ChatMsg[] | null; ok: boolean }): void {
    const conv = this.convs.get(convId);
    if (!conv) return; // 会话已删:吞掉(与 applyAndPersist 的迟到事件策略一致)
    this.hydrate(convId);
    // 终局复位(必须最先做):handoff 的 done 事件把 conv.status 特意留在 running(等这条
    // 回贴补终局),修前这里从不翻回 ready → 状态永久卡 running:侧栏一直呼吸、宠物角标
    // 恒为 1(2026-12-17 用户报「一直是有一个任务在执行」)。且复位顺序影响下面的历史合并:
    // 判断写在复位之前,卡住的会话连 job 历史都永远合不进来。
    // Settle the handoff first — nothing ever flipped status back, so it stuck at 'running'
    // forever. Order matters: the history-merge check below reads this status.
    // 有活跃 run 时不抢(会把在跑的轮次标成空闲),无 run 才复位。
    if (!this.aborts.has(conv.id) && conv.status === 'running') {
      conv.status = 'ready';
      conv.updatedAt = Date.now();
    }
    // 收尾 handoff turn(deep→Job 交接的未完 turn):结果已回贴,标记完成防死转圈。
    // ⚠️ 必须收尾【全部】pending 的 handoff,不是一条:并发 deep job 下会话里可能同时挂着
    // 多个 handoffPending turn,修前 `find` 只摘最近一条 → 第二个 job 回贴时把第一条重复
    // 收尾、自己那条永远挂在 pending(2026-12-17 实测:2 个 handoff 全 job done 仍全卡)。
    // Close EVERY pending handoff turn: with concurrent deep jobs a conversation can hold
    // several, and `find` closed the same one twice while the other stayed pending forever.
    for (const x of conv.turns) {
      if (!x.handoffPending) continue;
      x.done = true;
      x.handoffPending = false;
      store.saveTurn(convId, x);
    }
    const turn = newTurn(`[后台 Job] ${opts.title}`);
    turn.answer = opts.answer;
    turn.done = true;
    conv.turns.push(turn);
    store.saveTurn(convId, turn);
    store.appendEvent(convId, turn.id, { type: 'user/message', text: `[后台 Job] ${opts.title}` });
    store.appendEvent(convId, turn.id, opts.ok
      ? { type: 'assistant/message', text: opts.answer.slice(0, 500) }
      : { type: 'turn/error', message: opts.answer.slice(0, 500) });
    if (opts.updatedHistory && conv.status !== 'running') {
      conv.directHistory = opts.updatedHistory;
    } else if (opts.updatedHistory) {
      conv.statusNote = '⚠️ 后台 Job 结果已回贴;会话忙,上下文未合并(下轮对话不含 job 历史)';
    }
    const last = conv.turns[conv.turns.length - 1];
    if (conv.engine === 'direct' || conv.engine === 'directV2' || conv.engine === 'directV3' || conv.engine === 'directV4') {
      conv.ctxTokens = estTokenCount(conv.directHistory);
    }
    void last;
    store.touchConversation(convId);
    this.emit.emitConversation(conv);
    this.emit.notifyDone(conv, opts.ok ? 'done' : 'error', false);
  }

  deleteConversation(id: string): void {
    this.cancel(id);
    store.deleteConversation(id);
    this.convs.delete(id);
    this.lastTouchAt.delete(id); // 节流时间戳随会话销毁,防 Map 泄漏
    this.lastCostSaveAt.delete(id);
    this.order = this.order.filter((x) => x !== id);
    delete this.lastEngine[id]; // P1: 清理引擎记录,防止 key 无限累积
    this.goalLoopStopped.delete(id); // P1: 清理 goal loop 停止标记
    this.hookStarted.delete(id);
    this.titleAttempts.delete(id);
    this.extractionLocks.delete(id); // P1: 清理 extraction lock,防止残留 resolved Promise 堆积
    clearSteer(id); // P1: 清理打断缓冲,防 Map 无限累积
    clearQueuedInputs(id); // P1-2: 排队输入一并清
    clearCorrection(id); // P1: goal 修正队列一并清(防泄漏到同 id 的新会话)
    clearKillHook(id); // P1: kill hook 同步撤(防泄漏到同 id 的新会话)
    clearFailureState(id); // 归因策略:复盘指令与工具冷却随会话销毁
    this.transientRetries.delete(id);
    this.turnsLru = this.turnsLru.filter((x) => x !== id); // P1: LRU 同步移除
    this.ctxEstCache.delete(id); // P1: 估算缓存同步清(防 key 无限累积)
    for (const e of this.engines.values()) e.releaseConv?.(id); // P1: 引擎侧 per-conv 状态(codexStates / V2 fingerprints…)
    this.emit.emitRemoved(id);
  }

  clearConversation(id: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    clearSteer(id); // 清空上下文时打断缓冲一并作废
    clearQueuedInputs(id);
    delete conv.queuedInputs;
    clearKillHook(id); // sessionId 已清,resume 不可能;kill hook 同步作废
    conv.turns = [];
    conv.directHistory = [];
    conv.engineSessionId = null;
    conv.cost = 0;
    conv.tokens = 0;
    conv.tokensIn = 0;
    conv.tokensOut = 0;
    conv.statusNote = null;
    store.deleteTurns(id);
    store.saveDirectHistory(conv);
    store.updateConversationSession(conv);
    this.emit.emitConversation(conv);
  }

  rename(id: string, title: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.customTitle = title.trim() || null;
    conv.suggestedTitle = null;
    // P1-4:用户手动命名后永不再建议;清空标题(恢复默认截断)则允许重新建议
    if (conv.customTitle) this.titleAttempts.set(id, MAX_TITLE_ATTEMPTS);
    else this.titleAttempts.delete(id);
    store.updateConversationMeta(conv);
    this.emit.emitConversation(conv);
  }

  // P1-4:采纳/忽略自动标题建议
  acceptSuggestedTitle(id: string): boolean {
    const conv = this.convs.get(id);
    if (!conv || !conv.suggestedTitle) return false;
    conv.customTitle = conv.suggestedTitle;
    conv.suggestedTitle = null;
    this.titleAttempts.set(id, MAX_TITLE_ATTEMPTS);
    store.updateConversationMeta(conv);
    this.emit.emitConversation(conv);
    return true;
  }

  dismissSuggestedTitle(id: string): boolean {
    const conv = this.convs.get(id);
    if (!conv || !conv.suggestedTitle) return false;
    conv.suggestedTitle = null;
    store.updateConversationMeta(conv);
    this.emit.emitConversation(conv);
    return true;
  }

  /** P1-4:后台生成标题建议(不阻塞、不抛错;不直接改 customTitle) */
  private maybeSuggestTitle(conv: Conversation): void {
    try {
      const attempts = this.titleAttempts.get(conv.id) ?? 0;
      if (conv.suggestedTitle || !shouldSuggestTitle(conv, attempts)) return;
      this.titleAttempts.set(conv.id, attempts + 1);
      const src = { customTitle: conv.customTitle, firstPrompt: conv.firstPrompt, turns: conv.turns.map((t) => ({ prompt: t.prompt, answer: t.answer })) };
      void suggestTitleFor(src).then((title) => {
        if (!title) return;
        const cur = this.convs.get(conv.id);
        if (!cur || cur.customTitle || cur.suggestedTitle) return;
        cur.suggestedTitle = title;
        store.updateConversationMeta(cur);
        this.emit.emitConversation(cur);
      }).catch(() => { /* 失败静默 */ });
    } catch { /* ignore */ }
  }

  /** 置顶/取消置顶(2026-10-30):内存改 + 单列落库 + 广播。 */
  setPinned(id: string, pinned: boolean): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.pinned = pinned;
    conv.pinnedAt = pinned ? Date.now() : undefined;
    store.setConversationPinned(id, pinned);
    this.emit.emitConversation(conv);
  }

  setCwd(id: string, cwd: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.cwd = cwd;
    store.updateConversationCwd(conv);
    this.emit.emitConversation(conv);
  }

  cancel(id: string): void {
    clearSteer(id); // 已 abort,待注入的打断一并清掉
    clearCorrection(id); // 取消 goal 循环时,未消费的修正一并作废(用户语义:全部停)
    clearKillHook(id); // kill hook 同步撤:取消后 triggerKill 不应再杀任何进程
    // 用户点了停止 → 已排期的自动重试也必须撤销(否则停完 2s 又自己跑起来)。
    const pending = this.pendingRetries.get(id);
    if (pending) { clearTimeout(pending); this.pendingRetries.delete(id); }
    const ac = this.aborts.get(id);
    if (ac) {
      ac.abort();
      this.aborts.delete(id);
    }
    this.goalLoopStopped.add(id); // 通知 goal loop 停止
    // 立即撤销 goalLoopLive:否则「停止后秒发新消息」会命中 sendCore 的修正队列分支
    // (goalLoopLive 还在 → pushCorrection),而循环顶检测到 aborted 直接 break,
    // 收尾 finally 的 clearCorrection 把这条修正无声丢掉 —— 用户消息彻底蒸发(实际踩坑:
    // goal 频道停止后发「继续」连发数条全部消失)。撤销后 sendCore 恢复正常 guard,
    // 停止后的消息走正常 dispatch = 新回合,符合"停了,新消息就是新任务"的用户语义。
    // Revoke liveness immediately: a message sent right after Stop would otherwise be
    // parked as a correction and then silently dropped by the loop's exit cleanup.
    this.goalLoopLive.delete(id);
    const conv = this.convs.get(id);
    this.ensureTurns(id); // cancel 要写 lastTurn(done/error 标记),先 hydrate
    if (conv && conv.status === 'running') {
      const turn = conv.turns[conv.turns.length - 1];
      if (turn && !turn.done) {
        turn.done = true;
        const lang = getSettings().lang;
        if (!turn.answer) { turn.error = t(lang, 'tmgr.cancelled'); turn.errorKind = 'cancelled'; }
        else conv.statusNote = t(lang, 'tmgr.stopped');
        // 无正文的纯取消 = turn 无产出的硬终止:上一轮遗留的「📨 steer 已接收 / 已排队」
        // 等过程性 note 不能带进 ready 态 —— cancel 不走 applyAndPersist 的终态清理,
        // 这里必须自己清,否则侧栏 sb-live 行挂旧提示直到下次发送(2026-11-06 排查实锤)。
        // 有正文分支的「已停止」本身就是终态提示,保留。
        if (!turn.answer) conv.statusNote = null;
        // 同 applyAndPersist 的终态覆盖:取消标记必须落 turns 缓存,否则重启后
        // 「已停止 + ⏵ 断点续跑」按钮消失(UI 判据 t.error && t.done,缓存里为空)。
        // errorKind 是 UI 样式判据(cancelled 不给「重试」),事件流补不回,只能靠这里。
        store.saveTurn(conv.id, turn);
      }
      conv.status = 'ready';
      this.emit.emitConversation(conv);
      // P1-2:显式停止后仍按序消费已排队的输入(停止的是当前轮,不是丢弃队列)
      this.scheduleQueuedDispatch(id);
    }
  }

  /**
   * 用户打断(Steer):运行中的会话原地转向。不 abort、不换 turn —— 把文本写进
   * steer 缓冲,Direct 系引擎在下一个循环边界(模型思考轮/计划步骤)注入为 user 消息,
   * 进度零丢失。仅 Direct 系引擎有注入通道;CLI 引擎回退为提示用户先停再发。
   */
  interrupt(id: string, text: string): boolean {
    const conv = this.convs.get(id);
    if (!conv || conv.status !== 'running') return false;
    // CLI 引擎(claudeCode/codex)也支持:软打断 = 写缓冲 + triggerKill 杀子进程,
    // 适配器循环边界 pull steer → --resume 续段。仅要求 engineSessionId 已建立
    // (首轮 init 前无法 resume,退回 false → UI 降级排队)。
    if (!isDirectFamily(conv.engine)) {
      if (!conv.engineSessionId) return false;
      if (!pushSteer(id, text)) return false;
      triggerKill(id); // 真正杀掉子进程,run() 循环才会到达 pull 边界
      conv.statusNote = t(getSettings().lang, 'tmgr.steeredCli');
      this.emit.emitConversation(conv);
      return true;
    }
    if (!pushSteer(id, text)) return false;
    conv.statusNote = t(getSettings().lang, 'tmgr.steered');
    this.emit.emitConversation(conv);
    return true;
  }

  /** P1-2:把队列内容同步到会话对象(渲染层据此画排队 chip,可撤回) */
  private syncQueued(conv: Conversation): void {
    const q = listQueuedInputs(conv.id);
    if (q.length) conv.queuedInputs = q;
    else delete conv.queuedInputs;
  }

  /** P1-2:撤回一条排队输入(queuedId 省略 = 撤回最早一条);返回剩余列表 */
  dequeueInput(id: string, queuedId?: string): QueuedInput[] {
    const conv = this.convs.get(id);
    const list = removeQueuedInput(id, queuedId);
    if (conv) {
      this.syncQueued(conv);
      this.emit.emitConversation(conv);
    }
    return list;
  }

  /** P1-2:回合结束(或显式停止)后,若会话空闲且有排队输入 → 自动开下一轮 */
  private scheduleQueuedDispatch(id: string): void {
    setTimeout(() => {
      try {
        const conv = this.convs.get(id);
        if (!conv || conv.status !== 'ready' || conv.goal || !this.convs.has(id)) return;
        const next = pullQueuedInput(id);
        if (!next) {
          if (conv.queuedInputs) { delete conv.queuedInputs; this.emit.emitConversation(conv); }
          return;
        }
        this.syncQueued(conv);
        conv.statusNote = t(getSettings().lang, 'tmgr.queuedDispatch');
        this.emit.emitConversation(conv);
        void this.sendDetached(id, next.text).catch(() => {});
      } catch { /* 排队调度失败不影响主流程 */ }
    }, 0);
  }

  async send(id: string, text: string): Promise<void> {
    return this.sendCore(id, text, false);
  }

  // 入列即返回版 send:turn push 完就 resolve,不等 engine.run 整轮。
  // 专供 renderer 的 IPC 'send' —— 若等整轮,composer 里的消息要等 AI 答完才被清空
  // (几小时级挂着的假 bug)。飞书/VoiceChat 等「依赖 send 返回时答案已就绪」的
  // 消费方继续用阻塞版 send()。
  // Fire-and-forget variant for the renderer IPC: resolves once the turn is
  // queued. Feishu / VoiceChat rely on the blocking send() semantics instead.
  /** 硬清除会话目标:不走 send/turn 链,任何状态(running/idle)点击立即生效。 */
  clearGoal(id: string): void {
    const conv = this.convs.get(id);
    if (!conv) return;
    conv.goal = null;
    this.cancel(id); // 幂等:内含 goalLoopStopped/clearCorrection/clearSteer,空闲时是 no-op
    store.saveConversation(conv);
    this.emit.emitConversation(conv);
  }

  async sendDetached(id: string, text: string): Promise<void> {
    return this.sendCore(id, text, true);
  }

  private async sendCore(id: string, text: string, detach: boolean): Promise<void> {
    // ── 登录门禁 choke:锁定期间一切派发(cron/企微/飞书/语音/渲染层)在此统一拒绝 ──
    // Auth-gate choke: while locked, EVERY dispatch path (cron, WeCom, Feishu,
    // voice, renderer) is rejected here. cron/wecom/feishu bypass the renderer
    // IPC gate entirely — this is the only point they all funnel through.
    if (isAuthGateEnabled() && !isUnlocked()) {
      throw new Error('kinet:locked');
    }
    const conv = this.convs.get(id);
    if (!conv) return;
    this.ensureTurns(id); // 懒加载:engine 读 lastTurn.prompt,turns 必须先就位
    let prompt = text.trim();
    if (!prompt) return;

    // /goal <text>:设置会话目标。不发给引擎。控制面命令,最先处理 —— 放在修正队列
    // 逻辑之后会被 goalLoopLive 分支当普通文本入队。2026-09-30 上移:纯状态改写零
    // 副作用,goal 循环每轮现读 conv.goal(P1 修过闭包快照),运行中重设天然安全;
    // 修前被 running guard 静默吞掉,过夜任务无法中途改目标。
    // /goal(无参数):清除目标。UI 会收到 conversation 事件后刷新。
    const goalMatchEarly = prompt.match(/^\/goal(?:\s+(.*))?$/i);
    if (goalMatchEarly) {
      const goalText = goalMatchEarly[1]?.trim() || null;
      conv.goal = goalText;
      // 用户显式(重)设目标 = 重新授权 goal 循环:清掉上次 cancel 留下的停止标记。
      // 2026-09-30:runGoalLoop 入口的清标记已收紧为 explicit-only(防 Auto-Loop 接力
      // 抹掉用户停止语义),「重新 /goal」的清标记职责移到这个唯一显式入口。
      // 修前它藏在 runGoalLoop 入口无条件清 —— 连用户刚取消后的 Auto-Loop 误燃都会清。
      if (goalText) {
        this.goalLoopStopped.delete(id);
      } else {
        // 2026-10-19:清除目标 = 连 goal 循环一起停。修前只置 conv.goal=null,循环还挂在
        // goalLoopLive 上继续跑(下轮 prompt 变成 `推进目标: "null"` 空转烧钱),且此后用户
        // 发的每条消息命中下方修正队列分支 —— conv.goal 已 null → 连 park 都不 park,静默
        // return,消息全部蒸发(实踩:「goal 清除后,后面的消息就发送不出去了」)。
        // cancel() 幂等:abort 当前轮 + 立即撤 goalLoopLive + 置 stopped 标记 + 清修正队列;
        // 之后消息恢复正常 dispatch(停了,新消息就是新任务)。停止标记留给下一次显式 /goal 清。
        this.cancel(id);
      }
      store.saveConversation(conv);
      const tg = newTurn(prompt);
      tg.answer = goalText ? `🎯 会话目标已设置: ${goalText}` : '🎯 会话目标已清除';
      tg.done = true;
      conv.turns.push(tg);
      store.appendEvent(conv.id, tg.id, goalText ? { type: 'goal/set', goal: goalText } : { type: 'goal/clear' });
      conv.updatedAt = Date.now();
      store.saveTurn(conv.id, tg);
      this.emit.emitConversation(conv);
      return;
    }
    // 团队进化 6:/team <要求> —— 一键组队。命中则把 prompt 改写成显式团队模式指令
    // (主 agent 先 assemble_team 按领域组队,再按返回 stages 调 workflow_run),继续走正常 dispatch;
    // 用法错误(空要求/未知模板)直接落回执 turn,不分发给引擎。
    {
      const ts = expandTeamSlashCommand(prompt, { cwd: conv.cwd });
      if (ts.handled) {
        if (ts.error) {
          const tg = newTurn(prompt);
          tg.answer = ts.error;
          tg.done = true;
          conv.turns.push(tg);
          conv.updatedAt = Date.now();
          store.saveTurn(conv.id, tg);
          this.emit.emitConversation(conv);
          return;
        }
        prompt = ts.prompt;
      }
    }
    // ── goal 循环运行中:消息 = 方向修正,入队不丢弃 ──
    // 修前:status==='running' 一律静默 return —— goal 模式下循环几乎恒为 running,
    // 用户发的消息无声消失(最痛的坑)。现在:goal 活跃的会话把消息 park 进修正队列,
    // 由 runGoalLoop 在下一轮 dispatch 前消费为最高优先级指令(Worker + 监工都可见)。
    // 判定用 goalLoopLive 而非 status:监工 await 期间 status 短暂回 'ready'(done 事件
    // 所致),只看 status 会让消息在该窗口走正常 dispatch,与循环下一轮并发跑同一会话。
    // 非 goal 会话保持原语义(运行中不可插话,前端本来就不给发)。
    // 2026-10-19:goalLoopLive 在但 goal 已被清(/goal 无参数 → cancel 整循环)→ 不再走
    // 这里。修前静默 return,消息无声蒸发;现在落到下方正常 guard(cancel 已把 status
    // 置 ready,直接开新回合)。goal 循环里允许非 goal 会话的 running guard 兜底。
    if (conv.goal && (this.goalLoopLive.has(id) || conv.status === 'running')) {
      pushCorrection(id, prompt);
      conv.statusNote = '📨 已收到方向修正,将在下一轮执行前生效';
      // 立即落一条可见回执 turn:修前只有 statusNote 过场,composer 已清空而 turns 无回显,
      // 下一轮注入可能隔几分钟且呈「⚡ 用户方向修正」包裹形态 —— 用户体感「消息被吃掉」
      // (2026-10-22 实踩:「好了」park 后 12 分钟才注入,用户以为丢失)。
      // / Persist a visible ack turn immediately: statusNote alone + delayed wrapped
      // injection read as "message eaten" (2026-10-22 real case).
      const ack = newTurn(prompt);
      ack.answer = '📨 已收下,不会丢。当前任务完成后、下一轮执行前注入(最高优先级,Worker 与监工都可见)。';
      ack.done = true;
      conv.turns.push(ack);
      store.appendMessage('user', prompt, conv.id);
      store.saveTurn(conv.id, ack);
      this.emit.emitConversation(conv);
      return;
    }
    if (this.goalLoopLive.has(id) && !conv.goal) {
      // 残留的 liveness 标记(循环退出前的微小窗口)但目标已清 → 用户消息走正常 dispatch,
      // 绝不静默吞掉。防御性分支:正常路径 /goal 清除时会同步 cancel 撤掉 goalLoopLive。
      this.goalLoopLive.delete(id);
    }

    // ── 纠错信号检测(2026-09 纠错闭环 ④ strike 端)──
    // 用户带着不满回来(「你又…」「我说过…」「还是…」「不是让你…」)→ 大概率上一轮违反了
    // 某条规则。用上一轮的 answer 混合匹配:哪个规则的触发词在「纠正话术」和「上次干了什么」
    // 里同时出现,就给哪个规则 strikes+1 进热区。best-effort,不阻塞主链路。
    // 用户是"补充新约束"而非纠正时,提取层会把新约束落成新规则,双通道互补。
    try { this.detectCorrectionAndStrike(prompt, conv); } catch { /* 记忆闭环不阻塞发消息 */ }
    // P0 隐式反馈:同一次话术解析,顺手给「上一轮」记账(仪表失败绝不阻塞发消息)。
    try { this.gradeLastTurn(prompt, conv); } catch { /* 仪表 best-effort */ }

    // Validate cwd up front — a bad path makes the spawn ENOENT and the CLI engines only surface
    // an opaque "未返回结果". Fail fast with a clear message instead.
    if (!isUsableCwd(conv.cwd)) {
      conv.turns.push(newTurn(prompt));
      const turn = conv.turns[conv.turns.length - 1];
      turn.error = t(getSettings().lang, 'tmgr.badCwd', { cwd: conv.cwd || '(空)' });
      turn.done = true;
      store.appendMessage('user', prompt, conv.id);
      store.saveTurn(conv.id, turn);
      this.emit.emitConversation(conv);
      return;
    }

    // Engine must be registered (plugin enabled). Guard here so a stale renderer
    // dropdown can't dispatch into a disabled engine.
    if (!this.engines.has(conv.engine)) {
      this.failTurn(conv, prompt, t(getSettings().lang, 'tmgr.engineDisabled'));
      return;
    }

    // ── 非 goal 会话 running guard:双跑防线(2026-10-14 事故)+ P1-2 排队 ──
    // 同一会话不能并行两个 engine.run(旧轮收尾会误删新轮 AC,停止失效)。
    // P1-2:running 中来新消息不再 cancel 旧轮(丢工具进度),改为入主进程队列;
    // 当前回合结束(done/error/cancel)后按序取出、自动开下一轮。显式停止仍走 cancel。
    if (conv.status === 'running') {
      const item = enqueueInput(conv.id, prompt);
      if (item) {
        this.syncQueued(conv);
        conv.statusNote = t(getSettings().lang, 'tmgr.queued');
        store.touchConversation(conv.id);
        this.emit.emitConversation(conv);
        return;
      }
    }

    store.appendMessage('user', prompt, conv.id);
    conv.turns.push(newTurn(prompt));
    store.appendEvent(conv.id, conv.turns[conv.turns.length - 1].id, { type: 'user/message', text: prompt });
    conv.status = 'running';
    conv.statusNote = null;
    conv.updatedAt = Date.now(); // 用户发消息也算活动,更新时间戳。
    store.touchConversation(conv.id); // 写库,侧栏排序/时间显示依赖 updated_at 列。
    this.emit.emitConversation(conv); // renderer sees the new (empty) turn + running state

    const ac = new AbortController();
    this.aborts.set(id, ac);
    const engine = this.engines.get(conv.engine);
    if (!engine) {
      this.applyAndPersist(conv, id, { type: 'error', message: t(getSettings().lang, 'tmgr.unknownEngine', { engine: conv.engine }) }, prompt, ac.signal);
      this.aborts.delete(id);
      return;
    }

    // Slash skill: a leading /<name> resolves to a skill body (Direct only — Claude/Codex keep
    // their own CLI skill systems). The /name token stays in the prompt (harmless context); the
    // real instruction is the injected body. Unknown names resolve to null → no injection.
    let skillBlock: string | undefined;
    if (isDirectFamily(conv.engine)) {
      const m = prompt.match(/^\/([\w-]+)/);
      if (m) {
        const body = loadSkillBody(m[1]);
        if (body != null) {
          skillBlock = body;
          // 使用计数:显式 /name 是 autoLoadSkills 关闭时技能唯一的入口,
          // 漏记会让淘汰判据把一个天天在用的技能判成"14 天 0 加载"。
          try { store.recordSkillUse(m[1]); } catch { /* 计数 best-effort */ }
          this.emit.emitEvent(id, { type: 'status', text: t(getSettings().lang, 'tmgr.skillLoaded', { name: m[1] }) });
        }
      }
    }

    // ── 跨会话引用:解析 @conv:xxx → 把被引用会话的最后一轮 answer 拼到 prompt 前面 ──
    // 支持多种写法:@conv:abc123 / @session:abc123 / @对话:abc123。
    // 被引用的会话必须存在,否则忽略(不报错,只发个 status 提示)。
    const refRe = /@(?:conv|session|对话):([a-zA-Z0-9_-]{4,})/g;
    const refIds = new Set<string>();
    let refMatch: RegExpExecArray | null;
    while ((refMatch = refRe.exec(prompt)) !== null) {
      refIds.add(refMatch[1]);
    }
    let refBlock = '';
    if (refIds.size > 0) {
      const refContents: string[] = [];
      for (const refId of refIds) {
        const refConv = this.convs.get(refId);
        if (refConv && refConv.turnsLoaded === false) {
          refConv.turns = store.loadConvTurns(refId); // 懒加载:引用频道按需拉全文
          refConv.turnsLoaded = true;
        }
        if (refConv && refConv.turns.length > 0) {
          const lastTurn = refConv.turns[refConv.turns.length - 1];
          const title = refConv.customTitle || refConv.turns[0]?.prompt.slice(0, 30) || refId;
          refContents.push(`### 引用会话: ${title} (${refId.slice(0, 8)})\n\n${lastTurn.answer.slice(0, 3000)}`);
          // 记录引用关系到 conv_refs(用于任务图)
          store.addConvRef(conv.id, refId, refConv.turns.length - 1);
        } else {
          this.emit.emitEvent(id, { type: 'status', text: `@conv:${refId.slice(0, 8)} 未找到,已跳过` });
        }
      }
      if (refContents.length) {
        refBlock = `\n\n# 跨会话引用(以下内容来自其他会话的输出,作为参考)\n${refContents.join('\n\n---\n\n')}\n`;
      }
    }

    // 记录本 turn 在 directHistory 中的起点,供 pinTurn 把锁定映射到消息级 _pinned 保护(见 pin-history.ts)。
    // 在 engine.run 之前设置,这样 persist() 在 done 时 saveTurn 就能带上该字段。
    const currentTurn = conv.turns[conv.turns.length - 1];
    if (isDirectFamily(conv.engine) && currentTurn) currentTurn.histStart = conv.directHistory?.length ?? 0;

    // P1-3 生命周期 hooks:SessionStart(每会话一次)+ UserPromptSubmit(每轮)。
    // deny 直接失败本 turn;输出作为 [hook] 上下文拼进 contextBlock。hook 异常不阻断主流程。
    let hookBlock = '';
    try {
      const hcwd = conv.cwd || '';
      if (!this.hookStarted.has(conv.id)) {
        this.hookStarted.add(conv.id);
        const sr = runPromptHooks('SessionStart', undefined, hcwd, conv.id);
        if (sr.context) hookBlock += `\n\n${sr.context}`;
      }
      const up = runPromptHooks('UserPromptSubmit', prompt, hcwd, conv.id);
      if (up.decision === 'deny') {
        this.failTurn(conv, prompt, `🚫 Hook 拦截: ${up.reason ?? 'UserPromptSubmit denied'}`);
        return;
      }
      if (up.context) hookBlock += `\n\n${up.context}`;
    } catch { /* hooks 失败不阻断发送 */ }

    // 保存 run promise:detach 模式立即返回,阻塞模式在函数尾部 await 它。
    // Keep the run promise: detach resolves early; blocking mode awaits it below.
    const memo = await this.memoryBlock(conv);
    // OPT-1: 注入分节计量进事件流/OTLP(只报长度与 token,不带正文)
    this.applyAndPersist(conv, id, { type: 'context/injected', totalTokens: memo.totalTokens, rawTokens: memo.rawTotalTokens, sections: memo.stats }, prompt, ac.signal);
    const runPromise = engine.run({
      conv,
      memoryBlock: memo.block,
      rulesBlock: loadRulesBlock(conv.cwd),
      contextBlock: loadContextBlock(conv.cwd) + hookBlock,
      skillBlock,
      refBlock,
      signal: ac.signal,
      onEvent: (ev) => this.applyAndPersist(conv, id, ev, prompt, ac.signal),
    }).then(() => {
      // P1: 正常结束也清 V2 checkpoint —— 之前只在异常/下次 send 清,正常完成的会话
      // 中间快照(N 步各存一份越来越大的 history JSON)永久留库。
      if (conv.engine === 'directV2') store.clearV2State(conv.id);
    }).catch((e) => {
      // 引擎抛错 → 确保不会永久卡在 running 状态
      const msg = e instanceof Error ? e.message : String(e);
      this.applyAndPersist(conv, id, { type: 'error', message: msg }, prompt, ac.signal);
      // P0-fix: 引擎异常退出 → 清除 V2 crash recovery checkpoint,防止下次 send 误 resume 旧 plan。
      // crash recovery 只为进程崩溃设计(重启后恢复),同进程内异常不应触发。
      if (conv.engine === 'directV2') store.clearV2State(conv.id);
    }).finally(async () => {
      // 世代校验:整轮收尾只删自己这代 AC。若 maps 里已不是自己(新轮已注册),
      // 说明发生过"停旧开新"—— 误删会让用户之后的停止永远无效(2026-10-14 事故根因)。
      const curAc = this.aborts.get(id);
      if (curAc === ac) this.aborts.delete(id);
      clearSteer(id); // turn 收尾:没被消费的打断清掉,防泄漏到下一个 turn 的上下文
      // 注意:普通 turn 收尾不清 correction —— goal 循环中收到的修正要留给
      // runGoalLoop 轮边界消费;非 goal 会话的修正队列本就不该有内容(见 sendCore)。
      clearKillHook(id); // kill hook 同步撤(turn 已结束, hook 生命周期 = run 生命周期)
      // 整轮结束后的持久化/goal 接力:detach 模式下 renderer 的 invoke 早已返回,
      // 这里是唯一收尾点;阻塞模式下调用方 await 到这里全部做完,语义与旧版一致。
      // Post-turn persistence + goal hand-off: in detach mode this is the only
      // epilogue; in blocking mode the caller's await still covers all of it.
      if (!this.convs.has(id)) return;
      // Direct keeps cross-turn context in directHistory (updated by the engine); persist it.
      if (isDirectFamily(conv.engine)) store.saveDirectHistory(conv);
      // 普通会话也记一笔 cost_log → 成本看板才有数据(pipeline 已自行记录)。
      // 记本轮 turn 的增量(t.costUSD),不是 conv.cost 累计值,否则多轮会重复。
      const lastTurn = conv.turns[conv.turns.length - 1];
      if (lastTurn && lastTurn.costUSD > 0) {
        store.logCost(conv.id, conv.engine, lastTurn.costUSD, (lastTurn.tokensIn ?? 0) + (lastTurn.tokensOut ?? 0), lastTurn.tokensIn ?? 0, lastTurn.tokensOut ?? 0, lastTurn.cacheRead ?? 0, lastTurn.cacheCreation ?? 0);
      }
      this.emit.emitConversation(conv); // final flush

      // ── Goal Auto-Loop:有 goal 且本轮未出错且未标记完成 → 自动发下一轮 ──
      // 取消守卫(2026-09-30):用户刚点过停止(ac 已 abort / stopped 标记在)→ 禁止接力。
      // 修前:cancel 置 ready 后,收尾 finally 照样命中接力(turn.answer 已有部分内容、
      // error 为空)→ 重燃 runGoalLoop → 入口清掉 stopped 标记 → 用户停止语义被破坏。
      if (
        conv.goal && isDirectFamily(conv.engine) && lastTurn && !lastTurn.error && lastTurn.answer &&
        !ac.signal.aborted && !this.goalLoopStopped.has(id)
      ) {
        // 立即恢复 running 状态(applyEvent 的 done 会把它设成 ready,这里夺回)
        conv.status = 'running';
        this.emit.emitConversation(conv);
        await this.runGoalLoop(conv, id, ac, false); // explicit=false:Auto-Loop 接力,非用户显式授权
      }
    });

    // detach=true:turn 已入列、状态已 running → 立即返回,不等 engine.run。
    // 阻塞模式:await 整轮(飞书/VoiceChat 依赖"返回时答案已就绪")。
    if (detach) return;
    await runPromise;
  }

  // Goal 自动循环:每轮结束后检查是否完成,未完成则自动 dispatch 下一轮。
  // 取消机制:用户点 Stop → cancel() → ac.abort() + conv.status='ready' → 循环检测到后退出。
  //
  // v3.5.6 监工模式:goalSupervisorEnabled 且 persona 非空时,每轮 Worker 干完后由 Supervisor
  // (替身画像注入的便宜模型)验收:输出 continue + 下一条具体要求(打回重做/提出新要求),或
  // complete(替身点头才算完)。否则退化为旧模式(Worker 自报 [GOAL_COMPLETE] 即完成)。
  // failover:goalProfileChain 非空时,Worker 报 quota/auth 错 → 按序切下一个 profile 接着跑
  // (network/other 不切,同模型退避重试由 glm 层负责)。过夜保险丝:轮数/小时/成本三重上限。
  private async runGoalLoop(conv: Conversation, id: string, initialAc: AbortController, explicit = true): Promise<void> {
    const S = getSettings();
    const maxIter = Math.max(1, S.goalMaxIterations || 20);
    const startedAt = Date.now();
    const maxMs = (S.goalMaxHours || 0) * 3600_000;
    const maxCost = S.goalMaxCostUSD || 0;
    // P1(2026-09-23):链不再快照进闭包 —— 改为 getFailoverChain() 每轮现读 settings。
    // 修前 const failoverChain = S.goalProfileChain 快照:过夜任务跑到一半用户补配/改链
    // 完全不生效(闭包里还是旧数组),必须重设 goal 才能拿到新链。quota 停机提示也要读它。
    const getFailoverChain = (): string[] => (getSettings().goalProfileChain || []).filter(Boolean);
    if (getFailoverChain().length === 0) {
      // 链为空 = failover 整体失效(两条切换路径守卫恒 false),quota 一到就停机。
      // 静默失效最坑:2026-09-23 实际踩坑 —— 链被清空后 5h 窗口打满,429 三连重试后直接 break,
      // 过夜任务无声死掉。启动即提示,让用户当场发现去补链。
      conv.statusNote = '⚠️ 模型接力链为空:当前模型额度用尽时会直接停机,不会自动切换。建议到 设置 → Goal 监工 配置接力链';
      this.emit.emitConversation(conv);
    }
    const supervisorOn = Boolean(S.goalSupervisorEnabled) && !!S.persona?.trim();
    // 当前生效的 failover 档(相对 chain 的指针;-1 = 会话自己绑的 profile / 主配置)
    let chainIdx = -1;
    let consecutiveNoProgress = 0; // 连续无实质产出轮数(防原地打转,监工模式专用)
    let lastStat = '';

    // 清除上次的取消标记 — 仅限"非用户取消"遗留(见 runGoalLoop 出口注释):
    // 用户 cancel() 的语义是"停掉 goal 循环且不许复活",标记保留到会话删除或重新 /goal。
    // 只有用户显式 /goal(explicit=true,重新授权)才清旧标记;Auto-Loop 接力(explicit=false)
    // 不得清 —— 否则"停止→下一 turn 完成→Auto-Loop 重燃→标记被抹"会让停止形同虚设。
    // Defense in depth:接力路径现已被调用方的取消守卫挡住,这里兜底。
    if (explicit) this.goalLoopStopped.delete(id);
    this.goalLoopLive.add(id); // 存活标志:整个循环期间 sendCore 一律走修正队列
    // 用户取消会 abort 当前 ac,循环检测到后退出(声明在 try 外:finally 收尾也要读)
    let currentAc = initialAc;
    try {
    // P2(goal 域):轮数上限从投影取 —— goal/set 后累计的 user/message 轮数持久在事件流里,
    // 重启不再重置(GOAL_MAX_ITERATIONS 只是单次循环的迭代保护,持久记账以投影为准)。
    const admittedRounds = () => store.projectGoal(conv.id).rounds;

    // 切换 failover 链上的下一个模型。返回 null = 链尽(真停);否则返回新 profile 显示名。
    const nextFailover = (): { name: string } | null => {
      const failoverChain = getFailoverChain();
      const cand = failoverChain.findIndex((_, i) => i > chainIdx);
      if (cand < 0) return null;
      chainIdx = cand;
      const pid = failoverChain[chainIdx];
      const pf = getSettings().modelProfiles.find((p) => p.id === pid);
      if (!pf) return null;
      this.setConvProfile(id, pf.id); // 复用现有绑定逻辑:profileId + model 显示名 + 持久化 + 广播
      return { name: pf.name };
    };

    // Supervisor 验收:把替身画像 + 本轮产出 + git 变化喂给监工模型,要 JSON 裁决。
    // 返回 null = 监工调用失败(降级:按旧模式继续跑,不打断过夜任务)。
    // gitDiffStat:异步 execFile — 此前 execFileSync 同步阻塞主进程(超时 5s),
    // 期间所有窗口流式输出与 IPC 全部冻结。
    const gitDiffStat = async (signal?: AbortSignal): Promise<string> => {
      try {
        const { execFile } = await import('node:child_process');
        return await new Promise<string>((resolve) => {
          execFile('git', ['diff', '--stat', 'HEAD'], { cwd: conv.cwd, encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
            resolve(err ? '' : String(stdout).slice(-2000));
          });
          if (signal) {
            const onAbort = (): void => { signal.removeEventListener('abort', onAbort); resolve(''); };
            signal.addEventListener('abort', onAbort, { once: true });
          }
        });
      } catch { /* 非 git 目录/无变化 —— diffStat 留空即可 */ }
      return '';
    };
    const supervise = async (answer: string, signal: AbortSignal): Promise<{ verdict: 'continue' | 'complete'; requirement: string } | null> => {
      const diffStat = await gitDiffStat(signal);
      const sys = `${S.persona}\n\n---\n你是上面这位用户的「替身监工」。一个 AI Worker 正在替你自主推进目标。你要以这位用户的口味验收产出:挑剔、结果导向、拒绝表面功夫。只输出一个 JSON 对象,不要任何解释:
{"verdict":"continue","requirement":"给 Worker 的下一条具体要求"}
或
{"verdict":"complete","requirement":"一句验收通过的理由"}
verdict 判定:产出没有实质进展、方向跑偏、质量达不到这位用户的标准 → continue 并在 requirement 里给尖锐具体的修改指令(像这位用户平时说话那样简短直接);产出确实达标 → complete。requirement 必须具体可执行,禁止"继续努力"这类空话。
硬性红线(违反即失职):
1. 用户中途发来的实时方向修正优先级最高:若看到「⚠️ 用户实时修正」,你的 requirement 必须围绕它,不得继续旧方向。
2. 禁止要求 Worker 回滚、撤销、删除已完成的工作 —— 除非用户修正里明确要求。已有产出只能在其上叠加、修补或调整方向;删文件/还原改动一律不许出现在 requirement 里。
3. 验收以本轮实际产出和 git 变化为据,不得臆测 Worker 没做过的内容,也不得反复要求已达标的事项。`;
      const user = `目标:「${conv.goal ?? '(已无目标)'}」\n\n本轮 Worker 产出(截断):\n${answer.slice(-3000)}\n\n${diffStat ? `git 变化:\n${diffStat}` : '(无 git 变化)'}`;
      // 用户实时修正:运行中发来的消息 park 在修正队列。必须让监工看到,否则监工
      // 按旧方向出 requirement,与 Worker 收到的修正互相矛盾(修前的真实缺口:
      // ⌘Enter steer 能到 Worker 但监工不可见;普通 send 被 running guard 丢弃)。
      // peek 不消费:同一条还要由轮边界 pullCorrection 注入 Worker。
      const liveCorrection = peekCorrection(id);
      const corrSection = liveCorrection
        ? `\n\n⚠️ 用户刚发来实时方向修正(优先级最高,你的 requirement 必须以它为准,不得再按旧方向要求):\n${liveCorrection}\n`
        : '';
      try {
        // 监工模型:goalSupervisorModel 非空 → 找同名/同 model 字段的 profile 或直接当 model id 用;
        // 空 → 跟随会话当前模型(snapshot(null) = 主配置/会话 profile)。
        let supProfileId: string | null = null;
        if (S.goalSupervisorModel) {
          const pf = S.modelProfiles.find((p) => p.id === S.goalSupervisorModel || p.model === S.goalSupervisorModel);
          supProfileId = pf?.id ?? null;
        }
        const comp = await supervisorComplete(
          [{ role: 'system', content: sys }, { role: 'user', content: user + corrSection }],
          supProfileId, signal,
        );
        const lo = comp.content.indexOf('{');
        const hi = comp.content.lastIndexOf('}');
        if (lo < 0 || hi <= lo) return null;
        const obj = JSON.parse(comp.content.slice(lo, hi + 1)) as { verdict?: string; requirement?: string };
        if (obj.verdict !== 'continue' && obj.verdict !== 'complete') return null;
        return { verdict: obj.verdict, requirement: (obj.requirement || '').trim() };
      } catch {
        return null; // 监工挂了不阻断任务 —— 降级为无监工模式
      }
    };

    for (let iter = 0; iter < maxIter; iter++) {
      // ── 过夜保险丝:时长 / 成本硬顶(轮数上限就是 for 边界)──
      if (maxMs > 0 && Date.now() - startedAt > maxMs) {
        conv.statusNote = `⏰ 已运行 ${((Date.now() - startedAt) / 3600_000).toFixed(1)}h 达到时长上限,goal 循环暂停`;
        this.emit.emitConversation(conv);
        break;
      }
      if (maxCost > 0 && conv.cost > maxCost) {
        conv.statusNote = `💰 累计 $${conv.cost.toFixed(2)} 达到成本上限,goal 循环暂停`;
        this.emit.emitConversation(conv);
        break;
      }

      // 检查上一轮的结果
      const lastTurn = conv.turns[conv.turns.length - 1];
      if (!lastTurn) break;

      // ── 主动 failover:Coding Plan 5h 窗口用满 → 报错前先切链上下一个 profile。
      // 设置页 Goal 面板可开关(goalFailover5hEnabled,默认开)+ 阈值(goalFailover5hPct,
      // 默认 100 = 用满才切)。被动路径(下面的 quota 错切换)保留 —— 非订阅制限流仍靠它。
      // 查询结果在 quota.ts 内缓存 60s,goal 循环每轮一次也不会打爆端点。链尽或非 Coding Plan 不动。
      if (!lastTurn.error && S.goalFailover5hEnabled !== false && chainIdx < getFailoverChain().length - 1) {
        const curProfileId = chainIdx >= 0 ? getFailoverChain()[chainIdx] : conv.profileId ?? null;
        const pct = await codingPlan5hPct(curProfileId);
        const threshold = Number(S.goalFailover5hPct) > 0 ? Number(S.goalFailover5hPct) : 100;
        if (pct != null && pct >= threshold) {
          const nx = nextFailover();
          if (nx) {
            store.appendEvent(conv.id, lastTurn.id, { type: 'goal/failover', from: `5h window ${pct}%`, to: nx.name, reason: 'quota-proactive' });
            conv.statusNote = `⚡ 当前 API 5h 用量窗口已满(${pct}%)→ 主动切换到 ${nx.name} 继续`;
            this.emit.emitConversation(conv);
          }
        }
      }

      // ── failover:上一轮报 quota/auth 错 → 换链上下一个模型接着跑。
      // v3.5.6 修复:必须排在 answer 检查之前 —— 出错轮 answer 恒空,原写法 failover
      // 是死代码,429 直接 break 停机。出错轮无产出,跳过完成判定/监工验收,
      // 构造重试 prompt 直接落到本轮 dispatch(底部统一推新 turn,不会原地重试同一轮)。
      let failoverRetry = '';
      if (lastTurn.error) {
        const cls = GLMError.classify(lastTurn.error);
        // network 也切:首字节超时/挂起是端点打满/无量的典型表现(5h 窗口打满常以超时
        // 而非 429 呈现),停机干等重置不如切链。链尽仍真停。
        if ((cls === 'quota' || cls === 'auth' || cls === 'network') && chainIdx < getFailoverChain().length - 1) {
          const nx = nextFailover();
          if (nx) {
            const why = cls === 'quota' ? '额度耗尽' : cls === 'auth' ? '鉴权失败' : '网络/超时';
            store.appendEvent(conv.id, lastTurn.id, { type: 'goal/failover', from: (lastTurn.error || '').slice(0, 120), to: nx.name, reason: cls });
            conv.statusNote = `⚡ 模型 ${why} → 切换到 ${nx.name} 继续`;
            this.emit.emitConversation(conv);
            failoverRetry = `⚠️ 上一模型不可用(${why}),已切换到「${nx.name}」。继续推进目标:「${conv.goal ?? '(已无目标)'}」。从中断处接着做,不要重做已完成的部分。`;
          }
        }
        if (!failoverRetry) {
          // 链尽/链空/不可切换类的真停,把「为什么没切」说透(静默 break 最坑:过夜任务无声死掉,
          // 用户只看到不动了 —— 2026-09-23 实际踩坑:链被清空后 5h 窗口打满直接 break,无任何提示)。
          const why = cls === 'quota' ? '额度耗尽' : cls === 'auth' ? '鉴权失败' : cls === 'network' ? '网络/超时' : '不可恢复错误';
          const chainEmpty = getFailoverChain().length === 0;
          conv.statusNote = chainEmpty
            ? `⛔ ${why},模型接力链未配置 → goal 循环停机。到 设置 → Goal 监工 配置接力链后可继续`
            : `⛔ ${why},且接力链已用尽 → goal 循环停机`;
          this.emit.emitConversation(conv);
          break;
        }
      }

      // 模型输出 [GOAL_COMPLETE] → 目标完成,停止循环(failover 重试轮无产出,跳过)
      if (!failoverRetry) {
        if (!lastTurn.answer) break; // 正常轮无产出(被取消等)→ 停
        if (lastTurn.answer.includes('[GOAL_COMPLETE]')) {
          // 去掉标记文本,给用户一个干净的结尾
          lastTurn.answer = lastTurn.answer.replace(/\s*\[GOAL_COMPLETE\]\s*/g, '').trim();
          store.saveTurn(conv.id, lastTurn);
          conv.statusNote = '✅ 目标已完成';
          // goal/complete 持久存证:目标完成不再是进程内一次性状态,重启后仍可查。
          store.appendEvent(conv.id, lastTurn.id, { type: 'goal/complete', rounds: admittedRounds() });
          this.emit.emitConversation(conv);
          break;
        }
      }

      // ── Supervisor 验收(监工模式):替身点头才算完,continue 则 requirement 当下一轮驱动 ──
      let nextPrompt = failoverRetry; // failover 重试轮:跳过监工验收(无产出可验),直接推重试
      if (!nextPrompt && supervisorOn) {
        const verdict = await supervise(lastTurn.answer, currentAc.signal);
        if (verdict) {
          const turn = conv.turns[conv.turns.length - 1];
          store.appendEvent(conv.id, turn.id, { type: 'goal/supervisor', verdict: verdict.verdict, requirement: verdict.requirement });
          if (verdict.verdict === 'complete') {
            conv.statusNote = `✅ 替身验收通过:${verdict.requirement}`;
            store.appendEvent(conv.id, turn.id, { type: 'goal/complete', rounds: admittedRounds() });
            this.emit.emitConversation(conv);
            break;
          }
          nextPrompt = verdict.requirement;
          // 防原地打转:监工连续 5 轮都要求返工且 git 无新变化 → 停下来等人
          const stat = await gitDiffStat(currentAc.signal);
          if (stat === lastStat) consecutiveNoProgress++; else consecutiveNoProgress = 0;
          lastStat = stat;
          if (consecutiveNoProgress >= 5) {
            conv.statusNote = '🌀 连续 5 轮无实质进展,goal 循环暂停(替身的要求可能超出单轮能力,请人工介入)';
            this.emit.emitConversation(conv);
            break;
          }
        }
      }
      // 目标在中途被清(/goal 无参数会 cancel 整个循环)→ 兜底防御:不再生成
      // `推进目标: "null"` 的空转 prompt(修前真实路径:清 goal 后循环残留一轮,
      // 下轮 prompt 字面拼出 null 继续烧钱)。
      if (!conv.goal) break;
      if (!nextPrompt) nextPrompt = `继续推进目标:「${conv.goal}」。执行下一步。注意:只在其上继续推进,不要重做或回滚已完成的工作。`;

      // ── 预算分级降级(paperclip 式治理,P1 2026-10)──
      // 硬顶 100% = 暂停(上面 maxCost/maxMs 分支)太粗:过夜任务往往死在前一晚最后几轮。
      // 分级:≥80% 预警(注入收敛指令,让模型收尾而不是开新坑)/ ≥95% 强制收尾。
      // conv.cost 由 AgentLoop cost 事件累计(含 cache 折价),与 maxCost 同一口径。
      if (maxCost > 0 && conv.cost > 0) {
        const pct = conv.cost / maxCost;
        if (pct >= 0.95) {
          nextPrompt = `💰⚠️ 预算告急:已消耗 $${conv.cost.toFixed(2)} / 上限 $${maxCost.toFixed(2)}(${(pct * 100).toFixed(0)}%)。` +
            `立即收尾:不要再开启新的子任务/新文件/新实验,把当前已完成的部分整理成结论与交付物,说明哪些做了哪些没做,然后结束本轮。目标:「${conv.goal}」`;
        } else if (pct >= 0.8) {
          nextPrompt += `\n\n💰 预算提示:本轮预算已用 ${(pct * 100).toFixed(0)}%($${conv.cost.toFixed(2)} / $${maxCost.toFixed(2)})。` +
            `优先完成最有价值的剩余工作,避免大规模重写或探索性展开;下轮若达 95% 将要求强制收尾。`;
        }
      } else if (maxMs > 0 && Date.now() - startedAt > maxMs * 0.8) {
        // 时长同款分级(成本未配 maxCost 时时长是唯一信号)
        const tp = (Date.now() - startedAt) / maxMs;
        if (tp >= 0.95) {
          nextPrompt = `⏰⚠️ 时间告急:已运行 ${((Date.now() - startedAt) / 3600_000).toFixed(1)}h / 上限 ${(maxMs / 3600_000).toFixed(1)}h。立即收尾整理结论,不再开新工作。目标:「${conv.goal}」`;
        } else {
          nextPrompt += `\n\n⏰ 时间提示:运行预算已用 ${(tp * 100).toFixed(0)}%,收拢范围优先收尾。`;
        }
      }

      // ── 用户方向修正(最高优先级):覆盖监工 requirement / 默认推进语 ──
      // sendCore 在 running 时把用户消息 park 进修正队列,这里在下一轮 dispatch 前
      // 消费:直接替换 nextPrompt(不是拼接 —— 用户说了"别搞 X 了改做 Y",旧指令
      // 拼在后面只会稀释优先级)。监工那边在 supervise() 里通过 peekCorrection
      // 看到同一条,验收也会顺新方向,两条线不再互相矛盾。
      const userCorrection = pullCorrection(id);
      if (userCorrection) {
        nextPrompt = correctionText(userCorrection);
        conv.statusNote = '📨 已注入你的方向修正,本轮生效';
        this.emit.emitConversation(conv);
      }

      // 用户取消(cancel 会 abort + 设 goalLoopStopped)或会话被删除 → 停止
      if (currentAc.signal.aborted || this.goalLoopStopped.has(id) || !this.convs.has(id)) break;

      store.appendMessage('user', nextPrompt, conv.id);
      conv.turns.push(newTurn(nextPrompt));
      store.appendEvent(conv.id, conv.turns[conv.turns.length - 1].id, { type: 'user/message', text: nextPrompt });
      conv.status = 'running';
      this.emit.emitConversation(conv);

      const ac = new AbortController();
      this.aborts.set(id, ac);
      currentAc = ac;
      const engine = this.engines.get(conv.engine);
      if (!engine) break;

      // goal 循环的自动轮同样记录 histStart(pin 保护需要)
      const loopTurn = conv.turns[conv.turns.length - 1];
      if (isDirectFamily(conv.engine) && loopTurn) loopTurn.histStart = conv.directHistory?.length ?? 0;

      const memoGoal = await this.memoryBlock(conv);
      this.applyAndPersist(conv, id, { type: 'context/injected', totalTokens: memoGoal.totalTokens, rawTokens: memoGoal.rawTotalTokens, sections: memoGoal.stats }, nextPrompt, ac.signal);
      await engine.run({
        conv,
        memoryBlock: memoGoal.block,
        rulesBlock: loadRulesBlock(conv.cwd),
        contextBlock: loadContextBlock(conv.cwd),
        signal: ac.signal,
        onEvent: (ev) => this.applyAndPersist(conv, id, ev, nextPrompt, ac.signal),
      }).then(() => {
        // P1: 同 send 路径,正常结束清 V2 checkpoint。
        if (conv.engine === 'directV2') store.clearV2State(conv.id);
      }).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        this.applyAndPersist(conv, id, { type: 'error', message: msg }, nextPrompt, ac.signal);
        // P0-fix: 同上,清除 V2 checkpoint 防误 resume。
        if (conv.engine === 'directV2') store.clearV2State(conv.id);
      }).finally(() => {
        this.aborts.delete(id);
        clearSteer(id); // goal loop 每轮收尾:同上,清残留打断
        // 注意:这里【不许】clearCorrection —— finally 挂在 await 的 runPromise 上,先于
        // runGoalLoop 轮边界的 pullCorrection 执行;用户轮中发的方向修正会在这里被误清,
        // 监工 peek 不到、Worker 下一轮也收不到 → 监工按旧目标出 requirement,Worker 瞎跑
        // (2026-10-19 实踩:用户中途插入新任务,goal 循环无视并把做好的工作回滚)。
        // 残留清理由循环退出的 finally(下方统一收尾)负责,轮与轮之间修正必须存活。
        clearKillHook(id); // goal loop 同步撤 hook
      });

      if (!this.convs.has(id)) break;
      store.saveDirectHistory(conv);
      // 记本轮 cost → 成本看板
      const goalTurn = conv.turns[conv.turns.length - 1];
      if (goalTurn && goalTurn.costUSD > 0) {
        store.logCost(conv.id, conv.engine, goalTurn.costUSD, (goalTurn.tokensIn ?? 0) + (goalTurn.tokensOut ?? 0), goalTurn.tokensIn ?? 0, goalTurn.tokensOut ?? 0, goalTurn.cacheRead ?? 0, goalTurn.cacheCreation ?? 0);
      }
      // 出错不在循环尾 break —— 回到循环头由 failover 逻辑判定是否换模型续跑
    }
    // P2(goal 域):循环走完 iter 上限仍未完成 → goal/limit 持久存证(投影轮数)。
    // 区分:用户取消/出错/会话删除/保险丝触发不记 limit,只有"轮数用尽还没完成"才算。
    if (conv.goal && !conv.turns[conv.turns.length - 1]?.error) {
      const proj = store.projectGoal(conv.id);
      if (proj.phase === 'active' && proj.rounds >= maxIter) {
        const lastTurn = conv.turns[conv.turns.length - 1];
        if (lastTurn) store.appendEvent(conv.id, lastTurn.id, { type: 'goal/limit', rounds: proj.rounds });
        conv.statusNote = `⚠️ 已推进 ${proj.rounds} 轮未达目标,自动循环暂停(可 /goal 重设或继续对话)`;
        this.emit.emitConversation(conv);
      }
    }
    } finally {
      this.goalLoopLive.delete(id); // 存活标志随循环退出撤销(sendCore 恢复正常 guard)
      // 循环退出时未消费的修正已无处可去(没有"下一轮"了)→ 清掉,防泄漏到未来轮次
      clearCorrection(id);
      // 循环结束 → 确保状态恢复 + 清理标记。
      // 只在"非用户取消"路径清标记:cancel() 设置的 goalLoopStopped 若在这里被删,
      // 下一次普通 send 会把标记当不存在 → goal 循环复活,违背用户停止语义。
      // (用户取消遗留的标记由 runGoalLoop 入口在用户显式重新 /goal 时才清。)
      if (!currentAc.signal.aborted && !this.goalLoopStopped.has(id)) {
        // 正常完结(无取消) → 清理(防御:正常路径标记本就不在)
        this.goalLoopStopped.delete(id);
      } else if (!this.goalLoopStopped.has(id)) {
        this.goalLoopStopped.delete(id); // abort 但非 cancel(如会话删除已另清)→ 也清
      }
      if (this.convs.has(id) && conv.status === 'running') {
        conv.status = 'ready';
        this.emit.emitConversation(conv);
      }
    }
  }

  // 归因→策略:上游抖动的有限自动重试。延迟后重发同一 prompt,
  // 但只在新 turn 仍是最新轮、会话空闲时执行 —— 用户中途发消息或手动停止即让重试失效。
  private scheduleTransientRetry(conv: Conversation, turnId: string, prompt: string, delayMs: number, attempt: number): void {
    this.transientRetries.set(conv.id, attempt);
    this.emit.emitEvent(conv.id, { type: 'status', text: `↻ 上游抖动,${Math.round(delayMs / 1000)}s 后自动重试(第 ${attempt} 次)` });
    const prev = this.pendingRetries.get(conv.id);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.pendingRetries.delete(conv.id);
      const c = this.convs.get(conv.id);
      if (!c || c.status === 'running') return;
      const last = c.turns[c.turns.length - 1];
      if (!last || last.id !== turnId) return; // 用户已发新消息 / 会话已推进
      this.send(conv.id, prompt).catch(() => { /* 重试失败由下一轮 error 路径继续归因 */ });
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.pendingRetries.set(conv.id, timer);
  }

  // Push a turn that immediately ends in an error (used when we bail before running an engine).
  private failTurn(conv: Conversation, prompt: string, message: string): void {
    conv.turns.push(newTurn(prompt));
    const t = conv.turns[conv.turns.length - 1];
    t.error = message;
    t.done = true;
    store.appendMessage('user', prompt, conv.id);
    store.appendEvent(conv.id, t.id, { type: 'user/message', text: prompt });
    store.appendEvent(conv.id, t.id, { type: 'turn/error', message });
    store.saveTurn(conv.id, t);
    this.emit.emitConversation(conv);
  }

  // Apply event to the live conv, stream to renderer, persist durable state, kick off memory extraction.
  // 2026-09 修复(删除复活竞态):deleteConversation 里 cancel(id) 只发 abort 信号,被中止引擎的
  // done/收尾事件随后异步到达 — 修前不检查会话已删,把已删除的会话重新广播给 renderer
  // (isNew=true → 加回 order)并写孤儿 turn → 已删会话"复活",反复增删侧栏越来越乱。
  private applyAndPersist(conv: Conversation, id: string, ev: AgentEvent, prompt: string, signal: AbortSignal): void {
    if (!this.convs.has(id)) { /* 已删除的会话:吞掉所有迟到事件,不广播不落库 */ return; }
    applyEvent(conv, ev);
    // 终态快照(error/done)必须在 persist 之前写进 turn 并落库。
    // 修 2026-10-20 事故:error 事件原先只 appendEvent(conv.id,t.id,{type:'turn/error'})、
    // turns.data 缓存里 error/done 全空 —— 重启时 loadTurns「缓存可解析即原样用」,
    // 事件流那份正确的重建版被丢弃 → 失败频道重开后既无失败态也无 ⏵ 继续按钮(UI 判据是 t.error && t.done)。
    // 缓存与事件流不一致时,终态字段一律以本次运行为准覆盖进缓存。
    const lt = conv.turns[conv.turns.length - 1];
    if (lt && ev.type === 'error') {
      lt.error = ev.message;
      lt.errorKind = ev.kind; // 与 applyEvent 同口径:UI 据此选样式 + 是否给「重试」
      lt.done = true;
      store.saveTurn(conv.id, lt);
    }
    this.emit.emitEvent(id, ev);
    this.persist(conv, ev);
    // P1-2:终态(非 abort、非 deep handoff)→ 稍后自动消费排队输入(此时 applyEvent 已把 status 置 ready)
    if ((ev.type === 'done' || ev.type === 'error') && !signal.aborted && !(ev.type === 'done' && ev.handoff === true)) {
      this.scheduleQueuedDispatch(id);
      // P1-3:TurnEnd hook(异步兜底:失败只记录不阻断)
      try { setTimeout(() => { try { runPromptHooks('TurnEnd', undefined, conv.cwd, id); } catch { /* ignore */ } }, 0); } catch { /* ignore */ }
    }
    // 任务完成通知:done/error 都是 turn 终态。用户 cancel 不通知(cancel() 自己不走路径,
    // 但 abort 可能引发 engine 内部 error 事件 → 用 signal.aborted 区分)。
    if (ev.type === 'done' || ev.type === 'error') {
      // 终态清过时 statusNote:steer/排队提示(「⚡ 已插入用户打断」等)是过程性信息,
      // turn 结束后仍挂着会误导用户以为下一轮还带旧提示(2026-11-03 排查发现)。
      // Goal 循环的暂停类 note(时长/成本上限)不在 engine done 路径,不受影响。
      if (conv.statusNote) conv.statusNote = null;
      // 上下文占用估算(Direct 系才有 directHistory;CLI 引擎的上下文在其进程内,估不了)
      if (conv.engine === 'direct' || conv.engine === 'directV2' || conv.engine === 'directV3' || conv.engine === 'directV4') {
        conv.ctxTokens = estTokenCount(conv.directHistory);
      }
      this.emit.notifyDone(conv, ev.type === 'done' ? 'done' : 'error', signal.aborted);
      // P1-4:首轮/每 6 轮 done 后后台生成标题建议(失败静默,不阻塞)
      if (ev.type === 'done' && !signal.aborted) this.maybeSuggestTitle(conv);
      // P0 隐式反馈的硬信号:引擎报错 / 用户点停止 = 用户没拿到结果,这轮就是否定。
      // 与下一轮话术信号(gradeLastTurn)互不排斥,同 turn 取更负的 rating、tags 合并。
      {
        const cur = conv.turns[conv.turns.length - 1];
        const tags: string[] = [];
        if (ev.type === 'error') tags.push('error');
        if (signal.aborted) tags.push('aborted');
        if (cur && tags.length) {
          // P2 失败归因:把"这轮被否"细分到工具/规划/模型/上下文/上游,报告侧才能定向排查。
          // 归因是纯函数,不会抛;包一层 try 只为不污染终态路径。
          let attrTags: string[] = [];
          try {
            const attribution = attributeTurnFailure({
              errorKind: cur.errorKind,
              errorMsg: cur.error ?? (ev.type === 'error' ? ev.message : null),
              steps: cur.steps,
              aborted: signal.aborted,
            });
            attrTags = attribution.tags;
            tags.push(...attribution.tags);
          } catch { /* 归因失败不影响记账 */ }
          try { store.recordTurnFeedback(cur.id, -1, tags); } catch { /* 仪表 best-effort */ }
          // P2 闭环:归因 → 下一轮动作。只应对"引擎报错且非用户取消"的轮次:
          // 用户主动停不是失败;交付后被否(unmet)也先不自动改策略。
          if (ev.type === 'error' && !signal.aborted) {
            try {
              const decision = decideFailureResponse({
                tags: attrTags,
                steps: cur.steps,
                errorMsg: cur.error ?? ev.message,
                transientAttempt: this.transientRetries.get(id) ?? 0,
              });
              if (decision.directive) pushFailureDirective(id, decision.directive);
              if (decision.cooldown) cooldownTool(id, decision.cooldown.tool, decision.cooldown.ttlMs);
              if (decision.retry) this.scheduleTransientRetry(conv, cur.id, prompt, decision.retry.delayMs, decision.retry.attempt);
            } catch { /* 策略失败不影响主流程 */ }
          }
        }
      }
      if (ev.type === 'done') this.transientRetries.delete(id);
    }
    const t = conv.turns[conv.turns.length - 1];
    if (ev.type === 'done' && t?.answer) {
      this.extractMemories(t, prompt, conv.id, signal).catch(() => {});
      // P2: 异步提取会话摘要(episodic memory),不阻塞主流程
      this.extractEpisodicMemory(conv, signal).catch(() => {});
      // P0-2: 技能自沉淀 —— 异步判定+蒸馏成功任务为可复用 skill,失败静默(best-effort)
      // signal.aborted 的 done 必须排除:用户点停止后不少引擎仍会补发一个 done(带已有 output),
      // 这种"被判停的轮次"照蒸不误会直接产出坏技能 —— 函数注释早写了"canceled 不蒸馏",
      // 但实现只判 ev.type==='done',那半句从未生效。与 turn_feedback 的 aborted 硬信号同口径。
      if (!signal.aborted) this.maybeDistillSkill(conv, prompt, t, signal).catch(() => {});
      // 淘汰:把失效的蒸馏技能移进 .archive/(不删,可恢复)。节流 6h,默认开、可关。
      this.maybeArchiveSkills(conv);
      // P3: 异步执行记忆 GC(idle reflection),每 5 次 done 触发一次
      this.doneCounter++;
      if (this.doneCounter % 5 === 0) {
        this.runIdleReflection(false).catch(() => {});
      }
    }
  }

  // ── 写节流(2026-10-20 卡死事故)──
  // 流式期间 persist 每秒收几十个事件:此前每个事件都同步 touch + 每个 cost 全量
  // saveTurn(MB 级 turn JSON stringify 重写)→ 2.1GB 库上 O(n²) 写放大,主进程
  // event loop 被同步 SQLite 堵几十秒(看门狗样本:renderer 心跳停摆栈停在
  // sqlite3_step→pread),所有 IPC(含「取消 goal」按钮)排队超时 = 界面卡死。
  // 两个节流阀:touch 3s 一次(侧栏排序不需要秒级精度);cost 的 saveTurn 5s 一次
  // (turn/meta 事件流已全量存证,重启后 loadTurns 从事件流重建,不丢账)。
  // ── Write throttling (2026-10-20 freeze incident). Streaming emits dozens of
  // events/sec; each triggered a sync touch, each cost a full MB-level saveTurn —
  // O(n²) write amplification on a 2.1GB DB blocked the main event loop for tens of
  // seconds. Throttle: touch ≥3s, cost saveTurn ≥5s (turn/meta events remain the
  // durable record; loadTurns rebuilds from the event stream after a crash).
  private lastTouchAt = new Map<string, number>();
  private lastCostSaveAt = new Map<string, number>();

  private persist(conv: Conversation, ev: AgentEvent): void {
    const t = conv.turns[conv.turns.length - 1];
    if (!t) return;
    conv.updatedAt = Date.now(); // 更新最后活动时间,侧栏排序和时间显示用。
    const now = Date.now();
    const lastTouch = this.lastTouchAt.get(conv.id) ?? 0;
    if (now - lastTouch >= 3_000) {
      this.lastTouchAt.set(conv.id, now);
      store.touchConversation(conv.id); // 同步写库(节流后),updated_at 持久化兜底。
    }
    switch (ev.type) {
      case 'sessionStarted':
        store.updateConversationSession(conv); // claude/codex session id → next turn --resume
        if (conv.engineSessionId) {
          store.appendEvent(conv.id, t.id, { type: 'session/started', engine: conv.engine, sessionId: conv.engineSessionId });
        }
        break;
      case 'status':
        // 路由决策/退化原因等 status 只发 UI 不落库 → DB 黑盒,排查靠猜(2026-10-13 事故)。
        // 落一条轻量事件,考古面板可回放「为什么走了这条路」。
        store.appendEvent(conv.id, t.id, { type: 'turn/status', text: ev.text });
        break;
      case 'legis/compile':
        // 立法编译结果存证(2026-10):成功 N 节点 or 退化 std 及原因,不再黑盒。
        store.appendEvent(conv.id, t.id, {
          type: 'legis/compile',
          nodes: ev.nodes, edges: ev.edges, durationMs: ev.durationMs,
          degraded: ev.degraded, reason: ev.reason,
        });
        break;
      case 'tool':
        // 2026-11-19: 工具输出不再进 FTS 全文索引。
        // 实测库体检:history 表 837MB 里 shell 角色占 406,277 条 / 293MB = 97.6%,
        // 而用户真正要搜的 user(0.6MB) + assistant(6.6MB) 只占 0.9% —— 搜「上次那个报错」
        // 全被 🔧 shell(...) 输出淹没。同时 conv_events 的 tool/call 已是全量存证
        // (50k 上限),FTS 这份纯属第三份冗余拷贝。故只留事件流,不再写 FTS。
        // Tool output no longer enters the FTS index (it was 97.6% of the 837MB index and
        // drowned out real conversation text; conv_events already stores it in full).
        store.appendEvent(conv.id, t.id, {
          type: 'tool/call',
          name: ev.name,
          args: ev.args,
          // 事件层存证上限:50000(对齐 read_file 工具输出上限)。此前 4000 与 turns 持久层
          // 双重截断,「全文见事件日志」的注记名不副实(2026-11-06 导出盲区修复)。
          // Event-side cap: 50k, aligned with the read_file tool cap — single source of full text.
          // 截断时保住尾部 [exit:N] 标记(2026-11-27):shell 输出超限会把结尾的退出码标记
          // 截掉,下游断言(parseExitCode)读不到真实退出码 → 失败命令被判通过。
          // Keep the trailing [exit:N] marker when truncating, or the assertion
          // layer silently reads a failed command as success.
          result: ev.result.length > EVENT_RESULT_CAP
            ? ev.result.slice(0, EVENT_RESULT_CAP) + `…[事件存证截断,原长 ${ev.result.length.toLocaleString()} 字符]` + preserveExitMark(ev.result)
            : ev.result,
          durationMs: ev.durationMs,
          outcome: ev.outcome, // 三档埋点(2026-10):复盘工具/Computer Use 失败模式;CLI 引擎无 → undefined
          // 工具级遥测(2026-11):失败分类 + 一行摘要 —— 「哪个工具失败」之外还能按原因聚合错误率
          errorKind: ev.errorKind,
          errorSummary: ev.errorSummary,
          // P1-5: 工具输出预算观测(rawBytes/rawTokens/budgetTokens/spilled)随事件落库,OTLP 直接读
          rawBytes: ev.rawBytes,
          rawTokens: ev.rawTokens,
          budgetTokens: ev.budgetTokens,
          spilled: ev.spilled,
        });
        break;
      case 'cost': {
        // 节流:cost 每步一发,长 turn 全量 saveTurn(MB 级 stringify)是 O(n²) 写放大;
        // 事件流已全量存证,这里 5s 一次兜底快照即可,done 时必有一次最终 saveTurn。
        // Throttle: cost fires per step; the event stream is the durable record —
        // snapshot at most every 5s (done always saves the final turn).
        const lastCost = this.lastCostSaveAt.get(conv.id) ?? 0;
        if (now - lastCost >= 5_000) {
          this.lastCostSaveAt.set(conv.id, now);
          store.saveTurn(conv.id, t);
        }
        store.appendEvent(conv.id, t.id, {
          type: 'turn/meta',
          costUSD: ev.usd,
          // 只落真实拆分:sum-only 事件(旧 MCP/子进程)不再把总数冒充成输入,
          // 否则重建 turns 时"输入"虚高、"输出"恒为 0,与内存态 applyEvent 口径冲突。
          tokensIn: ev.tokensIn ?? 0,
          tokensOut: ev.tokensOut ?? 0,
          // 缓存拆分(2026-10):cache_read ~10% 价 / cache_creation ~125% 价单列存证
          cacheRead: ev.cacheRead,
          cacheCreation: ev.cacheCreation,
          source: ev.source,
        });
        break;
      }
      case 'context/injected':
        // OPT-1: 记忆注入分节计量落事件流(每轮一条;只含 key/长度/token,不含正文)
        store.appendEvent(conv.id, t.id, {
          type: 'context/inject',
          totalTokens: ev.totalTokens,
          rawTokens: ev.rawTokens,
          sections: ev.sections,
        });
        break;
      case 'context/ledger':
        // OPT-11: 上下文账单落事件流(每次请求一条;六节 token + 窗口利用率,不含正文)
        store.appendEvent(conv.id, t.id, {
          type: 'context/ledger',
          totalTokens: ev.totalTokens,
          windowTokens: ev.windowTokens,
          usage: ev.usage,
          sections: ev.sections,
        });
        break;
      case 'subagent':
        // OPT-14: 子代理结算落事件流(预算/用量/结果 → 考古 + OTLP subagent.run)
        store.appendEvent(conv.id, t.id, {
          type: 'subagent/run',
          name: ev.name,
          engine: ev.engine,
          outcome: ev.outcome,
          llmCalls: ev.llmCalls,
          tokens: ev.tokens,
          costUSD: ev.costUSD,
          toolCalls: ev.toolCalls,
          durationMs: ev.durationMs,
        });
        break;
      case 'context':
        // P2-1: 压缩事件(成功/失败回退)落事件流:考古可见「哪次压缩失败了、为什么、回退到哪个模型」。
        store.appendEvent(conv.id, t.id, {
          type: 'context/compact',
          action: ev.action,
          beforeTokens: ev.beforeTokens,
          afterTokens: ev.afterTokens,
          fallback: ev.fallback,
          reason: ev.reason,
          model: ev.model,
          modelFallback: ev.modelFallback,
        });
        break;
      case 'done':
        // ⚠️ 无条件 saveTurn:空回复(思考模型烧光预算零输出)也要落库,否则 turn 永远
        // done=false,重启后还会被 resume 重发,UI 永远 running(2026-09-09 事故)。
        store.saveTurn(conv.id, t);
        if (t.answer) {
          store.appendMessage('assistant', t.answer, conv.id);
        }
        if (t.costUSD > 0) {
          // source:'sum' = turn 累计汇总行(非一次真实调用)。此前无标记,与逐次 llm 行
          // 在统计里被重复相加(某 turn 74M 被算成 148M);明细浮层与 DB 统计都按此标记排除。
          store.appendEvent(conv.id, t.id, { type: 'turn/meta', costUSD: t.costUSD, tokensIn: t.tokensIn ?? 0, tokensOut: t.tokensOut ?? 0, source: 'sum' });
        }
        store.appendEvent(conv.id, t.id, { type: 'assistant/message', text: t.answer || '' });
        maybeExportOtlp(conv.id, t.id, conv.engine);
        break;
      case 'error':
        // ⚠️ 与 done 分支同权:失败 turn 也必须无条件落库。此前只有 done 才 saveTurn,
        // error 的内存态(t.done=true/t.error=…)重启即丢 → 老的 saveTurn 节流残片里
        // done=false,重启后被 resume 重发,UI 永远 running(与 2026-09-09 同类事故)。
        // / A failed turn must persist too — same unconditional saveTurn as 'done'.
        store.saveTurn(conv.id, t);
        store.appendMessage('assistant', `⚠️ ${ev.message}`, conv.id);
        store.appendEvent(conv.id, t.id, { type: 'turn/error', message: ev.message });
        maybeExportOtlp(conv.id, t.id, conv.engine);
        break;
    }
  }

  // Inject into the system prompt (Direct) / --append-system-prompt (Claude) / prompt prefix (Codex).
  // P0: Memory Blocks(结构化常驻记忆,XML-like 格式注入)+ 检索式记忆(embedding/FTS5)+ episodic 摘要。
  /**
   * 长期记忆注入块(OPT-1):按节收集 → buildMemoryBlock 做单节 token 配额截断 + 总预算按优先级省略,
   * 返回 { block, stats }。stats 随 context/injected 事件进事件流与 OTLP(每节 chars/bytes/tokens),
   * 块文本本身不再无上限拼接。
   */
  private async memoryBlock(conv: Conversation): Promise<BuiltMemoryBlock> {
    const sections: MemorySectionInput[] = [];
    // 跨项目记忆开关:false = 自动注入也只看本会话(+无归属全局记忆),与 recall_memory 工具同规则。
    const restrict = conv.crossProjectMemory === true ? undefined : conv.id;

    // ── P0: Memory Blocks(结构化核心记忆,每轮都注入,类似 Letta Memory Blocks)──
    // 🎯 目标压制条款(2026-10-20 CarKeys 串台事故):blocks 是跨项目全局状态,
    // 会话设了 /goal 时 goal 是唯一最高指令 —— 必须压过记忆块里其它项目的待办,
    // 否则 active_goals 里「XX 项目唯一剩余闸门:…」这类可执行指令会把 Worker 带跑到别的项目。
    // 🎯 Goal-primacy clause: memory blocks are global; an explicit /goal outranks
    // any other project's todos inside them, or actionable lines like "remaining gate:
    // …" hijack the worker into a sibling project.
    if (conv.goal?.trim()) {
      sections.push({
        key: 'goal',
        content: `# 🎯 本会话目标(最高优先级,先读这个)\n${conv.goal.trim()}\n下面注入的 memory_blocks 是跨项目全局记忆。**只有本会话目标优先**:记忆块中与其它项目相关的目标/待办/闸门(如其它 App 的上架、素材、提交事项)一律不作为本会话的工作依据,也不要顺着它们行动;除非用户在本会话消息里明确要求。`,
      });
    }
    const blocks = store.loadMemoryBlocks();
    const activeBlocks = blocks.filter((b) => b.value.trim());
    if (activeBlocks.length) {
      let mb = '<memory_blocks>';
      for (const b of activeBlocks) {
        mb += `\n<${b.label}>\n${b.value}\n</${b.label}>`;
      }
      mb += '\n</memory_blocks>';
      mb += '\n\n💡 你可以用 memory_replace / memory_append 工具更新这些记忆块(例如发现 project_context 过时了)。注意:更新前先对照本会话目标——不要把其它项目的进展写成本会话的成果,也不要反过来。';
      sections.push({ key: 'memoryBlocks', content: mb });
    }

    // ── 会话级事实锚点(remember_fact):自动注入,模型不必自觉 recall(2026-09 接线)──
    // conv 独立、不跨会话;封顶防长会话锚点堆积反噬预算(需要全文仍有 recall_fact)。
    const facts = store.factsAsBlock(conv.id);
    if (facts) {
      const capped = facts.length > 1500 ? facts.slice(0, 1500) + '\n…(已截断 — 用 recall_fact(key) 取全文)' : facts;
      sections.push({ key: 'facts', content: `## 会话事实锚点(remember_fact 存,recall_fact 取)\n${capped}` });
    }

    // 构造检索 query:2026-09 修复主题稀释 — 修前 3 条拼接 500 字符多主题互混;
    // 现以最新消息为主,过短时并入上一条(见 memory-recall.buildRecallQuery)。
    const { buildRecallQuery } = await import('./memory-recall');
    const query = buildRecallQuery(conv.turns.filter((t) => t.prompt).map((t) => t.prompt!));

    // ── P1: 加权检索式记忆(importance * 0.5 + recency * 0.3 + relevance * 0.2)──
    // 2026-09-08 事故补:检索结果按记忆归属会话解析出 cwd,非本项目记忆加 [来自项目 X] 标签。
    // 之前只注入内容不带出处,KinetTask 会话里 KinetAiosMac 的发布链记忆静默混入,
    // 模型把别的项目当"本项目"。打标后模型能区分语境,同名资源(密钥/目录)不再张冠李戴。
    // / Tag memories from other projects with their origin so the model can tell contexts apart.
    const convCwdByConv = new Map<string, string>(); // convId → cwd,懒解析缓存
    const resolveCwd = (cid: string | null | undefined): string | null => {
      if (!cid) return null;
      if (!convCwdByConv.has(cid)) {
        convCwdByConv.set(cid, store.getConversationCwd(cid) ?? '');
      }
      return convCwdByConv.get(cid) || null;
    };
    const tagForeign = (content: string, memConvId: string | null): string => {
      const memCwd = resolveCwd(memConvId);
      if (!memCwd || !conv.cwd) return content; // 无归属(全局记忆)或会话无 cwd → 不打标
      const norm = (p: string): string => p.replace(/\/+$/, '');
      if (norm(memCwd) === norm(conv.cwd)) return content; // 本项目记忆 → 原样
      const projName = memCwd.split('/').filter(Boolean).pop() ?? memCwd;
      return `${content} [来自项目 ${projName}]`;
    };

    const recalled = restrict
      ? await this.recallForInjectionSession(query, restrict)
      : await this.recallForInjection(query);
    const limited = recalled.map((m) => shellSafeMemory(tagForeign(m.content, m.conversationId)));

    // ── 铁律区(2026-09 纠错闭环 ②):规则常驻,不参与检索竞争 ──
    // 规则靠相关性抢 top-15 必然输给高频事实(「推官网」query 召不回 push 铁律)。
    // 独立分节 + 强制措辞模板(禁止X,因为Y,犯过N次)+ strikes 降序 cap 10。
    const rules = store.listRules();
    const ironIds = new Set<string>();
    if (rules.length) {
      const iron = rules.slice(0, 10);
      iron.forEach((r) => ironIds.add(r.id));
      let rtxt = '## ⚠️ 铁律(违反过、付出过代价,执行相关动作前必须核对)\n';
      rtxt += iron.map((r) => `- ${r.content}${r.strikes > 0 ? `(犯过 ${r.strikes} 次)` : ''}`).join('\n');
      if (rules.length > iron.length) rtxt += `\n…(另有 ${rules.length - iron.length} 条铁律未展示,recall_memory 可查)`;
      sections.push({ key: 'rules', content: rtxt });
    }
    // ── 热区(④):近期被纠正的规则,超出铁律区容量的也在这里强制在场 ──
    // 显著期 = max(3天, strikes×2天),模拟「刚被骂过的错记得最牢」。
    const hot = store.hotRules(ironIds);
    if (hot.length) {
      let htxt = '## 🔥 近期被纠正(重点盯防)\n';
      htxt += hot.map((r) => `- ${r.content}(犯过 ${r.strikes} 次,最近一次:${new Date(r.struckAt!).toISOString().slice(0, 10)})`).join('\n');
      sections.push({ key: 'hotRules', content: htxt });
    }

    // ── Lessons(hindsight 式任务教训,2026-10)──
    // kind='lesson' 的记忆:不在检索池(searchMemories/scoredMemories 按 kind='fact' 过滤),
    // 静态注入 —— 教训是"环境属性"不是"查询相关",踩过坑就必须在场。
    // 范围:scope_cwd 为 NULL(全局)或等于当前会话 cwd(仓库级),仓库级优先。
    if (conv.cwd) {
      const lessons = store.loadLessons(conv.cwd, 8);
      if (lessons.length) {
        let ltxt = '## 📒 项目教训(本仓库踩过的坑,动手前先核对)\n';
        ltxt += lessons
          .map((l) => `- ${l.scopeCwd ? '' : '[全局] '}${l.content}(${new Date(l.createdAt * 1000).toISOString().slice(0, 10)})`)
          .join('\n');
        sections.push({ key: 'lessons', content: ltxt });
      }
    }

    if (limited.length) {
      let mtxt = '## 关于用户(长期记忆,回答时参考)\n' + limited.map((m) => `- ${m}`).join('\n');
      const allCount = store.memoryCount();
      if (allCount > limited.length) {
        mtxt += `\n…(共 ${allCount} 条记忆,根据当前对话检索注入 ${limited.length} 条)`;
      }
      sections.push({ key: 'memories', content: mtxt });
    }
    // 知识图谱三元组注入。
    if (query) {
      const triples = store.searchMemoryTriples(query, 5, restrict);
      if (triples.length) {
        sections.push({
          key: 'triples',
          content: '## 用户知识图谱(语义关系)\n' + triples.map((t) => `- ${t.subject} —${t.predicate}→ ${t.object}`).join('\n'),
        });
      }
    }
    // ── P2: Episodic Memory(最近会话摘要,帮助回忆"上次做了什么")──
    // 跨项目记忆关闭 → 只取本会话自己的摘要(避免其他任务线的摘要混入导致指令串扰)。
    const episodes = restrict ? store.loadEpisodicMemories(20).filter((e) => e.convId === conv.id).slice(0, 5) : store.loadEpisodicMemories(5);
    if (episodes.length) {
      let etxt = '## 最近会话摘要\n' + episodes.map((e) => {
        const date = new Date(e.createdAt).toISOString().slice(0, 10);
        return `- [${date}] (⭐${e.importance}) ${e.summary}`;
      }).join('\n');
      const totalEp = store.episodicMemoryCount();
      if (totalEp > episodes.length) {
        etxt += `\n…(共 ${totalEp} 条会话摘要,显示最近 ${episodes.length} 条)`;
      }
      sections.push({ key: 'episodes', content: etxt });
    }
    if (conv.cwd) sections.push({ key: 'cwd', content: `## 当前工作目录\n${conv.cwd}` });

    // 口径与当前协议校准系数一致(默认 0.75)
    let coef = 0.75;
    try { coef = getTokenCoef(snapshot().apiProtocol); } catch { /* 设置未就绪时按默认 */ }
    return buildMemoryBlock(sections, { coef });
  }

  // 三级回退检索:embedding cosine → FTS5 → recent-N 兜底。
  // P1: 结果按 importance * 0.5 + recency * 0.3 + relevance * 0.2 加权排序。
  // 返回携带 conversationId:注入层用它解析记忆归属项目并打标(防跨项目语境串台)。
  // 2026-09:实现统一收敛到 memory-recall.recallMemories(见该文件头注释 —— 会话模式修前是查询盲的)。
  private async recallForInjection(query: string): Promise<Array<{ content: string; conversationId: string | null }>> {
    const INJECT_LIMIT = 15; // 检索注入条数:相关记忆只需 10-15 条,远少于全量 50 条。
    const { recallMemories } = await import('./memory-recall');
    const { embed } = await import('./glm');
    const snap = snapshot();
    const recalled = await recallMemories({ query, limit: INJECT_LIMIT, embed: (texts) => embed(texts, snap, AbortSignal.timeout(INJECT_EMBED_TIMEOUT_MS)) });
    return recalled.map(({ content, conversationId }) => ({ content, conversationId }));
  }

  // 跨项目记忆关闭时的会话内检索:与全局同一条链,只差 restrictConvId(本会话 + 无归属全局记忆)。
  // 2026-09 修复:修前此路径有 embedding 时直接返回 listMemoryEmbeddings 前 N 条(不按 query 相似度、
  // 无排序 → 最旧优先),注入内容与当前对话无关;现在与全局路径统一走 cosine 召回 + 加权重排。
  private async recallForInjectionSession(query: string, convId: string): Promise<Array<{ content: string; conversationId: string | null }>> {
    const INJECT_LIMIT = 15;
    const { recallMemories } = await import('./memory-recall');
    const { embed } = await import('./glm');
    const snap = snapshot();
    const recalled = await recallMemories({ query, limit: INJECT_LIMIT, restrictConvId: convId, embed: (texts) => embed(texts, snap, AbortSignal.timeout(INJECT_EMBED_TIMEOUT_MS)) });
    return recalled.map(({ content, conversationId }) => ({ content, conversationId }));
  }

  // ── 纠错检测 + strike(④闭环的记分端)────────────────────────────
  // 信号 = 纠正话术特征(你还/你又/我说过/说了多少遍/还是错/不是让你/别再/怎么又/为啥又/又犯)。
  // 归因 = 规则触发词与「本次纠正 + 上一轮助手回答」同时命中(避免任何含 push 的消息都误伤 push 规则)。
  private detectCorrectionAndStrike(prompt: string, conv: Conversation): void {
    if (!CORRECTION_RE.test(prompt)) return;
    // 归因规则(2026-09-22 收紧):触发词必须出现在【用户本次纠正话术】里。
    // 修前 haystack = prompt + lastAnswer,跨轮错位场景必误伤:第 N 轮用户"问"怎么 push
    // (回答含 push 字样),第 N+1 轮用户为无关的 CSS bug 发火「怎么又错」→ push 规则被
    // 误 strike → 错误强化进热区,方向完全反了。宁可漏杀不可误杀:
    // 漏 strike 只是少一次强化(下轮同样错误还会再触发),误 strike 污染热区展示。
    const promptLower = prompt.toLowerCase();
    for (const r of store.listRules()) {
      if (!r.triggerKw) continue;
      const kws = r.triggerKw.split(/[;；]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (kws.some((kw) => promptLower.includes(kw))) {
        store.strikeRule(r.id);
      }
    }
  }

  // ── 隐式反馈:给「上一轮」定级(能力进化的样本端)──────────────────
  // turn 自己收尾时只知道"跑完了没有",不知道"用户认不认"。真能判的是用户下一条消息:
  // 带着不满回来 = 上一轮被否;把差不多的话再问一遍 = 上一轮等于白干。
  // 两个信号都免费、零打扰。与 detectCorrectionAndStrike 互补 —— 那边给「哪条规则」记 strike,
  // 这边给「哪一轮」记账;只有后者能拿去淘汰技能 / 选基因(前者只服务规则热区)。
  private gradeLastTurn(prompt: string, conv: Conversation): void {
    const prev = conv.turns[conv.turns.length - 1];
    // 只评「已交付」的轮次:没 answer 的是空转或还在跑,给它记负分是冤案。
    if (!prev || !prev.done || !prev.answer) return;
    const tags: string[] = [];
    if (CORRECTION_RE.test(prompt)) tags.push('correction');
    if (isReask(prompt, prev.prompt)) tags.push('reask');
    if (!tags.length) return;
    // P2:交付了但用户不认 —— 归不到具体环节(unmet),别硬猜成 tool/model。
    // 与 error 路径的归因不冲突:两处都写同一 turn 时 tags 合并、rating 取更负。
    tags.push(...attributeTurnFailure({ unmet: true }).tags);
    store.recordTurnFeedback(prev.id, -1, tags);
    // 即时追溯否决:V5 交付的基因/化石立刻降权,不必等下一轮 run 才消费。
    // 注册表未初始化或无该轮映射 → no-op;下一轮开头的消费仍作兜底。
    try { applyV5UserRejection(prev.id); } catch { /* 进化层 best-effort,不影响主流程 */ }
  }

  // Best-effort: extract durable facts about the user from a finished turn (uses the Direct provider).
  // Bound by the turn's abort signal (cancel stops it) + a 30s timeout so it can't hang or run away。
  // 输出两部分:facts(原有,自由文本记忆)+ triples(Phase 4 新增,主谓宾三元组,Memory Graph 用)。
  // 同会话 extraction 串行化(防止并发提取产生重复 fact/triple)
  private extractionLocks = new Map<string, Promise<void>>();
  /**
   * P0-2 技能自沉淀:turn 成功完成后,LLM 判定是否值得蒸馏成可复用 skill。
   * 复用记忆提取同款 provider 快照与 abort 链;静默失败(绝不影响主流程)。
   * 设置开关 distillAutoEnabled(默认开);跨引擎失败路径(canceled/error)不蒸馏。
   */
  /** 淘汰蒸馏技能:空胎 / 来源被否且从未被用 / 存 14 天 0 加载 → 移进 distilled/.archive/。
   *  永不删除(归档可 restore),也不可能碰到手写技能 —— 只扫 distilled/ 一层。
   *  节流 6h:判据里有"存活天数",比这更勤只是白 stat。 */
  private maybeArchiveSkills(conv: Conversation): void {
    if (getSettings().skillAutoArchiveEnabled === false) return;
    const now = Date.now();
    if (now - this.lastSkillArchiveAt < 6 * 3600_000) return;
    this.lastSkillArchiveAt = now;
    try {
      const { archived } = sweepSkillArchive();
      if (archived.length > 0) {
        const names = archived.map((a) => a.name).slice(0, 3).join('、');
        this.emit.emitEvent(conv.id, {
          type: 'status',
          text: `🗄 已归档 ${archived.length} 个失效技能(${names}${archived.length > 3 ? '…' : ''})→ ~/.kinetaios/skills/distilled/.archive/(未删除,可恢复)`,
        });
      }
    } catch { /* 淘汰是 best-effort,失败不影响 turn */ }
  }

  private async maybeDistillSkill(conv: Conversation, prompt: string, turn: Conversation['turns'][number], parentSignal: AbortSignal): Promise<void> {
    const s = getSettings();
    if (s.distillAutoEnabled === false) return;
    if (!turn.answer || turn.answer.length < 200) return; // 短回答不值得蒸馏
    // 工具摘要:折叠 TaskStep(name + 一句话参数/结果),防 prompt 膨胀
    const steps = turn.steps ?? [];
    if (steps.length < 3) return; // 纯问答/1-2 步小任务不蒸馏
    const toolDigest = steps
      .slice(0, 30)
      .map((st) => `- ${st.name}: ${(st.args || '').slice(0, 120)} → ${(st.result || '').slice(0, 100).replace(/\n/g, ' ')}`)
      .join('\n');
    // 独立 AC 挂在父信号上:父取消则中止;本方法在 .catch(()=>{}) 异步链里,不阻塞收尾
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    parentSignal.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await distillSkill({
        userMessage: prompt,
        assistantAnswer: turn.answer,
        toolDigest,
        llm: {
          complete: async (sys, usr, sig) => {
            const comp = await supervisorComplete(
              [{ role: 'system', content: sys }, { role: 'user', content: usr }],
              conv.profileId ?? null,
              sig,
            );
            return comp.content;
          },
        },
        signal: ac.signal,
      });
      if (r.distilled) {
        // 溯源:记下这个技能出自哪一轮。来源轮次后来被用户否决(返工/报错/中止)时,
        // skills.ts 会据此把该技能降级 —— 蒸馏自错误过程的打法不该和正确打法同权。
        // Provenance: remember the source turn so a later rejection can demote this skill.
        try {
          store.recordSkillOrigin({ slug: r.slug, name: r.name, turnId: turn.id, convId: conv.id });
        } catch { /* 账本 best-effort:记不上不影响技能可用 */ }
        this.emit.emitEvent(conv.id, { type: 'status', text: `✨ 已沉淀技能「${r.name}」→ ~/.kinetaios/skills/distilled/(下次同类任务 slash 菜单可用)` });
      }
    } finally {
      parentSignal.removeEventListener('abort', onAbort);
    }
  }

  private async extractMemories(turn: Conversation['turns'][number], prompt: string, convId: string, parentSignal: AbortSignal): Promise<void> {
    if (!turn.answer || turn.answer.length <= 15) return;
    // 串行化:等同一会话的上一次 extraction 完成
    const prev = this.extractionLocks.get(convId) ?? Promise.resolve();
    let release!: () => void;
    this.extractionLocks.set(convId, new Promise<void>((r) => { release = r; }));
    try { await prev.catch(() => {}); } finally { /* prev done, continue */ }
    const snap = snapshot(this.convs.get(convId)?.profileId);
    const sys = `你是记忆提取器。从下面这轮对话里提取持久事实 —— 涵盖用户画像、项目知识、工作流三个维度。
哪怕只透出一点点信号也提取,宁可多提取不要漏。
输出 JSON 对象,四个字段:
- "facts": [{ "text": "≤ 18字陈述句", "importance": 1-10 }] 数组,主语「用户」(可省略)。importance: 核心偏好/技术栈=8-10,一般习惯=5-7,边缘信号=2-4。
- "project_facts": [{ "text": "≤ 18字陈述句", "importance": 1-10 }] 数组,关于项目/代码/架构/产物的持久知识。例:"KinetAios 用 better-sqlite3 + FTS5" / "打包命令是 npm run dist" / "DUO 槽位成品=展开态双栏原图直传"。importance: 核心架构/构建命令=8-10,一般约定=5-7,边缘细节=2-4。形态决策类(产物长什么样、为什么这样、否决了什么)属高 importance 8-9,text 可放宽到 30字并写明被否决方案,例:"KinetBrief DUO图=双栏原图直传,否决单机壳裁切"。
- "rules": [{ "text": "≤ 30字祈使句", "because": "≤ 20字原因", "triggers": "分号分隔的触发场景关键词,如 git push;推官网" }] 数组 —— 这是本次改动新增的字段。
  什么时候提取 rule:用户在纠正助手(「你又…」「我说过…」「别再…」「禁止…」「以后必须…」),或对话里出现了带代价的踩坑教训(犯过错、造成过事故、浪费过时间)。
  判别标准:fact 描述"世界是怎样的",rule 约束"助手应该怎么做"。同一次纠正,两边都提:fact 记录现象,rule 记录约束。
  例:用户说「别再用 HTTPS push,会卡超时,走 SSH」→ rule: { "text": "禁止 HTTPS push,必须走 SSH", "because": "HTTPS 无凭据卡 120s 超时", "triggers": "git push;push origin;推送" }。
  没有 rule 就输出空数组,不要硬凑。
- "lessons": [{ "text": "≤ 40字陈述句,写清「场景+做法+原因」", "importance": 6-10 }] 数组 —— 踩坑后的技术教训,关于「怎么做这件事会失败/成功」,不是对助手的约束(rule 管那个),也不是用户偏好(fact 管那个)。
  什么时候提取 lesson:修复了报错/调试通了问题/发现了反直觉机制,且下次在同一个仓库大概率再遇到。例:"simctl recordVideo 是 VFR,画面静止不出帧,duration 元数据缩水,验内容用帧数别信 duration" / "Electron spawn .cmd 必须 shell:true 否则 CVE 拦截直接报错" / "patch 旧 appInfo 必 409,新版本要克隆新 appInfo"。
  同一次踩坑,rule 和 lesson 都提:rule 记「禁止/必须」约束,lesson 记「技术机制为什么」。若用户消息里给出「失败信号」,lesson 必须针对这些真实失败写清根因与对策;没有信号不要编造踩坑。没有 lesson 就输出空数组,不要硬凑。
- "triples": [{ "s": 主语, "p": 谓语, "o": 宾语 }] 三元组,例 {"s":"用户","p":"偏好","o":"Tailwind"} / {"s":"KinetAios","p":"用","o":"better-sqlite3"} / {"s":"项目","p":"构建","o":"npm run dist"}。每段 ≤ 14 字。
不提取:本次任务的一次性细节(如临时变量名)、纯时间敏感(今天/这次)、单次 bug 的具体修复步骤(除非是通用 pattern)。
豁免(必须提取,上面"一次性细节"不适用):产物形态决策("X 图=直传不套壳")、用户明确否决的方案("否决了裸图拼接")、路径级产物位置("KinetBrief 素材在 framed_v1 目录")、用户对成品的验收标准("截图必须亮色")。这类正是跨会话最易丢、丢了会重犯的。
无持久事实就输出 {"facts":[],"project_facts":[],"rules":[],"lessons":[],"triples":[]}。只输出 JSON,不要解释。`;
    // 失败信号入抽取:工具遥测(errorKind/摘要)、intent_done 拒绝原因、轮次错误。
    // 之前 lesson 全靠模型从答复里自由总结,真实失败反而没进管道 → 教训靠编。这里只给事实。
    const digest = failureDigest({ steps: turn.steps, errorMsg: turn.error, errorKind: turn.errorKind });
    const user = `用户: ${prompt}\n\n助手: ${turn.answer.slice(0, 2000)}`
      + (digest ? `\n\n失败信号(工具遥测/验收拒绝,真实发生):\n${digest}` : '');
    const ac = new AbortController();
    // 90s 预算:此调用跑完整 LLM 流式(可能含 429 退避重试),30s 会自我熔断
    // → '[memory] extract failed: aborted' 噪声 + 事实白跑(2026-11-03 事故)。
    const timer = setTimeout(() => ac.abort(), 90_000);
    const onParentAbort = (): void => ac.abort();
    if (parentSignal.aborted) ac.abort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    try {
      const comp = await currentProvider(snap).streamComplete(
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        [],
        snap,
        ac.signal,
        () => {},
      );
      const { facts, projectFacts, rules, triples, lessons } = parseExtraction(comp.content);
      // rules 优先落库:不走去重管线(fact 的模糊去重会误杀措辞相近但约束不同的规则),
      // upsertRule 内部按内容精确去重。
      for (const r of rules.slice(0, 3)) {
        store.upsertRule(r.text, r.triggers || null, convId, 9);
      }

      // lessons 落库(2026-10):教训与事实分流,不走去重管线(lesson 自带内容精确去重,
      // 且教训措辞敏感性高 —— 模糊去重可能误杀「差一个限定条件」的两条不同教训)。
      // scope = 当前会话 cwd(hindsight 思路:教训绑仓库,不全局污染)。
      if (lessons.length) {
        const convCwd = store.getConversationCwd(convId);
        for (const l of lessons.slice(0, 3)) {
          store.addLesson(l.text, convId, convCwd ?? null, l.importance || 8);
        }
      } else {
        // 重复失败升级(2026-11):模型没提炼出教训时,把同轮重复的失败模式固化成确定性教训。
        // 只补空位、不覆盖模型输出;内容稳定 + addLesson 精确去重,防记忆污染。
        const convCwd = store.getConversationCwd(convId);
        for (const p of repeatedFailurePatterns(turn.steps ?? []).slice(0, 2)) {
          store.addLesson(patternLesson(p), convId, convCwd ?? null, 7);
        }
      }

      const existingFacts = store.allMemoryContents();

      // ── 去重策略:精确匹配 → 模糊去重(Jaccard) → 语义去重(embedding cosine)
      // 1. 精确匹配(快,过滤掉完全一样的)
      // 2. 无 embedding 接口时:用 Jaccard token 相似度(> 0.6 视为重复)
      // 3. 有 embedding 接口时:cosine > 0.85 视为重复(语义级,最准)
      // ──────────────────────────────────────────────────────────────────────
      const isDuplicateFuzzy = (candidate: string): boolean => {
        for (const ex of existingFacts) {
          if (textSimilarity(candidate, ex) >= 0.65) return true;
        }
        return false;
      };

      // 先做精确 + 模糊过滤,拿到「文字层不重复」的候选(P1: 带 importance)
      // user facts + project facts 合入同一条去重管线
      const candidates: Array<{ text: string; importance: number }> = [];
      for (const f of [...facts, ...projectFacts]) {
        if (!f.text) continue;
        if (existingFacts.includes(f.text)) continue; // 精确匹配
        if (isDuplicateFuzzy(f.text)) continue; // 模糊匹配
        candidates.push(f);
      }

      // 有 embedding 接口时再过一遍语义去重。candVecs 缓存复用:落库后给新 fact 存 embedding
      // 直接用它,不再二次 embed(此前同一批文本 embed 两遍 = 双倍 API 成本与延迟)。
      let finalFacts: Array<{ text: string; importance: number }>;
      let candVecs: number[][] | null = null;
      if (candidates.length === 0) {
        finalFacts = [];
      } else {
        try {
          const { embed } = await import('./glm');
          // embed 候选 + 全部已有记忆,算 cosine
          candVecs = await embed(candidates.map((c) => c.text), snap, ac.signal);
          const embeddings = store.listMemoryEmbeddings();
          if (embeddings.length > 0) {
            // 有已有 embedding → 算 cosine
            finalFacts = [];
            for (let i = 0; i < candidates.length; i++) {
              if (!candVecs[i]?.length) { finalFacts.push(candidates[i]); continue; }
              const candVec = new Float32Array(candVecs[i]);
              let isDup = false;
              for (const ex of embeddings) {
                if (store.cosine(candVec, ex.vec) > 0.85) { isDup = true; break; }
              }
              if (!isDup) finalFacts.push(candidates[i]);
            }
          } else {
            // 没有已有 embedding → 候选之间互相去重
            finalFacts = [];
            const accepted: Float32Array[] = [];
            for (let i = 0; i < candidates.length; i++) {
              if (!candVecs[i]?.length) { finalFacts.push(candidates[i]); continue; }
              const candVec = new Float32Array(candVecs[i]);
              let isDup = false;
              for (const acc of accepted) {
                if (store.cosine(candVec, acc) > 0.85) { isDup = true; break; }
              }
              if (!isDup) { finalFacts.push(candidates[i]); accepted.push(candVec); }
            }
          }
        } catch {
          // embedding 不可用 → 模糊去重的结果就是最终结果
          finalFacts = candidates;
        }
      }

      const added: Array<{ id: string; text: string }> = [];
      for (const f of finalFacts) {
        if (parentSignal.aborted) return;
        // P1: 传入 importance
        const id = store.addMemory(f.text, convId, f.importance);
        existingFacts.push(f.text);
        added.push({ id, text: f.text });
      }
      // triples 去重按小写 s|p|o,跨频道也去重(全局知识图谱语义)。
      const existingTriples = store.allMemoryTripleKeys();
      for (const t of triples) {
        if (parentSignal.aborted) return;
        const key = `${t.s}|${t.p}|${t.o}`.toLowerCase();
        if (!existingTriples.has(key)) {
          store.addMemoryTriple(t.s, t.p, t.o, convId);
          existingTriples.add(key);
        }
      }
      // 给新插入的 fact 算 embedding。失败不阻塞主流程,recall_memory 会回退 FTS5。
      // 批量 embedding:一次 API 调用处理所有新 fact,避免 N+1 性能问题。
      // 去重阶段已 embed 过的候选(candVecs)按索引直接复用,只 embed 没算过的(fuzzy-only 路径进来的)。
      if (added.length) {
        try {
          const { embedSnapshot } = await import('./settings');
          const esnap = embedSnapshot();
          const reused: Array<{ idx: number; vec: number[] }> = [];
          const missing: Array<{ ai: number; ci: number }> = []; // added 下标 → candidates 下标
          for (let ai = 0; ai < added.length; ai++) {
            const ci = candidates.findIndex((c) => c.text === added[ai].text);
            const v = ci >= 0 && candVecs ? candVecs[ci] : undefined;
            if (v?.length) reused.push({ idx: ai, vec: v });
            else missing.push({ ai, ci });
          }
          // 只对没有现成向量的补一次批量 embed(通常为空)
          let freshVecs: number[][] = [];
          if (missing.length) freshVecs = await embed(missing.map((m) => added[m.ai].text), snap, ac.signal);
          const finalVecs: number[][] = new Array(added.length);
          for (const r of reused) finalVecs[r.idx] = r.vec;
          for (let k = 0; k < missing.length && k < freshVecs.length; k++) finalVecs[missing[k].ai] = freshVecs[k];
          for (let i = 0; i < added.length; i++) {
            if (finalVecs[i]?.length) store.setMemoryEmbedding(added[i].id, finalVecs[i], esnap.model);
          }
        } catch {
          /* embeddings 全失败也无所谓,recall 回退 FTS5 */
        }
      }
    } catch (e) {
      // abort 路径不降噪失败:新一轮开始旧轮摘要被熔断属预期调度(用户连发/切引擎),
      // 打成 console.error 会污染日志;静默降级。只有非 abort 的真实失败才值得记录。
      if (!parentSignal?.aborted && (e as Error)?.message !== 'aborted') {
        console.error('[memory] extract failed:', (e as Error)?.message);
      }
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
      release();
    }
  }

  // P2: Episodic Memory — 会话摘要提取。每次 done 后异步执行,生成"这次会话做了什么"的叙事摘要。
  // 与 extractMemories 的区别:extractMemories 提取原子事实(facts),extractEpisodicMemory 提取叙事摘要(episodes)。
  // 用于跨会话回忆:"上次那个 bug 怎么修的" → 搜 episodic_memories 表。
  private async extractEpisodicMemory(conv: Conversation, parentSignal: AbortSignal): Promise<void> {
    // 只在有实际内容的 turn 上提取
    const meaningfulTurns = conv.turns.filter((t) => t.answer && t.answer.length > 50);
    if (meaningfulTurns.length === 0) return;
    // 太短的会话不值得提取
    const totalChars = meaningfulTurns.reduce((s, t) => s + (t.answer?.length ?? 0), 0);
    if (totalChars < 200) return;

    const snap = snapshot(conv.profileId);
    // 2026-09 修复(滚动摘要):该会话已有摘要时把它喂回 prompt,要求 LLM 合并而非只总结最近 5 轮
    // —— 否则长会话的早期结论会随着滚动窗口滑出摘要,再配合 per-conv upsert 会逐步遗忘。
    const prevEpisode = store.loadEpisodicMemories(20).find((e) => e.convId === conv.id);
    const sys = `你是会话摘要器。把下面的多轮对话压缩成 3-5 句话的叙事摘要。
重点:
1. 这次的任务目标是什么?
2. 根因/解决方案是什么?
3. 改了哪些文件/模块?
4. 用户学到了什么 / 什么决策值得记住?
如果提供了【已有摘要】:把它与新对话合并成一条 —— 仍重要的历史结论保留,已完成/被推翻的删除,不要丢弃早期关键信息。
输出 JSON 对象:
- "summary": 3-5 句话摘要(≤ 200 字)
- "importance": 1-10(日常问答=1-3,修 bug=5-7,架构改动=8-10)
- "tags": 字符串数组(关键词标签,如 ["bug-fix", "concurrency", "AgentLoop"],最多 5 个)
只输出 JSON,不要解释。`;

    // 压缩对话内容:取最近 5 轮,每轮截取前 500 字
    const recentTurns = meaningfulTurns.slice(-5);
    const dialog = (prevEpisode?.summary ? `【已有摘要】\n${prevEpisode.summary}\n\n` : '') + recentTurns.map((t, i) =>
      `[Turn ${i + 1}] 用户: ${(t.prompt ?? '').slice(0, 300)}\n助手: ${(t.answer ?? '').slice(0, 500)}`
    ).join('\n\n');

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000); // 20s 会自我熔断,同 facts 抽取(2026-11-03)
    const onParentAbort = (): void => ac.abort();
    if (parentSignal.aborted) { ac.abort(); return; }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const comp = await currentProvider(snap).streamComplete(
        [{ role: 'system', content: sys }, { role: 'user', content: dialog }],
        [],
        snap,
        ac.signal,
        () => {},
      );
      // 解析 JSON
      const lo = comp.content.indexOf('{');
      const hi = comp.content.lastIndexOf('}');
      if (lo < 0 || hi <= lo) return;
      const obj = JSON.parse(comp.content.slice(lo, hi + 1)) as { summary?: string; importance?: number; tags?: string[] };
      if (!obj.summary || obj.summary.length < 10) return;
      // per-conv 滚动 upsert(2026-09 修复:修前每轮 done 新增一条,20 轮会话产生 ~16 条近重复摘要)
      store.upsertEpisodicMemory({
        convId: conv.id,
        summary: obj.summary.slice(0, 500),
        importance: obj.importance ?? 5,
        tags: Array.isArray(obj.tags) ? obj.tags.slice(0, 5).join(', ') : undefined,
      });
    } catch {
      /* best-effort,失败不影响主流程 */
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  // P3: Idle Reflection — 记忆睡眠期固化(去重 / 衰减 / 晋升 / 降权 / 清理)。
  // 具体实现见 memory-sleep.ts;这里保留旧签名给 IPC 与 done 触发(force=false 走 30 分钟节流)。
  async runIdleReflection(force = false): Promise<{ deduped: number; decayed: number; lowImportancePruned: number; eventsPruned: number; promoted: number; demoted: number; skipped?: string }> {
    const r = await runMemorySleep({ force });
    return {
      deduped: r.deduped,
      decayed: r.decayed,
      lowImportancePruned: r.pruned,
      eventsPruned: r.eventsPruned,
      promoted: r.promoted,
      demoted: r.demoted,
      ...(r.skipped ? { skipped: r.skipped } : {}),
    };
  }

  // ── Pipeline 跨引擎编排 ──
  // 串行执行多个 stage,每个 stage 用不同引擎。上一步输出拼到下一步 prompt 前。
  // 所有 stage 共用一个会话(用户在 UI 上可以看到每步的执行过程)。
  // ponytail: MVP 只做串行链;并行扇出 / 条件分支后续加。
  async runPipeline(stages: Array<{ engine: EngineKind; prompt: string; label?: string }>, cwd: string, name: string): Promise<string> {
    if (!stages.length) throw new Error('Pipeline 至少需要一个 stage');
    // 创建会话
    const conv = this.newConversation(cwd, stages[0].engine);
    conv.pipelineId = name;
    store.saveConversation(conv);

    let prevOutput = '';
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      const label = stage.label || `Step ${i + 1}`;
      const stepPrompt = prevOutput
        ? `【Pipeline · ${name} · ${label}】\n\n上一阶段(${stages[i - 1].label || 'Step ' + i})的输出:\n\n---\n${prevOutput}\n---\n\n${stage.prompt}`
        : `【Pipeline · ${name} · ${label}】\n\n${stage.prompt}`;

      // 切引擎(非第一个 stage)
      if (i > 0) this.setEngine(conv.id, stage.engine);

      // 等待执行完成
      // 修复:send 被拒(status 残留 running 时静默 return)→ 轮询会空转 120s 后误 cancel。
      // 用 turn 计数判定:记录 send 前的 turn 数,send 后若没有新 turn 入列 = stage 根本没启动,
      // 立即报错退出而非空转误 cancel。
      const turnCountBefore = conv.turns.length;
      await this.send(conv.id, stepPrompt);
      if (conv.turns.length === turnCountBefore) {
        throw new Error(`Pipeline 在 ${label} 无法启动(stage 未执行,会话状态残留 ${conv.status})`);
      }
      // 等 done:以「出现新 turn 且其终结(done/error)」为准,而非轮询 conv.status ——
      // status 在 done 事件里才翻 ready,二者同帧,但 turn.done 更精确不依赖广播时序。
      const maxWait = 120_000; // 单 stage 超时 2 分钟
      const start = Date.now();
      while (Date.now() - start < maxWait) {
        const lt = conv.turns[conv.turns.length - 1];
        if (lt && conv.turns.length > turnCountBefore && lt.done) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      const lastTurnCheck = conv.turns[conv.turns.length - 1];
      if (!(lastTurnCheck && lastTurnCheck.done)) {
        this.cancel(conv.id);
        throw new Error(`Pipeline 在 ${label} 超时(120s 无终结)`);
      }

      // 提取最后一个 turn 的 answer 作为下一步输入
      const lastTurn = conv.turns[conv.turns.length - 1];
      if (lastTurn?.error) {
        throw new Error(`Pipeline 在 ${label} 失败: ${lastTurn.error}`);
      }
      prevOutput = lastTurn?.answer ?? '';
      if (!prevOutput) break;
    }

    // 记录总成本 —— pipeline 的每个 stage 已在 send() 里按 turn 增量记过 cost_log,
    // 这里不再重复记(之前记 conv.cost 累计值会导致重复)。
    return conv.id;
  }

  // ── 搜索会话(给 @conv: 引用补全用)──
  searchConversations(query: string): Array<{ id: string; title: string; engine: EngineKind; turns: number; lastActive: number }> {
    const q = (query ?? '').toLowerCase().trim();
    const all = this.list();
    if (!q) return all.slice(0, 20).map((c) => ({ id: c.id, title: c.customTitle || c.turns[0]?.prompt.slice(0, 40) || c.id.slice(0, 8), engine: c.engine, turns: c.turns.length, lastActive: c.createdAt }));
    return all
      .filter((c) => {
        const title = (c.customTitle || '').toLowerCase();
        const firstPrompt = (c.turns[0]?.prompt || '').toLowerCase();
        return title.includes(q) || firstPrompt.includes(q) || c.id.toLowerCase().includes(q);
      })
      .slice(0, 20)
      .map((c) => ({ id: c.id, title: c.customTitle || c.turns[0]?.prompt.slice(0, 40) || c.id.slice(0, 8), engine: c.engine, turns: c.turns.length, lastActive: c.createdAt }));
  }

  // ── 上下文压缩可视化:估算会话 token 使用量 ──
  // 用 AgentLoop 的校准系数(和 trim/compact 同源),给 UI 进度条用。
  // 2026-09 修复:modelMax 此前硬编码 128K,用户配置 v2ModelWindow(默认 1M)时
  // 进度条比例完全失真(实际 6% 显示成 45%)。现与 resolveEnginePolicy 同源取设置。
  estContextTokens(convId: string): { tokens: number; modelMax: number; pct: number } {
    const modelMax = getSettings().v2ModelWindow || 1_000_000;
    const conv = this.convs.get(convId);
    if (!conv) return { tokens: 0, modelMax, pct: 0 };
    // UI 每秒轮询(elapsed ticker):全量 estTokenCount 要对整条 directHistory 逐条
    // JSON.stringify(tool_calls) + 逐字符累计,MB 级历史下每秒一次会打满主进程事件循环,
    // 拖慢所有 IPC(2026-09-29 "任务多了界面卡" 实测卡点之一)。
    // 缓存:directHistory 引用与长度都没变 → 估算必然不变,直接复用上次结果。
    // The UI polls this every second; full re-estimation stringifies the entire
    // directHistory each time. Cache by reference+length — same array = same estimate.
    const hist = conv.directHistory;
    const cache = this.ctxEstCache.get(convId);
    if (cache && cache.ref === hist && cache.len === hist.length) return cache.val;
    const { estTokenCount } = require('./AgentLoop') as typeof import('./AgentLoop');
    const tokens = estTokenCount(hist);
    const val = { tokens, modelMax, pct: Math.min(100, Math.round((tokens / modelMax) * 100)) };
    this.ctxEstCache.set(convId, { ref: hist, len: hist.length, val });
    return val;
  }

  // ── Pin/Unpin Turn:锁定的 turn 在 compact 时永远保留 ──
  // 2026-09 修复:trim/compact 保护的是 directHistory 消息上的 _pinned 标记,但此前从未有代码写入过它
  // (UI 锁定只写了 turn.pinned 元数据),保护整体失效。现在按 histStart 区间把锁定映射到消息级标记
  // 并持久化;映射失败(旧数据/历史重排)时 turn 元数据仍更新,但不假装压缩保护生效。
  pinTurn(convId: string, turnId: string, pinned: boolean): boolean {
    const conv = this.convs.get(convId);
    if (!conv) return false;
    const turn = conv.turns.find((t) => t.id === turnId);
    if (!turn) return false;
    turn.pinned = pinned;
    if (isDirectFamily(conv.engine)) {
      const hist = conv.directHistory ?? [];
      const r = applyPin(hist, conv.turns, turnId, pinned);
      if (r.ok) {
        store.saveDirectHistory(conv);
      } else {
        console.warn(`[pinTurn] ${turnId.slice(0, 8)} 标记未生效: ${r.reason}`);
      }
    }
    store.saveTurn(convId, turn);
    this.emit.emitConversation(conv);
    return true;
  }

  // ── 上下文检查器:获取 Direct 引擎的 directHistory ──
  // 返回完整消息列表 + token 估算(给 UI 显示进度条)。
  // 非 Direct 引擎返回 engine 字段让 UI 提示「仅 Direct 引擎支持」。
  getDirectHistory(convId: string): { ok: boolean; history?: ChatMsg[]; engine?: EngineKind; tokens?: number; modelMax?: number; error?: string } {
    const conv = this.convs.get(convId);
    if (!conv) return { ok: false, error: '会话不存在' };
    // 深拷贝(避免 renderer 直接修改内存对象)
    const history = JSON.parse(JSON.stringify(conv.directHistory ?? [])) as ChatMsg[];
    const { estTokenCount } = require('./AgentLoop') as typeof import('./AgentLoop');
    const tokens = estTokenCount(history);
    return { ok: true, history, engine: conv.engine, tokens, modelMax: getSettings().v2ModelWindow || 1_000_000 };
  }

  // ── 上下文检查器:保存编辑后的 directHistory ──
  // 会话正在运行时拒绝修改(防数据竞争);非 Direct 引擎也拒绝。
  saveDirectHistory(convId: string, history: ChatMsg[]): { ok: boolean; error?: string } {
    const conv = this.convs.get(convId);
    if (!conv) return { ok: false, error: '会话不存在' };
    if (conv.status === 'running') return { ok: false, error: '会话运行中,无法修改上下文' };
    // 替换 directHistory + 持久化(事件流留痕:只记条数变化,人工编辑的前后文不进事件流)
    const before = conv.directHistory?.length ?? 0;
    conv.directHistory = history;
    if (conv.turns.length) {
      store.appendEvent(convId, conv.turns[conv.turns.length - 1].id, { type: 'context/edit', before, after: history.length });
    }
    store.saveDirectHistory(conv);
    this.emit.emitConversation(conv);
    return { ok: true };
  }

  // ── 会话分支 ──
  // 从指定 turn 的位置创建新会话,复制该 turn 及之前所有 turn。
  // 新会话引擎/模型/cwd 与源会话一致,但 directHistory 清空(新上下文)。
  branchFrom(srcConvId: string, turnIdx: number): Conversation | null {
    const src = this.convs.get(srcConvId);
    if (!src) return null;
    if (src.turnsLoaded === false) {
      src.turns = store.loadConvTurns(srcConvId); // 分支需要源频道 turns,懒加载
      src.turnsLoaded = true;
    }
    if (turnIdx < 0 || turnIdx >= src.turns.length) return null;
    const conv: Conversation = {
      id: rid(),
      engine: src.engine,
      model: src.model,
      cwd: src.cwd,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      customTitle: `${src.customTitle || src.turns[0]?.prompt.slice(0, 20) || 'Session'} (分支)`,
      directHistory: [],
      engineSessionId: null,
      turns: src.turns.slice(0, turnIdx + 1).map((t) => ({ ...t, id: rid(), steps: (t.steps ?? []).map((s) => ({ ...s })) })),
      status: 'ready',
      statusNote: null,
      cost: 0,
      tokens: 0,
      branchInfo: { id: rid(), sourceConvId: srcConvId, sourceTurnIdx: turnIdx, createdAt: Date.now() },
    };
    store.saveConversation(conv);
    for (const t of conv.turns) store.saveTurn(conv.id, t);
    this.convs.set(conv.id, conv);
    this.order.unshift(conv.id);
    this.emit.emitConversation(conv);
    return conv;
  }

  // ── 替身画像生成 ──
  // 分析历史对话 + 记忆,调 LLM 总结出用户的做事风格 Markdown。
  // Analyze history + memories, ask LLM to produce a structured persona profile.
  async generatePersona(): Promise<{ ok: boolean; persona?: string; stats?: { conversations: number; turns: number; memories: number }; error?: string }> {
    try {
      const snap = snapshot();
      const recentTurns = store.loadRecentTurns(200);
      const memories = store.loadMemories();
      const conversations = store.loadConversations(); // 只要数量填 stats,不载 turns(loadConversationsFull 全量拉 turns 纯浪费)

      if (recentTurns.length === 0 && memories.length === 0) {
        return { ok: false, error: '历史数据不足,无法生成画像(需要至少一轮对话或一条记忆)' };
      }

      // 拼接对话样本(最多 100 轮,每轮 prompt + answer 前 500 字)
      // Assemble conversation samples (max 100 turns, truncate each to 500 chars)
      const turnSamples = recentTurns.slice(0, 100).map((t, i) =>
        `[对话${i + 1} | ${t.engine} | ${t.cwd}]\n用户: ${t.prompt.slice(0, 300)}\n助手: ${t.answer.slice(0, 500)}`,
      ).join('\n\n---\n\n');

      // 记忆样本(最多 200 条)
      const memorySamples = memories.slice(0, 200).map((m) => `- ${m.content}`).join('\n');

      const sys = `你是用户行为分析师。根据用户的历史对话和长期记忆,生成一份结构化的「用户做事风格画像」。
这份画像将用于构建 AI 替身 —— 让 AI 能以用户本人的风格自主使用工具完成任务。

输出 Markdown 格式,包含以下部分(某部分信息不足可跳过,不要编造):

## 沟通风格
- 语言习惯、句式特征、详细度偏好
- 提问方式(直接给指令 / 描述问题等)

## 技术画像
- 主力技术栈、编程语言、框架
- 常用工具链和开发环境
- 熟悉的领域和技术

## 工作偏好
- 偏好的方案风格(最小改动 / 彻底重构 / 快速落地等)
- 对代码质量的要求(验收标准)
- commit / 文档习惯

## 项目背景
- 正在进行的主要项目
- 产品领域和目标用户

## 决策模式
- 遇到选择题时倾向于怎么选
- 什么时候会打断 / 纠正 AI
- 对自主执行的容忍度

## 替身指令
(给 AI 替身的直接指令,以 "你扮演上述用户,使用 KinetAios 完成任务时:" 开头,列出 3-5 条核心行为准则)

只输出 Markdown,不要加额外解释。基于实际数据,不要编造。`;

      const user = `## 用户历史对话样本(最近 ${recentTurns.length} 轮,共 ${conversations.length} 个会话)

${turnSamples || '(无对话样本)'}

## 用户长期记忆(${memories.length} 条)

${memorySamples || '(无记忆)'}`;

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 60_000);
      try {
        const comp = await currentProvider(snap).streamComplete(
          [
            { role: 'system', content: sys },
            { role: 'user', content: user },
          ],
          [],
          snap,
          ac.signal,
          () => {},
        );
        clearTimeout(timer);

        if (!comp.content || comp.content.trim().length < 50) {
          return { ok: false, error: '生成结果过短,可能模型未正确响应' };
        }

        return {
          ok: true,
          persona: comp.content.trim(),
          stats: {
            conversations: conversations.length,
            turns: recentTurns.length,
            memories: memories.length,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  }
}

// Direct 家族引擎(direct + directV2)共享 directHistory 上下文。
// 切换引擎时,同族之间保留上下文,跨族(→ CLI)清空。
function isDirectFamily(e: EngineKind): boolean {
  return e === 'direct' || e === 'directV2' || e === 'directV3' || e === 'directV4';
}

// cwd must exist and be a directory; otherwise CLIs ENOENT with an opaque message.
function isUsableCwd(cwd: string): boolean {
  if (!cwd) return false;
  try {
    return fs.statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

// Strip shell metacharacters that could cause prompt injection or shell expansion from memory strings.
// 只去 shell 控制字符(&|<>`^)和 \x00-\x1f 控制符,保留括号/引号/百分号(代码片段需要)。
function shellSafeMemory(s: string): string {
  return s.replace(/[\x00-\x1f\x7f&|<>`\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Pull a JSON object {facts:string[], triples:[{s,p,o}]} out of an LLM response that may have surrounding prose.
// 兼容老格式(纯 string[]):没匹配到 {} 时尝试匹配 []。
// P1: 解析增强 — 支持 facts 为 [{text, importance}] 或纯 string[]（向后兼容）
function parseExtraction(s: string): {
  facts: Array<{ text: string; importance: number }>;
  projectFacts: Array<{ text: string; importance: number }>;
  rules: Array<{ text: string; because: string; triggers: string }>;
  lessons: Array<{ text: string; importance: number }>;
  triples: Array<{ s: string; p: string; o: string }>;
} {
  const empty = { facts: [] as Array<{ text: string; importance: number }>, projectFacts: [] as Array<{ text: string; importance: number }>, rules: [] as Array<{ text: string; because: string; triggers: string }>, lessons: [] as Array<{ text: string; importance: number }>, triples: [] as Array<{ s: string; p: string; o: string }> };
  const lo = s.indexOf('{');
  const hi = s.lastIndexOf('}');
  if (lo >= 0 && hi > lo) {
    try {
      const obj = JSON.parse(s.slice(lo, hi + 1)) as Record<string, unknown>;
      // 兼容两种格式：[{text, importance}] 或 string[]
      const parseFactArray = (arr: unknown): Array<{ text: string; importance: number }> => {
        const out: Array<{ text: string; importance: number }> = [];
        if (!Array.isArray(arr)) return out;
        for (const x of arr) {
          if (typeof x === 'string') {
            out.push({ text: x.trim(), importance: 5 });
          } else if (x && typeof x === 'object') {
            const r = x as Record<string, unknown>;
            const text = typeof r.text === 'string' ? r.text.trim() : '';
            const importance = typeof r.importance === 'number' ? Math.max(1, Math.min(10, Math.round(r.importance))) : 5;
            if (text) out.push({ text, importance });
          }
        }
        return out;
      };
      const facts = parseFactArray(obj.facts);
      // project_facts 是新增字段,旧格式不会返回 → 空数组兜底
      const projectFacts = parseFactArray(obj.project_facts);
      // rules(2026-09 纠错闭环):text 必须是非空祈使句;because/triggers 可缺
      const rules = Array.isArray(obj.rules)
        ? (obj.rules as Array<Record<string, unknown>>)
            .map((r) => {
              if (!r || typeof r !== 'object') return null;
              const text = typeof r.text === 'string' ? r.text.trim() : '';
              const because = typeof r.because === 'string' ? r.because.trim() : '';
              const triggers = typeof r.triggers === 'string' ? r.triggers.trim() : '';
              // 措辞模板:because 有值时拼进正文,注入端不用再拼
              return text ? { text: because ? `禁止/必须: ${text}(${because})` : text, because, triggers } : null;
            })
            .filter((r): r is { text: string; because: string; triggers: string } => r !== null)
        : [];
      const triples = Array.isArray(obj.triples)
        ? obj.triples
            .map((t) => {
              if (!t || typeof t !== 'object') return null;
              const r = t as Record<string, unknown>;
              const s = typeof r.s === 'string' ? r.s.trim() : '';
              const p = typeof r.p === 'string' ? r.p.trim() : '';
              const o = typeof r.o === 'string' ? r.o.trim() : '';
              return s && p && o ? { s, p, o } : null;
            })
            .filter((t): t is { s: string; p: string; o: string } => t !== null)
        : [];
      const lessons = parseFactArray(obj.lessons).filter((l) => l.importance >= 5 || l.text.length > 10);
      return { facts, projectFacts, rules, lessons, triples };
    } catch {
      return empty;
    }
  }
  // 兼容老格式(纯 facts [])
  return { facts: parseFactsLegacy(s).map((text) => ({ text, importance: 5 })), projectFacts: [], rules: [], lessons: [], triples: [] };
}

function parseFactsLegacy(s: string): string[] {
  const lo = s.indexOf('[');
  const hi = s.lastIndexOf(']');
  if (lo < 0 || hi <= lo) return [];
  try {
    const arr = JSON.parse(s.slice(lo, hi + 1)) as unknown[];
    return arr.filter((x): x is string => typeof x === 'string').map((x) => x.trim());
  } catch {
    return [];
  }
}

// ── 记忆模糊去重:文本相似度(embedding 不可用时的降级方案)──
// 1. 规范化:去"用户"前缀、去括号注释、去空格、转小写
// 2. 包含关系:短串是长串的子串 → 按长度比算相似度
// 3. bigram Jaccard:中文按字 bigram、英文按单词,集合交集比
// 取 max(包含比, Jaccard) 作为最终相似度,适配 5-30 字的短记忆。
function textSimilarity(aRaw: string, bRaw: string): number {
  const norm = (s: string): string => {
    let r = s.replace(/^用户/, '').trim();
    r = r.replace(/[（(].*?[)）]/g, '');
    r = r.replace(/\s+/g, '').toLowerCase();
    return r;
  };
  const a = norm(aRaw);
  const b = norm(bRaw);
  if (!a || !b) return 0;
  // 包含关系:短的是长的子串
  if (a.includes(b) || b.includes(a)) {
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    return shorter > 3 ? shorter / longer : 0;
  }
  // bigram Jaccard
  const tokens = (s: string): Set<string> => {
    const t = new Set<string>();
    for (const w of s.match(/[a-z0-9]+/g) ?? []) t.add(w);
    for (let i = 0; i < s.length - 1; i++) t.add(s.slice(i, i + 2));
    return t;
  };
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

// ── 跨引擎切换上下文摘要 ──
// 从已有 turns 生成一段紧凑的摘要,让新引擎理解"之前做了什么"。
// 纯文本格式(Direct → CLI 或 CLI → Direct 都能用),不依赖 LLM 调用(避免切引擎时还要等 API)。
// 最近 N 轮保留原文(prompt 截断 200 字 + answer 截断 500 字),更早的只留 prompt 第一句。
function buildCrossEngineSummary(turns: Turn[], fromEngine: EngineKind): string {
  const MAX_TURNS = 8;        // 最多取最近 8 轮
  const PROMPT_TRUNC = 200;   // 每轮 prompt 截断
  const ANSWER_TRUNC = 500;   // 每轮 answer 截断
  const recent = turns.slice(-MAX_TURNS);
  const lines: string[] = [
    `# 跨引擎上下文(从 ${fromEngine} 切换而来)`,
    `以下是之前会话的最近 ${recent.length} 轮摘要,请基于此继续。`,
    '',
  ];
  for (let i = 0; i < recent.length; i++) {
    const t = recent[i];
    const p = (t.prompt || '').slice(0, PROMPT_TRUNC);
    const a = (t.answer || '').slice(0, ANSWER_TRUNC);
    if (!p && !a) continue;
    lines.push(`## 第 ${i + 1} 轮`);
    if (p) lines.push(`用户: ${p}${t.prompt.length > PROMPT_TRUNC ? '…' : ''}`);
    if (a) lines.push(`助手: ${a}${t.answer.length > ANSWER_TRUNC ? '…' : ''}`);
    lines.push('');
  }
  return lines.join('\n');
}
