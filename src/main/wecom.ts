// 企业微信智能机器人 WebSocket 长连接桥接模块 / WeCom AI Bot WebSocket bridge.
//
// 接收企业微信消息 → 路由到 TaskManager(Direct 引擎)处理 → 回复到企信。
// Uses @wecom/aibot-node-sdk WSClient for the long-connection protocol.
import { WSClient, WSAuthFailureError, WSReconnectExhaustedError } from '@wecom/aibot-node-sdk';
import type { WsFrame, TextMessage, VoiceMessage, WsFrameHeaders } from '@wecom/aibot-node-sdk';
import os from 'node:os';
import fsp from 'node:fs/promises';
import nodePath from 'node:path';
import type { TaskManager } from './TaskManager';
import type { Conversation } from '../shared/types';
import { getSettings } from './settings';
import * as store from './store';
import { loadSkillBody, listSkills } from './skills';

// wecom 文件日志:安装版(npm start 之外)看不到 stdout,连接失败/收包情况会被
// 静默吞掉(macOS 安装版"消息没反应"排查需要)。写到 userData/wecom.log,500KB 轮转。
// File logger for packaged builds where stdout is invisible. Rotates at 500KB.
let _logFd: number | null = null;
function wlog(...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] ${args.map(a => (a instanceof Error ? a.stack ?? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  console.log('[wecom]', ...args);
  try {
    // lazy import cycle-safe:用 electron app 于文件模块顶部已就绪
    const { app } = require('electron');
    const p = nodePath.join(app.getPath('userData'), 'wecom.log');
    const fsp_ = require('node:fs');
    try { if (fsp_.statSync(p).size > 500_000) fsp_.renameSync(p, p + '.old'); } catch { /* 不存在 */ }
    fsp_.appendFileSync(p, line);
  } catch { /* ignore */ }
}

type WeComStatusEv = { type: string; data?: unknown };

/**
 * 被动回复窗口的保守存活时间。
 *
 * aibot_respond_msg 按 req_id 绑定用户消息,窗口由企微服务端控制(实际约 5s 起,
 * 长任务场景常见几秒即失效)。这里取偏保守的 60s:真过期了兜底也会失败,
 * 但反过来「明明还在有效期内却不试」会白白丢掉唯一的兜底机会。
 * / Conservative TTL for the passive reply window.
 */
const PASSIVE_FRAME_TTL_MS = 60_000;

/**
 * wecomKey → 主动推送用的 chatid。
 *
 * handleIncoming 里的编码规则(唯一来源):
 *   群聊 `wecom:group:<chatid>` / 单聊 `wecom:<userid>`
 * 主动推送 sendMessage 的 chatid 参数:单聊填 userid,群聊填群 chatid。
 * 单聊分支不能简单取冒号后段 —— userid 本身可能含冒号,只剥前缀。
 * / Derive the chatid for active push from a wecomKey (single source of truth).
 */
function wecomChatIdOf(wecomKey: string): string | null {
  const GROUP = 'wecom:group:';
  if (wecomKey.startsWith(GROUP)) return wecomKey.slice(GROUP.length) || null;
  const DM = 'wecom:';
  if (wecomKey.startsWith(DM)) return wecomKey.slice(DM.length) || null;
  return null;
}

class WeComBridge {
  private ws: WSClient | null = null;
  private taskManager: TaskManager | null = null;
  private _connected = false;
  /** wecomKey → convId 映射(内存缓存,启动时从 SQLite 重建)。 */
  // / wecomKey → convId mapping (in-memory cache, rebuilt from SQLite on start).
  private wecomSessions = new Map<string, string>();
  /** wecomKey → 最近一条可回复 frame(被动回复通道有时效,仅工具回发文件用)。 */
  // / wecomKey → latest replyable frame (passive reply channel; used for file send).
  private lastFrames = new Map<string, WsFrameHeaders>();
  /** wecomKey → 该 frame 的收包时间戳(判断被动回复窗口是否还开着)。 */
  // / wecomKey → arrival time of lastFrames entry (passive-window freshness check).
  private lastFrameAt = new Map<string, number>();
  /** 最近活跃会话的 wecomKey(最后收到消息的那个),工具回发文件用。 */
  // / wecomKey of the most recent chat (last message received); used by file send.
  private activeWecomKey: string | null = null;
  /** per-userKey 串行队列,保证同一用户的消息按顺序处理。 */
  // / Per-userKey serial queue: messages from the same user are processed in order.
  private userQueues = new Map<string, Promise<void>>();
  /** 最后一次收到**任何**入站帧的时间(看门狗判活用的唯一真值,不信 SDK 的 connected 标志)。 */
  // / Timestamp of the last inbound frame — the only trustworthy liveness signal.
  private lastInboundAt = Date.now();
  /**
   * 流式占位帧的未收尾标记流。
   * handleSlashCommand 里的 skill 提示帧先于 processMessage 的占位帧账本建立,
   * 用这个跨方法标记把它接上 —— 否则 isSkillInvocation 分支跳过发占位帧、
   * placeholderSent 恒 false,finally 兜底不触发,「📦 已加载技能…⏳ 正在执行…」
   * 气泡会永久悬挂。
   * / Propagate "a placeholder was already emitted" across methods.
   */
  private pendingPlaceholder = new Set<string>();

  /** 连接看门狗定时器。 */
  // / Connection watchdog timer.
  private watchdogTimer: NodeJS.Timeout | null = null;
  /**
   * 正在主动停止(用户关闭开关/应用退出)。
   * 断开事件里靠它区分「服务端踢我(要重连)」和「我自己要停(不能重连)」——
   * 否则 stop→disconnected→restart 会变成死循环。
   * / Distinguishes an intentional stop from a server-initiated kick.
   */
  private _stopping = false;
  private static readonly MAX_SESSIONS_PER_USER = 5;
  /**
   * 看门狗:连续多久收不到任何入站帧就判定连接已死。
   * 心跳 30s 一次,取 90s(≈3 个心跳周期):正常连接必然有心跳 ack 回包,
   * 静默 90s 只可能是僵尸连接。别调太小 —— 空闲时唯一入站帧就是心跳 ack。
   * / Idle threshold before declaring the connection dead (~3 heartbeat intervals).
   */
  private static readonly WATCHDOG_IDLE_MS = 90_000;
  /** 看门狗自检间隔。 */
  // / Watchdog check interval.
  private static readonly WATCHDOG_TICK_MS = 30_000;

  setTaskManager(tm: TaskManager): void {
    this.taskManager = tm;
    // 启动时从 SQLite 恢复 wecomSessions 映射 / Rebuild wecomSessions from SQLite.
    this.rebuildSessionIndex();
  }

  /** 从 TaskManager 的所有会话中,重建 wecomKey → convId 映射。 */
  // / Rebuild wecomKey → convId map from all conversations in TaskManager.
  private rebuildSessionIndex(): void {
    if (!this.taskManager) return;
    const convs = this.taskManager.list();
    for (let i = convs.length - 1; i >= 0; i--) {
      const c = convs[i];
      if (c.wecomKey && !this.wecomSessions.has(c.wecomKey)) {
        this.wecomSessions.set(c.wecomKey, c.id);
      }
    }
    wlog(`session index restored: ${this.wecomSessions.size} mappings`);
  }

  /** 查找 wecomKey 对应的会话:先查内存 Map,miss 时查 SQLite fallback。 */
  // / Find conv by wecomKey: memory Map first, SQLite fallback on miss.
  private findConvByWecomKey(key: string): Conversation | undefined {
    const cachedId = this.wecomSessions.get(key);
    if (cachedId) {
      const conv = this.taskManager?.get(cachedId);
      if (conv) return conv;
    }
    if (!this.taskManager) return undefined;
    const convs = this.taskManager.list();
    for (let i = convs.length - 1; i >= 0; i--) {
      if (convs[i].wecomKey === key) {
        this.wecomSessions.set(key, convs[i].id);
        return convs[i];
      }
    }
    return undefined;
  }

  /** 列出指定 wecomKey 的所有历史会话(按最近活动排序)。 */
  // / List all conversations for a wecomKey, sorted by recent activity.
  private listUserConversations(key: string): Conversation[] {
    if (!this.taskManager) return [];
    return this.taskManager.list()
      .filter(c => c.wecomKey === key)
      .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  }

  /** 获取或创建会话(含淘汰逻辑)。 */
  // / Get-or-create conversation (with eviction).
  private getOrCreateConv(key: string, cwd: string, engine?: string): Conversation {
    let conv = this.findConvByWecomKey(key);
    if (conv) return conv;

    const userConvs = this.listUserConversations(key);
    while (userConvs.length >= WeComBridge.MAX_SESSIONS_PER_USER) {
      const oldest = userConvs.pop()!;
      try {
        this.taskManager?.deleteConversation(oldest.id);
        console.log(`[wecom] evict old session: ${oldest.id} (${key})`);
      } catch { /* ignore */ }
    }

    conv = this.taskManager!.newConversation(cwd, engine as any);
    conv.wecomKey = key;
    // 频道级模型覆盖 / Channel-level model overrides.
    const cfg = getSettings().wecomBot;
    if (cfg.model) conv.model = cfg.model;
    conv.subAgentModel = cfg.subAgentModel || null;
    store.saveConversation(conv); // 持久化 wecomKey,重启后可恢复 / Persist wecomKey for restart recovery
    this.wecomSessions.set(key, conv.id);
    return conv;
  }

  /** per-userKey 串行队列:保证同一用户的消息按顺序处理。 */
  // / Per-userKey serial queue: ensures ordered message processing.
  private enqueue(userKey: string, task: () => Promise<void>): void {
    const prev = this.userQueues.get(userKey) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.userQueues.set(userKey, next);
    next.finally(() => {
      if (this.userQueues.get(userKey) === next) {
        this.userQueues.delete(userKey);
      }
    });
  }

  /** 淘汰超额会话(仅保留最近 MAX_SESSIONS_PER_USER 条)。 */
  // / Evict excess conversations.
  private evictIfNeeded(wecomKey: string): void {
    const convs = this.listUserConversations(wecomKey);
    if (convs.length <= WeComBridge.MAX_SESSIONS_PER_USER) return;
    for (let i = WeComBridge.MAX_SESSIONS_PER_USER; i < convs.length; i++) {
      try {
        this.taskManager?.deleteConversation(convs[i].id);
        console.log(`[wecom] evict old session: ${convs[i].id} (${wecomKey})`);
      } catch { /* ignore */ }
    }
  }

  /**
   * 连接是否可用于发送。
   *
   * 不能只读 `_connected`:那是 SDK 事件推来的缓存值,僵尸连接下它会是 true
   * (SDK 遇到 disconnected_event 或掉心跳都不保证会翻它),导致发送侧以为一切正常、
   * 实际消息石沉大海。这里叠加「最近是否真的还有入站帧」这道实时判据。
   * / Liveness = authenticated flag AND recent inbound traffic.
   */
  get connected(): boolean {
    if (!this._connected || !this.ws) return false;
    // 空闲时心跳 ack 是唯一入站帧,静默超过窗口就认为链路已死
    return Date.now() - this.lastInboundAt <= WeComBridge.WATCHDOG_IDLE_MS;
  }
  get pendingCount(): number { return 0; } // 当前无流式 pending 追踪(非流式 send 完即回复)

  /**
   * 连接看门狗:检测并修复「僵尸连接」。
   *
   * 为什么必须自己兜(2026-12-18 用户实测「重启才好」):
   *   SDK 有两条永久静默失效路径,任何一条命中后进程再也不收消息:
   *   ① `disconnected_event`(服务端告知"有新连接建立,本连接即将被断开")→ SDK 把
   *      isManualClose 置 true、terminate socket、`started = false`,**且不重连**。
   *      之后 ws 实例还在、`_connected` 我们这边可能仍是 true,但永远收不到帧。
   *   ② 半开连接:SDK 声明了 `maxMissedPong = 2`,但代码里 `missedPongCount` 只被
   *      重置、**从未递增也从未参与判定** → 心跳丢了也发现不了,socket 静默死亡。
   *   两种情况下都只有重启 app 才能恢复,用户体感就是"突然没反应了"。
   *
   * 判据用「最后一次收到入站帧的时间」而不是 SDK 的 connected 标志:后者正是会骗人的那层。
   * Watchdog: repair zombie connections that the SDK never recovers from.
   */
  private startWatchdog(): void {
    this.stopWatchdog();
    this.lastInboundAt = Date.now();
    this.watchdogTimer = setInterval(() => {
      const cfg = getSettings().wecomBot;
      if (!cfg.enabled) return;
      if (!this.ws) {
        // 实例都被清了(从未 start 成功)但配置是启用的 → 补一次
        wlog('watchdog: ws 实例缺失,尝试重建');
        void this.restart();
        return;
      }
      // 心跳间隔 30s,给两个心跳周期 + 余量;期间零入站 = 连接已死
      const idleMs = Date.now() - this.lastInboundAt;
      if (idleMs > WeComBridge.WATCHDOG_IDLE_MS) {
        wlog(`watchdog: ${Math.round(idleMs / 1000)}s 无任何入站帧(疑似僵尸连接),强制重连`);
        this.broadcast({ type: 'reconnecting', data: { attempt: 1, reason: 'watchdog' } });
        void this.restart();
      }
    }, WeComBridge.WATCHDOG_TICK_MS);
    (this.watchdogTimer as { unref?: () => void }).unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /** 重建连接(stop 清实例 + start 重新认证),看门狗/服务端断开都用这条唯一出口。 */
  // / Single rebuild path used by both the watchdog and server-initiated disconnect.
  private async restart(): Promise<void> {
    try {
      this.stop();
    } catch { /* ignore */ }
    // stop() 用 queueMicrotask 清 _stopping,这里必须等它跑完再 start,
    // 否则新连接的 disconnected 回调会把「自己在重连」误判成服务端踢人 → 无限重建。
    await new Promise<void>((r) => queueMicrotask(r));
    const r = await this.start();
    wlog('restart →', r.ok ? 'ok' : `fail: ${r.error}`);
  }

  // ── 启动连接 / Start connection ──
  async start(): Promise<{ ok: boolean; error?: string }> {
    const cfg = getSettings().wecomBot;
    if (!cfg.enabled) return { ok: false, error: 'wecomBot.enabled = false' };
    if (!cfg.botId || !cfg.secret) return { ok: false, error: 'botId 或 secret 为空' };
    if (!this.taskManager) return { ok: false, error: 'TaskManager 未初始化' };

    // 已连接 → 先断开 / Already connected → disconnect first
    if (this.ws) this.stop();

    try {
      this.ws = new WSClient({
        botId: cfg.botId,
        secret: cfg.secret,
        maxReconnectAttempts: -1,    // 无限重连 / infinite reconnect
        maxAuthFailureAttempts: 5,
        heartbeatInterval: 30_000,
        reconnectInterval: 2_000,
      });
      this.setupHandlers();
      this.ws.connect();
      this.lastInboundAt = Date.now();
      this.startWatchdog();
      wlog('connect() started, botId=' + cfg.botId);
      return { ok: true };
    } catch (e: any) {
      this.broadcast({ type: 'error', data: { message: e.message } });
      return { ok: false, error: e.message };
    }
  }

  // ── 断开 / Disconnect ──
  stop(): { ok: boolean } {
    this._stopping = true;
    this.stopWatchdog();
    if (this.ws) {
      try { this.ws.disconnect(); } catch { /* ignore */ }
      this.ws = null;
    }
    this._connected = false;
    this.broadcast({ type: 'disconnected' });
    // 下一轮 start()/restart() 会把它清掉(用 queueMicrotask 让同步的 disconnected
    // 回调先跑完,避免 stop→disconnected 里误判成「服务端踢我」又重连)。
    queueMicrotask(() => { this._stopping = false; });
    return { ok: true };
  }

  // ── 事件绑定 / Wire WSClient events ──
  private setupHandlers(): void {
    if (!this.ws) return;
    const ws = this.ws;

    // 文本消息 / Text message
    ws.on('message.text', (data: WsFrame<TextMessage>) => {
      this.lastInboundAt = Date.now();
      this.handleIncoming(data).catch((e) => wlog('handleIncoming:', e));
    });

    // 语音消息(SDK 已转文本)/ Voice message (SDK provides transcribed text)
    ws.on('message.voice', (data: WsFrame<VoiceMessage>) => {
      this.lastInboundAt = Date.now();
      const voiceBody = data.body;
      if (voiceBody?.voice?.content) {
        // 语音转文本 → 当文本消息处理
        const asText: WsFrame<TextMessage> = {
          ...data,
          body: {
            ...voiceBody,
            msgtype: 'text' as any,
            text: { content: voiceBody.voice.content },
          } as any,
        };
        this.handleIncoming(asText).catch((e) => wlog('voice:', e));
      }
    });

    // 连接建立(认证前)/ Connected (pre-auth)
    ws.on('connected', () => {
      this.broadcast({ type: 'connecting' });
    });

    // 认证成功 / Authenticated
    ws.on('authenticated', () => {
      this._connected = true;
      this.broadcast({ type: 'connected' });
      wlog('WebSocket connected and authenticated');
    });

    // 断开 / Disconnected
    ws.on('disconnected', (reason: string) => {
      this._connected = false;
      this.broadcast({ type: 'disconnected', data: { reason } });
      // 服务端因「有新连接建立」踢掉本连接时,SDK 会置 started=false 且**不再重连**。
      // 这种情况下我们若只是把 _connected 置 false,v4 就永久静默失效(用户报的
      // 「发消息没反应,要重启才行」)。这里主动重建,把恢复权拿回自己手里。
      // Rebuild on server-initiated disconnect: the SDK refuses to reconnect itself.
      const kicked = /new connection|服务端|disconnect/i.test(reason)
        && this.ws !== null && !this._stopping;
      if (kicked) {
        wlog('disconnected:', reason, '→ 主动重建连接');
        setTimeout(() => { if (!this._stopping) void this.restart(); }, 1_000);
      }
    });

    // 重连中 / Reconnecting
    ws.on('reconnecting', (attempt: number) => {
      this._connected = false;
      this.broadcast({ type: 'reconnecting', data: { attempt } });
    });

    // 错误 / Error
    ws.on('error', (err: Error) => {
      if (err instanceof WSAuthFailureError) {
        this.broadcast({ type: 'error', data: { message: '认证失败:botId/secret 可能错误' } });
      } else if (err instanceof WSReconnectExhaustedError) {
        this.broadcast({ type: 'error', data: { message: '重连次数用尽' } });
      } else {
        this.broadcast({ type: 'error', data: { message: err.message } });
      }
      wlog('error:', err.message, err);
    });
  }

  // ── 斜杠指令处理 / Slash command handling ──
  // / Users send /new, /reset, /list, /switch, /context, /skills in WeCom to manage sessions.
  // / Returns true if handled (reply sent); false if the message should flow to the agent (skill invocation).
  private async handleSlashCommand(
    text: string, wecomKey: string, frame: WsFrameHeaders, streamId: string,
  ): Promise<boolean> {
    const parts = text.toLowerCase().trim().split(/\s+/);
    const command = parts[0];

    switch (command) {
      case '/new': {
        const cfg = getSettings().wecomBot;
        const cwd = cfg.defaultCwd || os.homedir();
        const conv = this.taskManager!.newConversation(cwd, cfg.engine);
        conv.wecomKey = wecomKey;
        if (cfg.model) conv.model = cfg.model;
        conv.subAgentModel = cfg.subAgentModel || null;
        store.saveConversation(conv); // 持久化 wecomKey / Persist wecomKey
        this.wecomSessions.set(wecomKey, conv.id);
        this.evictIfNeeded(wecomKey);
        await this.replyFinal(frame, streamId, '✅ 已开启新对话');
        return true;
      }
      case '/reset': {
        const conv = this.findConvByWecomKey(wecomKey);
        if (conv) {
          this.taskManager!.clearConversation(conv.id);
          await this.replyFinal(frame, streamId, '✅ 已清空当前对话上下文');
        } else {
          await this.replyFinal(frame, streamId, '当前没有活跃会话');
        }
        return true;
      }
      case '/list': {
        const convs = this.listUserConversations(wecomKey).slice(0, 5);
        if (convs.length === 0) {
          await this.replyFinal(frame, streamId, '暂无历史会话');
          return true;
        }
        const lines = convs.map((c, i) => {
          const time = new Date(c.updatedAt || c.createdAt).toLocaleString('zh-CN');
          const title = c.customTitle || c.turns[0]?.prompt?.slice(0, 30) || '新对话';
          const active = this.wecomSessions.get(wecomKey) === c.id ? ' ← 当前' : '';
          return `${i + 1}. ${title}\n   ${time} · ${c.turns.length} 轮${active}`;
        });
        await this.replyFinal(frame, streamId, `📋 会话列表:\n\n${lines.join('\n\n')}\n\n输入 /switch <编号> 切换`);
        return true;
      }
      case '/switch': {
        const idx = parseInt(parts[1], 10) - 1;
        const convs = this.listUserConversations(wecomKey);
        if (isNaN(idx) || idx < 0 || idx >= convs.length) {
          await this.replyFinal(frame, streamId, '❌ 无效编号,输入 /list 查看可用会话');
          return true;
        }
        const target = convs[idx];
        this.wecomSessions.set(wecomKey, target.id);
        const title = target.customTitle || target.turns[0]?.prompt?.slice(0, 30) || '新对话';
        await this.replyFinal(frame, streamId, `✅ 已切换到: ${title}`);
        return true;
      }
      case '/context': {
        const conv = this.findConvByWecomKey(wecomKey);
        if (!conv) {
          await this.replyFinal(frame, streamId, '当前没有活跃会话');
          return true;
        }
        const time = new Date(conv.createdAt).toLocaleString('zh-CN');
        await this.replyFinal(frame, streamId,
          `📊 当前会话信息:\n\n` +
          `创建时间: ${time}\n` +
          `对话轮次: ${conv.turns.length}\n` +
          `Token 用量: ${conv.tokens}\n` +
          `累计费用: $${conv.cost.toFixed(4)}\n` +
          `工作目录: ${conv.cwd}`
        );
        return true;
      }
      case '/skills': {
        const skills = listSkills();
        if (skills.length === 0) {
          await this.replyFinal(frame, streamId, '暂无可用 Skill\n\nSkill 目录:\n~/.claude/commands/\n~/.codex/skills/\n<plugin>/commands/');
          return true;
        }
        const lines = skills.slice(0, 20).map((s, i) => {
          const desc = s.description ? ` — ${s.description.slice(0, 40)}` : '';
          return `${i + 1}. \`/${s.name}\`${desc}`;
        });
        const hint = skills.length > 20 ? `\n\n(仅显示前 20 个,共 ${skills.length} 个)` : '';
        await this.replyFinal(frame, streamId, `📋 可用 Skill:\n\n${lines.join('\n')}${hint}\n\n发送 /<skill名> 来调用`);
        return true;
      }
      default: {
        // 检查是否是 skill 调用(如 /review, /deploy 等)。
        // / Check if this is a skill invocation (e.g. /review, /deploy).
        const skillMatch = command.match(/^\/([\w-]+)/);
        if (skillMatch) {
          const body = loadSkillBody(skillMatch[1]);
          if (body != null) {
            // 使用计数(与 TaskManager 的 /name 注入同口径):企微侧的显式调用也算"用过"。
            try { store.recordSkillUse(skillMatch[1]); } catch { /* 计数 best-effort */ }
            // 是 skill → 提示用户已加载,然后让消息走 agent。
            // / Is a skill → notify user, then let the message flow to agent.
            const cfg = getSettings().wecomBot;
            if (cfg.streamReply && this.ws) {
              try {
                await this.ws!.replyStreamNonBlocking(frame, streamId, `📦 已加载技能: ${skillMatch[1]}\n⏳ 正在执行…`, false);
                // 这个气泡已经发出去了,后续 processMessage 必须负责给它 finish=true。
                // / Remember the open placeholder so the agent path finishes it.
                this.pendingPlaceholder.add(streamId);
              } catch { /* ignore */ }
            }
            return false;
          }
        }
        await this.replyFinal(frame, streamId,
          '可用指令:\n' +
          '/new — 开启新对话\n' +
          '/reset — 清空当前对话上下文\n' +
          '/list — 查看历史会话\n' +
          '/switch <编号> — 切换到指定会话\n' +
          '/context — 查看当前会话信息\n' +
          '/skills — 查看可用 Skill\n' +
          '/<skill名> — 调用指定 Skill'
        );
        return true;
      }
    }
  }

  // ── 处理收到的企信消息 → 路由到 TaskManager ──
  private async handleIncoming(frame: WsFrame<TextMessage>): Promise<void> {
    if (!this.ws || !this.taskManager) { wlog('handleIncoming dropped: ws/taskManager is null'); return; }
    const body = frame.body;
    if (!body) return;

    const reqId = frame.headers.req_id;
    const text = body.text?.content?.trim();
    if (!text) return;
    wlog(`message received reqId=${reqId} text=${text.slice(0, 100)}`);

    const cfg = getSettings().wecomBot;
    const userid = body.from?.userid || 'unknown';
    const chatid = body.chatid || userid;
    // 群聊按 chatid 共享会话,单聊按 userid 隔离。
    // / Group chats share a conv per chatid; DMs per userid.
    const isGroup = body.chattype === 'group';
    const wecomKey = isGroup ? `wecom:group:${chatid}` : `wecom:${userid}`;

    const streamId = `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const replyFrame: WsFrameHeaders = { headers: frame.headers };
    // 存最近 frame 供工具被动回复(wecom_send_file 用,被动通道有时效限制)
    // / Keep latest frame for passive replies from tools (has expiry window).
    this.lastFrames.set(wecomKey, replyFrame);
    this.lastFrameAt.set(wecomKey, Date.now());
    this.activeWecomKey = wecomKey;

    // ── 斜杠指令(同步快速回复,不走 Agent)或 Skill 调用 ──
    // / Slash commands (fast reply) or skill invocations (flow to agent).
    if (text.startsWith('/')) {
      const handled = await this.handleSlashCommand(text, wecomKey, replyFrame, streamId);
      if (handled) return; // 命令已处理(已回复)
      // handled === false → 是 skill 调用,继续走 agent
    }

    // ── 入 per-user 串行队列:同一用户的消息按顺序处理 ──
    // / Enqueue to per-user serial queue for ordered processing.
    this.enqueue(wecomKey, () =>
      this.processMessage(frame, text, wecomKey, userid, chatid, replyFrame, streamId)
    );
  }

  // ── 后台处理:实际执行 Agent 调用和企信回复 ──
  // / Background processing: actual agent invocation and WeCom reply.
  private async processMessage(
    frame: WsFrame<TextMessage>,
    text: string,
    wecomKey: string,
    userid: string,
    chatid: string,
    replyFrame: WsFrameHeaders,
    streamId: string,
  ): Promise<void> {
    if (!this.ws || !this.taskManager) return;
    const cfg = getSettings().wecomBot;

    // ── 获取或创建会话(含 fallback + 淘汰) ──
    // / Get-or-create conversation.
    const cwd = cfg.defaultCwd || os.homedir();
    const conv = this.getOrCreateConv(wecomKey, cwd, cfg.engine);
    const convId = conv.id;

    this.broadcast({
      type: 'message_received',
      data: { userid, chatid, text: text.slice(0, 100), chattype: frame.body?.chattype },
    });

    // ── 流式占位帧与收尾账本 ──
    // 送出 `⏳ 正在思考…`(finish=false)就欠一个 finish=true 终态帧。
    // 标志必须在发帧之前声明:所有出口(含 finally 兜底)都靠它判断该不该收尾。
    // / Ledger for the streaming placeholder: emitting it creates a debt that
    // every exit path must settle exactly once.
    let placeholderSent = this.pendingPlaceholder.delete(streamId);
    let finished = false;
    const finish = async (c: string): Promise<void> => {
      if (finished) return;
      finished = true;
      await this.replyFinal(replyFrame, streamId, c);
      this.broadcast({ type: 'message_replied', data: { userid, chatid } });
    };

    // 流式模式:先发"思考中"首帧(skill 调用已在 handleSlashCommand 发过提示,跳过)。
    // / Stream mode: send "thinking" first frame (skill invocations already showed a hint).
    const isSkillInvocation = text.startsWith('/') && loadSkillBody(text.match(/^\/([\w-]+)/)?.[1] ?? '') != null;
    if (cfg.streamReply && this.ws && !isSkillInvocation) {
      try {
        await this.ws.replyStreamNonBlocking(replyFrame, streamId, '⏳ 正在思考…', false);
        placeholderSent = true; // 送出占位帧 = 欠一个 finish,后面所有出口都要还
      } catch (e) {
        wlog('stream first frame failed:', e);
      }
    }

    // 本轮 dispatch 前的轮次基线:收尾时只认「本轮新产出的 turn」。
    // / Baseline turn count: only turns produced by THIS dispatch count as the answer.
    const turnsBefore = this.taskManager.get(convId)?.turns.length ?? 0;

    try {
      // send() 内部 await engine.run(),返回时引擎处理完毕
      // / send() awaits engine.run(); when it resolves the answer is ready
      await this.taskManager.send(convId, text);

      // ── 收尾:务必发出 finish=true 终态帧 ──
      //
      // 2026-12-18 用户报「任务做完后,正在思考那个要去掉,有时候会去不掉」。
      // 根因:上面先发了 `⏳ 正在思考…`(finish=false),而收尾旧代码有三条
      // 静默 return —— `!updated` / `!lastTurn` / 「error 和 answer 都为空」——
      // 它们都不发任何 finish 帧,占位帧就永久悬挂在聊天里。最常见的触发是
      // 「本轮被打断」:用户在企微又发一条消息(sendCore 走 running→cancel)、
      // 或在桌面端点了停止,被取消的 turn 里 answer 与 error 都是空。
      // / Every path must emit a finish frame; a placeholder left unfinished hangs forever.
      let content = '';
      try {
        const updated = this.taskManager.get(convId);
        const lastTurn = updated?.turns[updated.turns.length - 1];
        // 只认本轮新增的 turn:旧代码只看「最后一条」,一旦本轮没 push turn
        // (空 prompt / 提前 return),会把上一轮的答案重发一遍。
        // / Guard against re-sending the previous turn's answer.
        const produced = !!updated && updated.turns.length > turnsBefore && !!lastTurn;
        if (produced) {
          if (lastTurn.error) content = `❌ ${lastTurn.error}`;
          else if (lastTurn.answer) content = lastTurn.answer;
        }
      } catch (e: any) {
        wlog('collect answer failed:', e);
      }

      if (!content) {
        // 被停止/被打断/未产出 → 仍要给占位帧一个明确的终态,而不是让它一直转。
        // / Give the placeholder an explicit terminal state instead of leaving it spinning.
        content = '⏹ 本轮已结束,但没有产出回复(任务被停止,或被新消息打断)。';
      }
      await finish(content);
    } catch (e: any) {
      wlog('Agent error:', e);
      await finish(`❌ 内部错误: ${e.message}`);
    } finally {
      // 兜底:任何未预料的抛错(上面 catch 之外)也不许让占位帧悬着。
      // / Safety net: no exit path may leave the placeholder unfinished.
      if (placeholderSent && !finished) {
        try {
          await finish('⏹ 本轮已异常结束,未产出回复。');
        } catch { /* 连接已断,无处可发 */ }
      }
    }
  }

  /** 将磁盘文件发送到最近活跃的企业微信会话(上传临时素材 + 主动推送媒体)。 */
  // / Send a file to the most recent WeCom chat (uploadMedia + proactive send).
  async sendFileToActiveChat(filePath: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.activeWecomKey) return { ok: false, error: '没有活跃的企业微信会话' };
    return this.sendFileToChat(this.activeWecomKey, filePath);
  }

  /**
   * 按会话精确定位发送(工具侧首选)。
   *
   * 为什么不能用 sendFileToActiveChat(2026-12-18 串台根因):
   *   activeWecomKey 是**全局单值**,等于「最后收到消息的那个会话」。
   *   A 用户的 agent 还在跑时 B 用户发了一条消息 → activeWecomKey 变成 B,
   *   随后 A 的工具调 sendFileToActiveChat 就把 A 的文件发给了 B。
   *   多用户/多群并发时必现。这里按 conv → wecomKey 精确反查。
   * / Target by conversation id instead of the global "last active" key.
   */
  async sendFileToConv(convId: string | undefined, filePath: string): Promise<{ ok: boolean; error?: string }> {
    if (!convId) return { ok: false, error: '会话 id 缺失,无法定位企业微信会话' };
    const key = this.wecomKeyOfConv(convId);
    if (!key) return { ok: false, error: '该会话不是企业微信会话,或映射尚未建立' };
    return this.sendFileToChat(key, filePath);
  }

  /** 按会话 id 反查 wecomKey(工具侧精确定位用,不依赖「最近活跃」)。 */
  // / Reverse-lookup wecomKey by conversation id (precise targeting from tools).
  wecomKeyOfConv(convId: string): string | null {
    for (const [key, id] of this.wecomSessions) {
      if (id === convId) return key;
    }
    // 内存 Map 可能未命中(重启后由 rebuildSessionIndex 填,但极端情况下漏)→ 查 TaskManager
    const c = this.taskManager?.get(convId);
    return c?.wecomKey ?? null;
  }

  /**
   * 将磁盘文件发送到指定 wecomKey 的会话(上传临时素材 + 主动推送媒体)。
   *
   * 为什么不用被动回复 replyMedia(2026-12-18 根因):
   *   aibot_respond_msg 的被动通道按 req_id 绑定,且每个 req_id 的回复是一个
   *   串行队列(WSConnectionManager.sendReply → processReplyQueue:每条发出后必须
   *   等到服务端回执才发下一条,回执超时 5s 才算完)。
   *   而 agent 在回答前就已经用同一个 replyFrame 发过「⏳ 正在思考…」和流式帧
   *   (processMessage 里 replyStreamNonBlocking(replyFrame, streamId, ...))。
   *   等 agent 跑完、工具再去 replyMedia 时,这个 req_id 上已经压着一串未回执的帧,
   *   文件帧排在它们后面;企微对被动回复有严格时效(用户消息触发的回复窗口),
   *   过窗后服务端不再接受 → 表现为「一直在尝试,文件始终发不出来」。
   *   上传(uploadMedia,走 aibot_upload_media_* 自建 req_id)其实一直是成功的,
   *   卡死只发生在最后一步 replyMedia。
   *
   * 改走 aibot_send_msg 主动推送通道(sendMediaMessage):自带新 req_id,
   * 不排在被动回复队列后面,也不受被动回复窗口限制。
   * Active push uses its own req_id, so it neither queues behind the passive
   * reply stream nor expires with the passive window.
   */
  async sendFileToChat(wecomKey: string, filePath: string): Promise<{ ok: boolean; error?: string }> {
    // 连接已死(僵尸连接)时先自愈再发:否则用户看到的是「未连接」,
    // 得手动重启 app 才行 —— 正是这条路径让「重启才好」变成唯一出路。
    // / Self-heal before sending so the user never has to restart the app.
    if (!this.connected) {
      wlog('sendFileToChat: 连接不可用,先尝试重连');
      await this.restart();
      if (!this.connected) return { ok: false, error: '企业微信连接已断开,自动重连失败(请检查 botId/secret 或网络)' };
    }
    // 主动推送要 chatid:单聊填 userid,群聊填群 chatid(wecomKey 里已编码)。
    const chatid = wecomChatIdOf(wecomKey);
    if (!chatid) return { ok: false, error: `无法解析会话 id: ${wecomKey}` };

    // 类型按扩展名判定:图片必须用 image,否则企微收到的是「文件」气泡而不是可直接
    // 预览的图片(飞书侧一直是这么分的,企微侧此前一律 type:'file')。
    // / Classify by extension: images go as `image`, not as a generic file bubble.
    const ext = nodePath.extname(filePath).toLowerCase();
    const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
    const mediaType = IMAGE_EXTS.includes(ext) ? 'image' : 'file';

    try {
      const ws = this.ws;
      if (!ws) return { ok: false, error: '企业微信未连接' };
      const buf = await fsp.readFile(filePath);
      const up = await ws.uploadMedia(buf, { type: mediaType, filename: nodePath.basename(filePath) });
      await ws.sendMediaMessage(chatid, mediaType, up.media_id);
      return { ok: true };
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      wlog(`active push media failed (${mediaType}):`, msg);
      // 主动推送被拒(如企业未开通主动消息额度)→ 退回被动回复兜底,并把真实原因带出去。
      // 被动 frame 有严格时效(用户消息触发的回复窗口,通常 5s~几分钟)。过期后即便
      // 上传成功,replyMedia 也会因 req_id 失效被服务端丢弃或超时 —— 所以兜底只在
      // frame 还「新鲜」时才试,否则直接报主动推送的真实错误,避免二次等待。
      // / Only fall back while the passive window is plausibly still open.
      const frame = this.lastFrames.get(wecomKey);
      const frameAge = frame ? Date.now() - (this.lastFrameAt.get(wecomKey) ?? 0) : Infinity;
      if (frame && frameAge < PASSIVE_FRAME_TTL_MS) {
        try {
          const ws2 = this.ws;
          if (!ws2) return { ok: false, error: `${msg}(连接已断开,无法兜底)` };
          const buf2 = await fsp.readFile(filePath);
          const up2 = await ws2.uploadMedia(buf2, { type: mediaType, filename: nodePath.basename(filePath) });
          await ws2.replyMedia(frame, mediaType, up2.media_id);
          return { ok: true };
        } catch (e2: any) {
          return { ok: false, error: `${msg}; 被动回复也失败: ${e2?.message ?? String(e2)}` };
        }
      }
      return { ok: false, error: frame ? `${msg}(被动回复窗口已过期,无法兜底)` : msg };
    }
  }

  // ── 最终回复 / Final reply ──
  private async replyFinal(frame: WsFrameHeaders, streamId: string, content: string): Promise<void> {    if (!this.ws) return;
    const cfg = getSettings().wecomBot;

    // 截断超长消息(企信 markdown 限制 20480 字节 ≈ ~6000 汉字)
    // / Truncate (WeCom markdown limit: 20480 bytes)
    const clipped = content.length > 4000
      ? content.slice(0, 4000) + '\n\n…(内容过长已截断)'
      : content;

    try {
      if (cfg.streamReply) {
        // 流式模式:最终帧 finish=true 刷新完整内容
        // / Stream mode: final frame with finish=true
        await this.ws.replyStreamNonBlocking(frame, streamId, clipped, true);
      } else {
        // 非流式:通用 reply 发 markdown 消息体
        // / Non-stream: markdown reply via generic reply()
        await this.ws.reply(frame, {
          msgtype: 'markdown',
          markdown: { content: clipped },
        });
      }
    } catch (e: any) {
      wlog('reply failed:', e);
      // 流式终帧失败时,**先重试终帧**再考虑另发一条:
      // 旧代码直接回退成 ws.reply(...) 新消息 —— 内容确实到了,但那条流式气泡
      // 仍停在「⏳ 正在思考…」上永不收尾(2026-12-18 用户报「去不掉」的成因之一)。
      // 终帧是幂等的(finish=true 刷新同一 streamId),重试无副作用。
      // / Retry the finish frame first: sending a separate message leaves the
      // streaming bubble spinning forever.
      if (cfg.streamReply) {
        for (let i = 0; i < 2; i++) {
          try {
            await new Promise<void>((r) => setTimeout(r, 500 * (i + 1)));
            if (!this.ws) break;
            await this.ws.replyStreamNonBlocking(frame, streamId, clipped, true);
            return;
          } catch (e2: any) {
            wlog(`finish frame retry ${i + 1} failed:`, e2?.message ?? e2);
          }
        }
      }
      // 回退:纯文本 / Fallback: plain text
      try {
        if (!this.ws) return;
        await this.ws.reply(frame, {
          msgtype: 'text',
          text: { content: clipped.slice(0, 2048) },
        });
      } catch (e2: any) {
        wlog('text fallback failed:', e2);
      }
    }
  }

  // ── 广播事件到 renderer(由 main.ts 桥接) ──
  private broadcast(ev: WeComStatusEv): void {
    if (this.onEvent) this.onEvent(ev);
  }

  /** 外部注册的事件回调(main.ts 设置以桥接到 renderer) */
  onEvent: ((ev: WeComStatusEv) => void) | null = null;
}

// ── 单例 / Singleton ──
let bridge: WeComBridge | null = null;

export function getWeComBridge(): WeComBridge {
  if (!bridge) bridge = new WeComBridge();
  return bridge;
}

export function setTaskManagerForWeCom(tm: TaskManager): void {
  getWeComBridge().setTaskManager(tm);
}
