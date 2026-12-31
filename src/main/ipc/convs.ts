import { app as __app } from 'electron';
import __path from 'node:path';
import { getBrand } from '../brand'; // ⚠️ 必须在这组 import 里:编译成 CJS 后 require 按声明顺序排放,
import { applyPetSetting, petLangChanged } from '../pet';
import { convTitle } from '../../shared/types';
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, session, shell, Tray, webContents } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { initStore, loadMemories, allMemoryContents, addMemory, updateMemory, deleteMemory, loadMemoryTriples, tripleProvenance, addMemoryTriple, deleteMemoryTriple, loadTaskGraph, saveConversation, saveTurn, searchEnriched, arenaAggregate, usageAggregate, turnTokens5h, setMemoryEmbedding, loadEvents, rulesMatching } from '../store';
import { quotaWindowState } from '../quota';
import { teamBoardData } from '../store';
import { saveCustomTool, loadCustomTools, deleteCustomTool, loadMemoryTimeline, decayMemories, dedupMemories, loadMemoryBlocks, updateMemoryBlock, loadEpisodicMemories, checkpointWal } from '../store';
import { saveFact, loadFact, listFacts, deleteFact, factsAsBlock } from '../store';
import { listTeamsForConv, convIdFromTeamId, listTeamMembers, loadTeamMember, upsertTeamMember, deleteTeam } from '../store';
import { listSnapshots, restoreSnapshot } from '../snapshots';
import { registerUpdateIpc } from '../updater';
import { pluginListSnap, invalidatePluginCache, installPlugin, uninstallPlugin, togglePlugin, pluginPanelsSnap, savePluginEngineSettings } from '../plugins';
import { setCronTasks, setDispatcher, startCronScheduler, stopCronScheduler, validateCron } from '../cron';
import { listCronTasks, addCronTask, updateCronTask, deleteCronTask, touchCronLastRun } from '../store';
import { setTaskManagerForWatchers, ensureWatcher, listWatchers, startWatcher, stopWatcher } from '../watcher';
import { setTaskManager } from '../main-instance';
import { initJobManager, jobManager } from '../JobManager';
import { setTeamEventEmitter } from '../team-events';
import { getSettings, saveSettings, snapshot, balanceSnapshot } from '../settings';
import { setPrivacyConfirm } from '../privacy-gate';
import { t, type Lang } from '../../shared/i18n';
import { currentProvider } from '../glm';
import { listSkills, readSkillSource, saveSkillSource, listMarketSkills, installMarketSkill } from '../skills';
import { mcp } from '../mcp';
import { localMcpServer } from '../mcp-server';
import { allTools } from '../tools';
import { killAgentChrome } from '../cdp';
import { binEnv } from '../engines';
import { TaskManager, type TaskManagerEmitter } from '../TaskManager';
import { withSelfHidden } from '../computer-use';
import { VoiceChat } from '../VoiceChat';
import { getWeComBridge, setTaskManagerForWeCom } from '../wecom';
import { getFeishuBridge, setTaskManagerForFeishu } from '../feishu';
import type { AgentEvent, AppSettings, BudgetAlert, ConfigSnapshot, Conversation, ContextMode, CustomTool, EngineKind, GitActionKind, GitActionResult, GitChange, GitCommit, GitDiffResult, GitSnapshot, Pipeline, PromptTemplate, RuleConfig, Turn, ChatMsg, VoiceChatEventPayload } from '../../shared/types';
import { emitTeamEvent } from '../team-events';
import { intentViews } from '../intent-ledger';
import { deps } from './ctx';

export function register(): void {
  // ── 后台 Job IPC ──
  ipcMain.handle('job-list', (_e, convId?: string) => jobManager().list(convId));
  // Intent 账本(会话任务卡):最近 20 个意图 + 证据明细,只读。
  ipcMain.handle('conv-intents', (_e, convId: string) => intentViews(String(convId)));
  ipcMain.handle('job-get', (_e, id: string) => jobManager().get(String(id)));
  ipcMain.handle('job-kill', (_e, id: string, reason?: string) => {
    jobManager().kill(String(id), reason ? String(reason) : undefined);
    return true;
  });
  ipcMain.handle('job-resume', (_e, id: string) => jobManager().resume(String(id)));
  // workflow job 重启续跑(rewire:重建执行环境 + 从断点/头部重跑)。
  // 与 v3-deep 的 resume 不同:worker 闭包随进程消失,须按 convId 从注册表重建。
  ipcMain.handle('job-resume-workflow', (_e, id: string) => jobManager().resumeWorkflow(String(id)));
  ipcMain.handle('job-dispatch', (_e, opts: { convId: string; engine: 'claudeCode' | 'codex'; prompt: string; cwd: string; timeoutMs?: number }) =>
    jobManager().submitDispatch(opts));
  ipcMain.handle('clear-conversation', (_e, id: string) => deps.taskManager().clearConversation(id));
  ipcMain.handle('rename', (_e, id: string, title: string) => deps.taskManager().rename(id, title));
  // P1-4:采纳/忽略自动标题建议
  ipcMain.handle('accept-suggested-title', (_e, id: string) => deps.taskManager().acceptSuggestedTitle(String(id ?? '')));
  ipcMain.handle('dismiss-suggested-title', (_e, id: string) => deps.taskManager().dismissSuggestedTitle(String(id ?? '')));
  ipcMain.handle('set-pinned', (_e, id: string, pinned: boolean) => deps.taskManager().setPinned(id, !!pinned));
  ipcMain.handle('set-cwd', (_e, id: string, cwd: string) => deps.taskManager().setCwd(id, cwd));
  ipcMain.handle('set-engine', (_e, id: string, engine: EngineKind) => {
    deps.taskManager().setEngine(id, engine);
    return true;
  });
  ipcMain.handle('set-model', (_e, id: string, model: string) => {
    deps.taskManager().setModel(id, model);
    return true;
  });
  ipcMain.handle('set-sub-model', (_e, id: string, model: string) => {
    deps.taskManager().setSubModel(id, model);
    return true;
  });
  // 切换会话的模型配置档 —— 写入 conv.profileId,DirectEngine 运行时读取。
  ipcMain.handle('set-conv-profile', (_e, id: string, profileId: string | null) => {
    deps.taskManager().setConvProfile(id, profileId);
    return true;
  });
  // 上下文模式切换 —— standard / hifi,以后可扩展更多模式。
  ipcMain.handle('set-context-mode', (_e, id: string, mode: string) => {
    deps.taskManager().setContextMode(id, mode as ContextMode);
    return true;
  });
  // 会话级替身画像开关。
  ipcMain.handle('set-persona-enabled', (_e, id: string, enabled: boolean) => {
    deps.taskManager().setPersonaEnabled(id, enabled);
    return true;
  });
  // 会话级 Ralph 自迭代开关(true = DirectV5 走 Ralph 循环拓扑)。
  ipcMain.handle('set-loop-ralph', (_e, id: string, enabled: boolean) => {
    deps.taskManager().setLoopRalph(id, enabled);
    return true;
  });
  // 会话级跨项目记忆开关(false = recall/注入只看本会话)。
  ipcMain.handle('set-cross-project-memory', (_e, id: string, enabled: boolean) => {
    deps.taskManager().setCrossProjectMemory(id, enabled);
    return true;
  });

  ipcMain.handle('get-settings', () => getSettings());
  // P1-3:生命周期 hooks 管理(用户级 hooks.json 读写 + 项目级 hooks 信任)
  ipcMain.handle('hooks-get-user', () => require('../hooks').getUserHooksRaw());
  ipcMain.handle('hooks-save-user', (_e, raw: string) => require('../hooks').saveUserHooksRaw(String(raw ?? '')));
  ipcMain.handle('hooks-project-status', (_e, cwd: string) => require('../hooks').projectHooksStatus(String(cwd ?? '')));
  ipcMain.handle('hooks-trust-project', (_e, cwd: string) => require('../hooks').trustProjectHooks(String(cwd ?? '')));
  ipcMain.handle('hooks-untrust-project', (_e, cwd: string) => { require('../hooks').untrustProjectHooks(String(cwd ?? '')); return true; });
  // OPT-12: 项目级 .mcp.json 信任管理(与 hooks 同款内容 hash 信任;信任/取消后重扫让连接生效)
  ipcMain.handle('mcp-project-status', (_e, cwd: string) => require('../mcp').projectMcpStatus(String(cwd ?? '')));
  ipcMain.handle('mcp-trust-project', async (_e, cwd: string) => {
    const m = require('../mcp') as typeof import('../mcp');
    const ok = m.trustProjectMcp(String(cwd ?? ''));
    if (ok) await m.mcp.rescan();
    return ok;
  });
  ipcMain.handle('mcp-untrust-project', async (_e, cwd: string) => {
    const m = require('../mcp') as typeof import('../mcp');
    m.untrustProjectMcp(String(cwd ?? ''));
    await m.mcp.rescan();
    return true;
  });
  // OPT-13: 数据库体检 / 体积治理(清孤儿 + 增量回收或完整 VACUUM)
  ipcMain.handle('db-health', () => (require('../store') as typeof import('../store')).storeHealth());
  ipcMain.handle('db-compact', (_e, full?: boolean) => {
    const st = require('../store') as typeof import('../store');
    const orphans = st.cleanupOrphans();
    const compacted = st.compactStore({ full: full === true });
    return { ...compacted, orphans, health: st.storeHealth() };
  });
  ipcMain.handle('save-settings', async (_e, s: AppSettings) => {
    const old = getSettings();
    // P2-4: 完全访问守卫 —— 只剩 sandbox='fullAccess' 需二次确认(系统生物识别优先,
    // 不可用时回退强制确认弹窗);拒绝 → 沙箱保留旧值(其余字段照常保存);通过 → 到期自动回落。
    // 审批「自动」(approval='never')直接保存、持久生效,不再弹二次确认也不自动回落。
    const guard = require('../full-access-guard') as typeof import('../full-access-guard');
    const guarded = await guard.guardSettingsSave(old, s, {
      confirm: (reason) => guard.requestPrivilegeConfirm(reason),
    });
    s = guarded.settings;
    // Goal 监工参数归一化:防负数/NaN/非数组从渲染层漏进来(main 侧白名单式兜底)。
    const norm = (v: unknown, d: number): number => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
    s.goalSupervisorEnabled = Boolean(s.goalSupervisorEnabled);
    s.goalSupervisorModel = typeof s.goalSupervisorModel === 'string' ? s.goalSupervisorModel.trim() : '';
    s.goalProfileChain = Array.isArray(s.goalProfileChain) ? s.goalProfileChain.filter((x) => typeof x === 'string' && x) : [];
    s.goalMaxIterations = Math.max(1, Math.floor(norm(s.goalMaxIterations, 20)));
    s.goalMaxHours = norm(s.goalMaxHours, 0);
    s.goalMaxCostUSD = norm(s.goalMaxCostUSD, 0);
    s.goalFailover5hEnabled = Boolean(s.goalFailover5hEnabled);
    s.goalFailover5hPct = Math.min(100, Math.max(50, Math.floor(norm(s.goalFailover5hPct, 100))));
    // 工具开关归一化:去重 + 只留非空字符串;主路径 allTools/各引擎按此字段过滤工具
    s.disabledTools = Array.isArray(s.disabledTools)
      ? [...new Set(s.disabledTools.filter((x): x is string => typeof x === 'string' && !!x.trim()))]
      : [];
    // 登录门禁:凭据只走 auth:setup 专用通道,整包保存一律剥离(渲染层拿着旧内存快照
    // 稍后保存时会把 main 侧刚写入的 passHash 冲回旧值)。锁定开关也走 auth:setup。
    // Auth credentials only change via the auth:setup channel; the bulk
    // save-settings path strips the auth block so a stale renderer snapshot
    // can never clobber freshly-written credentials.
    delete (s as Partial<typeof s> & { auth?: unknown }).auth;
    saveSettings(s);
    if (guarded.blocked.length) {
      const names = guarded.blocked.map(() => '沙箱').join(' / ');
      deps.safeSend(deps.dashboardWin(), 'full-access-blocked', {
        settings: s,
        scopes: guarded.blocked,
        message: `${names}切换为完全访问需二次确认,已保留原设置`,
      });
    }
    deps.rebuildTrayMenu(); // 语言切换后托盘菜单跟随
    // 桌面宠物:设置页改 petEnabled 立即生效 / Apply pet on/off change immediately.
    if (old.petEnabled !== s.petEnabled) applyPetSetting();
    if (old.lang !== s.lang) petLangChanged(); // 宠物文案跟随语言 / pet copy follows the language
    // 记忆同步:配置变更 → 重置自动同步节流(新周期立即生效)
    void import('../memory-sync').then((m) => m.restartMemorySyncAuto());
    // 多机协作:remote server 配置变化 → 刷新 MCP 远程连接。
    if (JSON.stringify(old.remoteMcpServers ?? []) !== JSON.stringify(s.remoteMcpServers ?? [])) {
      mcp.setRemoteServers(s.remoteMcpServers ?? []);
    }
    // MCP 管理:禁用列表变化 → 同步到注册表(连接保留,仅过滤工具收集)。
    if (JSON.stringify(old.disabledMcpServers ?? []) !== JSON.stringify(s.disabledMcpServers ?? [])) {
      mcp.setDisabled(s.disabledMcpServers ?? []);
    }
    // MCP 管理:自有 server 列表 / 外部扫描开关变化 → 重建发现型连接(remote 不动)。
    if (JSON.stringify(old.mcpServers ?? []) !== JSON.stringify(s.mcpServers ?? [])
        || !!old.mcpExternalScan !== !!s.mcpExternalScan) {
      void mcp.applyUserConfig(s.mcpServers ?? [], s.mcpExternalScan !== false);
    }
    // 本机 MCP Server:enabled 变化 → 启停。空 token 时拒绝启动(mcp-server.start 会 reject)。
    if (s.localMcpServer?.enabled && !localMcpServer.isRunning()) {
      if (!s.localMcpServer.token?.trim()) {
        console.warn('[settings] MCP Server 启动被拒:token 为空');
      } else {
        localMcpServer.setTools(allTools());
        localMcpServer.setToken(s.localMcpServer.token);
        localMcpServer.start(s.localMcpServer.port, s.localMcpServer.token).catch((e) => {
          console.warn('[settings] MCP Server 启动失败:', (e as Error).message);
        });
      }
    } else if (!s.localMcpServer?.enabled && localMcpServer.isRunning()) {
      void localMcpServer.stop();
    }
    // 企信机器人:配置变化 → 重连/断开。
    const oldWecom = old.wecomBot;
    const newWecom = s.wecomBot;
    if (newWecom?.enabled && (!oldWecom?.enabled
        || oldWecom.botId !== newWecom.botId
        || oldWecom.secret !== newWecom.secret)) {
      getWeComBridge().start().catch((e) => console.warn('[wecom] 重连失败:', e.message));
    } else if (!newWecom?.enabled && oldWecom?.enabled) {
      getWeComBridge().stop();
    }
    // 飞书机器人:配置变化 → 重连/断开。
    const oldFeishu = old.feishuBot;
    const newFeishu = s.feishuBot;
    if (newFeishu?.enabled && (!oldFeishu?.enabled
        || oldFeishu.appId !== newFeishu.appId
        || oldFeishu.appSecret !== newFeishu.appSecret)) {
      getFeishuBridge().start().catch((e) => console.warn('[feishu] 重连失败:', e.message));
    } else if (!newFeishu?.enabled && oldFeishu?.enabled) {
      getFeishuBridge().stop();
    }
    return true;
  });
  // 热切换应用图标:清除缓存 → 重新加载 → 更新所有窗口 + macOS Dock
  ipcMain.handle('set-app-icon', (_e, iconKey: string) => {
    const s = getSettings();
    deps.set_appIcon(undefined);          // 清缓存,让 appIcon() 重新加载
    deps.set_appIconKey(null);
    saveSettings({ ...s, appIcon: iconKey });
    const img = deps.appIcon();
    console.log(`[set-app-icon] key=${iconKey} img=${img ? img.getSize().width + 'x' + img.getSize().height : 'null'} isEmpty=${img ? img.isEmpty() : 'N/A'}`);
    if (img) {
      for (const win of BrowserWindow.getAllWindows()) {
        try { win.setIcon(img); } catch (e) { console.log('[set-app-icon] setIcon error:', e); }
      }
      if (process.platform === 'darwin') {
        try { app.dock?.setIcon(img); } catch { /* 非 mac */ }
      }
    }
    // Windows: 更新托盘图标(tray icon 可以在运行时改变)
    if ((__tr => __tr && !__tr.isDestroyed())(deps.tray())) {
      try {
        const ti = deps.makeTrayIcon();
        (deps.tray() as Tray).setImage(ti);
        console.log(`[set-app-icon] tray icon updated`);
      } catch (e) { console.log('[set-app-icon] tray setImage error:', e); }
    }
    return true;
  });
  // renderer 请求 icon 文件的 file:// URL(兼容打包后 resources/build/ 和开发模式 build/)
  ipcMain.handle('resolve-icon-url', (_e, file: string) => {
    const resBase = process.resourcesPath ? path.join(process.resourcesPath, 'build') : '';
    for (const candidate of [
      resBase ? path.join(resBase, file) : '',
      path.join(__dirname, '..', '..', 'build', file),
    ].filter(Boolean)) {
      try {
        if (fs.existsSync(candidate)) return 'file://' + candidate.replace(/\\/g, '/');
      } catch { /* try next */ }
    }
    return '';
  });
  ipcMain.handle('list-mcp', () => mcp.snapshot());
  // MCP 管理面板「重新扫描」:重连发现型 server 后直接返回新快照(一次往返刷新 UI)。
  ipcMain.handle('mcp-rescan', async () => {
    await mcp.rescan();
    return mcp.snapshot();
  });
  // skill 列表(~/.kinetaios + ~/.claude + ~/.codex + plugins)。曾丢失导致
  // renderer invoke reject → slash 菜单/skill 按钮无响应。
  // / Skill listing — losing this handler broke the slash menu & skill button.
  ipcMain.handle('list-skills', () => listSkills());
  // 技能市场:anthropics/skills 官方库的搜索与安装(主进程出网,渲染层零网络面)。
  ipcMain.handle('skills-market-list', (_e, q: string) => listMarketSkills(q));
  ipcMain.handle('skills-market-install', (_e, p: string) => installMarketSkill(p));
  // 技能面板:读全文/保存。save 走 writeFileSync(技能文件小,无需 tmp+rename;
  // 保存后 cache=null 强制重扫,slash 菜单与注入内容立即生效)。
  ipcMain.handle('read-skill-source', (_e, name: string) => readSkillSource(String(name ?? '')));
  ipcMain.handle('save-skill-source', (_e, name: string, content: string) => saveSkillSource(String(name ?? ''), String(content ?? '')));
  ipcMain.handle('get-brand', () => getBrand());

  // ── 会话分支 ──
  ipcMain.handle('branch-from-turn', (_e, convId: string, turnIdx: number) => {
    const conv = deps.taskManager().branchFrom(convId, turnIdx);
    return conv ? { ok: true, convId: conv.id } : { ok: false, error: '无法分支' };
  });

  // ── 成本预算 ──
  ipcMain.handle('get-budget', () => getSettings().budget);
  ipcMain.handle('save-budget', (_e, b: BudgetAlert) => {
    const s = getSettings();
    saveSettings({ ...s, budget: b });
    return { ok: true };
  });
  ipcMain.handle('cost-stats', () => {
    try {
      const { costStats } = require('../store');
      return costStats();
    } catch (e) {
      console.error('[cost-stats] failed:', e);
      return { total: 0, rows: [], error: (e as Error)?.message ?? String(e) };
    }
  });

  // ── 会话导出 ──
  ipcMain.handle('export-conversation', async (_e, convId: string, format: string) => {
    try {
      const conv = deps.taskManager().hydrate(convId); // 导出需要全部 turns,懒加载
      if (!conv) return { ok: false, error: t(getSettings().lang, 'common.convNotFound') };
      // P2 导出全文盲区修复(2026-11-06):hydrate 读 turns 表,steps[].result 在持久层被
      // RESULT_PERSIST_CAP(4000 留头 2000)截断,md/html/json 导出全带截断版。
      // 全文在 conv_events(事件层 cap 50000,2026-11-06 起)。此处对带截断注记的 result
      // 按「turn 内 tool 步骤序号对齐」从事件 tool/call 捞全文回填;老会话事件被 90 天
      // prune 或事件本身截断 → 保留现值降级导出,不炸不空转。
      // Export refill: turns table holds truncated results; conv_events holds fuller ones.
      {
        const turnIds = new Set(conv.turns.map((tu) => tu.id));
        const TRUNC_MARK = '…[已截断,略去';
        const byTurnFull = new Map<string, string[]>(); // turnId → 按序 tool/call result 全文
        for (const e of loadEvents(convId)) {
          if (!turnIds.has(e.turnId) || e.data.type !== 'tool/call') continue;
          const arr = byTurnFull.get(e.turnId) ?? [];
          arr.push(e.data.result);
          byTurnFull.set(e.turnId, arr);
        }
        for (const tu of conv.turns) {
          const fulls = byTurnFull.get(tu.id);
          if (!fulls) continue;
          let i = 0; // turns.steps 与事件 tool/call 同序(rebuildTurnsFromEvents 同一映射)
          for (const st of tu.steps ?? []) {
            // pending/interrupted 步骤只有 start 无结果 → 事件流没有对应 tool/call,不消耗序号
            if (st.pending || st.interrupted) continue;
            const full = fulls[i++];
            if (st.result?.includes(TRUNC_MARK) && full && !full.includes(TRUNC_MARK) && full.length > st.result.length) {
              st.result = full;
            }
          }
        }
      }
      const brand = getBrand();
      let content = '';
      let ext = '';
      if (format === 'json') {
        content = JSON.stringify(conv, null, 2);
        ext = 'json';
      } else if (format === 'html') {
        content = deps.exportHTML(conv, brand.productName);
        ext = 'html';
      } else {
        content = deps.exportMarkdown(conv);
        ext = 'md';
      }
      const win = (__dw => __dw && !__dw.isDestroyed() ? __dw : undefined)(deps.dashboardWin());
      const r = win
        ? await dialog.showSaveDialog(win, { defaultPath: `${convTitle(conv, 30) || 'session'}.${ext}`, filters: [{ name: format.toUpperCase(), extensions: [ext] }] })
        : await dialog.showSaveDialog({ defaultPath: `session.${ext}`, filters: [{ name: format.toUpperCase(), extensions: [ext] }] });
      if (r.canceled || !r.filePath) return { ok: false, error: t(getSettings().lang, 'common.cancelled') };
      fs.writeFileSync(r.filePath, content, 'utf8');
      return { ok: true, path: r.filePath };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  });

  // ── Arena Diff ──
  ipcMain.handle('arena-diff', (_e, leftConvId: string, rightConvId: string) => {
    try {
      const left = deps.taskManager().hydrate(leftConvId); // diff 读 lastTurn.answer,懒加载
      const right = deps.taskManager().hydrate(rightConvId);
      if (!left || !right) return { ok: false, error: t(getSettings().lang, 'common.convNotFound') };
      const leftText = left.turns[left.turns.length - 1]?.answer ?? '';
      const rightText = right.turns[right.turns.length - 1]?.answer ?? '';
      const diff = deps.computeLineDiff(leftText, rightText);
      return { ok: true, diff, leftEngine: left.engine, rightEngine: right.engine };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  });

  // ── 上下文压缩可视化:估算会话 token 使用量 ──
  ipcMain.handle('est-context-tokens', (_e, convId: string) => {
    return deps.taskManager().estContextTokens(convId);
  });

  // ── Arena 深度统计:按引擎聚合 token/成本/耗时/工具调用数 ──
  ipcMain.handle('arena-stats', () => {
    return arenaAggregate();
  });

  // ── 用量看板:KPI/环比/热力图/模型/引擎/会话 聚合(对齐 Juejin Usage)──
  ipcMain.handle('usage-stats', (_e, rangeDays: number) => {
    return usageAggregate(Number(rangeDays) || 7);
  });

  // ── 5h 窗口消耗解剖:turn 粒度明细 + Coding Plan 窗口状态(Token 诊断视图)──
  // 5h-window breakdown: per-turn detail + Coding Plan window state (token diagnostics view).
  ipcMain.handle('turn-tokens-5h', () => {
    return turnTokens5h();
  });
  ipcMain.handle('quota-window-state', () => {
    return quotaWindowState();
  });
  // 团队看板:活跃团队聚合(成员状态+黑板 stats)
  ipcMain.handle('team-board', () => {
    return teamBoardData();
  });

  // ── 会话交接:导出会话状态 ──
  ipcMain.handle('export-session-state', (_e, convId: string) => {
    try {
      const conv = deps.taskManager().hydrate(convId); // 交接导出含全部 turns,懒加载
      if (!conv) return { ok: false, error: '会话不存在' };
      const state = {
        version: 1,
        conv: {
          engine: conv.engine,
          model: conv.model,
          cwd: conv.cwd,
          customTitle: conv.customTitle,
          turns: conv.turns,
          directHistory: conv.directHistory,
          engineSessionId: conv.engineSessionId,
          cost: conv.cost,
          tokens: conv.tokens,
        },
        exportedAt: Date.now(),
      };
      return { ok: true, json: JSON.stringify(state) };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  });

  // ── 会话交接:导入会话状态 ──
  ipcMain.handle('import-session-state', (_e, sessionJson: string) => {
    try {
      const state = JSON.parse(sessionJson) as { conv: { engine: EngineKind; model: string; cwd: string; customTitle: string | null; turns: Turn[]; directHistory: ChatMsg[]; engineSessionId: string | null; cost: number; tokens: number } };
      if (!state.conv) return { ok: false, error: '无效的会话 JSON' };
      const c = state.conv;
      const conv = deps.taskManager().newConversation(c.cwd || os.homedir(), c.engine || 'direct');
      conv.customTitle = `[交接] ${convTitle(c, 20) || 'Session'}`;
      conv.turns = c.turns ?? [];
      conv.directHistory = c.directHistory ?? [];
      conv.engineSessionId = c.engineSessionId ?? null;
      conv.cost = c.cost ?? 0;
      conv.tokens = c.tokens ?? 0;
      saveConversation(conv);
      for (const t of conv.turns) saveTurn(conv.id, t);
      return { ok: true, convId: conv.id };
    } catch (e) {
      return { ok: false, error: (e as Error)?.message ?? String(e) };
    }
  });

}
