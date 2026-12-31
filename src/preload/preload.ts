// Preload: exposes a narrow, typed API to the renderer via contextBridge.
// Renderer has no Node access — it can only call these and listen to these events.
// 每个 on* 方法先 removeAllListeners 再注册,防止多次调用导致回调叠加(hot-reload / 窗口重建场景)。
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { KinetAPI, ChatMsg } from '../shared/types';

const api: KinetAPI = {
  getConversations: () => ipcRenderer.invoke('get-conversations'),
  getTurns: (convId) => ipcRenderer.invoke('get-turns', convId),
  newConversation: (cwd, engine) => ipcRenderer.invoke('new-conversation', cwd, engine),
  forkConversation: (sourceId, uptoTurnId) => ipcRenderer.invoke('fork-conversation', sourceId, uptoTurnId),
  send: (id, text) => ipcRenderer.invoke('send', id, text),
  clearGoal: (id) => ipcRenderer.invoke('clear-goal', id),
  cancel: (id) => ipcRenderer.invoke('cancel', id),
  interrupt: (id, text) => ipcRenderer.invoke('interrupt', id, text),
  dequeueInput: (id, queuedId) => ipcRenderer.invoke('dequeue-input', id, queuedId),
  // P1-4:自动标题建议
  acceptSuggestedTitle: (id) => ipcRenderer.invoke('accept-suggested-title', id),
  dismissSuggestedTitle: (id) => ipcRenderer.invoke('dismiss-suggested-title', id),
  // P1-3:生命周期 hooks
  getUserHooksRaw: () => ipcRenderer.invoke('hooks-get-user'),
  saveUserHooksRaw: (raw) => ipcRenderer.invoke('hooks-save-user', raw),
  hooksProjectStatus: (cwd) => ipcRenderer.invoke('hooks-project-status', cwd),
  hooksTrustProject: (cwd) => ipcRenderer.invoke('hooks-trust-project', cwd),
  hooksUntrustProject: (cwd) => ipcRenderer.invoke('hooks-untrust-project', cwd),
  // OPT-12: 项目级 .mcp.json 信任
  mcpProjectStatus: (cwd) => ipcRenderer.invoke('mcp-project-status', cwd),
  mcpTrustProject: (cwd) => ipcRenderer.invoke('mcp-trust-project', cwd),
  mcpUntrustProject: (cwd) => ipcRenderer.invoke('mcp-untrust-project', cwd),
  // OPT-13: 数据库体检 / 压缩
  dbHealth: () => ipcRenderer.invoke('db-health'),
  dbCompact: (full) => ipcRenderer.invoke('db-compact', full === true),
  listJobs: (convId) => ipcRenderer.invoke('job-list', convId),
  getJob: (id) => ipcRenderer.invoke('job-get', id),
  killJob: (id, reason) => ipcRenderer.invoke('job-kill', id, reason),
  resumeJob: (id) => ipcRenderer.invoke('job-resume', id),
  resumeWorkflowJob: (id) => ipcRenderer.invoke('job-resume-workflow', id),
  dispatchJob: (opts) => ipcRenderer.invoke('job-dispatch', opts),
  onJobUpdate: (cb) => {
    ipcRenderer.removeAllListeners('job-update');
    ipcRenderer.on('job-update', (_e: IpcRendererEvent, info) => cb(info));
  },
  onJobEvent: (cb) => {
    ipcRenderer.removeAllListeners('job-event');
    ipcRenderer.on('job-event', (_e: IpcRendererEvent, { convId, jobId, ev }) => cb(convId, jobId, ev));
  },
  deleteConversation: (id) => ipcRenderer.invoke('delete-conversation', id),
  clearConversation: (id) => ipcRenderer.invoke('clear-conversation', id),
  rename: (id, title) => ipcRenderer.invoke('rename', id, title),
  setPinned: (id, pinned) => ipcRenderer.invoke('set-pinned', id, pinned),
  setCwd: (id, cwd) => ipcRenderer.invoke('set-cwd', id, cwd),
  setEngine: (id, engine) => ipcRenderer.invoke('set-engine', id, engine),
  setModel: (id, model) => ipcRenderer.invoke('set-model', id, model),
  setSubModel: (id, model) => ipcRenderer.invoke('set-sub-model', id, model),
  setConvProfile: (id, profileId) => ipcRenderer.invoke('set-conv-profile', id, profileId),
  setContextMode: (id, mode) => ipcRenderer.invoke('set-context-mode', id, mode),
  setPersonaEnabled: (id, enabled) => ipcRenderer.invoke('set-persona-enabled', id, enabled),
  setLoopRalph: (id, enabled) => ipcRenderer.invoke('set-loop-ralph', id, enabled),
  setCrossProjectMemory: (id, enabled) => ipcRenderer.invoke('set-cross-project-memory', id, enabled),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  // ── 登录门禁:白名单通道,锁定期间唯一可用的一组(见 main/auth.ts)──
  authStatus: () => ipcRenderer.invoke('auth:status'),
  authLogin: (username, password) => ipcRenderer.invoke('auth:login', username, password),
  authLock: () => ipcRenderer.invoke('auth:lock'),
  authSetup: (opts) => ipcRenderer.invoke('auth:setup', opts),
  authAutoUnlock: (on) => ipcRenderer.invoke('auth:auto-unlock', on),
  setAppIcon: (iconKey) => ipcRenderer.invoke('set-app-icon', iconKey),
  resolveIconUrl: (file) => ipcRenderer.invoke('resolve-icon-url', file),
  testConnection: (s?) => ipcRenderer.invoke('test-connection', s),
  listLocalModels: (baseURL?) => ipcRenderer.invoke('list-local-models', baseURL),
  getBalance: (profileId?: string | null) => ipcRenderer.invoke('get-balance', profileId),
  listSkills: () => ipcRenderer.invoke('list-skills'),
  readSkillSource: (name: string) => ipcRenderer.invoke('read-skill-source', name),
  saveSkillSource: (name: string, content: string) => ipcRenderer.invoke('save-skill-source', name, content),
  // 技能市场:官方库搜索/安装 — Skills marketplace: search / install from official repo.
  listMarketSkills: (query: string) => ipcRenderer.invoke('skills-market-list', query),
  installMarketSkill: (path: string) => ipcRenderer.invoke('skills-market-install', path),
  listMcp: () => ipcRenderer.invoke('list-mcp'),
  mcpRescan: () => ipcRenderer.invoke('mcp-rescan'),
  startMcpServer: (port, token) => ipcRenderer.invoke('start-mcp-server', port, token),
  stopMcpServer: () => ipcRenderer.invoke('stop-mcp-server'),
  mcpServerStatus: () => ipcRenderer.invoke('mcp-server-status'),
  // 手机伴侣:二维码扫码接入
  webRemoteStart: (port, token) => ipcRenderer.invoke('web-remote-start', port, token),
  webRemoteStop: () => ipcRenderer.invoke('web-remote-stop'),
  webRemoteStatus: () => ipcRenderer.invoke('web-remote-status'),
  listRemoteNodes: () => ipcRenderer.invoke('list-remote-nodes'),
  callRemoteAgent: (serverName, prompt) => ipcRenderer.invoke('call-remote-agent', serverName, prompt),
  pickDirectory: () => ipcRenderer.invoke('pick-directory'),
  readFile: (rel, cwd) => ipcRenderer.invoke('read-file', rel, cwd),
  fileRead: (abs) => ipcRenderer.invoke('file-read', abs),
  mediaRead: (abs, cwd) => ipcRenderer.invoke('media-read', abs, cwd),
  fileWrite: (abs, content) => ipcRenderer.invoke('file-write', abs, content),
  getBrand: () => ipcRenderer.invoke('get-brand'),
  quickSubmit: (text) => ipcRenderer.invoke('quick-submit', text),
  // 桌面宠物:托盘/快捷入口切换开关 / Toggle the desktop pet.
  petToggle: () => ipcRenderer.invoke('pet-toggle'),
  openDashboard: () => ipcRenderer.invoke('open-dashboard'),
  openFiles: (cwd) => ipcRenderer.invoke('open-files', cwd),
  openArena: (cwd) => ipcRenderer.invoke('open-arena', cwd),
  shellOpen: (url) => ipcRenderer.invoke('shell-open', url),
  // ── 推广 PR/渠道状态追踪 ──
  promoList: () => ipcRenderer.invoke('promo-list'),
  promoRefresh: () => ipcRenderer.invoke('promo-refresh'),
  promoAdd: (input) => ipcRenderer.invoke('promo-add', input),
  promoRemove: (id) => ipcRenderer.invoke('promo-remove', id),
  promoImport: (payload) => ipcRenderer.invoke('promo-import', payload),
  promoExport: () => ipcRenderer.invoke('promo-export'),
  // ── 收入渠道追踪 ──
  revenueList: () => ipcRenderer.invoke('revenue-list'),
  revenueAdd: (input) => ipcRenderer.invoke('revenue-add', input),
  revenueUpdate: (id, metrics) => ipcRenderer.invoke('revenue-update', id, metrics),
  revenueRemove: (id) => ipcRenderer.invoke('revenue-remove', id),
  revenueImport: (payload) => ipcRenderer.invoke('revenue-import', payload),
  revenueExport: () => ipcRenderer.invoke('revenue-export'),
  // ── 版本更新检查 ──
  checkUpdate: (force?: boolean) => ipcRenderer.invoke('check-update', force),
  getAppVersion: () => ipcRenderer.invoke('app-version'),
  onUpdateAvailable: (cb: (info: import('../shared/types').UpdateInfo) => void) => {
    ipcRenderer.removeAllListeners('update-available');
    ipcRenderer.on('update-available', (_e, info: import('../shared/types').UpdateInfo) => cb(info));
  },
  listDir: (absPath) => ipcRenderer.invoke('list-dir', absPath),
  gitSnapshot: (cwd) => ipcRenderer.invoke('git-snapshot', cwd),
  gitDiff: (cwd: string, opts: { file?: string; hash?: string; staged?: boolean }) => ipcRenderer.invoke('git-diff', cwd, opts),
  gitAction: (cwd: string, action: import('../shared/types').GitActionKind, opts?: { message?: string; file?: string; branch?: string }) => ipcRenderer.invoke('git-action', cwd, action, opts),
  readRules: (cwd) => ipcRenderer.invoke('read-rules', cwd),
  writeRules: (cwd, content) => ipcRenderer.invoke('write-rules', cwd, content),
  readContext: (cwd) => ipcRenderer.invoke('read-context', cwd),
  writeContext: (cwd, content) => ipcRenderer.invoke('write-context', cwd, content),
  memoryExport: () => ipcRenderer.invoke('memory-export'),
  memoryImport: () => ipcRenderer.invoke('memory-import'),
  memoryList: (convId) => ipcRenderer.invoke('memory-list', convId),
  memoryUpdate: (id, content) => ipcRenderer.invoke('memory-update', id, content),
  memoryDelete: (id) => ipcRenderer.invoke('memory-delete', id),
  memoryTriples: (convId) => ipcRenderer.invoke('memory-triples', convId),
  memoryTripleDelete: (id) => ipcRenderer.invoke('memory-triple-delete', id),
  // P0-2:会话级 KV 锚点(renderer debug 面板用)
  factList: (convId: string) => ipcRenderer.invoke('fact-list', convId),
  factDelete: (convId: string, key: string) => ipcRenderer.invoke('fact-delete', convId, key),
  snapshotList: (cwd, convId) => ipcRenderer.invoke('snapshot-list', cwd, convId),
  snapshotRestore: (cwd, id) => ipcRenderer.invoke('snapshot-restore', cwd, id),
  snapshotDiff: (cwd, id) => ipcRenderer.invoke('snapshot-diff', cwd, id),
  toolUsageStats: (days) => ipcRenderer.invoke('tool-usage-stats', days),
  convIntents: (convId: string) => ipcRenderer.invoke('conv-intents', convId),
  pluginList: () => ipcRenderer.invoke('plugin-list'),
  pluginReload: () => ipcRenderer.invoke('plugin-reload'),
  pluginInstall: (sourcePath: string) => ipcRenderer.invoke('plugin-install', sourcePath),
  pluginUninstall: (name: string) => ipcRenderer.invoke('plugin-uninstall', name),
  pluginToggle: (name: string, enabled: boolean) => ipcRenderer.invoke('plugin-toggle', name, enabled),
  pluginEngineSettingsSave: (name: string, values: Record<string, string>) => ipcRenderer.invoke('plugin-engine-settings-save', name, values),
  pluginPanels: () => ipcRenderer.invoke('plugin-panels'),
  cronList: () => ipcRenderer.invoke('cron-list'),
  cronAdd: (t) => ipcRenderer.invoke('cron-add', t),
  cronUpdate: (id, patch) => ipcRenderer.invoke('cron-update', id, patch),
  cronDelete: (id) => ipcRenderer.invoke('cron-delete', id),
  cronValidate: (expr) => ipcRenderer.invoke('cron-validate', expr),
  watchList: () => ipcRenderer.invoke('watch-list'),
  watchStart: (cwd) => ipcRenderer.invoke('watch-start', cwd),
  watchStop: (cwd) => ipcRenderer.invoke('watch-stop', cwd),
  // Pipeline
  pipelineRun: (p) => ipcRenderer.invoke('pipeline-run', p),
  pipelineTemplates: () => ipcRenderer.invoke('pipeline-templates'),
  pipelineSave: (p) => ipcRenderer.invoke('pipeline-save', p),
  pipelineDelete: (id) => ipcRenderer.invoke('pipeline-delete', id),
  // 会话分支
  branchFromTurn: (convId, turnIdx) => ipcRenderer.invoke('branch-from-turn', convId, turnIdx),
  // 成本预算
  getBudget: () => ipcRenderer.invoke('get-budget'),
  saveBudget: (b) => ipcRenderer.invoke('save-budget', b),
  getCostStats: () => ipcRenderer.invoke('cost-stats'),
  // Prompt 模板
  templateList: () => ipcRenderer.invoke('template-list'),
  templateSave: (t) => ipcRenderer.invoke('template-save', t),
  templateDelete: (id) => ipcRenderer.invoke('template-delete', id),
  // 可视化规则生成
  rulesGenerate: (cfg) => ipcRenderer.invoke('rules-generate', cfg),
  // 自定义工具
  customToolList: () => ipcRenderer.invoke('custom-tool-list'),
  listTools: () => ipcRenderer.invoke('tool-list'),
  customToolSave: (t) => ipcRenderer.invoke('custom-tool-save', t),
  customToolDelete: (id) => ipcRenderer.invoke('custom-tool-delete', id),
  // 记忆时间线
  memoryTimeline: () => ipcRenderer.invoke('memory-timeline'),
  memoryDecay: () => ipcRenderer.invoke('memory-decay'),
  memoryDedup: () => ipcRenderer.invoke('memory-dedup'),
  memorySyncRun: (cfg?: unknown) => ipcRenderer.invoke('memory-sync-run', cfg),
  onMemorySyncProgress: (cb: (p: { phase: string; p: number }) => void) => {
    ipcRenderer.removeAllListeners('memory-sync-progress');
    ipcRenderer.on('memory-sync-progress', (_e: IpcRendererEvent, payload: { phase: string; p: number }) => cb(payload));
  },
  memorySyncTest: (cfg: unknown) => ipcRenderer.invoke('memory-sync-test', cfg),
  // P0: Memory Blocks
  memoryBlocksList: () => ipcRenderer.invoke('memory-blocks-list'),
  memoryBlockUpdate: (label: string, value: string) => ipcRenderer.invoke('memory-block-update', label, value),
  // P2: Episodic Memories
  episodicMemories: (limit?: number) => ipcRenderer.invoke('episodic-memories', limit),
  // P3: Idle Reflection
  memoryReflection: () => ipcRenderer.invoke('memory-reflection'),
  // 会话导出
  exportConversation: (convId, format) => ipcRenderer.invoke('export-conversation', convId, format),
  // Arena Diff
  arenaDiff: (leftConvId, rightConvId) => ipcRenderer.invoke('arena-diff', leftConvId, rightConvId),
  // 上下文压缩可视化
  estContextTokens: (convId) => ipcRenderer.invoke('est-context-tokens', convId),
  pinTurn: (convId, turnId, pinned) => ipcRenderer.invoke('pin-turn', convId, turnId, pinned),
  // 上下文检查器
  getDirectHistory: (convId: string) => ipcRenderer.invoke('get-direct-history', convId),
  saveDirectHistory: (convId: string, history: ChatMsg[]) => ipcRenderer.invoke('save-direct-history', convId, history),
  // 跨会话引用 + Agent 任务图
  taskGraph: () => ipcRenderer.invoke('task-graph'),
  searchConversations: (query) => ipcRenderer.invoke('search-conversations', query),
  // 全局对话搜索
  searchHistory: (query: string) => ipcRenderer.invoke('search-history', query),
  // 记忆图谱数据
  memoryGraphData: () => ipcRenderer.invoke('memory-graph-data'),
  // 上下文考古:读取会话事件流(conv_events)
  convEvents: (convId, afterSeq?) => ipcRenderer.invoke('conv-events', convId, afterSeq ?? 0),
  // 事件面板分页:尾部 N 条 + 总数;「加载更早」用 beforeSeq 往前翻
  convEventsTail: (convId, limit?) => ipcRenderer.invoke('conv-events-tail', convId, limit ?? 800),
  convEventsBefore: (convId, beforeSeq, limit?) => ipcRenderer.invoke('conv-events-before', convId, beforeSeq, limit ?? 800),
  // Token 明细浮层:只取某一轮的 turn/meta + tool/call
  convTurnEvents: (convId, turnId) => ipcRenderer.invoke('conv-turn-events', convId, turnId),
  // 删除记忆三元组
  deleteMemoryTriple: (tripleId: string) => ipcRenderer.invoke('delete-memory-triple', tripleId),
  // Arena 深度统计
  arenaStats: () => ipcRenderer.invoke('arena-stats'),
  // Arena worktree 隔离(P0-5)
  arenaStartRun: (cwd, engines) => ipcRenderer.invoke('arena-start-run', cwd, engines),
  arenaRunDiff: (runId) => ipcRenderer.invoke('arena-run-diff', runId),
  arenaRunMerge: (runId, engine) => ipcRenderer.invoke('arena-run-merge', runId, engine),
  arenaRunCleanup: (runId) => ipcRenderer.invoke('arena-run-cleanup', runId),
  // 用量看板聚合(KPI/热力图/模型/会话)
  usageStats: (rangeDays: number) => ipcRenderer.invoke('usage-stats', rangeDays),
  turnTokens5h: () => ipcRenderer.invoke('turn-tokens-5h'),
  quotaWindowState: () => ipcRenderer.invoke('quota-window-state'),
  // 团队看板
  teamBoard: () => ipcRenderer.invoke('team-board'),
  // 记忆图谱窗口
  openMemoryGraph: () => ipcRenderer.invoke('open-memory-graph'),
  // 远程 Agent 直播状态
  remoteAgentStatus: () => ipcRenderer.invoke('remote-agent-status'),
  // 会话交接
  exportSessionState: (convId) => ipcRenderer.invoke('export-session-state', convId),
  importSessionState: (sessionJson) => ipcRenderer.invoke('import-session-state', sessionJson),
  // 记忆同步
  syncMemoriesWithRemote: (serverName) => ipcRenderer.invoke('sync-memories-remote', serverName),
  // 系统级截图
  captureScreen: (hideSelf?: boolean) => ipcRenderer.invoke('capture-screen', hideSelf),
  // 语音转写
  transcribeAudio: (base64: string, mime: string) => ipcRenderer.invoke('transcribe-audio', base64, mime),
  // 剪贴板写入(主进程 clipboard 模块,绕过 renderer navigator.clipboard 不可用问题)
  clipboardWriteText: (text: string) => ipcRenderer.invoke('clipboard-write-text', text),
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  // 链接预览取文(main 侧 SSRF 防护)
  fetchText: (url: string) => ipcRenderer.invoke('fetch-text', url),
  // viz-card 拍帧导出 PNG(离屏窗口 capturePage)
  vizCapture: (html: string, width: number, height: number) => ipcRenderer.invoke('viz-capture', html, width, height),
  // 启动动画: 选项/加载器 HTML/预览(主进程直接开一个 splash 窗播一遍)
  splashOptions: () => ipcRenderer.invoke('splash-options'),
  splashLoaderHtml: (kind: string) => ipcRenderer.invoke('splash-loader', kind),
  splashPreview: (kind: string) => ipcRenderer.invoke('splash-preview', kind),
  // Visual Inspector:向 webview guest 注入采集脚本(白名单 action,不接受任意脚本)
  webviewInspect: (guestInstanceId: number, action: string, params?: Record<string, unknown>) => ipcRenderer.invoke('webview-inspect', guestInstanceId, action, params),
  // ── 替身画像(Persona)──
  generatePersona: () => ipcRenderer.invoke('generate-persona'),
  getPersona: () => ipcRenderer.invoke('get-persona'),
  savePersona: (persona: string) => ipcRenderer.invoke('save-persona', persona),

  // ── 实时语音助手(豆包实时语音大模型)──
  voiceChatStart: (convId: string) => ipcRenderer.invoke('voice-chat-start', convId),
  voiceChatStop: () => ipcRenderer.invoke('voice-chat-stop'),
  voiceChatSendAudio: (pcm: ArrayBuffer) => ipcRenderer.invoke('voice-chat-send-audio', arrayBufferToBase64(pcm)),
  voiceChatState: () => ipcRenderer.invoke('voice-chat-state'),

  onAgentEvent: (cb) => {
    ipcRenderer.removeAllListeners('agent-event');
    ipcRenderer.on('agent-event', (_e: IpcRendererEvent, { convId, ev }) => cb(convId, ev));
  },
  onConversation: (cb) => {
    ipcRenderer.removeAllListeners('conversation');
    ipcRenderer.on('conversation', (_e: IpcRendererEvent, conv) => cb(conv));
  },
  onConversationRemoved: (cb) => {
    ipcRenderer.removeAllListeners('conversation-removed');
    ipcRenderer.on('conversation-removed', (_e: IpcRendererEvent, id) => cb(id));
  },
  onFocusConversation: (cb) => {
    ipcRenderer.removeAllListeners('focus-conversation');
    ipcRenderer.on('focus-conversation', (_e: IpcRendererEvent, id: string) => cb(id));
  },
  onFilesCwd: (cb) => {
    ipcRenderer.removeAllListeners('files-cwd');
    ipcRenderer.on('files-cwd', (_e: IpcRendererEvent, cwd: string) => cb(cwd));
  },
  onArenaCwd: (cb) => {
    ipcRenderer.removeAllListeners('arena-cwd');
    ipcRenderer.on('arena-cwd', (_e: IpcRendererEvent, cwd: string) => cb(cwd));
  },
  onConfirmRequest: (cb) => {
    ipcRenderer.removeAllListeners('confirm-request');
    ipcRenderer.on('confirm-request', (_e: IpcRendererEvent, req) => cb(req));
  },
  // Guardian 半自动放行通知(主进程自动放行了一条 shell 命令 → renderer toast)
  onGuardianNotice: (cb) => {
    ipcRenderer.removeAllListeners('guardian-auto');
    ipcRenderer.on('guardian-auto', (_e: IpcRendererEvent, n) => cb(n));
  },
  // P2-4: 完全访问二次确认被拒 / 授权到期自动回落
  onFullAccessBlocked: (cb) => {
    ipcRenderer.removeAllListeners('full-access-blocked');
    ipcRenderer.on('full-access-blocked', (_e: IpcRendererEvent, info) => cb(info));
  },
  onFullAccessExpired: (cb) => {
    ipcRenderer.removeAllListeners('full-access-expired');
    ipcRenderer.on('full-access-expired', (_e: IpcRendererEvent, info) => cb(info));
  },
  getGuardianStats: () => ipcRenderer.invoke('guardian-stats'),
  getModelCaps: (model?: string) => ipcRenderer.invoke('model-caps', model),
  onAskRequest: (cb) => {
    ipcRenderer.removeAllListeners('ask-request');
    ipcRenderer.on('ask-request', (_e: IpcRendererEvent, req) => cb(req));
  },
  askResponse: (id, answer) => { ipcRenderer.send('ask-response', { id, answer }); },
  onAskDismiss: (cb) => {
    ipcRenderer.removeAllListeners('ask-dismiss');
    ipcRenderer.on('ask-dismiss', (_e: IpcRendererEvent, msg) => cb(msg));
  },
  onPrivacyRequest: (cb) => {
    ipcRenderer.removeAllListeners('privacy-request');
    ipcRenderer.on('privacy-request', (_e: IpcRendererEvent, req) => cb(req));
  },
  onRemoteAgentEvent: (cb) => {
    ipcRenderer.removeAllListeners('remote-agent-event');
    ipcRenderer.on('remote-agent-event', (_e: IpcRendererEvent, ev) => cb(ev));
  },
  onVoiceChatEvent: (cb) => {
    ipcRenderer.removeAllListeners('voice-chat-event');
    ipcRenderer.on('voice-chat-event', (_e: IpcRendererEvent, ev) => cb(ev));
  },
  confirmResponse: (id, approved, scope) => ipcRenderer.send('confirm-response', { id, approved, scope }),
  // 隐私闸回执走独立通道(独立 pending 表,不受 confirm 链的 sessionApproved 旁路影响)
  confirmResponse2: (id, approved) => ipcRenderer.send('privacy-confirm-response', { id, approved }),
  // P2: 撤销 Computer Use 会话级授权
  revokeComputerUseApproval: (convId?: string) => ipcRenderer.invoke('revoke-cu-approval', convId),

  // ── AgentTeams ──
  listTeams: (convId: string) => ipcRenderer.invoke('team-list', convId),
  createTeam: (convId: string, members: Array<{ name: string; role: string }>) =>
    ipcRenderer.invoke('team-create', convId, members),
  deleteTeamById: (teamId: string) => ipcRenderer.invoke('team-delete', teamId),
  listTeamMembers: (teamId: string) => ipcRenderer.invoke('team-list-members', teamId),
  sendToTeamMember: (teamId: string, memberName: string, message: string) =>
    ipcRenderer.invoke('team-send-member', teamId, memberName, message),
  broadcastToTeam: (teamId: string, message: string) =>
    ipcRenderer.invoke('team-broadcast', teamId, message),
  teamOverview: (convId: string, cwd?: string) => ipcRenderer.invoke('team-overview', convId, cwd),
  onTeamEvent: (cb) => {
    ipcRenderer.removeAllListeners('team-event');
    ipcRenderer.on('team-event', (_e: IpcRendererEvent, payload: { teamId: string; ev: import('../shared/types').TeamEvent }) => cb(payload.teamId, payload.ev));
  },

  // ── 企业微信机器人 ──
  wecomBotStatus: () => ipcRenderer.invoke('wecom-bot-status'),
  wecomBotConnect: () => ipcRenderer.invoke('wecom-bot-connect'),
  wecomBotDisconnect: () => ipcRenderer.invoke('wecom-bot-disconnect'),
  onWeComBotEvent: (cb: (ev: { type: string; data?: unknown }) => void) => {
    ipcRenderer.removeAllListeners('wecom-event');
    ipcRenderer.on('wecom-event', (_e: IpcRendererEvent, ev: { type: string; data?: unknown }) => cb(ev));
  },

  // ── 飞书机器人 ──
  feishuBotStatus: () => ipcRenderer.invoke('feishu-bot-status'),
  feishuBotConnect: () => ipcRenderer.invoke('feishu-bot-connect'),
  feishuBotDisconnect: () => ipcRenderer.invoke('feishu-bot-disconnect'),
  onFeishuBotEvent: (cb: (ev: { type: string; data?: unknown }) => void) => {
    ipcRenderer.removeAllListeners('feishu-event');
    ipcRenderer.on('feishu-event', (_e: IpcRendererEvent, ev: { type: string; data?: unknown }) => cb(ev));
  },

  // ── 卡死取证心跳 / Freeze-watchdog heartbeat ──
  // renderer 主线程每秒发一次;main 侧停摆 >5s 即抓调用栈(见 main.ts freeze watchdog)。
  // 心跳带 visibilityState:窗口被遮挡/切到后台时,Chromium 会把 renderer 的定时器节流到
  // 1 次/分钟(这是省电,不是卡死)。main 侧拿到 hidden 就跳过判定,否则每分钟误报一次,
  // 而每次误报要跑两个 `sample 3s`(1ms 间隔全核采样),诊断反而成了卡顿源。
  // 实测 2026-11-20 12:50-13:09 连报 15 次,两个进程的采样主线程都停在 mach_msg(空闲)。
  startHeartbeat: () => {
    setInterval(() => {
      // preload 的 tsconfig 不含 dom lib(sandbox 下按 node 类型编译),但运行时 preload
      // 就在渲染进程里、document 一定存在 —— 走 globalThis 取值,不引入 dom 类型。
      let vis = 'unknown';
      try {
        const d = (globalThis as { document?: { visibilityState?: string } }).document;
        vis = d?.visibilityState ?? 'unknown';
      } catch { /* 非 DOM 上下文 */ }
      ipcRenderer.send('renderer-heartbeat', vis);
    }, 1000);
  },
};

// ArrayBuffer → base64(语音音频传输用)
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

contextBridge.exposeInMainWorld('kinet', api);

// 桌面宠物窗专用桥(pet.html 加载同一份 preload,只用到这几个):
// ← pet-eyes/pet-state 主进程推送;→ pet-drag-start/end 拖动;pet-open 双击切换主窗显隐。
// Pet-window bridge (pet.html loads this same preload and only uses these):
// ← pet-eyes/pet-state pushed by main; → pet-drag-start/end; pet-open = show dashboard.
contextBridge.exposeInMainWorld('kinetPet', {
  onEyes: (cb: (p: { x: number; y: number }) => void) => {
    ipcRenderer.removeAllListeners('pet-eyes');
    ipcRenderer.on('pet-eyes', (_e: IpcRendererEvent, p) => cb(p));
  },
  // 语言跟随主进程 settings.lang(不跟系统 locale:用户切语言宠物要跟着变)。
  // Language follows settings.lang, not the OS locale.
  onLang: (cb: (lang: string) => void) => {
    ipcRenderer.removeAllListeners('pet-lang');
    ipcRenderer.on('pet-lang', (_e: IpcRendererEvent, lang: string) => cb(lang));
  },
  onState: (cb: (s: string) => void) => {
    ipcRenderer.removeAllListeners('pet-state');
    ipcRenderer.on('pet-state', (_e: IpcRendererEvent, s) => cb(s));
  },
  // 光标进入/离开身形 → 主进程切换穿透(必须在按下前完成,见 main/pet.ts)。
  // Cursor entered / left the body → main toggles click-through (must happen before press).
  hover: (inside: boolean) => ipcRenderer.send('pet-hover', inside),
  dragStart: () => ipcRenderer.send('pet-drag-start'),
  dragEnd: () => ipcRenderer.send('pet-drag-end'),
  open: () => ipcRenderer.send('pet-open'),
  // ── 实用功能:会话感知 / 投喂 / 菜单 / 截图 / 剪贴板 ──
  // ← pet-badge { running } 运行中会话数;← pet-confirm { on } 有确认挂起(单击跳主窗)
  onBadge: (cb: (p: { running: number }) => void) => {
    ipcRenderer.removeAllListeners('pet-badge');
    ipcRenderer.on('pet-badge', (_e: IpcRendererEvent, p) => cb(p));
  },
  onConfirm: (cb: (p: { on: boolean }) => void) => {
    ipcRenderer.removeAllListeners('pet-confirm');
    ipcRenderer.on('pet-confirm', (_e: IpcRendererEvent, p) => cb(p));
  },
  click: () => ipcRenderer.send('pet-click'),
  menu: () => ipcRenderer.send('pet-menu'),
  // 迷你列表:渲染层画;选中会话/新会话/停止走这三个。Mini list actions.
  focusConv: (id: string) => ipcRenderer.send('pet-focus-conv', id),
  newConv: () => ipcRenderer.send('pet-new-conv'),
  cancelConv: (id: string) => ipcRenderer.send('pet-cancel-conv', id),
  // 投喂:drop 的文件路径列表 → 作为一条消息发给最近活跃会话。
  // Feed: dropped file paths → one message to the most recent conversation.
  feed: (files: string[]) => ipcRenderer.invoke('pet-feed', files),
  // 截图(隐藏宠物)→ 落盘 → 投喂。Screenshot (pet hidden) → file → feed.
  screenshot: () => ipcRenderer.invoke('pet-screenshot'),
  // 会话快照(迷你列表用)。Conversation snapshots for the mini list.
  conversations: () => ipcRenderer.invoke('get-conversations'),
  // 剪贴板感知:主进程在光标进入时读剪贴板,推 ← pet-clipboard { has, preview };
  // 点气泡 → feedClipboard 把全文发给最近会话(内容不经过渲染层)。
  // Clipboard: main peeks on hover and pushes a hint; feedClipboard sends the full text.
  feedClipboard: () => ipcRenderer.invoke('pet-feed-clipboard'),
  onClipboard: (cb: (p: { has: boolean; preview?: string }) => void) => {
    ipcRenderer.removeAllListeners('pet-clipboard');
    ipcRenderer.on('pet-clipboard', (_e: IpcRendererEvent, p) => cb(p));
  },
});
