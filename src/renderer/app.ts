// Dashboard renderer. Vanilla TS — no framework. Holds a local copy of conversations,
// applies streaming events, re-renders the changed bits. Settings + shell-confirm modal inline.
import { applyEvent, ENGINE_LABELS, CONTEXT_MODES } from '../shared/types';
import type { TodoItem } from '../shared/types';
import { t, engineLabel, setPluginEngineLabels, LANGS, type Lang } from '../shared/i18n';
import { swapBaseUrlForProtocol } from '../shared/providerEndpoints';
import { formatUsageStats } from '../shared/usage-format';
import { engineColor } from './engine-colors';
import type { ApprovalPolicy, AppSettings, AuthSettings, ChatMsg, Conversation, ContextMode, EngineKind, GitSnapshot, IntentInfo, KinetAPI, MemorySyncResult, PipelineStage, SkillInfo, ToolCatalogPayload, TeamInfo, TeamOverview, TeamMemberInfo, TeamEvent, MemberStatus, Turn, WorkflowState } from '../shared/types';
import { renderMarkdown as md, decodeHTMLEntities } from './markdown';
import { uxToast } from './ux-toast';
import { trapFocus, saveFocus } from './focus-manager';
import { mountFileDrawer, type FileDrawer } from './file-drawer';
import { mountFilesPane, type FilesPaneController } from './files-pane';
import { mountLinkPreview } from './link-preview';
import { planVizWidth } from './viz-width';
import { CodeEditor } from './code-editor';
import { setTownLang, setTownHomeDir, setTownStyle, setTownCallbacks, renderTown, refreshTownVillager, townOnConversationChanged, type TownCallbacks } from './town';
import { setNexusLang, setNexusCallbacks, renderNexus, refreshNexusNode, nexusOnConversationChanged, stopNexusAnimation } from './nexus';

declare global {
  interface Window {
    kinet: KinetAPI;
  }
}

const api: KinetAPI = window.kinet;
// 卡死取证心跳(与 dashboard 相同;quick panel 也可能卡死)
try { api.startHeartbeat?.(); } catch { /* 旧 preload 无此方法 */ }
const convs = new Map<string, Conversation>();
let order: string[] = [];
let selectedId: string | null = null;
let currentView: 'chat' | 'settings' | 'workbench' | 'pipeline' | 'templates' | 'cost' | 'ctools' | 'timeline' | 'town' | 'nexus' | string = 'chat';
// 插件 panel 注册表: name → { title, icon, html }。init 时从 main 加载。
// Plugin panel registry: name → { title, icon, html }. Loaded from main on init.
let pluginPanelRegistry: Array<{ name: string; title: string; icon?: string; html: string }> = [];
// 侧栏显示模式:grouped(按 cwd 分项目)或 flat(原始平铺)。localStorage 持久化。
let sidebarMode: 'grouped' | 'flat' = (localStorage.getItem('sb-mode') as 'grouped' | 'flat') || 'grouped';
// 侧边栏折叠状态(收起为图标栏)/ Sidebar collapsed state (icon rail when collapsed)
let sidebarCollapsed = localStorage.getItem('sb-collapsed') === '1';
// 运行中筛选:开启后侧栏只显示 running 状态的会话(快速跳到正在工作的频道)。
let runningOnly = false;
// 时间桶折叠态(localStorage 持久化,桶名=键;搜索/运行中筛选时强制展开防"搜到了看不见")
let collapsedBuckets = new Set<string>(JSON.parse(localStorage.getItem('sb-buckets') || '[]'));
// 排序模式:default = 按创建顺序(order 数组);recent = 按最后活动时间(updatedAt)倒序。
// 默认按最近活动排序(用户最关心最近活跃的频道)。持久化到 localStorage。
let sortByRecent = localStorage.getItem('sb-sort-recent') !== '0';
let searchQuery = ''; // 侧栏搜索关键词(过滤会话标题) / Sidebar search filter
// 最近常用频道:{ convId → { n: 打开次数, t: 最近打开时间(ms) } },localStorage 持久化。
// 埋点在 showChat(所有切换路径的唯一汇聚点),同会话 60s 内重复切换不重复计数。
// / Frequent channels: { convId → { n: open count, t: last open ts } }, recorded in showChat.
if (typeof window !== 'undefined') {
  // 调试/测试句柄:控制台可查埋点与强制重渲(生产无副作用,零 UI 暴露)
  (window as any).__freqDebug = { load: loadFreqMap, rerender: () => renderSidebar() };
}
const FREQ_KEY = 'sb-freq-convs';
const FREQ_MAX = 30; // 只留 top30,防 localStorage 无限膨胀 / Keep top 30 only
function loadFreqMap(): Record<string, { n: number; t: number }> {
  try { return JSON.parse(localStorage.getItem(FREQ_KEY) || '{}'); } catch { return {}; }
}
function trackConvOpen(id: string | null): void {
  if (!id) return;
  const m = loadFreqMap();
  const now = Date.now();
  const e = m[id];
  if (e && now - e.t < 60_000) { e.t = now; return; } // 60s 去重:同会话连续操作只算一次
  m[id] = { n: (e?.n ?? 0) + 1, t: now };
  // 超上限:按次数+时间淘汰最冷的
  const ids = Object.keys(m);
  if (ids.length > FREQ_MAX) {
    ids.sort((a, b) => (m[b].n - m[a].n) || (m[b].t - m[a].t));
    for (const k of ids.slice(FREQ_MAX)) delete m[k];
  }
  localStorage.setItem(FREQ_KEY, JSON.stringify(m));
}
// 常用区容器:与项目组(sb-proj)同款文件夹结构 —— head(chevron+图标+名+计数) + tasks ul,
// 永远置顶(renderSidebar 尾部 prepend);li 内必须套 ul,li>li 非法会被浏览器解析器重排。
// 折叠态持久化 localStorage('sb-freq-collapsed'),重启保持;折叠只收条目,head 常驻。
// / Frequent-block container: same folder UI as project groups; always pinned to top.
function ensureFreqSep(ul: HTMLElement): HTMLElement {
  let li = ul.querySelector('li.sb-freq') as HTMLElement | null;
  if (!li) {
    li = document.createElement('li');
    li.className = 'sb-freq';
    const folded = localStorage.getItem('sb-freq-collapsed') === '1';
    const head = document.createElement('div');
    head.className = 'sb-proj-head sb-freq-head';
    head.innerHTML =
      `<span class="sb-chevron${folded ? ' collapsed' : ''}"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>` +
      `<span class="sb-pico">${ICON.bolt}</span>` +
      `<span class="sb-pname">${esc(tr('sidebar.frequent'))}</span>` +
      `<span class="sb-fcount sb-pcount">0</span>`;
    head.onclick = () => {
      const now = !li!.classList.contains('freq-folded');
      li!.classList.toggle('freq-folded', now);
      localStorage.setItem('sb-freq-collapsed', now ? '1' : '0');
      head.querySelector('.sb-chevron')?.classList.toggle('collapsed', now);
      (li!.querySelector('.sb-freq-tasks') as HTMLElement | null)?.classList.toggle('collapsed', now);
    };
    li.appendChild(head);
    const tasksUl = document.createElement('ul');
    tasksUl.className = 'sb-proj-tasks sb-freq-tasks' + (folded ? ' collapsed' : '');
    li.appendChild(tasksUl);
  }
  return li;
}
let unreadCount = 0; // 滚到底部按钮上的未读消息计数 / Unread count badge on scroll-bottom button
// 后台会话完成标记:A 会话干活时 B 完成 → 侧栏 B 行加小圆点,切换/查看后清除。
// (未读 badge 只管当前会话的滚离底部;这是给"同时跑多个会话"的场景。)
const bgDoneConvs = new Set<string>();
// 每频道草稿:切频道前保存当前 composer 文本,切回时恢复。内存 Map,不持久化(会话关掉即丢,合理)。
// Per-conversation drafts: save on switch away, restore on switch back. v3.6.3 起持久化到 localStorage。
const convDrafts = new Map<string, string>();
// composer 空时 ↑ 回填的发送历史(shell 习惯);仅存手打文本,localStorage 持久化。
// Send history for ↑ recall in an empty composer (shell habit); typed text only, persisted in localStorage.
// 内存态在重启后清空 → 用户重启后按 ↑ 无反应(实锤反馈"还是没反应"的根因),必须落盘。
// In-memory state dies on restart → ↑ was dead after relaunch (the "still no response" report); persist it.
const sendHistory: string[] = [];
let sendHistoryIdx = -1; // -1 = 手打态;回填态中 ↑ 往旧走 / ↓ 往新走,走到空即回到手打态
const SEND_HISTORY_MAX = 50;
try { sendHistory.push(...JSON.parse(localStorage.getItem('send-history') || '[]')); } catch { /* 损坏即当空 */ }
// 统一记录点:send() 成功路径 + running 会话的排队/转向路径都走这里。
// Single recorder: both the successful send() path and the queue/steer paths (running conv) funnel here.
// 之前只有 send() 记录 → 用户在 running 会话高频用排队,↑ 永远无历史可回填(实锤 bug)。
// Previously only send() recorded → heavy queue users had an always-empty history (real bug).
function recordSendHistory(text: string): void {
  const t = text.trim();
  if (!t || sendHistory[sendHistory.length - 1] === t) return;
  sendHistory.push(t);
  if (sendHistory.length > SEND_HISTORY_MAX) sendHistory.splice(0, sendHistory.length - SEND_HISTORY_MAX);
  localStorage.setItem('send-history', JSON.stringify(sendHistory));
}
// 已删除会话 id(有界缓存):挡住删除后迟到的 onConversation 广播复活幽灵
const removedConvs = new Set<string>();
// 会话级"瞬时重试中"标记(从 status 事件文本派生):侧栏 dot 显示 retrying 态,与 conv.status 互补。
const convRetrying = new Set<string>();
// 侧栏 dot 状态机(v3.6.3 多态):running 下再分 等审批 / 瞬时退避中;终态 error/ready。
// confirmConvId 模块级 let,运行时已初始化;best-effort:无 id(如 head dot)只退回 running。
function dotState(c: Conversation, id?: string): string {
  if (c.status === 'running') {
    if (id && confirmConvId === id) return 'waiting';
    if (id && convRetrying.has(id)) return 'retrying';
    return 'running';
  }
  return c.turns[c.turns.length - 1]?.error ? 'error' : 'ready';
}
let draftPrevId: string | null = null; // showChat 上次处理的频道,用于检测切换 / last conv id showChat saw
// sidebar 分组折叠状态:内存 + localStorage 持久化(重启后保持,项目多时靠折叠找项目)
const collapsedProjects: Set<string> = (() => {
  try { return new Set(JSON.parse(localStorage.getItem('sb-collapsed-projects') ?? '[]') as string[]); } catch { return new Set<string>(); }
})();
// 三个写入口(组头点击/折叠全部/展开全部)统一走这里,防漏持久化
function saveCollapsedProjects(): void {
  try { localStorage.setItem('sb-collapsed-projects', JSON.stringify([...collapsedProjects])); } catch { /* quota */ }
}
const slashMenu = document.getElementById('slash-menu')!;
let skills: SkillInfo[] = []; // lazily fetched on first /
let slashHolding = false;  // mousedown 标签时临时抑制 blur 关闭
let slashItems: SkillInfo[] = []; // current filtered view
let slashIndex = 0;
let slashCategory: string | null = null; // 当前选中的分类筛选(null = 全部)
let attachments: { name: string; content: string }[] = []; // 📎 选 / 拖入的文件,发送时拼进 prompt
let imageAttachments: { name: string; dataUrl: string }[] = []; // 🖼️ 图片附件(base64 data URL)
let PRODUCT = 'KinetAios'; // 产品名(启动从 brand.json 读,所有显示处用这个)
let HOME_DIR = ''; // 用户主目录(brand API 同步拿到);cwd === HOME_DIR 时显示「未分类」
let lang: Lang = 'zh-CN'; // UI 语言(启动从 settings 读,切语言后更新 + applyI18nDOM)
// 成本预算缓存(设置页 load 时从 main 读,save 时原样回写,避免 async readSettingsForm)
let budgetCache: AppSettings['budget'] = { enabled: false, perSessionLimit: 0, dailyLimit: 0 };
// 多机协作:MCP Server + 远程节点配置缓存(同 budget 模式)
let localMcpServerCache: AppSettings['localMcpServer'] = { enabled: false, port: 18109, token: '' };
let remoteMcpServersCache: AppSettings['remoteMcpServers'] = [];
// 插件禁用列表缓存(由插件面板通过 pluginToggle IPC 直接修改,save settings 时原样回写)。
let disabledPluginsCache: string[] = [];
// 工具开关缓存(设置页「工具」面板维护;关闭的工具名列表,空 = 全部开启)
let disabledToolsCache: string[] = [];
// 工具目录(分组 + 每个工具描述/token),由 main 侧 tool-list IPC 返回
let toolCatalogCache: ToolCatalogPayload | null = null;
let lastSettingsSnapshot: AppSettings | null = null; // v3.1: 最近一次拉取的完整 settings(readSettingsForm 原样透传 pluginSettings 用)
// 模型配置档缓存(设置页保存时原样回写,不在 readSettingsForm 里从 DOM 读)
let profileCache: any[] = [];
let goalChainCache: string[] = []; // goal 监工:模型接力链缓存(设置面板打开时从 settings 同步,增删后随保存写回)
// 正在编辑的配置档 ID(null = 新建模式,有值 = 编辑模式)
let editingProfileId: string | null = null;
// 模型配置档弹层关闭(模块级,供全局 Esc/backdrop 关闭链复用)
// Close the profile modal (module-level for the global Esc/backdrop close chain).
function closeProfileModal(): void {
  document.getElementById('profile-editor-modal')?.classList.remove('show');
  editingProfileId = null;
}
// 远程节点缓存(从 main 进程拉取,含在线状态和工具数) / Remote node cache from main process
let remoteNodesCache: Array<{ name: string; url?: string; online: boolean; toolCount: number }> = [];
let filesController: FilesPaneController | null = null; // 「文件」tab 懒挂载
let fileDrawer: FileDrawer | null = null; // 右侧文件抽屉(聊天流点文件 chip 展开)
type DockTab = 'files' | 'git' | 'rules' | 'preview' | 'team';
let activeTab: 'chat' | DockTab = 'chat';
// git tab 状态:最近一次 snapshot + 当前右侧视图(history 默认 / 点文件或提交切到 diff)。
// view.contentHTML 是已转义 + 按行包好 .d-add/.d-del/.d-hunk 的安全 HTML。
let gitState: { snapshot?: GitSnapshot; view: { kind: 'history' } | { kind: 'diff'; title: string; contentHTML: string }; lastCwd: string; busy: boolean } = {
  view: { kind: 'history' },
  lastCwd: '',
  busy: false,
};
// rules tab:工作目录下的 KINET.md。rulesCwd 跟踪当前加载的 cwd,切会话且 cwd 变了就重载。
let rulesCwd = '';
let rulesEditor: CodeEditor | null = null;
function tr(key: string, params?: Record<string, string | number>): string {
  return t(lang, key, params);
}

// SVG 图标库 / SVG icon set (统一替代 emoji / unified emoji replacement)
const ICON = {
  copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>',
  speak: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 010 7M19 5a9 9 0 010 14"/></svg>',
  branch: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="3" r="2"/><circle cx="6" cy="21" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 5v14M18 8v2a4 4 0 01-4 4H6"/></svg>',
  replay: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 109-9 9 9 0 00-7.5 4"/><path d="M3 4v4h4"/><path d="M10 9l5 3-5 3z"/></svg>',
  export: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12"/></svg>',
  wrench: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 005.4-5.4l-2.1 2.1-2.4-.6-.6-2.4z"/></svg>',
  plug: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18M3 9h18M3 15h18"/></svg>',
  link: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1"/></svg>',
  bolt: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2L4.5 12.5a1 1 0 00.8 1.5H10l-1 8 8.5-10.5a1 1 0 00-.8-1.5H12z"/></svg>',
  folder: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>',
  doc: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
  globe: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/></svg>',
  graph: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v4M12 11L6.5 17M12 11l5.5 6"/></svg>',
  list: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
  branch2: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="3" r="2"/><circle cx="6" cy="21" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 5v14M18 8v2a4 4 0 01-4 4H6"/></svg>',
  edit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 013 3L12 15l-4 1 1-4z"/></svg>',
  del: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/><path d="M10 11v6M14 11v6"/></svg>',
  shield: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>',
} as const;

// ── SVGI:语义化状态图标库(与 ICON 同风格,14px 描边圆角)──
// 全部 UI 层 emoji/伪字符图标(看板/任务清单/事件流/远程 banner/job pill/git sync)统一从这里取。
// 规则:stroke=currentColor 继承文字色,颜色语义交给 CSS(color: var(--ok)/var(--err)/var(--accent))。
// SVGI: semantic status icons — same style as ICON (14px, stroked, round caps).
// All UI-level emoji/pseudo-glyph icons (workbench/todo cards/event stream/remote banner/job pill/git sync) come from here.
const SVGI = (w = 14, h = w): string => `<svg width="${w}" height="${h}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">`;
const svg = (body: string, w = 14, h = w): string => `${SVGI(w, h)}${body}</svg>`;
const SVGI_SET = {
  // 状态类
  clock: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', w),           // 最近活动/等待
  target: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="0.5" fill="currentColor"/>', w), // goal/进度墙
  checkCircle: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/>', w), // done/完成
  xCircle: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>', w),  // failed/错误
  pauseCircle: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><path d="M10.2 9.5v5M13.8 9.5v5"/>', w), // paused
  slashCircle: (w = 14) => svg('<circle cx="12" cy="12" r="9"/><path d="M6 6l12 12"/>', w),      // killed/仅本地
  hourglass: (w = 14) => svg('<path d="M7 3h10M7 21h10M8 3v3.5c0 1.5 4 3.5 4 5.5s-4 4-4 5.5V21M16 3v3.5c0 1.5-4 3.5-4 5.5s4 4 4 5.5V21"/>', w), // queued
  run: (w = 14) => svg('<circle cx="15" cy="5" r="1.6"/><path d="M12.5 21l1.8-6.5-3-3.2 1-4.3 3.2 3.4 3.5.6"/><path d="M11 8.5L7.5 10 6 13.5"/><path d="M8 14.5L5 17l1.5 3"/>', w), // running(跑步小人)
  // 对象类
  listCheck: (w = 14) => svg('<path d="M4 6.5l1.5 1.5L8 5.5M4 12.5l1.5 1.5L8 11.5M4 18.5l1.5 1.5L8 17.5M11.5 6.5H20M11.5 12.5H20M11.5 18.5H20"/>', w), // 任务清单
  clipboard: (w = 14) => svg('<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4.5V3h6v1.5"/><path d="M9 10h6M9 14h6M9 18h3.5"/>', w), // 计划/status
  user: (w = 14) => svg('<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.4 3.6-5 7-5s6.2 1.6 7 5"/>', w), // 用户消息
  bot: (w = 14) => svg('<rect x="4" y="8" width="16" height="11" rx="2.5"/><path d="M12 8V4.5M9 4.5h6"/><path d="M9 13v1.5M15 13v1.5"/>', w), // 助手消息
  wrench: (w = 14) => svg('<path d="M14.7 6.3a4 4 0 00-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 005.4-5.4l-2.1 2.1-2.4-.6-.6-2.4z"/>', w), // 工具调用
  chart: (w = 14) => svg('<path d="M4 4v16h16"/><path d="M8 16v-5M12.5 16V8M17 16v-3"/>', w),     // 费用/统计
  compress: (w = 14) => svg('<path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5"/>', w),             // 上下文压缩
  pencil: (w = 14) => svg('<path d="M17 3.5a2.1 2.1 0 013 3L8 18.5 4 20l1.5-4z"/>', w),           // 上下文编辑
  users: (w = 14) => svg('<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19.5c.6-2.8 2.8-4.3 5.5-4.3s4.9 1.5 5.5 4.3"/><path d="M15.5 5.8a3 3 0 010 5.4M17.5 15.4c1.7.6 2.8 1.9 3.2 3.9"/>', w), // team
  link: (w = 14) => svg('<path d="M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1"/>', w), // session
  boltOutline: (w = 14) => svg('<path d="M13 2L4.5 12.5a1 1 0 00.8 1.5H10l-1 8 8.5-10.5a1 1 0 00-.8-1.5H12z"/>', w), // 遥控 banner 默认
  plug: (w = 14) => svg('<path d="M9 7V3M15 7V3"/><path d="M6.5 7h11v4a5.5 5.5 0 01-11 0z"/><path d="M12 16.5V21"/>', w), // 远程启动
  shield2: (w = 14) => svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/>', w), // 安全
  sync: (w = 14) => svg('<path d="M7 4v10M7 14l-3-3M7 14l3-3M17 20V10M17 10l-3 3M17 10l3 3"/>', w), // git 已同步(上下对齐箭头)
  skip: (w = 14) => svg('<path d="M5 5l7 7-7 7M13 5l7 7-7 7"/>', w),                               // skipped(双箭头跳过)
  sparkles: (w = 14) => svg('<path d="M11 3.5C11.6 7.6 13.4 9.4 18 10.5C13.4 11.6 11.6 13.4 11 17.5C10.4 13.4 8.6 11.6 4 10.5C8.6 9.4 10.4 7.6 11 3.5Z"/><path d="M18.5 14C18.7 15.7 19.3 16.3 21 16.7C19.3 17.1 18.7 17.7 18.5 19.4C18.3 17.7 17.7 17.1 16 16.7C17.7 16.3 18.3 15.7 18.5 14Z"/>', w), // 思维链/魔法(sparkles, 曲线凹边四角星)
} as const;
// 语义别名:evLabel/STATUS_ICON 等调用点只写名字不写尺寸,统一 14px(头部等大号场景手动传 w)。
const sv = {
  clock: SVGI_SET.clock(), target: SVGI_SET.target(), checkCircle: SVGI_SET.checkCircle(),
  xCircle: SVGI_SET.xCircle(), pauseCircle: SVGI_SET.pauseCircle(), slashCircle: SVGI_SET.slashCircle(),
  hourglass: SVGI_SET.hourglass(), run: SVGI_SET.run(), listCheck: SVGI_SET.listCheck(),
  clipboard: SVGI_SET.clipboard(), user: SVGI_SET.user(), bot: SVGI_SET.bot(), wrench: SVGI_SET.wrench(),
  chart: SVGI_SET.chart(), compress: SVGI_SET.compress(), pencil: SVGI_SET.pencil(), users: SVGI_SET.users(),
  link: SVGI_SET.link(), boltOutline: SVGI_SET.boltOutline(), plug: SVGI_SET.plug(), shield2: SVGI_SET.shield2(),
  sync: SVGI_SET.sync(), skip: SVGI_SET.skip(),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33h0a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51h0a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v0a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>'), // 设置
  broom: svg('<path d="M19 4l-5.5 5.5M12.5 8.5L19 15l-1.5 4.5a17 17 0 01-6-2 17 17 0 01-4-4 17 17 0 01-2-6L10 6z"/><path d="M8.5 15.5L5 19"/>'), // 清理
} as const;

// Git 同步状态徽章图标(local-first,inline SVG;文字色继承,语义色走 .git-sync-* 类)
const SYNC_ICON = {
  // 已同步:上下双箭头(对齐)
  ok: SVGI_SET.sync(),
  // 仅本地(无远程)
  local: SVGI_SET.slashCircle(),
  // 有 remote 但无上游跟踪
  noup: svg('<path d="M12 5v14M12 5l-4 4M12 5l4 4"/>'),
} as const;
// 刷 index.html 里的静态文本([data-i18n] 元素)+ <html lang>。init 和切语言后调。
// 运行时注入的字符串(app.ts 各 render 函数)直接调 tr(),它们每次重建 innerHTML 自动跟随。
function applyI18nDOM(): void {
  document.documentElement.lang = lang;
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => { el.textContent = t(lang, el.dataset.i18n!); });
  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => { el.title = t(lang, el.dataset.i18nTitle!); });
  document.querySelectorAll<HTMLElement>('[data-i18n-placeholder]').forEach((el) => {
    // placeholder 里含 {product} 这类模板变量时必须带参替换,否则字面量漏给用户。
    // Placeholders may contain {product}-style params — always pass them through t().
    (el as HTMLInputElement).placeholder = t(lang, el.dataset.i18nPlaceholder!, { product: PRODUCT });
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(lang, el.dataset.i18nAria!)); });
  // 模式按钮的 title 跟随当前模式(不是静态 key),applyI18nDOM 会重写 title,这里补回去。
  syncSidebarModeBtn();
  // 审批 pill 文案/菜单也跟随语言与当前档位重刷(标签不再带 data-i18n,避免被重置成默认档)
  syncApprovalPill();
}

// ---------- bootstrap ----------
(async function init() {
  // 阻止 Electron 把拖入的文件当成 URL 打开(默认会让整个窗口跳转/白屏)。
  // 只有 #input 的 drop 真正接收文件(见 wireUi)。
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());

  // 后台降载:窗口失焦/被遮挡时冻结合成器动画 + 卸掉常驻玻璃模糊(styles.css 的
  // html.anim-paused 规则)。Chromium 只节流后台 rAF,不节流 CSS 合成器动画 ——
  // goal 脉冲/直播点/光标闪烁在无人看时仍逐帧合成,GPU 进程常驻 10–30% CPU,
  // 且每帧重算 backdrop-filter 模糊把 WindowServer 顶满(全机 UI 卡)。回焦即恢复。
  // / Background shedding: freeze compositor animations and drop always-on glass
  // blur while unfocused/occluded. Chromium throttles background rAF but NOT
  // compositor CSS animations — pulses/cursor-blink keep submitting frames nobody
  // watches, pinning the GPU process and dragging WindowServer (system-wide jank).
  const setAnimPaused = (paused: boolean): void => {
    document.documentElement.classList.toggle('anim-paused', paused);
  };
  window.addEventListener('blur', () => setAnimPaused(true));
  window.addEventListener('focus', () => setAnimPaused(false));
  document.addEventListener('visibilitychange', () => setAnimPaused(document.hidden));
  if (document.hidden) setAnimPaused(true);

  // 临时诊断:按 F8 打印 #input 布局链所有元素的实际渲染尺寸
  // Temp diagnostic: press F8 to dump #input layout chain dimensions
  document.addEventListener('keydown', (e) => {
    // Ctrl/Cmd+F → 会话内搜索(聊天视图时)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f' && currentView === 'chat') {
      e.preventDefault();
      chatSearchOpen();
      return;
    }
    // Ctrl/Cmd+K → 命令面板(任意视图)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (paletteEl().hidden) openPalette(); else closePalette();
      return;
    }
    // ↑/↓ 侧栏会话切换:焦点在输入类控件时裸键让给 composer(光标移动/回填),Alt+↑/↓ 全局兜底 ——
    // 发送后焦点自动回 composer 是常态,裸 ↑↓ 在该状态下永远到不了侧栏(用户实测"没反应"的第二个根因)。
    // ↑/↓ sidebar conversation nav; bare keys are ceded to focused editable controls
    // (caret/recall), Alt+↑/↓ works everywhere — focus returns to composer after send, so bare
    // ↑/↓ could never reach the sidebar in that common state (second "no response" root cause).
    const isSidebarNav = e.key === 'ArrowUp' || e.key === 'ArrowDown';
    if (isSidebarNav && e.altKey && !e.ctrlKey && !e.metaKey && currentView === 'chat') {
      e.preventDefault();
      sidebarStep(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (isSidebarNav && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const ae = document.activeElement as HTMLElement | null;
      const editable = ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.tagName === 'SELECT' || ae.isContentEditable);
      if (!editable && currentView === 'chat') {
        e.preventDefault();
        sidebarStep(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
    }
    // Ctrl/Cmd+P → 频道速跳(任意视图;p 命中浏览器打印,Ctrl+P 桌面端无冲突)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      if (jumpEl().hidden) openJump(); else closeJump();
      return;
    }
    // '?' → 快捷键速查(焦点不在输入框时;Shift+/ = '?')
    if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ae = document.activeElement as HTMLElement | null;
      const tag = ae?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !(ae as HTMLElement | null)?.isContentEditable) {
        e.preventDefault();
        showShortcutsSheet();
        return;
      }
    }
    if (e.key === 'F8') {
      const ids = ['chat-view', 'chat-content', 'turns', 'input', 'attach-row', 'composer', 'composer-bar'];
      const rows: string[] = [];
      for (const id of ids) {
        const el = document.getElementById(id) || document.querySelector('.' + id);
        if (!el) { rows.push(`${id}: NOT FOUND`); continue; }
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        rows.push(`${id}: ${Math.round(r.height)}h (top=${Math.round(r.top)}) pad=${cs.padding} margin=${cs.margin} border=${cs.borderWidth} flexS=${cs.flexShrink}`);
      }
      // Also log the window viewport height
      rows.push(`viewport: ${window.innerHeight}`);
      rows.push(`chat-content bottom: ${Math.round(document.getElementById('chat-content')?.getBoundingClientRect().bottom ?? -1)}`);
      const inputEl = document.getElementById('input');
      if (inputEl) {
        const r = inputEl.getBoundingClientRect();
        rows.push(`#input bottom: ${Math.round(r.bottom)} (距窗口底: ${window.innerHeight - Math.round(r.bottom)}px)`);
      }
      const msg = rows.join('\n');
      console.log('[F8 Layout Dump]\n' + msg);
      uxToast.err(msg);
    }
    // F9 = 切换布局调试边框 / Toggle layout debug borders
    if (e.key === 'F9') {
      const styleId = '__layout_debug__';
      let s = document.getElementById(styleId) as HTMLStyleElement | null;
      if (s) { s.remove(); uxToast.info(tr('toast.layoutBorderOff')); return; }
      s = document.createElement('style');
      s.id = styleId;
      s.textContent = `
        #chat-view { outline: 2px solid red !important; }
        #chat-content { outline: 2px solid orange !important; }
        #turns { outline: 2px solid yellow !important; }
        #input { outline: 2px solid lime !important; }
        .attach-row { outline: 2px solid cyan !important; }
        #composer { outline: 2px solid magenta !important; }
        .composer-bar { outline: 2px solid pink !important; }
      `;
      document.head.appendChild(s);
      uxToast.info(tr('toast.layoutBorderOn'));
    }
  });

  try {
    // 配置(语言 + 主题 + CLI 引擎开关)和产品名都启动时读一次。语言/主题切走后同步更新。
    const settings = await api.getSettings();
    lang = settings.lang;
    applyTheme(settings.theme);
    applyFontScale(settings.fontScale ?? 100);
    applyCompactMeta(settings.compactMeta === true);
    const brand = await api.getBrand();
    PRODUCT = brand.productName;
    HOME_DIR = brand.homeDir;
    document.title = PRODUCT;

    // 初始化小镇视图的依赖 / Init town view deps
    setTownLang(lang);
    setTownHomeDir(HOME_DIR);
    setTownStyle(settings.townStyle ?? 'classic');
    const townCallbacks: TownCallbacks = {
      send: (id, text) => { void api.send(id, text); },
      cancel: (id) => { api.cancel(id); },
      selectChat: (id) => { selectedId = id; showChat(); renderSidebar(); },
      newTask: (cwd) => { void newTaskInProject(cwd); },
      newProject: () => { void newProject(); },
      showWorkbench: () => showWorkbench(),
      convs: () => convs,
      order: () => order,
      remoteNodes: () => remoteNodesCache,
      remoteTask: async (serverName, prompt) => api.callRemoteAgent(serverName, prompt),
    };
    setTownCallbacks(townCallbacks);
    // 侧栏品牌名:index.html 的 <span id="brand">,只改文本(spark 图标是旁边的兄弟节点,别重复注入)
    const brandEl = document.getElementById('brand');
    if (brandEl) brandEl.textContent = PRODUCT;
    (document.getElementById('composer') as HTMLTextAreaElement).placeholder = tr('composer.placeholder', { product: PRODUCT });
    // 品牌名下方版本小字:IPC 回填后移除 hidden(hidden 兜底是 !important,不能只改 display)
    void api.getAppVersion().then((v) => {
      const verEl = document.getElementById('brand-ver');
      if (verEl) { verEl.textContent = 'v' + v; verEl.removeAttribute('hidden'); }
    }).catch(() => {});
    // 家族行:brand.familyHidden=true(main 已不填缺省)→ 保持 hidden;否则填链接+文案
    // / Family row: hidden stays hidden when familyHidden=true (main skips defaults).
    void api.getBrand().then((b) => {
      const fam = document.getElementById('sb-family') as HTMLAnchorElement | null;
      if (!fam || !b.familyUrl) return;
      fam.href = b.familyUrl;
      fam.removeAttribute('hidden');
      const lbl = document.getElementById('sb-family-label');
      if (lbl) lbl.textContent = (lang.startsWith('zh') ? (b.familyLabelZh || b.familyLabel) : (b.familyLabel || b.familyLabelZh)) || '';
    }).catch(() => {});
    applyI18nDOM();

    const list = await api.getConversations();
    for (const c of list) {
      convs.set(c.id, c);
      if (!order.includes(c.id)) order.push(c.id);
    }
    if (order.length) selectedId = order[0];
  } catch (e) {
    console.error('init failed', e);
    document.body.innerHTML = `<div style="padding:48px;text-align:center;color:#f44336;font-family:system-ui">
      <h2><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4px;margin-right:6px"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/></svg> 初始化失败</h2>
      <p>${esc(String(e))}</p>
      <p>请重启应用。如问题持续,检查 userData/history.db 是否损坏。</p>
    </div>`;
    return;
  }

  api.onConversation((conv) => {
    if (removedConvs.has(conv.id)) return; // 删除后迟到的广播:拒绝复活幽灵
    const prev = convs.get(conv.id);
    const isNew = !prev;
    if (prev && prev.turnsLoaded === true && conv.turnsLoaded !== true) {
      // LRU 保护:本地已加载 turns,但广播来的是 head 态(另一个消费点触发)—— 保留本地 turns
      // Local turns are loaded but broadcast is head-only — keep local copy.
      // 但瘦身广播(emitConversation 超 600K 时 turns=[最后一个turn])携带了新 turn:
      // 直接丢弃会让新发的 user turn 不上屏(执行照跑、UI 无显示)。按 turnCount 判断有新增
      // 就把广播里的最新 turn 追加/替换到本地副本尾部。
      // Slim broadcast (turns=[last]) carries the NEW turn — merge it in, otherwise
      // the just-sent user message never renders while the task runs headless.
      const merged = { ...conv, turns: prev.turns, turnsLoaded: true };
      if (conv.turns.length && (conv.turnCount ?? prev.turns.length) > prev.turns.length) {
        const fresh = conv.turns[conv.turns.length - 1];
        const prevLast = prev.turns[prev.turns.length - 1];
        // 同一轮(pending turn 已存在)→ 替换;新一轮 → 追加。
        if (prevLast && prevLast.prompt === fresh.prompt && !prevLast.done && !prevLast.answer) {
          merged.turns = [...prev.turns.slice(0, -1), fresh];
        } else {
          merged.turns = [...prev.turns, fresh];
        }
      } else if (conv.turns.length && prev.turns.length) {
        // 终态升级(2026-12-16「点取消还是三个点」):取消不走 done/error 事件,
        // TaskManager.cancel 原地写 done/error 后广播;超重会话(>600K)广播被瘦身成
        // turns=[last]+turnsLoaded:false 进到这里,而 turnCount 不变 → 上面的增量分支
        // 跳过,本地 done=false 的 streaming turn 被保留 → 三点+spinner 永久残留。
        // 判据:同一轮(prompt 相同)且广播版已终态、本地版未终态 → 必须并入广播版。
        // Terminal upgrade on the SAME turn (cancel path): slim broadcast carries the
        // finished turn but turnCount didn't grow — merge it in or the typing dots stay.
        const fresh = conv.turns[conv.turns.length - 1];
        const prevLast = prev.turns[prev.turns.length - 1];
        if (fresh && prevLast && prevLast.prompt === fresh.prompt && !prevLast.done && fresh.done) {
          merged.turns = [...prev.turns.slice(0, -1), fresh];
        }
      }
      convs.set(conv.id, merged);
    } else if (conv.id !== selectedId && prev?.turnsLoaded !== true && conv.turnsLoaded !== false && conv.turns.length > 1) {
      // P1: 非选中且本地未加载的会话 —— 丢弃广播带来的全量 turns 存 head 态(与主进程
      // LRU 同策略),防止未打开会话的历史经广播常驻 renderer 堆。切换时 ensureTurnsLoaded 按需拉。
      convs.set(conv.id, { ...conv, turns: conv.turns.slice(-1), turnsLoaded: false });
    } else {
      convs.set(conv.id, conv);
    }
    if (conv.status === 'running') ensureElapsedTicker();
    // 取消路径不走 done/error 事件 → 只能靠这里的状态广播触发队列 flush
    if (conv.status === 'ready' && conv.turns.at(-1)?.done) flushQueue(conv.id);
    if (isNew) { order.unshift(conv.id); renderSidebar(); }
    else refreshSidebarLi(conv.id);
    // onAgentEvent 的 done/error 已调 renderMain();这里再调会双重全量重建
    // (renderMain 遍历所有 turn 做 markdown 渲染,长会话 O(n) CPU)。
    // 用 scheduleRenderMain(debounce→updateLastTurnIncremental) 替代:
    // 只增量更新最后一个 turn + head,不重建整列;已在下一帧排队则合并。
    if (conv.id === selectedId) scheduleRenderMain();
    // 工作台:并发任务下广播频率 = 任务数 × 事件数,全量重建走调度器合并。
    if (currentView === 'workbench') scheduleWorkbench();
    if (currentView === 'town') townOnConversationChanged();
    if (currentView === 'nexus') nexusOnConversationChanged();
    // 转发 conversation 更新给所有插件 iframe (替代轮询)
    // Forward conversation updates to all plugin iframes (replaces polling)
    // 每个插件收到的 target 必须匹配自己的 source 名
    // 只在 done/error(回合结束)时转发 —— 每个流式 token/tool 都发会导致大量 postMessage
    // 序列化整个 conv 对象(含所有 turns + tool result 原文),严重浪费内存和 CPU。
    if (conv.status === 'ready') {
      for (const panel of pluginPanelRegistry) {
        broadcastToPlugins({ target: panel.name, type: 'conversationUpdate', conv });
      }
    }
  });
  api.onConversationRemoved((id) => {
    removedConvs.add(id);
    if (removedConvs.size > 500) removedConvs.delete(removedConvs.values().next().value!); // 有界
    convs.delete(id);
    queuedByConv.delete(id); // 会话删除即清队列
    order = order.filter((x) => x !== id);
    if (selectedId === id) selectedId = order[0] ?? null;
    renderSidebar();
    renderMain();
    if (currentView === 'workbench') scheduleWorkbench(); // 会话删除也会触发
    if (currentView === 'town') townOnConversationChanged();
    if (currentView === 'nexus') nexusOnConversationChanged();
  });
  // 系统通知点击 → 聚焦并切到对应会话(会话可能已被删,缺失则静默留在当前)
  api.onFocusConversation((id) => {
    if (id && convs.has(id)) { selectedId = id; showChat(); renderSidebar(); }
  });
  // 非 token 事件(tool/cost/status/context)的 renderMain 做 debounce:
  // AgentLoop 一轮 ReAct 可能连发多个 tool+cost 事件,每次 renderMain 全量重建 DOM +
  // markdown 渲染所有 turn,导致 O(n²) CPU + 大量临时 DOM 节点(内存泄漏的主因)。
  // 流式期间:只更新 head 和当前 turn 的步骤(steps 容器 + streaming-status),其他 turn 不动。
  // 这样 tool 来时只动小范围 DOM,不重建几百个节点。
  // done/error/sessionStarted 才全量 renderMain。
  let renderMainPending = false;
  let pendingFullRender = false;
  function scheduleRenderMain(): void {
    if (renderMainPending) { pendingFullRender = true; return; }
    renderMainPending = true;
    pendingFullRender = false;
    requestAnimationFrame(() => {
      renderMainPending = false;
      if (pendingFullRender) { pendingFullRender = false; scheduleRenderMain(); return; }
      updateLastTurnIncremental();
    });
  }

  api.onAgentEvent((convId, ev) => {
    const conv = convs.get(convId);
    if (!conv) return;
    // 终态残响闸:cancel 是协作式 abort,状态翻 ready 后残余 token/tool 还会推来。
    // 不挡的话取消后文本继续上屏滚动(2026-12-09「点停止界面还在动」)。
    // 主进程以 emitConversation 快照为准已终态收敛,这里丢弃一切非 running 事件。
    // Terminal echo gate: drop stray events after the conversation left 'running'.
    // 2026-12-16 修复:done/error 不能拦 —— 取消路径 send() 已乐观置 ready,主进程
    // 广播的 done 是渲染层把 pending 步骤标中断、typing 三点消失、stopClass 复位的
    // 唯一信号;拦掉 = 「点取消还是三个点」(2026-12-16 用户截图实证)。token/tool/
    // cost/status 才是残响。applyEvent 对 done 幂等(重复 done 只是重标 t.done)。
    if (conv.status !== 'running' && ev.type !== 'done' && ev.type !== 'error') return;
    applyEvent(conv, ev);
    if (convId === selectedId) {
      if (ev.type === 'token') {
        // 思维链增量不进正文流(应用时 applyEvent 已折进 t.reasoning),
        // 仅打节拍触发重渲(渲染函数从 t.reasoning 生成折叠卡)。 / CoT tokens never enter the answer stream.
        if (ev.channel === 'reasoning') scheduleRenderMain();
        else streamAppend(ev.text);
      } else if (ev.type === 'done' || ev.type === 'error') {
        convRetrying.delete(convId); // 终态:退出 retrying 态
        // done/error 必须立即渲染(状态切换 + 最终 answer markdown)
        stopStreamRate(); // 速率 interval 先停,避免 append 到已被重建的 DOM
        if (renderMainPending) { renderMainPending = false; pendingFullRender = false; }
        // hold 模式(看历史/已取消)→ 记录视口锚点,重渲染后恢复到同一位置。
        // 绝对 scrollTop 在内容高度变化(markdown 重渲)后无意义,必须锚定到 turn。
        // Hold mode → anchor to the topmost visible turn so the re-render
        // (which changes content height via markdown re-parse) restores the same view.
        if (!userAtBottom) captureScrollAnchor();
        // 2026-10-21 界面卡死修复:goal 循环每轮 done/error 都全量 renderMain
        // (30 turn × markdown 重建),轮间间隔只有几秒 → 渲染层被重建任务连续
        // 塞满,点击/聚焦作废(体感:卡死、输入框光标进不去)。改走增量路径:
        // 只就地替换最后一个 turn(终态 markdown + 取消标记),内部在找不到
        // streaming 元素时自动回退全量 renderMain —— 非循环场景语义不变。
        // / Goal loops fire done/error every few seconds; a full renderMain per
        // round wedged the renderer. Replace only the last turn in place; falls
        // back to renderMain() when no streaming element exists.
        updateLastTurnIncremental();
        // 回合结束刷新意图账本(完成/证据变化只在这里需要重取)
        void refreshIntents(convId);
        // 后台会话完成标记:不是当前正在看的会话 → 侧栏加小圆点提示
        if (convId !== selectedId) { bgDoneConvs.add(convId); renderSidebar(); }
        // 消息排队:回合结束自动发出队列里的下一条
        // goal 循环例外:flushQueue 只在监工评估窗口(status='ready')外才会发出,
        // 而那个窗口发出的消息会被主进程 goalLoopLive 拦下转修正队列 —— 与 UI 排队
        // 语义冲突(UI 队列已清、消息却变成下一轮修正)。goal 会话的 queued 消息
        // 不自动 flush,改为直接转修正队列(用户排队的本意就是"接下来的方向")。
        flushQueue(convId);
        // 未读计数:AI 完成回复但用户不在底部 → 累加 badge
        if (!userAtBottom && ev.type === 'done') { unreadCount++; updateBadge(); }
      } else if (ev.type === 'tool' && (ev.name === 'intent' || ev.name === 'intent_done')) {
        // 意图在轮中变化:建/改/完成都即时反映到任务条
        void refreshIntents(convId);
      } else if (ev.type === 'status') {
        // 进度跟随:status 变化(工具开跑/结束)时用户在底部 → 贴底
        if (userAtBottom && convId === selectedId) stickToBottomSoon();
        // 瞬时重试/空回复推促的 status 文本 → 标记 retrying(侧栏 dot 用),结束/下条非重试 status 清除。
        // best-effort 文本派生(主进程无结构化 retrying 信号);不命中不改变行为。
        const was = convRetrying.has(convId);
        const isRetry = /重试\s*\d+\/\d+|推促重试/.test(ev.text ?? '');
        if (isRetry) convRetrying.add(convId);
        else if (was) convRetrying.delete(convId);
        // status 事件(工具执行中 / 上下文压缩等)必须立即更新 DOM:
        // 走 debounce 会在下一帧丢失(如果 token 先到并清了 statusNote)。
        // 频率低(每次工具调用前一条),同步渲染无性能问题。
        updateStreamingStatus(conv);
      } else {
        // tool/cost/context — debounce 到下一帧
        scheduleRenderMain();
        // 进度跟随:工具事件到达且用户在底部 → 保持贴底;滚离时呼吸提示有新动作
        // (cost 高频不带新 DOM,不触发;pulseJumpBtn 是纯视觉 1.4s 自灭)
        if (ev.type === 'tool') {
          if (userAtBottom && !scrollFrozen) stickToBottomSoon();
          else if (convId === selectedId) pulseJumpBtn();
        }
      }
      // Artifact 检测:done 时最终检测一次(流式期间已有防抖检测)
      if (ev.type === 'done') {
        const html = detectArtifact(conv.turns[conv.turns.length - 1]?.answer ?? '');
        if (html) {
          updatePreview(html);
          showPreviewTab();
          renderArtifactVersions(conv);
        }
      }
    }
    if (ev.type !== 'token') {
      refreshSidebarLi(convId); // 增量:只改 dot/meta,不重建整列表(全量重建在多步任务下烧 GPU)
      if (currentView === 'workbench') {
        if (ev.type === 'cost' || ev.type === 'done' || ev.type === 'error') {
          // ponytail: 增量刷新单卡;新任务/删除走 onConversation → 全量 renderWorkbench,这里只更新统计/时间/图标。
          refreshWbCard(conv.cwd || '');
        }
        // status 变化(running↔ready)直接影响「最近活动」行的置顶/呼吸点 → 轻量整区重建。
        // 节流:同一 conv 300ms 内多次 status 事件只刷一次。
        if (ev.type === 'status') {
          const now = Date.now();
          if (now - (wbRecentRefreshAt[convId] ?? 0) > 300) {
            wbRecentRefreshAt[convId] = now;
            scheduleWorkbench(); // 节流合并,N 任务并发时不再 N 倍全量重建
          }
        }
      }
      if (currentView === 'town') refreshTownVillager(conv);
      if (currentView === 'nexus') refreshNexusNode(conv);
    } else if (currentView === 'nexus') {
      // NEXUS 视图下 token 也需要刷新 overlay,否则用户看不到流式回复。
      // Nexus 内部已有 rAF 防抖,不会高频重建 DOM。
      refreshNexusNode(conv);
    }
  });
  api.onConfirmRequest((req) => showConfirm(req));
  // Guardian 半自动放行了一条命令 → 轻提示(让用户知道哪条被模型审过并放行)
  api.onGuardianNotice?.((n) => uxToast.info(tr('guardian.autoToast', { cmd: n.cmd.slice(0, 60), confidence: Math.round((n.confidence || 0) * 100) })));
  // P2-4: 完全访问二次确认被拒 / 授权到期自动回落 → 同步档位控件 + toast
  const onFullAccessGuard = (info: { settings?: AppSettings; message?: string }) => {
    if (info?.settings) {
      lastSettingsSnapshot = info.settings;
      approvalCurrent = info.settings.approval;
      syncApprovalPill();
      const ap = document.getElementById('s-approval') as HTMLSelectElement | null;
      if (ap) ap.value = info.settings.approval;
      const sb = document.getElementById('s-sandbox') as HTMLSelectElement | null;
      if (sb) sb.value = info.settings.sandbox;
    }
    uxToast.warn(info?.message || tr('fullAccess.expired'));
  };
  api.onFullAccessBlocked?.((info) => onFullAccessGuard(info));
  api.onFullAccessExpired?.((info) => onFullAccessGuard(info));
  api.onAskRequest((req) => showAskCard(req));
  // main 侧超时(10min)/中止解脱:同步关卡,防卡片残留锁焦点+提交空打。
  // 只关卡不回执(resolver 已被 main 删);id 匹配防误关新弹的卡。
  api.onAskDismiss(({ id }) => {
    if (activeAskId && id === activeAskId && activeAskDone) activeAskDone('__dismissed__', true);
  });
  // 隐私闸弹窗:独立通道,用 showConfirmDialog(无「不再询问」checkbox),拒绝/超时都回 deny
  api.onPrivacyRequest(async (req) => {
    const approved = await showConfirmDialog(tr('settings.privacy.title'), req.msg, { okLabel: tr('privacy.allow') });
    api.confirmResponse2(req.id, approved);
  });

  // memory-sync 同步进度:阶段名走 i18n(memsync.phase.*),pct=-1 表示该阶段无百分比(网络 IO)
  const memSyncPhaseLabel = (phase: string): string => tr(`settings.memsync.phase.${phase}`);
  api.onMemorySyncProgress(({ phase, p }) => {
    const el = document.getElementById('s-memsync-status');
    if (!el) return; // 设置页没开着就丢弃(下次同步重新显示)
    const pct = p >= 0 ? ` ${Math.min(99, Math.round(p * 100))}%` : '';
    el.textContent = tr('settings.memsync.progress', { phase: memSyncPhaseLabel(phase), pct: pct.trim() || '…' });
  });

  // Agent Team 实时事件:member 状态/token/工具/完成
  api.onTeamEvent((teamId, ev) => {
    handleTeamEvent(teamId, ev);
  });

  // 远程 Agent 事件:别的机器正在调本机 Agent 干活 → 显示浮动状态条。
  api.onRemoteAgentEvent((ev) => {
    showRemoteAgentBanner(ev);
  });

  // 版本更新:启动静默检查(main 侧 24h 节流)发现新版本 → 轻提示,不打断主流程
  api.onUpdateAvailable((info) => {
    if (info.hasUpdate && info.latest) uxToast.info(tr('update.toast', { v: info.latest }));
  });

  // 加载已保存的模型配置档到缓存 + 填充下拉
  api.getSettings().then((s) => { profileCache = s.modelProfiles || []; lastSettingsSnapshot = s; initApprovalPill(s.approval); });
  void fillModelHints();
  wireUi();
  initScrollBottomBtn();
  syncSidebarModeBtn();
  syncViewButtons();
  renderSidebar();
  renderMain();
})();

// ---------- sidebar ----------
// 两种模式:grouped(按 cwd 分项目)和 flat(原始平铺)。底部按钮切换。
// 侧栏右键菜单状态与函数(模块顶层,renderSidebar 也要调用 showConvMenu)
let ctxTargetConvId: string | null = null; // 当前右键菜单作用的会话 id
let ctxTargetProjCwd: string | null = null; // 当前右键菜单作用的项目 cwd
let ctxConvMenu: HTMLElement; // 会话右键菜单 DOM(在 wireUI 时迁移到 body)
let ctxProjMenu: HTMLElement; // 项目右键菜单 DOM

// 显示会话菜单 — 锚到点击位置,视口边缘钳位
// 右键菜单键盘可达(2026-09):focus 菜单容器,方向键在 .ctx-item 间移动,Enter 激活,Esc 关闭。
function focusMenuKeyboard(menu: HTMLElement): void {
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  const items = [...menu.querySelectorAll<HTMLElement>('.ctx-item')];
  items.forEach((el, i) => {
    el.setAttribute('role', 'menuitem');
    el.tabIndex = i === 0 ? 0 : -1;
  });
  menu.onkeydown = (e) => {
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); (document.activeElement as HTMLElement)?.click(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeAllCtxMenus(); }
  };
  menu.focus();
  (items[0] ?? menu).focus();
}

function showConvMenu(convId: string, x: number, y: number): void {
  ctxTargetConvId = convId;
  ctxTargetProjCwd = null;
  ctxProjMenu.hidden = true;
  // 置顶项文案随会话状态切换(置顶/取消置顶)
  const c = convs.get(convId);
  const pinState = ctxConvMenu.querySelector('#ctx-pin-state');
  if (pinState) pinState.textContent = c?.pinned ? tr('ctx.unpin') : '';
  ctxConvMenu.hidden = false;
  focusMenuKeyboard(ctxConvMenu);
  requestAnimationFrame(() => {
    const r = ctxConvMenu.getBoundingClientRect();
    const maxX = window.innerWidth - r.width - 4;
    const maxY = window.innerHeight - r.height - 4;
    ctxConvMenu.style.left = Math.min(x, maxX) + 'px';
    ctxConvMenu.style.top = Math.min(y, maxY) + 'px';
  });
}
function showProjMenu(cwd: string, x: number, y: number): void {
  ctxTargetProjCwd = cwd;
  ctxTargetConvId = null;
  ctxProjMenu.hidden = false;
  focusMenuKeyboard(ctxProjMenu);
  requestAnimationFrame(() => {
    const r = ctxProjMenu.getBoundingClientRect();
    const maxX = window.innerWidth - r.width - 4;
    const maxY = window.innerHeight - r.height - 4;
    ctxProjMenu.style.left = Math.min(x, maxX) + 'px';
    ctxProjMenu.style.top = Math.min(y, maxY) + 'px';
  });
}
function closeAllCtxMenus(): void {
  ctxConvMenu.hidden = true;
  ctxProjMenu.hidden = true;
  ctxTargetConvId = null;
  ctxTargetProjCwd = null;
}

// 侧边栏增量更新:agent 事件流(tool/cost 等,多步任务上百个)不再全量重建
// 73 个 <li>(innerHTML 解析 + 事件绑定 + 布局/整形/绘制,GPU 烧到 50%),
// 只就地刷新该会话 li 的呼吸灯 class 和 meta 文字。
// 全量重建仍保留给结构性变化(增删会话/搜索/排序),走 renderSidebar()。
// Incremental sidebar update: patch dot class + meta text in place instead
// of rebuilding the whole list on every agent event.
// 侧栏全量重建的合并器(500ms 尾沿):refreshSidebarLi 的兜底路径(li 不在 DOM
// —— 折叠组/筛选中)以前每个广播都同步全量 renderSidebar + 重排,运行中的会话
// 在折叠组里 = 每个事件一次 94 项重建(2026-10-21 卡死的放大器之一)。
// / Coalesce full sidebar rebuilds (500ms trailing). The !li fallback used to
// rebuild the whole list per broadcast when the conv sat in a collapsed group.
let sidebarRenderTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSidebarRender(): void {
  if (sidebarRenderTimer) return;
  sidebarRenderTimer = setTimeout(() => {
    sidebarRenderTimer = null;
    renderSidebar();
  }, 500);
}

function refreshSidebarLi(convId: string): void {
  const c = convs.get(convId);
  if (!c) return;
  // 主列表 li:排除「最近常用」条目(sb-freq-item 同带 data-cid 且因区块置顶会先命中,
  // 旧写法把增量刷新静默吞掉,主列表那条收不到 sb-live/statusNote 更新)
  const li = document.querySelector(`#conv-list li[data-cid="${convId}"]:not(.sb-freq-item)`);
  // freq 条目也就地同步第二行状态+dot(与主列表双份显示;不存在则跳过)
  const freqItem = document.querySelector(`#conv-list li.sb-freq-item[data-cid="${convId}"]`);
  if (freqItem) {
    const fdot = freqItem.querySelector('.dot');
    if (fdot) fdot.className = `dot ${dotState(c, convId)}${c.engine ? ` eng-${c.engine}` : ''}`;
    freqItem.classList.toggle('running', c.status === 'running');
    const fname = freqItem.querySelector('.sb-freq-name');
    if (fname) fname.textContent = c.customTitle || (c.firstPrompt?.slice(0, 26)) || tr('head.newConv');
    // 项目标签同步(改名/cwd 变更后增量刷新也要跟上;无 cwd=未分类时隐藏)
    const ftag = freqItem.querySelector('.sb-proj-tag');
    if (ftag) {
      const proj = projName(c.cwd || '');
      ftag.textContent = proj;
      ftag.classList.toggle('hidden', proj === tr('wb.ungrouped'));
    }
    const flive = freqItem.querySelector('.sb-live');
    if (flive) {
      const fliveText = c.status === 'running' ? (c.statusNote || tr('sidebar.working')) : '';
      flive.textContent = fliveText;
      flive.classList.toggle('hidden', !fliveText);
    }
  }
  if (!li) { if (!freqItem) scheduleSidebarRender(); return; } // 不在 DOM(分组头懒挂/筛选中)→ 合并兜底全量
  // cwd 换组(cwd 回填/变更)→ 增量更新不会跨组移动 li,走合并的全量重渲
  const projLi = li.closest('li.sb-proj') as HTMLElement | null;
  if (projLi && (projLi.dataset.cwd ?? '') !== (c.cwd || '')) { scheduleSidebarRender(); return; }
  const last = c.turns[c.turns.length - 1];
  const dot = li.querySelector('.dot');
  if (dot) {
    const dotCls = dotState(c, convId);
    const engCls = c.engine ? ` eng-${c.engine}` : '';
    dot.className = `dot ${dotCls}${engCls}`;
  }
  // running class 同步(dot 态与 CSS 选择器共用)
  li.classList.toggle('running', c.status === 'running');
  syncProjRunningHint(c.cwd);
  // 标题也要就地刷新:rename 后 onConversation → refreshSidebarLi,若只更新 dot/时间,
  // 侧栏会一直显示旧名字(此前靠全量 renderSidebar 兜底,增量优化后丢了)。
  const titleEl = li.querySelector('.title');
  if (titleEl) {
    const title = c.customTitle || (c.firstPrompt?.slice(0, 40)) || (c.turns[0]?.prompt?.slice(0, 40)) || tr('head.newConv');
    titleEl.textContent = title;
  }
  const timeEl = li.querySelector('.sb-task-time');
  if (timeEl) {
    const turnCount = c.turnCount ?? c.turns.length;
    const ts = c.updatedAt ?? c.createdAt;
    timeEl.textContent = c.status === 'running' ? '' : (turnCount > 0 ? `${turnCount} ${tr('sidebar.turns')} · ${fmtRelative(ts)}` : fmtRelative(ts));
  }
  // 运行中实时状态行(对齐 Mac 版 statusNote):status 事件走这里就地改文本,
  // 不重建 li(status 事件频率 = 每次工具调用一条,重建太重)。
  const liveEl = li.querySelector('.sb-live');
  if (liveEl) {
    const liveText = c.status === 'running' ? (c.statusNote || tr('sidebar.working')) : '';
    liveEl.textContent = liveText;
    liveEl.classList.toggle('hidden', !liveText);
  }
  // 底部统计也是纯文本,就地刷新。
  renderFootInfo();
}

// 底部统计:始终只显示「总数 会话」。运行数由 ⚡ 筛选按钮的角标承载,这里不再
// 重复(默认 256px 侧栏下底栏按钮已占满,更长的文案会被截断成「401 会…」)。
// 运行中任务中心入口(2026-09):有并发任务时计数可点,弹出 状态/耗时/成本 总览。
// renderSidebar 与 refreshSidebarLi 共用,防两处逻辑漂移。
function renderFootInfo(): void {
  const runningN = order.filter((id) => convs.get(id)?.status === 'running').length;
  const footInfo = document.getElementById('sb-foot-info');
  if (!footInfo) return;
  footInfo.textContent = `${order.length} ${tr('sidebar.sessions')}`;
  footInfo.classList.toggle('clickable', runningN > 0);
  footInfo.title = runningN > 0 ? tr('sb.runningPop') : '';
  footInfo.onclick = () => {
    if (runningN === 0) return;
    const pop = document.getElementById('running-pop')!;
    pop.hidden = !pop.hidden;
    if (!pop.hidden) renderRunningPop();
  };
}

// ── 运行中任务中心(v3.6.3):侧栏底栏计数点击弹出,列出并发任务的 状态/耗时/成本 ──
function renderRunningPop(): void {
  const pop = document.getElementById('running-pop')!;
  const running = order.map((id) => convs.get(id)).filter((c): c is Conversation => !!c && c.status === 'running');
  pop.innerHTML = (running.length
    ? running.map((c) => {
        const last = c.turns[c.turns.length - 1];
        const el = last?.ts ? `⏱ ${fmtElapsed(Date.now() - last.ts)}` : '';
        const cost = c.cost ? `$${c.cost.toFixed(3)}` : '';
        return `<div class="rp-row" data-cid="${c.id}">
          <span class="dot ${dotState(c, c.id)}"></span>
          <span class="rp-name">${esc(c.customTitle || c.firstPrompt?.slice(0, 26) || tr('head.newConv'))}</span>
          <span class="rp-meta">${[cost, el].filter(Boolean).join(' ')}</span>
        </div>`;
      }).join('')
    : `<div class="rp-empty">${esc(tr('sidebar.runningEmpty'))}</div>`);
  pop.querySelectorAll<HTMLElement>('.rp-row').forEach((row) => {
    row.onclick = () => {
      selectedId = row.dataset.cid!;
      pop.hidden = true;
      showChat();
      renderSidebar();
      renderMain();
    };
  });
}
document.addEventListener('click', (e) => {
  const pop = document.getElementById('running-pop');
  if (!pop || pop.hidden) return;
  if (!(e.target as HTMLElement)?.closest('#running-pop, #sb-foot-info')) pop.hidden = true;
});

// 任务条目内容指纹:这些字段变了才值得重建 li(其余情况原样复用 DOM)。
function taskFingerprint(id: string): string {
  const c = convs.get(id)!;
  const last = c.turns[c.turns.length - 1];
  return [
    id === selectedId ? 1 : 0,
    c.customTitle ?? '', c.firstPrompt ?? '', c.turns[0]?.prompt ?? '',
    // updatedAt 量化到分钟:persist 每个事件都 bump updatedAt(秒级),原样进指纹
    // 会让运行中会话在每次 renderSidebar 都重建 li 节点(AX/DOM 抖动源)。时间
    // 显示 fmtRelative 本就是分钟粒度,量化后每分钟至多重建一次。
    // / Quantize updatedAt to minutes: persist bumps it per event, and the raw
    // value forced an li rebuild on every renderSidebar for running convs.
    c.status, c.turnCount ?? c.turns.length, Math.floor((c.updatedAt ?? c.createdAt) / 60_000),
    // statusNote 纳入指纹:运行中状态行文本变化 → li 重建(拿最新的 sb-live 行)。
    // 有 refreshSidebarLi 增量路径兜底,这里只是全量渲染时保证不是陈旧文本。
    c.statusNote ?? '',
    last?.error ? 1 : 0, bgDoneConvs.has(id) ? 1 : 0,
  ].join('|');
}

// 从 pool 取任务 li:指纹一致 → 复用现有 DOM(保滚动位置/动画/监听器);变了 → taskLi 重建单条。
// 池内旧 li 一律先 remove 再返回 —— appendChild 具备移动语义,复用路径 remove 后重挂无副作用;
// 重建路径若不 remove,旧 li 会残留在旧组(cwd 换组场景:旧组 ids 不含该会话,后续清理
// 因池引用已 delete 而跳过它 → 同一会话出现两个 DOM,侧栏重复)。
function obtainTaskLi(id: string, pool: Map<string, HTMLElement>): HTMLElement {
  const old = pool.get(id);
  pool.delete(id);
  if (old && old.dataset.fp === taskFingerprint(id)) {
    old.remove(); // 先离场再重挂,保证同一会话全列表至多一个 DOM
    return old;
  }
  old?.remove(); // 指纹变了/不存在 → 旧 DOM 也必须离场(否则成孤儿残留)
  const li = taskLi(id);
  li.dataset.fp = taskFingerprint(id);
  return li;
}

// 构建项目组外壳(head + 空 tasks 容器)。cwd 写进 dataset 供 keyed 复用。
function buildProjLi(cwd: string): HTMLElement {
  const projLi = document.createElement('li');
  projLi.className = 'sb-proj';
  projLi.dataset.cwd = cwd;
  const head = document.createElement('div');
  head.className = 'sb-proj-head';
  const collapsed = collapsedProjects.has(cwd);
  const name = projName(cwd);
  head.innerHTML =
    `<span class="sb-chevron${collapsed ? ' collapsed' : ''}"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>` +
    `<span class="sb-pico">${ICON.folder}</span>` +
    `<span class="sb-pname">${esc(name)}</span>` +
    `<span class="sb-pcount">0</span>` +
    `<span class="sb-pacts"><button class="ca-btn" data-act="new" title="${esc(tr('wb.newTask'))}" aria-label="${esc(tr('wb.newTask'))}">＋</button></span>`;
  head.onclick = (e) => {
    if ((e.target as HTMLElement)?.closest('[data-act]')) return;
    const wasCollapsed = collapsedProjects.has(cwd);
    if (wasCollapsed) collapsedProjects.delete(cwd);
    else collapsedProjects.add(cwd);
    // 持久化折叠态(重启后项目组保持收起;存 cwd 全路径,项目改名/增删互不影响)
    saveCollapsedProjects();
    // 就地切换 collapsed class + chevron,避免全量重渲保证动画连续。
    const tasksUl = projLi.querySelector('.sb-proj-tasks');
    const chevron = head.querySelector('.sb-chevron');
    if (tasksUl) tasksUl.classList.toggle('collapsed', !wasCollapsed);
    if (chevron) chevron.classList.toggle('collapsed', !wasCollapsed);
    // 手动折叠/展开后同步组头呼吸点(折叠且组内有 running → 亮 sb-has-running)
    syncProjRunningHint(cwd);
  };
  head.querySelector<HTMLElement>('[data-act="new"]')!.onclick = (e) => {
    e.stopPropagation();
    void newTaskInProject(cwd);
  };
  head.title = cwd || tr('wb.ungrouped');
  // 右键项目头:折叠/展开全部 / 复制 cwd 等
  head.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showProjMenu(cwd, e.clientX, e.clientY);
  });
  projLi.appendChild(head);
  const tasksUl = document.createElement('ul');
  tasksUl.className = 'sb-proj-tasks' + (collapsed ? ' collapsed' : '');
  projLi.appendChild(tasksUl);
  return projLi;
}

// 折叠组 running 呼吸点:renderSidebar 尾部与 refreshSidebarLi(局部刷新)共用,
// 防两处逻辑漂移。条件:组持久折叠 + 未被搜索/筛选强制展开 + 组内有 running。
function syncProjRunningHint(cwd: string): void {
  const projLi = document.querySelector<HTMLElement>(`#conv-list li.sb-proj[data-cwd="${CSS.escape(cwd)}"]`);
  if (!projLi) return;
  const hiddenRunning = collapsedProjects.has(cwd) &&
    !projLi.classList.contains('sb-forced-open') &&
    projLi.querySelectorAll('li[data-cid].running').length > 0;
  projLi.classList.toggle('sb-has-running', hiddenRunning);
}

function renderSidebar() {
  const ul = document.getElementById('conv-list')!;

  // 更新 sb-foot-info:显示会话总数,替代静态文本。
  renderFootInfo();

  // 同步运行中筛选按钮:有 running 会话才显示按钮,且显示数量。
  // 如果筛选开着但已经没有 running 会话了,自动关闭筛选(避免空列表困惑)。
  const runningCount = order.filter((id) => convs.get(id)?.status === 'running').length;
  if (runningOnly && runningCount === 0) runningOnly = false;
  const filterBtn = document.getElementById('sb-running-filter')!;
  filterBtn.classList.toggle('js-hidden', runningCount === 0);
  filterBtn.classList.toggle('active', runningOnly);
  const badge = filterBtn.querySelector('.sb-run-badge') as HTMLElement | null;
  if (badge) badge.textContent = String(runningCount);

  // 运行中筛选:只保留 running 的会话。
  let visibleOrder = runningOnly ? order.filter((id) => convs.get(id)?.status === 'running') : [...order];

  // 搜索筛选:按标题/cwd 模糊匹配(大小写不敏感)。
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    visibleOrder = visibleOrder.filter((id) => {
      const c = convs.get(id);
      if (!c) return false;
      const title = (c.customTitle || c.firstPrompt || c.turns[0]?.prompt || '').toLowerCase();
      const cwd = (c.cwd || '').toLowerCase();
      return title.includes(q) || cwd.includes(q);
    });
  }

  // 上游去重保险:order 若因竞态出现重复 id,渲染层不再放大成重复 DOM
  visibleOrder = [...new Set(visibleOrder)];
  // 按最近活动排序:用 updatedAt(或 fallback createdAt)倒序。置顶会话恒排最前(次序仍按活动时间)。
  if (sortByRecent) {
    visibleOrder.sort((a, b) => {
      const ca = convs.get(a);
      const cb = convs.get(b);
      if (!ca || !cb) return 0;
      // 置顶优先:pin 先比(互斥),再按 updatedAt 倒序
      const pa = ca.pinned ? 1 : 0;
      const pb = cb.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (cb.updatedAt ?? cb.createdAt) - (ca.updatedAt ?? ca.createdAt);
    });
  }

  if (!visibleOrder.length) {
    const emptyIcon = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.3"><path d="M21 11.5a8.38 8.38 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.38 8.38 0 01-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.38 8.38 0 013.8-.9h.5a8.48 8.48 0 018 8v.5z"/></svg>';
    const emptyText = runningOnly ? tr('sidebar.runningEmpty') : searchQuery ? tr('sidebar.searchEmpty') : tr('sidebar.empty');
    // 真空态(非搜索/非过滤)升级为引导视图:主 CTA + 快捷入口,复用既有按钮与文案
    if (!runningOnly && !searchQuery) {
      ul.innerHTML = '<li class="sb-empty sb-empty-rich"><span class="sb-empty-icon">' + emptyIcon + '</span>'
        + '<span class="sb-empty-text">' + esc(emptyText) + '</span>'
        + '<button class="sb-empty-cta" id="sb-empty-new">+ ' + esc(tr('sidebar.newSession')) + '</button>'
        + '<div class="sb-empty-quick">'
        + '<button class="sb-empty-quick-item" data-go="m-dashboard">' + esc(tr('sidebar.moreDashboard')) + '</button>'
        + '<button class="sb-empty-quick-item" data-go="m-town">' + esc(tr('sidebar.moreTown')) + '</button>'
        + '<button class="sb-empty-quick-item" data-go="rail-settings">' + esc(tr('sidebar.settings')) + '</button>'
        + '</div></li>';
      const newBtn = ul.querySelector('#sb-empty-new');
      if (newBtn) newBtn.addEventListener('click', () => (document.getElementById('btn-new') as HTMLButtonElement | null)?.click());
      ul.querySelectorAll<HTMLButtonElement>('.sb-empty-quick-item').forEach((b) => {
        b.addEventListener('click', () => (document.getElementById(b.dataset.go || '') as HTMLButtonElement | null)?.click());
      });
      return;
    }
    ul.innerHTML = '<li class="sb-empty"><span class="sb-empty-icon">' + emptyIcon + '</span><span class="sb-empty-text">' + esc(emptyText) + '</span></li>';
    return;
  }

  // ── keyed 增量渲染(2026-09)──
  // 修前这里 ul.innerHTML='' 全量重建:会话多时侧栏抖动、滚动位置丢、全部按钮监听器重挂。
  // 现在:任务 li 按 data-cid、项目组按 data-cwd 复用;内容指纹(见 taskFingerprint)没变的
  // 条目原样保留,只重建变化条目;顺序用 appendChild 重排(appendChild 兼具移动语义)。
  // 任务池全局唯一(含项目组内嵌套的 li):保证全列表每个会话至多一个 li。
  // 2026-09 修复 bug:修前 grouped 模式按项目各建 innerPool,会话换组(cwd 回填/变更)时
  // 旧组里的 li 无人回收 → 同一会话在新旧两个组各出现一次(新会话必现:先落未分类再回填 cwd)。
  // 全局池 + obtainTaskLi 复用即删 + 末尾清理残留,两组间也用 appendChild 移动,不再有跨组副本。
  const taskPool = new Map<string, HTMLElement>();
  ul.querySelectorAll<HTMLElement>('li[data-cid]').forEach((li) => {
    if (li.dataset.cid) taskPool.set(li.dataset.cid, li);
  });
  const projPool = new Map<string, HTMLElement>();
  if (sidebarMode !== 'flat') {
    ul.querySelectorAll<HTMLElement>('li.sb-proj[data-cwd]').forEach((li) => {
      if (li.dataset.cwd) projPool.set(li.dataset.cwd, li);
    });
  }
  ul.querySelectorAll('li.sb-empty').forEach((n) => n.remove());

  // 本帧真正渲染的会话 id —— 清理孤儿 li 的唯一依据。
  // 不能依赖 taskPool 是否被 consume:同一会话 cwd 变更时,旧组的 li 不进本帧渲染
  // (旧组 ids 不含它),而新组 obtainTaskLi 会 pool.delete 把池引用删掉,
  // 清理阶段 pool 里已无此 li → 旧组里的旧 li 成孤儿 → 同一会话出现两个 DOM(侧栏重复)。
  const renderedCids = new Set<string>();

  if (sidebarMode === 'flat') {
    // 时间锚点:按最近活动分桶(今天/昨天/本周/本月/更早),跨桶插入分组头。
    // 分组头每帧重建(数量少,量级=桶数);先清旧防 keyed 复用残留。
    ul.querySelectorAll('li.sb-time-sep').forEach((n) => n.remove());
    let lastBucket = '';
    for (const id of visibleOrder) {
      if (!convs.get(id)) continue;
      const b = timeBucket(convs.get(id)!.updatedAt ?? convs.get(id)!.createdAt);
      if (b !== lastBucket) {
        lastBucket = b;
        const collapsed = collapsedBuckets.has(b) && !searchQuery && !runningOnly;
        const sep = document.createElement('li');
        sep.className = 'sb-time-sep';
        sep.title = tr('sb.bucketToggle');
        sep.innerHTML = `<span>${esc(b)}</span><span class="sb-bucket-chev${collapsed ? ' collapsed' : ''}"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>`;
        sep.dataset.bucket = b;
        // 桶头可点击折叠本桶(与项目组同套路,localStorage 记忆;搜索/运行中筛选强制展开)
        sep.onclick = () => {
          if (collapsedBuckets.has(b)) collapsedBuckets.delete(b);
          else collapsedBuckets.add(b);
          localStorage.setItem('sb-buckets', JSON.stringify([...collapsedBuckets]));
          renderSidebar();
        };
        ul.appendChild(sep);
      }
      // 本桶已折叠 → 跳过渲染条目(DOM 不生成,桶头保留计数语义)
      if (collapsedBuckets.has(lastBucket) && !(searchQuery || runningOnly)) continue;
      ul.appendChild(obtainTaskLi(id, taskPool));
      renderedCids.add(id);
    }
  } else {
    // 按 cwd 聚合,保留首次出现顺序(order 已经最新在前,所以分组顺序也是最新项目在前)。
    const groups = new Map<string, string[]>();
    for (const id of visibleOrder) {
      const c = convs.get(id);
      if (!c) continue;
      const key = c.cwd || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(id);
    }
    for (const [cwd, ids] of groups) {
      let projLi = projPool.get(cwd);
      projPool.delete(cwd);
      if (!projLi) projLi = buildProjLi(cwd);
      // 计数与折叠态可能变化 → 就地同步
      const count = projLi.querySelector('.sb-pcount');
      if (count) count.textContent = String(ids.length);
      // 搜索/运行中筛选命中折叠组 → 临时展开(不改 collapsedProjects 持久态):
      // 否则命中项渲染在 max-height:0 的组里,用户"搜到了却看不见"。
      // 组头挂 sb-forced-open 标记,清空搜索后按持久态收回。
      const collapsed = collapsedProjects.has(cwd) && !(searchQuery || runningOnly);
      projLi.classList.toggle('sb-forced-open', collapsedProjects.has(cwd) && !collapsed);
      const tasksUl = projLi.querySelector('.sb-proj-tasks') as HTMLElement;
      tasksUl.classList.toggle('collapsed', collapsed);
      projLi.querySelector('.sb-chevron')?.classList.toggle('collapsed', collapsed);
      // 项目内任务条 keyed 复用
      for (const id of ids) {
        if (!convs.get(id)) continue;
        tasksUl.appendChild(obtainTaskLi(id, taskPool)); // 跨组移动 = appendChild,旧位置自动消失
        renderedCids.add(id);
      }
      ul.appendChild(projLi);
    }
  }
  // 折叠组内有 running 会话 → 组头亮 sb-has-running(呼吸点),用户知道"里面有活的"
  // 不用逐个展开找;展开组本身不遮蔽(task li 的 dot 本来就可见),无需标记。
  if (sidebarMode !== 'flat') {
    ul.querySelectorAll<HTMLElement>('li.sb-proj[data-cwd]').forEach((projLi) => {
      if (projLi.dataset.cwd) syncProjRunningHint(projLi.dataset.cwd);
    });
  }
  // ── 最近常用区块:列表最顶(top5,排除当前频道)──
  // 显示条件:总会话 >8 且有记录,搜索/运行中筛选时隐藏(避免和过滤结果打架)。
  // 注意:不放 keyed 池的 li(DOM 节点只有一个父,挪走会让主列表缺席;cloneNode 又丢监听器),
  // 自建轻量快捷条目,点击走 selectChat 正规路径。 / Frequent-channels block, lightweight clones.
  const freqLi = ensureFreqSep(ul);
  const showFreq = !searchQuery && !runningOnly && order.length > 8;
  const freqIds = showFreq
    ? Object.entries(loadFreqMap())
        .filter(([id]) => convs.has(id) && id !== selectedId)
        .sort((a, b) => (b[1].n - a[1].n) || (b[1].t - a[1].t))
        .slice(0, 5)
        .map(([id]) => id)
    : [];
  if (!showFreq || freqIds.length === 0) {
    freqLi.remove(); // 条件不满足:整个区块摘除,不留空壳
  } else {
    const mount = freqLi.querySelector('ul.sb-freq-tasks')!;
    mount.querySelectorAll('li.sb-freq-item').forEach((n) => n.remove());
    for (const id of freqIds) {
      const c = convs.get(id)!;
      const item = document.createElement('li');
      item.className = `sb-freq-item${c.status === 'running' ? ' running' : ''}`;
      item.dataset.cid = id;
      // 第二行实时状态(与主列表 taskLi 同构):运行中显示 statusNote/「运行中」,
      // 空闲不渲染该行。title-wrap 包裹保证 sb-live 宽度跟随文本列。
      const liveText = c.status === 'running' ? (c.statusNote || tr('sidebar.working')) : '';
      // 第一行 = 频道名 + 项目标签(弱色右缀;「未分类」不渲染,免噪音)
      const proj = projName(c.cwd || '');
      const tagHtml = proj === tr('wb.ungrouped') ? '' : `<span class="sb-proj-tag">${esc(proj)}</span>`;
      // hover 工具组(与主列表 taskLi 同构):ctx 频道速览 + delete 删除。
      // freq 条目此前只有 onclick 切换,没有删除入口 —— 用户在常用区点 X 无反应(2026-11-19 反馈)。
      item.innerHTML = `<span class="dot ${dotState(c, id)}${c.engine ? ` eng-${c.engine}` : ''}"></span><span class="title-wrap"><span class="sb-name-row"><span class="sb-freq-name">${esc(c.customTitle || c.firstPrompt?.slice(0, 26) || tr('head.newConv'))}</span>${tagHtml}</span><span class="sb-live${liveText ? '' : ' hidden'}">${esc(liveText)}</span></span><span class="conv-actions"><button class="ca-btn" data-act="ctx" data-i18n-title="conv.ctx" title="${esc(tr('conv.ctx'))}" aria-label="${esc(tr('conv.ctx'))}">${ICON.list}</button><button class="ca-btn" data-act="rename" data-i18n-title="conv.rename" title="${esc(tr('conv.rename'))}" aria-label="${esc(tr('conv.rename'))}">${ICON.edit}</button><button class="ca-btn" data-act="delete" data-i18n-title="conv.delete" title="${esc(tr('conv.delete'))}" aria-label="${esc(tr('conv.delete'))}">${ICON.del}</button></span>`;
      item.onclick = () => {
        hideConvTip();
        if (selectedId === id) return;
        document.querySelectorAll('#conv-list li.active').forEach((el) => el.classList.remove('active'));
        item.classList.add('active');
        selectedId = id;
        showChat();
        renderSidebar(); // 重排主列表 active 态 + 刷新常用区(排除新当前频道)
      };
      // 与主列表同款直绑:按钮 stopPropagation,避免触发条目切换
      item.querySelectorAll<HTMLElement>('.ca-btn').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          hideConvTip();
          if (btn.dataset.act === 'ctx') void openCtxInspector(id);
          else if (btn.dataset.act === 'rename') void renameConv(id);
          else if (btn.dataset.act === 'delete') void deleteConv(id); // deleteConv 内部已同步清理 FREQ_KEY(防死条目)
        };
      });
      mount.appendChild(item);
    }
    // 计数徽标(head 常驻,折叠也可见);置顶:区块永远在列表最顶,项目组之上。
    const badge = freqLi.querySelector('.sb-fcount');
    if (badge) badge.textContent = String(freqIds.length);
    ul.prepend(freqLi);
  }
  // 清理:本帧未渲染但仍挂在 DOM 上的任务 li(被删会话/cwd 换组后旧组残留)与消失的项目组。
  taskPool.forEach((li, cid) => { if (!renderedCids.has(cid)) li.remove(); });
  projPool.forEach((li) => li.remove());
}

// ── 频道速览 tooltip(harness 风格):hover 任务条目 → 全景速览 ──
// 参考 deepseek-harness Trajectory 速览 + nexus 液态玻璃 tooltip:
// 引擎/状态徽章、轮数、↑↓ token、成本、上下文 gauge、最近运行耗时、运行中实时 statusNote。
// 全局单例(一个 div 复用),hover 350ms 才出(防扫过闪现),可见时 1s 自刷新跟手。

let convTipTimer: ReturnType<typeof setTimeout> | null = null;   // hover 延迟计时器
let convTipRefresh: ReturnType<typeof setInterval> | null = null; // 可见时逐秒刷新
let convTipCid: string | null = null;                             // 当前展示的频道
let convTipAnchor: HTMLElement | null = null;                     // 锚点 li(定位 + leave 判定)

// 运行态细分文案:waiting(等确认)/ retrying(重试中)/ running;空闲态 error/done/idle。
function convTipState(c: Conversation): { cls: string; label: string } {
  const last = c.turns[c.turns.length - 1];
  const id = convTipCid;
  if (c.status === 'running') {
    if (id && confirmConvId === id) return { cls: 'ct-waiting', label: tr('tip.stateWaiting') };
    if (id && convRetrying.has(id)) return { cls: 'ct-retrying', label: tr('tip.stateRetrying') };
    return { cls: 'ct-running', label: tr('nexus.stateRunning') };
  }
  if (last?.error) return { cls: 'ct-error', label: tr('nexus.stateError') };
  if (last) return { cls: '', label: tr('nexus.stateDone') };
  return { cls: '', label: tr('nexus.stateIdle') };
}

function convTipRender(): void {
  const tip = document.getElementById('sb-conv-tip');
  if (!tip || !convTipCid || tip.hidden) return;
  const c = convs.get(convTipCid);
  if (!c) { hideConvTip(); return; }
  const id = convTipCid;
  const st = convTipState(c);
  const title = c.customTitle || (c.firstPrompt?.slice(0, 40)) || (c.turns[0]?.prompt?.slice(0, 40)) || tr('head.newConv');
  const turns = c.turnCount ?? c.turns.length;
  const tokStr = c.tokens ? tokSplitLabel(c.tokensIn ?? 0, c.tokensOut ?? 0, c.tokens) : '';
  const costStr = c.cost ? (c.cost < 0.01 ? `$${c.cost.toFixed(4)}` : `$${c.cost.toFixed(2)}`) : '';
  const ctxStr = c.ctxTokens ? ctxGaugeText(c) : '';
  const last = c.turns[c.turns.length - 1];
  const runStr = last?.ts && turns > 0 ? `${tr('tip.lastRun')} ${fmtElapsed(Date.now() - last.ts)}` : '';
  const dotCls = dotState(c, id);
  tip.innerHTML = `
    <div class="ct-head">
      <span class="ct-dot dot ${dotCls}${c.engine ? ' eng-' + esc(c.engine) : ''}"></span>
      <span class="ct-title">${esc(title)}</span>
    </div>
    <div class="ct-row">
      <span class="ct-eng">${esc(engineLabel(lang, c.engine))}</span>
      <span class="ct-sep">·</span>
      <span class="${st.cls}">${esc(st.label)}</span>
      <span class="ct-sep">·</span>
      <span>${turns} ${esc(tr('sidebar.turns'))}</span>
      ${tokStr ? `<span class="ct-sep">·</span><span>${esc(tokStr)}</span>` : ''}
      ${costStr ? `<span class="ct-sep">·</span><span>${esc(costStr)}</span>` : ''}
    </div>
    ${ctxStr ? `<div class="ct-row"><span>${esc(ctxStr)}</span></div>` : ''}
    ${c.status === 'running' && c.statusNote ? `<div class="ct-row"><span class="ct-note">${esc(c.statusNote)}</span></div>` : ''}
    ${runStr ? `<div class="ct-row"><span>${esc(runStr)}</span></div>` : ''}
    ${c.cwd ? `<div class="ct-path" title="${esc(c.cwd)}">${esc(c.cwd)}</div>` : ''}
  `;
}

function showConvTip(id: string, li: HTMLElement): void {
  if (convTipTimer) { clearTimeout(convTipTimer); convTipTimer = null; }
  // 同一 li 重复 hover(刷新循环内)直接返回;换 li 才走延迟。
  if (convTipCid === id && convTipAnchor === li) return;
  // 换锚点立即收旧浮层:避免 350ms 延迟里挂着上一个频道的内容晃。
  const tip0 = document.getElementById('sb-conv-tip');
  if (tip0 && !tip0.hidden) tip0.hidden = true;
  convTipTimer = setTimeout(() => {
    const tip = document.getElementById('sb-conv-tip');
    if (!tip) return;
    convTipCid = id;
    convTipAnchor = li;
    convTipRender();
    // 定位(fixed,视口坐标):贴 li 右缘往主区偏 10px,不遮列表文字;
    // 超下边界往上收;超右边界(主区过窄)整体左移。显示后再量尺寸,精准夹取。
    tip.style.left = '0px';
    tip.style.top = '0px';
    tip.style.visibility = 'hidden';
    tip.hidden = false;
    const lr = li.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let x = lr.right + 10;
    if (x + tw > window.innerWidth - 12) x = Math.max(12, window.innerWidth - tw - 12);
    let y = lr.top - 2;
    if (y + th > window.innerHeight - 12) y = Math.max(12, window.innerHeight - th - 12);
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
    tip.style.visibility = '';
    // 可见期间 1s 自刷新:运行中的 statusNote/耗时实时跟手;空闲内容静态,刷新无害。
    if (convTipRefresh) clearInterval(convTipRefresh);
    convTipRefresh = setInterval(() => {
      convTipRender();
      // 内容增高(状态行出现)后可能戳出屏,轻夹一次。
      if (convTipAnchor && convTipAnchor.isConnected) {
        const ay = convTipAnchor.getBoundingClientRect().top - 2;
        const maxY = window.innerHeight - tip.offsetHeight - 12;
        if (parseFloat(tip.style.top) > maxY) tip.style.top = `${Math.max(12, maxY)}px`;
        else tip.style.top = `${Math.max(12, ay)}px`;
      }
    }, 1000);
  }, 350);
}

function hideConvTip(): void {
  if (convTipTimer) { clearTimeout(convTipTimer); convTipTimer = null; }
  if (convTipRefresh) { clearInterval(convTipRefresh); convTipRefresh = null; }
  const tip = document.getElementById('sb-conv-tip');
  if (tip) tip.hidden = true;
  convTipCid = null;
  convTipAnchor = null;
}

// 单条任务条目(grouped 模式作 .sb-proj-tasks 子项;flat 模式作 #conv-list 顶层 li)。
// 对齐 SwiftUI ChatRow: 20×20 圆角引擎图标 + 标题 + meta(轮数·时间)
// flat 模式下额外渲染一行 cwd basename(因为没了项目头),CSS 控制只在 flat 显示。
function taskLi(id: string): HTMLElement {
  const c = convs.get(id)!;
  const li = document.createElement('li');
  li.dataset.cid = id;
  if (id === selectedId) li.classList.add('active');
  if (c.status === 'running') li.classList.add('running');
  const last = c.turns[c.turns.length - 1];
  const title = c.customTitle || (c.firstPrompt?.slice(0, 40)) || (c.turns[0]?.prompt?.slice(0, 40)) || tr('head.newConv');
  const ts = c.updatedAt ?? c.createdAt;
  const timeStr = fmtRelative(ts);
  // 呼吸灯小圆点 — 运行中脉冲发光,空闲静态引擎色
  const dotCls = dotState(c, id);
  const engCls = c.engine ? ` eng-${c.engine}` : '';
  // 运行中实时状态行(对齐 Mac 版 statusNote):工具执行/重试/压缩等细粒度状态;
  // 无 statusNote 回退「运行中」。空闲时整行不渲染(不占空间)。
  const liveText = c.status === 'running' ? (c.statusNote || tr('sidebar.working')) : '';
  // meta 行:运行中显示实时状态;否则显示 "N 轮 · 时间"
  const turnCount = c.turnCount ?? c.turns.length;
  const metaText = c.status === 'running' ? '' : (turnCount > 0 ? `${turnCount} ${tr('sidebar.turns')} · ${timeStr}` : timeStr);
  // tooltip:速览由 hover 事件的自定义 tooltip 承担(harness 风格全景);
  // 原生 title 保留在时间戳上(完整日期)。
  // 键盘可达(2026-09):li 可聚焦,Enter/Space 打开;aria 标签给读屏器
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.setAttribute('aria-label', `${title}${c.status === 'running' ? '(' + tr('sidebar.running') + ')' : ''}`);
  li.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); li.click(); }
  });
  // 频道速览 tooltip:hover 350ms 后弹出,移出/点击即收;点击后不再显示(会话已打开)。
  // settings.convPeekTip = false 时完全不弹(用户可在设置里关)。
  li.addEventListener('mouseenter', () => {
    if (lastSettingsSnapshot?.convPeekTip === false || selectedId === id) return;
    showConvTip(id, li);
  });
  li.addEventListener('mouseleave', () => { if (convTipAnchor === li) hideConvTip(); });
  // 右键唤起上下文菜单(默认浏览器菜单会被阻止)
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showConvMenu(id, e.clientX, e.clientY);
  });
  li.innerHTML = `<span class="dot ${dotCls}${engCls}"></span><span class="title-wrap"><span class="title-row"><span class="title">${c.pinned ? '<span class="pin-mark" data-i18n-title="ctx.pin" title="' + esc(tr('ctx.pin')) + '">📌</span>' : ''}${esc(title)}</span><span class="sb-task-meta"><span class="sb-task-cwd">${esc(projName(c.cwd))}</span><span class="sb-task-time" title="${new Date(ts).toLocaleString()}">${metaText}</span></span></span><span class="sb-live${liveText ? '' : ' hidden'}">${esc(liveText)}</span></span><span class="conv-actions"><button class="ca-btn" data-act="ctx" data-i18n-title="conv.ctx" title="${esc(tr('conv.ctx'))}" aria-label="${esc(tr('conv.ctx'))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><path d="M3.27 6.96L12 12.01l8.73-5.05M12 22.08V12"/></svg></button><button class="ca-btn" data-act="rename" data-i18n-title="conv.rename" title="${esc(tr('conv.rename'))}" aria-label="${esc(tr('conv.rename'))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 013 3L12 15l-4 1 1-4z"/></svg></button><button class="ca-btn" data-act="delete" data-i18n-title="conv.delete" title="${esc(tr('conv.delete'))}" aria-label="${esc(tr('conv.delete'))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/><path d="M10 11v6M14 11v6"/></svg></button></span>`;
  if (bgDoneConvs.has(id)) {
    const dot = document.createElement('span');
    dot.className = 'bg-done-dot';
    dot.title = tr('bg.doneTip');
    li.appendChild(dot);
  }
  li.onclick = () => {
    hideConvTip();
    if (bgDoneConvs.delete(id)) renderSidebar();
    if (selectedId === id) return; // 已经在当前频道,不重复渲染
    // 就地切换 active class,避免全量销毁+重建 sidebar DOM(减少内存抖动)
    document.querySelectorAll('#conv-list li.active').forEach((el) => el.classList.remove('active'));
    li.classList.add('active');
    selectedId = id;
    showChat();
  };
  li.querySelectorAll<HTMLElement>('.ca-btn').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      hideConvTip();
      if (btn.dataset.act === 'ctx') void openCtxInspector(id);
      else if (btn.dataset.act === 'rename') void renameConv(id);
      else if (btn.dataset.act === 'delete') void deleteConv(id);
    };
  });
  return li;
}

// 项目名 = cwd basename;无 cwd 或 cwd === homedir(默认新建会话的兜底)走「未分类」。
function projName(cwd: string): string {
  if (!cwd || cwd === HOME_DIR) return tr('wb.ungrouped');
  const base = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return base || cwd;
}

// 草稿保存/恢复:切频道时 composer 内容跟随频道走,不丢字也不串台。
// Draft save/restore so composer content follows the conversation.
// v3.6.3:localStorage 持久化 — 修前仅内存 Map,重启即丢。
function saveDraft(id: string | null): void {
  if (!id) return;
  const composer = document.getElementById('composer') as HTMLTextAreaElement | null;
  if (!composer) return;
  const v = composer.value;
  if (v) { convDrafts.set(id, v); try { localStorage.setItem('draft:' + id, v); } catch { /* quota */ } }
  else { convDrafts.delete(id); try { localStorage.removeItem('draft:' + id); } catch { /* */ } }
}
function restoreDraft(id: string | null): void {
  const composer = document.getElementById('composer') as HTMLTextAreaElement | null;
  if (!composer) return;
  // 内存缓存优先(切会话热路径),fallback 到 localStorage(冷启动/跨重启)
  let v = '';
  if (id) { v = convDrafts.get(id) ?? ''; if (!v) { try { v = localStorage.getItem('draft:' + id) ?? ''; } catch { /* */ } } }
  composer.value = v;
  autosize(composer);
}
function discardDraft(id: string): void {
  convDrafts.delete(id);
  try { localStorage.removeItem('draft:' + id); } catch { /* */ }
}
// 发送成功后的草稿清理:必须走 discardDraft(内存 Map + localStorage 双清)。
// 已踩坑(2026-11-02):send()/queue/steer 清 composer.value='' 不派发 input 事件,
// saveDraft 无机会覆盖;若只删内存 Map,localStorage['draft:<id>] 残留已发送文本,
// 重启后 restoreDraft fallback 回填 → "已发出去的内容还在输入框"。
// Draft cleanup after send must use discardDraft (memory Map + localStorage).
// Pitfall 2026-11-02: setting composer.value='' fires no `input`, so saveDraft
// never overwrites; clearing only the in-memory Map leaves the sent text in
// localStorage and restoreDraft puts it back after restart.
function clearComposerDraft(id: string | null): void {
  if (id) discardDraft(id);
  const composer = document.getElementById('composer') as HTMLTextAreaElement | null;
  if (composer) { composer.value = ''; autosize(composer); }
}

// 相对时间格式化:刚刚 / N分钟前 / N小时前 / 昨天 / MM-DD / YYYY-MM-DD。
// Relative time formatter for sidebar list items.
function fmtRelative(ts: number): string {
  const now = Date.now();
  const diff = now - ts;
  const min = 60000, hour = 3600000, day = 86400000;
  if (diff < min) return tr('sidebar.justNow');
  if (diff < hour) return tr('sidebar.minutesAgo', { n: Math.floor(diff / min) });
  if (diff < day) return tr('sidebar.hoursAgo', { n: Math.floor(diff / hour) });
  if (diff < 2 * day) return tr('sidebar.yesterday');
  if (diff < 7 * day) return tr('sidebar.daysAgo', { n: Math.floor(diff / day) });
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (diff < 365 * day) return `${m}-${dd}`;
  return `${d.getFullYear()}-${m}-${dd}`;
}

// 日期分割线文案:今天/昨天/具体日期 / Date divider label
function fmtDateLabel(ts: number): string {
  const now = new Date();
  const d = new Date(ts);
  const day = 86400000;
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= todayStart) return tr('date.today');
  if (ts >= todayStart - day) return tr('date.yesterday');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${dd}`;
}

// Electron renderer 不支持 window.prompt(),用自定义输入 modal 替代。
// 全局 Escape / backdrop 关闭时通过 activePromptDone 触发同一个 resolver。
let activePromptDone: ((v: string | null) => void) | null = null;
let promptFocusRestore: (() => void) | null = null;
function showPrompt(title: string, def: string): Promise<string | null> {
  const modal = document.getElementById('prompt-modal')!;
  document.getElementById('prompt-title')!.textContent = title;
  const input = document.getElementById('prompt-input') as HTMLInputElement;
  input.value = def;
  modal.classList.add('show');
  input.focus();
  input.select();
  promptFocusRestore = trapFocus(modal);
  return new Promise((resolve) => {
    const ok = document.getElementById('prompt-ok')!;
    const cancel = document.getElementById('prompt-cancel')!;
    // 如果有上一个未完成的 prompt,先 resolve null(避免 Promise 永挂)
    if (activePromptDone) activePromptDone(null);
    const done = (v: string | null) => {
      ok.onclick = null;
      cancel.onclick = null;
      input.onkeydown = null;
      activePromptDone = null;
      modal.classList.remove('show');
      if (promptFocusRestore) { promptFocusRestore(); promptFocusRestore = null; }
      resolve(v);
    };
    activePromptDone = done;
    ok.onclick = () => done(input.value);
    cancel.onclick = () => done(null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') done(input.value);
      else if (e.key === 'Escape') done(null);
    };
  });
}
function dismissPrompt(): void {
  if (promptFocusRestore) { promptFocusRestore(); promptFocusRestore = null; }
  activePromptDone?.(null);
}

// ── 通用确认弹窗(危险操作):清空历史 / 删除会话等。styled + trapFocus + Esc/backdrop 取消。
// v3.6.3 前清空/删除要么零确认要么用原生 window.confirm(与全应用视觉脱节)。
let activeConfirmDone: ((ok: boolean) => void) | null = null;
let confirmDialogFocusRestore: (() => void) | null = null;
function showConfirmDialog(title: string, body: string, opts?: { okLabel?: string }): Promise<boolean> {
  const modal = document.getElementById('confirm-modal')!;
  document.getElementById('confirm-title')!.textContent = title;
  document.getElementById('confirm-body')!.textContent = body;
  const ok = document.getElementById('confirm-ok')!;
  ok.textContent = opts?.okLabel ?? tr('common.ok');
  const cancel = document.getElementById('confirm-cancel')!;
  modal.classList.add('show');
  // 默认焦点在「取消」:危险操作(删除/清空)不能因顺手回车被确认。
  // Enter/Space 交给浏览器原生行为——只触发当前聚焦的按钮;Escape 仍取消。
  cancel.focus();
  confirmDialogFocusRestore = trapFocus(modal);
  return new Promise((resolve) => {
    if (activeConfirmDone) activeConfirmDone(false); // 上一个未完成的确认先取消(避免 Promise 永挂)
    const done = (v: boolean) => {
      ok.onclick = null;
      cancel.onclick = null;
      document.onkeydown = null;
      activeConfirmDone = null;
      modal.classList.remove('show');
      if (confirmDialogFocusRestore) { confirmDialogFocusRestore(); confirmDialogFocusRestore = null; }
      resolve(v);
    };
    activeConfirmDone = done;
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
    document.onkeydown = (e) => {
      if (e.key === 'Escape') done(false);
    };
  });
}
/** Esc / backdrop 兜底取消(与全局 modal 处理器联动) */
function dismissConfirmDialog(): void {
  if (confirmDialogFocusRestore) { confirmDialogFocusRestore(); confirmDialogFocusRestore = null; }
  activeConfirmDone?.(false);
}

// ── ask_user 决策卡(agent 需要用户拍板时弹出;单选/多选 + 「其他」自由输入)──
// 与 confirm-modal 同级形态:静态 HTML + JS 控显隐,Promise 回传聚合答案字符串。
// The ask_user decision card: static HTML + JS toggling, resolves to the aggregated answer.
let activeAskDone: ((answer: string, silent?: boolean) => void) | null = null;
let askFocusRestore: (() => void) | null = null;
let activeAskId: string | null = null; // 当前卡对应 main 侧 request id(dismiss 精确匹配)

function showAskCard(req: {
  id: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}): void {
  const modal = document.getElementById('ask-modal')!;
  activeAskId = req.id;
  document.getElementById('ask-question')!.textContent = req.question;
  const list = document.getElementById('ask-options')!;
  const multi = !!req.multiSelect;
  // 多选计数条:复用「其他」行上方的轻量提示,HTML 不再放独立 counter 节点
  // (旧 ask-counter/ask-counter-wrap 节点已删,引用会抛 null 导致整卡不渲染)。
  const otherInput = document.getElementById('ask-other-input') as HTMLInputElement;
  list.innerHTML = '';
  otherInput.value = '';
  const boxes: HTMLInputElement[] = [];
  // 单选=radio,多选=checkbox;整行可点。单选互斥;多选计数;选项与「其他」互斥(输入非空=选其他)。
  // radio vs checkbox by mode; row-click toggles. Options and "Other" text are mutually exclusive.
  const submitBtn = document.getElementById('ask-submit') as HTMLButtonElement | null;
  const updateCounter = () => {
    if (submitBtn) submitBtn.classList.toggle('multi-ready', boxes.some((b) => b.checked));
  };
  for (let i = 0; i < req.options.length; i++) {
    const o = req.options[i];
    const row = document.createElement('div');
    row.className = 'ask-opt';
    const input = document.createElement('input');
    input.type = multi ? 'checkbox' : 'radio';
    input.name = 'ask-opt';
    input.id = `ask-opt-${i}`;
    const lab = document.createElement('label');
    lab.htmlFor = `ask-opt-${i}`;
    const b = document.createElement('b');
    b.textContent = o.label;
    lab.appendChild(b);
    if (o.description) { const d = document.createElement('span'); d.textContent = o.description; lab.appendChild(d); }
    row.appendChild(input); row.appendChild(lab);
    row.onclick = (e) => {
      if ((e.target as HTMLElement).tagName === 'INPUT') { if (input.checked) { syncOther(); } return; }
      if (!multi) for (const x of boxes) x.checked = false;
      input.checked = !input.checked;
      if (!multi && !input.checked) input.checked = true; // 单选行点击必选中(点已选项不取消)
      syncOther(); // 选选项 → 清「其他」输入
      if (multi) updateCounter();
    };
    list.appendChild(row);
    boxes.push(input);
  }
  // 「其他」:输入非空即视为填写了自由答案;聚焦输入清掉所有选项。
  // "Other": non-empty text = free-form answer; focusing it clears all option checks.
  const syncOther = () => {
    if (otherInput.value.trim() || document.activeElement === otherInput) {
      for (const x of boxes) x.checked = false;
      if (multi) updateCounter();
    }
  };
  otherInput.oninput = () => {
    if (otherInput.value.trim()) { for (const x of boxes) x.checked = false; if (multi) updateCounter(); }
    const c = document.getElementById('ask-other-count')!;
    c.textContent = `${otherInput.value.length}/500`;
  };

  const submit = document.getElementById('ask-submit')!;
  const cancel = document.getElementById('ask-cancel')!;
  const closeBtn = document.getElementById('ask-close');
  modal.classList.add('show');
  askFocusRestore = trapFocus(modal);

  const finish = (answer: string, silent = false) => {
    submit.onclick = null; cancel.onclick = null; document.onkeydown = null;
    if (closeBtn) closeBtn.onclick = null;
    activeAskDone = null;
    activeAskId = null;
    modal.classList.remove('show');
    if (askFocusRestore) { askFocusRestore(); askFocusRestore = null; }
    // silent: main 侧超时/中止已删 resolver,回发无对象可收,只关卡不回执
    if (!silent) api.askResponse(req.id, answer);
  };

  activeAskDone = finish;

  // 聚合答案:其他输入非空 → 自由文本;否则已选项 label(多选 ; 连接)。
  // Aggregate: non-empty "Other" wins; otherwise chosen labels joined by ';'.
  const gather = (): string | null => {
    const otherTxt = otherInput.value.trim();
    if (otherTxt) return otherTxt;
    const chosen = boxes.filter((b) => b.checked);
    if (chosen.length === 0) return null; // 没选也没填 → 提交无效
    return chosen.map((b) => req.options[Number(b.id.split('-').pop())].label).join(';');
  };
  submit.onclick = () => {
    const a = gather();
    if (a === null) { (boxes[0]?.closest('.ask-opt') as HTMLElement)?.click(); return; }
    finish(a);
  };
  cancel.onclick = () => finish('__cancelled__');
  if (closeBtn) closeBtn.onclick = () => finish('__cancelled__');
  document.onkeydown = (e) => {
    if (e.key === 'Escape') finish('__cancelled__');
    else if (e.key === 'Enter' && !e.shiftKey && document.activeElement !== otherInput) submit.click();
  };
  if (!multi) { /* 单选默认不预选任何项,逼用户显式拍板 */ }
}
/** Esc 兜底取消决策卡:showAskCard 的 document.onkeydown 已覆盖 Escape,
 * 这里不再单独挂全局链,避免与卡片内 handler 双触发 finish。 */

// 侧栏会话改名 / 删除(✎/🗑 按钮)。
// ── MCP 管理面板(composer 弹层与设置页 MCP tab 共用)──
// 自有配置存 settings.mcpServers(一等公民);外部扫描(claude/desktop/codex)可整体关闭。
// 开关只改 settings.disabledMcpServers(连接保留、工具收集时过滤),重新启用零成本。
async function saveSettingsMut(mut: (s: AppSettings) => void): Promise<void> {
  const s = await api.getSettings();
  mut(s);
  await api.saveSettings(s);
}
// 解析表单输入:args 支持 JSON 数组或空白分隔;env 支持 KEY=VALUE 逐行。
let mcpServersCache: NonNullable<AppSettings['mcpServers']> = []; // 当前自有列表(表单查重用),renderMcpManager 时刷新
function parseMcpForm(container: HTMLElement): NonNullable<AppSettings['mcpServers']>[number] | string {
  const q = <T extends HTMLElement>(sel: string): T => container.querySelector<T>(sel)!;
  const name = q<HTMLInputElement>('.mcf-name').value.trim();
  const type = q<HTMLSelectElement>('.mcf-type').value as 'stdio' | 'sse';
  const command = q<HTMLInputElement>('.mcf-cmd').value.trim();
  if (!name || !command) return tr('mcp.errRequired');
  if (mcpServersCache.some((x) => x.name === name)) return tr('mcp.errDup');
  const argsRaw = q<HTMLInputElement>('.mcf-args').value.trim();
  let args: string[] = [];
  if (argsRaw) {
    try { args = JSON.parse(argsRaw.startsWith('[') ? argsRaw : `[${argsRaw}]`).map(String); }
    catch { args = argsRaw.split(/\s+/); }
  }
  const env: Record<string, string> = {};
  q<HTMLTextAreaElement>('.mcf-env').value.split(/\r?\n/).forEach((line) => {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  });
  const token = q<HTMLInputElement>('.mcf-token').value.trim();
  return { name, type, command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}), ...(token ? { token } : {}) };
}
// ── 设置页「工具」面板:按细分组列出全部可用工具,每个工具一个开关 ──
// 关闭的工具写进 settings.disabledTools → 主进程 allTools/各引擎/子 agent 工具包统一过滤。
function toolGroupLabel(g: { id: string; label: string }): string {
  const k = `toolGroup.${g.id}`;
  const v = tr(k);
  return v === k ? g.label : v; // i18n 缺键时回退 main 返回的中文组名
}

async function persistDisabledTools(next: string[]): Promise<void> {
  const uniq = [...new Set(next)];
  const prev = disabledToolsCache;
  disabledToolsCache = uniq;
  try {
    await saveSettingsMut((st) => { st.disabledTools = uniq; });
  } catch {
    disabledToolsCache = prev; // 保存失败回滚,界面与磁盘保持一致
  }
}

async function initToolSwitches(root: HTMLElement, onSaved?: () => void): Promise<void> {
  const listEl = root.querySelector<HTMLElement>('#s-tool-list');
  const filterEl = root.querySelector<HTMLInputElement>('#s-tool-filter');
  const countEl = root.querySelector<HTMLElement>('#s-tool-count');
  if (!listEl) return;
  let payload: ToolCatalogPayload;
  try {
    payload = await api.listTools();
    toolCatalogCache = payload;
  } catch {
    listEl.textContent = tr('settings.tools.loadFail');
    return;
  }
  const visibleTools = (g: ToolCatalogPayload['groups'][number]): ToolCatalogPayload['groups'][number]['tools'] => {
    const q = (filterEl?.value ?? '').trim().toLowerCase();
    if (!q) return g.tools;
    return g.tools.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q));
  };
  const render = (): void => {
    const offSet = new Set(disabledToolsCache);
    const groupsHtml = payload.groups.map((g) => {
      const tools = visibleTools(g);
      if (!tools.length) return '';
      const allOn = tools.every((t) => !offSet.has(t.name));
      const rows = tools.map((t) => {
        const off = offSet.has(t.name);
        return `<label class="tool-row${off ? ' is-off' : ''}" title="${esc(t.description)}">`
          + `<span class="switch"><input type="checkbox" data-tool-name="${esc(t.name)}" ${off ? '' : 'checked'} /><span class="track"><span class="thumb"></span></span></span>`
          + `<span class="tool-row-main"><span class="tool-row-head"><code class="tool-row-name">${esc(t.name)}</code>`
          + (t.core ? `<span class="tool-badge">${esc(tr('settings.tools.coreBadge'))}</span>` : '')
          + `<span class="tool-row-meta">${t.tokens} tok</span></span>`
          + `<span class="tool-row-desc">${esc(t.description)}</span></span></label>`;
      }).join('');
      return `<div class="tool-group" data-group="${esc(g.id)}">`
        + `<div class="tool-group-head"><span class="tool-group-name">${esc(toolGroupLabel(g))}</span>`
        + `<span class="tool-group-meta">${tools.length} · ${g.tokens} tok</span>`
        + `<button type="button" class="ghost btn-sm tool-group-toggle" data-group-toggle="${esc(g.id)}">${esc(allOn ? tr('settings.tools.groupOff') : tr('settings.tools.groupOn'))}</button></div>`
        + `<div class="tool-group-rows">${rows}</div></div>`;
    }).join('');
    listEl.innerHTML = groupsHtml || `<div class="field-desc">${esc(tr('settings.tools.empty'))}</div>`;
    if (countEl) {
      const total = payload.total;
      const offN = payload.groups.reduce((n, g) => n + g.tools.filter((t) => offSet.has(t.name)).length, 0);
      countEl.textContent = tr('settings.tools.count', { on: total - offN, total });
    }
  };
  const commit = (next: string[]): void => {
    void persistDisabledTools(next).then(() => { render(); onSaved?.(); });
  };
  listEl.addEventListener('change', (e) => {
    const cb = e.target as HTMLInputElement;
    const name = cb?.dataset?.toolName;
    if (!name) return;
    commit(cb.checked ? disabledToolsCache.filter((x) => x !== name) : [...disabledToolsCache, name]);
  });
  listEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-group-toggle]');
    if (!btn) return;
    const g = payload.groups.find((x) => x.id === btn.dataset.groupToggle);
    if (!g) return;
    const names = visibleTools(g).map((t) => t.name);
    if (!names.length) return;
    const offSet = new Set(disabledToolsCache);
    const allOn = names.every((n) => !offSet.has(n));
    commit(allOn ? [...disabledToolsCache, ...names] : disabledToolsCache.filter((n) => !names.includes(n)));
  });
  filterEl?.addEventListener('input', render);
  root.querySelector('#s-tool-all-on')?.addEventListener('click', () => commit([]));
  root.querySelector('#s-tool-all-off')?.addEventListener('click', () => commit(payload.groups.flatMap((g) => g.tools.map((t) => t.name))));
  render();
}

async function renderMcpManager(container: HTMLElement): Promise<void> {
  const [list, settings] = await Promise.all([api.listMcp(), api.getSettings()]);
  mcpServersCache = settings.mcpServers ?? [];
  const form = `
    <div class="mcp-form mcp-add-form" hidden>
      <input class="mcf-name" placeholder="${esc(tr('mcp.name'))}" />
      <div class="mcf-row">
        <select class="mcf-type"><option value="stdio">stdio</option><option value="sse">http/sse</option></select>
        <input class="mcf-cmd" placeholder="${esc(tr('mcp.cmd'))}" />
      </div>
      <input class="mcf-args" placeholder="${esc(tr('mcp.args'))}" />
      <textarea class="mcf-env" rows="2" placeholder="${esc(tr('mcp.env'))}"></textarea>
      <input class="mcf-token" placeholder="${esc(tr('mcp.token'))}" />
      <div class="mcp-err mcf-err" hidden></div>
      <div class="mcf-actions">
        <button class="mcp-rescan mcf-save">${esc(tr('mcp.save'))}</button>
        <button class="mcp-rescan mcf-cancel">${esc(tr('mcp.cancel'))}</button>
      </div>
    </div>`;
  // 头部/表单/外部扫描行始终渲染(列表为空时也要能「添加服务」);列表区按内容切换。
  container.innerHTML =
    `<div class="mcp-head"><span>${esc(tr('mcp.title'))}</span><span class="mcp-head-actions"><button class="mcp-rescan mcp-add-btn">+ ${esc(tr('mcp.add'))}</button><button class="mcp-rescan mcp-rescan-now">${esc(tr('mcp.rescan'))}</button></span></div>` +
    form +
    (list.length
      ? list.map((srv) => `<div class="mcp-srv${srv.enabled ? '' : ' off'}"><div class="mcp-srv-row"><div class="mcp-srv-name">${ICON.plug} ${esc(srv.name)}<span class="mcp-src">${esc(srv.source)}</span>${
          srv.source === 'app' ? `<button class="mcp-del" data-mcp-del="${esc(srv.name)}" title="${esc(tr('mcp.delete'))}">×</button>` : ''
        }</div><label class="switch"><input type="checkbox" data-mcp-srv="${esc(srv.name)}" ${srv.enabled ? 'checked' : ''}/><span class="track"><span class="thumb"></span></span></label></div><div class="mcp-tools">${
          srv.enabled
            ? (srv.tools.length ? srv.tools.map((tool) => `<span class="mcp-tool">${esc(tool)}</span>`).join('') : '<i>' + esc(tr('mcp.noTools')) + '</i>')
            : `<i class="mcp-off-note">${esc(tr('mcp.disabled'))}</i>`
        }</div></div>`).join('')
      : '<div class="mcp-empty">' + tr('mcp.empty') + '</div>') +
    `<div class="mcp-srv ext-row"><div class="mcp-srv-row"><span class="mcp-ext-lbl">${esc(tr('mcp.extScan'))}</span><label class="switch"><input type="checkbox" class="mcp-ext-scan" ${settings.mcpExternalScan !== false ? 'checked' : ''}/><span class="track"><span class="thumb"></span></span></label></div></div>`;
  // 重新扫描:重连发现型 server(main 侧返回新快照)→ 重渲染面板
  container.querySelector<HTMLButtonElement>('.mcp-rescan-now')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    (e.currentTarget as HTMLButtonElement).disabled = true;
    await api.mcpRescan();
    await renderMcpManager(container);
  });
  // 添加/删除自有 server:改 settings.mcpServers → save-settings(main 重建连接)
  container.querySelector<HTMLButtonElement>('.mcp-add-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const f = container.querySelector<HTMLElement>('.mcp-add-form')!;
    f.hidden = !f.hidden;
    (e.currentTarget as HTMLButtonElement).disabled = !f.hidden;
    if (!f.hidden) container.querySelector<HTMLInputElement>('.mcf-name')?.focus();
  });
  container.querySelector('.mcf-cancel')?.addEventListener('click', () => { void renderMcpManager(container); });
  container.querySelector('.mcf-save')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const parsed = parseMcpForm(container);
    if (typeof parsed === 'string') {
      const err = container.querySelector<HTMLElement>('.mcf-err')!;
      err.textContent = parsed;
      err.hidden = false;
      return;
    }
    await saveSettingsMut((st) => { st.mcpServers = [...(st.mcpServers ?? []), parsed]; });
    await renderMcpManager(container);
  });
  container.querySelectorAll<HTMLButtonElement>('button[data-mcp-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.dataset.mcpDel!;
      await saveSettingsMut((st) => { st.mcpServers = (st.mcpServers ?? []).filter((x) => x.name !== name); });
      await renderMcpManager(container);
    });
  });
  // 外部扫描开关:整体启停 claude/desktop/codex 来源
  container.querySelector<HTMLInputElement>('.mcp-ext-scan')?.addEventListener('change', async (e) => {
    await saveSettingsMut((st) => { st.mcpExternalScan = (e.currentTarget as HTMLInputElement).checked; });
    await renderMcpManager(container);
  });
  // 启停开关:更新 settings.disabledMcpServers → save-settings(main 侧同步注册表)
  container.querySelectorAll<HTMLInputElement>('input[data-mcp-srv]').forEach((input) => {
    input.onchange = async () => {
      await saveSettingsMut((st) => {
        const name = input.dataset.mcpSrv!;
        const cur = new Set(st.disabledMcpServers ?? []);
        if (input.checked) cur.delete(name);
        else cur.add(name);
        st.disabledMcpServers = [...cur];
      });
      await renderMcpManager(container);
    };
  });
}

async function renameConv(id: string) {
  const c = convs.get(id);
  if (!c) return;
  const cur = c.customTitle || c.firstPrompt?.slice(0, 40) || c.turns[0]?.prompt?.slice(0, 40) || '';
  const name = await showPrompt(tr('prompt.nameTitle'), cur);
  if (name != null) await api.rename(id, name);
}
async function deleteConv(id: string) {
  const c = convs.get(id);
  if (!c) return;
  const name = c.customTitle || c.firstPrompt?.slice(0, 40) || c.turns[0]?.prompt?.slice(0, 40) || tr('prompt.deleteFallback');
  // v3.6.3:原生 window.confirm → 应用内确认弹窗(风格统一,Esc/backdrop 可取消)
  const ok = await showConfirmDialog(tr('prompt.delTitle'), tr('prompt.deleteConfirm', { name }), { okLabel: tr('prompt.delOk') });
  if (ok) {
    const m = loadFreqMap();
    if (m[id]) { delete m[id]; localStorage.setItem(FREQ_KEY, JSON.stringify(m)); } // 常用区同步清,防死条目
    await api.deleteConversation(id);
  }
}

// ---------- main pane ----------
// 右侧停靠区(WorkBuddy 式分屏):文件 / Git / 规则 / 预览 / Team 统一在对话右侧展开一块区域,
// 对话内容与输入框始终留在左侧可继续对话;再点当前 tab / ✕ / 对话 tab 收起回纯对话。
const DOCK_TAB_IDS: DockTab[] = ['files', 'git', 'rules', 'preview', 'team'];
const DOCK_PANE_IDS: Record<DockTab, string> = {
  files: 'chat-files-pane', git: 'chat-git-pane', rules: 'chat-rules-pane',
  preview: 'chat-preview-pane', team: 'chat-team-pane',
};

function showTab(tab: 'chat' | DockTab): void {
  if (activeTab === tab) return;
  activeTab = tab;
  for (const t of ['chat', ...DOCK_TAB_IDS]) {
    document.getElementById(`tab-${t}`)?.classList.toggle('active', t === tab);
  }
  const dock = document.getElementById('side-dock')!;
  const isDock = tab !== 'chat';
  dock.hidden = !isDock;
  for (const dt of DOCK_TAB_IDS) {
    document.getElementById(DOCK_PANE_IDS[dt])!.hidden = dt !== tab;
  }
  if (!isDock) return;
  dockApplyWidth();
  if (tab === 'files') {
    mountFilesPaneIfNeeded();
    filesController?.setCwd(selectedId ? convs.get(selectedId)?.cwd ?? '' : '');
  }
  if (tab === 'git') {
    const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
    if (cwd && cwd !== gitState.lastCwd) void refreshGit(cwd);
    else renderGit();
  }
  if (tab === 'rules') {
    const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
    if (cwd && cwd !== rulesCwd) void loadRules(cwd);
  }
  if (tab === 'team') {
    void refreshTeamPane();
  }
}

/** 点 tab 切换:当前已展开 → 收起回纯对话;否则展开对应右侧面板。 */
function toggleDockTab(tab: DockTab): void {
  if (activeTab === tab) showTab('chat');
  else showTab(tab);
}

// 右侧停靠区宽度:左缘拖拽调宽,localStorage 持久化(默认 640,下限 320,上限给侧栏+对话留足 ~680px)。
function dockWidthClamp(w: number): number { return Math.min(Math.max(w, 320), Math.max(400, window.innerWidth - 680)); }
function dockApplyWidth(): void {
  const dock = document.getElementById('side-dock');
  if (!dock) return;
  const saved = Number(localStorage.getItem('cfp-width') ?? 640);
  dock.style.width = dockWidthClamp(Number.isFinite(saved) ? saved : 640) + 'px';
}

// 「文件」面板懒挂载(首次展开才 mount;files-pane.ts 的 querySelector 都基于 root(pane),不会越界)。
function mountFilesPaneIfNeeded(): void {
  if (filesController) return;
  const pane = document.getElementById('chat-files-pane')!;
  // ponytail: 用当前 lang 挂载;切语言后需要重挂(简化:暂不处理,首次挂载语言固定)。
  filesController = mountFilesPane(pane, lang);
  // Visual Inspector:用户在预览中圈选+输入意图后,发给当前活跃会话
  filesController.onInspect = (prompt: string) => {
    const conv = selectedId ? convs.get(selectedId) : undefined;
    if (!conv) return; // 无活跃会话时静默忽略 / Silently ignore when no active conversation
    // 直接发送 prompt 到当前活跃会话 / Send prompt directly to active conversation
    void api.send(conv.id, prompt);
  };
}

function toggleFilesDrawer(open?: boolean): void {
  const to = open ?? activeTab !== 'files';
  if (to) showTab('files');
  else if (activeTab === 'files') showTab('chat');
}

// ---------- Team 面板 ----------
// Agent Team 可视化:列出当前会话的所有 team + member 卡片。
// 实时事件(memberStatus/memberToken/memberTool/memberDone)驱动局部更新。
// Team panel state
let teamTeams: TeamInfo[] = [];
let teamMembers: Map<string, TeamMemberInfo[]> = new Map(); // teamId → members
let teamLiveStatus: Map<string, { status: MemberStatus; partial: string }> = new Map(); // `${teamId}/${memberName}` → live state
let teamOverview: TeamOverview | null = null; // 团队进化 6:角色库/模板/使用统计/各 team 运行态

/** 刷新整个 team 面板(从 IPC 拉最新数据) */
async function refreshTeamPane(): Promise<void> {
  if (!selectedId) {
    renderTeamEmpty(tr('team.selectConv'));
    return;
  }
  try {
    teamTeams = await api.listTeams(selectedId);
    teamMembers.clear();
    for (const t of teamTeams) {
      const members = await api.listTeamMembers(t.team_id);
      teamMembers.set(t.team_id, members);
    }
    // 团队进化 6:总览(角色库 / 模板 / 使用统计 / 预算成本)与 team 列表并行拉取;失败不阻塞成员列表
    try {
      teamOverview = await api.teamOverview(selectedId, convs.get(selectedId)?.cwd ?? '');
    } catch { teamOverview = null; }
    renderTeamPane();
  } catch (e) {
    renderTeamEmpty(`${tr('team.loadFail')}: ${(e as Error)?.message ?? e}`);
  }
}

/** 团队面板总览:模板目录(含自定义)+ 使用统计 + 角色库(按领域分组) */
function renderTeamOverviewHtml(): string {
  const ov = teamOverview;
  if (!ov) return '';
  const u = ov.usage;
  const used = (m: Record<string, number>, k: string): string => (m[k] ? `<span class="team-ov-used">×${m[k]}</span>` : '');
  const pbRows = ov.playbooks.map((p) => {
    const src = p.source === 'builtin' ? '' : `<span class="team-ov-badge">${p.source === 'project' ? '项目自定义' : '用户自定义'}</span>`;
    const budget = p.budget.maxUsd > 0 ? `$${p.budget.maxUsd}` : '不限';
    return `<div class="team-ov-row" title="${escapeHtml(p.description || p.title)}">${src}<span class="team-ov-id">${escapeHtml(p.id)}</span>` +
      `<span class="team-ov-title">${escapeHtml(p.title)}</span>` +
      `<span class="team-ov-meta">${p.members} 人 · ${p.stages} 阶段 · 预算 ${budget}${p.budget.maxUsd > 0 ? '' : ''}</span>${used(u.templates, p.id)}</div>`;
  }).join('');
  const domains: Array<[string, string]> = [['general', '通用'], ['research', '调研'], ['dev', '开发'], ['marketing', '营销']];
  const roleRows = domains.map(([d, label]) => {
    const list = ov.roles.filter((r) => r.domain === d);
    if (!list.length) return '';
    const chips = list.map((r) => `<span class="team-ov-role" title="${escapeHtml(`${r.description}${r.deliverables ? ` · 交付物: ${r.deliverables}` : ''} · 工具包: ${r.toolkit} · 模型: ${r.modelTier}`)}">${escapeHtml(r.name)}<span class="team-ov-role-id">${escapeHtml(r.id)}</span>${used(u.roles, r.id)}${used(u.roleRuns, r.id)}</span>`).join('');
    return `<div class="team-ov-role-group"><span class="team-ov-role-dom">${label}</span>${chips}</div>`;
  }).join('');
  const issues = ov.issues.length
    ? `<div class="team-ov-issue">⚠ 自定义模板加载问题 ${ov.issues.length} 个: ${ov.issues.slice(0, 3).map((i) => `${escapeHtml(i.file.split(/[\\/]/).pop() ?? '')}(${escapeHtml(i.error)})`).join('; ')}</div>`
    : '';
  return `<div class="team-overview">
    <div class="team-ov-head"><span class="team-ov-h">团队模板 (${ov.playbooks.length})</span>` +
      `<span class="team-ov-stats">组队 ${u.teamsAssembled} 次 · 成员执行 ${u.memberRuns} 次 · 累计 $${u.usd.toFixed(4)}</span></div>
    ${pbRows}${issues}
    <div class="team-ov-head"><span class="team-ov-h">角色库 (${ov.roles.length})</span><span class="team-ov-hint">×分配次数 / ×执行次数</span></div>
    ${roleRows}
    <div class="team-ov-hint" style="margin-top:4px;">自定义模板:项目 .kinetaios/teams/*.json 或 ~/.kinetaios/teams/*.json;聊天框输入 /team &lt;要求&gt; 一键组队</div>
  </div>`;
}

function renderTeamEmpty(msg: string): void {
  const body = document.getElementById('team-body');
  if (body) body.innerHTML = `<div class="team-empty">${msg}</div>`;
}

/** 渲染 team 面板:多个 team section,每个含 member 卡片 */
function renderTeamPane(): void {
  const body = document.getElementById('team-body');
  if (!body) return;
  if (teamTeams.length === 0) {
    body.innerHTML = `<div class="team-empty">${tr('team.empty')}</div>`;
    return;
  }
  const html = teamTeams.map(team => {
    const members = teamMembers.get(team.team_id) ?? [];
    const memberCards = members.map(m => renderMemberCard(team.team_id, m)).join('');
    const timeStr = new Date(team.updated_at * 1000).toLocaleTimeString();
    // 团队进化 6:该 team 的模板/领域/预算成本/评审轮次/交付物(来自 team-meta 运行统计)
    const ov = teamOverview?.teams.find((x) => x.team_id === team.team_id);
    let metaLine = '';
    if (ov && (ov.template || ov.usd > 0 || ov.deliverables > 0)) {
      const parts: string[] = [];
      if (ov.template) parts.push(`${ov.template}/${ov.domain ?? ''}`);
      parts.push(`$${ov.usd.toFixed(4)}${ov.budgetUsd ? `/${ov.budgetUsd}` : ''}`);
      if (ov.reviewRounds) parts.push(`打回 ${ov.reviewRounds} 轮`);
      if (ov.deliverables) parts.push(`交付物 ${ov.deliverables}`);
      if (ov.stoppedReason) parts.push(`⚠ ${ov.stoppedReason}`);
      metaLine = `<div class="team-section-meta" title="${escapeHtml(ov.goal ?? '')}">${escapeHtml(parts.join(' · '))}</div>`;
    }
    return `<div class="team-section" data-team-id="${team.team_id}">
      <div class="team-section-head">
        <span class="team-section-title">${members.length} ${tr('team.members')}</span>
        <span class="team-section-time">${timeStr}</span>
        <button class="ghost sm" onclick="window.__teamBroadcast('${team.team_id}')">${tr('team.broadcast')}</button>
        <button class="ghost sm team-del-btn" onclick="window.__teamDelete('${team.team_id}')"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg></button>
      </div>
      ${metaLine}
      <div class="team-members">${memberCards}</div>
    </div>`;
  }).join('');
  body.innerHTML = renderTeamOverviewHtml() + html;
}

/** 渲染单个 member 卡片 */
function renderMemberCard(teamId: string, m: TeamMemberInfo): string {
  const liveKey = `${teamId}/${m.name}`;
  const live = teamLiveStatus.get(liveKey);
  const status = live?.status ?? m.status;
  const statusDot = status === 'running' ? '<span class="tmc-dot running"></span>' : status === 'done' ? '<span class="tmc-dot done"></span>' : status === 'failed' ? '<span class="tmc-dot failed"></span>' : '<span class="tmc-dot idle"></span>';
  const partial = live?.partial ?? '';
  const resultPreview = (partial || m.last_result || '').slice(0, 200);
  const expanded = escapeHtml(resultPreview);
  return `<div class="team-member-card" data-live-key="${liveKey}" data-status="${status}">
    <div class="tmc-head">
      <span class="tmc-status">${statusDot}</span>
      <span class="tmc-name">${escapeHtml(m.name)}</span>
      <span class="tmc-role">${escapeHtml(m.role)}</span>
      <button class="ghost sm" onclick="window.__teamSend('${teamId}','${escapeHtml(m.name)}')">${tr('team.send')}</button>
    </div>
    ${resultPreview ? `<div class="tmc-preview">${expanded}</div>` : ''}
  </div>`;
}

/** Team 实时事件处理 */
function handleTeamEvent(teamId: string, ev: TeamEvent): void {
  const liveKey = `${teamId}/${ev.memberName}`;
  switch (ev.type) {
    case 'memberStatus': {
      const prev = teamLiveStatus.get(liveKey) ?? { status: 'idle' as MemberStatus, partial: '' };
      teamLiveStatus.set(liveKey, { ...prev, status: ev.status });
      updateMemberCardStatus(liveKey, ev.status);
      // 失败状态:延迟清除 live cache,让 DB 数据接管
      if (ev.status === 'failed') {
        setTimeout(() => {
          const cur = teamLiveStatus.get(liveKey);
          if (cur && cur.status === 'failed') {
            teamLiveStatus.delete(liveKey);
            if (activeTab === 'team') void refreshTeamPane();
          }
        }, 2000);
      }
      break;
    }
    case 'memberToken': {
      const prev = teamLiveStatus.get(liveKey) ?? { status: 'running' as MemberStatus, partial: '' };
      prev.partial += ev.text;
      teamLiveStatus.set(liveKey, prev);
      updateMemberCardPartial(liveKey, prev.partial);
      break;
    }
    case 'memberDone': {
      const prev = teamLiveStatus.get(liveKey) ?? { status: 'done' as MemberStatus, partial: '' };
      teamLiveStatus.set(liveKey, { ...prev, status: 'done', partial: ev.answer });
      updateMemberCardPartial(liveKey, ev.answer);
      updateMemberCardStatus(liveKey, 'done');
      // memberDone 后清除 live cache:下次 refreshTeamPane / renderTeamPane 时从 DB 读真实数据
      // 延迟 1s 清除,让用户看到结果渲染
      setTimeout(() => {
        // 只有没被新的 running 覆盖时才清
        const cur = teamLiveStatus.get(liveKey);
        if (cur && cur.status === 'done') {
          teamLiveStatus.delete(liveKey);
          // 从 DB 数据重新渲染该卡片(如果当前在 team tab)
          if (activeTab === 'team') void refreshTeamPane();
        }
      }, 1500);
      break;
    }
    case 'memberTool': {
      // 工具调用事件:preview 追加一行「— 工具名(参数摘要)」,并用 hover title 带 result 明细。
      // Tool call line with args summary inline; full result rides on the title tooltip.
      const argSumm = (ev.toolArgs ?? '').replace(/\s+/g, ' ').slice(0, 80);
      const resSumm = (ev.toolResult ?? '').replace(/\s+/g, ' ').slice(0, 300);
      const dur = ev.durationMs ? ` · ${Math.round(ev.durationMs)}ms` : '';
      const prev = teamLiveStatus.get(liveKey) ?? { status: 'running' as MemberStatus, partial: '' };
      prev.partial += `\n— ${ev.toolName}${dur}${argSumm ? `(${argSumm})` : ''}\n  ↳ ${resSumm || '(无结果)'}\n`;
      teamLiveStatus.set(liveKey, prev);
      updateMemberCardPartial(liveKey, prev.partial);
      break;
    }
    case 'memberCost': {
      // 成本:暂存不显示(避免刷屏),刷新时从 DB 读
      break;
    }
  }
}

function updateMemberCardStatus(liveKey: string, status: MemberStatus): void {
  const card = document.querySelector(`.team-member-card[data-live-key="${CSS.escape(liveKey)}"]`);
  if (!card) return;
  const dot = card.querySelector('.tmc-status');
  if (dot) {
    const statusDot = status === 'running' ? '<span class="tmc-dot running"></span>' : status === 'done' ? '<span class="tmc-dot done"></span>' : status === 'failed' ? '<span class="tmc-dot failed"></span>' : '<span class="tmc-dot idle"></span>';
    dot.innerHTML = statusDot;
  }
  card.setAttribute('data-status', status);
}

function updateMemberCardPartial(liveKey: string, text: string): void {
  const card = document.querySelector(`.team-member-card[data-live-key="${CSS.escape(liveKey)}"]`);
  if (!card) return;
  let preview = card.querySelector('.tmc-preview') as HTMLElement | null;
  if (!preview) {
    preview = document.createElement('div');
    preview.className = 'tmc-preview';
    card.appendChild(preview);
  }
  preview.textContent = text.slice(-500); // 只显示最后 500 字,避免 DOM 爆炸
}

/** 手动给 member 发消息 */
async function teamSendToMember(teamId: string, memberName: string): Promise<void> {
  const message = await showInputOverlay(`发给 ${memberName}`, '输入消息...');
  if (!message) return;
  const liveKey = `${teamId}/${memberName}`;
  // 清空 live status → 进入 running
  teamLiveStatus.set(liveKey, { status: 'running', partial: '' });
  updateMemberCardStatus(liveKey, 'running');
  updateMemberCardPartial(liveKey, '');
  try {
    const r = await api.sendToTeamMember(teamId, memberName, message);
    if (!r.ok) {
      uxToast.err(r.error ?? tr('toast.sendFailed', { msg: '' }));
      // 失败也清除 live status,从 DB 读真实状态
      teamLiveStatus.delete(liveKey);
      await refreshTeamPane();
      return;
    }
    // 成功:用 IPC 返回的 answer 更新 partial,然后清除 live status 让 DB 数据接管
    teamLiveStatus.set(liveKey, { status: 'done', partial: r.answer ?? '' });
    updateMemberCardPartial(liveKey, r.answer ?? '');
    updateMemberCardStatus(liveKey, 'done');
    // 刷新 DB 数据覆盖 live cache
    await refreshTeamPane();
    // refreshTeamPane 会用 DB 数据渲染,但 liveStatus 仍在 → 清除让下次 render 从 DB 读
    teamLiveStatus.delete(liveKey);
    // 再渲染一次确保 UI 与 DB 一致
    renderTeamPane();
  } catch (e) {
    uxToast.err(tr('toast.sendFailed', { msg: (e as Error)?.message ?? String(e) }));
    teamLiveStatus.delete(liveKey);
    await refreshTeamPane();
  }
}

/** 广播消息 */
async function teamBroadcast(teamId: string): Promise<void> {
  const message = await showInputOverlay('广播消息', '输入广播消息...');
  if (!message) return;
  // 清空所有 member 的 live status → running
  const members = teamMembers.get(teamId) ?? [];
  for (const m of members) {
    const lk = `${teamId}/${m.name}`;
    teamLiveStatus.set(lk, { status: 'running', partial: '' });
    updateMemberCardStatus(lk, 'running');
    updateMemberCardPartial(lk, '');
  }
  try {
    const r = await api.broadcastToTeam(teamId, message);
    if (!r.ok) {
      uxToast.err(r.error ?? tr('toast.broadcastFailed', { msg: '' }));
      // 清除 live status,从 DB 读真实状态
      for (const m of members) teamLiveStatus.delete(`${teamId}/${m.name}`);
      await refreshTeamPane();
      return;
    }
    // 成功:清除所有 live status,让 DB 数据接管
    for (const m of members) teamLiveStatus.delete(`${teamId}/${m.name}`);
    await refreshTeamPane();
  } catch (e) {
    uxToast.err(tr('toast.broadcastFailed', { msg: (e as Error)?.message ?? String(e) }));
    for (const m of members) teamLiveStatus.delete(`${teamId}/${m.name}`);
    await refreshTeamPane();
  }
}

/** 删除 team */
async function teamDelete(teamId: string): Promise<void> {
  // Electron confirm 也可能不工作,用自建 overlay
  let overlay = document.querySelector<HTMLDivElement>('#team-confirm-overlay');
  if (overlay) overlay.remove();
  overlay = document.createElement('div');
  overlay.id = 'team-confirm-overlay';
  overlay.className = 'git-dialog-overlay';
  overlay.innerHTML = `
    <div class="git-dialog">
      <div class="git-dialog-title">确认删除</div>
      <div style="font-size:13px;color:var(--text-dim);padding:8px 0;">删除这个 Team?所有 member 数据将被清除。</div>
      <div class="git-dialog-actions">
        <button class="gd-cancel">取消</button>
        <button class="gd-ok">删除</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const cancelBtn = overlay.querySelector<HTMLButtonElement>('.gd-cancel')!;
  const okBtn = overlay.querySelector<HTMLButtonElement>('.gd-ok')!;
  let done = false;
  const finish = (val: boolean) => { if (done) return; done = true; overlay!.remove(); if (val) void doDelete(); };
  cancelBtn.onclick = () => finish(false);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
  okBtn.onclick = () => finish(true);
  requestAnimationFrame(() => overlay!.classList.add('show'));
  async function doDelete() {
    await api.deleteTeamById(teamId);
    await refreshTeamPane();
  }
}

/** 新建 team 弹窗(Electron 不支持原生 prompt,用自定义 modal)*/
function showTeamCreateDialog(): void {
  let overlay = document.querySelector<HTMLDivElement>('#team-create-overlay');
  if (overlay) { overlay.classList.add('show'); return; }
  overlay = document.createElement('div');
  overlay.id = 'team-create-overlay';
  overlay.className = 'git-dialog-overlay';
  overlay.innerHTML = `
    <div class="git-dialog">
      <div class="git-dialog-title">${tr('team.dialog.title')}</div>
      <textarea id="team-create-input" placeholder="${esc(tr('team.dialog.placeholder'))}" rows="4" autofocus></textarea>
      <div class="git-dialog-actions">
        <button class="gd-cancel">${tr('team.dialog.cancel')}</button>
        <button class="gd-ok" disabled>${tr('team.dialog.create')}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const ta = overlay.querySelector<HTMLTextAreaElement>('#team-create-input')!;
  const okBtn = overlay.querySelector<HTMLButtonElement>('.gd-ok')!;
  const cancelBtn = overlay.querySelector<HTMLButtonElement>('.gd-cancel')!;
  ta.addEventListener('input', () => { okBtn.disabled = !ta.value.trim(); });
  const close = () => { overlay!.classList.remove('show'); ta.value = ''; okBtn.disabled = true; };
  cancelBtn.onclick = close;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  okBtn.onclick = async () => {
    const input = ta.value.trim();
    if (!input) return;
    const members: Array<{ name: string; role: string }> = [];
    for (const part of input.split(',')) {
      const [name, role] = part.trim().split(':').map(s => s?.trim());
      if (name && role) members.push({ name, role });
    }
    if (members.length === 0 || !selectedId) { uxToast.warn(tr('toast.teamFormatErr')); return; }
    close();
    const r = await api.createTeam(selectedId, members);
    if (!r.ok || !r.team_id) { uxToast.err(r.error ?? tr('toast.teamCreateFail')); return; }
    await refreshTeamPane();
  };
  requestAnimationFrame(() => { overlay!.classList.add('show'); ta.focus(); });
}

/** 通用输入弹窗(替代 Electron 不可用的 prompt)*/
function showInputOverlay(title: string, placeholder: string): Promise<string | null> {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'git-dialog-overlay';
    overlay.innerHTML = `
      <div class="git-dialog">
        <div class="git-dialog-title">${escapeHtml(title)}</div>
        <textarea id="team-input-field" placeholder="${escapeHtml(placeholder)}" rows="3" autofocus></textarea>
        <div class="git-dialog-actions">
          <button class="gd-cancel">${tr('team.dialog.cancel')}</button>
          <button class="gd-ok" disabled>${tr('team.send')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const ta = overlay.querySelector<HTMLTextAreaElement>('#team-input-field')!;
    const okBtn = overlay.querySelector<HTMLButtonElement>('.gd-ok')!;
    const cancelBtn = overlay.querySelector<HTMLButtonElement>('.gd-cancel')!;
    ta.addEventListener('input', () => { okBtn.disabled = !ta.value.trim(); });
    let done = false;
    const finish = (val: string | null) => {
      if (done) return; done = true;
      overlay.remove();
      resolve(val);
    };
    cancelBtn.onclick = () => finish(null);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(null); });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!okBtn.disabled) okBtn.click(); }
      if (e.key === 'Escape') finish(null);
    });
    okBtn.onclick = () => finish(ta.value.trim() || null);
    requestAnimationFrame(() => { overlay.classList.add('show'); ta.focus(); });
  });
}

// 暴露到 window 供 inline onclick 调用
(window as unknown as Record<string, unknown>).__teamSend = teamSendToMember;
(window as unknown as Record<string, unknown>).__teamBroadcast = teamBroadcast;
(window as unknown as Record<string, unknown>).__teamDelete = teamDelete;

// 续跑断点快照:⏵ 按钮发出的不再是泛化基句(会翻历史捞旧线索跑偏),而是机械拼装
// 本 turn 的任务清单前沿(in_progress/pending)+ 最后几步工具动作,让模型接着断点干。
// 数据源 = Turn.todos / Turn.steps(随 turn 持久化,中断也保得住)。2026-10-16 Duo 漂移事故的根修。
function buildContinuePrompt(t: Turn): string {
  const lines: string[] = [tr('turn.continuePrompt')];
  const todos = t.todos ?? [];
  if (todos.length) {
    const mark = (s: TodoItem['status']) => (s === 'completed' ? '[x]' : s === 'in_progress' ? '[→]' : '[ ]');
    lines.push('');
    lines.push(tr('turn.contTodoHeader'));
    for (const td of todos) lines.push(`${mark(td.status)} ${td.content}`);
  }
  const steps = t.steps ?? [];
  if (steps.length) {
    lines.push('');
    lines.push(tr('turn.contStepsHeader'));
    for (const s of steps.slice(-4)) {
      const args = s.args.length > 140 ? s.args.slice(0, 140) + '…' : s.args;
      lines.push(`[${s.name}] ${args}`);
    }
  }
  return lines.join('\n');
}

function escapeHtml(s: string): string {  // 单引号必须转义:onclick='...${name}...' 这类单引号属性里,不转义 ' 即可逃逸注入 JS。
  // Single quotes MUST be escaped: unescaped ' breaks out of onclick='...' attribute JS.
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// 加载当前 cwd 的 KINET.md 到 CodeEditor。空文件 → 空白编辑器(保存就创建文件)。
function ensureRulesEditor(): CodeEditor {
  if (!rulesEditor) {
    const host = document.getElementById('rules-editor-host')!;
    rulesEditor = new CodeEditor(host, { lang: 'markdown', autoHeight: false });
  }
  return rulesEditor;
}

async function loadRules(cwd: string): Promise<void> {
  rulesCwd = cwd;
  const ed = ensureRulesEditor();
  const status = document.getElementById('rules-status')!;
  status.textContent = '';
  if (!cwd) {
    ed.value = '';
    return;
  }
  ed.value = '…';
  const r = await api.readRules(cwd);
  ed.value = r.ok ? r.content ?? '' : '';
  if (!r.ok) status.textContent = r.error ?? '';
}

async function saveRules(): Promise<void> {
  if (!rulesCwd || !rulesEditor) return;
  const status = document.getElementById('rules-status')!;
  status.textContent = '…';
  const r = await api.writeRules(rulesCwd, rulesEditor.value);
  status.textContent = r.ok ? tr('rules.saved') : tr('rules.saveErr', { msg: r.error ?? '' });
}

// Git tab:抓 snapshot + 渲染。cwd 切换 / 手动刷新时调;切回 history 视图。
async function refreshGit(cwd: string): Promise<void> {
  gitState.lastCwd = cwd;
  gitState.view = { kind: 'history' };
  gitState.snapshot = undefined;
  renderGit();
  const r = await api.gitSnapshot(cwd);
  gitState.snapshot = r;
  renderGit();
}

// 单字符状态码 → i18n 标签 key 后缀(M/A/D/R → 自身,其它 ??/! → U)。
function gitCodeSuffix(code: string): string {
  return ['M', 'A', 'D', 'R'].includes(code) ? code : 'U';
}

// ── word-level diff:对一对修改行(旧/新)做字符级 LCS,标记变化部分 ──
// 返回 [leftHtml, rightHtml],变化部分用 <mark> 包裹。
function wordDiff(oldText: string, newText: string): [string, string] {
  if (!oldText || !newText) return [esc(oldText), esc(newText)];
  // 简单字符级 LCS(短行够用,长行走 token 粗粒度)
  const a = [...oldText], b = [...newText];
  const n = a.length, m = b.length;
  // 超长行降级:直接返回不做 word-diff(避免 O(n*m) 爆炸)
  if (n * m > 50000) return [esc(oldText), esc(newText)];
  // LCS DP
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  // 回溯:收集相等/不等段
  let leftHtml = '', rightHtml = '';
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      leftHtml += esc(a[i]); rightHtml += esc(b[j]);
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      leftHtml += `<mark>${esc(a[i])}</mark>`;
      i++;
    } else {
      rightHtml += `<mark>${esc(b[j])}</mark>`;
      j++;
    }
  }
  while (i < n) { leftHtml += `<mark>${esc(a[i])}</mark>`; i++; }
  while (j < m) { rightHtml += `<mark>${esc(b[j])}</mark>`; j++; }
  return [leftHtml, rightHtml];
}

function renderGit(): void {
  const branchEl = document.getElementById('git-branch')!;
  const changesEl = document.getElementById('git-changes-list')!;
  const sideTitleEl = document.getElementById('git-side-title')!;
  const sideListEl = document.getElementById('git-side-list')!;
  const snap = gitState.snapshot;
  if (!snap) {
    branchEl.textContent = '…';
    changesEl.innerHTML = '';
    sideTitleEl.textContent = tr('git.history');
    sideListEl.innerHTML = '';
    return;
  }
  if (!snap.ok) {
    branchEl.textContent = snap.error ?? '';
    changesEl.innerHTML = '';
    sideListEl.innerHTML = '';
    return;
  }
  const staged = snap.changes?.filter((c) => c.staged) ?? [];
  const unstaged = snap.changes?.filter((c) => !c.staged) ?? [];
  // ── 同步状态徽章:本地 vs 远程 ──
  let syncBadge = '';
  if (snap.upstream !== undefined) {
    // 有上游分支
    const a = snap.ahead ?? 0;
    const b = snap.behind ?? 0;
    if (a === 0 && b === 0) {
      // 已同步:小图标 + "synced" 文字
      syncBadge = `<span class="git-sync git-sync-ok" title="${esc(snap.upstream)} · ${esc(tr('git.synced'))}"><span class="git-sync-glyph">${SYNC_ICON.ok}</span> ${esc(tr('git.synced'))}</span>`;
    } else {
      // 偏离:大字号数字 ↑N ↓N,落后优先警告色
      const parts: string[] = [];
      if (a > 0) parts.push(`<span class="git-ahead"><b>↑</b>${a}</span>`);
      if (b > 0) parts.push(`<span class="git-behind"><b>↓</b>${b}</span>`);
      const cls = b > 0 ? 'git-sync-behind' : 'git-sync-ahead';
      syncBadge = `<span class="git-sync ${cls}" title="${esc(snap.upstream)} · ↑${a} ↓${b}">${parts.join(' ')}</span>`;
    }
  } else if (snap.hasRemote === false) {
    // 有本地分支但无远程仓库
    syncBadge = `<span class="git-sync git-sync-local" title="${esc(tr('git.noRemote'))}"><span class="git-sync-glyph">${SYNC_ICON.local}</span> ${esc(tr('git.noRemote'))}</span>`;
  } else {
    // 有 remote 但当前分支没有上游
    syncBadge = `<span class="git-sync git-sync-noup" title="${esc(tr('git.noUpstream'))}"><span class="git-sync-glyph">${SYNC_ICON.noup}</span> ${esc(tr('git.noUpstream'))}</span>`;
  }
  branchEl.innerHTML = `${ICON.branch2} <strong>${esc(snap.branch ?? '')}</strong> · ${snap.changes?.length ?? 0} ${tr('git.changes')} ${syncBadge}`;
  // changes — 分 staged / unstaged 两组
  const renderGroup = (label: string, items: typeof snap.changes) => {
    if (!items?.length) return '';
    const rows = items.map((c) => {
      const suf = gitCodeSuffix(c.code);
      const actIcon = c.staged ? '−' : '+';
      const actTitle = c.staged ? tr('git.actUnstageOk') : tr('git.actStageOk');
      return `<div class="gc-row" data-path="${esc(c.path)}" data-staged="${c.staged ? '1' : '0'}"><span class="gc-code ${esc(suf)}">${esc(c.code)}</span><span class="gc-label">${esc(tr('git.stat' + suf))}</span><span class="gc-path">${esc(c.path)}</span><button class="gc-act" data-path="${esc(c.path)}" data-staged="${c.staged ? '1' : '0'}" title="${esc(actTitle)}">${actIcon}</button></div>`;
    }).join('');
    return `<div class="gc-group-label">${esc(label)} <span class="gc-group-count">${items.length}</span></div>${rows}`;
  };
  if (!snap.changes?.length) {
    changesEl.innerHTML = `<div class="git-empty">${esc(tr('git.empty'))}</div>`;
  } else {
    changesEl.innerHTML =
      `<button class="gc-all-diff" id="gc-all-diff">${tr('git.allDiff')} (${snap.changes.length})</button>` +
      renderGroup(tr('git.staged'), staged) +
      renderGroup(tr('git.unstaged'), unstaged);
    changesEl.querySelectorAll<HTMLElement>('.gc-row').forEach((row) => {
      row.onclick = () => void showGitDiff({ file: row.dataset.path!, staged: row.dataset.staged === '1' });
    });
    // 单文件 stage/unstage 快捷按钮 / per-file stage/unstage shortcut
    changesEl.querySelectorAll<HTMLButtonElement>('.gc-act').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const file = btn.dataset.path!;
        const wasStaged = btn.dataset.staged === '1';
        void doGitAction(wasStaged ? 'unstageFile' : 'stageFile', { file });
      };
    });
    const allBtn = document.getElementById('gc-all-diff');
    if (allBtn) allBtn.onclick = () => void showGitDiff({});
  }
  // side:history 或 diff
  if (gitState.view.kind === 'history') {
    sideTitleEl.textContent = tr('git.history');
    if (!snap.log?.length) {
      sideListEl.innerHTML = `<div class="git-empty">${esc(tr('git.empty'))}</div>`;
    } else {
      sideListEl.innerHTML = snap.log
        .map(
          (c) =>
            `<div class="gl-row" data-hash="${esc(c.hash)}"><span class="gl-hash">${esc(c.hash)}</span><span class="gl-date">${esc(c.date)}</span><span class="gl-subject">${esc(c.subject)}</span><span class="gl-author">${esc(c.author)}</span></div>`,
        )
        .join('');
      sideListEl.querySelectorAll<HTMLElement>('.gl-row').forEach((row) => {
        row.onclick = () => void showGitDiff({ hash: row.dataset.hash! });
      });
    }
  } else {
    sideTitleEl.innerHTML = `<button class="ghost git-back" id="git-back">← ${esc(tr('git.history'))}</button><span class="git-diff-title">${esc(gitState.view.title)}</span>`;
    sideListEl.innerHTML = gitState.view.contentHTML;
    document.getElementById('git-back')!.onclick = () => {
      gitState.view = { kind: 'history' };
      renderGit();
    };
  }
}

// ── Git 操作:执行 git action → toast 反馈 → 自动刷新 snapshot ──
// gitToast 已迁移到统一 uxToast 系统 / gitToast migrated to unified uxToast system
function gitToast(msg: string, ok: boolean): void {
  uxToast[ok ? 'ok' : 'err'](msg);
}

function setGitActionsDisabled(disabled: boolean): void {
  document.querySelectorAll<HTMLButtonElement>('.gh-btn').forEach((b) => { b.disabled = disabled; });
}

async function doGitAction(action: import('../shared/types').GitActionKind, opts?: { message?: string; file?: string; branch?: string }, skipConfirm?: boolean): Promise<void> {
  const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
  if (!cwd) return;
  // 危险操作需二次确认 / Dangerous actions need confirmation
  if (!skipConfirm && (action === 'discard')) {
    if (!confirm(tr('git.actConfirmDiscard'))) return;
  }
  if (!skipConfirm && (action === 'stashPop')) {
    if (!confirm(tr('git.actConfirmStashPop'))) return;
  }
  gitState.busy = true;
  setGitActionsDisabled(true);
  const runningDismiss = uxToast.info(tr('git.actRunning'));
  const r = await api.gitAction(cwd, action, opts);
  runningDismiss(); // 收起「执行中…」,不挡 composer 按钮 / dismiss the "Running…" toast promptly
  gitState.busy = false;
  setGitActionsDisabled(false);
  if (r.ok) {
    gitToast(r.message ?? tr('git.synced'), true);
    void refreshGit(cwd);
  } else {
    gitToast(r.error ?? String(SVGI_SET.xCircle()), false);
  }
}

// commit 对话框:弹出输入框让用户输入提交信息 / commit dialog: prompt for commit message
function showCommitDialog(): void {
  let overlay = document.querySelector<HTMLDivElement>('#git-commit-overlay');
  if (overlay) { overlay.classList.add('show'); return; }
  overlay = document.createElement('div');
  overlay.id = 'git-commit-overlay';
  overlay.className = 'git-dialog-overlay';
  overlay.innerHTML = `
    <div class="git-dialog">
      <div class="git-dialog-title">${esc(tr('git.actCommitMsg'))}</div>
      <textarea id="git-commit-input" placeholder="${esc(tr('git.actCommitPlaceholder'))}" rows="3" autofocus></textarea>
      <div class="git-dialog-actions">
        <button class="gd-cancel">${esc(tr('git.actCancel'))}</button>
        <button class="gd-ok" disabled>${esc(tr('git.actConfirm'))}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const ta = overlay.querySelector<HTMLTextAreaElement>('#git-commit-input')!;
  const okBtn = overlay.querySelector<HTMLButtonElement>('.gd-ok')!;
  const cancelBtn = overlay.querySelector<HTMLButtonElement>('.gd-cancel')!;
  // 输入非空才启用确定按钮 / Enable OK only when message is non-empty
  ta.addEventListener('input', () => { okBtn.disabled = !ta.value.trim(); });
  const close = () => { overlay!.classList.remove('show'); ta.value = ''; okBtn.disabled = true; };
  cancelBtn.onclick = close;
  // 点击遮罩关闭 / Click backdrop to close
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  // Enter(无 Shift)直接提交 / Enter (no Shift) to submit
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();      if (!okBtn.disabled) okBtn.click();
    }
  });
  okBtn.onclick = async () => {
    const msg = ta.value.trim();
    if (!msg) return;
    close();
    await doGitAction('commit', { message: msg });
  };
  // 延迟 focus 等 DOM 渲染 / Delay focus to wait for DOM
  requestAnimationFrame(() => {
    overlay!.classList.add('show');
    ta.focus();
  });
}

async function showGitDiff(opts: { file?: string; hash?: string; staged?: boolean }): Promise<void> {
  const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
  if (!cwd) return;
  const title = opts.hash
    ? `${tr('git.history')}: ${opts.hash}`
    : opts.file
      ? `${tr('git.diff')}: ${opts.file}${opts.staged ? ` (${tr('git.staged')})` : ''}`
      : tr('git.allDiff');
  // 先占位再异步加载,体感更快。
  gitState.view = { kind: 'diff', title, contentHTML: '<pre class="git-diff"><span class="d-hunk">…</span></pre>' };
  renderGit();
  const r = await api.gitDiff(cwd, opts);
  // 单文件 → 左右对比;commit show / 全量 → 按文件分段的统一格式
  const html = !r.ok
    ? `<pre class="git-diff"><span class="d-del">${esc(r.error ?? '')}</span></pre>`
    : opts.file
      ? renderSideBySide(r.diff || '')
      : colorGitDiff(r.diff || '');
  gitState.view = { kind: 'diff', title, contentHTML: html };
  renderGit();
}

// Diff 按行着色(统一格式,commit show / 全量 diff 用)。
// 按文件分段:每个 "diff --git" 块提取文件名做标题栏 + stat(+xx -yy)。
function colorGitDiff(s: string): string {
  if (!s) return '<pre class="git-diff"><span class="d-hunk">(empty)</span></pre>';
  const lines = s.split('\n');
  // commit show:metadata(message)在 diff --git 之前
  const diffStart = lines.findIndex((l) => l.startsWith('diff --git'));
  const meta = diffStart >= 0 ? lines.slice(0, diffStart) : [];
  const body = diffStart >= 0 ? lines.slice(diffStart) : lines;
  // 把 commit 元数据拆成「hash 行(高亮 monospace)」「key/value 行(subject 加粗)」
  // 例:git show 输出是 "commit abc123\\nAuthor: ...\\nDate: ...\\n\\n    subject\\n\\n    body"
  let metaHtml = '';
  if (meta.length) {
    const hashLine = meta[0]; // "commit abc123" 或 "commit abc123 (HEAD -> main)"
    const restLines = meta.slice(1);
    // 第一个空行前的 key:value 行 + 空行 + subject + body
    const subjectStart = restLines.findIndex((l) => l.trim() !== '');
    // 找空行作为 subject 的边界
    const blankIdx = restLines.findIndex((l) => l === '');
    const kvLines = blankIdx >= 0 ? restLines.slice(0, blankIdx) : restLines;
    const afterBlank = blankIdx >= 0 ? restLines.slice(blankIdx + 1) : [];
    const subjectLine = afterBlank[0]?.trim() ?? '';
    const bodyLines = afterBlank.slice(1);
    const hashHtml = `<div class="d-commit-hash">${esc(hashLine)}</div>`;
    const kvHtml = kvLines.map((l) => `<div class="d-commit-kv">${esc(l) || '&nbsp;'}</div>`).join('');
    const subjectHtml = subjectLine
      ? `<div class="d-commit-subject">${esc(subjectLine)}</div>`
      : '';
    const bodyHtml = bodyLines.length
      ? `<div class="d-commit-body">${bodyLines.map((l) => `<div>${esc(l) || '&nbsp;'}</div>`).join('')}</div>`
      : '';
    metaHtml = `<div class="d-commit-meta">${hashHtml}${kvHtml}${subjectHtml}${bodyHtml}</div>`;
  }
  // 按文件分段
  const segments: { header: string; stat: string; lines: string[] }[] = [];
  let cur: { header: string; stat: string; lines: string[] } | null = null;
  let addCount = 0, delCount = 0;
  for (const line of body) {
    if (line.startsWith('diff --git')) {
      if (cur) { cur.stat = `+${addCount} -${delCount}`; segments.push(cur); }
      // 提取文件名:diff --git a/foo.ts b/foo.ts
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const fname = m ? m[2] : line;
      cur = { header: fname, stat: '', lines: [] };
      addCount = 0; delCount = 0;
    } else if (cur) {
      cur.lines.push(line);
      if (line.startsWith('+') && !line.startsWith('+++')) addCount++;
      if (line.startsWith('-') && !line.startsWith('---')) delCount++;
    }
  }
  if (cur) { cur.stat = `+${addCount} -${delCount}`; segments.push(cur); }
  if (!segments.length) {
    // 没有文件分段(纯 diff),整体着色
    const html = body.map((line) => {
      const e = esc(line);
      if (line.startsWith('+++') || line.startsWith('---')) return `<span class="d-hunk">${e}</span>`;
      if (line.startsWith('+')) return `<span class="d-add">${e}</span>`;
      if (line.startsWith('-')) return `<span class="d-del">${e}</span>`;
      if (line.startsWith('@@')) return `<span class="d-hunk">${e}</span>`;
      return e;
    }).join('\n');
    return `${metaHtml}<pre class="git-diff">${html}</pre>`;
  }
  // 每个文件段:文件名标题栏 + stat + 左右对比表(与单文件 diff 一致的 VS Code 风格)
  // / Per file: header bar + stat + side-by-side table (same VS Code-style as single-file diff)
  const segHtml = segments.map((seg) => {
    const addN = seg.stat.match(/\+(\d+)/)?.[1] ?? '0';
    const delN = seg.stat.match(/-(\d+)/)?.[1] ?? '0';
    const fpath = esc(seg.header);
    // 文件名 + 目录名分离着色,例 src/main/foo.ts → 目录淡、文件名浓
    const sepIdx = fpath.lastIndexOf('/');
    const nameHtml = sepIdx >= 0
      ? `<span class="d-file-dir">${fpath.slice(0, sepIdx + 1)}</span>${fpath.slice(sepIdx + 1)}`
      : fpath;
    const header = `<div class="d-file-header"><span class="d-file-icon"></span><span class="d-file-name">${nameHtml}</span><span class="d-file-stat"><span class="d-add-count">+${addN}</span> <span class="d-del-count">-${delN}</span></span></div>`;
    // 把段还原成完整 unified diff 文本,交给 side-by-side 渲染器
    // / Rebuild segment text and hand it to the side-by-side renderer
    const segDiff = ['diff --git a/x b/x', ...seg.lines.filter((l) => !l.startsWith('index '))].join('\n');
    return `<div class="d-file-block">${header}${renderSideBySide(segDiff)}</div>`;
  }).join('');
  return `${metaHtml}${segHtml}`;
}

// 文件 diff 的左右对比:把 unified diff 解析成对齐的「左旧 / 右新」行。
// 修改行做 word-level diff(字符级 LCS),变化部分用 <mark> 高亮。
type SSRow =
  | { kind: 'hunk'; text: string }
  | { kind: 'ctx'; ln: number; rn: number; text: string }
  | { kind: 'pair'; ln: number | null; lt: string; rn: number | null; rt: string; cls: string };
function renderSideBySide(diff: string): string {
  if (!diff || !diff.includes('@@')) return '<div class="git-empty">(无差异)</div>';
  const rows: SSRow[] = [];
  let ln = 0;
  let rn = 0;
  let delRun: string[] = [];
  let addRun: string[] = [];
  const flushRuns = () => {
    const len = Math.max(delRun.length, addRun.length);
    for (let i = 0; i < len; i++) {
      const lTxt = i < delRun.length ? delRun[i] : '';
      const rTxt = i < addRun.length ? addRun[i] : '';
      const cls = lTxt && rTxt ? 'ss-mod' : lTxt ? 'ss-del' : 'ss-add';
      rows.push({ kind: 'pair', ln: lTxt ? ln++ : null, lt: lTxt, rn: rTxt ? rn++ : null, rt: rTxt, cls });
    }
    delRun = [];
    addRun = [];
  };
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      flushRuns();
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        ln = parseInt(m[1], 10);
        rn = parseInt(m[2], 10);
      }
      rows.push({ kind: 'hunk', text: line });
      inHunk = true;
      continue;
    }
    if (!inHunk) continue; // skip "diff --git" / "index" / "---" / "+++" 文件头
    if (line.startsWith('-')) delRun.push(line.slice(1));
    else if (line.startsWith('+')) addRun.push(line.slice(1));
    else {
      flushRuns();
      const txt = line.startsWith(' ') ? line.slice(1) : '';
      rows.push({ kind: 'ctx', ln: ln++, rn: rn++, text: txt });
    }
  }
  flushRuns();
  const body = rows
    .map((r) => {
      if (r.kind === 'hunk') {
        // hunk 头去掉裸 @@ 语法,只留可读的行号区间 + 函数上下文(VS Code 风格)
        // / VS Code-style hunk header: readable line ranges + function context
        const m = r.text.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s*(.*)/);
        const label = m
          ? `@@ ${m[2] === '0' ? '新文件' : `修改前 ${m[1]}${m[2] && m[2] !== '1' ? `,${m[2]}` : ''} 行 → 修改后 ${m[3]}${m[4] && m[4] !== '1' ? `,${m[4]}` : ''} 行`}${m[5] ? ` · ${esc(m[5])}` : ''}`
          : esc(r.text);
        return `<tr class="ss-hunk"><td colspan="4">${label}</td></tr>`;
      }
      if (r.kind === 'ctx')
        return `<tr><td class="ss-num">${r.ln}</td><td class="ss-txt">${esc(r.text) || '&nbsp;'}</td><td class="ss-num">${r.rn}</td><td class="ss-txt">${esc(r.text) || '&nbsp;'}</td></tr>`;
      // 修改行:做 word-level diff
      const [lh, rh] = r.cls === 'ss-mod' ? wordDiff(r.lt, r.rt) : [esc(r.lt), esc(r.rt)];
      return `<tr class="${r.cls}"><td class="ss-num">${r.ln ?? ''}</td><td class="ss-txt">${lh || '&nbsp;'}</td><td class="ss-num">${r.rn ?? ''}</td><td class="ss-txt">${rh || '&nbsp;'}</td></tr>`;
    })
    .join('');
  return `<div class="git-ss-wrap"><table class="git-ss"><thead><tr><th class="ss-num"></th><th>${esc(tr('git.before'))}</th><th class="ss-num"></th><th>${esc(tr('git.after'))}</th></tr></thead><tbody>${body}</tbody></table></div>`;
}


// 渲染令牌:每次 renderMain 递增,rAF 回调检查 token 是否匹配,
// 不匹配说明已经切走了,直接中止 — 避免旧频道的 fillBatch rAF 链泄漏内存。
// Render token: incremented per renderMain; rAF callbacks check it to bail early
// when the user has already switched to another conversation.
let renderToken = 0;

// ── Turns 懒加载 + LRU ──
// 启动只载 head(turnCount/firstPrompt),切频道时按需拉 turns。
// 内存里最多保 8 个频道的 turns(近者优先),超载置回 head 模式,GC 可回收。
// Running 频道永不淘汰(流式事件还在往 turns 里写)。
const TURNS_LRU_MAX = 8;
const turnsLru: string[] = []; // 最近使用的 convId,尾部 = 最新

function touchTurnsLru(convId: string): void {
  const i = turnsLru.indexOf(convId);
  if (i >= 0) turnsLru.splice(i, 1);
  turnsLru.push(convId);
  // 淘汰:最久未用且非 running 的频道 → 置回 head 模式(主进程侧数据不动,只清 renderer 副本)
  while (turnsLru.length > TURNS_LRU_MAX) {
    const evict = turnsLru.shift();
    if (!evict || evict === selectedId) continue;
    const ec = convs.get(evict);
    if (!ec || ec.turnsLoaded !== true) continue;
    if (ec.status === 'running') { touchTurnsLru(evict); continue; } // running 不淘汰,重新排队
    ec.turns = [];
    ec.turnsLoaded = false;
  }
}

// 异步拉 turns;期间先渲染空态/骨架,到了再全量渲染。带 renderToken 防串台。
async function ensureTurnsLoaded(conv: Conversation, token: number): Promise<boolean> {
  if (conv.turnsLoaded !== false) return true; // 已加载(含 undefined 旧路径)
  const id = conv.id;
  try {
    const turns = await api.getTurns(id);
    if (token !== renderToken || selectedId !== id) return false; // 已切走,丢弃
    if (convs.get(id) !== conv) return false; // 对象已被替换
    conv.turns = turns;
    conv.turnsLoaded = true;
    touchTurnsLru(id);
    return true;
  } catch {
    return false; // 拉取失败:保持 head 态,显示空列表(不崩)
  }
}

// 冻结期去重签名:最后一条 turn 的内容指纹。取消后 done/error/tool 残留事件可能连发,
// 每次全量替换都会重挂 viz iframe / 重解码图片 → 高度回流,表现为界面持续抖动。
// 内容没变就什么都不做。
// C 修复(2026-11-27):签名拼进会话 id —— frozenSig 是模块级变量,冻结期切会话时
// 若新会话末 turn 指纹恰好相同(常见:同为空 turn),会误判"没变"跳过终态渲染;
// id 入签后跨会话必然不同,天然失效。Session id is part of the fingerprint:
// switching conversations during a freeze can no longer alias the stale signature.
function frozenTurnSig(conv: Conversation, idx: number): string {
  const t = conv.turns[idx];
  if (!t) return '';
  const ans = typeof t.answer === 'string' ? t.answer : '';
  const steps = ((t.steps ?? []) as Array<{ name?: string; result?: string; outcome?: string }>)
    .map((s) => `${s.name ?? ''}:${s.outcome ?? ''}:${(s.result ?? '').length}`)
    .join(',');
  return `${conv.id}|${idx}|${t.done ? 1 : 0}|${t.error ? 1 : 0}|${conv.status}|${ans.length}|${ans.slice(-16)}|${steps}`;
}

function renderMain() {
  renderToken++;
  const token = renderToken;  const conv = selectedId ? convs.get(selectedId) : undefined;
  // 切频道时清理流式 buffer + artifact 定时器,避免残留旧频道的文本/误触发 / Clear buffers on switch
  resetStreamRender();
  if (artifactDebounce) { clearTimeout(artifactDebounce); artifactDebounce = null; }
  // 切换会话时重置未读计数 / Reset unread count when switching conversations
  if (unreadCount > 0) { unreadCount = 0; updateBadge(); }
  renderHead(conv);
  const turns = document.getElementById('turns')!;
  // 冻结中(用户刚取消):完全不重建 turns DOM —— 任何 DOM 重建 + scrollTop 恢复
  // 在 content-visibility 占位高度下都有误差,唯一可靠的方案是不碰 DOM。
  // 只更新头部状态(按钮/状态点),冻结解除时(user wheel/send/switch)再全量渲染。
  // Frozen (user just cancelled): do NOT rebuild the turns DOM at all.
  // Any rebuild + scroll restore has residual error under content-visibility
  // placeholder heights. Only the header updates; full render resumes on unfreeze.
  if (scrollFrozen && conv && conv.turnsLoaded !== false && turns.children.length) {
    // 冻结期不重建列表、不动 scrollTop —— 但终态必须可见(否则"点取消没反应"):
    // 只就地重渲最后一个 turn(取消标记/最终 markdown/error),上方 offset 不变,
    // 高度变化只发生在视口下方 → 视口零跳动。
    // Frozen: never rebuild the list or touch scrollTop — but the terminal
    // state MUST become visible (otherwise cancel feels dead). Replace only
    // the last turn element in place; content above is untouched → no jump.
    const lastEl = turns.lastElementChild as HTMLElement | null;
    if (lastEl && lastEl.dataset.idx != null && conv.turns.length) {
      const idx = Number(lastEl.dataset.idx);
      const sig = frozenTurnSig(conv, idx);
      if (conv.turns[idx] && sig !== frozenSig) {
        turns.replaceChild(renderTurn(conv, idx), lastEl);
        frozenSig = sig;
      }
    }
    scrollAnchorTurnIdx = null; // 锚点不许跨冻结残留,否则解冻后 renderMain 拉回旧位置
    return;
  }
  frozenSig = null; // 解冻/正常渲染:签名作废,下次冻结重新计算
  // 离屏构建再一次性挂载,避免 innerHTML='' 后到新 DOM 创建之间的空白帧(闪屏)。
  // Build off-screen then attach in one pass — avoids a blank frame between clearing and repopulating.
  if (!conv) {
    // 引导性空态(首启第一屏):图标 + 标题 + 副题 + 行动入口。
    // 未配置模型时突出「配置模型」——这是新用户唯一挡路的步骤,其余引导都是空谈。
    // 注意:lastSettingsSnapshot 异步拉取,首帧可能未就绪 → 仅在确知无 key 时显示配置入口,宁缺勿错。
    const s = lastSettingsSnapshot;
    const noKey = !!s && !s.apiKey && !(s.modelProfiles && s.modelProfiles.length > 0);
    const d = empty(tr('empty.noConv'), noKey ? tr('empty.noKeySub') : tr('empty.noConvSub'), ICON.bolt);
    const acts = document.createElement('div');
    acts.className = 'empty-actions';
    const mk = (label: string, fn: () => void): HTMLElement => {
      const b = document.createElement('button');
      b.className = 'ghost empty-cta';
      b.textContent = label;
      b.onclick = fn;
      return b;
    };
    acts.appendChild(mk('＋ ' + tr('sidebar.newSession'), () => document.getElementById('btn-new')?.click()));
    if (noKey) acts.appendChild(mk(tr('empty.cfgModel'), () => showSettings()));
    d.appendChild(acts);
    // 首启也展示示例任务 chip(与空会话态同款):新用户未建会话就能一眼看到能干嘛。
    // 点击 = 新建会话 + 填入 composer,省掉"先点新会话再想问什么"的空窗。
    const chips = document.createElement('div');
    chips.className = 'empty-chips';
    for (const key of ['empty.ex1', 'empty.ex2', 'empty.ex3']) {
      const chip = document.createElement('button');
      chip.className = 'ghost empty-chip';
      chip.textContent = tr(key);
      chip.onclick = () => {
        document.getElementById('btn-new')?.click();
        // 新会话创建是异步 IPC;轮询等 selectedId 落到新会话后填入
        let n = 0;
        const fill = () => {
          const c = document.getElementById('composer') as HTMLTextAreaElement | null;
          if (selectedId && convs.get(selectedId)?.turns.length === 0 && c) {
            c.value = tr(key); autosize(c); c.focus(); return;
          }
          if (++n < 40) setTimeout(fill, 50);
        };
        fill();
      };
      chips.appendChild(chip);
    }
    d.appendChild(chips);
    turns.replaceChildren(d);
    return;
  }
  // 懒加载:head 模式(未拉 turns)先挂载加载态,异步拉到后再渲染。
  // 注意不许 scrollDownForce:那会把 pin 模式砸成 follow,
  // 真正的视口恢复等 turns 到齐后的 renderMain 再做。
  // Lazy: head-mode convs show a loading state until turns arrive.
  // NO scrollDownForce here — it would clobber a pending pin restore.
  if (conv.turnsLoaded === false) {
    turns.replaceChildren(buildTurnsSkeleton());
    void ensureTurnsLoaded(conv, token).then((ok) => { if (ok && token === renderToken) renderMain(); });
    return;
  }
  // 空会话:占位符不满一屏,无需滚动,也不许碰模式状态。
  // Empty conv: placeholder fits the viewport — no scrolling, no mode changes.
  if (!conv.turns.length) {
    const emptyEl = empty(tr('empty.noTurns'), tr('empty.noTurnsSub'), ICON.bolt);
    // 快捷开始:可点击的示例任务,点击填入 composer(新用户第一分钟知道能干嘛)
    const chips = document.createElement('div');
    chips.className = 'empty-chips';
    for (const key of ['empty.ex1', 'empty.ex2', 'empty.ex3']) {
      const chip = document.createElement('button');
      chip.className = 'ghost empty-chip';
      chip.textContent = tr(key);
      chip.onclick = () => {
        const c = document.getElementById('composer') as HTMLTextAreaElement;
        c.value = tr(key);
        autosize(c);
        c.focus();
      };
      chips.appendChild(chip);
    }
    emptyEl.appendChild(chips);
    turns.replaceChildren(emptyEl);
    return;
  }
  // 分批渲染:长对话一次全量渲染会卡死主线程(几百轮 Markdown + DOM 节点),
  // 表现就是「切频道后空白几百 ms 到几秒」。先挂最近 30 个 turn 让用户看到内容,
  // 剩余的用 idle 回调增量挂上去,边滚边补。
  // Batch render: full re-render of 200+ turns blocks main thread for hundreds of ms.
  // Mount the last 30 turns first (fast path), then fill earlier turns via idle callback.
  const total = conv.turns.length;
  const FIRST_BATCH = 30;
  const startIdx = Math.max(0, total - FIRST_BATCH);
  const frag = document.createDocumentFragment();
  for (let i = startIdx; i < total; i++) frag.appendChild(renderTurn(conv, i));
  // 全量重建视口恢复(单一决策点,三态互斥,消费即清零):
  //   pin   = 切会话带回的记忆位置 → 挂载后直接设 scrollTop 一次
  //   hold  = 看历史/已取消 → 挂载前抓锚点,挂载后按 turn 锚点复原位
  //   follow = 跟随底部 → 挂载后贴底
  //   pin/hold 分支提前 return(follow 之外的路径不走 idle 补全启动)。
  // Full rebuild viewport restore — one decision point, mutually exclusive,
  // each mode consumes and clears its state (no residue across renders).
  if (viewMode === 'hold' || !userAtBottom) {
    // hold 或不在底部:重建前用当前 DOM 抓锚点(没有新鲜锚点时)。
    // done 后 main 还会广播 conversation-update 触发第二次 renderMain,
    // 每次重建都要重新捕获,不能依赖上一次的锚点残留。
    if (scrollAnchorTurnIdx == null) captureScrollAnchor();
    turns.replaceChildren(frag);
    applyScrollAnchor();
  } else {
    turns.replaceChildren(frag);
    scrollDownForce();
  }
  // 剩余 turn 用 idle 回调增量补(头插)。只在 follow(底部跟随)或 pin 中部恢复时启动。
  // 用户在看历史(hold)时绝不 prepend —— 头插会把视口顶飞。
  // Idle-fill earlier turns in the background (prepended to the top).
  // Only when following the bottom or restored mid-list; never while reading history.
  const restoredMid = scrollRestoredMid;
  scrollRestoredMid = false;
  if (startIdx > 0 && (userAtBottom || restoredMid)) {
    startIdleFill(turns, conv, token, startIdx);
  }
  // 切会话后,文件 tab 若已挂,跟着换 cwd(切到当前会话的 cwd)。
  if (!document.getElementById('chat-files-pane')!.hidden) filesController?.setCwd(conv.cwd);
  // git tab:cwd 变了就重抓 snapshot(切会话是最常见的触发)。
  if (activeTab === 'git' && conv.cwd !== gitState.lastCwd) void refreshGit(conv.cwd);
  // rules tab:cwd 变了就重载 KINET.md。
  if (activeTab === 'rules' && conv.cwd !== rulesCwd) void loadRules(conv.cwd);
  // team tab:切会话时重新加载 team 列表。
  if (activeTab === 'team') void refreshTeamPane();
  // 切会话时重新检测当前 turn 是否有 artifact,更新预览面板状态
  const lastTurn = conv.turns[conv.turns.length - 1];
  const artifactHtml = lastTurn ? detectArtifact(lastTurn.answer) : null;
  const tabPreview = document.getElementById('tab-preview');
  artifactViewIdx = -1; // 切会话回到「最新版本」语义
  if (artifactHtml) {
    if (tabPreview) tabPreview.classList.add('has-artifact');
    updatePreview(artifactHtml);
    renderArtifactVersions(conv);
  } else {
    // 最后一轮无产物 ≠ 会话无产物:重启/翻历史会话时 lastTurn 常是纯文字,
    // 但早期 turn 可能留有 artifact 版本 → 扫全量,有则亮 tab 并自动看最新版本。
    const versions = collectArtifacts(conv);
    if (versions.length) {
      if (tabPreview) tabPreview.classList.add('has-artifact');
      artifactViewIdx = -1;
      updatePreview(versions[versions.length - 1].html);
      renderArtifactVersions(conv);
    } else {
      if (tabPreview) tabPreview.classList.remove('has-artifact');
      currentArtifactHtml = null;
      if (activeTab === 'preview') showPreviewEmpty();
    }
  }
  // 会话内搜索激活 → DOM 重建后重挂高亮(切会话/done 重渲染都会清掉 mark)
  if (chatSearch.q && !chatSearchBar().hidden) chatSearchApply();
}

/** 历史补全链:头插早期 turn,double-rAF 分帧,prepend 后补偿 scrollTop。
 *  renderToken 不匹配(用户已切走)立即中止,防旧频道闭包驻留。 */
function startIdleFill(turns: HTMLElement, conv: Conversation, token: number, fromIdx: number): void {
  const fillBatch = 20;
  let cursor = fromIdx;
  let fillScheduled = false;
  const fillBatch_run = () => {
    if (token !== renderToken) { fillScheduled = false; return; }
    fillScheduled = false;
    if (cursor <= 0) return;
    const end = cursor;
    const begin = Math.max(0, end - fillBatch);
    const frag2 = document.createDocumentFragment();
    const wasAtBottom = viewMode === 'follow' && !scrollFrozen;
    const beforeTop = turns.scrollTop;
    const beforeHeight = turns.scrollHeight;
    for (let i = begin; i < end; i++) frag2.appendChild(renderTurn(conv, i));
    turns.prepend(frag2);
    if (wasAtBottom) {
      // 在底部跟随:头插后直接贴底。不能用"高度增量补偿"——content-visibility
      // 占位高度≠真实渲染高度,逐批补偿会漂移,最终停在离底部一截的位置
      // (表现为:切频道后滚动条没到底部)。
      // / At bottom: snap to bottom after prepend. Height-delta compensation
      // drifts because placeholder heights differ from real rendered heights.
      setProgScrollTop(turns, clampedBottom(turns));
    } else {
      const afterHeight = turns.scrollHeight;
      setProgScrollTop(turns, beforeTop + (afterHeight - beforeHeight));
    }
    cursor = begin;
    if (cursor > 0) {
      fillScheduled = true;
      requestAnimationFrame(() => requestAnimationFrame(fillBatch_run));
    } else if (wasAtBottom) {
      // 全部补完后再贴一次底兜底(最后一批异步渲染仍可能漂移)。
      // / Final re-snap after all batches settle.
      requestAnimationFrame(() => {
        if (token === renderToken && viewMode === 'follow' && !scrollFrozen) {
          setProgScrollTop(turns, clampedBottom(turns));
        }
      });
    }
  };
  fillScheduled = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (fillScheduled) fillBatch_run();
  }));
}

// 运行计时格式化:<1h 显示 mm:ss,≥1h 显示 h:mm:ss。
// Elapsed-time formatter: mm:ss under an hour, h:mm:ss beyond.
function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
}
// 每秒 ticker:存在 running 会话时逐秒刷新 header 计时(只碰 stat 节点,不重跑整个 renderHead,
// 避免高频重写 sendBtn/选择器等引发闪烁)。无 running 会话时 ticker 空转一次即停表。
// Per-second ticker: refresh only the head stat while a conversation is running; idle-stops otherwise.
let elapsedTicker: ReturnType<typeof setInterval> | null = null;
function ensureElapsedTicker(): void {
  if (elapsedTicker) return;
  elapsedTicker = setInterval(() => {
    const anyRunning = [...convs.values()].some((c) => c.status === 'running');
    if (!anyRunning) {
      const self = elapsedTicker as unknown as number;
      elapsedTicker = null;
      clearInterval(self);
      // 停表时把计时从 stat 里刷掉(最后一次 status 变化事件可能早于 ticker 停止)。
      const conv = convs.get(selectedId ?? '');
      if (conv) renderHead(conv);
      return;
    }
    const conv = convs.get(selectedId ?? '');
    if (conv && conv.status === 'running') {
      // 流式状态条的 token/耗时随秒刷(只改 .ss-meta 文本,不重建 DOM)
      const meta = document.querySelector('.streaming-status .ss-meta');
      if (meta) meta.textContent = streamMetaText(conv);
      const last = conv.turns[conv.turns.length - 1];
      // 任务中心浮层开着 → 每秒刷新(耗时/成本/状态)
      const rpop = document.getElementById('running-pop');
      if (rpop && !rpop.hidden) renderRunningPop();
      // 上下文占用实时化:每秒拉一次估算(轻 IPC),运行中也能看到离窗口多远(修前只在 done 回填)。
      const isDirectFam = conv.engine === 'direct' || conv.engine === 'directV2' || conv.engine === 'directV3' || conv.engine === 'directV4' || conv.engine === 'directV5';
      if (isDirectFam && selectedId) {
        void api.estContextTokens(selectedId).then((r) => {
          conv.ctxTokens = r.tokens;
          conv.ctxMax = r.modelMax;
          conv.ctxPct = r.pct;
        }).catch(() => { /* 轻量估算失败不阻塞 ticker */ });
      }
      if (last?.ts) {
        const stat = document.getElementById('head-stat');
        if (stat) {
          const parts: string[] = [];
          if (conv.tokens) parts.push(tokSplitLabel(conv.tokensIn ?? 0, conv.tokensOut ?? 0, conv.tokens));
          if (conv.cost) parts.push(`$${conv.cost.toFixed(4)}`);
          if (conv.ctxTokens) parts.push(ctxGaugeText(conv));
          parts.push(`⏱ ${fmtElapsed(Date.now() - last.ts)}`);
          stat.textContent = parts.join(' · ');
          applyGaugeColor(stat, conv.ctxPct ?? 0);
        }
      }
      // 上下文满劝导 banner:≥90% 且未在跑时,头部提示「归纳开新对话」(WorkBuddy 式)。
      // 每会话只弹一次(弹过记 ctxAdvised);点 × 关闭。文案进 #ctx-banner-text。
      const banner = document.getElementById('ctx-banner');
      if (banner) {
        const shouldShow = (conv.ctxPct ?? 0) >= 90 && conv.status !== 'running' && conv.ctxAdvised !== true;
        if (shouldShow) {
          const txt = document.getElementById('ctx-banner-text');
          if (txt) txt.textContent = tr('ctx.suggestNew', { pct: Math.round(conv.ctxPct ?? 0) });
          banner.hidden = false;
          conv.ctxAdvised = true;
        }
      }
    }
  }, 1000);
}

// 上下文 gauge 文案:✍ 3.2K / 1M · 0.3%(超 10% 才显示百分比,避免永远 0.x% 噪声)
function ctxGaugeText(conv: Conversation): string {
  const tok = fmtTok(conv.ctxTokens!);
  const max = conv.ctxMax ? ` / ${(conv.ctxMax / 1_000_000).toFixed(conv.ctxMax >= 1_000_000 ? 0 : 1).replace(/\.0$/, '')}M` : '';
  const pct = conv.ctxPct != null && conv.ctxPct >= 10 ? ` · ${conv.ctxPct}%` : '';
  return `✍ ${tok}${max}${pct}`;
}
// gauge 阈值着色:≥70% 琥珀,≥90% 红(stat 元素级 class,低频切换不闪)
function applyGaugeColor(el: HTMLElement, pct: number): void {
  el.classList.toggle('stat-warn', pct >= 70 && pct < 90);
  el.classList.toggle('stat-danger', pct >= 90);
}

// renderHead 上次渲染的会话 id:余额气泡只在会话真正切换时才收起(见 renderHead 内注释)。
// Last conv id seen by renderHead — the balance popover closes only on a real switch.
let headLastConvId: string | null | undefined; // undefined = 初始,首次 renderHead 视为切换

function renderHead(conv: Conversation | undefined) {
  renderQueue(); // 队列 chip 行跟随所选会话(签名缓存,高频调用零重建)
  renderCompactWarn(conv); // P2-1: 压缩失败常驻提示
  const dot = document.getElementById('head-dot')!;
  const title = document.getElementById('head-title')!;
  const cwd = document.getElementById('cwd-input') as HTMLInputElement;
  const model = document.getElementById('model-input') as HTMLInputElement;
  const eng = document.getElementById('engine-select') as HTMLSelectElement;
  const stat = document.getElementById('head-stat')!;
  const status = document.getElementById('head-status')!;
  const sendBtn = document.getElementById('btn-send')!;
  if (!conv) {
    dot.className = 'dot ready';
    title.textContent = PRODUCT;
    cwd.value = '';
    syncHeadPills();
    model.value = '';
    model.style.display = 'none';
    const sm0 = document.getElementById('submodel-input') as HTMLInputElement | null;
    if (sm0) sm0.value = '';
    const cs0 = document.getElementById('ctx-mode-select');
    if (cs0) cs0.classList.add('js-hidden');
    const pb0 = document.getElementById('btn-persona');
    if (pb0) pb0.style.display = 'none';
    eng.value = 'direct';
    stat.textContent = '';
    status.textContent = '';
    sendBtn.classList.remove('stop', 'loading');
    sendBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
    return;
  }
  const last = conv.turns[conv.turns.length - 1];
  const cls = dotState(conv, selectedId ?? undefined);
  dot.className = `dot ${cls}`;
  title.textContent = conv.customTitle || conv.firstPrompt?.slice(0, 60) || conv.turns[0]?.prompt?.slice(0, 60) || tr('head.newConv');
  // P1-4:自动标题建议 chip(采纳/忽略;不直接覆盖标题)
  if (conv.suggestedTitle && !conv.customTitle) {
    const chip = document.createElement('button');
    chip.className = 'title-suggest';
    chip.textContent = tr('title.suggest', { title: conv.suggestedTitle });
    chip.title = tr('title.suggestHint');
    chip.onclick = (e) => { e.stopPropagation(); void api.acceptSuggestedTitle(conv.id).then(() => renderHead(conv)); };
    const no = document.createElement('button');
    no.className = 'title-suggest-x';
    no.textContent = '✕';
    no.title = tr('title.dismiss');
    no.onclick = (e) => { e.stopPropagation(); void api.dismissSuggestedTitle(conv.id).then(() => renderHead(conv)); };
    title.append(chip, no);
  }
  if (document.activeElement !== cwd) cwd.value = conv.cwd;
  syncHeadPills();
  // 配置档下拉:Direct 家族引擎(direct + directV2)+ 有配置档时显示
  const profileSel = document.getElementById('profile-select') as HTMLSelectElement | null;
  const hasProfiles = !!(profileSel && profileSel.options.length > 1);
  const isDirectFam = conv.engine === 'direct' || conv.engine === 'directV2' || conv.engine === 'directV3' || conv.engine === 'directV4' || conv.engine === 'directV5';
  if (profileSel) {
    profileSel.value = conv.profileId || '';
    profileSel.classList.toggle('js-hidden', !(isDirectFam && hasProfiles));
  }
  // 余额按钮:跟随配置档选择器的显隐(有配置档可选 = 余额有意义)
  const balBtn = document.getElementById('btn-balance') as HTMLButtonElement | null;
  if (balBtn) balBtn.hidden = !(isDirectFam && hasProfiles);
  const balPop = document.getElementById('balance-pop');
  // 气泡只在「真正切会话/新建」时关:renderHead 在运行中被 status/token/tool 事件高频调,
  // 之前无条件 hidden=true 会把用户刚点开的余额气泡秒关(表现:结果框一闪而过)。
  // / Close the balance popover only on a real conversation switch: renderHead runs on
  // every streaming event, the unconditional hide made the popover flash away mid-run.
  if (balPop && (conv?.id ?? null) !== headLastConvId) balPop.hidden = true;
  headLastConvId = conv?.id ?? null;
  // Model picker only matters for Direct family (CLI engines use their own models)
  model.style.display = (isDirectFam && !hasProfiles) ? '' : 'none';
  if (document.activeElement !== model) model.value = conv.model;
  // Sub-agent model picker — visibility controlled by CSS !important
  const subModelEl = document.getElementById('submodel-input') as HTMLInputElement | null;
  if (subModelEl) {
    if (document.activeElement !== subModelEl) subModelEl.value = conv.subAgentModel ?? '';
  }
  syncEngineSelect(conv);
  const parts: string[] = [];
  if (conv.tokens) parts.push(tokSplitLabel(conv.tokensIn ?? 0, conv.tokensOut ?? 0, conv.tokens));
  if (conv.cost) parts.push(`$${conv.cost.toFixed(4)}`);
  // 上下文占用估算(v3.6.3:带窗口与百分比,运行中由 ticker 实时刷新;悬停看含义)
  if (conv.ctxTokens) {
    parts.push(ctxGaugeText(conv));
    stat.title = tr('head.ctxTokens');
    applyGaugeColor(stat, conv.ctxPct ?? 0);
  } else {
    stat.classList.remove('stat-warn', 'stat-danger');
  }
  // 运行计时:running 且当前轮有起始 ts → 追加 ⏱ mm:ss/t(hh:mm:ss)。ticker 每秒只刷 stat。
  // Execution timer: while running, append elapsed time of the current turn to the head stat.
  if (conv.status === 'running' && last && last.ts) {
    parts.push(`⏱ ${fmtElapsed(Date.now() - last.ts)}`);
  }
  stat.textContent = parts.join(' · ');
  status.textContent = conv.status === 'running' && conv.statusNote ? conv.statusNote : '';
  // 发送按钮:运行中显示停止图标,否则发送图标。
  // ⚠️ 只在状态真正变化时才写 innerHTML —— renderHead 每次 status 事件都会跑,
  // 高频重写 SVG 会销毁重建 DOM,按钮/图标视觉上"一直闪"。
  // Only touch DOM when the state actually changed — status events run this
  // at high frequency and rewriting the SVG each time causes visible flicker.
  sendBtn.classList.toggle('stop', conv.status === 'running');
  const wantStop = conv.status === 'running';
  if (sendBtn.dataset.stopIcon !== String(wantStop)) {
    sendBtn.dataset.stopIcon = String(wantStop);
    sendBtn.innerHTML = wantStop
      ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>'
      : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
  }
  // 运行中 placeholder:提示"⌘Enter 打断"(Direct 原地注入;CLI 引擎 kill+resume 软打断);空闲回到普通文案。
  // 跟 sendBtn 同一状态变量,避免高频重写;非 Direct 系显示通用排队提示(打断不可用)。
  const composerEl = document.getElementById('composer') as HTMLTextAreaElement | null;
  if (composerEl) {
    const phKey = wantStop
      ? (isDirectFam ? 'queue.steerHint' : (conv.engineSessionId ? 'queue.steerHint' : 'queue.steerHintCli'))
      : 'composer.placeholder';
    const ph = tr(phKey, { product: PRODUCT });
    if (composerEl.placeholder !== ph && document.activeElement !== composerEl) composerEl.placeholder = ph;
  }
  // 会话目标条:有 goal 时显示;goal loop 运行中加 pulse 动画
  const goalBar = document.getElementById('goal-bar');
  const goalText = document.getElementById('goal-text');
  if (goalBar && goalText) {
    if (conv.goal) {
      goalText.textContent = conv.goal;
      goalBar.classList.remove('js-hidden');
      goalBar.classList.toggle('goal-active', conv.status === 'running');
    } else {
      goalBar.classList.add('js-hidden');
      goalBar.classList.remove('goal-active');
    }
  }
  // 上下文模式选择器:同步当前值 + hifi 高亮 + 仅 Direct 引擎显示。
  const ctxSel = document.getElementById('ctx-mode-select') as HTMLSelectElement | null;
  if (ctxSel) {
    ctxSel.value = conv.contextMode || 'standard';
    ctxSel.classList.toggle('hifi', ctxSel.value === 'hifi');
    ctxSel.style.display = isDirectFam ? '' : 'none';
  }
  // 替身画像 toggle:同步高亮状态。personaEnabled !== false = 开(默认)。
  // btn-persona 已隐藏(proxy),同步 cm-persona(composer-more 菜单项)状态。
  const personaBtn = document.getElementById('btn-persona');
  const cmPersona = document.getElementById('cm-persona');
  if (personaBtn) {
    const enabled = conv.personaEnabled !== false;
    personaBtn.classList.toggle('active', enabled);
    // 保持 proxy 按钮隐藏 — 不覆盖 inline display:none。
    if (cmPersona) cmPersona.classList.toggle('active', enabled);
  }
  // 跨项目记忆 toggle:同步高亮。=== true = 开(默认关)。
  const cmXpmem = document.getElementById('cm-xpmem');
  if (cmXpmem) cmXpmem.classList.toggle('active', conv.crossProjectMemory === true);
  // Ralph 循环 toggle:同步高亮。=== true = 开(默认关)。
  const cmRalph = document.getElementById('cm-ralph');
  if (cmRalph) cmRalph.classList.toggle('active', conv.loopRalph === true);
}

// Rebuild the engine dropdown from the toggle. Direct is always present; Claude/Codex only when
// enabled. If the active conversation is already on a CLI engine while disabled, keep showing it
// (read-only-ish) so the value isn't blanked — switching away is still allowed, back is not.
// 插件引擎下拉注入:pluginList 返回的 engine 贡献点 → plugin:<name> 选项。
// Plugin engines → plugin:<name> options. Empty until the async list resolves (boot).
let pluginEngineIds: EngineKind[] = [];

// 内置引擎插件 manifest name → 内置引擎 id(claudeCode/codex 保持老 id,老会话不迁移)。
// Builtin engine plugins keep their legacy engine ids — no conversation migration needed.
const BUILTIN_ENGINE_PLUGINS: Record<string, EngineKind> = { 'claude-code': 'claudeCode', 'codex': 'codex', 'legis-engine': 'directV4', 'phylum-engine': 'directV5' };

function engineIdOf(name: string): EngineKind {
  return BUILTIN_ENGINE_PLUGINS[name] ?? (`plugin:${name}` as EngineKind);
}

function syncEngineSelect(conv: Conversation | undefined) {
  const sel = document.getElementById('engine-select') as HTMLSelectElement;
  const current = conv?.engine ?? 'direct';
  // Direct 家族永远可用;claudeCode/codex/deepseek-harness 等引擎类插件由各自插件开关控制
  // (pluginEngineIds 同时包含内置映射(claude-code→claudeCode 等)和 plugin:<name>)。
  const want: EngineKind[] = ['direct', 'directV2', 'directV3', 'directV4', 'directV5', ...pluginEngineIds];
  if (!want.includes(current)) want.push(current);
  const have = [...sel.options].map((o) => o.value);
  const same = have.length === want.length && have.every((v, i) => v === want[i]);
  if (!same) {
    sel.innerHTML = want.map((e) => `<option value="${e}">${esc(engineLabel(lang, e))}</option>`).join('');
  }
  if (document.activeElement !== sel) sel.value = current;
  syncHeadPills();
}

/** 标题行胶囊同步:引擎 pill(短名+色点)与 cwd pill(目录名+完整路径 title)。
 *  hidden 的 #engine-select / #cwd-input 仍是数据源,胶囊只是它们的展示层。 */
function syncHeadPills(): void {
  const sel = document.getElementById('engine-select') as HTMLSelectElement | null;
  const pill = document.getElementById('engine-pill');
  if (sel && pill) {
    const eng = sel.value as EngineKind;
    const opt = sel.selectedOptions[0];
    const short = (opt?.textContent || eng).replace(/\\s*\\(.*?\\)\\s*/g, '').trim();
    pill.dataset.engine = eng;
    const txt = pill.querySelector<HTMLElement>('.ch-pill-text');
    if (txt) txt.textContent = short || eng;
  }
  const cwdEl = document.getElementById('cwd-input') as HTMLInputElement | null;
  const cwdPill = document.getElementById('cwd-pill');
  const cwdName = document.getElementById('cwd-pill-name');
  if (cwdEl && cwdPill && cwdName) {
    const full = cwdEl.value.trim();
    const base = full ? full.replace(/[\\\\/]+$/, '').split(/[\\\\/]/).pop() || full : '';
    cwdName.textContent = base || '—';
    cwdPill.title = full;
    cwdPill.classList.toggle('is-empty', !full);
  }
}

/** 引擎 pill 点击:弹出隐藏的原生 select(键盘可达:Enter/Space/↓ 同样触发) */
function initHeadPills(): void {
  const sel = document.getElementById('engine-select') as HTMLSelectElement | null;
  const pill = document.getElementById('engine-pill');
  if (!sel || !pill) return;
  const open = () => {
    // showPicker 只对可见元素有效:先临时解除 hidden(hidden 时必 throw,见下方回退注释)。
    sel.hidden = false;
    try { sel.showPicker(); return; } catch { /* 非安全上下文/旧 Chromium:回退到展开 select */ }
    // 回退展开:必须移除 hidden 属性 —— 全局 [hidden]{display:none!important} 优先级高于内联 style,
    // 只改 display 的话 select 永远不可见(2026-12-31 引擎切换死路根因)。
    sel.style.display = 'inline-block';
    sel.size = Math.min(Math.max(sel.options.length, 2), 8);
    sel.focus();
    const close = () => { sel.style.display = ''; sel.hidden = true; sel.size = 1; sel.removeEventListener('blur', close); sel.removeEventListener('change', close); syncHeadPills(); };
    sel.addEventListener('blur', close);
    sel.addEventListener('change', close);
  };
  pill.addEventListener('click', open);
  pill.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); open(); }
  });
  // cwd pill 点击 → 聚焦隐藏 input 并切到"编辑态":显示 input,Enter/blur 退出
  const cwdEl = document.getElementById('cwd-input') as HTMLInputElement | null;
  const cwdPill = document.getElementById('cwd-pill');
  if (cwdEl && cwdPill) {
    const edit = () => {
      cwdEl.hidden = false;
      cwdPill.classList.add('is-editing');
      cwdEl.focus();
      cwdEl.select();
      const done = () => { cwdEl.hidden = true; cwdPill.classList.remove('is-editing'); cwdEl.removeEventListener('blur', done); cwdEl.removeEventListener('keydown', onKey); syncHeadPills(); };
      const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter') { cwdEl.dispatchEvent(new Event('change')); cwdEl.blur(); } else if (e.key === 'Escape') { cwdEl.value = (selectedId && convs.get(selectedId)?.cwd) || ''; done(); } };
      cwdEl.addEventListener('blur', done);
      cwdEl.addEventListener('keydown', onKey);
    };
    cwdPill.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('.ch-cwd-pick')) return; edit(); });
    cwdPill.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !(document.activeElement instanceof HTMLButtonElement)) { e.preventDefault(); edit(); } });
  }
}

const expandedTurns = new Set<string>(); // 折叠的旧 turn 被点开后记住(会话期内有效)

function renderTurn(conv: Conversation, i: number): HTMLElement {
  const t = conv.turns[i];
  const isLast = i === conv.turns.length - 1;
  const streaming = isLast && conv.status === 'running' && !t.done;
  const wrap = document.createElement('div');
  wrap.className = 'turn' + (streaming ? ' streaming' : '');
  wrap.dataset.idx = String(i); // 滚动锚点:done/error 重渲染后按 turn 定位恢复视口 / scroll anchor for re-renders
  // ── 日期分隔:首轮或与上一轮不同天 → turn 顶部插入日期锚点。
  // 放在 turn 元素内部而非 #turns 顶层:冻结分支按 lastElementChild.dataset.idx 找最后一个
  // turn,顶层混入分隔节点会破坏该逻辑。──
  const prevT = i > 0 ? conv.turns[i - 1] : undefined;
  if (i === 0 || (prevT && !sameDay(prevT.ts, t.ts))) {
    const dsep = document.createElement('div');
    dsep.className = 'turn-day-sep';
    dsep.textContent = dayLabel(t.ts);
    wrap.appendChild(dsep);
  }
  // ── 旧回合智能折叠:非最近 3 轮、无错误、未被点开 → 单行摘要(点击展开)──
  // 长会话往上滚全是完整渲染的旧消息,视觉噪音太大;错误 turn 永远展开(需要被看见)。
  if (!isLast && !streaming && !t.error && !expandedTurns.has(t.id) && i < conv.turns.length - 3) {
    wrap.classList.add('turn-folded');
    const row = document.createElement('button');
    row.className = 'turn-fold';
    const promptClean = t.prompt.replace(/\x00IMAGES[\s\S]*?\x00/g, '').trimEnd();
    const snippet = promptClean.replace(/\s+/g, ' ').slice(0, 60);
    row.innerHTML = `<span class="fold-time">${new Date(t.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><span class="fold-text">${esc(snippet)}${promptClean.length > 60 ? '…' : ''}</span>` +
      (t.costUSD > 0 ? `<span class="fold-cost">$${t.costUSD < 0.01 ? t.costUSD.toFixed(4) : t.costUSD.toFixed(2)}</span>` : '') +
      `<span class="fold-status">${t.error ? SVGI_SET.xCircle() : SVGI_SET.checkCircle()}</span><span class="fold-arrow">▸</span>`;
    row.onclick = () => {
      expandedTurns.add(t.id);
      const fresh = renderTurn(conv, i);
      wrap.replaceWith(fresh);
    };
    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      showMenuAt([
        { label: tr('copy.text'), fn: () => void copyText(promptClean) },
        { label: tr('turn.fork'), fn: () => void forkFromTurn(conv.id, t.id) },
      ], ev.clientX, ev.clientY);
    });
    wrap.appendChild(row);
    return wrap;
  }
  // 展开后的旧回合可收起:折叠条件仍满足(非最近3轮/无错误)时,在 meta 行挂「收起」按钮
  // (单向门修复:此前 expandedTurns 只有 add 没有 delete,点开后永远展开)。
  const canFoldBack = !isLast && !streaming && !t.error && i < conv.turns.length - 3;
  // 日期分割线:与前一个 turn 不同天时,插入分割标记 / Date divider between turns on different days
  const prev = conv.turns[i - 1];
  if (prev) {
    const d1 = new Date(prev.ts), d2 = new Date(t.ts);
    if (d1.toDateString() !== d2.toDateString()) {
      const div = document.createElement('div');
      div.className = 'date-divider';
      div.innerHTML = `<span class="date-divider-line"></span><span class="date-divider-text">${fmtDateLabel(t.ts)}</span><span class="date-divider-line"></span>`;
      wrap.appendChild(div);
    }
  }

  // 用户消息:头像在右、气泡在左(行内靠右)
  const userMsg = document.createElement('div');
  userMsg.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  // 隐藏 \x00IMAGES...\x00 base64 块,只显示用户可见的文本
  // 用户气泡渲染 inline markdown(code/link/bold/del),保持 pre-wrap 换行
  const userText = t.prompt.replace(/\x00IMAGES[\s\S]*?\x00/g, '').trimEnd();
  bubble.innerHTML = inlineMd(userText);
  // 用户气泡悬浮操作:复制 + 编辑重发(载入输入框,不重写历史 — branch 已支持分叉)
  const uCopy = document.createElement('button');
  uCopy.className = 'ghost bubble-copy';
  uCopy.title = tr('copy.text');
  uCopy.innerHTML = ICON.copy;
  uCopy.onclick = (e) => { e.stopPropagation(); copyText(t.prompt.replace(/\x00IMAGES[\s\S]*?\x00/g, '').trimEnd(), uCopy); };
  bubble.appendChild(uCopy);
  const uEdit = document.createElement('button');
  uEdit.className = 'ghost bubble-copy';
  uEdit.title = tr('turn.editResend');
  uEdit.innerHTML = ICON.edit;
  uEdit.onclick = (e) => {
    e.stopPropagation();
    const c = document.getElementById('composer') as HTMLTextAreaElement;
    c.value = userText;
    autosize(c);
    c.focus();
  };
  bubble.appendChild(uEdit);
  // 用户气泡右键:复制 / 编辑重发 / 从此处分叉
  userMsg.addEventListener('contextmenu', (ev) => {
    const sel = window.getSelection();
    if (sel && sel.toString().length) return;
    ev.preventDefault();
    showMenuAt([
      { label: tr('copy.text'), fn: () => void copyText(userText) },
      { label: tr('turn.editResend'), fn: () => uEdit.click() },
      { label: tr('turn.fork'), fn: () => void forkFromTurn(conv.id, t.id) },
    ], ev.clientX, ev.clientY);
  });
  userMsg.appendChild(bubble);
  userMsg.appendChild(avatarEl('user'));
  wrap.appendChild(userMsg);

  // AI 回复:头像在左、正文在右(无内容且非流式时不渲染)
  if (t.steps.length || t.answer || streaming || t.error) {
    const aiMsg = document.createElement('div');
    aiMsg.className = 'msg ai';
    const body = document.createElement('div');
    body.className = 'ai-body';
    // 任务清单卡(DSH 式):本 turn 有 todo_write 状态 → 置顶展示(最终态随 turn 持久化,历史回放可见)
    if (t.todos?.length) body.appendChild(buildTodoCard(t.todos));
    // 工作流卡(team 超集):本 turn 有 workflow 状态 → 置顶展示(随 turn 持久化,历史回放可见)
    if (t.workflow) body.appendChild(buildWorkflowCard(t.workflow));
    if (t.steps.length) {
      body.appendChild(buildStepsEl(t.steps, streaming));
    }
    // 思维链卡(WorkBuddy 对齐):流式期米色斜体实时滚动;done 后收成 <details> 折叠,正文优先。
    if (t.reasoning) body.appendChild(buildReasoningCard(t.reasoning, streaming));
    const ans = document.createElement('div');
    ans.className = 'answer';
    if (streaming) {
      ans.id = 'streaming-answer';
      ans.classList.add('streaming');
      // 同步 streamRawText buffer:renderMain 重建 DOM 时需重置 buffer 到当前 answer。
      streamRawText = t.answer ?? '';
      // 超长 answer 流式期只渲染头部(完整文本仍在 t.answer);done 后 mountAnswer 可展开全文。
      if (t.answer) { ans.innerHTML = md(t.answer.slice(0, ANSWER_HEAD_LIMIT)); mountVizFrames(ans); }
      else if (!conv.statusNote) ans.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    } else if (t.answer) {
      // 非流式:头部 + 展开全文按钮(见 mountAnswer 注释)。
      mountAnswer(ans, t.answer);
      // 本地文件路径可点(src/app.ts:123 → 点击开右侧文件抽屉)。
      // 复制按钮不再在此挂 — markdown.ts 随代码块发射 + #turns 事件委托,流式期间同样可用。
      // done 后全量渲染执行一次;流式稳定前缀路径不走(每帧 TreeWalker 太贵)。
      linkifyFileRefs(ans);
    }
    body.appendChild(ans);
    // 工具执行中:在 answer 下面单独显示「●●● 执行 X…」(statusNote)。作为兄弟元素,
    // 不污染 #streaming-answer 的文本追加路径。token 来时 applyEvent 清 statusNote,本块自动消失。
    if (streaming && conv.statusNote) {
      const ns = document.createElement('div');
      ns.className = 'streaming-status';
      ns.innerHTML = '<span class="typing"><i></i><i></i><i></i></span><span class="typing-text">' + esc(conv.statusNote) + '</span><span class="ss-meta">' + esc(streamMetaText(conv)) + '</span>';
      body.appendChild(ns);
    }
    if (t.error) {
      const e = document.createElement('div');
      // maxTurns 可续跑(发"继续"即可接上)→ amber 警示而非红色报错;其余保持红色
      // cancelled = 用户主动停止,是正常操作不是错误 → 中性样式 + ⏵ 续跑,不显示重试
      e.className = 'err' + (t.errorKind === 'maxTurns' ? ' warn' : '') + (t.errorKind === 'cancelled' ? ' cancelled' : '');
      e.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/></svg>' + esc(t.error);
      // contextTooLong:重试无用(裁剪到最小集仍超窗)→ 给真正的解法入口,不给误导性的重试
      if (t.errorKind === 'contextTooLong') {
        const hint = document.createElement('div');
        hint.className = 'err-hint';
        hint.textContent = tr('turn.ctxTooLongHint');
        e.appendChild(hint);
        const openSettingsBtn = document.createElement('button');
        openSettingsBtn.className = 'ghost retry-btn';
        openSettingsBtn.innerHTML = `${sv.gear} ` + esc(tr('turn.ctxTooLongSettings'));
        openSettingsBtn.onclick = () => { void showSettings(); };
        e.appendChild(openSettingsBtn);
        const clearBtn = document.createElement('button');
        clearBtn.className = 'ghost retry-btn';
        clearBtn.innerHTML = `${sv.broom} ` + esc(tr('turn.ctxTooLongClear'));
        clearBtn.onclick = () => { document.getElementById('btn-clear')?.click(); };
        e.appendChild(clearBtn);
      }
      // ↻ 重试:原样重发(attachments 已编进 prompt 文本,主进程幂等解析图片标记)
      // 瞬时错误(退避重试耗尽):按钮文案区分,提示"重试通常能过",降低"要改 prompt"的误判
      // cancelled:用户主动停止 ≠ 出错 → 不给「重试」(没有错误可重试),Direct 家族仍有 ⏵ 断点续跑
      // ⏵ 继续(断点续打):Direct 家族中断/失败后,directHistory 保留了已完成的 Partial 产物,
      // 发一条续做指令让模型从断点接上 — 区别于「重试」的原样重做。
      // 注意在 cancelled 守卫之外:用户主动停止的 turn,续跑就是主操作。
      const isDirectFam = conv.engine === 'direct' || conv.engine === 'directV2' || conv.engine === 'directV3' || conv.engine === 'directV4' || conv.engine === 'directV5';
      if (isDirectFam && t.done) {
        const cont = document.createElement('button');
        cont.className = 'ghost retry-btn';
        cont.textContent = '⏵ ' + tr('turn.continue');
        cont.title = tr('turn.continueTip');
        cont.onclick = () => {
          if (conv.status === 'running') return;
          scrollFrozen = false; viewMode = 'follow'; userAtBottom = true;
          void api.send(conv.id, buildContinuePrompt(t));
        };
        e.appendChild(cont);
      }
      // ↻ 重试 / 切换配置档:仅真实错误给(cancelled 不是错误,无需重试入口)
      if (t.errorKind !== 'cancelled') {
        const retry = document.createElement('button');
        retry.className = 'ghost retry-btn';
        retry.textContent = '↻ ' + (t.errorKind === 'transient' ? tr('turn.retryTransient') : tr('turn.retry'));
        retry.onclick = () => {
          if (conv.status === 'running' || !t.prompt.trim()) return;
          scrollFrozen = false; viewMode = 'follow'; userAtBottom = true;
          void api.send(conv.id, t.prompt);
        };
      // quota/auth 类错误 → 「切换配置档并重试」:按 goal failover 链轮转,一键完成切换+重发
      const errText = t.error.toLowerCase();
      if (/quota|429|余额|balance|欠费|unauthorized|401|403|invalid.{0,8}key|api.?key|认证/.test(errText)) {
        const chain = lastSettingsSnapshot?.goalProfileChain ?? [];
        const sw = document.createElement('button');
        sw.className = 'ghost retry-btn quota-btn';
        sw.textContent = tr('err.switchProfile');
        sw.onclick = async () => {
          if (!chain.length) {
            uxToast.info(tr('err.noChain'));
            void showSettings();
            requestAnimationFrame(() => document.querySelector<HTMLElement>('.s-tab[data-stab="model"]')?.click());
            return;
          }
          const cur = conv.profileId ?? '';
          const idx = chain.indexOf(cur);
          const next = idx >= 0 ? chain[(idx + 1) % chain.length] : chain[0];
          conv.profileId = next;
          await api.setConvProfile(conv.id, next);
          uxToast.info(tr('err.profileSwitched', { p: next }));
          retry.click(); // 切完自动重发
        };
        e.appendChild(sw);
      }
      e.appendChild(retry);
      }
      body.appendChild(e);
    }
    // turn 级右键菜单:复制 / 重试(失败时) / 从此处分叉
    body.addEventListener('contextmenu', (ev) => {
      const sel = window.getSelection();
      if (sel && sel.toString().length) return; // 选中文本时让浏览器原生菜单处理复制
      ev.preventDefault();
      const items: Array<{ label: string; danger?: boolean; fn: () => void }> = [];
      if (t.answer) items.push({ label: tr('turn.copyAnswer'), fn: () => void copyText(t.answer ?? '') });
      if (t.error) items.push({ label: '↻ ' + tr('turn.retry'), fn: () => { if (conv.status !== 'running' && t.prompt.trim()) { scrollFrozen = false; viewMode = 'follow'; userAtBottom = true; void api.send(conv.id, t.prompt); } } });
      items.push({ label: tr('turn.fork'), fn: () => void forkFromTurn(conv.id, t.id) });
      showMenuAt(items, ev.clientX, ev.clientY);
    });
    aiMsg.appendChild(avatarEl('ai'));
    aiMsg.appendChild(body);
    // 合并 meta + actions 为单行:左侧耗时/token/cost,右侧操作图标。始终可见。
    // Combined meta+actions row: left=elapsed/tokens/cost, right=action icons. Always visible.
    if (!streaming && t.answer) {
      const row = document.createElement('div');
      row.className = 'ai-meta-row';
      // 左侧 meta 信息 / Left: meta info
      const metaLeft = document.createElement('div');
      metaLeft.className = 'ai-meta-left';
      const hasMeta = t.costUSD > 0 || t.tokensIn || t.tokensOut;
      if (hasMeta) {
        const totalTok = (t.tokensIn ?? 0) + (t.tokensOut ?? 0);
        const nextTs = (i < conv.turns.length - 1) ? conv.turns[i + 1].ts : Date.now();
        const elapsedMs = nextTs - t.ts;
        const elapsedStr = elapsedMs >= 60000
          ? `${Math.floor(elapsedMs / 60000)}m ${Math.round((elapsedMs % 60000) / 1000)}s`
          : `${(elapsedMs / 1000).toFixed(1)}s`;
        metaLeft.innerHTML = `<span class="meta-item">⏱ ${elapsedStr}</span>`
          + (totalTok > 0 ? `<span class="meta-sep"></span><span class="meta-item meta-tok" title="${totalTok} tok · 点击查看逐次调用明细">${tokSplitLabel(t.tokensIn ?? 0, t.tokensOut ?? 0, totalTok)}</span>` : '')
          + (t.costUSD > 0 ? `<span class="meta-sep"></span><span class="meta-item">$${t.costUSD < 0.01 ? t.costUSD.toFixed(4) : t.costUSD.toFixed(2)}</span>` : '');
      }
      row.appendChild(metaLeft);
      // token 明细:点页脚 ↑in ↓out → 浮层列出本 turn 每次 LLM 调用的 in/out/cost(conv_events turn/meta)。
      const tokEl = metaLeft.querySelector('.meta-tok') as HTMLElement | null;
      if (tokEl) tokEl.onclick = () => void toggleTokenBreakdown(conv.id, t.id, tokEl);
      // 右侧操作图标 / Right: action icons
      const actions = document.createElement('div');
      actions.className = 'ai-meta-actions';
      // 收起:展开后的旧回合折回单行摘要(与 turn-fold 对称;仅折叠条件仍满足时出现)
      if (canFoldBack && expandedTurns.has(t.id)) {
        const fold = document.createElement('button');
        fold.className = 'ghost ai-fold';
        fold.title = tr('turn.foldUp');
        fold.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V7"/><path d="M6 12l6-6 6 6"/><path d="M5 3h14"/></svg>';
        fold.onclick = () => {
          expandedTurns.delete(t.id);
          const fresh = renderTurn(conv, i);
          wrap.replaceWith(fresh);
        };
        actions.appendChild(fold);
      }
      const speak = document.createElement('button');
      speak.className = 'ghost ai-speak';
      speak.title = tr('voice.speak');
      speak.innerHTML = ICON.speak;
      speak.onclick = () => speakText(t.answer ?? '');
      actions.appendChild(speak);
      const copy = document.createElement('button');
      copy.className = 'ghost ai-copy';
      copy.title = tr('copy.text');
      copy.innerHTML = ICON.copy;
      copy.onclick = () => copyText(t.answer ?? '', copy);
      actions.appendChild(copy);
      const branch = document.createElement('button');
      branch.className = 'ghost ai-branch';
      branch.title = tr('branch.from');
      branch.innerHTML = ICON.branch;
      branch.onclick = () => void branchFromTurn(conv.id, i);
      actions.appendChild(branch);
      if (t.steps.length > 0) {
        const replay = document.createElement('button');
        replay.className = 'ghost ai-replay';
        replay.title = tr('replay.title');
        replay.innerHTML = ICON.replay;
        replay.onclick = () => openReplay(i);
        actions.appendChild(replay);
      }
      const exportBtn = document.createElement('button');
      exportBtn.className = 'ghost ai-export';
      exportBtn.title = tr('export.title');
      exportBtn.innerHTML = ICON.export;
      exportBtn.onclick = () => openExportMenu(conv.id);
      actions.appendChild(exportBtn);
      // 轨迹按钮:透视本 turn 模型真实看到的完整 messages(system/记忆注入/压缩摘要/工具往返)
      if (t.traj?.length) {
        const trajBtn = document.createElement('button');
        trajBtn.className = 'ghost ai-traj';
        trajBtn.title = tr('traj.title');
        trajBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>';
        trajBtn.onclick = () => openTrajInspector(t);
        actions.appendChild(trajBtn);
      }
      row.appendChild(actions);
      body.appendChild(row);
    }
    wrap.appendChild(aiMsg);
  }
  return wrap;
}

// ── Trajectory 检查器 ──
// 参考 dsh Trajectory:按记录类型着色,展开看完整内容。透视"模型到底看到了什么"。
const TRAJ_BADGE: Record<string, { label: string; cls: string }> = {
  system: { label: 'system', cls: 't-system' },
  user: { label: 'user', cls: 't-user' },
  context: { label: 'context', cls: 't-context' },
  compacted: { label: 'compacted', cls: 't-compacted' },
  message: { label: 'assistant', cls: 't-message' },
  tool: { label: 'tool', cls: 't-tool' },
};

function openTrajInspector(t: Turn): void {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const records = t.traj ?? [];
  const counts = records.reduce<Record<string, number>>((acc, r) => { acc[r.kind] = (acc[r.kind] ?? 0) + 1; return acc; }, {});
  const summary = Object.entries(counts).map(([k, n]) => `${TRAJ_BADGE[k]?.label ?? k}×${n}`).join(' · ');
  const box = document.createElement('div');
  box.className = 'traj-modal';
  box.innerHTML = `
    <div class="traj-head">
      <div class="traj-title">${tr('traj.title')} <span class="traj-count">(${records.length})</span></div>
      <div class="traj-summary">${esc(summary)}</div>
      <button class="ghost traj-expand">${tr('traj.expandAll')}</button>
      <button class="ghost traj-copy" title="${esc(tr('copy.text'))}">${ICON.copy}</button>
      <button class="ghost traj-close">✕</button>
    </div>
    <div class="traj-list"></div>`;
  overlay.appendChild(box);
  const list = box.querySelector('.traj-list')!;
  const rows: HTMLDetailsElement[] = [];
  records.forEach((r, idx) => {
    const badge = TRAJ_BADGE[r.kind] ?? { label: r.kind, cls: 't-user' };
    const row = document.createElement('details');
    row.className = 'traj-row ' + badge.cls;
    const preview = r.text.replace(/\s+/g, ' ').slice(0, 160);
    row.innerHTML = `<summary><span class="traj-idx">#${idx + 1}</span><span class="traj-badge">${badge.label}</span><span class="traj-role">${esc(r.role)}</span><span class="traj-preview">${esc(preview)}${r.text.length > 160 ? '…' : ''}</span></summary><pre class="traj-full"></pre>`;
    (row.querySelector('.traj-full') as HTMLElement).textContent = r.text;
    rows.push(row);
    list.appendChild(row);
  });
  // 批量展开/收起:长 system prompt / 记忆注入要逐条点开太折磨。
  // Expand/collapse all — flipping many 16K records one by one is miserable.
  const expandBtn = box.querySelector('.traj-expand') as HTMLElement;
  let allOpen = false;
  expandBtn.onclick = () => {
    allOpen = !allOpen;
    for (const r of rows) r.open = allOpen;
    expandBtn.textContent = allOpen ? tr('traj.collapseAll') : tr('traj.expandAll');
  };
  (box.querySelector('.traj-copy') as HTMLElement).onclick = (e) => {
    const full = records
      .map((r, idx) => `#${idx + 1} [${TRAJ_BADGE[r.kind]?.label ?? r.kind}/${r.role}]\n${r.text}`)
      .join('\n\n' + '─'.repeat(40) + '\n\n');
    void copyText(full, e.currentTarget as HTMLElement);
  };
  (box.querySelector('.traj-close') as HTMLElement).onclick = () => overlay.remove();
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  document.body.appendChild(overlay);
}

function avatarEl(kind: 'user' | 'ai'): HTMLElement {
  const a = document.createElement('div');
  a.className = 'avatar';
  if (kind === 'user') {
    a.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8" r="3.5"/><path d="M5.5 20a6.5 6.5 0 0113 0z"/></svg>';
  } else {
    a.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M11 2C11.7 7 13.9 9.3 20 11C13.9 12.7 11.7 15 11 20C10.3 15 8.1 12.7 2 11C8.1 9.3 10.3 7 11 2Z"/><path d="M19 14.5C19.25 16.6 20 17.35 22 18C20 18.65 19.25 19.4 19 21.5C18.75 19.4 18 18.65 16 18C18 17.35 18.75 16.6 19 14.5Z" opacity="0.75"/></svg>';
  }
  return a;
}

/** 构建步骤区:外层 <details> 可折叠,summary 显示工具数量。
 *  流式期间默认展开(看到工具实时执行);已完成 turn 默认收起(降噪)。
 *  Build steps container: outer <details> collapsible.
 *  Streaming = expanded (live tool exec); finished = collapsed (noise reduction).
 */
function buildStepsEl(steps: { name: string; args: string; result: string; durationMs?: number; pending?: boolean; interrupted?: boolean; images?: string[]; startId?: string }[], expanded: boolean): HTMLElement {
  // 单 turn steps 总量护栏(2026-09-14):超长 turn(实测 516 steps)全量建卡会把
  // renderer 内存推到 OOM(黑屏元凶)。只对「最近 MAX_RENDER_STEPS 条 + 落在尾段
  // 的聚合段」建卡,更早的归并进一张"更早的 N 步"占位卡(点击懒展开)。
  const MAX_RENDER_STEPS = 200;
  const overflow = steps.length > MAX_RENDER_STEPS;
  const renderFrom = overflow ? steps.length - MAX_RENDER_STEPS : 0;
  const wrap = document.createElement('details');
  wrap.className = 'steps-wrap';
  if (expanded) wrap.open = true;
  wrap.innerHTML = `<summary class="steps-toggle"><span class="steps-count steps-ico">${sv.wrench} ${stepsSummaryLabel(steps)}</span></summary>`;
  const inner = document.createElement('div');
  inner.className = 'steps';
  // idx → DOM 映射(时间线刻条点击跳转用):聚合卡映射其覆盖的整段 idx
  const tickMap: Array<{ start: number; end: number; el: Element }> = [];
  // 溢出占位卡:头部被折叠的 renderFrom 条,默认只有摘要行,展开时才全量建卡
  // (二次保险:即便 renderFrom 后的尾段也很大,用户主动展开才付 DOM 成本)。
  if (overflow) {
    const more = document.createElement('details');
    more.className = 'step step-agg';
    const msum = document.createElement('summary');
    msum.innerHTML = `<span class="agg-ico">🗂</span><span class="agg-label">${tr('steps.earlier', { n: String(renderFrom) })}</span>`;
    more.appendChild(msum);
    const minner = document.createElement('div');
    minner.className = 'steps agg-inner';
    let mbuilt = false;
    more.addEventListener('toggle', () => {
      if (more.open && !mbuilt) {
        mbuilt = true;
        for (let k = 0; k < renderFrom; k++) minner.appendChild(renderStep(steps[k], false));
      }
    });
    more.appendChild(minner);
    inner.appendChild(more);
    tickMap.push({ start: 0, end: renderFrom - 1, el: more });
  }
  if (!expanded && steps.length >= 4) {
    // 非流式(done/历史):连续同名 ≥3 聚合成一张摘要卡,降噪;点击展开全部。
    // 流式时不聚合(用户正在逐个看),done 后全量重渲染自然收起。
    // 溢出时 i 从 renderFrom 起步:头部已进占位卡,聚合/单卡只建尾段。
    let i = renderFrom;
    while (i < steps.length) {
      let j = i;
      while (j < steps.length && steps[j].name === steps[i].name) j++;
      const runLen = j - i;
      if (runLen >= 3) {
        const totalMs = steps.slice(i, j).reduce((acc, x) => acc + (x.durationMs ?? 0), 0);
        const agg = buildAggCard(steps[i].name, runLen, totalMs, steps.slice(i, j));
        agg.dataset.from = String(i);
        agg.dataset.to = String(j - 1);
        inner.appendChild(agg);
        tickMap.push({ start: i, end: j - 1, el: agg });
        i = j;
      } else {
        const card = renderStep(steps[i], false);
        card.dataset.i = String(i);
        inner.appendChild(card);
        tickMap.push({ start: i, end: i, el: card });
        i++;
      }
    }
  } else {
    // expanded 即流式态:pending 卡显示转圈。流式也做连续同名 ≥3 聚合(2026-10-20):
    // 修前流式逐卡 append,子 agent 连读 15 个文件就刷 15 行,把正文顶出屏幕。
    // 聚合卡流式期最后一张可吸收后续同名步骤(done 时全量重建规则不变)。
    // Streaming also run-length-aggregates ≥3 same-name steps; the tail agg card
    // absorbs subsequent same-name steps until a different tool arrives.
    for (let k = renderFrom; k < steps.length; ) {
      let j = k;
      while (j < steps.length && steps[j].name === steps[k].name) j++;
      const runLen = j - k;
      if (runLen >= 3) {
        const slice = steps.slice(k, j);
        const totalMs = slice.reduce((acc, x) => acc + (x.durationMs ?? 0), 0);
        const agg = buildAggCard(steps[k].name, runLen, totalMs, slice);
        agg.dataset.from = String(k);
        agg.dataset.to = String(j - 1);
        // 流式尾段聚合卡:最后一次 run 仍可能在增长 → 标记可吸收,done 后冻结
        if (j >= steps.length) agg.dataset.tail = '1';
        inner.appendChild(agg);
        k = j;
      } else {
        for (let x = k; x < j; x++) {
          const card = renderStep(steps[x], expanded);
          card.dataset.i = String(x);
          inner.appendChild(card);
        }
        k = j;
      }
    }
  }
  wrap.appendChild(inner);
  // 时间线刻度条(minimap):≥6 步时在步骤区底部给出全貌,点击跳转
  if (!expanded && steps.length >= 6) wrap.appendChild(buildTickStrip(steps, tickMap, wrap));
  return wrap;
}

// 聚合卡:连续同名工具 ×N 摘要,details 展开看每一张。
// ⚠️ 懒构建(2026-09-14):修前展开前就把 N 张子卡全部 renderStep 造出来 ——
// 超长 turn(实测单 turn 516 steps)会一次建几百个 <details> + pre,DOM 内存暴涨
// (renderer RSS 一分钟 272M→2590M 后 V8 OOM 崩溃,黑屏元凶)。现在 summary 常驻,
// 子卡在首次 toggle 展开时才构建;再收起时保留(二次展开零开销)。
function buildAggCard(name: string, count: number, totalMs: number, steps: { args: string; result: string; durationMs?: number; interrupted?: boolean }[]): HTMLElement {
  const det = document.createElement('details');
  det.className = 'step step-agg';
  const sum = document.createElement('summary');
  sum.innerHTML = `<span class="agg-ico">${sv.wrench}</span><span class="agg-label">${esc(name)} <b>× ${count}</b></span>` + (totalMs ? `<span class="dur">${fmtStepDur(totalMs)}</span>` : '') + `<span class="agg-hint">${esc(tr('steps.aggExpand'))}</span>`;
  det.appendChild(sum);
  // 最近动作行(WorkBuddy 式过程感):折叠态直接显示最近一个 step 的一行摘要,
  // 「它最近在干嘛」不用展开就能扫到;流式增量吸收时由 absorbIntoAggCard 同步更新。
  // Last-action line: collapsed state still shows the most recent step's summary.
  const last = steps[steps.length - 1];
  if (last && count > 1) {
    const lastTxt = stepSummaryText(name, last.args);
    if (lastTxt) {
      const la = document.createElement('div');
      la.className = 'agg-last';
      la.textContent = `└ ${lastTxt}`;
      la.title = lastTxt;
      det.appendChild(la);
    }
  }
  // 聚合卡文件 chips:段内 write_file/edit_file 动过的文件直接挂卡根,
  // 折叠态可见可点(开抽屉)——「这段批量操作动了哪些文件」一眼扫到。
  // Agg file chips: files touched by write/edit steps in this run, on card root.
  if (name === 'write_file' || name === 'edit_file') {
    const seen = new Set<string>();
    const chipRow = document.createElement('div');
    chipRow.className = 'step-files step-files-root';
    let added = 0;
    for (const st of steps) {
      try {
        const p = String(JSON.parse(st.args)?.path ?? '');
        if (!p || seen.has(p) || !fileDrawer) continue;
        seen.add(p);
        const chip = document.createElement('button');
        chip.className = 'fd-chip';
        chip.title = p;
        const short = p.split(/[\\/]/).pop() || p;
        // 文件名后跟 ±行数徽章(与子卡 summary 的 .dfb 同源):折叠态直接看到每个文件改了多少
        const badge = diffBadgeOf(name, st.args);
        chip.innerHTML = `${ICON.doc}<span class="fd-chip-name">${esc(short)}</span>${badge}`;
        chip.onclick = () => { void fileDrawer?.open(p); };
        chipRow.appendChild(chip);
        added++;
      } catch { /* 流式中间态 */ }
      if (added >= 6) break; // 防爆量:一段最多亮 6 个文件 chip
    }
    if (added) det.appendChild(chipRow);
  }
  // 聚合卡媒体预览:同段内任一 step 产出图片(如连续 shell 写图)时,
  // 摘要行下方直接给缩略图网格 —— 折叠态可见,这是「做完直接可见」的主路径
  // (连续 shell 调用是 Agent 写图的最常见形态,子卡默认不展开)。
  // Agg-card media: collapsed previews when any step in the run produced images.
  try {
    const mediaPaths = [...new Set(steps.flatMap(st => extractMediaPaths({ name, args: st.args, result: st.result })))].slice(0, 6);
    if (mediaPaths.length) attachMediaGrid(det, mediaPaths);
  } catch { /* 预览失败不影响主卡 */ }
  const inner = document.createElement('div');
  inner.className = 'steps agg-inner';
  let built = false;
  const buildChildren = (): void => {
    if (built) return;
    built = true;
    for (const st of steps) inner.appendChild(renderStep({ ...st, name, pending: false } as Parameters<typeof renderStep>[0], false));
  };
  det.addEventListener('toggle', () => { if (det.open) buildChildren(); });
  det.appendChild(inner);
  return det;
}

// 流式聚合吸收:把新增的同名 step 追加进聚合卡(计数+1、总耗时累加)。
// 吸收不触碰 summary 之外的结构:子卡是懒构建的(首次展开才 renderStep),
// 所以这里只更新 summary 文本 + steps 数组引用,展开时自然渲染最新全量。
// Absorb a new same-name step into a streaming agg card (lazy children ⇒ only
// the summary text needs updating; expansion always renders the fresh array).
function absorbIntoAggCard(agg: HTMLElement, name: string, count: number, totalMs: number, steps?: { args: string; result: string }[]): void {
  agg.dataset.to = String(Number(agg.dataset.to ?? '-1') + 1);
  const label = agg.querySelector('.agg-label');
  if (label) label.innerHTML = `${esc(name)} <b>× ${count}</b>`;
  const dur = agg.querySelector('.dur');
  if (dur) dur.textContent = fmtStepDur(totalMs);
  else {
    const d = document.createElement('span');
    d.className = 'dur';
    d.textContent = fmtStepDur(totalMs);
    agg.querySelector('summary')?.appendChild(d);
  }
  // 最近动作行同步:吸收新 step 后刷新为最新一条摘要(折叠态过程感的关键)。
  // Last-action line refresh: keep collapsed preview on the newest step.
  if (steps?.length) {
    const la = agg.querySelector('.agg-last') as HTMLElement | null;
    const lastTxt = stepSummaryText(name, steps[steps.length - 1].args);
    if (lastTxt) {
      if (la) { la.textContent = `└ ${lastTxt}`; la.title = lastTxt; la.classList.remove('flash'); void la.offsetWidth; la.classList.add('flash'); }
      else {
        const nla = document.createElement('div');
        nla.className = 'agg-last flash';
        nla.textContent = `└ ${lastTxt}`;
        nla.title = lastTxt;
        agg.insertBefore(nla, agg.querySelector('.step-media'));
      }
    }
    // 文件 chips 增量吸收:write/edit 段新动到的文件补进卡根 chipRow(去重,上限 6)。
    // File chips absorb: append newly touched files (dedup, cap 6).
    if (name === 'write_file' || name === 'edit_file') {
      let chipRow = agg.querySelector(':scope > .step-files-root') as HTMLElement | null;
      const have = new Set<string>();
      chipRow?.querySelectorAll('.fd-chip').forEach(c => have.add((c as HTMLElement).title));
      for (const st of steps) {
        try {
          const p = String(JSON.parse(st.args)?.path ?? '');
          if (!p || have.has(p) || !fileDrawer) continue;
          have.add(p);
          if (!chipRow) { chipRow = document.createElement('div'); chipRow.className = 'step-files step-files-root'; agg.insertBefore(chipRow, agg.querySelector('.step-media')); }
          if (chipRow.children.length >= 6) break;
          const chip = document.createElement('button');
          chip.className = 'fd-chip';
          chip.title = p;
          const short = p.split(/[\\/]/).pop() || p;
          chip.innerHTML = `${ICON.doc}<span class="fd-chip-name">${esc(short)}</span>`;
          chip.onclick = () => { void fileDrawer?.open(p); };
          chipRow.appendChild(chip);
        } catch { /* 流式中间态 */ }
      }
    }
  }
  // 媒体增量吸收:新段里出现图片产物 → 补进聚合卡网格(去重:已有同 title 的跳过)。
  // Media absorb: merge newly produced images into the agg card grid (dedup by title).
  if (steps?.length) {
    try {
      const fresh = [...new Set(steps.flatMap(st => extractMediaPaths({ name, args: st.args, result: st.result })))];
      if (!fresh.length) return;
      let grid = agg.querySelector('.step-media') as HTMLElement | null;
      const have = new Set<string>();
      grid?.querySelectorAll('.step-media-item').forEach(el => have.add((el as HTMLElement).title));
      const add = fresh.filter(p => !have.has(p)).slice(0, 6);
      if (!add.length) return;
      if (!grid) { grid = document.createElement('div'); grid.className = 'step-media'; agg.insertBefore(grid, agg.querySelector('.agg-inner')); }
      attachMediaGrid(grid, add); // 直接往已有网格里追加(fig 级)
    } catch { /* 预览失败不影响主卡 */ }
  }
}

// 增量路径用的游标:返回 steps-wrap 已覆盖的最大 steps 下标(不含)。
// 聚合卡用 data-to,单卡用 data-i;裸卡(旧数据无标记)返回 -1 → 调用方全量重建兜底。
// Cursor for the incremental path: max steps index already covered by the DOM.
function lastCoveredIdx(wrap: HTMLElement): number {
  const last = wrap.querySelector('.steps > *:last-child') as HTMLElement | null;
  if (!last) return 0;
  if (last.dataset.to != null) return Number(last.dataset.to) + 1;
  if (last.dataset.i != null) return Number(last.dataset.i) + 1;
  return -1; // 裸卡无标记(历史数据)→ 调用方走全量重建
}

// 增量补挂(run-length 版):新段内连续同名 ≥3 → 一张聚合卡(尾段标记可吸收);
// 其余单卡挂 data-i。offset=新段在 t.steps 里的起始下标。
// Incremental append with run-length aggregation; tail run gets the absorbable tag.
function appendStepsRunLength(inner: HTMLElement, steps: Array<{ name: string; args: string; result: string; durationMs?: number; pending?: boolean; interrupted?: boolean; images?: string[]; startId?: string }>, offset: number, totalSoFar: number): void {
  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < steps.length) {
    let j = i;
    while (j < steps.length && steps[j].name === steps[i].name) j++;
    const runLen = j - i;
    if (runLen >= 3) {
      const slice = steps.slice(i, j);
      const totalMs = slice.reduce((acc, x) => acc + (x.durationMs ?? 0), 0);
      const agg = buildAggCard(steps[i].name, runLen, totalMs, slice);
      agg.dataset.from = String(offset + i);
      agg.dataset.to = String(offset + j - 1);
      if (offset + j >= totalSoFar) agg.dataset.tail = '1';
      frag.appendChild(agg);
    } else {
      for (let k = i; k < j; k++) {
        const card = renderStep(steps[k], true);
        card.dataset.i = String(offset + k);
        frag.appendChild(card);
      }
    }
    i = j;
  }
  inner.appendChild(frag);
}

// 刻度条:每步一个点(绿成功/红失败/黄警告/灰中断),点击展开步骤区并跳到对应卡
function buildTickStrip(steps: { name: string; result: string; interrupted?: boolean }[], tickMap: Array<{ start: number; end: number; el: Element }>, wrap: HTMLDetailsElement): HTMLElement {
  const strip = document.createElement('div');
  strip.className = 'tick-strip';
  steps.forEach((st, k) => {
    const tick = document.createElement('span');
    const status = st.interrupted ? 'gray' : stepStatusOf(st.result);
    tick.className = 'tick tick-' + status;
    tick.title = `#${k + 1} ${st.name}`;
    tick.onclick = () => {
      wrap.open = true; // 收起状态下点击 → 先展开步骤区
      const entry = tickMap.find((e) => k >= e.start && k <= e.end);
      if (!entry) return;
      entry.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      entry.el.classList.add('tick-flash');
      setTimeout(() => entry.el.classList.remove('tick-flash'), 1500);
    };
    strip.appendChild(tick);
  });
  return strip;
}

// ── 行级 diff(编辑工具卡):LCS 对齐,超长行/超大文件护栏后退化为截断展示 ──
const DIFF_MAX_LINES = 600; // 每侧超 600 行不做 LCS(O(n·m) 防护),整块标记省略
const DIFF_MAX_ROWS = 900; // 渲染行数上限(diff 区滚动)

function buildLineDiff(oldText: string, newText: string): Array<{ t: '-' | '+' | ' '; s: string }> | null {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return null;
  const n = a.length, m = b.length;
  // LCS 长度表(滚动数组省内存;回溯需要全表 → 直接全表,600x600 无压力)
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Array<{ t: '-' | '+' | ' '; s: string }> = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', s: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', s: a[i] }); i++; }
    else { ops.push({ t: '+', s: b[j] }); j++; }
  }
  while (i < n) { ops.push({ t: '-', s: a[i] }); i++; }
  while (j < m) { ops.push({ t: '+', s: b[j] }); j++; }
  return ops;
}

function buildDiffView(oldText: string, newText: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'diff-box';
  const label = document.createElement('div');
  label.className = 'step-label';
  label.textContent = 'Diff';
  box.appendChild(label);
  const pre = document.createElement('pre');
  pre.className = 'diff-pre';
  const ops = buildLineDiff(oldText, newText);
  if (!ops) {
    pre.textContent = tr('diff.tooLarge');
    box.appendChild(pre);
    return box;
  }
  // 变更行周围保留 2 行上下文;纯增(新文件)不裁
  const rows = oldText ? trimContext(ops, 2) : ops;
  let shown = 0;
  for (const op of rows) {
    if (shown >= DIFF_MAX_ROWS) {
      const more = document.createElement('span');
      more.className = 'diff-line diff-more';
      more.textContent = `… +${rows.length - shown} ${tr('diff.moreLines')}`;
      pre.appendChild(more);
      break;
    }
    const line = document.createElement('span');
    line.className = 'diff-line diff-' + (op.t === ' ' ? 'ctx' : op.t === '-' ? 'del' : 'add');
    line.textContent = (op.t === ' ' ? '  ' : op.t + ' ') + op.s;
    pre.appendChild(line);
    shown++;
  }
  if (!rows.length) {
    const none = document.createElement('span');
    none.className = 'diff-line diff-ctx';
    none.textContent = tr('diff.noChange');
    pre.appendChild(none);
  }
  box.appendChild(pre);
  return box;
}

// 裁掉远离变更的上下文行(变更点 ±ctx 行保留)
function trimContext(ops: Array<{ t: '-' | '+' | ' '; s: string }>, ctx: number): Array<{ t: '-' | '+' | ' '; s: string }> {
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, i) => {
    if (op.t !== ' ') for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) keep[k] = true;
  });
  const out: Array<{ t: '-' | '+' | ' '; s: string }> = [];
  let skipping = false;
  ops.forEach((op, i) => {
    if (keep[i]) { out.push(op); skipping = false; }
    else if (!skipping) { out.push({ t: ' ', s: '…' }); skipping = true; }
  });
  return out;
}

// steps summary 概要文案:buildStepsEl 全量构建与流式增量补挂共用。
// Summary label for steps; shared by full build and streaming incremental append.
function stepsSummaryLabel(steps: { name: string }[]): string {
  const unique = [...new Set(steps.map(s => s.name))];
  return steps.length === 1
    ? esc(unique[0])
    : `${steps.length} 步 (${esc(unique.slice(0, 3).join(' · '))}${unique.length > 3 ? '…' : ''})`;
}

// ── 工具卡片(DSH 式):summary 一行摘要 + 耗时徽章 + 成败着色 + 运行中态 + 截图内联 ──
// Tool card: one-line summary / duration badge / status coloring / pending spinner / inline screenshots.

// summary 行的一行摘要:shell→命令首行、read_file→路径、web_search→query,扫一眼就知道这步在干嘛。
function stepSummaryText(name: string, args: string): string {
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(args) as Record<string, unknown>; } catch { /* 流式中间态/非 JSON */ }
  let text: string | null = null;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    // 优先语义化字段;取不到退回第一个"不太长"的字符串值(防抓到 write_file 的整篇 content)
    const semKey = ['command', 'path', 'query', 'url', 'pattern', 'action', 'key', 'skill'].find(
      (k) => typeof parsed![k] === 'string' && (parsed![k] as string).trim(),
    );
    if (semKey) text = parsed[semKey] as string;
    else {
      for (const v of Object.values(parsed)) {
        if (typeof v === 'string' && v.trim() && v.length <= 120) { text = v; break; }
      }
    }
  }
  if (!text) text = args || '';
  text = text.replace(/\x00IMAGES[\s\S]*?\x00/g, '').split('\n')[0].replace(/\s+/g, ' ').trim();
  if (text.length > 72) text = text.slice(0, 72) + '…';
  return text;
}

// write/edit 的变更量徽章:args(old_string/new_string 或 content)按换行数粗算 +N/-M。
// 只做提示性徽章不做精确 diff(引号转义会让行数略有偏差,扫读够用)。
function diffBadgeOf(name: string, args: string): string {
  if (name !== 'write_file' && name !== 'edit_file') return '';
  try {
    const a = JSON.parse(args) as { content?: string; new_string?: string; old_string?: string };
    const add = (a.content ?? a.new_string ?? '').split('\n').length;
    const del = a.old_string ? a.old_string.split('\n').length : 0;
    if (add <= 0 && del <= 0) return '';
    const addStr = add > 0 ? `<span class="dfb-add">+${add}</span>` : '';
    const delStr = del > 0 ? `<span class="dfb-del">-${del}</span>` : '';
    return `<span class="dfb">${addStr}${delStr}</span>`;
  } catch { return ''; }
}

// 卡片成败态:只认硬信号(exit code / Traceback / ⚠️ 前缀)—— grep 输出里出现 "Error" 单词不算失败。
function stepStatusOf(result: string): 'ok' | 'warn' | 'err' {
  const head = result.slice(0, 400);
  const trim = result.trimStart();
  if (/\[exit code: [1-9]\d*\]/.test(head) || /\[exit [1-9]\d*\]/.test(head) || trim.startsWith('Traceback')) return 'err';
  if (/^(Error|ERROR|Exception)([:\s])/.test(trim)) return 'err';
  // OPT-10: 用户拒绝 / 策略·沙箱拦截 不是工具故障 —— 降为 warn(! 徽章),不标红叉。
  if (trim.startsWith('🚫') || /^❌\s*用户拒绝/.test(trim)) return 'warn';
  if (trim.startsWith('⚠️') || trim.startsWith('[已停止]')) return 'warn';
  return 'ok';
}

function fmtStepDur(ms?: number): string {
  if (ms == null) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 90_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s`;
}

// 截图灯箱:点击步骤卡里的内联截图 → 全屏浮层,点击关闭。
/** 画廊式灯箱:传入整组图源 + 起始下标,←/→ 或左右箭头切换,Esc/点击遮罩关闭,右下角计数。 */
function openImgLightbox(srcs: string | string[], start = 0): void {
  document.querySelector('.img-lightbox')?.remove();
  const list = Array.isArray(srcs) ? srcs : [srcs];
  let idx = Math.max(0, Math.min(start, list.length - 1));
  const ov = document.createElement('div');
  ov.className = 'img-lightbox';
  const img = document.createElement('img');
  const show = () => { img.src = list[idx]; };
  show();
  ov.appendChild(img);
  if (list.length > 1) {
    // 左右切换箭头 + 计数;单张时不渲染(保持旧的单图观感)
    const prev = document.createElement('button');
    prev.className = 'ilb-nav ilb-prev';
    prev.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
    prev.onclick = (e) => { e.stopPropagation(); idx = (idx - 1 + list.length) % list.length; show(); };
    const next = document.createElement('button');
    next.className = 'ilb-nav ilb-next';
    next.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
    next.onclick = (e) => { e.stopPropagation(); idx = (idx + 1) % list.length; show(); };
    const count = document.createElement('span');
    count.className = 'ilb-count';
    const upd = () => { count.textContent = `${idx + 1} / ${list.length}`; };
    upd();
    ov.append(prev, next, count);
    ov.onkeydown = (e) => {
      if (e.key === 'ArrowLeft') { idx = (idx - 1 + list.length) % list.length; show(); upd(); }
      else if (e.key === 'ArrowRight') { idx = (idx + 1) % list.length; show(); upd(); }
      else if (e.key === 'Escape') ov.remove();
    };
    ov.tabIndex = -1;
    ov.focus();
  }
  ov.onclick = () => ov.remove();
  document.body.appendChild(ov);
}

// ── 本地文件路径可点(DSH 式):回答里的 src/app.ts:123 变成可点引用,点击开右侧文件抽屉 ──
// DOM 层做(TreeWalker 跳过 CODE/PRE/A):避免在 markdown 字符串上正则替换时
// 与已生成的 <a>/<code> 标签相互咬合;流式期间不跑(每帧 TreeWalker 太贵),done 后全量渲染时执行。
const FILE_REF_RE = /(?:[.\w~][\w.~-]*[/\\])+[\w.~-]+\.[a-zA-Z]{1,5}(?::(\d{1,5}))?/g;

function linkifyFileRefs(container: HTMLElement, opts?: { includePre?: boolean }): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = (n as Text).parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      const tag = p.tagName;
      // PRE:默认跳过(整段代码里的伪路径误判率高);includePre 模式用于工具
      // Args/Result 输出 —— 那里的分隔符路径几乎都是真实文件,值得可点。
      // 行内 <code> 放行:内容像路径(有路径分隔符 + 扩展名)时,这是 AI 输出里
      // 引用文件最常见的形式(`src/app.ts`),此前不可点只能手动复制。
      if (tag === 'PRE') {
        if (!opts?.includePre) return NodeFilter.FILTER_REJECT;
        const pre = (n as Text).data;
        if (!/[/\\]/.test(pre)) return NodeFilter.FILTER_REJECT;
        FILE_REF_RE.lastIndex = 0;
        return FILE_REF_RE.test(pre) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
      if (tag === 'A' || tag === 'BUTTON' || tag === 'MARK') return NodeFilter.FILTER_REJECT;
      if (tag === 'CODE') {
        const code = (n as Text).data;
        if (!/[/\\]/.test(code)) return NodeFilter.FILTER_REJECT;
        FILE_REF_RE.lastIndex = 0;
        return FILE_REF_RE.test(code) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) targets.push(n as Text);
  for (const node of targets) {
    const text = node.data;
    if (!/[/\\]/.test(text)) continue; // 快速路径:无斜杠的文本节点不可能有路径
    FILE_REF_RE.lastIndex = 0;
    if (!FILE_REF_RE.test(text)) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m: RegExpExecArray | null;
    FILE_REF_RE.lastIndex = 0;
    while ((m = FILE_REF_RE.exec(text))) {
      // 前一字符是路径/URL 组成 → 大概率是 URL 的一部分(https://a.com/x.js)→ 跳过
      const before = m.index > 0 ? text[m.index - 1] : '';
      if (before && /[\w:/.\\~@-]/.test(before)) continue;
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const a = document.createElement('a');
      a.className = 'file-ref';
      a.dataset.path = m[0].split(':')[0];
      if (m[1]) a.dataset.line = m[1];
      a.textContent = m[0];
      frag.appendChild(a);
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
}

// ── V3 deep 规划卡:submit_plan 工具事件 → 结构化 DAG 卡(阶段分组 + 依赖标注)──
// 纯前端 hack:args 本身就是结构化 JSON,不需要 main 侧新事件。
function topoLevels(nodes: Array<{ id: string; deps: string[] }>): string[][] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const d = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0; // 环防御:LLM 输出的 deps 可能成环
    seen.add(id);
    const deps = byId.get(id)?.deps ?? [];
    const v = deps.length ? Math.max(...deps.map((x) => d(x, seen) + 1)) : 0;
    depth.set(id, v);
    return v;
  };
  for (const n of nodes) d(n.id, new Set());
  const levels: string[][] = [];
  for (const n of nodes) {
    const lv = depth.get(n.id) ?? 0;
    while (levels.length <= lv) levels.push([]);
    levels[lv].push(n.id);
  }
  return levels;
}

function renderPlanCard(plan: { goal?: string; nodes?: unknown }): HTMLElement {
  const el = document.createElement('div');
  el.className = 'step plan-card';
  const nodes = (Array.isArray(plan.nodes) ? plan.nodes : [])
    .map((n) => {
      const o = (n ?? {}) as Record<string, unknown>;
      return { id: String(o.id ?? ''), title: String(o.title ?? ''), deps: Array.isArray(o.deps) ? o.deps.map(String) : [] };
    })
    .filter((n) => n.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const det = document.createElement('details');
  det.open = true;
  const summary = document.createElement('summary');
  summary.innerHTML = `<span class="name">${sv.clipboard} ${esc(tr('plan.card'))} · ${nodes.length} 步</span>`;
  det.appendChild(summary);
  if (plan.goal) {
    const g = document.createElement('div');
    g.className = 'plan-goal';
    g.textContent = plan.goal;
    det.appendChild(g);
  }
  topoLevels(nodes).forEach((ids, li) => {
    const lv = document.createElement('div');
    lv.className = 'plan-level';
    const label = document.createElement('span');
    label.className = 'plan-lv';
    label.textContent = tr('plan.stage', { n: String(li + 1) });
    lv.appendChild(label);
    const box = document.createElement('div');
    box.className = 'plan-nodes';
    for (const id of ids) {
      const n = byId.get(id)!;
      const chip = document.createElement('span');
      chip.className = 'plan-node';
      const b = document.createElement('b');
      b.textContent = id;
      chip.appendChild(b);
      chip.appendChild(document.createTextNode(' ' + n.title));
      if (n.deps.length) {
        const deps = document.createElement('span');
        deps.className = 'plan-deps';
        deps.textContent = ` ← ${n.deps.join(',')}`;
        chip.appendChild(deps);
      }
      box.appendChild(chip);
    }
    lv.appendChild(box);
    det.appendChild(lv);
  });
  el.appendChild(det);
  return el;
}

// ── 任务清单卡(DSH 式):todo_write 事件 → 逐项状态卡,流式期间实时更新 ──
// 状态图标:completed 绿勾 / in_progress 旋转弧 / pending 空心圈。头部带计数摘要。
// ── 思维链卡(reasoning 渲染):流式期=展开的米色斜体块实时追加;done=收成折叠 details,不抢正文视线 ──
// WorkBuddy 同款交互:浅灰斜体、可展开、默认收起。reasoning 增量由 main(glm.ts reasoning_content/thinking)经
// token(reasoning) 事件落到 t.reasoning,历史 turn 直接从持久化数据重放。
function buildReasoningCard(reasoning: string, streaming: boolean): HTMLElement {
  const det = document.createElement('details');
  det.className = 'reason-card' + (streaming ? ' streaming' : '');
  if (streaming) det.open = true;
  const sum = document.createElement('summary');
  const label = document.createElement('span');
  label.className = 'rc-label';
  label.innerHTML = SVGI_SET.sparkles(13) + ' <span>' + esc(tr('turn.reasoning')) + '</span>';
  sum.appendChild(label);
  const chev = document.createElement('span');
  chev.className = 'rc-chev';
  chev.innerHTML = svg('<path d="M9 6l6 6-6 6"/>', 12);
  sum.appendChild(chev);
  det.appendChild(sum);
  const body = document.createElement('div');
  body.className = 'rc-body';
  // 流式期只保留尾部(头部思维链价值低,渲染成本高);done 后全量。
  const text = streaming ? reasoning.slice(-REASONING_TAIL_LIMIT) : reasoning;
  body.textContent = text;
  // 流式期自动贴底(思维链滚动区独立);用户点 summary 收起后停止干扰由 open 属性控制。
  if (streaming) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });
  det.appendChild(body);
  return det;
}

function buildTodoCard(todos: TodoItem[]): HTMLElement {
  const el = document.createElement('div');
  el.className = 'step todo-card';
  // 内容签名:增量更新用(状态或内容变化才重建)
  el.dataset.sig = todos.map((t) => t.status + t.content).join('\u0001');
  const done = todos.filter((t) => t.status === 'completed').length;
  const doing = todos.filter((t) => t.status === 'in_progress').length;
  const failed = todos.filter((t) => t.status === 'failed').length;
  const skipped = todos.filter((t) => t.status === 'skipped').length;
  const det = document.createElement('details');
  // 默认展开;用户手动收起过 → 重建(增量/全量)时不弹回,尊重偏好。
  // Expanded by default; once the user collapses, rebuilds keep it collapsed.
  det.open = localStorage.getItem('todo-card-collapsed') !== '1';
  det.addEventListener('toggle', () => {
    // 程序化 set open 也触发 toggle → 逻辑幂等,落的就是当前真实状态。
    // toggle fires for programmatic changes too; persisting current state is idempotent.
    if (det.open) localStorage.removeItem('todo-card-collapsed');
    else localStorage.setItem('todo-card-collapsed', '1');
  });
  const summary = document.createElement('summary');
  // 摘要计数:文本符号 ✓⟳✗⇥○ 换成内联 SVG;颜色语义走 .todo-sum SVG stroke=currentColor。
  summary.innerHTML = `<span class="name">${sv.listCheck} ${esc(tr('todo.card'))}</span><span class="todo-sum">${done} ${sv.checkCircle} · ${doing} ${sv.clock} · ${failed ? `${failed} ${sv.xCircle} · ` : ''}${skipped ? `${skipped} ${sv.skip} · ` : ''}${todos.length - done - doing - failed - skipped} ${svg('<circle cx="12" cy="12" r="8"/>')}</span>`;
  det.appendChild(summary);
  const list = document.createElement('div');
  list.className = 'todo-list';
  for (const t of todos) {
    const row = document.createElement('div');
    row.className = `todo-item todo-${t.status}`;
    const icon = document.createElement('span');
    icon.className = 'todo-ico';
    if (t.status === 'completed') icon.innerHTML = svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>');
    else if (t.status === 'in_progress') icon.innerHTML = '<span class="todo-spin"></span>';
    else if (t.status === 'failed') icon.innerHTML = svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>');
    else if (t.status === 'skipped') icon.innerHTML = SVGI_SET.skip();
    else icon.innerHTML = svg('<circle cx="12" cy="12" r="8"/>');
    row.appendChild(icon);
    const txt = document.createElement('span');
    txt.className = 'todo-text';
    txt.textContent = t.content;
    row.appendChild(txt);
    list.appendChild(row);
  }
  det.appendChild(list);
  el.appendChild(det);
  return el;
}

// ── Intent 账本条(会话级任务卡)──
// 数据来自主进程 intent-ledger.intentViews(只读);签名不变不重建 DOM,避免轮末闪烁。
let intentBarSig = '';

async function refreshIntents(convId: string | null): Promise<void> {
  const bar = document.getElementById('intent-bar');
  if (!convId) {
    bar?.classList.add('js-hidden');
    intentBarSig = '';
    return;
  }
  try {
    const list = await api.convIntents(convId);
    if (selectedId !== convId) return; // 请求期间切走了
    const sig = JSON.stringify(list);
    if (sig === intentBarSig) return;
    intentBarSig = sig;
    renderIntentBar(list);
  } catch {
    /* 账本是增强信息,读取失败不影响对话 */
  }
}

function renderIntentBar(list: IntentInfo[]): void {
  const bar = document.getElementById('intent-bar');
  const text = document.getElementById('intent-text');
  const count = document.getElementById('intent-count');
  const listEl = document.getElementById('intent-list');
  const det = document.getElementById('intent-details') as HTMLDetailsElement | null;
  if (!bar || !text || !count || !listEl || !det) return;
  if (!list.length) {
    bar.classList.add('js-hidden');
    return;
  }
  bar.classList.remove('js-hidden');
  const open = list.filter((x) => x.status === 'open');
  const passed = list.reduce((n, x) => n + x.passed, 0);
  const failed = list.reduce((n, x) => n + x.failed, 0);
  const head = open[0];
  text.textContent = head ? head.title : tr(list[0].status === 'done' ? 'intent.done' : 'intent.dropped');
  text.title = head?.contract ?? '';
  count.innerHTML = `${open.length ? `${open.length} ${esc(tr('intent.open'))} · ` : ''}${esc(tr('intent.evidence', { n: passed }))}`
    + (failed ? ` <span class="intent-ev-fail">${sv.xCircle}${failed}</span>` : '');
  // 展开态尊重用户偏好(与 todo 卡同款 localStorage 语义)。
  det.open = localStorage.getItem('intent-bar-collapsed') !== '1';
  det.ontoggle = () => {
    if (det.open) localStorage.removeItem('intent-bar-collapsed');
    else localStorage.setItem('intent-bar-collapsed', '1');
  };
  listEl.innerHTML = '';
  for (const it of list.slice(0, 8)) {
    const item = document.createElement('div');
    item.className = `intent-item intent-${it.status}`;
    const row = document.createElement('div');
    row.className = 'intent-row';
    const st = document.createElement('span');
    st.className = 'intent-status';
    st.innerHTML = it.status === 'done' ? sv.checkCircle : it.status === 'dropped' ? sv.xCircle : sv.clock;
    const title = document.createElement('span');
    title.className = 'intent-title';
    title.textContent = it.title || `#${it.id}`;
    const meta = document.createElement('span');
    meta.className = 'intent-meta';
    meta.textContent = tr('intent.spent', { v: it.spentUSD.toFixed(4) })
      + (it.budgetUSD > 0 ? ` / $${it.budgetUSD.toFixed(4)}` : '');
    row.append(st, title, meta);
    item.appendChild(row);
    if (it.contract) {
      const c = document.createElement('div');
      c.className = 'intent-contract';
      c.textContent = it.contract;
      item.appendChild(c);
    }
    // 证据只展示最近 4 条,避免长任务把卡片撑高。
    for (const e of it.evidence.slice(-4)) {
      const ev = document.createElement('div');
      ev.className = `intent-ev${e.ok ? '' : ' intent-ev-fail'}`;
      ev.innerHTML = `${e.ok ? sv.checkCircle : sv.xCircle} <span>[${esc(e.kind)}] ${esc(e.detail)}</span>`;
      item.appendChild(ev);
    }
    listEl.appendChild(item);
  }
}

// ── 工作流卡(team 超集):阶段时间轴 + agent 胶囊网格,聊天流内嵌 ──
// 状态语义与 todo 卡一致:done 绿 / running 橙(发光)/ failed 红 / pending 灰。
// 数据由 AgentEvent.workflow 整表替换驱动(与 todo 同模式),随 turn 持久化 → 历史回放可见最终态。
// 工作流卡内容签名(增量更新用;卡片重建与增量判断共用同一口径)
function workflowCardSig(w: WorkflowState): string {
  return w.stages.map((s) => s.label + s.status + (s.reviewRounds ?? '') + (s.reviewStatus ?? '') + s.members.map((m) => m.name + m.status + (m.summary ?? '')).join('|')).join('\u0001')
    + w.status + (w.usd ?? 0) + (w.template ?? '') + (w.budgetUsd ?? '') + (w.reviewRounds ?? '') + (w.deliverables ?? '') + (w.stoppedReason ?? '');
}

function buildWorkflowCard(w: WorkflowState): HTMLElement {
  const el = document.createElement('div');
  el.className = 'step workflow-card';
  // 内容签名:增量更新用(状态/摘要变化才重建)
  el.dataset.sig = workflowCardSig(w);
  const det = document.createElement('details');
  det.open = w.status === 'running'; // 运行中展开,结束后收起(用户可点开)
  const summary = document.createElement('summary');
  const doneStages = w.stages.filter((s) => s.status === 'done').length;
  const failedStages = w.stages.filter((s) => s.status === 'failed').length;
  const totalMembers = w.stages.reduce((n, s) => n + s.members.length, 0);
  const statusIcon = w.status === 'running'
    ? '<span class="todo-spin"></span>'
    : w.status === 'done' ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>')
    : w.status === 'cancelled' ? svg('<circle cx="12" cy="12" r="8"/>')
    : svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>');
  // 团队进化 4:模板/领域标签 + 成本/预算 + 评审打回轮次 + 交付物数量
  const tag = w.template ? `<span class="wf-tag">${esc(w.template)}${w.domain ? ` · ${esc(w.domain)}` : ''}</span>` : '';
  const budgetText = w.budgetUsd && w.budgetUsd > 0 ? `/${w.budgetUsd.toFixed(2)}` : '';
  const reviewText = (w.reviewRounds ?? 0) > 0 ? ` · 评审打回 ${w.reviewRounds} 轮` : '';
  const delivText = (w.deliverables ?? 0) > 0 ? ` · 交付物 ${w.deliverables}` : '';
  summary.innerHTML = `<span class="name">${statusIcon} ${esc(w.title)}</span>${tag}` +
    `<span class="wf-sum">${doneStages}/${w.stages.length}${failedStages ? ` · ${failedStages} ${sv.xCircle}` : ''} · ${totalMembers} agents${w.usd > 0 || budgetText ? ` · $${w.usd.toFixed(4)}${budgetText}` : ''}${reviewText}${delivText}</span>`;
  det.appendChild(summary);
  // 团队预算耗尽/叫停提示(团队进化 4)
  if (w.stoppedReason) {
    const notice = document.createElement('div');
    notice.className = 'wf-notice';
    notice.textContent = `⚠ ${w.stoppedReason}`;
    det.appendChild(notice);
  }

  const timeline = document.createElement('div');
  timeline.className = 'wf-timeline';
  w.stages.forEach((stage, si) => {
    const row = document.createElement('div');
    row.className = `wf-stage wf-stage-${stage.status}`;
    // 阶段头:序号节点 + 阶段名 + 状态
    const head = document.createElement('div');
    head.className = 'wf-stage-head';
    const node = document.createElement('span');
    node.className = 'wf-node';
    node.textContent = String(si + 1);
    head.appendChild(node);
    const label = document.createElement('span');
    label.className = 'wf-stage-label';
    label.textContent = stage.label;
    head.appendChild(label);
    const st = document.createElement('span');
    st.className = 'wf-stage-status';
    st.innerHTML = stage.status === 'running' ? '<span class="todo-spin"></span>'
      : stage.status === 'done' ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>')
      : stage.status === 'failed' ? svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>')
      : svg('<circle cx="12" cy="12" r="8"/>');
    head.appendChild(st);
    // 团队进化 4:评审结论徽标(打回轮次 / 未通过)
    if (stage.reviewStatus === 'exhausted') {
      const rv = document.createElement('span');
      rv.className = 'wf-stage-review wf-review-fail';
      rv.textContent = `评审未通过${stage.reviewRounds ? ` · 打回 ${stage.reviewRounds} 轮` : ''}`;
      head.appendChild(rv);
    } else if ((stage.reviewRounds ?? 0) > 0) {
      const rv = document.createElement('span');
      rv.className = 'wf-stage-review';
      rv.textContent = `评审通过 · 打回 ${stage.reviewRounds} 轮`;
      head.appendChild(rv);
    }
    row.appendChild(head);
    // 成员胶囊网格
    if (stage.members.length) {
      const grid = document.createElement('div');
      grid.className = 'wf-members';
      for (const m of stage.members) {
        const chip = document.createElement('span');
        chip.className = `wf-chip wf-chip-${m.status}`;
        chip.title = `${m.name} · ${m.role}${m.summary ? `\n${m.summary}` : ''}`;
        const dot = document.createElement('span');
        dot.className = 'wf-chip-dot';
        chip.appendChild(dot);
        const nm = document.createElement('span');
        nm.className = 'wf-chip-name';
        nm.textContent = m.name;
        chip.appendChild(nm);
        if (m.status === 'running') {
          const spin = document.createElement('span');
          spin.className = 'todo-spin';
          chip.appendChild(spin);
        } else if (m.status === 'done') {
          chip.insertAdjacentHTML('beforeend', svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 11, 11));
        } else if (m.status === 'failed') {
          chip.insertAdjacentHTML('beforeend', svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>', 11, 11));
        }
        grid.appendChild(chip);
      }
      row.appendChild(grid);
    }
    timeline.appendChild(row);
  });
  det.appendChild(timeline);
  el.appendChild(det);
  return el;
}

// ── 产物图片提取(WorkBuddy 式内联预览的数据源)──
// Media path extraction for inline step previews.
// 场景:write_file 写出 png / shell 脚本 print 产物路径 / screenshot_window 返回落盘路径。
// 规则:args.path 命中图片扩展 → 直接采用(最高置信);否则从 result 文本里正则捞
// 「含路径分隔符 + 图片扩展名」的 token(result 里的 "已写入 /a/b.png (123 字节)" 等)。
// 去重 + 过滤明显的非产物(媒体读失败时 UI 自动移除占位,所以宁可多捞不可漏)。
const MEDIA_EXTS_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

function extractMediaPaths(s: { name: string; args: string; result: string }): string[] {
  const out: string[] = [];
  const push = (p: string): void => {
    // 剥掉尾随标点/包裹符: (a.png) "a.jpg", `a.webp` → 干净路径
    const clean = p.replace(/^[("'`<]+/, '').replace(/[)"'`>,.;:]+$/, '').trim();
    if (clean && MEDIA_EXTS_RE.test(clean) && !out.includes(clean)) out.push(clean);
  };
  // 1) args.path(写文件类工具,最高置信)
  try {
    const ap = String(JSON.parse(s.args)?.path ?? '');
    if (ap) push(ap);
  } catch { /* 流式中间态 args 不完整 */ }
  // 2) result 文本里的路径 token:含路径分隔符的绝对/相对路径(高置信)。
  //    先捞引号/括号包裹的整段(空格路径「Application Support/...」不切断),再兜底按空白切。
  //    首尾包裹符 (( [ " ' ` )剥掉再判断 —— 「(build/icon-256.png)」「"hero.jpg",」是常见排版。
  //    无引号的空格路径接受截断:读盘失败自动移除,不产生死图。
  const seenToken = new Set<string>();
  const tokens: string[] = [];
  // 先跑截图回执锚点,再 quoted-strip:quoted 正则会把「(md5:abc)」当括号段剥掉,
  // 锚点的右边界就没了 —— 顺序不可对调。
  // Run the screenshot-receipt anchor BEFORE quoted-strip: the bracket pass eats "(md5:...)".
  let rest = s.result;
  {
    const m = rest.match(/(?:已存|saved|stored)[^:\n:]*[:：]\s*(.+?)\s*\(md5:/i);
    if (m) {
      const p = m[1].trim().replace(/^[({["'`]+|[)\}"'`,.;:]+$/g, '');
      if (p && MEDIA_EXTS_RE.test(p) && !seenToken.has(p)) { seenToken.add(p); tokens.push(p); rest = rest.replace(m[0], ' '); }
    }
  }
  // quoted/bracketed 整段(内部可含空格):"(Application Support/x.png)" 、'"a b.png"'
  const quoted = rest.match(/"([^"\n]{1,300})"|\(([^()\n]{1,300})\)|\[([^\[\]\n]{1,300})\]/g) ?? [];
  for (const q of quoted) {
    const inner = q.slice(1, -1).trim();
    if (inner && MEDIA_EXTS_RE.test(inner) && !seenToken.has(inner)) { seenToken.add(inner); tokens.push(inner); }
    // 已收整段从原文剔除,防空白切分把 "Application Support/x.png" 切成假路径重复收集
    rest = rest.replace(q, ' ');
  }
  for (const raw of rest.split(/[\s|]+/)) {
    if (!raw) continue;
    const stripped = raw.replace(/^[({\["'`]+|[)\}\]"'`,.;:]+$/g, '');
    if (stripped && !seenToken.has(stripped)) { seenToken.add(stripped); tokens.push(stripped); }
  }
  for (const tok of tokens) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) continue; // URL(scheme://)不是文件路径
    if (!/[\\/]/.test(tok)) continue;
    if (MEDIA_EXTS_RE.test(tok)) push(tok);
  }
  // 3) 裸文件名兜底:agent 输出常写 "duo_final_sheet.png 2007×2853"、
  //    "产物: a.png b.png"(无分隔符)。裸名 + 图片扩展也捞,媒体读按 cwd 解析;
  //    读不到自动移除,不产生死图。排除 URL(http)与已捞过的。
  if (out.length < 6) {
    for (const tok of tokens) {
      if (/^[a-z]+:\/\//i.test(tok) || /[\\/]/.test(tok)) continue;
      if (MEDIA_EXTS_RE.test(tok) && tok.length > 4) {
        const clean = tok.replace(/[)"'`>,.;:]+$/, '');
        if (clean && MEDIA_EXTS_RE.test(clean) && !out.includes(clean)) {
          out.push(clean);
          if (out.length >= 6) break;
        }
      }
    }
  }
  return out;
}

// ── 产物缩略图网格(WorkBuddy 式「做完直接可见」的渲染器,step 卡与聚合卡共用)──
// Media grid renderer shared by single step cards and aggregate cards.
// 懒加载:入场后一帧再拉 base64;读盘失败/非图 → 原子移除,空网格自清。
// 相对路径按当前会话 cwd 解析(与 fileDrawer 同口径)。上限 6 张防 DOM 爆炸。
function attachMediaGrid(host: HTMLElement, mediaPaths: string[]): void {
  const grid = document.createElement('div');
  grid.className = 'step-media';
  const curCwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
  const loaded: string[] = []; // 已成功加载的 dataUrl(按网格顺序)→ 画廊灯箱共用序列
  for (const mp of mediaPaths.slice(0, 6)) {
    const fig = document.createElement('button');
    fig.className = 'step-media-item';
    fig.title = mp;
    fig.innerHTML = '<span class="step-media-ph"></span>';
    // 懒加载:入场后再拉 base64(避免一次渲染几十张卡时全部读盘)。
    // Lazy: fetch base64 after paint, not during render.
    requestAnimationFrame(() => {
      void window.kinet.mediaRead(mp, curCwd || undefined).then(r => {
        if (!r.ok || !r.dataUrl) { fig.remove(); if (!grid.children.length) grid.remove(); return; }
        const img = document.createElement('img');
        img.src = r.dataUrl;
        img.alt = mp.split(/[\\/]/).pop() || mp;
        loaded.push(r.dataUrl);
        const at = loaded.length - 1;
        img.onclick = () => openImgLightbox(loaded.slice(), at); // 画廊:整组可翻
        fig.replaceChildren(img);
      }).catch(() => { fig.remove(); if (!grid.children.length) grid.remove(); });
    });
    grid.appendChild(fig);
  }
  host.appendChild(grid);
}

function renderStep(s: { name: string; args: string; result: string; durationMs?: number; pending?: boolean; interrupted?: boolean; images?: string[]; startId?: string }, live = false): HTMLElement {
  const el = document.createElement('div');
  el.className = 'step';
  // pending:流式期间(live)→ spinner 转圈;非流式(取消/重渲染/历史)→ 按中断处理,
  // 否则取消路径(不走 done/error 事件)的残留 pending 卡会永远转圈。
  const isPending = !!s.pending && live;
  const isInterrupted = (!!s.pending && !live) || !!s.interrupted;
  if (isPending) el.classList.add('running');
  // data-name:pending→done 原位替换时检测「同名三连 → 收聚合」用;
  // data-i:增量路径的 steps 下标锚(全量重建路径由调用方另行覆盖)。
  // data-name/data-i: for in-place pending→done swap and tri-run collapse detection.
  el.dataset.name = s.name;
  if (s.startId) { el.dataset.sid = s.startId; el.dataset.pending = s.pending ? '1' : '0'; }
  const status = isPending ? 'ok' : isInterrupted ? 'warn' : stepStatusOf(s.result);
  if (status === 'err') el.classList.add('step-err');
  else if (status === 'warn') el.classList.add('step-warn');
  const det = document.createElement('details');
  // V3 deep 规划:submit_plan 工具事件 → 结构化 DAG 卡(阶段分组 + 依赖),不再展示裸 JSON args
  if (s.name === 'submit_plan' || s.name.endsWith('submit_plan')) {
    try {
      const plan = JSON.parse(s.args) as { goal?: string; nodes?: unknown };
      if (Array.isArray(plan.nodes) && plan.nodes.length) return renderPlanCard(plan);
    } catch { /* args 非 JSON → 走通用工具卡渲染 */ }
  }
  // workflow_run 工具卡 → 收起为一行摘要(阶段/成员可视化已由 workflow 事件卡承担,避免重复噪声)。
  // 只在「工作流卡已存在时」收起;否则(事件丢失/旧数据)保留通用卡,信息不丢。
  if ((s.name === 'workflow_run' || s.name.endsWith('workflow_run')) && !s.pending) {
    const turnEl0 = document.querySelector('.turn');
    if (turnEl0?.querySelector('.workflow-card')) {
      const el = document.createElement('div');
      el.className = 'step';
      const det = document.createElement('details');
      const summary = document.createElement('summary');
      const status = stepStatusOf(s.result);
      if (status === 'err') el.classList.add('step-err');
      summary.innerHTML = `<span class="name">${SVGI_SET.users()} workflow_run</span><span class="wf-tool-sum">${esc((s.result.match(/# 工作流「(.+?)」/) ?? [])[1] ?? '')} · ${Math.round((s.durationMs ?? 0) / 1000)}s</span>`;
      det.appendChild(summary);
      const body = document.createElement('div');
      body.className = 'ev-body';
      body.textContent = s.result.length > 3000 ? s.result.slice(0, 3000) + '…' : s.result;
      det.appendChild(body);
      el.appendChild(det);
      return el;
    }
  }
  // summary 行:spinner/状态徽章 + 工具名 + 一行摘要 + 耗时
  const sumBits: string[] = [];
  if (isPending) sumBits.push('<span class="typing step-spin"><i></i><i></i><i></i></span>');
  else if (status === 'err') sumBits.push('<span class="step-flag">✕</span>');
  else if (status === 'warn') sumBits.push('<span class="step-flag warn">!</span>');
  sumBits.push(`<span class="name">${ICON.wrench} ${esc(s.name)}</span>`);
  const summaryText = stepSummaryText(s.name, s.args);
  const dur = fmtStepDur(s.durationMs);
  sumBits.push(`<span class="sum">${esc(summaryText)}</span>`);
  // write/edit 的变更量徽章(WorkBuddy 式「+12/-3」一眼看改了多少;args 算行数,不依赖 result 文案)
  const diffBadge = diffBadgeOf(s.name, s.args);
  if (diffBadge && !isPending) sumBits.push(diffBadge);
  if (dur) sumBits.push(`<span class="dur">${esc(dur)}</span>`);
  if (isPending) sumBits.push(`<span class="dur">${esc(tr('step.running'))}</span>`);
  else if (isInterrupted) sumBits.push(`<span class="dur">${esc(tr('step.interrupted'))}</span>`);
  const summary = document.createElement('summary');
  summary.innerHTML = sumBits.join('');
  // title 用属性赋值而非字符串拼接:摘要含引号时会破坏 HTML 属性
  const sumEl = summary.querySelector('.sum') as HTMLElement | null;
  if (sumEl && summaryText) sumEl.title = summaryText;
  det.appendChild(summary);
  // 文件类工具(read_file/write_file/edit_file):args 里的 path 渲染成可点 chip,
  // 点击 → 右侧文件抽屉打开该文件(DeepSeek/Codex 式左右分屏)。
  // ⚠️ chip 挂卡根(el)而非 <details> 内:折叠态也要可见可点 ——
  // 「这个工具动过哪个文件」是扫读时最想要的信息,不该被折叠藏起来。
  // File tools: render path arg as clickable chip → open in right drawer.
  // Chip mounts on the card root (outside <details>): stays visible/clickable collapsed.
  if (s.name === 'read_file' || s.name === 'write_file' || s.name === 'edit_file') {
    try {
      const argPath = String(JSON.parse(s.args)?.path ?? '');
      if (argPath && fileDrawer) {
        const chipRow = document.createElement('div');
        chipRow.className = 'step-files step-files-root';
        const chip = document.createElement('button');
        chip.className = 'fd-chip';
        chip.title = argPath;
        const short = argPath.split(/[\\/]/).pop() || argPath;
        chip.innerHTML = `${ICON.doc}<span class="fd-chip-name">${esc(short)}</span>`;
        chip.onclick = () => { void fileDrawer?.open(argPath); };
        chipRow.appendChild(chip);
        el.appendChild(chipRow);
      }
    } catch { /* args 非 JSON(流式中间态)→ 无 chip,不影响原有渲染 */ }
  }
  // 产物内联预览(WorkBuddy 式):工具完成后,从 args/result 里提取图片路径 →
  // 直接在 step 卡内渲染缩略图网格,点击放大(灯箱)。历史 turn 重渲染同样生效(纯函数、无副作用)。
  // Inline media preview: after tool finishes, extract image paths from args/result →
  // thumbnail grid inside the step card; click to lightbox. Works for history re-renders too.
  if (!isPending) {
    const mediaPaths = extractMediaPaths(s);
    if (mediaPaths.length) {
      // 挂在 details 外(step 卡根):完成态 steps 折叠后缩略图仍可见 ——
      // 这正是「做完直接可见」的核心;details 内只留可展开的文本细节。
      // Attach outside <details>: collapsed steps still show thumbnails.
      attachMediaGrid(el, mediaPaths);
    }
  }
  // edit_file/write_file → 真 diff 视图(删行红/增行绿),替代裸 args 墙。
  // args 是结构化 JSON(old_string/new_string / content),数据现成;解析失败退回原有 args 展示。
  let diffRendered = false;
  if (s.name === 'edit_file' || s.name === 'write_file') {
    try {
      const a = JSON.parse(s.args) as { old_string?: string; new_string?: string; content?: string };
      if (s.name === 'edit_file' && typeof a.old_string === 'string' && typeof a.new_string === 'string') {
        det.appendChild(buildDiffView(a.old_string, a.new_string));
        diffRendered = true;
      } else if (s.name === 'write_file' && typeof a.content === 'string' && s.result && !s.result.includes('错误') && !s.result.includes('❌')) {
        // 新建/整体覆盖:全绿展示(失败时不渲染,避免误导)
        det.appendChild(buildDiffView('', a.content));
        diffRendered = true;
      }
    } catch { /* 流式中间态 args 不完整 → 走原样展示 */ }
  }
  // 有内容才添加区块,避免空 pre 占位 / Skip empty sections to avoid blank gray blocks
  if (s.args && !diffRendered) {
    const aLabel = document.createElement('div');
    aLabel.className = 'step-label';
    aLabel.textContent = 'Args';
    const aPre = document.createElement('pre');
    aPre.className = 'step-args';
    aPre.textContent = s.args.slice(0, 4000); // args 同步截断:write_file 等工具会把整个文件内容塞进 args(库内实测单条 50KB+)
    det.appendChild(aLabel);
    det.appendChild(aPre);
    linkifyFileRefs(aPre, { includePre: true });
  }
  const resultText = s.result.slice(0, 4000);
  if (resultText) {
    const rLabel = document.createElement('div');
    rLabel.className = 'step-label step-label-result';
    const rTxt = document.createElement('span');
    rTxt.textContent = 'Result';
    rLabel.appendChild(rTxt);
    // 逐卡复制:复制完整 result(非 4000 截断)
    const rCopy = document.createElement('button');
    rCopy.className = 'ghost step-copy';
    rCopy.title = tr('copy.text');
    rCopy.innerHTML = ICON.copy;
    rCopy.onclick = (e) => { e.stopPropagation(); copyText(s.result, rCopy); };
    rLabel.appendChild(rCopy);
    const rPre = document.createElement('pre');
    rPre.className = 'step-result';
    rPre.textContent = resultText;
    det.appendChild(rLabel);
    det.appendChild(rPre);
    linkifyFileRefs(rPre, { includePre: true });
  }
  // 截图内联(DSH 式):computer-use / read_image 的图片直接显示,点击全屏
  if (s.images?.length) {
    const row = document.createElement('div');
    row.className = 'step-imgs';
    const srcs = s.images.map(b64 => `data:image/png;base64,${b64}`);
    for (let i = 0; i < srcs.length; i++) {
      const img = document.createElement('img');
      img.className = 'step-img';
      img.loading = 'lazy';
      img.alt = `${s.name} screenshot`;
      img.src = srcs[i];
      img.onclick = () => openImgLightbox(srcs, i); // 画廊模式:从点的那张开始左右翻
      row.appendChild(img);
    }
    det.appendChild(row);
  }
  el.appendChild(det);
  return el;
}

// 流式期间增量更新:只动 head + 当前 turn 的 steps 容器 + streaming-status。
// 不重建其他 turn,避免几百轮的会话在 tool 来时全量重渲导致主线程卡死 / 空白闪屏。
// status 事件专用:同步更新 head-status 文字 + streaming-status DOM。
// 不走 debounce,避免和 token 事件的 statusNote 清除竞态(下一帧丢显示)。
function updateStreamingStatus(conv: Conversation): void {
  ensureElapsedTicker();
  renderHead(conv);
  const turnEl = document.getElementById('streaming-answer')?.closest('.turn') ?? null;
  if (!turnEl) return;
  const body = turnEl.querySelector('.ai-body');
  if (!body) return;
  const oldStatus = body.querySelector('.streaming-status');
  let heightChanged = false;
  if (conv.statusNote) {
    if (oldStatus) {
      const txt = oldStatus.querySelector('.typing-text');
      if (txt) txt.textContent = conv.statusNote;
      const meta = oldStatus.querySelector('.ss-meta');
      if (meta) meta.textContent = streamMetaText(conv);
    } else {
      // 创建 streaming-status 前,如果 #streaming-answer 里只有三点占位(无实际文本),
      // 清掉它避免双重三点。
      const ans = body.querySelector('#streaming-answer');
      if (ans && !ans.textContent && ans.querySelector('.typing')) ans.innerHTML = '';
      const ns = document.createElement('div');
      ns.className = 'streaming-status';
      ns.innerHTML = '<span class="typing"><i></i><i></i><i></i></span><span class="typing-text">' + esc(conv.statusNote) + '</span><span class="ss-meta">' + esc(streamMetaText(conv)) + '</span>';
      body.appendChild(ns);
      heightChanged = true;
    }
  } else {
    if (oldStatus) { oldStatus.remove(); heightChanged = true; }
  }
  // streaming-status 的创建/移除改变了内容高度,同步贴底。
  // ⚠️ 轻量 scrollDown,禁 scrollDownForce(status 事件在多步任务下同样高频,全量 strip 会卡死)。
  // hold(看历史/已取消)不许滚动 —— DOM 变了也不跟滚。
  if (heightChanged && userAtBottom && !scrollFrozen) {
    scrollDown();
  }
}

// Falls back to full renderMain if streaming turn element not found.
function updateLastTurnIncremental(): void {
  const conv = selectedId ? convs.get(selectedId) : undefined;
  if (!conv || !conv.turns.length) { renderMain(); return; }
  renderHead(conv);
  // 冻结期:残留 token 不再逐字重建,只有终态(done/error)才走一次(签名去重后的)重建,
  // 否则取消后每个 token 都重挂尾部 iframe/图片 → 界面持续抖。
  if (scrollFrozen) {
    const lastT = conv.turns[conv.turns.length - 1];
    if (lastT?.done || lastT?.error) renderMain();
    return;
  }
  const lastTurnIdx = conv.turns.length - 1;
  // 找到当前 streaming-answer 所在 turn(最近的那个 .turn)
  const ansEl = document.getElementById('streaming-answer');
  if (!ansEl) { renderMain(); return; }
  const turnEl = ansEl.closest('.turn') as HTMLElement | null;
  if (!turnEl) { renderMain(); return; }
  const t = conv.turns[lastTurnIdx];
  // Cancel-fix:取消路径不走 done/error 事件 → 没人触发全量 renderMain,
  // 流式态 DOM(.turn.streaming + 三点占位 + streaming-status)会原样残留。
  // 检测"DOM 仍流式但数据已终态"(t.done / status ready)→ 就地替换最后 turn,
  // 与 renderMain 冻结分支同策略:不重建整列,只换尾部,上方视口零跳动。
  if (turnEl.classList.contains('streaming') && (t.done || conv.status !== 'running')) {
    const turnsEl = document.getElementById('turns')!;
    turnsEl.replaceChild(renderTurn(conv, lastTurnIdx), turnEl);
    // 终态 markdown 重排会改变内容高度:底部跟随者贴底,hold/冻结不滚
    // (scrollDown 内部自带模式判断)。/ Final markdown re-parse changes height:
    // re-stick followers to bottom; hold/frozen untouched (scrollDown guards).
    if (userAtBottom && !scrollFrozen) scrollDown();
    return;
  }
  // steps 增量更新:只 append 新增的 step(按序号对齐),不再全量重建子树。
  // 全量 buildStepsEl 在多步任务下是 O(n²):每来一个 tool 事件就重建
  // 几十个 <details>(流式态全部展开)+ scrollDownForce 强制 reflow,长任务直接卡死。
  // Incremental steps update: append only new steps instead of rebuilding the subtree.
  const oldSteps = turnEl.querySelector('.steps-wrap');
  if (t.steps.length) {
    if (oldSteps) {
      const inner = oldSteps.querySelector('.steps') as HTMLElement | null;
      let have = lastCoveredIdx(oldSteps as HTMLElement);
      if (inner && have >= 0 && t.steps.length > have) {
        // 流式聚合增量:先看末卡是不是可吸收的聚合卡(tail 标记),是且新段同名 → 直接吸收
        // (O(1),不建 DOM);否则按 run-length 补挂,连续同名 ≥3 建聚合卡。
        // Incremental: absorb into tail agg card if same name (O(1)); else run-length append.
        const tailAgg = inner.lastElementChild as HTMLElement | null;
        const firstNew = t.steps[have];
        const tailAggName = (tailAgg?.querySelector('.agg-label')?.textContent ?? '').replace(/\s*×.*$/, '').trim();
        if (tailAgg?.dataset.tail === '1' && firstNew && firstNew.name === tailAggName) {
          // 只累加聚合卡自身覆盖区间 [from..end] 的耗时,别把前面无关步骤算进来;
          // count = 新末下标 - from + 1
          const from = Number(tailAgg.dataset.from ?? tailAgg.dataset.to ?? '0');
          const slice = t.steps.slice(from);
          const totalMs = slice.reduce((acc, x) => acc + (x.durationMs ?? 0), 0);
          absorbIntoAggCard(tailAgg, firstNew.name, t.steps.length - from, totalMs, slice);
        } else {
          appendStepsRunLength(inner, t.steps.slice(have), have, t.steps.length);
        }
        // 概要计数同步(steps.length 变化)
        const cnt = oldSteps.querySelector('.steps-count');
        if (cnt) cnt.innerHTML = `${sv.wrench} ${stepsSummaryLabel(t.steps)}`;
      } else if (!inner || have < 0) {
        // 无 inner(异常)或旧 DOM 无区间标记(历史渲染产物)→ 全量重建,一次付清对齐成本
        const fresh = buildStepsEl(t.steps, true);
        oldSteps.replaceWith(fresh);
      }
      // pending → done 原位替换:tool_start 挂的 spinner 卡在结果到达后换成成品卡。
      // 卡片带覆盖区间标记:单卡 data-i=N,聚合卡 data-from/to=[a,b] — 按 data-i 对齐,不再依赖序号漂移。
      // Pending→done in-place swap keyed on data-i (stable across agg cards).
      const stepsInner = oldSteps?.querySelector('.steps') ?? turnEl.querySelector('.steps');
      if (stepsInner) {
        for (const card of Array.from(stepsInner.children) as HTMLElement[]) {
          if (card.dataset.pending !== '1') continue;
          const idx = card.dataset.i != null ? Number(card.dataset.i) : -1;
          if (idx >= 0 && idx < t.steps.length && !t.steps[idx].pending) {
            // 前两张卡与将转正卡同名三连 → 全量重建收聚合(聚合后卡数少,重建廉价)。
            // data-name 由 renderStep 统一打,聚合卡无 data-name 不参与三连。
            const sibs = Array.from(stepsInner.children);
            const pos = sibs.indexOf(card);
            const prev2 = sibs.slice(Math.max(0, pos - 2), pos);
            if (prev2.length === 2 && prev2.every((p) => (p as HTMLElement).dataset.name === t.steps[idx].name)) {
              oldSteps.replaceWith(buildStepsEl(t.steps, true));
              break;
            }
            const fresh = renderStep(t.steps[idx], true);
            fresh.dataset.i = String(idx);
            card.replaceWith(fresh);
          }
        }
      }
    } else {
      const fresh = buildStepsEl(t.steps, true); // 流式增量:始终展开
      turnEl.querySelector('.ai-body')?.prepend(fresh);
    }
  } else if (oldSteps) {
    oldSteps.remove();
  }
  // 任务清单卡增量更新:todo_write 事件到达 → t.todos 变化 → 按签名替换(清单小,重建成本低)。
  const oldTodoCard = turnEl.querySelector('.todo-card');
  const todoSig = t.todos?.length ? t.todos.map((x) => x.status + x.content).join('\u0001') : '';
  if (todoSig) {
    if (!oldTodoCard || (oldTodoCard as HTMLElement).dataset.sig !== todoSig) {
      const fresh = buildTodoCard(t.todos!);
      // 保留用户手动展开/收起状态:内容重建不应弹回展开(与 workflow-card 同模式)
      // Preserve the user's manual collapse across sig-based rebuilds (same pattern as workflow-card).
      const oldDet = oldTodoCard?.querySelector('details');
      if (oldDet) { (fresh.querySelector('details') as HTMLDetailsElement).open = (oldDet as HTMLDetailsElement).open; }
      oldTodoCard ? oldTodoCard.replaceWith(fresh) : turnEl.querySelector('.ai-body')?.prepend(fresh);
    }
  } else if (oldTodoCard) {
    oldTodoCard.remove();
  }
  // 工作流卡增量更新:workflow_run 状态推进 → t.workflow 变化 → 按签名替换(同 todo 模式)。
  const oldWfCard = turnEl.querySelector('.workflow-card');
  const wfSig = t.workflow ? workflowCardSig(t.workflow) : '';
  if (wfSig) {
    if (!oldWfCard || (oldWfCard as HTMLElement).dataset.sig !== wfSig) {
      const fresh = buildWorkflowCard(t.workflow!);
      // 保留用户手动展开/收起状态:新卡默认开(运行中),若旧卡已存在且被收起则继承
      const oldDet = oldWfCard?.querySelector('details');
      if (oldDet && oldWfCard) { (fresh.querySelector('details') as HTMLDetailsElement).open = oldDet.open; }
      oldWfCard ? oldWfCard.replaceWith(fresh) : turnEl.querySelector('.ai-body')?.prepend(fresh);
    }
  } else if (oldWfCard) {
    oldWfCard.remove();
  }
  // 同步 streaming-status(toggle based on conv.statusNote)。
  const oldStatus = turnEl.querySelector('.streaming-status');
  const wantStatus = conv.statusNote;
  if (wantStatus && !oldStatus) {
    // 创建 streaming-status 前,清掉 #streaming-answer 里的三点占位(避免双重三点)。
    const ans = turnEl.querySelector('#streaming-answer');
    if (ans && !ans.textContent && ans.querySelector('.typing')) ans.innerHTML = '';
    const ns = document.createElement('div');
    ns.className = 'streaming-status';
    ns.innerHTML = '<span class="typing"><i></i><i></i><i></i></span><span class="typing-text">' + esc(conv.statusNote ?? '') + '</span>';
    turnEl.querySelector('.ai-body')?.appendChild(ns);
  } else if (!wantStatus && oldStatus) {
    oldStatus.remove();
  } else if (wantStatus && oldStatus) {
    const txt = oldStatus.querySelector('.typing-text');
    if (txt) txt.textContent = conv.statusNote ?? '';
  }
  // DOM 结构改变(steps 重建 / streaming-status 增删)后,同步贴底。
  // ⚠️ 必须走轻量 scrollDown(clampedBottom 只量最后一个子元素),不能用 scrollDownForce:
  // scrollDownForce → snapToBottomReal 会遍历全部 .turn 做 getBoundingClientRect + 2 次强制 reflow,
  // 多步任务(DAG 几十步、每步多个 tool 事件)下每个 tool/cost 事件触发一次全量 strip 循环,
  // 长会话几百 turn → O(n) reflow 风暴,主线程直接卡死。
  // hold(看历史/已取消)不滚 —— scrollDown 自身判 viewMode。
  // In-stream incremental scroll MUST use the light path (clampedBottom measures only the
  // last child). scrollDownForce's snapToBottomReal walks every .turn with getBoundingClientRect
  // + 2 forced reflows — one per tool/cost event in a multi-step task → O(n) reflow storm → UI freeze.
  if (userAtBottom && !scrollFrozen) scrollDown();
}

// 流式 token:增量追加(不全量重设 textContent,避免长答案 O(n²) 重渲)。
// 流式 markdown 渲染:累积原始文本 + rAF 节流 innerHTML 重渲染。
// 核心问题:每次 token 到来如果立即 innerHTML = md(text),高频(20-50/s)下会卡。
// 方案:用 streamRawText 累积原始文本,streamAppend 只追加到 buffer,
// rAF 每帧最多做一次 md(buffer) → innerHTML 替换。
let streamRawText = '';
let streamRenderScheduled = false;
// ── 稳定前缀渲染 / Stable-prefix streaming render ──
// 每帧全量 md(buffer) 会让「未闭合语法」反复变形:段落先按两段渲染、
// 换行到达后合并成一段(margin 消失),标题/围栏/列表成形时块高度再变。
// 贴底滚动下,块高度任何一次回缩都把整个会话往上弹 → 上下抖动。
// 这与滚动时机无关(滚动是幂等贴底的),根源是内容高度震荡。
// 方案:buffer 切成「已完成块前缀」+「未闭合尾部」。前缀只 parse 一次
// (高度单调不回缩),尾部按纯文本逐帧追加;done 后 renderTurn 走完整 md。
// Full-buffer md() each frame re-parses open syntax: paragraphs merge when
// the newline lands (margin collapses), headings/fences re-shape — block
// heights oscillate, and bottom-locked scroll turns every shrink into a
// bounce. Split into a completed prefix (parsed once, monotonic height)
// plus a plain-text tail; the final md() still runs on done.
let streamStableLen = 0;   // 已闭合前缀的字符边界(最后一个围栏外空行后)
let streamMdLen = 0;       // 已转成 HTML 的字符数(== 前缀 DOM 已覆盖范围)
let streamScanPos = 0;     // 增量扫描位置
let streamInFence = false; // 扫描点是否处于 ``` / ~~~ 围栏内
let streamTailEl: HTMLElement | null = null; // 尾部纯文本节点(只改 textContent,不重建)

// ── 通用右键菜单(turn 级):复用 .ctx-menu 样式,动态构建,点击外部关闭 ──
function showMenuAt(items: Array<{ label: string; danger?: boolean; fn: () => void }>, x: number, y: number): void {
  document.querySelector('.ctx-menu.ctx-turn-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu ctx-turn-menu';
  for (const it of items) {
    const b = document.createElement('button');
    b.className = 'ctx-item' + (it.danger ? ' ctx-danger' : '');
    b.textContent = it.label;
    b.onclick = () => { menu.remove(); cleanup(); it.fn(); };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const cleanup = (): void => document.removeEventListener('mousedown', onDoc);
  const onDoc = (ev: MouseEvent): void => {
    if (!menu.contains(ev.target as Node)) { menu.remove(); cleanup(); }
  };
  document.addEventListener('mousedown', onDoc);
  requestAnimationFrame(() => {
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 4) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
  });
}

// 从某条 turn 处分叉:main 复制该 turn 及之前的历史为新会话,切过去继续
async function forkFromTurn(convId: string, turnId: string): Promise<void> {
  const conv = await api.forkConversation(convId, turnId);
  if (!conv) { uxToast.err(tr('toast.error')); return; }
  convs.set(conv.id, conv);
  if (!order.includes(conv.id)) order.unshift(conv.id);
  selectedId = conv.id;
  renderSidebar();
  showChat();
  uxToast.info(tr('turn.forked'));
}

// ── @ 文件引用自动补全:输入 @ 触发,cwd 相对路径逐级补全(mousedown 防抖与 slash 菜单同款)──
const atMenu = { open: false, items: [] as Array<{ name: string; isDir: boolean; rel: string }>, sel: 0, tokenStart: -1, dirPart: '' };
let atHolding = false; // mousedown 选标签时抑制 blur 关闭
let atDebounce: ReturnType<typeof setTimeout> | null = null;

function atMenuEl(): HTMLElement { return document.getElementById('at-menu')!; }

function closeAtMenu(): void {
  atMenu.open = false;
  atMenuEl().hidden = true;
}

function atInsert(entry: { name: string; isDir: boolean }): void {
  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  const rel = atMenu.dirPart + entry.name + (entry.isDir ? '/' : '');
  const pos = composer.selectionStart ?? composer.value.length;
  composer.value = composer.value.slice(0, atMenu.tokenStart + 1) + rel + composer.value.slice(pos);
  const np = atMenu.tokenStart + 1 + rel.length;
  composer.setSelectionRange(np, np);
  autosize(composer);
  closeAtMenu();
  composer.focus();
  if (entry.isDir) void handleAtMenu(); // 选了目录 → 立刻续补下一级
}

async function handleAtMenu(): Promise<void> {
  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  const conv = selectedId ? convs.get(selectedId) : undefined;
  const pos = composer.selectionStart ?? 0;
  const before = composer.value.slice(0, pos);
  const m = before.match(/(^|\s)@([^\s@]*)$/);
  if (!m || !conv?.cwd) { closeAtMenu(); return; }
  const typed = m[2];
  atMenu.tokenStart = pos - typed.length - 1;
  const slash = typed.lastIndexOf('/');
  const dirPart = slash >= 0 ? typed.slice(0, slash + 1) : '';
  const namePart = (slash >= 0 ? typed.slice(slash + 1) : typed).toLowerCase();
  const abs = dirPart ? conv.cwd.replace(/[\\/]+$/, '') + '/' + dirPart : conv.cwd;
  const r = await api.listDir(abs);
  if (!r.ok || !r.entries?.length) { closeAtMenu(); return; }
  atMenu.dirPart = dirPart;
  atMenu.items = r.entries
    .filter((e) => !e.name.startsWith('.') && e.name.toLowerCase().includes(namePart))
    .sort((x, y) => (x.isDir === y.isDir ? x.name.localeCompare(y.name) : x.isDir ? -1 : 1))
    .slice(0, 20)
    .map((e) => ({ name: e.name, isDir: e.isDir, rel: dirPart + e.name }));
  if (!atMenu.items.length) { closeAtMenu(); return; }
  atMenu.open = true;
  atMenu.sel = 0;
  const el = atMenuEl();
  el.innerHTML = '';
  atMenu.items.forEach((it, i) => {
    const row = document.createElement('button');
    row.className = 'slash-item' + (i === 0 ? ' sel' : '');
    row.innerHTML = `<span class="ctx-ico">${it.isDir ? ICON.folder : ICON.doc}</span><span>${esc(atMenu.dirPart + it.name)}</span>`;
    row.onmousedown = () => { atHolding = true; atInsert(it); setTimeout(() => { atHolding = false; }, 20); };
    el.appendChild(row);
  });
  el.hidden = false;
}

function atMove(dir: 1 | -1): void {
  if (!atMenu.open || !atMenu.items.length) return;
  atMenu.sel = (atMenu.sel + dir + atMenu.items.length) % atMenu.items.length;
  const rows = atMenuEl().querySelectorAll('.slash-item');
  rows.forEach((r) => r.classList.remove('sel'));
  rows[atMenu.sel]?.classList.add('sel');
  rows[atMenu.sel]?.scrollIntoView({ block: 'nearest' });
}

// ── 快捷键速查表(? 呼出)──
// ↑/↓ 在侧栏会话列表上移动选择(shell 习惯)。offsetParent 过滤自动跳过折叠分组里的隐藏项;
// clamp 不回绕(与上下键直觉一致)。
// ↑/↓ moves the selection across visible conversation items in the sidebar (shell habit).
// offsetParent filter skips items hidden inside collapsed groups; clamp, no wraparound.
function sidebarStep(delta: 1 | -1): void {
  const lis = Array.from(document.querySelectorAll<HTMLElement>('#conv-list li[data-cid]'))
    .filter((li) => li.offsetParent !== null);
  if (!lis.length) return;
  const cur = lis.findIndex((li) => li.dataset.cid === selectedId);
  // 当前不在列表(如被过滤)→ 落第一个;否则相邻移动。
  const next = lis[Math.min(lis.length - 1, Math.max(0, cur < 0 ? 0 : cur + delta))];
  if (!next || next.dataset.cid === selectedId) return;
  selectedId = next.dataset.cid!;
  showChat();
  // active 高亮就地更新,避免全量重建;并保证目标条目可见。
  document.querySelectorAll('#conv-list li.active').forEach((el) => el.classList.remove('active'));
  next.classList.add('active');
  next.scrollIntoView({ block: 'nearest' });
}

function showShortcutsSheet(): void {
  document.querySelector('.sheet-overlay')?.remove();
  const ov = document.createElement('div');
  ov.className = 'sheet-overlay';
  const rows: Array<[string, string]> = [
    ['Ctrl/⌘ K', tr('keys.palette')],
    ['Ctrl/⌘ P', tr('keys.channels')],
    ['Ctrl/⌘ F', tr('keys.search')],
    ['↑ (composer 空)', tr('keys.recallLast')],
    ['↑ / ↓ (侧栏)', tr('keys.sidebarNav')],
    ['⌥↑ / ⌥↓', tr('keys.sidebarNavAlt')],
    ['Enter / Shift+Enter', tr('keys.enter')],
    ['Esc', tr('keys.esc')],
    ['?', tr('keys.help')],
    ['F8 / F9', tr('keys.debug')],
  ];
  ov.innerHTML = `<div class="sheet-card"><h3>⌨️ ${esc(tr('keys.title'))}</h3>` +
    rows.map(([k, v]) => `<div class="sheet-row"><span class="sheet-key">${esc(k)}</span><span>${esc(v)}</span></div>`).join('') +
    `</div>`;
  ov.onclick = (e) => { if (e.target === ov) ov.remove(); };
  document.body.appendChild(ov);
}

// ── 命令面板(Ctrl/Cmd+K,DSH 式)──
// 动作源:视图切换 / 设置各 tab / 新建会话 / 当前会话切引擎 / 只看运行中 / 斜杠技能。
// 模糊过滤:子串命中即可,前缀命中排前。↑↓ 选择,Enter 执行,Esc 关闭。
type PaletteAction = { label: string; hint?: string; run: () => void };
let paletteSel = 0;
let paletteFiltered: PaletteAction[] = [];

function paletteEl(): HTMLElement { return document.getElementById('palette')!; }

function buildPaletteActions(): PaletteAction[] {
  const acts: PaletteAction[] = [];
  const click = (id: string): void => document.getElementById(id)?.click();
  // 视图
  const views: Array<[string, string, string]> = [
    ['palette.chat', 'chat', ''],
    ['wb.title', 'wb', 'rail-wb'],
    ['pipeline.title', 'pipeline', 'm-pipeline'],
    ['templates.title', 'templates', 'm-templates'],
    ['cost.title', 'cost', 'm-cost'],
    ['sidebar.moreTimeline', 'timeline', 'm-timeline'],
    ['town.title', 'town', 'm-town'],
    ['sidebar.moreNexus', 'nexus', 'm-nexus'],
    ['settings.title', 'settings', 'rail-settings'],
  ];
  for (const [key, _id, btn] of views) {
    acts.push({
      label: tr(key),
      hint: tr('palette.views'),
      run: () => { if (btn) click(btn); else showChat(); },
    });
  }
  // 设置各 tab:先进设置页,再模拟点 tab
  const tabs: Array<[string, string]> = [
    ['model', 'settings.tab.model'], ['appearance', 'settings.tab.appearance'], ['engine', 'settings.tab.engine'],
    ['advanced', 'settings.tab.advanced'], ['security', 'settings.tab.security'], ['messaging', 'settings.tab.messaging'], ['plugins', 'settings.tab.plugins'],
    ['skills', 'settings.tab.skills'],
    ['goal', 'settings.tab.goal'], ['mesh', 'settings.tab.mesh'],
  ];
  for (const [tab, key] of tabs) {
    acts.push({
      label: `${tr('settings.title')} → ${tr(key)}`,
      hint: tr('palette.views'),
      run: () => {
        void showSettings();
        requestAnimationFrame(() => document.querySelector<HTMLElement>(`.s-tab[data-stab="${tab}"]`)?.click());
      },
    });
  }
  // 会话动作
  acts.push({ label: '＋ ' + tr('sidebar.newSession'), run: () => click('btn-new') });
  acts.push({ label: tr('sidebar.runningFilter'), run: () => click('sb-running-filter') });
  // 高频工具
  acts.push({ label: tr('head.clear'), hint: tr('palette.views'), run: () => click('btn-clear') });
  acts.push({ label: tr('head.ctxInspectorTitle'), hint: tr('palette.views'), run: () => click('btn-ctx-inspector') });
  // 聊天内 Tab(文件/Git/规则/预览/Team)
  const chatTabs: Array<[string, string]> = [
    ['tabs.files', 'tab-files'], ['tabs.git', 'tab-git'], ['tabs.rules', 'tab-rules'],
    ['tabs.preview', 'tab-preview'], ['tabs.team', 'tab-team'],
  ];
  const tabBtnToShow: Record<string, 'chat' | DockTab> = {
    'tab-files': 'files', 'tab-git': 'git', 'tab-rules': 'rules', 'tab-preview': 'preview', 'tab-team': 'team',
  };
  for (const [key, btn] of chatTabs) {
    acts.push({ label: tr(key), hint: tr('tabs.chat'), run: () => {
      showChat();
      if (btn === 'tab-preview') openPreviewPane();
      else showTab(tabBtnToShow[btn] ?? 'chat');
    } });
  }
  // Git 动作(按钮在 Git 面板里;先展开面板再点)
  const gitActs: Array<[string, string]> = [
    ['git.actStageAll', 'gh-stage-all'], ['git.actCommit', 'gh-commit'],
    ['git.actPull', 'gh-pull'], ['git.actPush', 'gh-push'],
  ];
  for (const [key, btn] of gitActs) {
    acts.push({ label: `Git: ${tr(key)}`, hint: tr('tabs.git'), run: () => { showChat(); showTab('git'); requestAnimationFrame(() => click(btn)); } });
  }
  // 上下文模式切换(独立取 conv:此段在 engine 段的 const conv 声明之前)
  const convNow = selectedId ? convs.get(selectedId) : undefined;
  if (convNow) {
    for (const m of CONTEXT_MODES) {
      if (m === convNow.contextMode) continue;
      acts.push({
        label: `${tr('ctxMode.title')}: ${tr('ctxMode.' + m)}`,
        hint: convNow.customTitle ?? undefined,
        run: () => { void api.setContextMode(convNow.id, m); convNow.contextMode = m; renderHead(convNow); },
      });
    }
  }
  // 最近会话(当前会话除外,取最近 5 个)
  {
    const recent = order.filter((id) => id !== selectedId && convs.get(id)).slice(0, 5);
    for (const id of recent) {
      const c = convs.get(id)!;
      const title = c.customTitle || c.firstPrompt?.slice(0, 40) || tr('head.newConv');
      acts.push({
        label: tr('conv.select') + ': ' + title,
        hint: projName(c.cwd),
        run: () => {
          selectedId = id;
          showChat();
          document.querySelectorAll('#conv-list li.active').forEach((el) => el.classList.remove('active'));
          document.querySelector(`#conv-list li[data-cid="${CSS.escape(id)}"]`)?.classList.add('active');
        },
      });
    }
  }
  // 当前会话切引擎(不弹确认 — 面板场景下默认用户知道自己在干什么;有上下文丢失风险时仍走 head 下拉)
  const conv = selectedId ? convs.get(selectedId) : undefined;
  if (conv) {
    for (const [ek, label] of Object.entries(ENGINE_LABELS)) {
      if (ek === conv.engine) continue;
      acts.push({
        label: `${tr('head.engine')}: ${label}`,
        hint: conv.customTitle ?? undefined,
        run: () => { api.setEngine(conv.id, ek as EngineKind); conv.engine = ek as EngineKind; renderHead(conv); },
      });
    }
  }
  // 斜杠技能(异步补充,到了就重渲染列表)
  void api.listSkills().then((skills) => {
    for (const s of skills.slice(0, 60)) {
      acts.push({
        label: `/ ${s.name}`,
        hint: (s.description || '').slice(0, 70),
        run: () => {
          if (!selectedId) return;
          const c = document.getElementById('composer') as HTMLTextAreaElement;
          c.value = '/' + s.name + ' ';
          autosize(c);
          c.focus();
          showChat();
        },
      });
    }
    if (paletteEl() && !paletteEl().hidden) renderPaletteList((document.getElementById('palette-input') as HTMLInputElement).value);
  }).catch(() => {});
  return acts;
}

function paletteRecent(): string[] {
  try { return JSON.parse(localStorage.getItem('palette-recent') ?? '[]') as string[]; } catch { return []; }
}

function paletteRecord(label: string): void {
  try {
    const list = paletteRecent().filter((x) => x !== label);
    list.unshift(label);
    localStorage.setItem('palette-recent', JSON.stringify(list.slice(0, 10)));
  } catch { /* localStorage 满/禁用 → 忽略 */ }
}

function paletteScore(q: string, a: PaletteAction): number {
  const label = a.label.toLowerCase();
  const ql = q.toLowerCase();
  const recentBonus = paletteRecent().includes(a.label) ? 3 : 0; // 最近使用加权(空查询时也排前)
  if (label.startsWith(ql)) return 2 + recentBonus;
  const idx = label.indexOf(ql);
  if (idx >= 0) return 1 + (a.hint?.toLowerCase().includes(ql) ? 0.5 : 0);
  if (a.hint?.toLowerCase().includes(ql)) return 0.5;
  return -1;
}

function renderPaletteList(q: string): void {
  const list = document.getElementById('palette-list')!;
  const acts = buildPaletteActions();
  const recent = paletteRecent();
  paletteFiltered = (q.trim()
    ? acts.map((a) => ({ a, s: paletteScore(q.trim(), a) })).filter((x) => x.s > 0).sort((x, y) => y.s - x.s).map((x) => x.a)
    : [...acts].sort((x, y) => (recent.includes(y.label) ? 1 : 0) - (recent.includes(x.label) ? 1 : 0))
  ).slice(0, 30);
  paletteSel = Math.min(paletteSel, Math.max(0, paletteFiltered.length - 1));
  list.innerHTML = '';
  paletteFiltered.forEach((a, i) => {
    const row = document.createElement('div');
    row.className = 'palette-row' + (i === paletteSel ? ' sel' : '');
    const label = document.createElement('span');
    label.className = 'p-label';
    label.textContent = a.label;
    row.appendChild(label);
    if (a.hint) {
      const hint = document.createElement('span');
      hint.className = 'p-hint';
      hint.textContent = a.hint;
      row.appendChild(hint);
    }
    row.onclick = () => { paletteRecord(a.label); closePalette(); a.run(); };
    row.onmousemove = () => { if (paletteSel !== i) { paletteSel = i; list.querySelectorAll('.palette-row.sel').forEach((el) => el.classList.remove('sel')); row.classList.add('sel'); } };
    list.appendChild(row);
  });
  if (!paletteFiltered.length) {
    const none = document.createElement('div');
    none.className = 'palette-empty';
    none.textContent = tr('palette.noResults');
    list.appendChild(none);
  }
}

function openPalette(): void {
  const p = paletteEl();
  p.hidden = false;
  paletteSel = 0;
  const input = document.getElementById('palette-input') as HTMLInputElement;
  input.value = '';
  renderPaletteList('');
  input.focus();
}

function closePalette(): void {
  paletteEl().hidden = true;
}

function paletteMove(dir: 1 | -1): void {
  if (!paletteFiltered.length) return;
  paletteSel = (paletteSel + dir + paletteFiltered.length) % paletteFiltered.length;
  paletteSyncSel();
}

// Home/End 直跳首尾(⌘K 面板列表较长时省得连按 ↑↓)。
// Home/End jump straight to first/last row (long lists).
function paletteJump(which: 'home' | 'end'): void {
  if (!paletteFiltered.length) return;
  paletteSel = which === 'home' ? 0 : paletteFiltered.length - 1;
  paletteSyncSel();
}

// 渲染选中态:去旧高亮、亮新行、滚入视野(三个入口共用)。
function paletteSyncSel(): void {
  const list = document.getElementById('palette-list')!;
  list.querySelectorAll('.palette-row.sel').forEach((el) => el.classList.remove('sel'));
  const rows = list.querySelectorAll('.palette-row');
  rows[paletteSel]?.classList.add('sel');
  rows[paletteSel]?.scrollIntoView({ block: 'nearest' });
}

// ── 频道速跳面板(Ctrl/Cmd+P)──
// 项目/频道多了之后侧栏找会话的第二条路:全量会话直达,不用先滚到搜索框。
// 三路命中合并:①标题/cwd 前缀→包含打分(内存,零延迟);②FTS 正文命中(防抖 250ms 异步)。
// 命中正文的结果跳会话后自动打开会话内搜索并带入关键词,直达上下文。
type JumpItem = { cid: string; title: string; proj: string; ts: number; score: number; via: 'title' | 'body'; snippet?: string; group?: 'pin' | 'freq' | 'recent' | '' };
let jumpSel = 0;
let jumpFiltered: JumpItem[] = [];
let jumpFtsSeq = 0;          // 防竞态:旧 FTS 响应不得覆盖新结果
let jumpDebounce: ReturnType<typeof setTimeout> | null = null;
let jumpRestoreFocus: HTMLElement | null = null;

function convTitle(c: Conversation): string {
  return c.customTitle || c.firstPrompt?.slice(0, 60) || c.turns[0]?.prompt?.slice(0, 60) || tr('head.newConv');
}

function jumpScore(q: string, title: string, proj: string): number {
  const ql = q.toLowerCase();
  const t = title.toLowerCase();
  const p = proj.toLowerCase();
  if (t.startsWith(ql)) return 3;
  if (p.startsWith(ql)) return 2.5;
  if (t.includes(ql)) return 2;
  if (p.includes(ql)) return 1.5;
  // 多 token AND:每个 token 都命中标题或项目(如 "kinet sync")
  const toks = ql.split(/\s+/).filter(Boolean);
  if (toks.length > 1 && toks.every((tk) => t.includes(tk) || p.includes(tk))) return 1;
  return -1;
}

function jumpEl(): HTMLElement { return document.getElementById('jump')!; }

function renderJumpList(): void {
  const list = document.getElementById('jump-list')!;
  jumpSel = Math.min(jumpSel, Math.max(0, jumpFiltered.length - 1));
  list.innerHTML = '';
  // 空查询三段式:插分组头行(不可选中、不可点击)。有查询词时平铺不打断扫视。
  // / Empty-query mode inserts non-interactive group headers between sections.
  const groupKey = (g: JumpItem['group']): string => g === 'pin' ? tr('jump.grpPinned') : g === 'freq' ? tr('jump.grpFreq') : '';
  let lastGroup: string | undefined = undefined;
  jumpFiltered.forEach((it, i) => {
    if (!qlJump() && it.group && it.group !== lastGroup) {
      lastGroup = it.group;
      const head = document.createElement('div');
      head.className = 'jump-grp-head';
      const label = it.group === 'recent' ? tr('jump.grpRecent') : groupKey(it.group);
      head.textContent = it.group === 'pin' ? '📌 ' + label : it.group === 'freq' ? '🔥 ' + label : label;
      list.appendChild(head);
    }
    const row = document.createElement('div');
    row.className = 'palette-row jump-row' + (i === jumpSel ? ' sel' : '');
    const label = document.createElement('span');
    label.className = 'p-label';
    label.textContent = it.title;
    row.appendChild(label);
    const proj = document.createElement('span');
    proj.className = 'jump-proj';
    proj.textContent = it.proj || tr('wb.ungrouped');
    row.appendChild(proj);
    if (it.snippet) {
      const hint = document.createElement('span');
      hint.className = 'p-hint';
      hint.textContent = it.snippet;
      row.appendChild(hint);
    } else if (it.ts) {
      // 标题/cwd 命中行放相对时间(与 workbench 卡片同款 timeAgo),扫视更快
      // / Title/cwd hits show relative time — faster visual scan
      const hint = document.createElement('span');
      hint.className = 'p-hint';
      hint.textContent = timeAgo(it.ts);
      row.appendChild(hint);
    }
    row.onclick = () => { void jumpGo(it); };
    row.onmousemove = () => { if (jumpSel !== i) { jumpSel = i; list.querySelectorAll('.palette-row.sel').forEach((el) => el.classList.remove('sel')); row.classList.add('sel'); } };
    list.appendChild(row);
  });
  if (!jumpFiltered.length) {
    const none = document.createElement('div');
    none.className = 'palette-empty';
    none.textContent = tr('jump.noResults');
    list.appendChild(none);
  }
}

/** 本地标题/项目三路打分(同步,输入即刷);FTS 结果由异步回调 mergeJumpFts 注入 */
function jumpFilter(q: string): void {
  const ql = q.trim().toLowerCase();
  const items: JumpItem[] = [];
  if (!ql) {
    // 空查询 = 三段式直达:📌置顶 → 🔥常用(frecency top) → 最近。
    // 置顶/常用来自侧栏同一套数据源(pinState/frequentChats),口径一致不分裂。
    // / Empty query = three sections: pinned → frequent → recent, same sources as sidebar.
    const seen = new Set<string>();
    const pick = (id: string, group: JumpItem['group']): void => {
      if (seen.has(id)) return;
      const c = convs.get(id);
      if (!c) return;
      seen.add(id);
      items.push({ cid: id, title: convTitle(c), proj: projName(c.cwd || ''), ts: c.updatedAt ?? c.createdAt, score: 0, via: 'title', group });
    };
    for (const id of order) { const c = convs.get(id); if (c?.pinned) pick(id, 'pin'); }
    for (const [id, f] of Object.entries(loadFreqMap())) if (convs.has(id)) pick(id, 'freq');
    for (const id of order.slice(0, 20)) pick(id, 'recent');
  } else {
    for (const [id, c] of convs) {
      const title = convTitle(c);
      const s0 = jumpScore(ql, title, projName(c.cwd || ''));
      if (s0 <= 0) continue;
      // 使用信号加权:置顶 +3,常用(frecency) +2·min(n,5)/5 —— 高频频道打错字也有兜底命中
      // / Usage signals: pinned +3, frequent +2·min(n,5)/5 — typos still land on hot channels
      let s = s0;
      const cPinned = (c as Conversation & { pinned?: boolean }).pinned;
      if (cPinned) s += 3;
      const frec = loadFreqMap()[id];
      if (frec) s += 2 * Math.min(frec.n, 5) / 5;
      items.push({ cid: id, title, proj: projName(c.cwd || ''), ts: c.updatedAt ?? c.createdAt, score: s, via: 'title' });
    }
    items.sort((a, b) => (b.score - a.score) || ((b.ts) - (a.ts)));
  }
  jumpFiltered = items.slice(0, 30);
  renderJumpList();
}

/** FTS 正文命中并入面板(仅补不在标题结果里的会话;seq 防旧响应竞态) */
function qlJump(): string { return (document.getElementById('jump-input') as HTMLInputElement | null)?.value.trim() || ''; }

function mergeJumpFts(q: string, seq: number, rows: Array<{ role: string; content: string; convId: string | null; convTitle: string | null }>): void {
  if (seq !== jumpFtsSeq || !q.trim()) return;
  const have = new Set(jumpFiltered.map((x) => x.cid));
  const base = jumpFiltered.length ? Math.max(...jumpFiltered.map((x) => x.score)) : 0;
  const extra: JumpItem[] = [];
  for (const r of rows) {
    if (!r.convId || have.has(r.convId)) continue;
    have.add(r.convId);
    const c = convs.get(r.convId);
    extra.push({
      cid: r.convId,
      title: (c && convTitle(c)) || r.convTitle || r.convId.slice(0, 8),
      proj: c ? projName(c.cwd || '') : '',
      ts: c ? (c.updatedAt ?? c.createdAt) : 0,
      score: base > 0 ? 0.5 : 0,
      via: 'body',
      snippet: (r.role === 'user' ? '🔑 ' + tr('jump.bodyHit') + ' · ' : '') + r.content.replace(/\s+/g, ' ').slice(0, 80),
    });
  }
  if (!extra.length) { if (base === 0) renderJumpList(); return; }
  jumpFiltered = [...jumpFiltered, ...extra].slice(0, 30);
  renderJumpList();
}

async function jumpGo(it: JumpItem): Promise<void> {
  closeJump();
  selectedId = it.cid;
  showChat();
  renderSidebar();
  // 正文命中 → 顺带打开会话内搜索并带入关键词,直达匹配上下文
  if (it.via === 'body') {
    const q = (document.getElementById('jump-input') as HTMLInputElement).value.trim();
    if (q) {
      // #chat-search 挂在 #chat-content 里,只有 chat 分栏可见;停在 Git/规则等分栏时
      // 必须先切回,否则搜索条打开了对用户不可见。
      // / #chat-search lives in #chat-content (chat tab only) — switch back first.
      if (activeTab !== 'chat') showTab('chat');
      chatSearchOpen();
      const si = document.getElementById('chat-search-input') as HTMLInputElement | null;
      if (si) {
        si.value = q;
        si.dispatchEvent(new Event('input'));
      }
    }
  }
}

function openJump(): void {
  jumpRestoreFocus = document.activeElement as HTMLElement | null;
  jumpEl().hidden = false;
  jumpSel = 0;
  const input = document.getElementById('jump-input') as HTMLInputElement;
  input.value = '';
  jumpFilter('');
  input.focus();
}

function closeJump(): void {
  jumpEl().hidden = true;
  jumpFtsSeq++;               // 作废在途 FTS 请求
  if (jumpDebounce) { clearTimeout(jumpDebounce); jumpDebounce = null; }
  jumpRestoreFocus?.focus?.();
  jumpRestoreFocus = null;
}

function onJumpInput(): void {
  const input = document.getElementById('jump-input') as HTMLInputElement;
  const q = input.value;
  jumpFilter(q);              // 本地命中即时刷
  if (jumpDebounce) clearTimeout(jumpDebounce);
  const ql = q.trim();
  if (!ql) return;
  jumpDebounce = setTimeout(async () => {
    const seq = ++jumpFtsSeq;
    try {
      const rows = await api.searchHistory(ql);
      mergeJumpFts(ql, seq, rows);
    } catch { /* FTS 失败不影响标题命中 */ }
  }, 250);
}

function jumpMove(dir: 1 | -1): void {
  if (!jumpFiltered.length) return;
  jumpSel = (jumpSel + dir + jumpFiltered.length) % jumpFiltered.length;
  jumpSyncSel();
}

// Home/End 直跳首尾(与 ⌘K 面板同款)。Home/End jump to first/last, same as the palette.
function jumpJump(which: 'home' | 'end'): void {
  if (!jumpFiltered.length) return;
  jumpSel = which === 'home' ? 0 : jumpFiltered.length - 1;
  jumpSyncSel();
}

function jumpSyncSel(): void {
  const list = document.getElementById('jump-list')!;
  list.querySelectorAll('.palette-row.sel').forEach((el) => el.classList.remove('sel'));
  const rows = list.querySelectorAll('.palette-row');
  rows[jumpSel]?.classList.add('sel');
  rows[jumpSel]?.scrollIntoView({ block: 'nearest' });
}


// ── 消息排队(DSH 式)──
// running 时输入 + Enter → 消息入队(发送键仍是停止);回合结束(done/error/取消)
// 自动按序发出下一条。会话删除即清队。
const queuedByConv = new Map<string, { text: string; imgs?: { name: string; dataUrl: string }[] }[]>();
let queueRenderCache = '';

function enqueueMessage(convId: string, text: string, imgs?: { name: string; dataUrl: string }[]): void {
  const q = queuedByConv.get(convId) ?? [];
  q.push(imgs?.length ? { text, imgs } : { text });
  queuedByConv.set(convId, q);
  renderQueue();
}

function removeQueued(convId: string, idx: number): void {
  const q = queuedByConv.get(convId);
  if (!q) return;
  q.splice(idx, 1);
  if (!q.length) queuedByConv.delete(convId);
  renderQueue();
}

/** 回合结束后调用:该会话仍 ready 且有队列 → 发出下一条(每次 ready 只发一条,发完等下一轮 done)
 *  goal 循环例外(2026-09-30):goal 活跃的会话不 flush —— 监工评估窗口 status 短暂
 *  'ready',此时 flush 出去的消息会被主进程 goalLoopLive 拦成"修正",与 UI 排队语义
 *  (回合结束按序发出)冲突且用户无感知。goal 会话的排队消息在 flush 时直接转修正
 *  队列(api.send → 主进程入队),消息不丢、方向生效,一次交接干净利落。 */
function flushQueue(convId: string): void {
  const q = queuedByConv.get(convId);
  if (!q?.length) return;
  const conv = convs.get(convId);
  if (!conv) return;
  if (conv.goal) {
    // goal 会话:整队转修正(latest-wins,只留最后一条 —— 与主进程修正队列语义一致)
    const last = q[q.length - 1];
    queuedByConv.delete(convId);
    renderQueue();
    void sendTextWithImgs(convId, last.text, last.imgs);
    return;
  }
  if (conv.status !== 'ready' || conv.turns.at(-1)?.done !== true) return;
  const next = q.shift()!;
  if (!q.length) queuedByConv.delete(convId); else queuedByConv.set(convId, q);
  renderQueue();
  void sendTextWithImgs(convId, next.text, next.imgs);
}

/** 队列 flush 统一出口:组附件包装块后走 api.send,与主 send() 的正文组装一致。 */
async function sendTextWithImgs(convId: string, text: string, imgs?: { name: string; dataUrl: string }[]): Promise<void> {
  let full = text;
  if (imgs?.length) {
    const imgNote = imgs.length === 1 ? `\n\n[📷 1 张图片已附加]` : `\n\n[📷 ${imgs.length} 张图片已附加]`;
    full += imgNote;
    full += `\n\x00IMAGES${JSON.stringify(imgs.map((a) => JSON.stringify(a)))}\x00`;
  }
  await api.send(convId, full);
}

/**
 * 立即打断(Steer):运行中的会话原地转向。队列首条转打断时用;⌘Enter 直接走这里。
 * 失败(非 Direct 引擎 / 没在跑)→ 文本退回 composer,让用户改用排队或停止。
 */
async function steerNow(convId: string, text: string, imgs?: { name: string; dataUrl: string }[]): Promise<void> {
  const ok = await api.interrupt(convId, text);
  if (ok) return;
  const conv = convs.get(convId);
  // 退回输入框(排队语义兜底):running 且非 Direct → 自动降级为排队,不让用户文字丢失
  if (conv?.status === 'running') {
    enqueueMessage(convId, text, imgs);
    uxToast.info(tr('queue.steerFail'));
  } else {
    const c = document.getElementById('composer') as HTMLTextAreaElement;
    c.value = text;
    autosize(c);
  }
}

/** 队列 chip 行:挂在 composer 上方;内容签名缓存,renderHead 高频调用时零重建 */
// P2-1: 上下文压缩失败常驻提示(读 conv.compactWarning,由 context 事件 fallback:true 写入)。
// 关闭只在本端记住(同一 convId+at 不再显示),主进程字段留到下次成功压缩自动清除。
const dismissedCompactWarn = new Set<string>();
let compactWarnSig = '';
function renderCompactWarn(conv: Conversation | undefined): void {
  const el = document.getElementById('compact-warn');
  if (!el) return;
  const w = conv?.compactWarning;
  const sig = conv?.id && w ? `${conv.id}|${w.at}` : '';
  if (sig === compactWarnSig) return;
  compactWarnSig = sig;
  if (!conv || !w || dismissedCompactWarn.has(sig)) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = '';
  const txt = document.createElement('span');
  txt.className = 'cw-text';
  txt.textContent = '⚠️ ' + tr('compact.warn', { reason: w.reason });
  const x = document.createElement('button');
  x.className = 'cw-x ghost';
  x.textContent = '✕';
  x.title = tr('compact.warnDismiss');
  x.onclick = () => { dismissedCompactWarn.add(sig); compactWarnSig = ''; renderCompactWarn(conv); };
  el.append(txt, x);
}

function renderQueue(): void {
  const row = document.getElementById('queue-row');
  if (!row) return;
  const sid = selectedId;
  const q = sid ? queuedByConv.get(sid) : undefined;
  // P1-2:主进程排队(运行中 send → 主进程入队,回合结束自动消费)也画成可撤回 chip
  const mainQ = sid ? (convs.get(sid)?.queuedInputs ?? []) : [];
  const sig = [
    ...mainQ.map((m) => 'M' + m.id + ':' + m.text.slice(0, 40)),
    ...(q ?? []).map((m) => 'L' + m.text.slice(0, 40) + (m.imgs?.length ? `+${m.imgs.length}img` : '')),
  ].join('\u0001');
  if (sig === queueRenderCache) return;
  queueRenderCache = sig;
  if (!q?.length && !mainQ.length) { row.hidden = true; row.innerHTML = ''; return; }
  row.hidden = false;
  row.innerHTML = '';
  const label = document.createElement('span');
  label.className = 'queue-label';
  label.textContent = tr('queue.pending');
  row.appendChild(label);
  // 主进程队列 chips(仅文本;✕ 撤回走 IPC,主进程会广播新会话状态)
  mainQ.forEach((m) => {
    const chip = document.createElement('span');
    chip.className = 'queue-chip';
    const txt = document.createElement('span');
    txt.className = 'q-text';
    txt.textContent = m.text.slice(0, 60) + (m.text.length > 60 ? '…' : '');
    chip.appendChild(txt);
    const rm = document.createElement('button');
    rm.className = 'q-rm ghost';
    rm.textContent = '✕';
    rm.title = tr('queue.withdraw');
    rm.onclick = () => { if (sid) void api.dequeueInput(sid, m.id).then(() => renderQueue()); };
    chip.appendChild(rm);
    row.appendChild(chip);
  });
  (q ?? []).forEach((m, idx) => {
    const chip = document.createElement('span');
    chip.className = 'queue-chip';
    const txt = document.createElement('span');
    txt.className = 'q-text';
    const imgTag = m.imgs?.length ? ` [📷×${m.imgs.length}]` : '';
    txt.textContent = (m.text.slice(0, 60) + (m.text.length > 60 ? '…' : '') || '(图片)') + imgTag;
    chip.appendChild(txt);
    // ⚡ 立即打断:队首消息可转为 Steer 注入运行中的任务(仅 Direct 系引擎)。
    if (idx === 0 && sid && convs.get(sid)?.status === 'running') {
      const st = document.createElement('button');
      st.className = 'q-steer ghost';
      st.innerHTML = ICON.bolt;
      st.title = tr('queue.steerBtn');
      st.onclick = () => {
        removeQueued(sid, idx);
        void steerNow(sid, m.text, m.imgs);
      };
      chip.appendChild(st);
    }
    const rm = document.createElement('button');
    rm.className = 'q-rm ghost';
    rm.textContent = '✕';
    rm.onclick = () => selectedId && removeQueued(selectedId, idx);
    chip.appendChild(rm);
    row.appendChild(chip);
  });
}

// ── 会话内搜索(Ctrl/Cmd+F)──
// 在已渲染 DOM 上高亮命中 + 计数 + Enter/Shift+Enter 跳转。只搜当前渲染树(历史 turn
// 未渲染的不搜),不做全文索引 — 这是"快速在当前会话里找一段话"的工具,不是全局检索。
const chatSearch = { q: '', hits: [] as HTMLElement[], cur: -1, debounce: null as ReturnType<typeof setTimeout> | null };

function chatSearchBar(): HTMLElement { return document.getElementById('chat-search')!; }

function chatSearchOpen(): void {
  const bar = chatSearchBar();
  if (bar.hidden) bar.hidden = false;
  (bar.querySelector('#chat-search-input') as HTMLInputElement).focus();
}

function chatSearchClear(): void {
  document.querySelectorAll('#turns mark.chat-hit').forEach((m) => {
    const p = m.parentNode;
    if (!p) return;
    while (m.firstChild) p.insertBefore(m.firstChild, m);
    p.removeChild(m);
    p.normalize(); // 合并相邻文本节点,恢复原 DOM 形态
  });
  chatSearch.hits = [];
  chatSearch.cur = -1;
}

function chatSearchClose(): void {
  chatSearchBar().hidden = true;
  const input = document.getElementById('chat-search-input') as HTMLInputElement;
  input.value = '';
  chatSearch.q = '';
  chatSearchClear();
}

function chatSearchApply(): void {
  chatSearchClear();
  const input = document.getElementById('chat-search-input') as HTMLInputElement;
  const q = input.value.trim();
  chatSearch.q = q;
  const count = document.getElementById('chat-search-count')!;
  if (q.length < 2) { count.textContent = ''; return; }
  const lower = q.toLowerCase();
  const turns = document.getElementById('turns');
  if (!turns) return;
  const walker = document.createTreeWalker(turns, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = (n as Text).parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      const tag = p.tagName;
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'MARK' || p.closest('.file-ref')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) targets.push(n as Text);
  for (const node of targets) {
    const text = node.data;
    if (!text.toLowerCase().includes(lower)) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    let idx = text.toLowerCase().indexOf(lower);
    while (idx >= 0) {
      if (idx > last) frag.appendChild(document.createTextNode(text.slice(last, idx)));
      const mark = document.createElement('mark');
      mark.className = 'chat-hit';
      mark.textContent = text.slice(idx, idx + q.length);
      frag.appendChild(mark);
      chatSearch.hits.push(mark);
      last = idx + q.length;
      idx = text.toLowerCase().indexOf(lower, last);
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
  chatSearchGoto(chatSearch.hits.length ? 0 : -1);
}

function chatSearchGoto(idx: number): void {
  const count = document.getElementById('chat-search-count')!;
  chatSearch.hits.forEach((h) => h.classList.remove('chat-cur'));
  chatSearch.cur = idx;
  if (idx < 0 || !chatSearch.hits.length) { count.textContent = chatSearch.hits.length ? '' : '0'; return; }
  const cur = chatSearch.hits[idx]!;
  cur.classList.add('chat-cur');
  cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
  count.textContent = `${idx + 1}/${chatSearch.hits.length}`;
}

function chatSearchNext(dir: 1 | -1): void {
  if (!chatSearch.hits.length) return;
  const next = (chatSearch.cur + dir + chatSearch.hits.length) % chatSearch.hits.length;
  chatSearchGoto(next);
}

function chatSearchInput(): void {
  if (chatSearch.debounce) clearTimeout(chatSearch.debounce);
  chatSearch.debounce = setTimeout(() => chatSearchApply(), 250);
}

function resetStreamRender(): void {
  streamRawText = '';
  streamStableLen = 0;
  streamMdLen = 0;
  streamTailEl = null;
  streamScanPos = 0;
  streamInFence = false;
  streamRenderScheduled = false;
}

// ── 流式 token 速率指示 / Streaming token-rate indicator ──
// 每 token 只推 performance.now() 时间戳;600ms interval 计算 5s 滑动窗口速率。
// 工具执行停顿期窗口排空 → 显示暂停而非假速率;窗口空则只显示累计 token 数。
// 挂在 .ai-body 底部(streaming-status 的兄弟),done 的 renderTurn 重建后自然消失。
// Per-token cost is one timestamp push; a 600ms interval computes a 5s sliding-window
// rate. During tool pauses the window drains (pause shown, not a fake rate); when the
// window is empty only the running total is shown. Lives at the bottom of .ai-body
// (sibling of streaming-status); done's renderTurn rebuild naturally removes it.
let streamRateTimer: ReturnType<typeof setInterval> | null = null;
let streamTokenTimes: number[] = [];
let streamTokenTotal = 0;

function startStreamRate(): void {
  stopStreamRate();
  const el = document.createElement('div');
  el.className = 'stream-rate';
  el.id = 'stream-rate';
  document.querySelector('#streaming-answer')?.closest('.ai-body')?.appendChild(el);
  streamRateTimer = setInterval(updateStreamRate, 600);
}

function stopStreamRate(): void {
  if (streamRateTimer) { clearInterval(streamRateTimer); streamRateTimer = null; }
  document.getElementById('stream-rate')?.remove();
  // 计数一并清零:否则残留的 streamTokenTotal 让下一轮 firstToken 判定失效,
  // 速率条再也不出现。/ Reset counters too — stale totals would break the next
  // turn's firstToken check and the indicator would never appear again.
  streamTokenTotal = 0;
  streamTokenTimes = [];
}

function updateStreamRate(): void {
  const el = document.getElementById('stream-rate');
  if (!el) { stopStreamRate(); return; }
  const now = performance.now();
  // 丢弃滑窗之外的旧时间戳;窗口空 = 停顿期,不显示速率。
  // / Drop timestamps outside the window; empty window = paused, no rate shown.
  while (streamTokenTimes.length && now - streamTokenTimes[0] > 5000) streamTokenTimes.shift();
  const span = streamTokenTimes.length ? (now - streamTokenTimes[0]) / 1000 : 0;
  const rate = span > 0.2 ? streamTokenTimes.length / span : 0;
  const totalStr = fmtTok(streamTokenTotal);
  el.innerHTML = rate > 0 ? `${ICON.bolt} ${rate.toFixed(1)} tok/s · ${totalStr} tok` : `${SVGI_SET.pauseCircle(11)} ${totalStr} tok`;
}

/** 增量推进稳定边界到最后一个「围栏外空行」。空行是块级边界,前缀独立
 *  parse 的结果与整体 parse 一致(跨空行块如松散列表除外,极少见,
 *  出现也只是短暂样式差,不影响高度稳定性)。Incrementally advance the
 *  stable boundary to the last blank line outside a code fence. */
function advanceStablePrefix(text: string): void {
  let pos = streamScanPos;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) break;
    const line = text.slice(pos, nl);
    if (/^\s*(```|~~~)/.test(line)) streamInFence = !streamInFence;
    pos = nl + 1;
    // 空行(且不在围栏内)= 安全块级边界;边界含空行本身,保证前缀自包含。
    if (!streamInFence && pos < text.length && text[pos] === '\n') {
      streamStableLen = pos + 1;
    }
  }
  streamScanPos = pos;
}

function streamAppend(text: string) {
  // 硬冻结(用户已取消):完全忽略残余 token —— 连 DOM 都不碰。
  // renderMain 在冻结中也不重建,streaming-answer 元素保持取消瞬间的原样。
  // Frozen (user cancelled): ignore residual tokens entirely — no DOM touch.
  if (scrollFrozen) return;
  const firstToken = streamTokenTotal === 0;
  let el = document.getElementById('streaming-answer');
  if (!el) {
    renderMain();
    el = document.getElementById('streaming-answer');
  }
  if (el) {
    const hadTyping = el.querySelector('.typing');
    if (hadTyping) {
      resetStreamRender(); // 首个 token:清掉思考三点 + 重置 buffer 与稳定前缀
      el.textContent = '';
    }
    // 累积原始文本到 buffer(不直接操作 DOM textNode)。
    streamRawText += text;
    // 速率统计:每 token 只推一个时间戳(便宜),DOM 由 interval 低频更新。
    // / Rate stats: push a timestamp per token (cheap); DOM updates on a slow interval.
    if (firstToken) startStreamRate();
    streamTokenTotal++;
    streamTokenTimes.push(performance.now());
    // 超长流式输出防御:超过阈值后放弃 markdown 重渲(每帧全量 md() 是 O(n²),
    // 几百 KB 文本必然卡死),退化为纯文本追加 + 提示。done 后 renderTurn 走 clipForUi。
    // Long-stream guard: past the cap, full md() re-render each frame is O(n²).
    // Fall back to plain-text append; final render after done clips via clipForUi.
    if (streamRawText.length > UI_TEXT_LIMIT) {
      if (!el.classList.contains('stream-overflow')) {
        el.classList.add('stream-overflow');
        el.textContent = streamRawText.slice(0, UI_TEXT_LIMIT)
          + `\n\n… [${tr('ui.omitted', { n: String(streamRawText.length - UI_TEXT_LIMIT) })}]`;
      } else {
        // 已进入 overflow 模式:只更新计数,不重建文本(避免每 token 一次全文重写)。
        const tail = el.lastChild;
        if (tail && tail.nodeType === Node.TEXT_NODE) {
          tail.textContent = `\n\n… [${tr('ui.omitted', { n: String(streamRawText.length - UI_TEXT_LIMIT) })}]`;
        }
      }
      scrollDown();
      scheduleArtifactCheck();
      return;
    }
    // rAF 节流:每帧最多一次渲染。
    if (!streamRenderScheduled) {
      streamRenderScheduled = true;
      requestAnimationFrame(() => {
        streamRenderScheduled = false;
        const target = document.getElementById('streaming-answer');
        if (target && streamRawText) {
          // 推进稳定边界:前缀 delta 只 parse 一次并 insertAdjacentHTML 追加,
          // 尾部单独一个 <p> 节点只更新 textContent。
          // 不再整树 innerHTML 赋值 —— 那会把已渲染前缀也重新 parse + 重建 +
          // 重排版,大代码块(围栏内无空行,稳定边界推不动)时退化为 O(n²),
          // 字体整形摊满所有 worker 线程,直接卡死。
          // Incremental DOM: append prefix delta via insertAdjacentHTML,
          // update tail via textContent only. Never re-parse the settled prefix.
          advanceStablePrefix(streamRawText);
          if (streamStableLen > streamMdLen) {
            const deltaHtml = md(streamRawText.slice(streamMdLen, streamStableLen));
            // 首个 delta 前必须清空占位(typing dots / 旧内容)
            if (!streamTailEl) target.textContent = '';
            streamTailEl?.remove();
            target.insertAdjacentHTML('beforeend', deltaHtml);
            streamMdLen = streamStableLen;
            // viz-card:闭合的 html 块已进入稳定前缀,立即挂 iframe(流式可见)。
            // Viz cards land with their delta; iframe mounting is idempotent
            // (data-viz-mounted guard), so extra calls are cheap no-ops.
            mountVizFrames(target);
          }
          const tailText = streamRawText.slice(streamMdLen);
          if (tailText) {
            if (!streamTailEl || !streamTailEl.isConnected) {
              if (!streamTailEl && !target.querySelector('p')) target.textContent = '';
              streamTailEl = document.createElement('p');
              target.appendChild(streamTailEl);
            }
            streamTailEl.textContent = tailText;
          }
          target.classList.add('streaming');
          // 内容增长跟随(状态机内聚:rAF 防抖 + viewMode 判断 + cv 剥离贴底)。
          // 稳定前缀渲染下高度只增不缩,不会再弹。
          scrollDown();
        }
      });
    }
    const turnEl = el.closest('.turn');
    const ss = turnEl?.querySelector('.streaming-status');
    if (ss) ss.remove();
    // 首个 token 有 DOM 结构变化(清 typing dots / 删 streaming-status),
    // 同步滚到底;后续 token 走 rAF 防抖(高频,避免每 token 一次 reflow)。
    // 用户已取消(status→ready 后 userAtBottom=false)或已滚离底部 → 不许 force。
    // First token causes DOM structure change — sync scroll once. But if the user
    // cancelled (userAtBottom=false) or scrolled away, never yank them down.
    if ((hadTyping || ss) && userAtBottom) scrollDownForce();
    else scrollDown();
    scheduleArtifactCheck();
  }
}

// ── Artifact 预览(Antikythera):检测 AI 输出中的 HTML/SVG 代码块 → 沙箱 iframe 实时渲染 ──
// Detection: scan assistant's latest answer for ```html / ```svg fenced code blocks.
// When found, extract the code → inject into sandboxed iframe (srcdoc) → auto-open preview tab.
// Throttled via debounce to avoid re-rendering iframe on every token.
let artifactDebounce: ReturnType<typeof setTimeout> | null = null;
let currentArtifactHtml: string | null = null; // 当前预览的 HTML 内容(给刷新/打开按钮用)
let artifactAutoSwitch = true; // 检测到 artifact 时自动切到预览 tab(用户手动切回后不再自动切)
// ── Artifact 版本面板:会话内所有带 artifact 的 turn = 一个版本序列 ──
// 同一 turn 内多次流式更新覆盖当前版本;跨 turn 追加新版本(AI 迭代产物时历史可回看)。
// 缓存按 (convId, turnId) 存,增量扫描只处理新增 turn,长会话不重复跑正则。
interface ArtifactVersion { turnId: string; turnIdx: number; html: string; title: string; ts: number; }
const artifactCache = new Map<string, ArtifactVersion[]>(); // convId → 版本列表(旧→新)
let artifactViewIdx = -1; // 当前查看的版本下标(-1=最后版本;点历史版本后固定)

/** 从 artifact HTML 提取标题:<title> 优先,退化用首个 h1,再退化「未命名」。 */
function artifactTitleOf(html: string): string {
  const t = html.match(/<title>([^<]{1,80})<\/title>/i);
  if (t?.[1]?.trim()) return t[1].trim();
  const h = html.match(/<h1[^>]*>([\s\S]{1,80}?)<\/h1>/i);
  if (h?.[1]) return h[1].replace(/<[^>]+>/g, '').trim().slice(0, 60) || tr('preview.untitled');
  return tr('preview.untitled');
}

/** 扫描会话 turns 收集 artifact 版本(增量:缓存里已覆盖的 turn 跳过)。 */
function collectArtifacts(conv: Conversation): ArtifactVersion[] {
  let list = artifactCache.get(conv.id);
  if (!list) { list = []; artifactCache.set(conv.id, list); }
  const covered = new Set(list.map(v => v.turnId));
  for (let i = 0; i < conv.turns.length; i++) {
    const t = conv.turns[i];
    if (covered.has(t.id)) {
      // 尾 turn 是流式生长区:缓存里可能存的是首帧旧 html,每次重扫都重新 detect 覆盖,
      // 保证「刷新预览」拿到的是最终 answer 而非流式中途的截断产物。
      if (i >= conv.turns.length - 1) {
        const fresh = detectArtifact(t.answer);
        if (fresh) {
          const lastV = list[list.length - 1];
          if (fresh !== lastV.html) { lastV.html = fresh; lastV.title = artifactTitleOf(fresh); }
        } else {
          list.pop(); // 尾 turn 的产物被删空(极端:answer 被清)→ 版本失效
        }
      }
      continue;
    }
    const html = detectArtifact(t.answer);
    if (html) list.push({ turnId: t.id, turnIdx: i, html, title: artifactTitleOf(html), ts: t.ts });
  }
  return list;
}

/** 渲染预览头部的版本条:版本 chip(标题+序号),当前查看的高亮;点击切换 iframe 内容。 */
function renderArtifactVersions(conv: Conversation): void {
  const bar = document.getElementById('artifact-versions');
  if (!bar) return;
  const list = collectArtifacts(conv);
  bar.hidden = list.length <= 1; // 单版本不占地方
  if (!list.length) return;
  const cur = artifactViewIdx >= 0 && artifactViewIdx < list.length ? artifactViewIdx : list.length - 1;
  bar.innerHTML = list.map((v, i) =>
    `<button class="av-chip${i === cur ? ' active' : ''}" data-i="${i}" title="${esc(v.title)} · ${new Date(v.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}">` +
    `<span class="av-num">v${i + 1}</span><span class="av-title">${esc(v.title)}</span></button>`).join('');
  bar.querySelectorAll<HTMLElement>('.av-chip').forEach(el => {
    el.onclick = () => {
      const i = Number(el.dataset.i);
      const v = list[i];
      if (!v) return;
      artifactViewIdx = i;
      updatePreview(v.html);
      renderArtifactVersions(conv); // 刷新高亮
    };
  });
}


/** 从 markdown 文本中提取 HTML/SVG artifact。返回完整 HTML 文档(可直接塞 iframe)。 */
function detectArtifact(md: string): string | null {
  if (!md || md.length < 30) return null;
  // 匹配 ```html ... ``` 或 ```svg ... ``` 或 ```htm ... ``` 代码块
  const codeBlockRe = /```(?:html|svg|htm)\s*\n([\s\S]*?)```/gi;
  const matches = [...md.matchAll(codeBlockRe)];
  if (matches.length > 0) {
    // 取最长的那个(通常是主内容,而非示例片段)
    const longest = matches.reduce((a, b) => b[1].length > a[1].length ? b : a);
    return wrapArtifactHtml(longest[1].trim());
  }
  // 检测裸 HTML 文档(<!DOCTYPE html> 或 <html>...</html>)
  const docRe = /<!DOCTYPE\s+html[\s\S]*?<\/html>/i;
  const docMatch = md.match(docRe);
  if (docMatch) return docMatch[0];
  // 检测无 language tag 的代码块中包含完整 HTML(如 ```\n<!DOCTYPE html>...```)
  const genericBlockRe = /```\s*\n([\s\S]*?)```/g;
  const genericMatches = [...md.matchAll(genericBlockRe)];
  for (const m of genericMatches) {
    const code = m[1].trim();
    if (/^<!DOCTYPE\s+html/i.test(code) || /^<html/i.test(code)) return wrapArtifactHtml(code);
  }
  // 检测裸 <svg>...</svg>(完整 SVG,非内联小图标)
  const svgRe = /<svg[\s\S]*?<\/svg>/gi;
  const svgs = [...md.matchAll(svgRe)];
  if (svgs.length === 1 && svgs[0][0].length > 200) {
    return wrapArtifactHtml(svgs[0][0]);
  }
  return null;
}

/** 把片段包装成完整 HTML 文档(如果没有 <html> 包裹的话)。 */
function wrapArtifactHtml(fragment: string): string {
  // 已经是完整文档 → 直接返回
  if (/^\s*<!DOCTYPE/i.test(fragment) || /^\s*<html/i.test(fragment)) return fragment;
  // 是 <svg> → 包一层最小 HTML(让 iframe 能渲染 + 居中)
  if (/^\s*<svg/i.test(fragment)) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      body{margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#fff}
      svg{max-width:100%;height:auto}
    </style></head><body>${fragment}</body></html>`;
  }
  // 通用 HTML 片段 → 包一层基础结构
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;padding:16px;font-family:system-ui,sans-serif}</style></head><body>${fragment}</body></html>`;
}

/** 防抖检测:流式 token 到来时每 500ms 检查一次(避免每个 token 都检测)。 */
function scheduleArtifactCheck(): void {
  if (artifactDebounce) return; // 已有待执行的检测
  artifactDebounce = setTimeout(() => {
    artifactDebounce = null;
    checkArtifact();
  }, 600);
}

/** 更新预览 iframe 内容。用 blob: URL 而非 srcdoc(兼容性更好,绕过部分 CSP 限制)。 */
function updatePreview(html: string): void {
  // 同内容短路:流式期间 checkArtifact 每 600ms 调一次,artifact 围栏闭合后 detect 返回
  // 同一份 html,无条件重建 blob+重载 iframe 会让预览持续白闪(用户感知为「界面在抖」)。
  // 内容没变且 iframe 还在 → 什么都不做;iframe 被清(空态/切 tab)才走完整重建。
  const curIframe = document.getElementById('preview-iframe') as HTMLIFrameElement | null;
  if (html === currentArtifactHtml && curIframe && curIframe.dataset.blobUrl) return;
  currentArtifactHtml = html;
  const body = document.getElementById('preview-body');
  if (!body) return;  // 如果当前是空状态或 iframe 被移除了,先恢复 iframe
  let iframe = document.getElementById('preview-iframe') as HTMLIFrameElement | null;
  if (!iframe) {
    body.innerHTML = '<iframe id="preview-iframe" sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads"></iframe>';
    iframe = document.getElementById('preview-iframe') as HTMLIFrameElement;
  }
  // 用 blob: URL 加载(比 srcdoc 兼容性好,Electron 不一定支持 srcdoc)
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  // 清理上一个 blob URL(避免内存泄漏)
  if (iframe.dataset.blobUrl) URL.revokeObjectURL(iframe.dataset.blobUrl);
  iframe.dataset.blobUrl = url;
  iframe.src = url;
}

/** 检测当前会话最后一个 turn 的 answer 是否包含 artifact,如有则更新预览(流式防抖+done 各调一次)。 */
function checkArtifact(): void {
  const conv = selectedId ? convs.get(selectedId) : undefined;
  if (!conv) return;
  const lastTurn = conv.turns[conv.turns.length - 1];
  if (!lastTurn) return;
  const html = detectArtifact(lastTurn.answer);
  if (html) {
    // 同一 turn 流式迭代 = 覆盖当前查看版本;仅当用户没钉在历史版本时才跟随最新
    if (artifactViewIdx < 0) artifactViewIdx = -1;
    updatePreview(html);
    showPreviewTab();
    renderArtifactVersions(conv);
  }
}

/** 显示预览 tab 按钮 + 自动切换到预览面板(首次检测到 artifact 时)。 */
function showPreviewTab(): void {
  const tabBtn = document.getElementById('tab-preview');
  if (!tabBtn) return;
  tabBtn.removeAttribute('hidden');  // 首次检测到 artifact 时显示 tab 按钮
  tabBtn.classList.add('has-artifact'); // 高亮提示(闪烁圆点)
}

/** 显示预览空状态(没有检测到 artifact 时)。 */
function showPreviewEmpty(): void {
  const body = document.getElementById('preview-body');
  if (!body) return;
  // 清理上一个 blob URL(避免切频道后泄漏)
  const oldIframe = document.getElementById('preview-iframe') as HTMLIFrameElement | null;
  if (oldIframe?.dataset.blobUrl) { URL.revokeObjectURL(oldIframe.dataset.blobUrl); delete oldIframe.dataset.blobUrl; }
  body.innerHTML = `<div class="preview-empty">
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>
    </svg>
    <span class="pe-hint">${esc(tr('preview.emptyHint'))}</span>
    <span class="pe-sub">${esc(tr('preview.emptySub'))}</span>
  </div>`;
  currentArtifactHtml = null;
}

/** 打开预览面板(tab 按钮 onclick + 自动切换用)。 */
function openPreviewPane(): void {
  showTab('preview');
  document.getElementById('tab-preview')!.classList.remove('has-artifact');
  // 如果当前没有 artifact 内容,先扫整个会话的版本列表(多版本历史会话也能直接看最新)
  if (!currentArtifactHtml) {
    const conv = selectedId ? convs.get(selectedId) : undefined;
    if (conv) {
      const list = collectArtifacts(conv);
      if (list.length) {
        artifactViewIdx = -1; // 打开即看最新版本
        updatePreview(list[list.length - 1].html);
        renderArtifactVersions(conv);
        return;
      }
    }
    showPreviewEmpty();
  }
}

// 会话历史懒加载骨架屏:模仿对话气泡形状的 shimmer 占位,比 '…' 空态更能传达"正在载入"。
// Skeleton placeholders shaped like chat bubbles — communicates loading better than a bare '…'.
function buildTurnsSkeleton(): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'turns-skeleton';
  wrap.setAttribute('aria-busy', 'true');
  const rows: Array<[string, string[]]> = [
    ['sk-user', ['sk-bubble sk-user-b']],
    ['sk-ai', ['sk-bubble sk-ai-d', 'sk-bubble sk-ai-b', 'sk-bubble sk-ai-c']],
    ['sk-ai', ['sk-bubble sk-ai-b', 'sk-bubble sk-ai-c']],
  ];
  for (const [rowCls, bubbles] of rows) {
    const row = document.createElement('div');
    row.className = 'sk-row ' + rowCls;
    for (const cls of bubbles) {
      const b = document.createElement('div');
      b.className = cls;
      row.appendChild(b);
    }
    wrap.appendChild(row);
  }
  return wrap;
}

// ── 时间展示辅助:日期分隔 / 侧栏时间桶 ──
function sameDay(a: number, b: number): boolean {
  const d1 = new Date(a); const d2 = new Date(b);
  return d1.getFullYear() === d2.getFullYear() && d1.getMonth() === d2.getMonth() && d1.getDate() === d2.getDate();
}
function dayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay(ts, now.getTime())) return `${tr('day.today')} ${hm}`;
  if (sameDay(ts, yest.getTime())) return `${tr('day.yesterday')} ${hm}`;
  const md = `${d.getMonth() + 1}${tr('day.month-char')}${d.getDate()}${tr('day.day-char')}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}${tr('day.year')}${md}`;
}
// 侧栏时间桶:今天 / 昨天 / 本周(7 天内) / 本月(30 天内) / 更早
function timeBucket(ts: number): string {
  const now = Date.now();
  const age = now - ts;
  if (sameDay(ts, now)) return tr('day.today');
  const yest = new Date(now); yest.setDate(new Date(now).getDate() - 1);
  if (sameDay(ts, yest.getTime())) return tr('day.yesterday');
  if (age < 7 * 86400_000) return tr('day.week');
  if (age < 30 * 86400_000) return tr('day.month');
  return tr('day.earlier');
}
// 流式状态条 meta:实时 token(↑in ↓out)+ 本轮耗时(随 ticker 每秒刷)
function streamMetaText(conv: Conversation): string {
  const parts: string[] = [];
  if (conv.tokens) parts.push(tokSplitLabel(conv.tokensIn ?? 0, conv.tokensOut ?? 0, conv.tokens));
  const last = conv.turns[conv.turns.length - 1];
  if (last?.ts) parts.push('⏱ ' + fmtElapsed(Date.now() - last.ts));
  return parts.join(' · ');
}

// turn 页脚 token 展示:输入/输出分开(↑in ↓out);旧数据无拆分(两者皆 0)时回退总数。
// token 计数统一格式化:1,234 → 1.2k;1,459,300 → 14.6M(自动进位,修「↑14593.5k」溢出)。
// toFixed(1) 去尾零(.0),保证 900→900 / 1200→1.2k / 1500000→1.5M 全区间紧凑。
export function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

function tokSplitLabel(tokensIn: number, tokensOut: number, total: number): string {
  const fmt = fmtTok;
  if (tokensIn > 0 || tokensOut > 0) return `↑${fmt(tokensIn)} ↓${fmt(tokensOut)}`;
  return `${fmt(total)} tok`;
}

// ── Token 明细浮层:本 turn 每次 LLM 调用的 in/out/cost 逐条列出(conv_events 的 turn/meta 事件)──
// 数据即每条 cost 事件的落库副本;source 标注调用来源(对话/摘要/评审/团队…)。
const TOKEN_SOURCE_LABELS: Record<string, string> = {
  llm: '对话', merge: '对话合并', compact: '摘要压缩', judge: 'V2 评审',
  claude: 'Claude CLI', codex: 'Codex CLI', subagent: '子任务', 'team:broadcast': '团队广播',
  sum: '本轮累计',
};
function tokenSourceLabel(src: string | undefined): string {
  if (!src) return 'LLM 调用';
  return TOKEN_SOURCE_LABELS[src] ?? (src.startsWith('team:') ? `成员 ${src.slice(5)}` : src);
}
let tokPopEl: HTMLElement | null = null;
let tokPopClose: (() => void) | null = null;
function closeTokenBreakdown(): void {
  tokPopEl?.remove();
  tokPopEl = null;
  tokPopClose?.call(null);
  tokPopClose = null;
}
async function toggleTokenBreakdown(convId: string, turnId: string, anchor: HTMLElement): Promise<void> {
  if (tokPopEl) { closeTokenBreakdown(); return; } // 已开着 → 点同处关闭
  closeTokenBreakdown();
  const fmt = fmtTok;
  const pop = document.createElement('div');
  pop.className = 'tok-pop';
  pop.innerHTML = `<div class="tok-pop-head">Token 明细 <span class="bp-dim">${escHtml(turnId.slice(0, 8))}</span></div><div class="tok-pop-body"><div class="mm-empty">加载中…</div></div>`;
  document.body.appendChild(pop);
  tokPopEl = pop;
  // 定位:默认锚点下方;下方空间不够(或太靠屏底)时翻转到上方。内容渲染后再量实际高度。
  const place = (): void => {
    const r = anchor.getBoundingClientRect();
    const h = pop.offsetHeight || 360;
    const spaceBelow = window.innerHeight - r.bottom;
    const top = spaceBelow >= h + 12 ? r.bottom + 6 : Math.max(8, r.top - h - 6);
    pop.style.top = `${Math.min(top, window.innerHeight - h - 8)}px`;
    pop.style.left = `${Math.max(8, Math.min(r.right - pop.offsetWidth, window.innerWidth - pop.offsetWidth - 8))}px`;
  };
  place();
  // 点外部关闭
  const onDoc = (e: MouseEvent): void => {
    if (!pop.contains(e.target as Node) && e.target !== anchor && !anchor.contains(e.target as Node)) closeTokenBreakdown();
  };
  document.addEventListener('mousedown', onDoc, true);
  tokPopClose = (): void => document.removeEventListener('mousedown', onDoc, true);

  const body = pop.querySelector('.tok-pop-body') as HTMLElement;
  let rows: ConvEventRow[];
  try {
    // 只取本轮事件(2026-11-20):原来为了显示 3~5 行明细,要把整个会话的事件流搬过 IPC
    // —— 大会话 68,490 条 / 39.7MB,点一下浮层就卡住。服务端按 turn_id 直接查。
    rows = (await api.convTurnEvents(convId, turnId)) as ConvEventRow[];
  } catch (e) {
    body.innerHTML = `<div class="mm-empty">${escHtml(String((e as Error)?.message ?? e))}</div>`;
    return;
  }
  // 'sum' 行是 done 时的累计汇总(非真实调用),参与逐条列表会与 llm 行重复相加 → 排除。
  const metas = rows.filter((rw) => rw.type === 'turn/meta' && (rw.data as { source?: string }).source !== 'sum');
  if (metas.length === 0) {
    // 旧数据:turn/meta 没落过 → 只给聚合数
    body.innerHTML = `<div class="mm-empty">该会话无逐次调用记录(旧版本数据)</div>`;
    return;
  }
  // 重建每次调用的"做了什么":本 turn 的 tool/call 事件按 seq 夹在相邻两次 cost 事件之间。
  // 调用 i 之后执行的工具 = seq ∈ (metas[i], metas[i+1]);最后一次调用 → 输出最终回答。
  const stepTools = rows.filter((rw) => rw.type === 'tool/call' && rw.turnId === turnId);
  const toolsAfter = (i: number): ConvEventRow[] => {
    const lo = metas[i].seq;
    const hi = i + 1 < metas.length ? metas[i + 1].seq : Infinity;
    return stepTools.filter((t) => t.seq > lo && t.seq < hi);
  };
  const toolBrief = (t: ConvEventRow): string => {
    const d = t.data as { name?: string; args?: string };
    const args = (d.args ?? '').replace(/\s+/g, ' ').slice(0, 60);
    return `${d.name ?? '?'}${args ? `(${args}…)` : '()'}`;
  };
  const fmtCost = (n: number): string => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
  const totIn = metas.reduce((a, rw) => a + Number((rw.data as { tokensIn?: number }).tokensIn ?? 0), 0);
  const totOut = metas.reduce((a, rw) => a + Number((rw.data as { tokensOut?: number }).tokensOut ?? 0), 0);
  const totUsd = metas.reduce((a, rw) => a + Number((rw.data as { costUSD?: number }).costUSD ?? 0), 0);
  const totCache = metas.reduce((a, rw) => a + Number((rw.data as { cacheRead?: number }).cacheRead ?? 0), 0);
  body.innerHTML = '';
  metas.forEach((rw, i) => {
    const d = rw.data as { tokensIn?: number; tokensOut?: number; costUSD?: number; source?: string; cacheRead?: number };
    const when = new Date(rw.ts).toLocaleTimeString();
    const after = toolsAfter(i);
    // 行摘要:这次调用之后做了什么(工具名列表 / 最终回答)
    const action = after.length === 0
      ? (i + 1 === metas.length ? `${sv.checkCircle} 输出最终回答` : '(无工具动作)')
      : sv.wrench + ' ' + after.map((t) => (t.data as { name?: string }).name ?? '?').join(' · ');
    // 缓存命中标注(cache_read ~10% 价,命中率高 = 长会话成本低)
    const cacheTag = (d.cacheRead ?? 0) > 0 ? ` <span class="tok-cache" title="cache_read(缓存命中,~10% 价)">⚡${fmt(d.cacheRead ?? 0)}</span>` : '';
    const row = document.createElement('div');
    row.className = 'tok-row tok-row-click';
    row.innerHTML = `<div class="tok-row-main"><span class="tok-idx">${i + 1}</span>
      <span class="tok-src">${escHtml(tokenSourceLabel(d.source))}</span>
      <span class="tok-nums">↑${fmt(d.tokensIn ?? 0)} ↓${fmt(d.tokensOut ?? 0)}${cacheTag}</span>
      <span class="tok-cost">${fmtCost(Number(d.costUSD ?? 0))}</span>
      <span class="tok-time">${when}</span></div>
      <div class="tok-row-sub" title="${escHtml(action)}">${escHtml(action)}</div>`;
    // 展开:本次调用后的每个工具动作(名称 + 参数摘要)+ 完整事件 JSON + 复制
    const detail = document.createElement('div');
    detail.className = 'tok-detail';
    detail.hidden = true;
    const toolLines = after.map((t) => `<div class="tok-tool-line">${sv.wrench} ${escHtml(toolBrief(t))}</div>`).join('');
    detail.innerHTML = `<div class="tok-detail-meta">seq ${rw.seq} · ${new Date(rw.ts).toLocaleString()} · ${escHtml(tokenSourceLabel(d.source))}</div>
      ${toolLines}
      <pre class="tok-detail-json">${escHtml(JSON.stringify(rw.data, null, 2))}</pre>
      <button class="tok-copy" type="button">复制 JSON</button>`;
    row.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('.tok-copy')) return;
      detail.hidden = !detail.hidden;
      place(); // 展开收起后高度变化 → 重新定位防溢出
    });
    (detail.querySelector('.tok-copy') as HTMLButtonElement).onclick = (ev) => {
      ev.stopPropagation();
      void navigator.clipboard.writeText(JSON.stringify(rw.data, null, 2));
      (ev.target as HTMLElement).textContent = '已复制';
      setTimeout(() => { (ev.target as HTMLElement).textContent = '复制 JSON'; }, 1200);
    };
    body.appendChild(row);
    body.appendChild(detail);
  });
  const total = document.createElement('div');
  total.className = 'tok-row tok-total';
  total.innerHTML = `<span class="tok-idx">Σ</span><span class="tok-src">${metas.length} 次调用</span><span class="tok-nums">↑${fmt(totIn)} ↓${fmt(totOut)}${totCache > 0 ? ` <span class="tok-cache" title="其中缓存读取(≈10% 价)">⚡${fmt(totCache)}</span>` : ''}</span><span class="tok-cost">${fmtCost(totUsd)}</span><span class="tok-time"></span>`;
  body.appendChild(total);
  place();
}

function empty(text: string, sub?: string, icon?: string): HTMLElement {
  const d = document.createElement('div');
  d.className = 'empty';
  // 引导性空态:传入图标时用它替换默认气泡(::before),视觉锚点先于文字
  if (icon) {
    d.classList.add('has-icon');
    const i = document.createElement('span');
    i.className = 'empty-icon';
    i.innerHTML = icon;
    d.appendChild(i);
  }
  d.textContent = text;
  if (sub) {
    const s = document.createElement('span');
    s.className = 'empty-sub';
    s.textContent = sub;
    d.appendChild(s);
  }
  return d;
}

// ── 滚动控制(单一状态机)/ Scroll control (single state machine) ──
//
// 设计原则 / Design:
// 1. 视口模式只有一个真值 `follow`,三个互斥状态:
//    - 'follow'  : 用户在底部 → 内容增长自动贴底(流式期间每帧跟随)
//    - 'hold'    : 用户在看历史/已取消 → 一切程序滚动禁止;重渲染按 turn 锚点复原位
//    - 'pin'     : 切会话恢复 → 用记忆的 scrollTop 复位一次性消费
//    谁该滚、谁不该滚,只看这一个变量,不再有 7 个 flag 互相打架。
//    One source of truth. No flag soup.
// 2. userAtBottom 主要由 scroll 事件维护(scroll 事件是唯一能区分
//    「程序设置 scrollTop」与「内容增长导致 dist 变化」的信号,
//    在 scroll 回调里读 layout 是被动且准确的)。
//    唯一例外:向上滚轮不等 scroll 事件、直接置 hold(见 wheel 监听处)
//    —— 流式期间程序每帧贴底,等 scroll 事件永远抢不过 rAF。
// 3. 底部阈值统一 BOTTOM_EPS,不再 100/120 混用。
// 4. content-visibility: auto 的屏外 turn 永远是 160px 占位(读 scrollHeight
//    不会让 Chromium 布局它们),贴底前必须剥离视口下方 turn 的 cv 强制真实布局,
//    否则 scrollTop=scrollHeight 被 clamp 到列表中间。剥离集中在一个函数。
// 5. 锚点恢复只在 renderMain 的全量重建路径消费一次,消费即清零,
//    不允许锚点跨渲染残留(历史 bug 根源之一)。

const BOTTOM_EPS = 120;

/** 上一帧 scrollTop(方向判定用):向上滚动 = 明确离开底部意图。
 *  程序滚动分支同样更新,避免切会话/贴底后残留陈旧值误判方向。 */
let lastScrollTop = 0;

/** 视口状态:'follow' 跟随底部 | 'hold' 冻结(看历史/已取消) | 'pin' 一次性恢复记忆位置 */
let viewMode: 'follow' | 'hold' | 'pin' = 'follow';
let scrollDownScheduled = false; // rAF 防抖标记(跟随模式的内容跟随)
/** 程序自身设置 scrollTop(scrollDown / snapToBottomReal 等)时短暂为 true,
 *  onScroll 看到此标志就跳过状态机判定 —— 否则「scrollHeight 抖动 → dist 临时
 *  变大 → 误判 hold → 下一帧 scrollDown 跳过 → 视口卡住」的死循环,表现为
 *  「滚动条乱跳」。 / Skip state-machine transition when we set scrollTop
 *  ourselves — prevents content-visibility scrollHeight jitter from
 *  short-circuiting follow mode mid-stream. */
let programmaticScroll = 0;
/** 程序设置 scrollTop 的唯一入口:计数控制 onScroll 不做状态机转换。
 *  scroll 事件在设置后、下一帧前同步派发,rAF 里清零是安全的。 */
function setProgScrollTop(el: HTMLElement, v: number): void {
  programmaticScroll++;
  el.scrollTop = v;
  requestAnimationFrame(() => { programmaticScroll = Math.max(0, programmaticScroll - 1); });
}
/** 兼容旧名:大量调用点读它。真实来源是 viewMode,由 syncAtBottomFlag() 维护。 */
let userAtBottom = true;
/** 用户点「取消」后的硬冻结:连 scroll 事件都不许把 hold 升级回 follow,
 *  只有 wheel/keydown/pointerdown/发送/切会话等真实交互解冻。
 *  防取消瞬间的惯性滚动/程序滚动把视口拽走。 */
let scrollFrozen = false;
/** 冻结期最后一条 turn 的渲染签名:内容没变就不重建。
 *  重建会重挂 iframe/图片(blob 重载 + 高度回流),取消后残留事件一来一回就是可见抖动。 */
let frozenSig: string | null = null;
let scrollRestoredMid = false;
/** 重渲染锚点:最顶可见 turn 的 idx + 视口顶相对该 turn 顶的偏移。
 *  renderMain 全量重建前捕获,重建后 applyScrollAnchor 消费一次即清零。 */
let scrollAnchorTurnIdx: number | null = null;
let scrollAnchorOffset = 0;

function syncAtBottomFlag(): void {
  userAtBottom = viewMode === 'follow';
}

/** 真实用户交互(滚轮/键盘/拖滚动条/点按钮)→ 解除硬冻结。 */
function userUnfreeze(): void {
  scrollFrozen = false;
}

/** 向上滚动意图:流式期间程序每帧贴底,scroll 事件(或被 programmaticScroll
 *  吞掉、或几何上仍近底部)永远判不出用户想上翻 —— 必须在输入事件里同步置 hold,
 *  并作废已排队的贴底 rAF,否则表现为「滚不上去 + 视口上下抖」。
 *  Upward wheel intent must flip to hold synchronously at the input event:
 *  during streaming the per-frame stick rAF wins every race against the
 *  scroll event (which is either swallowed by programmaticScroll or still
 *  geometrically near bottom), producing scroll-lock + vertical jitter. */
function wheelScrollUpIntent(): void {
  scrollFrozen = false;
  userAtBottom = false;
  if (viewMode === 'follow') viewMode = 'hold';
  scrollDownScheduled = false; // 作废已排队/在途的贴底帧
}

function turnsEl(): HTMLElement | null {
  return document.getElementById('turns');
}

/** content-visibility 剥离贴底:临时把视口下方 turn 的 cv 置 visible,
 *  量出真实末尾后立刻恢复为 auto。占位高度会让 scrollTop 被 clamp 错位。
 *  ⚠️ 一帧只写一次 scrollTop:strip 前后布局不同,clampedBottom 值也不同,
 *  多次写不同目标正是流式期间「滚动条上下抖动」的根因(Windows 高 DPI 更明显)。 */
function snapToBottomReal(el: HTMLElement): void {
  const stripped: HTMLElement[] = [];
  for (const t of el.querySelectorAll('.turn')) {
    const h = t as HTMLElement;
    if (h.style.contentVisibility === 'visible') continue;
    const r = h.getBoundingClientRect();
    if (r.top >= el.clientHeight) {
      h.style.contentVisibility = 'visible';
      stripped.push(h);
    }
  }
  let target: number;
  if (stripped.length) {
    void el.offsetHeight; // strip 后强制 layout,量真实末尾
    target = clampedBottom(el);
    for (const h of stripped) h.style.contentVisibility = ''; // 恢复 auto,防布局残留累积
    void el.offsetHeight; // 恢复后占位高度回落
    target = Math.min(target, el.scrollHeight); // scrollHeight 收缩后浏览器侧再钳
  } else {
    void el.offsetHeight;
    target = clampedBottom(el);
  }
  setProgScrollTop(el, target); // 全程唯一一次 scrollTop 写入
  // 异步布局兜底(markdown/图片/字体晚到会继续增高):延迟一帧再贴一次,幂等无害。
  // 去重:同帧内若 scrollDown 已排了新的 snap,旧兜底直接跳过,避免同帧两次写不同目标。
  // / Late async layout keeps growing content — one deferred re-snap, deduped.
  requestAnimationFrame(() => {
    if (scrollDownScheduled) return; // 已有更新的 snap 排队,让位
    if (viewMode === 'follow' && !scrollFrozen) setProgScrollTop(el, clampedBottom(el));
  });
}

/** 真实内容末尾(钳制):直接量最后一个子元素的底边(相对滚动容器)。
 *  不能用 scrollHeight − 占位总和:auto 态 turn 靠近视口时已真实渲染,
 *  offsetHeight=真实高度,扣掉会把目标钉在真底上方(滚动条到不了底部)。 */
function clampedBottom(el: HTMLElement): number {
  const last = el.lastElementChild as HTMLElement | null;
  if (!last) return el.scrollHeight;
  const elTop = el.getBoundingClientRect().top;
  const bottom = last.getBoundingClientRect().bottom - elTop + el.scrollTop;
  return Math.min(el.scrollHeight, Math.max(0, bottom));
}

// lastStrippedPlaceholder 已废弃删除:scrollHeight − 占位总和的算法在 auto 态
// turn 靠近视口时(已真实渲染)会扣掉真实高度,导致贴底目标偏小。
// / Removed: superseded by clampedBottom() which measures the real last element.

/** 内容增长的自动跟随(rAF 防抖,每帧最多一次)。
 *  仅 follow 模式生效;hold/pin 一律不动。 */
function scrollDown(): void {
  if (viewMode !== 'follow' || scrollFrozen) return;
  if (scrollDownScheduled) return;
  scrollDownScheduled = true;
  requestAnimationFrame(() => {
    scrollDownScheduled = false;
    if (viewMode !== 'follow' || scrollFrozen) return;
    const el = turnsEl();
    // 高频路径(流式 token 每帧):轻量贴底 — 只量最后一个子元素,不做 strip 循环。
    // snapToBottomReal 遍历全部 turn 的 getBoundingClientRect + 2 次强制 reflow,
    // 长会话(几百 turn)下每帧 O(n) 布局读取会吃满主线程,卡 UI/IME。
    // strip 校正只在低频 scrollDownForce(用户显式操作/tool 事件)时执行。
    // High-frequency path: measure last child only — no strip loop, no forced reflow storm.
    if (el) setProgScrollTop(el, clampedBottom(el));
  });
}

/** 显式贴底:用户主动操作(发送/切会话/点回底按钮)或默认路径。
 *  - force=true:用户显式意愿,无视冻结,切换到 follow 模式。
 *  - force=false:程序默认(空会话等)只在前台非冻结时执行。 */
function scrollDownForce(force = false): void {
  if (scrollFrozen && !force) return;
  scrollDownScheduled = false;
  scrollFrozen = false;
  viewMode = 'follow';
  syncAtBottomFlag();
  scrollAnchorTurnIdx = null; // 显式贴底 = 锚点作废
  const el = turnsEl();
  if (el) snapToBottomReal(el);
}

/** 抓取视口锚点(最顶可见 turn + 偏移)。hold 模式下重渲染前调用。 */
function captureScrollAnchor(): void {
  const el = turnsEl();
  if (!el) return;
  const top = el.getBoundingClientRect().top;
  for (const t of el.querySelectorAll<HTMLElement>('.turn[data-idx]')) {
    const r = t.getBoundingClientRect();
    if (r.bottom > top + 4) {
      scrollAnchorTurnIdx = Number(t.dataset.idx);
      scrollAnchorOffset = r.top - top;
      return;
    }
  }
}

/** 按锚点恢复视口;锚点失效(被删)则贴底。消费即清零。 */
function applyScrollAnchor(): void {
  const el = turnsEl();
  const idx = scrollAnchorTurnIdx;
  scrollAnchorTurnIdx = null;
  if (!el || idx == null) { scrollDownForce(true); return; }
  const target = el.querySelector<HTMLElement>(`.turn[data-idx="${idx}"]`);
  if (!target) { scrollDownForce(true); return; }
  void el.offsetHeight; // 强制 layout,offsetTop 才新鲜
  setProgScrollTop(el, target.offsetTop - scrollAnchorOffset);
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
  userAtBottom = dist < BOTTOM_EPS;
  if (!userAtBottom) viewMode = 'hold';
  scrollRestoredMid = !userAtBottom;
}

// ── 滚动位置记忆:切频道保存/恢复 scrollTop ──
// ── (滚动位置记忆已移除:切频道总是跳底看最新) ──

// ---------- 回到最新消息按钮 / Jump-to-bottom button ----------
/** 用户滚离底部时显示浮动箭头,点击回到底部。 */
// Show floating arrow when user scrolls up; click to jump to bottom.
// Guard: 防止 reload 后重复创建 Observer(内存泄漏)
let scrollBottomInited = false;
// ── approval 档位常驻指示 + 下拉菜单 ──
// 输入框旁 pill:显示当前档位(always=橙点「确认」/ never=绿点「自动」…),点击展开五档菜单直接选,
// 不再「点一次跳一个状态」。选中即保存;自动档(never)持久生效,不再二次确认/定时回落。
// Approval pill: persistent indicator + dropdown menu (pick a tier directly), saved immediately.
const APPROVAL_TIERS: ApprovalPolicy[] = ['always', 'untrusted', 'onFailure', 'onRequest', 'never'];
let approvalCurrent: ApprovalPolicy = 'always';
let approvalMenuBound = false;

function approvalModeLabel(p: ApprovalPolicy): string {
  return tr(`approval.pill.${p}`);
}

/** 展开/收起审批档位菜单(供 pill 点击与外部 Esc 复用) */
function closeApprovalMenu(): void {
  const menu = document.getElementById('approval-menu');
  const pill = document.getElementById('approval-pill');
  if (menu && !menu.hidden) menu.hidden = true;
  pill?.setAttribute('aria-expanded', 'false');
}

async function selectApprovalMode(next: ApprovalPolicy): Promise<void> {
  if (next === approvalCurrent) return;
  try {
    const cur = await api.getSettings();
    await api.saveSettings({ ...cur, approval: next });
    // 以主进程回读为准:保存被拒/其它窗口改写时不显示假状态
    const saved = await api.getSettings();
    approvalCurrent = saved.approval;
    syncApprovalPill();
    if (saved.approval === next) uxToast.info(tr('approval.pill.switched', { mode: approvalModeLabel(next) }));
    else uxToast.warn(tr('approval.pill.rejected'));
  } catch {
    uxToast.warn(tr('approval.pill.rejected'));
    syncApprovalPill();
  }
}

function initApprovalPill(policy: ApprovalPolicy): void {
  approvalCurrent = policy;
  syncApprovalPill();
  const pill = document.getElementById('approval-pill');
  const menu = document.getElementById('approval-menu');
  if (!pill || !menu || approvalMenuBound) return;
  approvalMenuBound = true;
  pill.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) {
      syncApprovalPill();
      menu.hidden = false;
      pill.setAttribute('aria-expanded', 'true');
      menu.querySelector<HTMLButtonElement>('.ap-item[aria-checked="true"]')?.focus();
    } else {
      closeApprovalMenu();
    }
  });
  menu.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLButtonElement>('.ap-item');
    if (!item) return;
    const next = item.dataset.mode as ApprovalPolicy;
    closeApprovalMenu();
    void selectApprovalMode(next);
  });
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>('.ap-item')];
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeApprovalMenu(); pill.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
  });
  // 点外部 / Esc 收起
  document.addEventListener('click', (e) => {
    if (menu.hidden) return;
    const wrap = document.getElementById('approval-wrap');
    if (wrap && !wrap.contains(e.target as Node)) closeApprovalMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) closeApprovalMenu();
  });
}

function syncApprovalPill(): void {
  const pill = document.getElementById('approval-pill');
  const menu = document.getElementById('approval-menu');
  if (pill) {
    pill.dataset.mode = approvalCurrent;
    const label = pill.querySelector('.ap-label');
    if (label) label.textContent = approvalModeLabel(approvalCurrent);
    pill.title = tr('approval.pill.title');
  }
  if (menu) {
    menu.innerHTML = APPROVAL_TIERS.map((p) => {
      const on = p === approvalCurrent;
      return `<button type="button" class="ap-item" role="menuitemradio" aria-checked="${on}" data-mode="${p}"${on ? ' tabindex="0"' : ' tabindex="-1"'}>` +
        `<span class="ap-dot" data-mode="${p}"></span>` +
        `<span class="ap-item-text"><span class="ap-item-label">${esc(approvalModeLabel(p))}</span>` +
        `<span class="ap-item-desc">${esc(tr(`approval.desc.${p}`))}</span></span>` +
        `<span class="ap-item-check" aria-hidden="true">${on ? svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>') : ''}</span></button>`;
    }).join('');
  }
  // 设置页 select 若已渲染,双向同步
  const sel = document.getElementById('s-approval') as HTMLSelectElement | null;
  if (sel) sel.value = approvalCurrent;
}

function initScrollBottomBtn(): void {
  const turns = document.getElementById('turns');
  const btn = document.getElementById('scroll-bottom-btn');
  const input = document.getElementById('input');
  if (!turns || !btn) return;
  if (scrollBottomInited) return; // 已初始化过,不重复 / Already inited, skip
  scrollBottomInited = true;

  // 动态测量 #input 高度(含 attach-row 展开),更新 CSS 变量 → scroll-bottom-btn 自动跟随。
  // Measure #input height (including attach-row expansion), update CSS var for dynamic button position.
  const measureInput = () => {
    if (input) {
      const h = input.offsetHeight;
      document.documentElement.style.setProperty('--input-h', h + 'px');
    }
  };
  measureInput();
  // 监听 #input 子树变化(attach-row 展开/收起)和 textarea 尺寸变化。
  if (input) {
    new MutationObserver(() => measureInput()).observe(input, { childList: true, subtree: true, attributes: true });
    new ResizeObserver(() => measureInput()).observe(input);
  }

  const update = () => {
    const dist = turns.scrollHeight - turns.scrollTop - turns.clientHeight;
    if (dist > 200) {
      btn.classList.add('visible');
    } else {
      btn.classList.remove('visible');
      if (unreadCount > 0) { unreadCount = 0; updateBadge(); }
    }
  };
  // 注意:userAtBottom 必须只由 scroll 事件更新,不能由 MO 触发。
  // 流式 token 涌入时 scrollHeight 增大但 scrollTop 不会自动跟随(overflow-anchor: none),
  // 此时 dist 临时 > 120,如果由 MO 更新 userAtBottom 会让 scrollDown 跳过滚动,
  // 导致用户在新消息来时看不到内容(底部"塞"在视口下面)。
  // userAtBottom must only be updated by the scroll event, not by MutationObserver:
  // streaming tokens grow scrollHeight but scrollTop doesn't auto-follow
  // (because overflow-anchor: none). A naive MO-triggered update would compute
  // dist > 120 from the lag and wrongly set userAtBottom=false, causing
  // scrollDown to skip the next frame and hiding the new content below the fold.
  // ── 状态机核心转换:scroll 事件 ──
  // userAtBottom/viewMode 只在这里被内容几何更新(程序滚动也会经过这里,
  // 但程序滚动总是贴底 → dist≈0 → follow,自洽)。MO 不许改这些状态
  // (流式 token 增大 scrollHeight 时 dist 临时变大,MO 更新会误判 hold,
  //  导致 scrollDown 跳过 → 新内容藏在视口下面)。
  // State machine transition: scroll event is the ONLY place that updates
  // userAtBottom/viewMode from geometry. MutationObserver must NOT touch it.
  const onScroll = () => {
    // 程序自身设置的 scrollTop 不参与状态机判定 —— content-visibility 占位
    // 高度抖动会让 dist 临时越界,误判 hold 后 scrollDown 跳过 → 视口卡住乱跳。
    // / Programmatic scrolls bypass state transitions: scrollHeight jitter
    // under content-visibility would otherwise flip follow→hold mid-stream.
    if (programmaticScroll > 0) { lastScrollTop = turns.scrollTop; update(); return; }
    const dist = turns.scrollHeight - turns.scrollTop - turns.clientHeight;
    // 向上滚动(.scrollTop 变小)是明确的离开底部意图:无视几何死区,直接 hold。
    // 流式贴底每帧把 scrollTop 拉到底,仅靠 dist<BOTTOM_EPS 判定会让小幅上滚
    // 落在 120px 死区内被弹回 —— 这是「上下抖动」的另一半根因。
    // An upward scrollTop delta is an explicit leave-bottom intent: honor it
    // regardless of the geometric epsilon, otherwise a small upward flick
    // lands inside the 120px dead zone and snaps right back (jitter).
    if (turns.scrollTop < lastScrollTop - 1) {
      wheelScrollUpIntent();
    } else {
      userAtBottom = dist < BOTTOM_EPS;
      if (!scrollFrozen) viewMode = userAtBottom ? 'follow' : 'hold';
    }
    lastScrollTop = turns.scrollTop;
    // 硬冻结中即便几何到底也不升级 follow(取消后的惯性滚动不许拽回)
    update();
  };

  // 用户真实滚动交互(滚轮/触摸板/键盘/拖滚动条)→ 解冻程序滚动。
  // 程序设置 scrollTop 也会触发 scroll 事件,所以解冻只认 wheel/keydown/pointerdown。
  // Real user scrolling (wheel / trackpad / keys / scrollbar drag) unfreezes.
  // Programmatic scrollTop also fires scroll events — hence wheel/keydown/pointer only.
  turns.addEventListener('wheel', userUnfreeze, { passive: true });
  // ⚠️ 流式贴底竞态:程序每帧 rAF 贴底,scroll 事件(被 programmaticScroll 吞掉
  //  或几何上仍近底)永远判不出「用户想上翻」。wheel 上滑必须在输入事件同步置
  //  hold 并作废已排队的贴底帧 —— 否则滚轮被程序滚动逐帧吃掉,滚不上去 + 抖动。
  //  向下的 wheel 交给 scroll 事件几何判定(贴底跟随语义不变)。
  //  Trackpad wheel deltas are fractional — accumulate until |sum| crosses 1
  //  before deciding direction, so slow two-finger drags still register.
  let wheelVertAccum = 0;
  turns.addEventListener('wheel', (e) => {
    wheelVertAccum += e.deltaY;
    if (Math.abs(wheelVertAccum) < 1) return; // 小于 1px 的垂直分量不判向,继续累积
    const up = wheelVertAccum < 0;
    wheelVertAccum = 0;
    if (!up) return; // 向下滚不抢状态机,交给 scroll 事件
    wheelScrollUpIntent();
  }, { passive: true });
  turns.addEventListener('keydown', userUnfreeze);
  turns.addEventListener('pointerdown', userUnfreeze);

  turns.addEventListener('scroll', onScroll, { passive: true });
  // 内容变化时只检查按钮是否显示,不动 userAtBottom;真正跟随由 streamAppend
  // 之后的 scrollDown() rAF 负责。
  // MO only toggles the jump-to-bottom button; auto-follow is the job of
  // scrollDown() in streamAppend (which reads the unchanged userAtBottom).
  let moTimer: ReturnType<typeof setTimeout> | null = null;
  const mo = new MutationObserver(() => {
    if (moTimer) return;
    moTimer = setTimeout(() => { moTimer = null; update(); }, 150);
  });
  mo.observe(turns, { childList: true, subtree: true });

  btn.addEventListener('click', () => {
    scrollDownForce(true); // 用户显式点击 → 绕过冻结
    btn.classList.remove('visible');
    if (unreadCount > 0) { unreadCount = 0; updateBadge(); }
  });
}

// 更新 scroll-bottom-btn 上的未读计数 badge / Update unread badge on scroll-bottom-btn
function updateBadge(): void {
  const btn = document.getElementById('scroll-bottom-btn');
  if (!btn) return;
  let badge = btn.querySelector('.scroll-badge');
  if (unreadCount > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'scroll-badge';
      btn.appendChild(badge);
    }
    badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
  } else {
    badge?.remove();
  }
}

// ── 进度跟随:工具/状态事件到达且用户在底部时贴底 ──
// scrollDown 自带 follow/冻结守卫 + rAF 合并,这里只做事件侧的显式触发点。
// Progress stick: explicit trigger on tool/status events; guards live in scrollDown.
function stickToBottomSoon(): void {
  if (userAtBottom && !scrollFrozen) scrollDown();
}

// 滚离底部 + 有新工具动作 → jump 按钮呼吸提示(1.4s 自灭,定时器去重)。
// Breathing hint on the jump-to-bottom button when new tool activity arrives off-screen.
function pulseJumpBtn(): void {
  const jbtn = document.getElementById('scroll-bottom-btn');
  if (!jbtn || jbtn.classList.contains('visible')) return;
  jbtn.classList.add('has-new');
  if (jbtn.dataset.newTimer) return;
  const t = window.setTimeout(() => { delete jbtn.dataset.newTimer; jbtn.classList.remove('has-new'); }, 1400);
  jbtn.dataset.newTimer = String(t);
}

// ---------- settings ----------
// 主题切换:改 <html data-theme>,变量级切换,所有窗口共享(主/dashboard/files/quick 都用 styles.css)。
function applyTheme(theme: 'auto' | 'dark' | 'light' | 'aurora' | 'serene' | 'tahoe' | 'sierra' | 'craft' | 'seed'): void {
  // auto(v3.6.3):跟随系统深浅色 — data-theme 写解析后的实际主题,data-theme-setting 保留用户选择
  if (theme === 'auto') {
    if (!autoThemeMql) {
      autoThemeMql = window.matchMedia('(prefers-color-scheme: dark)');
      autoThemeMql.addEventListener('change', () => {
        if ((document.documentElement.dataset.themeSetting || '') === 'auto')
          document.documentElement.dataset.theme = autoThemeMql!.matches ? 'dark' : 'light';
      });
    }
    document.documentElement.dataset.theme = autoThemeMql.matches ? 'dark' : 'light';
  } else {
    document.documentElement.dataset.theme = theme;
  }
  document.documentElement.dataset.themeSetting = theme;
  // SEED 主题切换时重渲小镇(SVG 风格跟随主题) / Re-render town on theme switch (SVG style follows theme)
  if (currentView === 'town') renderTown();
  if (currentView === 'nexus') renderNexus();
}
let autoThemeMql: MediaQueryList | null = null;

/** 全局字号缩放:在 <html> 上设 fontSize,所有继承字号(含 .answer / .bubble)自动跟随 */
/** Global font scaling: set fontSize on <html>, all inheriting elements follow. */
function applyFontScale(scale: number): void {
  document.documentElement.style.fontSize = `${(scale / 100) * 13}px`;
}

// 紧凑模式开关落 body class:CSS 侧 .meta-compact 规则早已就位(hover/focus-within 才显示
// ai-meta-row),但此前从未接线 —— 开关存了设置却无任何效果(死样式)。
// Compact-mode toggle lands on body class. The CSS rules (.meta-compact) existed but were
// never wired: the setting persisted yet had zero visual effect.
function applyCompactMeta(on: boolean): void {
  document.body.classList.toggle('meta-compact', on);
}

async function showSettings() {
  currentView = 'settings';
  hideAllViews();
  document.getElementById('settings-view')!.classList.add('active');
  syncViewButtons();
  const s = await api.getSettings();
  budgetCache = s.budget ?? { enabled: false, perSessionLimit: 0, dailyLimit: 0 };
  localMcpServerCache = s.localMcpServer ?? { enabled: false, port: 18109, token: '' };
  remoteMcpServersCache = s.remoteMcpServers ?? [];
  disabledPluginsCache = s.disabledPlugins ?? [];
  disabledToolsCache = Array.isArray(s.disabledTools) ? s.disabledTools.filter((x): x is string => typeof x === 'string') : [];
  // 接力链缓存必须在 markClean() 之前回填!markClean 会用 readSettingsForm() 覆写
  // lastSettingsSnapshot,而 readSettingsForm 读的正是 goalChainCache —— 若此时缓存
  // 还是模块初始值 [],快照被毒化成空链,随后 L5900 处的回填再读毒化快照 ⇒ 链被清空。
  // (budget/mcpServers/disabledPlugins 等缓存都在此同步,goalChainCache 漏了才踩坑)
  // Seed goal-chain cache BEFORE markClean(): markClean overwrites lastSettingsSnapshot
  // from readSettingsForm() which reads goalChainCache — a late seed would round-trip
  // the empty init value back into the snapshot and wipe the chain on next save.
  goalChainCache = s.goalProfileChain ?? [];
  // 登录门禁:快照给 readSettingsForm 回填用(main 侧剥离后整包保存不伤凭据)。
  // Snapshot for readSettingsForm pass-through (main strips it; bulk save can't hurt credentials).
  (window as unknown as { __authSnapshot?: AuthSettings }).__authSnapshot = s.auth;
  lastSettingsSnapshot = s;
  const root = document.getElementById('settings')!;
  root.innerHTML = `
    <div class="card">
      <div style="display:flex;align-items:center;gap:10px">
        <button id="s-back" class="ghost">${tr('settings.back')}</button>
        <h2 style="margin:0">${tr('settings.title')}</h2>
      </div>
      <div class="sub" style="margin-bottom:12px">${tr('settings.sub')}</div>
      <input id="s-search" class="settings-search" data-i18n-placeholder="settings.search" placeholder="${esc(tr('settings.search'))}" spellcheck="false" />

      <div class="s-layout">
        <nav class="s-nav">
        <button class="s-tab active" data-stab="model">${tr('settings.tab.model')}</button>
        <button class="s-tab" data-stab="appearance">${tr('settings.tab.appearance')}</button>
        <button class="s-tab" data-stab="engine">${tr('settings.tab.engine')}</button>
        <button class="s-tab" data-stab="tools">${tr('settings.tab.tools')}</button>
        <button class="s-tab" data-stab="mcp">${tr('settings.tab.mcp')}</button>
        <button class="s-tab" data-stab="advanced">${tr('settings.tab.advanced')}</button>
        <button class="s-tab" data-stab="security">${tr('settings.tab.security')}</button>
        <button class="s-tab" data-stab="messaging">${tr('settings.tab.messaging')}</button>
        <button class="s-tab" data-stab="plugins">${tr('settings.tab.plugins')}</button>
        <button class="s-tab" data-stab="skills">${tr('settings.tab.skills')}</button>
        <button class="s-tab" data-stab="goal">${tr('settings.tab.goal')}</button>
        <button class="s-tab" data-stab="mesh">${tr('settings.tab.mesh')}</button>
        </nav>
        <div class="s-body">

      <div class="s-tab-panel" data-panel="model">
      <div class="s-section">
        <h3>${tr('settings.sec.api')}</h3>
        <div class="field"><label>${tr('settings.preset')}</label><select id="s-preset">
          ${PRESETS.map((p) => `<option value="${p.id}" ${p.id === s.presetId ? 'selected' : ''}>${tr(p.labelKey)}</option>`).join('')}
        </select></div>
        <div class="field"><label>API Key</label><div class="row"><div class="key-eye-wrap"><input id="s-key" type="password" value="${esc(s.apiKey)}" /><span class="key-eye" data-target="s-key">👁</span></div><button id="s-balance" class="btn-xs">${tr('balance.query')}</button></div></div>
        <div class="field"><label>Base URL</label><input id="s-base" value="${esc(s.baseURL)}" /></div>
        <div class="field"><label>${tr('settings.modelId')}</label><div class="row"><input id="s-model" value="${esc(s.model)}" /><button id="s-scan-models" class="btn-xs" style="display:none">${SVGI_SET.clock(11)} ${esc(tr('settings.ollama.scanBtn'))}</button></div></div>
        <div class="field"><label>${tr('settings.protocol')}</label><select id="s-proto">
          <option value="openai" ${s.apiProtocol === 'openai' ? 'selected' : ''}>${tr('settings.proto.openai')}</option>
          <option value="anthropic" ${s.apiProtocol === 'anthropic' ? 'selected' : ''}>Anthropic</option>
        </select></div>
        <div class="field"><label>Reasoning effort</label><select id="s-reason">${REASONS.map(
          (r) => `<option value="${r}" ${r === s.reasoning ? 'selected' : ''}>${r}</option>`,
        ).join('')}</select></div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.sec.price')}</h3>
        <div class="field"><label>${tr('settings.price')}</label>
          <div class="row"><input id="s-pin" type="number" step="0.01" value="${s.priceInPerMTok}" /><input id="s-pout" type="number" step="0.01" value="${s.priceOutPerMTok}" /></div>
        </div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.sec.embed')}</h3>
        <div class="field-desc">${tr('settings.embed.desc')}</div>
        <div class="field"><label>${tr('settings.embed.model')}</label><input id="s-embed-model" value="${esc(s.embedModel || 'embedding-3')}" /></div>
        <div class="field"><label>${tr('settings.embed.baseURL')}</label><input id="s-embed-base" value="${esc(s.embedBaseURL || '')}" placeholder="${esc(tr('settings.embed.baseURLPh'))}" /></div>
        <div class="field"><label>${tr('settings.embed.apiKey')}</label><div class="key-eye-wrap"><input id="s-embed-key" type="password" value="${esc(s.embedApiKey || '')}" placeholder="${esc(tr('settings.embed.apiKeyPh'))}" /><span class="key-eye" data-target="s-embed-key">👁</span></div></div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.profile.title')} <span class="field-desc" style="display:inline;font-weight:400;text-transform:none;letter-spacing:0">${tr('settings.profile.hint')}</span></h3>
        <div class="profile-add-row">
          <span class="field-desc">${tr('settings.profile.listHint')}</span>
          <button id="s-profile-add" class="primary btn-sm" style="white-space:nowrap">＋ ${tr('settings.profile.addModel')}</button>
        </div>
        <div id="s-profile-list" style="margin-top:8px"></div>
      </div>
      </div><!-- /model panel -->

      <div class="s-tab-panel" data-panel="appearance" style="display:none">
      <div class="s-section">
        <h3>${tr('settings.sec.ui')}</h3>
        <div class="field"><label>${tr('settings.lang')}</label><select id="s-lang">
          ${LANGS.map((l) => `<option value="${l.id}" ${l.id === s.lang ? 'selected' : ''}>${l.label}</option>`).join('')}
        </select></div>
        <div class="field"><label>${tr('settings.theme')}</label><select id="s-theme">
          <option value="auto" ${s.theme === 'auto' ? 'selected' : ''}>${tr('settings.theme.auto')}</option>
          <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>${tr('settings.theme.dark')}</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>${tr('settings.theme.light')}</option>
          <option value="aurora" ${s.theme === 'aurora' ? 'selected' : ''}>${tr('settings.theme.aurora')}</option>
          <option value="serene" ${s.theme === 'serene' ? 'selected' : ''}>${tr('settings.theme.serene')}</option>
          <option value="tahoe" ${s.theme === 'tahoe' ? 'selected' : ''}>${tr('settings.theme.tahoe')}</option>
          <option value="sierra" ${s.theme === 'sierra' ? 'selected' : ''}>${tr('settings.theme.sierra')}</option>
          <option value="craft" ${s.theme === 'craft' ? 'selected' : ''}>${tr('settings.theme.craft')}</option>
          <option value="seed" ${s.theme === 'seed' ? 'selected' : ''}>${tr('settings.theme.seed')}</option>
        </select></div>
        <div class="field"><label>${tr('settings.fontScale')}</label><select id="s-font-scale">
          <option value="100" ${(s.fontScale ?? 100) === 100 ? 'selected' : ''}>100%</option>
          <option value="112" ${s.fontScale === 112 ? 'selected' : ''}>112%</option>
          <option value="125" ${s.fontScale === 125 ? 'selected' : ''}>125%</option>
          <option value="150" ${s.fontScale === 150 ? 'selected' : ''}>150%</option>
        </select></div>
        <div class="field"><label>${tr('settings.townStyle')}</label><select id="s-town-style">
          <option value="classic" ${(s.townStyle ?? 'classic') === 'classic' ? 'selected' : ''}>${tr('settings.townStyle.classic')}</option>
          <option value="minecraft" ${s.townStyle === 'minecraft' ? 'selected' : ''}>${tr('settings.townStyle.minecraft')}</option>
        </select></div>
        <!-- 桌面宠物开关:本质是桌面外观项,原在「引擎」tab 不易发现,2026-12-10 挪到「外观」;ID 不变,保存链路零改动
             Desktop pet switch: it's a desktop-appearance item, moved from the engine tab (hard to discover); same id, save path untouched -->
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-pet-enabled" ${s.petEnabled ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-pet-enabled">${tr('settings.pet')}</label></div>
        <div class="field-desc">${tr('settings.pet.desc')}</div>
      </div>
      <div class="s-section">
      <h3>${tr('settings.appIcon')}</h3>
        <div class="field-desc">${tr('settings.appIcon.desc')}</div>
        <div class="icon-picker" id="s-icon-picker">
          ${[
            { key: 'k', label: '渐变 K', file: 'icon-e1-K-256.png' },
            { key: 'bg', label: '纯渐变', file: 'icon-e1-bg-256.png' },
            { key: 'default', label: '原版', file: 'icon.png' },
            { key: 'bluepurple', label: '蓝紫方块', file: 'icon-default-bluepurple-256.png' },
            { key: 'd1', label: 'D1', file: 'icon-d1-256.png' },
            { key: 'd2', label: 'D2', file: 'icon-d2-256.png' },
            { key: 'd3', label: 'D3', file: 'icon-d3-256.png' },
            { key: 'd4', label: 'D4', file: 'icon-d4-256.png' },
          ].map(opt => `
            <label class="icon-opt${(s.appIcon || 'k') === opt.key ? ' selected' : ''}" data-icon-key="${opt.key}">
              <input type="radio" name="app-icon" value="${opt.key}" ${(s.appIcon || 'k') === opt.key ? 'checked' : ''} style="display:none">
              <img data-icon-file="${opt.file}" alt="${opt.label}" class="icon-thumb">
              <span>${opt.label}</span>
            </label>`).join('')}
        </div>
      </div>
      <div class="s-section">
        <h3>${tr('settings.splash')}</h3>
        <div class="field-desc">${tr('settings.splash.desc')}</div>
        <div class="field"><label>${tr('settings.splash.kind')}</label><select id="s-splash-kind">
          ${splashOptionTags(s.splash?.kind || 'default')}
        </select></div>
        <div class="field"><label>${tr('settings.splash.ms')}</label>
          <input type="number" id="s-splash-ms" min="600" max="6000" step="100" value="${s.splash?.showMs ?? 1400}" style="width:110px">
        </div>
        <div class="field-desc">${tr('settings.splash.ms.desc')}</div>
      </div>
      <div class="s-section">
        <h3>${tr('settings.sec.window')}</h3>
        <div class="field"><label>${tr('settings.closeBehavior')}</label><select id="s-close-behavior">
          <option value="quit" ${s.closeBehavior === 'quit' ? 'selected' : ''}>${tr('settings.closeBehavior.quit')}</option>
          <option value="minimize" ${s.closeBehavior === 'minimize' ? 'selected' : ''}>${tr('settings.closeBehavior.minimize')}</option>
          <option value="tray" ${s.closeBehavior === 'tray' ? 'selected' : ''}>${tr('settings.closeBehavior.tray')}</option>
        </select></div>
        <div class="field-desc">${tr('settings.closeBehavior.desc')}</div>
      </div>
      </div><!-- /appearance panel -->

      <div class="s-tab-panel" data-panel="engine" style="display:none">
      <div class="s-section">
        <h3>${tr('settings.sec.agent')}</h3>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-plan" ${s.planMode ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-plan">${tr('settings.plan')}</label></div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-notify-done" ${s.notifyOnDone ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-notify-done">${tr('settings.notifyOnDone')}</label></div>
        <div class="field-desc">${tr('settings.notifyOnDone.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-cu-background" ${s.computerUseBackground ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-cu-background">${tr('settings.computerUseBackground')}</label></div>
        <div class="field-desc">${tr('settings.computerUseBackground.desc')}</div>
        <div class="field-btn-row"><button id="s-revoke-cu" class="ghost">${tr('settings.revokeCU')}</button></div>
        <div class="field-desc">${tr('settings.revokeCU.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-voice-auto" ${s.voiceAutoSend ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-voice-auto">${tr('settings.voiceAutoSend')}</label></div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-auto-skills" ${s.autoLoadSkills ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-auto-skills">${tr('settings.autoLoadSkills')}</label></div>
        <div class="field-desc">${tr('settings.autoLoadSkills.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-lazy-tools" ${s.lazyToolLoading !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-lazy-tools">${tr('settings.lazyTools')}</label></div>
        <div class="field-desc">${tr('settings.lazyTools.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-compact-meta" ${s.compactMeta ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-compact-meta">${tr('settings.compactMeta')}</label></div>
        <div class="field-desc">${tr('settings.compactMeta.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-conv-peek" ${s.convPeekTip !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-conv-peek">${tr('settings.convPeekTip')}</label></div>
        <div class="field-desc">${tr('settings.convPeekTip.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-deep-bg" ${s.v3DeepBackground !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-deep-bg">${tr('settings.v3DeepBackground')}</label></div>
        <div class="field-desc">${tr('settings.v3DeepBackground.desc')}</div>
        <div class="field"><label>${tr('settings.approval')}</label><select id="s-approval">
          <option value="always" ${s.approval === 'always' ? 'selected' : ''}>${tr('settings.approval.always')}</option>
          <option value="untrusted" ${s.approval === 'untrusted' ? 'selected' : ''}>${tr('settings.approval.untrusted')}</option>
          <option value="onFailure" ${s.approval === 'onFailure' ? 'selected' : ''}>${tr('settings.approval.onFailure')}</option>
          <option value="onRequest" ${s.approval === 'onRequest' ? 'selected' : ''}>${tr('settings.approval.onRequest')}</option>
          <option value="never" ${s.approval === 'never' ? 'selected' : ''}>${tr('settings.approval.never')}</option>
        </select></div>
        <div class="field-desc">${tr('settings.approval.desc')}</div>
        <div class="field"><label>${tr('settings.guardian')}</label><select id="s-guardian">
          <option value="off" ${(s.guardianMode ?? 'shadow') === 'off' ? 'selected' : ''}>${tr('settings.guardian.off')}</option>
          <option value="shadow" ${(s.guardianMode ?? 'shadow') === 'shadow' ? 'selected' : ''}>${tr('settings.guardian.shadow')}</option>
          <option value="semiAuto" ${(s.guardianMode ?? 'shadow') === 'semiAuto' ? 'selected' : ''}>${tr('settings.guardian.semiAuto')}</option>
        </select></div>
        <div class="field-desc">${tr('settings.guardian.desc')}</div>
        <div class="field"><label>${tr('settings.guardianModel')}</label><input id="s-guardian-model" type="text" list="s-route-models" value="${esc(s.guardianModel ?? '')}" placeholder="${tr('settings.modelRoutingPh')}" /></div>
        <div class="field-desc" id="s-guardian-stats">${tr('guardian.stats.loading')}</div>
        <div class="field"><label>${tr('settings.sandbox')}</label><select id="s-sandbox">
          <option value="readOnly" ${s.sandbox === 'readOnly' ? 'selected' : ''}>${tr('settings.sandbox.readOnly')}</option>
          <option value="workspaceWrite" ${s.sandbox === 'workspaceWrite' ? 'selected' : ''}>${tr('settings.sandbox.workspaceWrite')}</option>
          <option value="fullAccess" ${s.sandbox === 'fullAccess' ? 'selected' : ''}>${tr('settings.sandbox.fullAccess')}</option>
        </select></div>
        <div class="field-desc">${tr('settings.sandbox.desc')}</div>
        <div class="field"><label>${tr('settings.defaultEngine')}</label><select id="s-default-engine">
          <option value="direct" ${s.defaultEngine === 'direct' ? 'selected' : ''}>${tr('engine.direct')}</option>
          <option value="directV2" ${s.defaultEngine === 'directV2' ? 'selected' : ''}>${tr('engine.directV2')}</option>
          <option value="directV3" ${s.defaultEngine === 'directV3' ? 'selected' : ''}>Kaios v3 (Adaptive)</option>
          ${pluginEngineIds.includes('claudeCode' as EngineKind) ? `<option value="claudeCode" ${s.defaultEngine === 'claudeCode' ? 'selected' : ''}>${tr('engine.claudeCode')}</option>` : ''}
          ${pluginEngineIds.includes('codex' as EngineKind) ? `<option value="codex" ${s.defaultEngine === 'codex' ? 'selected' : ''}>${tr('engine.codex')}</option>` : ''}
        </select></div>
        <div class="field"><label>${tr('settings.subAgentModel')}</label><input id="s-subagent-model" type="text" value="${esc(s.subAgentModel ?? '')}" placeholder="${tr('settings.subAgentModelPh')}" /></div>
        <div class="field-desc">${tr('settings.subAgentModel.desc')}</div>
        <div class="field"><label>${tr('settings.modelRouting')}</label></div>
        <div class="field-desc">${tr('settings.modelRouting.desc')}</div>
        <div class="field"><label>${tr('settings.modelRouting.plan')}</label><input id="s-route-plan" type="text" list="s-route-models" value="${esc(s.modelRouting?.plan ?? '')}" placeholder="${tr('settings.modelRoutingPh')}" /></div>
        <div class="field"><label>${tr('settings.modelRouting.exec')}</label><input id="s-route-exec" type="text" list="s-route-models" value="${esc(s.modelRouting?.exec ?? '')}" placeholder="${tr('settings.modelRoutingPh')}" /></div>
        <div class="field"><label>${tr('settings.modelRouting.summarize')}</label><input id="s-route-summarize" type="text" list="s-route-models" value="${esc(s.modelRouting?.summarize ?? '')}" placeholder="${tr('settings.modelRoutingPh')}" /></div>
        <div class="field"><label>${tr('settings.modelRouting.vision')}</label><input id="s-route-vision" type="text" list="s-route-models" value="${esc(s.modelRouting?.vision ?? '')}" placeholder="${tr('settings.modelRoutingPh')}" /></div>
        <datalist id="s-route-models">${[...new Set([s.model, ...(s.modelProfiles ?? []).map((p) => p.model)].filter((m): m is string => !!m))].map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>
        <div class="field"><label>${tr('settings.maxTurns')}</label><input id="s-maxturns" type="number" min="0" max="500" value="${s.maxTurns ?? 0}" style="max-width:100px" /></div>
        <div class="field-desc">${tr('settings.maxTurns.desc')}</div>
        <div class="field"><label>${tr('settings.ollamaParallel')}</label><input id="s-ollama-parallel" type="number" min="1" max="16" value="${s.ollamaParallel ?? 1}" style="max-width:100px" /></div>
        <div class="field-desc">${tr('settings.ollamaParallel.desc')}</div>
        <div class="field"><label>${tr('settings.ollamaNumCtx')}</label><input id="s-ollama-numctx" type="number" min="2048" max="262144" step="1024" value="${s.ollamaNumCtx ?? 32768}" style="max-width:120px" /></div>
        <div class="field-desc">${tr('settings.ollamaNumCtx.desc')}</div>
        <div class="field"><label>${tr('settings.searchEngine')}</label>
        <select id="s-search-engine" style="max-width:200px">
          <option value="bing" ${!s.searchEngine || s.searchEngine === 'bing' ? 'selected' : ''}>Bing</option>
          <option value="sogou" ${s.searchEngine === 'sogou' ? 'selected' : ''}>搜狗 Sogou</option>
          <option value="google" ${s.searchEngine === 'google' ? 'selected' : ''}>Google</option>
          <option value="duckduckgo" ${s.searchEngine === 'duckduckgo' ? 'selected' : ''}>DuckDuckGo</option>
        </select></div>
        <div class="field-desc">${tr('settings.searchEngine.desc')}</div>
      </div>
      <div class="s-section">
        <h3>${tr('settings.sec.tuning')}</h3>
        <div class="field-desc">${tr('settings.tuning.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-fold-hysteresis" ${s.foldHysteresisEnabled !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-fold-hysteresis">${tr('settings.foldHysteresis')}</label></div>
        <div class="field-desc">${tr('settings.foldHysteresis.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-codemode-nudge" ${s.codemodeNudgeEnabled !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-codemode-nudge">${tr('settings.codemodeNudge')}</label></div>
        <div class="field-desc">${tr('settings.codemodeNudge.desc')}</div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-skill-archive" ${s.skillAutoArchiveEnabled !== false ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-skill-archive">${tr('settings.skillArchive')}</label></div>
        <div class="field-desc">${tr('settings.skillArchive.desc')}</div>
      </div>
      <div class="s-section">
        <h3>${tr('settings.sec.v2engine')}</h3>
        <div class="field"><label>${tr('settings.hifiBudget')}</label><div class="row"><input id="s-hifi-budget" type="number" min="10000" max="1000000" step="10000" value="${s.hifiContextBudget ?? 200000}" style="max-width:120px" /><span style="color:var(--text-faint);font-size:11px;align-self:center;white-space:nowrap">tokens</span></div></div>
        <div class="field-desc">${tr('settings.hifiBudget.desc')}</div>
        <div class="field"><label>${tr('settings.v2ModelWindow')}</label><div class="row"><input id="s-v2-window" type="number" min="32000" max="2000000" step="32000" value="${s.v2ModelWindow ?? 1000000}" style="max-width:120px" /><span style="color:var(--text-faint);font-size:11px;align-self:center;white-space:nowrap">tokens</span></div></div>
        <div class="field-desc">${tr('settings.v2ModelWindow.desc')}</div>
        <div class="field"><label>${tr('settings.v2BudgetRatio')}</label><div class="row"><input id="s-v2-ratio" type="number" min="1" max="50" step="1" value="${Math.round((s.v2BudgetRatio ?? 0.08) * 100)}" style="max-width:80px" /><span style="color:var(--text-faint);font-size:11px;align-self:center">%</span></div></div>
        <div class="field-desc">${tr('settings.v2BudgetRatio.desc')}</div>
        <div class="field"><label>${tr('settings.modelCaps')}</label></div>
        <div class="field-desc">${tr('settings.modelCaps.desc')}</div>
        <div class="field-desc" id="s-model-caps">${tr('common.loading')}</div>
        <div class="field"><label>${tr('settings.otlp')}</label><label style="display:flex;align-items:center;gap:6px;font-weight:400"><input id="s-otlp-enabled" type="checkbox" ${s.otlp?.enabled ? 'checked' : ''} style="width:auto" />${tr('settings.otlp.enabled')}</label></div>
        <div class="field"><label>${tr('settings.otlp.endpoint')}</label><input id="s-otlp-endpoint" type="text" value="${esc(s.otlp?.endpoint ?? '')}" placeholder="https://cloud.langfuse.com/api/public/otel/v1/traces" /></div>
        <div class="field"><label>${tr('settings.otlp.auth')}</label><input id="s-otlp-auth" type="password" value="${esc(s.otlp?.authHeader ?? '')}" placeholder="Basic ... / Bearer ..." /></div>
        <div class="field"><label>${tr('settings.otlp.sampleRate')}</label><select id="s-otlp-sample">
          ${[['1', '100%'], ['0.5', '50%'], ['0.1', '10%'], ['0', '0%']].map(([v, l]) => `<option value="${v}" ${Number(s.otlp?.sampleRate ?? 1) === Number(v) ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>
        <div class="field-desc">${tr('settings.otlp.desc')}</div>
        <div class="field"><label>${tr('settings.hooks')}</label></div>
        <textarea id="s-hooks-json" rows="4" spellcheck="false" placeholder='{"hooks":[{"event":"PreToolUse","matcher":"tool:shell","command":"echo deny: 禁止操作 .env"}]}'></textarea>
        <div class="row"><button id="s-hooks-save" class="ghost">${tr('settings.hooks.save')}</button><span id="s-hooks-msg" class="field-desc"></span></div>
        <div class="field-desc">${tr('settings.hooks.desc')}</div>
      </div>
      </div><!-- /engine panel -->

      <div class="s-tab-panel" data-panel="tools" style="display:none">
      <div class="s-section">
        <h3>${tr('settings.tools.title')}</h3>
        <div class="field-desc tool-switch-desc">${tr('settings.tools.desc')}</div>
        <div class="tool-switch-bar">
          <input id="s-tool-filter" class="tool-switch-filter" type="text" placeholder="${esc(tr('settings.tools.search'))}" spellcheck="false" />
          <button type="button" id="s-tool-all-on" class="ghost btn-sm">${tr('settings.tools.allOn')}</button>
          <button type="button" id="s-tool-all-off" class="ghost btn-sm">${tr('settings.tools.allOff')}</button>
          <span id="s-tool-count" class="tool-switch-count"></span>
        </div>
        <div class="field-desc tool-switch-desc">${tr('settings.tools.hint')}</div>
        <div id="s-tool-list" class="tool-switch-list">${tr('common.loading')}</div>
      </div>
      </div><!-- /tools panel -->

      <div class="s-tab-panel" data-panel="advanced" style="display:none">
      <div class="s-section">
        <h3>${tr('settings.about.title')}</h3>
        <div class="field" style="display:flex;flex-direction:column;align-items:flex-start;gap:8px">
          <span class="field-desc" style="margin:0">${tr('settings.about.current')}: <b id="s-upd-cur">v…</b><span id="s-upd-latest" style="margin-left:10px"></span></span>
          <div style="display:flex;gap:8px;align-items:center">
            <button id="s-upd-check">${tr('settings.about.check')}</button>
            <a id="s-upd-link" href="#" style="display:none" class="file-ref"></a>
            <span class="test-msg" id="s-upd-msg"></span>
          </div>
        </div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.sec.memory')}</h3>
        <div class="field" style="display:flex;flex-direction:column;align-items:flex-start;gap:8px">
          <span class="field-desc" style="margin:0">${tr('settings.mem.desc')}</span>
          <div style="display:flex;gap:8px">
            <button id="s-mem-exp">${tr('settings.mem.export')}</button>
            <button id="s-mem-imp">${tr('settings.mem.import')}</button>
            <span class="test-msg" id="s-mem-msg"></span>
          </div>
        </div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.voice.title')}</h3>
        <div class="field-desc">
          ${tr('settings.voice.desc')}
        </div>
        <div class="field-cb"><span class="switch"><input type="checkbox" id="s-vc-enable" ${s.voiceChat?.enable ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span><label for="s-vc-enable">${tr('settings.voice.enable')}</label></div>
        <div class="field"><label>App ID</label><input id="s-vc-appid" value="${esc(s.voiceChat?.appId ?? '')}" placeholder="${tr('settings.voice.appIdPh')}" /></div>
        <div class="field"><label>Access Key</label><input id="s-vc-token" type="password" value="${esc(s.voiceChat?.accessToken ?? '')}" placeholder="${tr('settings.voice.accessKeyPh')}" /></div>
        <div class="field"><label>${tr('settings.voice.wsUrl')}</label><input id="s-vc-wsurl" value="${esc(s.voiceChat?.wsUrl ?? 'wss://openspeech.bytedance.com/api/v3/realtime/dialogue')}" placeholder="wss://…" style="font-family:var(--mono);font-size:12px" /></div>
        <div class="field"><label>${tr('settings.voice.voiceType')}</label><select id="s-vc-voicetype" style="font-family:var(--mono);font-size:12px">
          ${[
            ['zh_female_vv_jupiter_bigtts', tr('settings.voice.v1')],
            ['zh_female_xiaohe_jupiter_bigtts', tr('settings.voice.v2')],
            ['zh_male_yunzhou_jupiter_bigtts', tr('settings.voice.v3')],
            ['zh_male_xiaotian_jupiter_bigtts', tr('settings.voice.v4')],
          ].map(([v, label]) => `<option value="${v}" ${(s.voiceChat?.voiceType ?? 'zh_female_vv_jupiter_bigtts') === v ? 'selected' : ''}>${label}</option>`).join('')}
        </select></div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.minimax.title')}</h3>
        <div class="s-hint">
          ${tr('settings.minimax.desc')}
        </div>
        <div class="field"><label>MiniMax API Key</label><div class="key-eye-wrap"><input id="s-minimax-key" type="password" value="${esc(s.minimaxApiKey ?? '')}" placeholder="${tr('settings.minimax.keyPh')}" /><span class="key-eye" data-target="s-minimax-key">👁</span></div></div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.asr.title')}</h3>
        <div class="s-hint">
          ${tr('settings.asr.desc')}
        </div>
        <div class="field"><label>${tr('settings.asr.baseURL')}</label><input id="s-asr-baseurl" type="text" value="${esc(s.asr?.baseURL ?? '')}" placeholder="https://open.bigmodel.cn/api/paas/v4" /></div>
        <div class="field"><label>API Key</label><div class="key-eye-wrap"><input id="s-asr-key" type="password" value="${esc(s.asr?.apiKey ?? '')}" placeholder="${tr('settings.asr.keyPh')}" /><span class="key-eye" data-target="s-asr-key">👁</span></div></div>
        <div class="field"><label>${tr('settings.asr.model')}</label><input id="s-asr-model" type="text" value="${esc(s.asr?.model ?? 'whisper-1')}" placeholder="glm-asr / whisper-1" /></div>
      </div>

      <div class="s-section">
        <h3>${tr('settings.persona.title')}</h3>
        <div class="field-desc">
          ${tr('settings.persona.desc', { count: (await api.getConversations()).length })}
        </div>
        <div style="display:flex;gap:8px;margin-bottom:14px;align-items:center">
          <button id="s-persona-gen" class="btn-sm">${tr('settings.persona.gen')}</button>
          <button id="s-persona-manual" class="btn-sm" style="display:none">${tr('settings.persona.manual')}</button>
          <button id="s-persona-save" class="btn-sm" style="display:none">${tr('settings.persona.save')}</button>
          <button id="s-persona-clear" class="btn-sm" style="display:none">${tr('settings.persona.clear')}</button>
          <span class="test-msg" id="s-persona-msg"></span>
        </div>
        <div id="s-persona-stats" class="field-desc" style="margin-bottom:10px"></div>
        <textarea id="s-persona-editor" class="s-persona-editor" placeholder="${tr('settings.persona.editorPh')}" style="display:none"></textarea>
        <div id="s-persona-empty" class="s-persona-empty">
          <div class="s-persona-empty-icon"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a10 10 0 100 20 10 10 0 000-20z"/><path d="M12 7v5l3 2"/></svg></div>
          <div>${tr('settings.persona.empty')}</div>
          <div class="field-desc" style="margin-top:4px;text-align:center">${tr('settings.persona.emptyHint')}</div>
        </div>
      </div>

      </div><!-- /advanced panel -->

      <div class="s-tab-panel" data-panel="messaging" style="display:none">
        <div class="s-section">
          <h3>${tr('settings.wecom.title')}</h3>
          <div class="s-hint">${tr('settings.wecom.desc')}</div>
          <div class="field"><label>${tr('settings.wecom.enable')}</label><input type="checkbox" id="s-wecom-enable" ${s.wecomBot?.enabled ? 'checked' : ''} /></div>
          <div class="field"><label>Bot ID</label><input id="s-wecom-botid" type="text" value="${esc(s.wecomBot?.botId ?? '')}" placeholder="${tr('settings.wecom.botIdPh')}" /></div>
          <div class="field"><label>Secret</label><div class="key-eye-wrap"><input id="s-wecom-secret" type="password" value="${esc(s.wecomBot?.secret ?? '')}" placeholder="${tr('settings.wecom.secretPh')}" /><span class="key-eye" data-target="s-wecom-secret">👁</span></div></div>
          <div class="field"><label>${tr('settings.wecom.engine')}</label><select id="s-wecom-engine">
            ${[['direct', 'Kaios (Direct)'], ['directV2', 'Kaios V2'], ['directV3', 'Kaios V3'], ['claudeCode', 'Claude Code'], ['codex', 'Codex']].map(([v, label]) => `<option value="${v}" ${(s.wecomBot?.engine ?? 'direct') === v ? 'selected' : ''}>${label}</option>`).join('')}
          </select></div>
          <div class="field"><label>${tr('settings.channel.model')}</label><input id="s-wecom-model" type="text" value="${esc(s.wecomBot?.model ?? '')}" placeholder="${tr('settings.channel.modelPh')}" /></div>
          <div class="field"><label>${tr('settings.channel.subAgentModel')}</label><input id="s-wecom-submodel" type="text" value="${esc(s.wecomBot?.subAgentModel ?? '')}" placeholder="${tr('settings.channel.subAgentModelPh')}" /></div>
          <div class="field"><label>${tr('settings.wecom.streamReply')}</label><input type="checkbox" id="s-wecom-stream" ${s.wecomBot?.streamReply !== false ? 'checked' : ''} /></div>
          <div class="field" style="display:flex;flex-direction:column;gap:4px"><label>${tr('settings.wecom.cwd')}</label><input id="s-wecom-cwd" type="text" value="${esc(s.wecomBot?.defaultCwd ?? '')}" placeholder="${tr('settings.wecom.cwdPh')}" style="width:100%" /></div>
        </div>
        <div class="s-section">
          <h3>${tr('settings.wecomOA.title')}</h3>
          <div class="s-hint">${tr('settings.wecomOA.desc')}</div>
          <div class="field"><label>Corp ID</label><input id="s-wecomoa-corpid" type="text" value="${esc(s.wecomOA?.corpid ?? '')}" placeholder="${tr('settings.wecomOA.corpidPh')}" /></div>
          <div class="field"><label>${tr('settings.wecomOA.secretLabel')}</label><div class="key-eye-wrap"><input id="s-wecomoa-secret" type="password" value="${esc(s.wecomOA?.corpsecret ?? '')}" placeholder="${tr('settings.wecomOA.secretPh')}" /><span class="key-eye" data-target="s-wecomoa-secret">👁</span></div></div>
        </div>

        <div class="s-section">
          <h3>${tr('settings.feishu.title')}</h3>
          <div class="s-hint">${tr('settings.feishu.desc')}</div>
          <div class="field"><label>${tr('settings.feishu.enable')}</label><input type="checkbox" id="s-feishu-enable" ${s.feishuBot?.enabled ? 'checked' : ''} /></div>
          <div class="field"><label>App ID</label><input id="s-feishu-appid" type="text" value="${esc(s.feishuBot?.appId ?? '')}" placeholder="${tr('settings.feishu.appIdPh')}" /></div>
          <div class="field"><label>App Secret</label><div class="key-eye-wrap"><input id="s-feishu-secret" type="password" value="${esc(s.feishuBot?.appSecret ?? '')}" placeholder="${tr('settings.feishu.secretPh')}" /><span class="key-eye" data-target="s-feishu-secret">👁</span></div></div>
          <div class="field"><label>${tr('settings.feishu.engine')}</label><select id="s-feishu-engine">
            ${[['direct', 'Kaios (Direct)'], ['directV2', 'Kaios V2'], ['directV3', 'Kaios V3'], ['claudeCode', 'Claude Code'], ['codex', 'Codex']].map(([v, label]) => `<option value="${v}" ${(s.feishuBot?.engine ?? 'direct') === v ? 'selected' : ''}>${label}</option>`).join('')}
          </select></div>
          <div class="field"><label>${tr('settings.channel.model')}</label><input id="s-feishu-model" type="text" value="${esc(s.feishuBot?.model ?? '')}" placeholder="${tr('settings.channel.modelPh')}" /></div>
          <div class="field"><label>${tr('settings.channel.subAgentModel')}</label><input id="s-feishu-submodel" type="text" value="${esc(s.feishuBot?.subAgentModel ?? '')}" placeholder="${tr('settings.channel.subAgentModelPh')}" /></div>
          <div class="field"><label>${tr('settings.feishu.streamReply')}</label><input type="checkbox" id="s-feishu-stream" ${s.feishuBot?.streamReply !== false ? 'checked' : ''} /></div>
          <div class="field" style="display:flex;flex-direction:column;gap:4px"><label>${tr('settings.feishu.cwd')}</label><input id="s-feishu-cwd" type="text" value="${esc(s.feishuBot?.defaultCwd ?? '')}" placeholder="${tr('settings.feishu.cwdPh')}" style="width:100%" /></div>
        </div>
      </div><!-- /messaging panel -->

      <div class="s-tab-panel" data-panel="plugins" style="display:none">
        <div class="s-section">
          <h3>${tr('settings.plugin.title')}</h3>
          <div class="field" style="display:flex;flex-direction:column;align-items:stretch;gap:10px">
            <!-- 工具栏:搜索 + 安装 + 重载 -->
            <div class="s-plugin-toolbar">
              <input type="text" id="s-plugin-search" class="s-plugin-search" placeholder="${tr('settings.plugin.searchPh')}" />
              <div id="s-plugin-dropzone" class="s-plugin-dropzone">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="opacity:.5"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                <span style="font-size:11px;color:var(--muted)">${tr('settings.plugin.dropHint')}</span>
              </div>
              <button id="s-plugins-reload" class="s-plugin-reload-btn" title="${tr('settings.plugin.reloadTitle')}">${tr('settings.plugin.reload')}</button>
            </div>
            <span class="test-msg" id="s-plugins-msg"></span>
            <!-- 概览统计 -->
            <div class="s-plugin-stats" id="s-plugin-stats"></div>
            <!-- 插件卡片列表 -->
            <div id="s-plugins" class="s-plugin-list"></div>
          </div>
        </div>
      </div><!-- /plugins panel -->

      <div class="s-tab-panel" data-panel="skills" style="display:none">
        <div class="s-section">
          <h3>${tr('settings.skills.title')}</h3>
          <div class="field-desc">${tr('settings.skills.desc')}</div>
          <!-- 技能市场:anthropics/skills 官方库,搜索 + 一键安装到 ~/.kinetaios/skills -->
          <div class="s-sub-panel" style="margin-top:10px">
            <div class="s-plugin-toolbar">
              <input type="text" id="s-market-search" class="s-plugin-search" placeholder="${tr('settings.skills.marketPh')}" />
              <button id="s-market-fetch" class="btn-xs">${tr('settings.skills.marketFetch')}</button>
            </div>
            <span class="test-msg" id="s-market-msg"></span>
            <div id="s-market" class="s-plugin-list"></div>
          </div>
          <div class="s-plugin-toolbar" style="margin-top:12px">
            <input type="text" id="s-skill-search" class="s-plugin-search" placeholder="${tr('settings.skills.searchPh')}" />
          </div>
          <span class="test-msg" id="s-skills-msg"></span>
          <div id="s-skills" class="s-plugin-list"></div>
        </div>
      </div><!-- /skills panel -->

      <div class="s-tab-panel" data-panel="mcp" style="display:none">
      <div class="s-section">
        <h3>${ICON.plug} ${tr('settings.tab.mcp')}</h3>
        <div class="field-desc">${tr('settings.mcp.desc')}</div>
        <div id="s-mcp-manager" class="mcp-manager"></div>
      </div>
      </div><!-- /mcp panel -->

      <div class="s-tab-panel" data-panel="mesh" style="display:none">
      <div class="s-section">
        <h3>${ICON.link} ${tr('settings.mesh.title')}</h3>        <div class="field-desc">${tr('settings.mesh.desc')}</div>

        <!-- 本机 MCP Server -->
        <div class="s-sub-panel">
          <label class="switch-label" style="margin-bottom:8px">
            <span class="switch"><input type="checkbox" id="s-mcp-enabled" ${s.localMcpServer?.enabled ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
            <span class="s-sub-panel-title">${tr('settings.mesh.localTitle')}</span>
          </label>
          <div class="s-sub-panel-desc-indent">${tr('settings.mesh.localDesc')}</div>

          <div style="display:grid;grid-template-columns:auto 1fr auto;gap:8px 10px;align-items:center;margin-left:46px">
            <label class="field-desc" style="margin:0">${tr('settings.mesh.port')}</label>
            <input id="s-mcp-port" type="number" value="${s.localMcpServer?.port ?? 18109}" style="width:100px" />
            <button id="s-mcp-gentoken" class="btn-sm" title="${tr('settings.mesh.genToken')}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.2"/><circle cx="16" cy="8" r="1.2"/><circle cx="8" cy="16" r="1.2"/><circle cx="16" cy="16" r="1.2"/><circle cx="12" cy="12" r="1.2"/></svg></button>

            <label class="field-desc" style="margin:0">Token</label>
            <input id="s-mcp-token" type="password" value="${esc(s.localMcpServer?.token ?? '')}" placeholder="${tr('settings.mesh.tokenPh')}" style="grid-column:2/4" />
          </div>

          <div style="display:flex;gap:8px;align-items:center;margin:10px 0 0 46px">
            <button id="s-mcp-start" class="primary btn-sm">${tr('settings.mesh.start')}</button>
            <button id="s-mcp-stop" class="btn-sm">${tr('settings.mesh.stop')}</button>
            <span class="test-msg" id="s-mcp-msg"></span>
          </div>
        </div>

        <!-- 手机伴侣:二维码扫码接入 -->
        <div class="s-sub-panel">
          <div class="s-sub-panel-title">${tr('settings.webremote.title')}</div>
          <div class="s-sub-panel-desc">${tr('settings.webremote.desc')}</div>
          <div style="display:grid;grid-template-columns:auto 1fr;gap:8px 10px;align-items:center;margin:8px 0 0 46px">
            <label class="field-desc" style="margin:0">${tr('settings.mesh.port')}</label>
            <input id="s-wr-port" type="number" value="${s.webRemote?.port ?? 18110}" style="width:100px" />
            <label class="field-desc" style="margin:0">Token</label>
            <div style="display:flex;gap:8px;align-items:center">
              <input id="s-wr-token" type="password" value="${esc(s.webRemote?.token ?? '')}" placeholder="${tr('settings.mesh.tokenPh')}" style="flex:1" />
              <button id="s-wr-gentoken" class="btn-sm" title="${tr('settings.mesh.genToken')}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.2"/><circle cx="16" cy="8" r="1.2"/><circle cx="8" cy="16" r="1.2"/><circle cx="16" cy="16" r="1.2"/><circle cx="12" cy="12" r="1.2"/></svg></button>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;margin:10px 0 0 46px">
            <button id="s-wr-start" class="primary btn-sm">${tr('settings.webremote.start')}</button>
            <button id="s-wr-stop" class="btn-sm">${tr('settings.mesh.stop')}</button>
            <button id="s-wr-qr" class="btn-sm" style="display:none">${tr('settings.webremote.showQr')}</button>
            <span class="test-msg" id="s-wr-msg"></span>
          </div>
        </div>

        <!-- 远程节点 -->
        <div class="s-sub-panel">
          <div class="s-sub-panel-title">${tr('settings.mesh.remoteTitle')}</div>
          <div class="s-sub-panel-desc">${tr('settings.mesh.remoteDesc')}</div>
          <div id="s-remote-list" style="width:100%;display:flex;flex-direction:column;gap:4px;margin-bottom:8px"></div>
          <div style="display:grid;grid-template-columns:130px 1fr 100px auto;gap:8px;align-items:center">
            <input id="s-remote-name" placeholder="${tr('settings.mesh.remoteNamePh')}" />
            <input id="s-remote-url" placeholder="http://192.168.1.100:18109/mcp" />
            <input id="s-remote-token" type="password" placeholder="token" />
            <button id="s-remote-add" class="btn-sm">${tr('settings.mesh.remoteAdd')}</button>
          </div>
        </div>

        <!-- 记忆 Git 同步 -->
        <div class="s-sub-panel">
          <div class="s-sub-panel-title">${tr('settings.memsync.title')}</div>
          <div class="s-sub-panel-desc">${tr('settings.memsync.desc')}</div>
          <div style="display:grid;grid-template-columns:120px 1fr auto;gap:8px;align-items:center">
            <span style="color:var(--muted);font-size:12px">${tr('settings.memsync.remote')}</span>
            <input id="s-memsync-remote" placeholder="https://gitee.com/user/kinet-memory.git" />
            <button id="s-memsync-test" class="btn-sm">${tr('settings.memsync.test')}</button>
          </div>
          <div style="display:grid;grid-template-columns:120px 1fr;gap:8px;align-items:center;margin-top:8px">
            <span style="color:var(--muted);font-size:12px">${tr('settings.memsync.branch')}</span>
            <input id="s-memsync-branch" placeholder="main" style="max-width:140px" />
            <span style="color:var(--muted);font-size:12px">${tr('settings.memsync.auto')}</span>
            <input id="s-memsync-auto" type="number" min="0" style="max-width:90px" />
            <button id="s-memsync-run" class="btn-sm">${tr('settings.memsync.run')}</button>
          </div>
          <div id="s-memsync-status" style="margin-top:8px;font-size:12px;color:var(--muted);white-space:pre-wrap;max-height:160px;overflow:auto"></div>
        </div>
      </div>
      </div><!-- /mesh panel -->

      <div class="s-tab-panel" data-panel="security" style="display:none">
      <div class="s-section">
        <h3>${ICON.shield} ${tr('settings.tab.security')}</h3>
        <div class="field-desc">${tr('settings.security.desc')}</div>

        <!-- 登录门禁:开关 + 记住用户名 + 改密 + 自动解锁 + 空闲自动锁(main 侧 auth:setup/auth:auto-unlock) -->
<div class="s-sub-panel">
  <label class="switch-label" style="margin-bottom:8px">
    <span class="switch"><input type="checkbox" id="s-auth-enabled" ${s.auth?.enabled ? 'checked' : ''} onchange="this.closest('.s-sub-panel').classList.toggle('auth-on', this.checked)" /><span class="track"><span class="thumb"></span></span></span>
    <span class="s-sub-panel-title">${tr('settings.auth.title')}</span>
  </label>
  <div class="field-desc">${tr('settings.auth.desc')}</div>
  <div class="auth-fields">
    <div class="row" style="gap:8px;margin:8px 0">
      <input id="s-auth-user" placeholder="${tr('settings.auth.username')}" value="${s.auth?.username ?? ''}" style="flex:1" />
    </div>
    <div class="row" style="gap:8px;margin:8px 0">
      <input id="s-auth-pass" type="password" placeholder="${tr('settings.auth.newpass')}" style="flex:1" />
    </div>
    <div class="row" style="gap:8px;margin:8px 0">
      <input id="s-auth-pass2" type="password" placeholder="${tr('settings.auth.newpass2')}" style="flex:1" />
    </div>
    <label class="switch-label" style="margin:8px 0">
      <span class="switch"><input type="checkbox" id="s-auth-auto" ${s.auth?.autoUnlock ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
      <span class="field-desc">${tr('settings.auth.autounlock')}</span>
    </label>
    <div class="row" style="gap:8px;margin:8px 0">
      <label class="field-desc" style="white-space:nowrap">${tr('settings.auth.idle')}</label>
      <input id="s-auth-idle" type="number" min="0" max="240" value="${s.auth?.lockOnIdleMin ?? 0}" style="width:70px" />
      <span class="field-desc">${tr('settings.auth.idleUnit')}</span>
    </div>
    <div class="row"><button id="s-auth-save" class="ghost">${tr('settings.auth.apply')}</button><span id="s-auth-msg" class="field-desc"></span></div>
  </div>
</div>
<!-- 隐私闸:数据出网敏感检测(默认关) -->
        <div class="s-sub-panel">
          <label class="switch-label" style="margin-bottom:8px">
            <span class="switch"><input type="checkbox" id="s-privacy-gate" ${s.privacyGateEnabled ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
            <span class="s-sub-panel-title">${tr('settings.privacy.title')}</span>
          </label>
          <div class="s-sub-panel-desc-indent">${tr('settings.privacy.desc')}</div>
        </div>

        <!-- 登录门禁:配置开关 + 强制登录 + 记住用户(凭据走 auth:setup 专用通道) -->
        <!-- Login gate: settings switch + forced login + remembered user (credentials go through the auth:setup channel) -->
        <div class="s-sub-panel">
          <label class="switch-label" style="margin-bottom:8px">
            <span class="switch"><input type="checkbox" id="s-auth-enabled" ${s.auth?.enabled ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
            <span class="s-sub-panel-title">${tr('settings.auth.title')}</span>
          </label>
          <div class="s-sub-panel-desc-indent">${tr('settings.auth.desc')}</div>
          <div id="s-auth-fields" style="display:grid;grid-template-columns:130px 1fr;gap:8px 10px;align-items:center;margin:10px 0 0 46px">
            <label class="field-desc" style="margin:0">${tr('settings.auth.username')}</label>
            <input class="s-input" id="s-auth-username" value="${esc(s.auth?.username ?? '')}" placeholder="${tr('settings.auth.usernamePh')}" />
            <label class="field-desc" style="margin:0">${tr('settings.auth.password')}</label>
            <input class="s-input" id="s-auth-password" type="password" placeholder="${s.auth?.enabled ? tr('settings.auth.passwordKeep') : tr('settings.auth.passwordNew')}" autocomplete="new-password" />
            <label class="field-desc" style="margin:0">${tr('settings.auth.idleLock')}</label>
            <input class="s-input" id="s-auth-idle" type="number" min="0" max="1440" value="${s.auth?.lockOnIdleMin ?? 0}" />
            <label class="field-desc" style="margin:0">${tr('settings.auth.autoUnlock')}</label>
            <div style="display:flex;align-items:center;gap:10px">
              <span class="switch"><input type="checkbox" id="s-auth-autounlock" ${s.auth?.autoUnlock ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
              <span class="field-desc" style="margin:0">${tr('settings.auth.autoUnlockDesc')}</span>
            </div>
            <div></div>
            <div class="field-desc" id="s-auth-last" style="margin:0">${s.auth?.lastLoginAt ? tr('settings.auth.lastLogin') + ' ' + new Date(s.auth.lastLoginAt).toLocaleString() : ''}</div>
          </div>
        </div>
      </div>
      </div><!-- /security panel -->

      <div class="s-tab-panel" data-panel="goal" style="display:none">
      <div class="s-section">
        <h3>${sv.target} ${tr('settings.goal.title')}</h3>
        <div class="field-desc">${tr('settings.goal.desc')}</div>

        <!-- 替身监工 -->
        <div class="s-sub-panel">
          <label class="switch-label" style="margin-bottom:8px">
            <span class="switch"><input type="checkbox" id="s-goal-supervisor" ${s.goalSupervisorEnabled ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
            <span class="s-sub-panel-title">${tr('settings.goal.supervisorTitle')}</span>
          </label>
          <div class="s-sub-panel-desc-indent">${tr('settings.goal.supervisorDesc')}</div>
          <div class="field-desc" style="margin:6px 0 0 46px">${s.persona?.trim() ? tr('settings.goal.personaOk') : tr('settings.goal.personaEmpty')}</div>
          <div style="display:grid;grid-template-columns:130px 1fr;gap:8px 10px;align-items:center;margin:10px 0 0 46px">
            <label class="field-desc" style="margin:0">${tr('settings.goal.supervisorModel')}</label>
            <select id="s-goal-sup-model">
              <option value="">${tr('settings.goal.supModelFollow')}</option>
              ${profileCache.map((p: any) => `<option value="${esc(p.id)}" ${s.goalSupervisorModel === p.id ? 'selected' : ''}>${esc(p.name)} (${esc(p.model)})</option>`).join('')}
            </select>
          </div>
        </div>

        <!-- 模型接力链 -->
        <div class="s-sub-panel">
          <div class="s-sub-panel-title">${tr('settings.goal.chainTitle')}</div>
          <div class="s-sub-panel-desc">${tr('settings.goal.chainDesc')}</div>
          <div id="s-goal-chain-list" style="width:100%;display:flex;flex-direction:column;gap:4px;margin:8px 0"></div>
          <div style="display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center">
            <select id="s-goal-chain-add">
              <option value="">${tr('settings.goal.chainPick')}</option>
              ${profileCache.map((p: any) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.model)})</option>`).join('')}
            </select>
            <button id="s-goal-chain-addbtn" class="btn-sm">${tr('settings.goal.chainAdd')}</button>
          </div>
          <label class="switch-label" style="margin-top:10px">
            <span class="switch"><input type="checkbox" id="s-goal-5h-enable" ${(s.goalFailover5hEnabled !== false) ? 'checked' : ''} /><span class="track"><span class="thumb"></span></span></span>
            <span class="s-sub-panel-title">${tr('settings.goal.failover5hTitle')}</span>
          </label>
          <div class="s-sub-panel-desc-indent">${tr('settings.goal.failover5hDesc')}</div>
          <div style="display:grid;grid-template-columns:130px 100px;gap:8px 10px;align-items:center;margin:8px 0 0 46px">
            <label class="field-desc" style="margin:0">${tr('settings.goal.failover5hPct')}</label>
            <input id="s-goal-5h-pct" type="number" min="50" max="100" value="${s.goalFailover5hPct ?? 100}" />
          </div>
        </div>

        <!-- 过夜保险丝 -->
        <div class="s-sub-panel">
          <div class="s-sub-panel-title">${tr('settings.goal.fuseTitle')}</div>
          <div class="s-sub-panel-desc">${tr('settings.goal.fuseDesc')}</div>
          <div style="display:grid;grid-template-columns:130px 100px 130px 100px;gap:8px 10px;align-items:center;margin-top:8px">
            <label class="field-desc" style="margin:0">${tr('settings.goal.maxIter')}</label>
            <input id="s-goal-maxiter" type="number" min="1" value="${s.goalMaxIterations ?? 20}" />
            <label class="field-desc" style="margin:0">${tr('settings.goal.maxHours')}</label>
            <input id="s-goal-maxhours" type="number" min="0" step="0.5" value="${s.goalMaxHours ?? 0}" />
            <label class="field-desc" style="margin:0">${tr('settings.goal.maxCost')}</label>
            <input id="s-goal-maxcost" type="number" min="0" step="0.5" value="${s.goalMaxCostUSD ?? 0}" />
            <span class="field-desc" style="margin:0">${tr('settings.goal.zeroUnlimited')}</span>
          </div>
        </div>
      </div>
      </div><!-- /goal panel -->

        <!-- 使用统计:工具错误率/限流/成本,用来验证"减少返工"是否真的有效 -->
        <div class="s-sub-panel" style="margin-top:16px">
          <div class="s-sub-panel-title">${tr('settings.usage.title')}</div>
          <div class="s-sub-panel-desc">${tr('settings.usage.desc')}</div>
          <button id="s-usage-refresh" style="margin-top:8px">${tr('settings.usage.refresh')}</button>
          <pre id="s-usage-out" style="white-space:pre-wrap;font:12px/1.45 ui-monospace,Menlo,monospace;background:rgba(127,127,127,.10);border-radius:8px;padding:10px;margin:8px 0 0;max-height:240px;overflow:auto">${esc(tr('settings.usage.hint'))}</pre>
        </div>

        </div><!-- /s-body -->
      </div><!-- /s-layout -->

      <div class="s-footer">
        <button class="primary" id="s-save">${tr('settings.save')}</button>
        <button id="s-test">${tr('settings.test')}</button>
        <span class="test-msg" id="s-msg"></span>
        <span class="s-footer-spacer"></span>
        <span id="s-version" class="s-version"></span>
      </div>
    </div>`;
  // 主题切换实时预览(不必等保存):select 改了立即改 html data-theme,保存时再固化。
  document.getElementById('s-theme')!.onchange = () => applyTheme(readSettingsForm().theme);
      document.getElementById('s-font-scale')!.onchange = () => applyFontScale(readSettingsForm().fontScale);
  // icon 选择器:点击即时切换(热生效,不等保存)
  const iconPicker = document.getElementById('s-icon-picker');
  // ── 启动动画:选择器切换 → 主进程弹独立预览小窗(原尺寸 3s 真动画)+ 即时落盘 ──
  const splashSel = document.getElementById('s-splash-kind') as HTMLSelectElement | null;
  const splashMs = document.getElementById('s-splash-ms') as HTMLInputElement | null;
  if (splashSel) {
    splashSel.onchange = async () => {
      void api.splashPreview(splashSel.value); // fire-and-forget:预览窗由主进程 3.2s 自动关
      try {
        const cur = await api.getSettings();
        const ms = Math.max(600, Math.min(6000, Number(splashMs?.value) || 1400));
        await api.saveSettings({ ...cur, splash: { kind: splashSel.value, showMs: ms } });
      } catch { /* 保存失败不阻断预览 */ }
    };
    if (splashMs) splashMs.onchange = splashSel.onchange; // 时长改动同样即时落盘
  }
  if (iconPicker) {
    // 异步加载 icon 缩略图(兼容打包后 resources/build/ 路径)
    iconPicker.querySelectorAll('img[data-icon-file]').forEach((img) => {
      const file = (img as HTMLImageElement).dataset.iconFile!;
      api.resolveIconUrl(file).then((url) => {
        if (url) (img as HTMLImageElement).src = url;
      });
    });
    iconPicker.querySelectorAll('.icon-opt').forEach((label) => {
      (label as HTMLElement).onclick = () => {
        const key = (label as HTMLElement).dataset.iconKey!;
        iconPicker.querySelectorAll('.icon-opt').forEach(l => l.classList.remove('selected'));
        label.classList.add('selected');
        iconPicker.querySelectorAll('input[name="app-icon"]').forEach((inp) => {
          (inp as HTMLInputElement).checked = (inp as HTMLInputElement).value === key;
        });
        api.setAppIcon(key);  // 热切换,立即生效
      };
    });
  }
  // ── 启动动画:预览 + 选择器联动 ── Splash: live preview follows the kind selector.
  // 版本号填充 / Fill version label.
  api.getBrand().then((b) => { const el = document.getElementById('s-version'); if (el) el.textContent = `v${b.version}`; });
  const apply = () => {
    const preset = PRESETS.find((p) => p.id === (document.getElementById('s-preset') as HTMLSelectElement).value);
    if (preset && preset.id !== 'custom') {
      (document.getElementById('s-base') as HTMLInputElement).value = preset.baseURL;
      (document.getElementById('s-model') as HTMLInputElement).value = preset.model;
      (document.getElementById('s-proto') as HTMLSelectElement).value = preset.proto;
      (document.getElementById('s-pin') as HTMLInputElement).value = String(preset.pin);
      (document.getElementById('s-pout') as HTMLInputElement).value = String(preset.pout);
    }
  };
  // ── 设置页 tab 切换 ──
  root.querySelectorAll('.s-tab').forEach((btn) => {
    (btn as HTMLElement).onclick = () => {
      const target = (btn as HTMLElement).dataset.stab!;
      root.querySelectorAll('.s-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      root.querySelectorAll('.s-tab-panel').forEach((p) => {
        (p as HTMLElement).style.display = (p as HTMLElement).dataset.panel === target ? '' : 'none';
      });
    };
  });
  // ── MCP tab:管理面板(与 composer 弹层共用 renderMcpManager)──
  void renderMcpManager(document.getElementById('s-mcp-manager')!);
  // ── 工具 tab:分组工具开关(切完立即持久化,并刷新脏检测基线)──
  void initToolSwitches(root, () => { markClean(); });

  // ── Token 随机生成 ──
  document.getElementById('s-mcp-gentoken')!.onclick = () => {
    const buf = new Uint8Array(24);
    crypto.getRandomValues(buf);
    const token = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    (document.getElementById('s-mcp-token') as HTMLInputElement).value = token;
  };

  // ── 手机伴侣:token 生成 / 启停 / 二维码弹层 ──
  // QR 弹层用原生 <dialog>: 居中 + 遮罩,点背景关。
  document.getElementById('s-wr-gentoken')!.onclick = () => {
    const buf = new Uint8Array(24);
    crypto.getRandomValues(buf);
    const token = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    (document.getElementById('s-wr-token') as HTMLInputElement).value = token;
  };
  let wrQrSvg = ''; // 最近一次启动返回的二维码(「显示二维码」复用,免重复起服务)
  document.getElementById('s-wr-start')!.onclick = async () => {
    const port = Number((document.getElementById('s-wr-port') as HTMLInputElement).value) || 18110;
    const token = (document.getElementById('s-wr-token') as HTMLInputElement).value.trim();
    const msg = document.getElementById('s-wr-msg')!;
    if (!token) {
      msg.textContent = tr('settings.webremote.needToken');
      msg.style.color = 'var(--danger)';
      return;
    }
    const r = await api.webRemoteStart(port, token);
    if (r.ok && r.qrSvg) {
      wrQrSvg = r.qrSvg;
      msg.innerHTML = esc(tr('settings.webremote.started', { port }));
      msg.style.color = 'var(--ok)';
      (document.getElementById('s-wr-qr') as HTMLElement).style.display = '';
      showQrModal(r.qrSvg);
    } else {
      msg.innerHTML = `${sv.xCircle} ${esc(r.error ?? '')}`;
      msg.style.color = 'var(--danger)';
    }
  };
  document.getElementById('s-wr-stop')!.onclick = async () => {
    await api.webRemoteStop();
    const msg = document.getElementById('s-wr-msg')!;
    msg.textContent = tr('settings.mesh.stopped');
    msg.style.color = 'var(--muted)';
    (document.getElementById('s-wr-qr') as HTMLElement).style.display = 'none';
  };
  document.getElementById('s-wr-qr')!.onclick = () => { if (wrQrSvg) showQrModal(wrQrSvg); };
  function showQrModal(svg: string): void {
    document.getElementById('wr-qr-modal')?.remove();
    const dlg = document.createElement('div');
    dlg.id = 'wr-qr-modal';
    dlg.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center';
    // 白底卡片:二维码深色模块在浅色背景上对比度最高,扫码成功率最好。
    dlg.innerHTML = `<div style="background:#fff;border-radius:14px;padding:22px 22px 14px;max-width:340px;text-align:center">
      <div style="color:#111;font-size:14px;font-weight:600;margin-bottom:10px">${esc(tr('settings.webremote.qrTitle'))}</div>
      <div style="width:240px;height:240px;margin:0 auto">${svg}</div>
      <div style="color:#555;font-size:12px;margin-top:10px;word-break:break-all">${esc(tr('settings.webremote.qrTip'))}</div>
      <button id="wr-qr-close" class="btn-sm" style="margin-top:12px">${esc(tr('common.close'))}</button>
    </div>`;
    document.body.appendChild(dlg);
    dlg.onclick = (e) => { if (e.target === dlg) dlg.remove(); };
    (dlg.querySelector('#wr-qr-close') as HTMLElement).onclick = () => dlg.remove();
  }

  // ── 替身画像(Persona)──
  await initPersonaTab(s.persona ?? '');

  document.getElementById('s-back')!.onclick = () => showChat();
  document.getElementById('s-preset')!.onchange = apply;

  // Ollama 预设时显示「读取本地模型」按钮
  const scanBtn = document.getElementById('s-scan-models')!;
  const modelInput = document.getElementById('s-model') as HTMLInputElement;
  function syncScanBtn(): void {
    const base = (document.getElementById('s-base') as HTMLInputElement).value;
    scanBtn.style.display = base.includes('localhost:11434') || base.includes('127.0.0.1:11434') ? '' : 'none';
  }
  // preset 切换后也检测
  document.getElementById('s-preset')!.addEventListener('change', () => setTimeout(syncScanBtn, 0));
  syncScanBtn();

  // P2: 撤销 Computer Use 会话级授权(引擎 tab 的「撤销鼠标/键盘授权」按钮)
  document.getElementById('s-revoke-cu')?.addEventListener('click', async () => {
    const n = await api.revokeComputerUseApproval();
    uxToast.info(tr('settings.revokeCU') + `: ${n}`);
  });

  // 读取本地 Ollama 模型列表 → 弹出选择菜单
  scanBtn.onclick = async () => {
    const base = (document.getElementById('s-base') as HTMLInputElement).value;
    scanBtn.textContent = tr('settings.ollama.scanning');
    const r = await api.listLocalModels(base);
    scanBtn.textContent = tr('settings.ollama.scanBtn');
    if (!r.ok || r.models.length === 0) {
      showMsg(r.message || tr('settings.ollama.notFound'), false);
      return;
    }
    if (r.models.length === 1) {
      modelInput.value = r.models[0];
      showMsg(tr('settings.ollama.filled', { model: r.models[0] }), true);
      return;
    }
    // 构建 floating dropdown(比 datalist 在 Electron 下可靠)
    showModelPicker(r.models, modelInput);
  };

  /** 弹出浮动菜单让用户选模型 */
  function showModelPicker(models: string[], input: HTMLInputElement): void {
    // 先移除已有弹窗
    document.querySelectorAll('.model-picker-pop').forEach((el) => el.remove());
    const pop = document.createElement('div');
    pop.className = 'model-picker-pop';
    pop.style.cssText = 'position:fixed;z-index:99999;background:var(--bg-1);border:1px solid var(--border);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.4);max-height:300px;overflow-y:auto;min-width:200px;padding:4px';
    // 定位到 input 下方
    const rect = input.getBoundingClientRect();
    pop.style.left = `${rect.left}px`;
    pop.style.top = `${rect.bottom + 4}px`;
    models.forEach((m) => {
      const item = document.createElement('div');
      item.textContent = m;
      item.style.cssText = 'padding:6px 12px;cursor:pointer;border-radius:4px;font-size:13px;color:var(--text)';
      item.onmouseenter = () => { item.style.background = 'var(--bg-2)'; };
      item.onmouseleave = () => { item.style.background = ''; };
      item.onclick = () => {
        input.value = m;
        showMsg(tr('settings.ollama.selected', { model: m }), true);
        pop.remove();
      };
      pop.appendChild(item);
    });
    // 填充提示
    const hint = document.createElement('div');
    hint.textContent = tr('settings.ollama.found', { n: models.length });
    hint.style.cssText = 'padding:4px 12px;font-size:11px;color:var(--muted);border-bottom:1px solid var(--border);margin-bottom:4px';
    pop.insertBefore(hint, pop.firstChild);
    document.body.appendChild(pop);
    // 点击外部关闭
    setTimeout(() => {
      const close = (e: MouseEvent) => {
        if (!pop.contains(e.target as Node)) { pop.remove(); document.removeEventListener('mousedown', close); }
      };
      document.addEventListener('mousedown', close);
    }, 0);
  }

  // 协议切换时自动联动 Base URL —— 共享映射(src/shared/providerEndpoints.ts,测试覆盖)
  document.getElementById('s-proto')!.onchange = () => {
    const baseEl = document.getElementById('s-base') as HTMLInputElement;
    const proto = (document.getElementById('s-proto') as HTMLSelectElement).value as 'openai' | 'anthropic';
    const next = swapBaseUrlForProtocol(baseEl.value, proto);
    if (next) baseEl.value = next;
  };

  // ── 多机协作:MCP Server 控制按钮 ──
  function renderRemoteList() {
    const list = document.getElementById('s-remote-list')!;
    list.innerHTML = remoteMcpServersCache.length
      ? remoteMcpServersCache.map((r, i) => `
        <div style="display:flex;gap:8px;align-items:center;padding:4px 0">
          <span style="min-width:100px">${esc(r.name)}</span>
          <span style="flex:1;color:var(--muted);font-size:12px">${esc(r.url)}</span>
          <button class="danger" data-remote-del="${i}" style="padding:2px 8px">${tr('settings.mesh.delete')}</button>
        </div>`).join('')
      : `<span style="color:var(--muted);font-size:12px">${tr('settings.mesh.noRemote')}</span>`;
    list.querySelectorAll('[data-remote-del]').forEach((btn) => {
      (btn as HTMLElement).onclick = () => {
        const idx = Number((btn as HTMLElement).dataset.remoteDel);
        remoteMcpServersCache.splice(idx, 1);
        renderRemoteList();
      };
    });
  }
  renderRemoteList();
  document.getElementById('s-remote-add')!.onclick = () => {
    const name = (document.getElementById('s-remote-name') as HTMLInputElement).value.trim();
    const url = (document.getElementById('s-remote-url') as HTMLInputElement).value.trim();
    const token = (document.getElementById('s-remote-token') as HTMLInputElement).value.trim();
    if (!name || !url) return;
    remoteMcpServersCache.push({ name, url, ...(token ? { token } : {}) });
    (document.getElementById('s-remote-name') as HTMLInputElement).value = '';
    (document.getElementById('s-remote-url') as HTMLInputElement).value = '';
    (document.getElementById('s-remote-token') as HTMLInputElement).value = '';
    renderRemoteList();
  };

  // ── 记忆 Git 同步:回显 + 测试连接 + 立即同步(2026-10-22)──
  const msRemote = document.getElementById('s-memsync-remote') as HTMLInputElement | null;
  if (msRemote) {
    const ms = lastSettingsSnapshot?.memorySync ?? { remote: '', branch: 'main', autoSyncMinutes: 0 };
    msRemote.value = ms.remote ?? '';
    (document.getElementById('s-memsync-branch') as HTMLInputElement).value = ms.branch || 'main';
    (document.getElementById('s-memsync-auto') as HTMLInputElement).value = String(ms.autoSyncMinutes ?? 0);
    const statusEl = document.getElementById('s-memsync-status')!;
    const fmt = (r: { ok: boolean; error?: string; detail?: string; steps?: MemorySyncResult['steps'] }) =>
      (r.ok ? '✓' : '✗') + ' ' + (r.error ?? r.detail ?? '') + '\n' + (r.steps ?? []).map((s) => `[${s.step}] ${s.detail}`).join('\n');
    document.getElementById('s-memsync-test')!.onclick = async () => {
      statusEl.textContent = '…';
      const r = await api.memorySyncTest({
        remote: msRemote.value.trim(),
        branch: (document.getElementById('s-memsync-branch') as HTMLInputElement).value.trim() || 'main',
        autoSyncMinutes: 0,
      });
      statusEl.textContent = fmt(r);
    };
    document.getElementById('s-memsync-run')!.onclick = async () => {
      // 立即同步必须传表单当前值:修 2026-10-23 报障「设置了仓库地址仍提示未配置」——
      // 此前 run 无参调用,主进程 cfg=undefined 直接判空返回,填了/保存了都永远报「未配置仓库地址」。
      const cfg = {
        remote: msRemote.value.trim(),
        branch: (document.getElementById('s-memsync-branch') as HTMLInputElement).value.trim() || 'main',
        autoSyncMinutes: 0,
      };
      if (!cfg.remote) { statusEl.textContent = '✗ ' + tr('settings.memsync.noRemote'); return; }
      statusEl.textContent = '…';
      const r = await api.memorySyncRun(cfg);
      statusEl.textContent = fmt(r);
    };
  }
  document.getElementById('s-mcp-start')!.onclick = async () => {
    const port = Number((document.getElementById('s-mcp-port') as HTMLInputElement).value) || 18109;
    const token = (document.getElementById('s-mcp-token') as HTMLInputElement).value;
    const r = await api.startMcpServer(port, token);
    const msg = document.getElementById('s-mcp-msg')!;
    msg.innerHTML = r.ok ? esc(tr('settings.mesh.started', { port })) : `${sv.xCircle} ${esc(r.error ?? '')}`;
    msg.style.color = r.ok ? 'var(--ok)' : 'var(--danger)';
  };
  document.getElementById('s-mcp-stop')!.onclick = async () => {
    await api.stopMcpServer();
    const msg = document.getElementById('s-mcp-msg')!;
    msg.textContent = tr('settings.mesh.stopped');
    msg.style.color = 'var(--muted)';
  };

  // 使用统计:打开设置页就拉一次(本地 SQLite,开销很小),按钮可手动刷新。
  {
    const out = document.getElementById('s-usage-out');
    const refresh = async () => {
      if (!out) return;
      out.textContent = '…';
      const r = await api.toolUsageStats(7);
      out.textContent = r.ok && r.stats ? formatUsageStats(r.stats, tr) : (r.error ?? 'error');
    };
    const btn = document.getElementById('s-usage-refresh');
    if (btn) btn.onclick = () => void refresh();
    void refresh();
  }
  document.getElementById('s-save')!.onclick = async () => {    const ns = readSettingsForm();
    await api.saveSettings(ns);
    // 登录门禁:整包保存不含凭据(auth 块被 main 剥离);表单里的开关/凭据单独走 auth:setup。
    // Login gate: bulk save carries no credentials (stripped on main); the form's
    // switch/fields go through the dedicated auth:setup channel below.
    try {
      const enabledEl = document.getElementById('s-auth-enabled') as HTMLInputElement | null;
      const wantEnabled = Boolean(enabledEl?.checked);
      const cur = ns.auth;
      const pw = (document.getElementById('s-auth-pass') as HTMLInputElement)?.value ?? '';
      const pw2 = (document.getElementById('s-auth-pass2') as HTMLInputElement)?.value ?? '';
      const user = (document.getElementById('s-auth-user') as HTMLInputElement)?.value.trim() ?? '';
      const idle = Math.max(0, Math.min(1440, parseInt((document.getElementById('s-auth-idle') as HTMLInputElement)?.value ?? '0', 10) || 0));
      if (wantEnabled && (!cur?.enabled || pw || pw2)) {
        // 首次启用或改密:密码必填 + 两次一致(不一致 = 明显手误,当场拦)
        if (!pw) { showMsg(tr('settings.auth.errPwRequired'), false); return; }
        if (pw.length < 4) { showMsg(tr('settings.auth.errPwShort'), false); return; }
        if (pw !== pw2) { showMsg(tr('settings.auth.errMismatch'), false); return; }
        const r = await api.authSetup({ enabled: true, username: user, password: pw, lockOnIdleMin: idle });
        if (!r.ok) { showMsg(tr('settings.auth.errSetup') + (r.error ?? ''), false); return; }
      } else if (!wantEnabled && cur?.enabled) {
        const r = await api.authSetup({ enabled: false });
        if (!r.ok) { showMsg(tr('settings.auth.errSetup') + (r.error ?? ''), false); return; }
      } else if (wantEnabled && cur?.enabled && !pw) {
        // 已启用不改密:仅同步用户名/空闲锁参数
        await api.authSetup({ enabled: true, username: user, lockOnIdleMin: idle });
      }
      // 自动解锁令牌:只在门禁已启用时跟随开关;失败不阻塞整体保存
      const auEl = document.getElementById('s-auth-auto') as HTMLInputElement | null;
      if (auEl && wantEnabled) {
        const wantAu = auEl.checked;
        if (wantAu !== Boolean(cur?.autoUnlock)) await api.authAutoUnlock(wantAu);
      }
      showMsg(tr('settings.auth.savedOk'), true);
    } catch { /* 门禁通道失败不阻塞其它设置保存 */ }
    profileCache = ns.modelProfiles || []; // 同步缓存
    lang = ns.lang; // 语言切了 → 刷静态文本 + 重渲(侧栏/主区/设置面板自身)
    setTownLang(lang); // 同步小镇视图语言 / sync town view lang
    setTownStyle(ns.townStyle ?? 'classic'); // 同步小镇风格 / sync town style
    renderTown(); // 重渲小镇(风格可能变了) / re-render town (style may have changed)
    applyTheme(ns.theme);
    applyFontScale(ns.fontScale ?? 100);
    applyCompactMeta(ns.compactMeta === true);
    applyI18nDOM();
    // 家族行文案跟随语言(zh 用 familyLabelZh,其余用 familyLabel)
    void api.getBrand().then((b) => {
      const lbl = document.getElementById('sb-family-label');
      if (lbl && b.familyUrl) lbl.textContent = (lang.startsWith('zh') ? (b.familyLabelZh || b.familyLabel) : (b.familyLabel || b.familyLabelZh)) || '';
    }).catch(() => {});
    renderSidebar();
    renderMain();
    showSettings(); // 重开设置面板,让所有 label/option 跟随新语言
    showMsg(tr('settings.saved'), true);
  };

  // 脏检测:表单有改动 → footer 常驻条上的保存按钮亮起提示点;保存/重开后恢复基线。
  // Dirty tracking: dot on the always-visible Save button once the form differs from baseline.
  const markClean = () => { lastSettingsSnapshot = readSettingsForm(); updateSaveDot(); };
  function updateSaveDot(): void {
    const btn = document.getElementById('s-save');
    if (!btn) return;
    let dirty = false;
    try { dirty = JSON.stringify(readSettingsForm()) !== JSON.stringify(lastSettingsSnapshot); } catch { /* 比较失败不亮点 */ }
    btn.classList.toggle('dirty', dirty);
    btn.title = dirty ? tr('settings.unsavedHint') : '';
  }
  root.addEventListener('input', updateSaveDot);
  root.addEventListener('change', updateSaveDot);
  markClean();

  // 新插入的 s-tab 节点带 data-i18n,刷一遍以即时翻译
  applyI18nDOM();

  // ── 模型配置档:弹层编辑(添加/修改都在 #profile-editor-modal 里完成,保存即写 modelProfiles)──
  // ── Model profiles: edit in the modal; saving writes modelProfiles directly. ──
  const REASONS_MODAL = ['low', 'medium', 'high'] as const;
  function openProfileModal(pf: any | null): void {
    editingProfileId = pf?.id ?? null;
    const modal = document.getElementById('profile-editor-modal')!;
    (document.getElementById('pe-title') as HTMLElement).textContent = pf ? tr('settings.profile.editTitle', { name: pf.name }) : tr('settings.profile.addTitle');
    // 预设下拉:每次打开重渲染(跟语言);编辑已有配置时按 baseURL 反推 presetId 回显,匹配不到落 custom
    const presetSel = document.getElementById('pe-preset') as HTMLSelectElement;
    presetSel.innerHTML = PRESETS.map((p) => `<option value="${p.id}">${tr(p.labelKey)}</option>`).join('');
    const matched = pf ? PRESETS.find((p) => p.id !== 'custom' && p.baseURL === pf.baseURL) : undefined;
    presetSel.value = matched ? matched.id : 'custom';
    presetSel.onchange = () => {
      const preset = PRESETS.find((p) => p.id === presetSel.value);
      if (preset && preset.id !== 'custom') {
        (document.getElementById('pe-base') as HTMLInputElement).value = preset.baseURL;
        (document.getElementById('pe-model') as HTMLInputElement).value = preset.model;
        (document.getElementById('pe-proto') as HTMLSelectElement).value = preset.proto;
        (document.getElementById('pe-pin') as HTMLInputElement).value = String(preset.pin);
        (document.getElementById('pe-pout') as HTMLInputElement).value = String(preset.pout);
      }
    };
    // 协议切换联动 base URL(与主表单同规,共享 providerEndpoints 映射)
    document.getElementById('pe-proto')!.onchange = () => {
      const baseEl = document.getElementById('pe-base') as HTMLInputElement;
      const proto = (document.getElementById('pe-proto') as HTMLSelectElement).value as 'openai' | 'anthropic';
      const next = swapBaseUrlForProtocol(baseEl.value, proto);
      if (next) baseEl.value = next;
    };
    (document.getElementById('pe-name') as HTMLInputElement).value = pf?.name ?? '';
    (document.getElementById('pe-key') as HTMLInputElement).value = pf?.apiKey ?? '';
    (document.getElementById('pe-base') as HTMLInputElement).value = pf?.baseURL ?? '';
    (document.getElementById('pe-model') as HTMLInputElement).value = pf?.model ?? '';
    (document.getElementById('pe-proto') as HTMLSelectElement).value = pf?.apiProtocol ?? 'openai';
    const reasonSel = document.getElementById('pe-reason') as HTMLSelectElement;
    reasonSel.innerHTML = REASONS_MODAL.map((r) => `<option value="${r}" ${r === (pf?.reasoning ?? 'medium') ? 'selected' : ''}>${r}</option>`).join('');
    (document.getElementById('pe-pin') as HTMLInputElement).value = pf?.priceInPerMTok ?? '';
    (document.getElementById('pe-pout') as HTMLInputElement).value = pf?.priceOutPerMTok ?? '';
    (document.getElementById('pe-balance-mode') as HTMLSelectElement).value = pf?.balanceMode ?? 'auto';
    (document.getElementById('pe-balance-url') as HTMLInputElement).value = pf?.balanceUrl ?? '';
    (document.getElementById('pe-balance-key') as HTMLInputElement).value = pf?.balanceApiKey ?? '';
    (document.getElementById('pe-balance-auth') as HTMLSelectElement).value = pf?.balanceAuthScheme ?? 'bearer';
    (document.getElementById('pe-status') as HTMLElement).textContent = '';
    applyI18nDOM(); // 弹层是静态 HTML,每次打开按当前语言重刷一遍 data-i18n 文本(修复切换语言后残留旧语)
    modal.classList.add('show');
    (document.getElementById('pe-name') as HTMLInputElement).focus();
  }
  function readProfileModal(): { name: string; apiKey: string; baseURL: string; model: string; apiProtocol: 'openai' | 'anthropic'; reasoning: AppSettings['reasoning']; priceInPerMTok: number; priceOutPerMTok: number; balanceMode: 'auto' | 'minimax-plan'; balanceUrl: string; balanceApiKey: string; balanceAuthScheme: 'bearer' | 'raw' | 'x-api-key' } {
    return {
      name: (document.getElementById('pe-name') as HTMLInputElement).value.trim(),
      apiKey: (document.getElementById('pe-key') as HTMLInputElement).value.trim(),
      baseURL: (document.getElementById('pe-base') as HTMLInputElement).value.trim(),
      model: (document.getElementById('pe-model') as HTMLInputElement).value.trim(),
      apiProtocol: (document.getElementById('pe-proto') as HTMLSelectElement).value as 'openai' | 'anthropic',
      reasoning: (document.getElementById('pe-reason') as HTMLSelectElement).value as AppSettings['reasoning'],
      priceInPerMTok: Number((document.getElementById('pe-pin') as HTMLInputElement).value) || 0,
      priceOutPerMTok: Number((document.getElementById('pe-pout') as HTMLInputElement).value) || 0,
      balanceMode: (document.getElementById('pe-balance-mode') as HTMLSelectElement).value as 'auto' | 'minimax-plan',
      balanceUrl: (document.getElementById('pe-balance-url') as HTMLInputElement).value.trim(),
      balanceApiKey: (document.getElementById('pe-balance-key') as HTMLInputElement).value.trim(),
      balanceAuthScheme: (document.getElementById('pe-balance-auth') as HTMLSelectElement).value as 'bearer' | 'raw' | 'x-api-key',
    };
  }

  document.getElementById('s-profile-add')!.onclick = () => openProfileModal(null);

  // 弹层内测试连接:测当前弹层值,不走主表单
  document.getElementById('pe-test')!.onclick = async () => {
    const status = document.getElementById('pe-status') as HTMLElement;
    const p = readProfileModal();
    if (!p.baseURL || !p.model) { status.textContent = tr('settings.profile.needUrlModel'); return; }
    status.textContent = tr('settings.testing');
    const r = await api.testConnection({
      ...(lastSettingsSnapshot ?? ({} as AppSettings)),
      apiKey: p.apiKey, baseURL: p.baseURL, model: p.model, apiProtocol: p.apiProtocol,
    } as AppSettings);
    status.textContent = r.message;
  };

  // 保存:写入/更新 modelProfiles,关弹层,刷列表
  document.getElementById('pe-save')!.onclick = async () => {
    const status = document.getElementById('pe-status') as HTMLElement;
    const p = readProfileModal();
    if (!p.name) { status.textContent = tr('settings.profile.nameRequired'); return; }
    if (!p.baseURL || !p.model) { status.textContent = tr('settings.profile.needUrlModel'); return; }
    const cur = await api.getSettings();
    let profiles = cur.modelProfiles || [];
    if (editingProfileId) {
      profiles = profiles.map((x: any) => x.id === editingProfileId ? { ...x, ...p } : x);
      showMsg(tr('settings.profile.updated', { name: p.name }), true);
    } else {
      profiles = [...profiles, { id: `pf_${Date.now().toString(36)}`, ...p, createdAt: Date.now() }];
      showMsg(tr('settings.profile.saved', { name: p.name }), true);
    }
    await api.saveSettings({ ...cur, modelProfiles: profiles });
    profileCache = profiles;
    void fillProfileSelect();
    renderProfileList(profiles);
    closeProfileModal();
  };
  document.getElementById('pe-cancel')!.onclick = closeProfileModal;
  // 弹层内的 key-eye 眼睛切换(静态 HTML 里没有 data-target 对应的主表单 input,单独绑)
  document.querySelectorAll<HTMLSpanElement>('#profile-editor-modal .key-eye').forEach((eye) => {
    eye.onclick = () => {
      const input = document.getElementById(eye.dataset.target!) as HTMLInputElement;
      if (!input) return;
      const isPw = input.type === 'password';
      input.type = isPw ? 'text' : 'password';
      eye.textContent = isPw ? '🙈' : '👁';
    };
  });

  // 把 profile 字段填到设置表单(载入激活配置) / Load profile into the main form
  function applyProfileToForm(pf: any): void {
    (document.getElementById('s-key') as HTMLInputElement).value = pf.apiKey;
    (document.getElementById('s-base') as HTMLInputElement).value = pf.baseURL;
    (document.getElementById('s-model') as HTMLInputElement).value = pf.model;
    (document.getElementById('s-proto') as HTMLSelectElement).value = pf.apiProtocol;
    (document.getElementById('s-reason') as HTMLSelectElement).value = pf.reasoning;
    (document.getElementById('s-pin') as HTMLInputElement).value = pf.priceInPerMTok;
    (document.getElementById('s-pout') as HTMLInputElement).value = pf.priceOutPerMTok;
    updateSaveDot();
  }

  // ── Goal 监工:模型接力链列表(goalProfileChain 有序数组,UI 上可增删)──
  // goalChainCache 回填在 showSettings() 顶部(markClean 之前),此处只渲染。
  // Seed happens at the top of showSettings() — do NOT re-seed here from
  // lastSettingsSnapshot: after markClean() it's readSettingsForm() 的回写,会形成自噬循环。
  async function renderProfileList(profiles?: any[]) {
    if (!profiles) {
      const cur = await api.getSettings();
      profiles = cur.modelProfiles || [];
    }
    const container = document.getElementById('s-profile-list');
    if (!container) return;
    if (profiles.length === 0) {
      container.innerHTML = `<div style="color:var(--muted);font-size:12px;padding:8px 0">${tr('settings.profile.emptyHint2')}</div>`;
      return;
    }
    container.innerHTML = profiles.map((p: any) => `
      <div class="profile-item">
        <span class="pf-name">${esc(p.name)}</span>
        <span class="pf-info">${esc(p.model)} · ${esc(p.baseURL.slice(0, 40))}</span>
        <button class="ghost btn-xs" data-pf-load="${p.id}">${tr('settings.profile.load')}</button>
        <button class="ghost btn-xs" data-pf-edit="${p.id}">${tr('settings.profile.editBtn')}</button>
        <button class="ghost btn-xs" data-pf-del="${p.id}" style="color:var(--danger)">${tr('settings.profile.delBtn')}</button>
      </div>
    `).join('');
    container.querySelectorAll('[data-pf-load]').forEach((btn) => {
      (btn as HTMLElement).onclick = () => {
        const pid = (btn as HTMLElement).dataset.pfLoad!;
        const pf = profiles.find((p: any) => p.id === pid);
        if (!pf) return;
        applyProfileToForm(pf);
        showMsg(tr('settings.profile.loaded', { name: pf.name }), true);
      };
    });
    container.querySelectorAll('[data-pf-edit]').forEach((btn) => {
      (btn as HTMLElement).onclick = () => {
        const pid = (btn as HTMLElement).dataset.pfEdit!;
        const pf = profiles.find((p: any) => p.id === pid);
        if (!pf) return;
        openProfileModal(pf); // 弹层内编辑,保存直接写 modelProfiles
      };
    });
    container.querySelectorAll('[data-pf-del]').forEach((btn) => {
      (btn as HTMLElement).onclick = async () => {
        const pid = (btn as HTMLElement).dataset.pfDel!;
        const cur = await api.getSettings();
        const profiles2 = (cur.modelProfiles || []).filter((p: any) => p.id !== pid);
        await api.saveSettings({ ...cur, modelProfiles: profiles2 });
        profileCache = profiles2;
        void fillProfileSelect();
        renderProfileList(profiles2);
        showMsg(tr('settings.profile.deleted'), true);
      };
    });
  }
  void renderProfileList();

  // ── Goal 监工:模型接力链列表(goalProfileChain 有序数组,UI 上可增删)──
  // 回填在 showSettings() 顶部(markClean 之前),此处只渲染,不再从快照 re-seed。
  const renderGoalChain = (): void => {
    const box = document.getElementById('s-goal-chain-list');
    if (!box) return;
    if (goalChainCache.length === 0) {
      box.innerHTML = `<div style="color:var(--muted);font-size:12px">${tr('settings.goal.chainEmpty')}</div>`;
      return;
    }
    box.innerHTML = goalChainCache.map((pid, i) => {
      const pf = profileCache.find((p: any) => p.id === pid);
      return `<div class="profile-item"><span class="pf-name">${i + 1}. ${esc(pf?.name ?? pid)}</span><span class="pf-info">${esc(pf?.model ?? '')}</span><button class="ghost btn-xs" data-goal-chain-del="${esc(pid)}" style="color:var(--danger)">✕</button></div>`;
    }).join('');
    box.querySelectorAll('[data-goal-chain-del]').forEach((btn) => {
      (btn as HTMLElement).onclick = () => {
        goalChainCache = goalChainCache.filter((x) => x !== (btn as HTMLElement).dataset.goalChainDel);
        renderGoalChain();
        updateSaveDot(); // 链是 button 增删,不冒泡 input/change → 手动点亮脏点,防改完不保存静默丢
      };
    });
  };
  renderGoalChain();
  document.getElementById('s-goal-chain-addbtn')!.onclick = () => {
    const sel = document.getElementById('s-goal-chain-add') as HTMLSelectElement;
    if (sel.value && !goalChainCache.includes(sel.value)) {
      goalChainCache.push(sel.value);
      renderGoalChain();
      updateSaveDot(); // 同上:button 点击不触发脏检测
    }
    sel.value = '';
  };

  document.getElementById('s-test')!.onclick = async () => {
    showMsg(tr('settings.testing'), false);
    // Test the in-form values, not the last-saved ones (kills the "edit key, test, still old key" trap).
    const r = await api.testConnection(readSettingsForm());
    showMsg(r.message, r.ok);
  };
  // API Key 眼睛切换:点击 👁 切换 password/text
  document.querySelectorAll<HTMLSpanElement>('.key-eye').forEach((eye) => {
    eye.onclick = () => {
      const input = document.getElementById(eye.dataset.target!) as HTMLInputElement;
      if (!input) return;
      const isPw = input.type === 'password';
      input.type = isPw ? 'text' : 'password';
      eye.textContent = isPw ? '🙈' : '👁';
    };
  });
  // 查询智谱 Coding Plan 用量 / 余额
  document.getElementById('s-balance')!.onclick = async () => {
    console.log('[s-balance] button clicked');
    const btn = document.getElementById('s-balance') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = tr('balance.loading');
    try {
      const r = await api.getBalance();
      if (r.ok) {
        if (r.codingPlan) {
          // Coding Plan — 显示套餐用量
          const parts: string[] = [];
          if (r.level) parts.push(`📦 ${r.level}`);
          if (r.tiers && r.tiers.length > 0) {
            for (const t of r.tiers) {
              const label = t.window === '5h' ? tr('settings.balance.window5h') : tr('settings.balance.week');
              const resetStr = t.reset ? ` ${formatResetTime(t.reset)}` : '';
              parts.push(`${label}: ${t.pct.toFixed(1)}%${resetStr}`);
            }
          } else {
            parts.push(tr('settings.balance.noData'));
          }
          showMsg(parts.join(' | '), true);
        } else {
          // 普通按量计费 — 显示余额
          showMsg(tr('settings.balance.result', { balance: r.balance ?? '-', left: r.left ?? '-', gift: r.gift ?? '-' }), true);
        }
      } else if (r.webUrl) {
        // provider 不开放 API 余额查询 — 文本提示 + 在 s-msg 行末追加一个去网页的链接
        showMsg(r.message || tr('balance.fail'), false);
        const a = document.createElement('a');
        a.href = r.webUrl;
        a.target = '_blank';
        a.rel = 'noopener';
        a.className = 'bp-link';
        a.textContent = tr('balance.openConsole');
        const host = document.getElementById('s-msg');
        if (host) {
          host.appendChild(document.createTextNode(' '));
          host.appendChild(a);
        }
      } else {
        showMsg(r.message || tr('balance.fail'), false);
      }
    } catch (e) {
      showMsg(tr('balance.fail') + ': ' + (e as Error).message, false);
    } finally {
      btn.disabled = false;
      btn.textContent = tr('balance.query');
    }
  };
  // 长期记忆导出/导入。结果写入 s-mem-msg(用与 showMsg 同款样式,但不抢 s-msg 通道)。
  const showMemMsg = (text: string, ok: boolean): void => {
    const el = document.getElementById('s-mem-msg')!;
    el.textContent = text;
    el.style.color = ok ? 'var(--ok)' : 'var(--danger)';
  };
  // ── 设置页搜索:跨 tab 过滤 .s-section,清空恢复当前 tab ──
  const sSearch = document.getElementById('s-search') as HTMLInputElement;
  sSearch.addEventListener('input', () => {
    const q = sSearch.value.trim().toLowerCase();
    const panels = root.querySelectorAll<HTMLElement>('.s-tab-panel');
    if (q) {
      panels.forEach((p) => { p.style.display = ''; });
      root.querySelectorAll<HTMLElement>('.s-section').forEach((sec) => {
        sec.style.display = sec.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    } else {
      root.querySelectorAll<HTMLElement>('.s-section').forEach((sec) => { sec.style.display = ''; });
      const active = root.querySelector<HTMLElement>('.s-tab.active')?.dataset.stab;
      panels.forEach((p) => { p.style.display = p.dataset.panel === active ? '' : 'none'; });
    }
  });
  document.getElementById('s-mem-exp')!.onclick = async () => {
    const r = await api.memoryExport();
    if (r.ok && r.path) showMemMsg(tr('settings.mem.expOk', { count: r.count ?? 0, path: r.path }), true);
    else if (r.error === 'canceled') showMemMsg(tr('settings.mem.canceled'), false);
    else showMemMsg(r.error ?? 'error', false);
  };
  document.getElementById('s-mem-imp')!.onclick = async () => {
    const r = await api.memoryImport();
    if (r.ok) showMemMsg(tr('settings.mem.impOk', { imported: r.imported ?? 0, skipped: r.skipped ?? 0 }), true);
    else if (r.error === 'canceled') showMemMsg(tr('settings.mem.canceled'), false);
    else showMemMsg(r.error ?? 'error', false);
  };
  // ── 关于与更新:进设置页先显示本机版本(缓存命中顺带显示上次检查结果),点按钮强制走网络 ──
  const updMsg = document.getElementById('s-upd-msg')!;
  const updLink = document.getElementById('s-upd-link') as HTMLAnchorElement;
  const updLatest = document.getElementById('s-upd-latest')!;
  const renderUpdateInfo = (info: import('../shared/types').UpdateInfo) => {
    updLink.style.display = 'none';
    if (info.error) { updMsg.textContent = info.error; updMsg.style.color = 'var(--err)'; return; }
    if (info.hasUpdate && info.latest) {
      updLatest.textContent = `→ ${tr('settings.about.new', { v: info.latest })}`;
      updLatest.style.color = 'var(--ok)';
      if (info.url) {
        updLink.textContent = tr('settings.about.download');
        updLink.href = info.url;
        updLink.style.display = '';
        updLink.onclick = (e) => { e.preventDefault(); void api.shellOpen(info.url!); };
      }
      updMsg.textContent = '';
    } else if (info.latest) {
      updLatest.textContent = `· ${tr('settings.about.uptodate')}`;
      updLatest.style.color = 'var(--text-faint)';
      updMsg.textContent = '';
    } else {
      updLatest.textContent = '';
    }
    if (info.checkedAt) updMsg.textContent = tr('settings.about.checkedAt', { time: new Date(info.checkedAt).toLocaleString() });
  };
  void api.getAppVersion().then((v) => { const el = document.getElementById('s-upd-cur'); if (el) el.textContent = 'v' + v; });
  void api.checkUpdate(false).then((info) => { if (document.getElementById('s-upd-msg')) renderUpdateInfo(info); }).catch(() => {});
  document.getElementById('s-upd-check')!.onclick = async () => {
    const btn = document.getElementById('s-upd-check') as HTMLButtonElement;
    btn.disabled = true;
    updMsg.textContent = tr('settings.about.checking');
    updMsg.style.color = 'var(--text-faint)';
    updLatest.textContent = '';
    try {
      renderUpdateInfo(await api.checkUpdate(true));
    } finally {
      btn.disabled = false;
    }
  };
  // Plugin SDK v2: 分类卡片 + 拖放安装 + 卸载。
  const PLUGIN_CATS = ['office', 'dev', 'media', 'data', 'system', 'creative', 'education', 'misc'] as const;
  // 缓存上一次拉取的插件列表,搜索过滤时复用避免重复 IPC。 — Cache for search filtering.
  let pluginCache: Array<{ name: string; version: string; description?: string; author?: string; category: string; icon?: string; permissions: string[]; engines: string[]; toolCount: number; slashCommandCount: number; tools: { name: string; description: string }[]; slashCommands: { name: string; description: string }[]; systemPrompt?: string; enabled: boolean; error?: string; dir: string; engine?: { bin?: string; id?: string; label?: string; protocol?: string }; engineError?: string; engineSettings?: Array<{ key: string; label?: string; placeholder?: string; default?: string; secret?: boolean }>; engineSettingsValues?: Record<string, string> }> = [];

  // 内置引擎直系卡片(V1/V2/V3):engines.ts 直接注册、无插件实体,但列表里要可见 —
  // V4/V5 有插件实体可见,V1-V3 却凭空缺席,用户会问"V1/V2/V3 去哪了"(2026-10-13)。
  // 合成虚拟卡片进"引擎"分组:仅展示,无开关/卸载/详情。Builtin direct-family engines
  // (V1/V2/V3) have no plugin entity — render synthetic display-only cards in the Engines group.
  const BUILTIN_ENGINE_CARDS: Array<typeof pluginCache[number]> = [
    { name: 'kaios-v1', version: 'built-in', description: tr('settings.plugin.builtinEngine.v1'), category: 'engine', icon: sv.bot, permissions: [], engines: ['direct'], toolCount: 0, slashCommandCount: 0, tools: [], slashCommands: [], enabled: true, dir: '', engine: { label: tr('engine.direct') } },
    { name: 'kaios-v2', version: 'built-in', description: tr('settings.plugin.builtinEngine.v2'), category: 'engine', icon: sv.bot, permissions: [], engines: ['direct'], toolCount: 0, slashCommandCount: 0, tools: [], slashCommands: [], enabled: true, dir: '', engine: { label: tr('engine.directV2') } },
    { name: 'kaios-v3', version: 'built-in', description: tr('settings.plugin.builtinEngine.v3'), category: 'engine', icon: sv.bot, permissions: [], engines: ['direct'], toolCount: 0, slashCommandCount: 0, tools: [], slashCommands: [], enabled: true, dir: '', engine: { label: tr('engine.directV3') } },
  ];

  const renderPluginStats = (): void => {
    const el = document.getElementById('s-plugin-stats')!;
    // 统计只算真实插件(pluginCache),内置引擎卡不计 — Stats count real plugins only.
    const total = pluginCache.length;
    const enabled = pluginCache.filter((p) => p.enabled).length;
    const errored = pluginCache.filter((p) => p.error || p.engineError).length;
    const tools = pluginCache.filter((p) => p.enabled).reduce((s, p) => s + p.toolCount, 0);
    const cmds = pluginCache.filter((p) => p.enabled).reduce((s, p) => s + p.slashCommandCount, 0);
    el.innerHTML = `
      <div class="s-plugin-stat"><span class="s-plugin-stat-num">${enabled}/${total}</span><span class="s-plugin-stat-label">${tr('settings.plugin.statEnabled')}</span></div>
      <div class="s-plugin-stat"><span class="s-plugin-stat-num">${tools}</span><span class="s-plugin-stat-label">${tr('settings.plugin.statTools')}</span></div>
      <div class="s-plugin-stat"><span class="s-plugin-stat-num">${cmds}</span><span class="s-plugin-stat-label">${tr('settings.plugin.statCmds')}</span></div>
      ${errored ? `<div class="s-plugin-stat s-plugin-stat-warn"><span class="s-plugin-stat-num">${errored}</span><span class="s-plugin-stat-label">${tr('settings.plugin.statError')}</span></div>` : ''}
    `;
  };

  const renderPluginList = (filter = ''): void => {
    const el = document.getElementById('s-plugins')!;
    const q = filter.trim().toLowerCase();
    const withBuiltin = [...BUILTIN_ENGINE_CARDS, ...pluginCache];
    const filtered = q
      ? withBuiltin.filter((p) =>
          p.name.toLowerCase().includes(q) ||
          (p.description ?? '').toLowerCase().includes(q) ||
          (p.author ?? '').toLowerCase().includes(q),
        )
      : withBuiltin;

    if (!filtered.length) {
      el.innerHTML = q
        ? `<div class="s-plugin-empty">${tr('settings.plugin.noMatch', { filter })}</div>`
        : `<div class="s-plugin-empty">${tr('settings.plugins.empty')}</div>`;
      return;
    }

    // 按分类分组 — Group by category.
    // 引擎贡献点插件(p.engine)单独归"引擎"分组置顶:它们是 V4/V5 这类引擎的实体,
    // 淹在"开发"分组中部 + 卡片无引擎标识,用户找不到"V4/V5 引擎插件在哪"(2026-10-13 反馈)。
    // Plugins with an engine contribution get a pinned "Engines" group.
    const grouped: Record<string, typeof filtered> = {};
    for (const p of filtered) {
      const cat = p.engine ? 'engine' : PLUGIN_CATS.includes(p.category as (typeof PLUGIN_CATS)[number]) ? p.category : 'misc';
      (grouped[cat] ??= []).push(p);
    }

    el.innerHTML = (['engine', ...PLUGIN_CATS] as string[]).filter((c) => grouped[c]?.length)
      .map((cat) => {
        const items = grouped[cat]!;
        const catLabel = tr(`settings.plugins.cat.${cat}` as 'settings.plugins.cat.office');
        return `<div class="s-plugin-cat-group">
          <div class="s-plugin-cat-header">${esc(catLabel)} (${items.length})</div>
          ${items.map((p) => renderPluginCard(p)).join('')}
        </div>`;
      })
      .join('');

    // 绑定交互 — Bind interactions.
    bindPluginCardEvents();
  };

  // 渲染单个插件卡片 — Render a single plugin card.
  const renderPluginCard = (p: typeof pluginCache[number]): string => {
    const hasError = !!p.error || !!p.engineError;
    const errBadge = hasError
      ? `<span class="s-plugin-err" title="${esc(p.error ?? p.engineError ?? '')}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:2px"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/></svg> ${esc(p.error ? tr('settings.plugins.loadFailed') : tr('settings.plugins.engineInvalid'))}</span>`
      : '';
    const permTags = (p.permissions ?? [])
      .map((perm) => `<span class="s-plugin-perm">${esc(perm)}</span>`)
      .join('');
    const slashInfo = p.slashCommandCount
      ? ` · ${p.slashCommandCount} ${esc(tr('settings.plugins.slashCommands', { count: p.slashCommandCount }))}`
      : '';
    const iconHtml = p.icon ? `<span class="s-plugin-icon${p.enabled ? '' : ' s-plugin-icon-off'}">${p.icon}</span>` : '';
    const engineTags = (p.engines ?? ['direct'])
      .map((eng) => `<span class="s-plugin-engine">${esc(eng)}</span>`)
      .join('');
    const toggleChecked = p.enabled && !hasError ? 'checked' : '';
    const toggleDisabled = hasError ? 'disabled' : '';

    return `<div class="s-plugin-row${hasError ? ' s-plugin-row-err' : ''}${p.enabled ? '' : ' s-plugin-row-disabled'}" data-plugin-name="${esc(p.name)}">
      ${iconHtml}
      <div class="s-plugin-info" ${p.dir ? `data-plugin-detail="${esc(p.name)}"` : ''}>
        <div class="s-plugin-name">${esc(p.name)} <span class="s-plugin-ver">v${esc(p.version)}</span>${p.engine ? `<span class="s-plugin-engine-badge" title="${esc(p.engine.label ?? p.engine.id ?? '')}">${sv.target} ${esc(p.engine.label ?? p.engine.id ?? '')}</span>` : ''}</div>
        <div class="s-plugin-meta">${p.description ? esc(p.description) + ' · ' : ''}${p.toolCount} ${esc(tr('settings.plugins.tools'))}${slashInfo}${p.author ? ' · ' + esc(p.author) : ''}</div>
        <div class="s-plugin-tags">${engineTags}${permTags}${errBadge}</div>
      </div>
      <div class="s-plugin-actions">
        <label class="s-plugin-switch" title="${hasError ? tr('settings.plugin.switchError') : (p.enabled ? tr('settings.plugin.switchDisable') : tr('settings.plugin.switchEnable'))}">
          ${p.dir ? `<input type="checkbox" class="s-plugin-toggle" data-toggle="${esc(p.name)}" ${toggleChecked} ${toggleDisabled} />` : ''}
          <span class="s-plugin-switch-track"><span class="s-plugin-switch-thumb"></span></span>
        </label>
        ${!hasError && p.dir ? `<button class="s-plugin-uninstall" data-uninstall="${esc(p.name)}" title="${esc(tr('settings.plugins.uninstall'))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg></button>` : ''}
      </div>
      ${renderPluginDetail(p)}
    </div>`;
  };

  // 渲染插件详情面板(初始隐藏,点击卡片信息区展开) — Render plugin detail panel.
  const renderPluginDetail = (p: typeof pluginCache[number]): string => {
    const tools = (p.tools ?? []).map(
      (t) => `<div class="s-plugin-detail-tool"><span class="s-plugin-detail-tool-name">${sv.wrench} ${esc(t.name)}</span><span class="s-plugin-detail-tool-desc">${esc(t.description)}</span></div>`,
    ).join('');
    const cmds = (p.slashCommands ?? []).map(
      (c) => `<div class="s-plugin-detail-cmd"><span class="s-plugin-detail-cmd-name">/${esc(c.name)}</span><span class="s-plugin-detail-cmd-desc">${esc(c.description)}</span></div>`,
    ).join('');
    const perms = (p.permissions ?? []).map(
      (perm) => `<span class="s-plugin-perm">${esc(perm)}</span>`,
    ).join('');
    const promptPreview = p.systemPrompt
      ? `<div class="s-plugin-detail-section"><div class="s-plugin-detail-label">${tr('settings.plugin.detailPrompt')}</div><pre class="s-plugin-detail-prompt">${esc(p.systemPrompt.slice(0, 500))}${p.systemPrompt.length > 500 ? '…' : ''}</pre></div>`
      : '';

    // v3.1: 引擎设置输入框(manifest engine.settings 声明)。secret 回显空;
    // 已配置的 secret 用 placeholder 提示。保存后热重建引擎,插值立即生效。
    const engineSettingsUi = (p.engineSettings?.length && !p.engineError)
      ? `<div class="s-plugin-detail-section" data-engine-settings="${esc(p.name)}">
          <div class="s-plugin-detail-label">${tr('settings.plugin.engineSettings')}</div>
          ${p.engineSettings.map((s) => {
            const cur = p.engineSettingsValues?.[s.key] ?? '';
            const isSet = !!cur || (!!s.secret && !!p.engineSettingsValues && false);
            const hint = s.secret && cur ? tr('settings.plugin.engineSecretSet') : (s.placeholder ?? '');
            return `<div class="s-plugin-engine-setting">
              <label class="s-plugin-engine-setting-label">${esc(s.label ?? s.key)}</label>
              <input type="${s.secret ? 'password' : 'text'}" data-setting-key="${esc(s.key)}"
                value="${esc(s.secret ? '' : cur)}" placeholder="${esc(hint)}" autocomplete="off" />
            </div>`;
          }).join('')}
          <div class="s-plugin-engine-setting-actions">
            <button class="s-plugin-engine-setting-save" data-save-settings="${esc(p.name)}">${tr('settings.plugin.engineSave')}</button>
          </div>
        </div>`
      : '';

    return `<div class="s-plugin-detail" data-detail-for="${esc(p.name)}" style="display:none">
      ${engineSettingsUi}
      ${tools ? `<div class="s-plugin-detail-section"><div class="s-plugin-detail-label">${tr('settings.plugin.detailTools', { n: p.tools!.length })}</div><div class="s-plugin-detail-list">${tools}</div></div>` : ''}
      ${cmds ? `<div class="s-plugin-detail-section"><div class="s-plugin-detail-label">${tr('settings.plugin.detailCmds', { n: p.slashCommands!.length })}</div><div class="s-plugin-detail-list">${cmds}</div></div>` : ''}
      ${perms ? `<div class="s-plugin-detail-section"><div class="s-plugin-detail-label">${tr('settings.plugin.detailPerms')}</div><div class="s-plugin-detail-perms">${perms}</div></div>` : ''}
      ${promptPreview}
      <div class="s-plugin-detail-section"><div class="s-plugin-detail-label">${tr('settings.plugin.detailPath')}</div><code class="s-plugin-detail-path">${esc(p.dir)}</code></div>
      ${p.error ? `<div class="s-plugin-detail-section"><div class="s-plugin-detail-label" style="color:var(--danger)">${tr('settings.plugin.detailError')}</div><pre class="s-plugin-detail-error">${esc(p.error)}</pre></div>` : ''}
    </div>`;
  };
  const bindPluginCardEvents = (): void => {
    const el = document.getElementById('s-plugins')!;

    // 点击插件信息区展开/收起详情 — Click to expand/collapse detail.
    el.querySelectorAll<HTMLElement>('[data-plugin-detail]').forEach((info) => {
      info.onclick = () => {
        const name = info.dataset.pluginDetail!;
        const detail = el.querySelector<HTMLElement>(`[data-detail-for="${CSS.escape(name)}"]`);
        if (!detail) return;
        const isShown = detail.style.display !== 'none';
        detail.style.display = isShown ? 'none' : 'block';
        info.classList.toggle('s-plugin-info-expanded', !isShown);
      };
      info.style.cursor = 'pointer';
    });

    // 启用/禁用开关 — Enable/disable toggle.
    el.querySelectorAll<HTMLInputElement>('.s-plugin-toggle').forEach((cb) => {
      cb.onchange = async () => {
        const name = cb.dataset.toggle!;
        const enabled = cb.checked;
        const r = await api.pluginToggle(name, enabled);
        if (r.ok) {
          // 更新缓存中对应插件的 enabled 状态 — Update cache.
          const p = pluginCache.find((x) => x.name === name);
          if (p) p.enabled = enabled;
          renderPluginStats();
          // 局部更新卡片样式(不重渲染整个列表,避免输入框焦点丢失)
          const row = cb.closest('.s-plugin-row')!;
          row.classList.toggle('s-plugin-row-disabled', !enabled);
          const icon = row.querySelector('.s-plugin-icon');
          if (icon) icon.classList.toggle('s-plugin-icon-off', !enabled);
          // 刷新侧栏面板菜单(toggle 后 panel 列表可能变化) — Refresh sidebar panel menu.
          void loadPluginPanels().then(() => { rebuildPluginPanelMenu(); });
        } else {
          cb.checked = !enabled; // 回滚 — Revert.
          const msg = document.getElementById('s-plugins-msg')!;
          msg.style.color = 'var(--danger)';
          msg.textContent = r.error ?? 'error';
        }
      };
    });

    // v3.1: 引擎设置保存 — 收集 section 内输入框,调 IPC,成功后局部刷新卡片。
    el.querySelectorAll<HTMLButtonElement>('.s-plugin-engine-setting-save').forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.saveSettings!;
        const section = btn.closest<HTMLElement>('[data-engine-settings]')!;
        const values: Record<string, string> = {};
        section.querySelectorAll<HTMLInputElement>('[data-setting-key]').forEach((inp) => {
          values[inp.dataset.settingKey!] = inp.value;
        });
        const r = await api.pluginEngineSettingsSave(name, values);
        const msg = document.getElementById('s-plugins-msg')!;
        if (r.ok) {
          msg.style.color = 'var(--ok)';
          msg.textContent = tr('settings.plugin.engineSaved');
        } else {
          msg.style.color = 'var(--danger)';
          msg.textContent = r.error ?? 'error';
        }
        await renderPlugins(); // 刷新回显(secret 已配置提示)
      };
    });

    // 卸载 — Uninstall.
    el.querySelectorAll<HTMLButtonElement>('.s-plugin-uninstall').forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.uninstall!;
        if (!confirm(tr('settings.plugins.uninstallConfirm', { name }))) return;
        const r = await api.pluginUninstall(name);
        if (r.ok) {
          pluginCache = pluginCache.filter((x) => x.name !== name);
          renderPluginStats();
          renderPluginList((document.getElementById('s-plugin-search') as HTMLInputElement)?.value ?? '');
        } else {
          const msg = document.getElementById('s-plugins-msg')!;
          msg.style.color = 'var(--danger)';
          msg.textContent = r.error ?? 'error';
        }
      };
    });
  };

  // 拉取最新插件列表并渲染 — Fetch latest and render.
  const renderPlugins = async (): Promise<void> => {
    const msg = document.getElementById('s-plugins-msg')!;
    const r = await api.pluginList();
    // v3: 引擎贡献点 → 全局 label 表(engineLabel 用)+ 下拉注入列表 + 刷新下拉。
    const enginePlugins = (r.ok && r.items ? r.items : []).filter((p) => p.engine && p.enabled && !p.engineError);
    setPluginEngineLabels(Object.fromEntries(enginePlugins.map((p) => [p.name, p.engine!.label ?? p.name])));
    const next = enginePlugins.map((p) => engineIdOf(p.name)).sort();
    const changed = next.length !== pluginEngineIds.length || next.some((e, i) => e !== pluginEngineIds[i]);
    if (changed) {
      pluginEngineIds = next;
      syncEngineSelect(convs.get(selectedId ?? ''));
    }
    if (!r.ok || !r.items) {
      pluginCache = [];
      document.getElementById('s-plugins')!.innerHTML = `<div class="s-plugin-empty">${esc(r.error ?? 'error')}</div>`;
      return;
    }
    pluginCache = r.items;
    renderPluginStats();
    renderPluginList((document.getElementById('s-plugin-search') as HTMLInputElement)?.value ?? '');
    msg.textContent = '';
  };

  // 搜索框 — Search input.
  document.getElementById('s-plugin-search')!.oninput = (e) => {
    renderPluginList((e.target as HTMLInputElement).value);
  };

  // 重载按钮 — Reload button.
  document.getElementById('s-plugins-reload')!.onclick = async () => {
    const msg = document.getElementById('s-plugins-msg')!;
    const r = await api.pluginReload();
    if (r.ok) msg.style.color = 'var(--ok)';
    else msg.style.color = 'var(--danger)';
    msg.textContent = r.ok ? tr('settings.plugins.reloaded', { count: r.count ?? 0 }) : (r.error ?? 'error');
    renderPlugins();
  };

  // 拖放安装 — Drag & drop install.
  const dropzone = document.getElementById('s-plugin-dropzone')!;
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('drag-over');
  });
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files ?? []);
    const msg = document.getElementById('s-plugins-msg')!;
    for (const f of files) {
      const fp = (f as unknown as { path?: string }).path;
      if (!fp) continue;
      const r = await api.pluginInstall(fp);
      if (r.ok) {
        msg.style.color = 'var(--ok)';
        msg.textContent = tr('settings.plugins.installSuccess', { name: r.name ?? '' });
      } else {
        msg.style.color = 'var(--danger)';
        msg.textContent = tr('settings.plugins.installFailed', { error: r.error ?? '' });
      }
    }
    renderPlugins();
  });
  renderPlugins();
  initSkillsTab();
  void refreshGuardianStatsBlock();
  void refreshModelCapsCard(s.model);
  // P1-3:hooks 管理(用户级 hooks.json 文本编辑 + 保存)
  {
    const ta = document.getElementById('s-hooks-json') as HTMLTextAreaElement | null;
    const saveBtn = document.getElementById('s-hooks-save') as HTMLButtonElement | null;
    if (ta) void api.getUserHooksRaw().then((raw) => { ta.value = raw; }).catch(() => {});
    if (ta && saveBtn) {
      saveBtn.onclick = async () => {
        const r = await api.saveUserHooksRaw(ta.value);
        const msg = document.getElementById('s-hooks-msg');
        if (msg) msg.textContent = r.ok ? tr('settings.hooks.saved', { n: r.count ?? 0 }) : (r.error ?? 'error');
      };
    }
  }
}

// ── 技能(Skills)tab:列表 + 弹层查看/编辑源文件 ──
// Skills tab: list all skills (slash menu / injection), open a modal to view the
// full .md source, and edit + save user-level skills. Plugin sources are read-only.
function initSkillsTab(): void {
  const listEl = document.getElementById('s-skills')!;
  const msgEl = document.getElementById('s-skills-msg')!;
  let cache: SkillInfo[] = [];

  const renderList = (filter: string): void => {
    const q = filter.trim().toLowerCase();
    const items = q
      ? cache.filter((s) => s.name.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q))
      : cache;
    if (!items.length) {
      listEl.innerHTML = `<div class="s-plugin-empty">${q ? tr('settings.skills.noMatch') : tr('settings.skills.empty')}</div>`;
      return;
    }
    // 按来源分组:kinetaios(可编辑)排最前,claude/codex 次之,plugin/builtin 只读殿后。
    const groups = new Map<string, SkillInfo[]>();
    for (const s of items) {
      const key = s.source === 'plugin' ? 'plugin' : s.source;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(s);
    }
    const order = ['kinetaios', 'claude', 'codex', 'plugin', 'builtin'] as const;
    listEl.innerHTML = order.filter((src) => groups.get(src)?.length).map((src) => {
      const arr = groups.get(src)!;
      const srcLabel = tr(`settings.skills.src.${src}` as 'settings.skills.src.claude');
      return `<div class="s-plugin-cat-group">
        <div class="s-plugin-cat-header">${esc(srcLabel)} (${arr.length})</div>
        ${arr.map((s) => {
          const ro = s.source === 'plugin' || s.source === 'builtin';
          const catKey = `settings.skills.cat.${s.category ?? 'other'}`;
          return `<div class="s-plugin-row" data-skill-name="${esc(s.name)}">
            <div class="s-plugin-info" style="flex:1">
              <div class="s-plugin-name">${esc(s.name)} <span class="s-plugin-ver">${esc(tr(s.type === 'command' ? 'settings.skills.type.command' : s.type === 'agent' ? 'settings.skills.type.agent' : 'settings.skills.type.skill'))}</span></div>
              <div class="s-plugin-meta">${esc((s.description ?? '').slice(0, 110))}</div>
              <div class="s-plugin-tags">${s.category ? `<span class="s-plugin-engine">${esc(tr(catKey as 'settings.skills.cat.other'))}</span>` : ''}${s.demoted ? `<span class="s-plugin-engine" style="color:var(--danger)" title="${esc((s.demotedTags ?? []).join('/'))}">⚠ ${esc(tr('settings.skills.demoted' as 'settings.skills.empty'))}</span>` : ''}</div>
            </div>
            <div class="s-plugin-actions">
              <button class="s-plugin-reload-btn s-skill-view" data-view="${esc(s.name)}">${ro ? tr('settings.skills.view') : tr('settings.skills.edit')}</button>
            </div>
          </div>`;
        }).join('')}
      </div>`;
    }).join('');

    listEl.querySelectorAll<HTMLButtonElement>('.s-skill-view').forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.view!;
        const r = await api.readSkillSource(name);
        if (!r) {
          msgEl.style.color = 'var(--danger)';
          msgEl.textContent = tr('settings.skills.readFailed', { name });
          return;
        }
        openSkillEditor(name, r);
      };
    });
  };

  // ── 弹层:查看/编辑技能源文件(参照 context-modal 模式)──
  function openSkillEditor(name: string, r: NonNullable<Awaited<ReturnType<typeof api.readSkillSource>>>): void {
    skillEditing = { name, readOnly: r.source === 'plugin' || r.source === 'builtin' };
    const modal = document.getElementById('skill-editor-modal')!;
    const title = document.getElementById('skm-title')!;
    const pathEl = document.getElementById('skm-path')!;
    const status = document.getElementById('skm-status')!;
    const saveBtn = document.getElementById('skm-save') as HTMLButtonElement;
    title.innerHTML = `${esc(name)} <span class="s-plugin-ver">${esc(tr(skillEditing.readOnly ? 'settings.skills.readOnlyBadge' : 'settings.skills.editableBadge'))}</span>`;
    pathEl.textContent = r.file;
    status.textContent = skillEditing.readOnly ? tr('settings.skills.readOnly') : '';
    saveBtn.style.display = skillEditing.readOnly ? 'none' : '';
    // 每次打开重建编辑器,确保干净状态。— Rebuild each open for a clean state.
    if (skillEditorInstance) { skillEditorInstance.destroy(); skillEditorInstance = null; }
    const host = document.getElementById('skm-editor-host')!;
    skillEditorInstance = new CodeEditor(host, { lang: 'markdown', autoHeight: false, readOnly: skillEditing.readOnly });
    skillEditorInstance.value = r.content;
    modal.classList.add('show');
    skillEditorInstance.focus();
  }

  // 保存(仅用户级技能) — Save (user-level skills only).
  document.getElementById('skm-save')!.onclick = async () => {
    if (!skillEditing || skillEditing.readOnly || !skillEditorInstance) return;
    const status = document.getElementById('skm-status')!;
    status.textContent = '…';
    const r = await api.saveSkillSource(skillEditing.name, skillEditorInstance.value);
    if (r.ok) {
      status.textContent = tr('settings.skills.saved', { file: r.file });
      // main 端保存后已强制重扫 → 这边 slash 菜单缓存也作废,注入内容立即生效。
      skillsFetchedAt = 0;
      cache = await api.listSkills();
      renderList((document.getElementById('s-skill-search') as HTMLInputElement)?.value ?? '');
    } else {
      status.textContent = r.error ?? 'error';
    }
  };
  document.getElementById('skm-cancel')!.onclick = closeSkillEditor;
  document.getElementById('s-skill-search')!.oninput = (e) => {
    renderList((e.target as HTMLInputElement).value);
  };

  // ── 技能市场:anthropics/skills 官方库,搜索 + 一键安装到 ~/.kinetaios/skills ──
  const marketEl = document.getElementById('s-market')!;
  const marketMsg = document.getElementById('s-market-msg')!;
  const marketSearch = document.getElementById('s-market-search') as HTMLInputElement;
  const marketFetchBtn = document.getElementById('s-market-fetch') as HTMLButtonElement;
  type MarketItem = Awaited<ReturnType<typeof api.listMarketSkills>>['items'][number];
  let marketItems: MarketItem[] = [];
  let marketFetchAttempted = false; // 是否已成功拉取过一次(用于区分「无匹配」与「未拉取」)
  const renderMarket = (): void => {
    if (!marketItems.length) {
      marketEl.innerHTML = `<div class="s-plugin-empty">${tr('settings.skills.marketEmpty')}</div>`;
      return;
    }
    marketEl.innerHTML = marketItems.map((m) => `<div class="s-plugin-row">
      <div class="s-plugin-info" style="flex:1">
        <div class="s-plugin-name">${esc(m.name)}${m.installed ? ` <span class="s-plugin-ver">${esc(tr('settings.skills.marketInstalled'))}</span>` : ''}</div>
        <div class="s-plugin-meta">${esc(m.description.slice(0, 110))}</div>
      </div>
      <div class="s-plugin-actions">
        <button class="s-plugin-reload-btn s-market-install" data-path="${esc(m.path)}" data-name="${esc(m.name)}" ${m.installed ? 'disabled' : ''}>${m.installed ? tr('settings.skills.marketInstalled') : tr('settings.skills.marketInstall')}</button>
      </div>
    </div>`).join('');
    marketEl.querySelectorAll<HTMLButtonElement>('.s-market-install').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = tr('settings.skills.marketInstalling');
        const r = await api.installMarketSkill(btn.dataset.path!);
        if (r.ok) {
          marketMsg.style.color = 'var(--ok)';
          marketMsg.textContent = tr('settings.skills.marketDone', { name: btn.dataset.name!, file: r.file });
          // 已装列表/市场状态刷新(重扫后本地列表会多出该技能)
          void api.listSkills().then((all) => { cache = all; renderList((document.getElementById('s-skill-search') as HTMLInputElement)?.value ?? ''); });
          await fetchMarket(marketSearch.value, true);
        } else {
          btn.disabled = false;
          btn.textContent = tr('settings.skills.marketInstall');
          marketMsg.style.color = 'var(--danger)';
          marketMsg.textContent = r.error;
        }
      };
    });
  };
  const fetchMarket = async (q: string, force = false): Promise<void> => {
    marketFetchBtn.disabled = true;
    marketMsg.style.color = '';
    marketMsg.textContent = tr('settings.skills.marketLoading');
    const r = await api.listMarketSkills(q);
    marketFetchBtn.disabled = false;
    if (r.error) { marketMsg.style.color = 'var(--danger)'; marketMsg.textContent = r.error; }
    else marketMsg.textContent = '';
    // force(安装后刷新)时 listMarketSkills 走缓存拿全量,再本地过滤,保持 installed 标签更新
    marketItems = force ? r.items.filter((m) => !q.trim() || m.name.toLowerCase().includes(q.trim().toLowerCase()) || m.description.toLowerCase().includes(q.trim().toLowerCase())) : r.items;
    // 拉取成功但过滤后 0 条:显示「无匹配」,与「还没拉取」的初始提示(marketEmpty)区分开
    if (!r.error && marketItems.length === 0 && (q.trim() || marketFetchAttempted)) {
      marketMsg.textContent = tr('settings.skills.marketNoRes');
    }
    marketFetchAttempted = true;
    renderMarket();
  };
  marketFetchBtn.onclick = () => { void fetchMarket(marketSearch.value); };
  marketSearch.addEventListener('keydown', (e) => { if (e.key === 'Enter') void fetchMarket(marketSearch.value); });

  void api.listSkills().then((all) => {
    cache = all;
    renderList('');
  });
}

// Read the settings form into AppSettings. Shared by Save and Test so Test validates the in-form
// config rather than whatever was last persisted.
function readSettingsForm(): AppSettings {
  const current = lastSettingsSnapshot;
  return {
    presetId: (document.getElementById('s-preset') as HTMLSelectElement).value,
    apiKey: (document.getElementById('s-key') as HTMLInputElement).value,
    baseURL: (document.getElementById('s-base') as HTMLInputElement).value,
    model: (document.getElementById('s-model') as HTMLInputElement).value,
    apiProtocol: (document.getElementById('s-proto') as HTMLSelectElement).value as AppSettings['apiProtocol'],
    reasoning: (document.getElementById('s-reason') as HTMLSelectElement).value as AppSettings['reasoning'],
    approval: (() => {
      const v = (document.getElementById('s-approval') as HTMLSelectElement).value as ApprovalPolicy;
      approvalCurrent = v; syncApprovalPill(); // 设置页改动 → pill 同步
      return v;
    })(),
    sandbox: (document.getElementById('s-sandbox') as HTMLSelectElement).value as AppSettings['sandbox'],
    guardianMode: ((document.getElementById('s-guardian') as HTMLSelectElement | null)?.value ?? 'shadow') as AppSettings['guardianMode'],
    guardianModel: ((document.getElementById('s-guardian-model') as HTMLInputElement | null)?.value ?? '').trim(),
    planMode: (document.getElementById('s-plan') as HTMLInputElement).checked,
    notifyOnDone: (document.getElementById('s-notify-done') as HTMLInputElement).checked,
    petEnabled: (document.getElementById('s-pet-enabled') as HTMLInputElement).checked,
    computerUseBackground: Boolean((document.getElementById('s-cu-background') as HTMLInputElement)?.checked),
    defaultEngine: (document.getElementById('s-default-engine') as HTMLSelectElement).value as EngineKind,
    subAgentModel: (document.getElementById('s-subagent-model') as HTMLInputElement).value.trim(),
    // 子任务模型路由:四个能力各自可覆盖,留空 = 跟随会话模型。只写入非空项。
    modelRouting: (() => {
      const map: Partial<Record<'plan' | 'exec' | 'summarize' | 'vision', string>> = {};
      for (const cap of ['plan', 'exec', 'summarize', 'vision'] as const) {
        const v = (document.getElementById(`s-route-${cap}`) as HTMLInputElement | null)?.value.trim();
        if (v) map[cap] = v;
      }
      return map;
    })(),
    voiceAutoSend: (document.getElementById('s-voice-auto') as HTMLInputElement).checked,
    autoLoadSkills: (document.getElementById('s-auto-skills') as HTMLInputElement).checked,
    lazyToolLoading: (document.getElementById('s-lazy-tools') as HTMLInputElement)?.checked !== false,
    disabledTools: disabledToolsCache,
    compactMeta: (document.getElementById('s-compact-meta') as HTMLInputElement)?.checked ?? current?.compactMeta === true,
    convPeekTip: (document.getElementById('s-conv-peek') as HTMLInputElement)?.checked ?? current?.convPeekTip !== false,
    v3DeepBackground: (() => {
      const el = document.getElementById('s-deep-bg') as HTMLInputElement | null;
      return el ? el.checked : true; // 无 UI 元素时保持默认开(主进程默认 true)
    })(),
    priceInPerMTok: Number((document.getElementById('s-pin') as HTMLInputElement).value) || 0,
    priceOutPerMTok: Number((document.getElementById('s-pout') as HTMLInputElement).value) || 0,
    lang: (document.getElementById('s-lang') as HTMLSelectElement).value as Lang,
    theme: (document.getElementById('s-theme') as HTMLSelectElement).value as 'auto' | 'dark' | 'light' | 'aurora' | 'serene' | 'tahoe' | 'sierra' | 'craft' | 'seed',
    townStyle: ((document.getElementById('s-town-style') as HTMLSelectElement)?.value as 'classic' | 'minecraft') || 'classic',
    fontScale: Number((document.getElementById('s-font-scale') as HTMLSelectElement)?.value) || 100,
    appIcon: (document.querySelector('input[name="app-icon"]:checked') as HTMLInputElement)?.value || 'k',
    maxTurns: Number((document.getElementById('s-maxturns') as HTMLInputElement).value) || 0,
    ollamaParallel: Math.max(1, Number((document.getElementById('s-ollama-parallel') as HTMLInputElement).value) || 1),
    ollamaNumCtx: Math.max(2048, Number((document.getElementById('s-ollama-numctx') as HTMLInputElement).value) || 32768),
    searchEngine: ((document.getElementById('s-search-engine') as HTMLSelectElement)?.value || 'bing') as AppSettings['searchEngine'],
    // Jina Reader 回退开关(checkbox 不在设置表单时保持既有值 —— 表单只提交,不重置未展示项)
    jinaReaderFallback: (document.getElementById('s-jina-fallback') as HTMLInputElement)?.checked ?? current?.jinaReaderFallback ?? true,
    hifiContextBudget: Number((document.getElementById('s-hifi-budget') as HTMLInputElement).value) || 200000,
    v2ModelWindow: Number((document.getElementById('s-v2-window') as HTMLInputElement).value) || 1000000,
    v2BudgetRatio: (Number((document.getElementById('s-v2-ratio') as HTMLInputElement).value) || 8) / 100,
    closeBehavior: (document.getElementById('s-close-behavior') as HTMLSelectElement).value as AppSettings['closeBehavior'],
    embedBaseURL: (document.getElementById('s-embed-base') as HTMLInputElement).value.trim(),
    embedApiKey: (document.getElementById('s-embed-key') as HTMLInputElement).value.trim(),
    embedModel: (document.getElementById('s-embed-model') as HTMLInputElement).value.trim() || 'embedding-3',
    budget: budgetCache,
    otlp: {
      enabled: Boolean((document.getElementById('s-otlp-enabled') as HTMLInputElement | null)?.checked),
      endpoint: ((document.getElementById('s-otlp-endpoint') as HTMLInputElement | null)?.value ?? '').trim(),
      authHeader: ((document.getElementById('s-otlp-auth') as HTMLInputElement | null)?.value ?? '').trim(),
      sampleRate: Number((document.getElementById('s-otlp-sample') as HTMLSelectElement | null)?.value ?? 1),
    },
    localMcpServer: {
      enabled: (document.getElementById('s-mcp-enabled') as HTMLInputElement).checked,
      port: Number((document.getElementById('s-mcp-port') as HTMLInputElement).value) || 18109,
      token: (document.getElementById('s-mcp-token') as HTMLInputElement).value,
    },
    webRemote: {
      enabled: Boolean((document.getElementById('s-wr-enabled') as HTMLInputElement)?.checked),
      port: Number((document.getElementById('s-wr-port') as HTMLInputElement)?.value) || 18110,
      token: (document.getElementById('s-wr-token') as HTMLInputElement)?.value ?? '',
    },
    remoteMcpServers: remoteMcpServersCache,
    disabledPlugins: disabledPluginsCache,
    // v3.1: 插件引擎设置不经设置表单(插件卡片自己管),原样透传最近快照。
    pluginSettings: lastSettingsSnapshot?.pluginSettings ?? {},
    memorySync: {
      remote: (document.getElementById('s-memsync-remote') as HTMLInputElement)?.value.trim() ?? '',
      branch: (document.getElementById('s-memsync-branch') as HTMLInputElement)?.value.trim() || 'main',
      autoSyncMinutes: Math.max(0, parseInt((document.getElementById('s-memsync-auto') as HTMLInputElement)?.value ?? '0', 10) || 0),
    },
    // 启动动画:选择器(s-splash-kind)+ 最短时长(s-splash-ms);不在表单场景透传既有值。
    splash: {
      kind: (document.getElementById('s-splash-kind') as HTMLSelectElement)?.value ?? current?.splash?.kind ?? 'default',
      showMs: Math.max(0, Math.min(8000, parseInt((document.getElementById('s-splash-ms') as HTMLInputElement)?.value ?? '', 10) || current?.splash?.showMs || 1400)),
    },
    modelProfiles: profileCache,
    activeProfileId: null, // 不从表单读(由聊天界面切换时写),保持 null
    // Goal 监工参数(goal tab):链缓存由 renderGoalChain 的增删维护,保存时写回。
    goalSupervisorEnabled: Boolean((document.getElementById('s-goal-supervisor') as HTMLInputElement)?.checked),
    privacyGateEnabled: Boolean((document.getElementById('s-privacy-gate') as HTMLInputElement)?.checked),
    // 登录门禁凭据不走整包保存(auth:setup 专用通道);回传原快照占位,main 侧会剥离。
    // Login-gate credentials never go through bulk save (auth:setup channel only);
    // the original snapshot is passed through and stripped on the main side.
    auth: (window as unknown as { __authSnapshot?: AuthSettings }).__authSnapshot ?? undefined,
    // 上下文/编排开关:元素不存在时按「开」处理(默认值),避免缺 DOM 时被静默关掉。
    foldHysteresisEnabled: (document.getElementById('s-fold-hysteresis') as HTMLInputElement)?.checked ?? true,
    codemodeNudgeEnabled: (document.getElementById('s-codemode-nudge') as HTMLInputElement)?.checked ?? true,
    skillAutoArchiveEnabled: (document.getElementById('s-skill-archive') as HTMLInputElement)?.checked ?? true,
    goalSupervisorModel: ((document.getElementById('s-goal-sup-model') as HTMLSelectElement)?.value ?? ''),
    goalProfileChain: goalChainCache,
    goalMaxIterations: Number((document.getElementById('s-goal-maxiter') as HTMLInputElement)?.value) || 20,
    goalMaxHours: Number((document.getElementById('s-goal-maxhours') as HTMLInputElement)?.value) || 0,
    goalMaxCostUSD: Number((document.getElementById('s-goal-maxcost') as HTMLInputElement)?.value) || 0,
    goalFailover5hEnabled: Boolean((document.getElementById('s-goal-5h-enable') as HTMLInputElement)?.checked),
    goalFailover5hPct: Number((document.getElementById('s-goal-5h-pct') as HTMLInputElement)?.value) || 100,
    persona: (document.getElementById('s-persona-editor') as HTMLTextAreaElement)?.value ?? '', // 替身画像(从编辑器读)
    voiceChat: {
      appId: (document.getElementById('s-vc-appid') as HTMLInputElement).value.trim(),
      accessToken: (document.getElementById('s-vc-token') as HTMLInputElement).value.trim(),
      wsUrl: (document.getElementById('s-vc-wsurl') as HTMLInputElement).value.trim() ||
        'wss://openspeech.bytedance.com/api/v3/realtime/dialogue',
      voiceType: (document.getElementById('s-vc-voicetype') as HTMLSelectElement).value ||
        'zh_female_vv_jupiter_bigtts',
      enable: (document.getElementById('s-vc-enable') as HTMLInputElement).checked,
    },
    minimaxApiKey: (document.getElementById('s-minimax-key') as HTMLInputElement).value.trim(),
    asr: {
      baseURL: (document.getElementById('s-asr-baseurl') as HTMLInputElement).value.trim(),
      apiKey: (document.getElementById('s-asr-key') as HTMLInputElement).value.trim(),
      model: (document.getElementById('s-asr-model') as HTMLInputElement).value.trim() || 'whisper-1',
    },
    wecomBot: {
      enabled: (document.getElementById('s-wecom-enable') as HTMLInputElement).checked,
      botId: (document.getElementById('s-wecom-botid') as HTMLInputElement).value.trim(),
      secret: (document.getElementById('s-wecom-secret') as HTMLInputElement).value.trim(),
      defaultCwd: (document.getElementById('s-wecom-cwd') as HTMLInputElement).value.trim(),
      engine: (document.getElementById('s-wecom-engine') as HTMLSelectElement).value as EngineKind,
      model: (document.getElementById('s-wecom-model') as HTMLInputElement).value.trim(),
      subAgentModel: (document.getElementById('s-wecom-submodel') as HTMLInputElement).value.trim(),
      streamReply: (document.getElementById('s-wecom-stream') as HTMLInputElement).checked,
  },
    wecomOA: {
      corpid: (document.getElementById('s-wecomoa-corpid') as HTMLInputElement).value.trim(),
      corpsecret: (document.getElementById('s-wecomoa-secret') as HTMLInputElement).value.trim(),
    },
  feishuBot: {
    enabled: (document.getElementById('s-feishu-enable') as HTMLInputElement).checked,
    appId: (document.getElementById('s-feishu-appid') as HTMLInputElement).value.trim(),
    appSecret: (document.getElementById('s-feishu-secret') as HTMLInputElement).value.trim(),
    defaultCwd: (document.getElementById('s-feishu-cwd') as HTMLInputElement).value.trim(),
    engine: (document.getElementById('s-feishu-engine') as HTMLSelectElement).value as EngineKind,
    model: (document.getElementById('s-feishu-model') as HTMLInputElement).value.trim(),
    subAgentModel: (document.getElementById('s-feishu-submodel') as HTMLInputElement).value.trim(),
    streamReply: (document.getElementById('s-feishu-stream') as HTMLInputElement).checked,
    },
  };
}

// 把 ISO 时间或毫秒时间戳转成"3.2h后"/"2d后"格式 / Format reset time to human-readable.
function formatResetTime(reset: string): string {
  let ms: number;
  const n = Number(reset);
  if (!isNaN(n) && n > 1e12) ms = n;       // 毫秒时间戳
  else if (!isNaN(n) && n > 1e9) ms = n * 1000; // 秒时间戳
  else { ms = new Date(reset).getTime(); }    // ISO 8601 字符串
  const diff = ms - Date.now();
  if (diff <= 0) return '(已过期)';
  const h = diff / 3_600_000;
  if (h < 1) return `(${Math.round(h * 60)}m后)`;
  if (h < 24) return `(${h.toFixed(1)}h后)`;
  return `(${Math.round(h / 24)}d后)`;
}

// ── 替身画像(Persona)tab 初始化 ──
// Initialize persona tab: load existing persona or show empty state, wire buttons.
async function initPersonaTab(existing: string): Promise<void> {
  const editor = document.getElementById('s-persona-editor') as HTMLTextAreaElement | null;
  const empty = document.getElementById('s-persona-empty')!;
  const saveBtn = document.getElementById('s-persona-save')!;
  const clearBtn = document.getElementById('s-persona-clear')!;
  const genBtn = document.getElementById('s-persona-gen')!;
  const manualBtn = document.getElementById('s-persona-manual') as HTMLButtonElement;
  const msgEl = document.getElementById('s-persona-msg')!;
  const statsEl = document.getElementById('s-persona-stats')!;

  // 打开编辑器的统一入口(有画像 = 查看/修改;空态手写 = 从零添加)。
  // Unified editor-opener: view/edit existing, or start from scratch in empty state.
  const openEditor = (initial?: string): void => {
    if (initial != null) editor!.value = initial;
    editor!.style.display = '';
    empty.style.display = 'none';
    manualBtn.style.display = 'none';
    saveBtn.style.display = '';
    clearBtn.style.display = '';
    if (!statsEl.textContent?.includes(tr('settings.persona.active'))) {
      statsEl.textContent = initial ? tr('settings.persona.active') : statsEl.textContent;
      statsEl.style.color = 'var(--ok)';
    }
    editor!.focus();
  };

  // 如果已有画像,直接显示编辑器 + 清空按钮;空态则给「手动编写」入口
  if (existing && existing.trim()) {
    editor!.value = existing;
    editor!.style.display = '';
    empty.style.display = 'none';
    saveBtn.style.display = '';
    clearBtn.style.display = '';
    statsEl.textContent = tr('settings.persona.active');
    statsEl.style.color = 'var(--ok)';
  } else {
    manualBtn.style.display = '';
  }

  // 空态手写:不开新窗口,就地展开编辑器(与生成共用同一 editor + savePersona 链)
  manualBtn.onclick = () => openEditor('');

  genBtn.onclick = async () => {
    genBtn.textContent = tr('settings.persona.generating');
    genBtn.setAttribute('disabled', 'true');
    msgEl.textContent = tr('settings.persona.analyzing');
    msgEl.className = 'test-msg';
    try {
      const res = await api.generatePersona();
      if (res.ok && res.persona) {
        openEditor(res.persona);
        msgEl.textContent = tr('settings.persona.generated');
        msgEl.className = 'test-msg ok';
        if (res.stats) {
          statsEl.textContent = tr('settings.persona.activeStats', { convs: res.stats.conversations, turns: res.stats.turns, mems: res.stats.memories });
          statsEl.style.color = 'var(--ok)';
        }
        // 自动保存 / Auto-save
        await api.savePersona(res.persona);
      } else {
        msgEl.textContent = res.error || tr('settings.persona.genFail');
        msgEl.className = 'test-msg bad';
      }
    } catch (e) {
      msgEl.textContent = (e as Error)?.message ?? String(e);
      msgEl.className = 'test-msg bad';
    } finally {
      genBtn.textContent = tr('settings.persona.gen');
      genBtn.removeAttribute('disabled');
    }
  };

  saveBtn.onclick = async () => {
    const persona = editor!.value.trim();
    const res = await api.savePersona(persona);
    if (res.ok) {
      msgEl.textContent = tr('settings.persona.saved');
      msgEl.className = 'test-msg ok';
      statsEl.textContent = persona ? tr('settings.persona.active') : tr('settings.persona.disabled');
      statsEl.style.color = persona ? 'var(--ok)' : 'var(--muted)';
    } else {
      msgEl.textContent = res.error || tr('settings.persona.saveFail');
      msgEl.className = 'test-msg bad';
    }
  };

  clearBtn.onclick = async () => {
    editor!.value = '';
    editor!.style.display = 'none';
    empty.style.display = '';
    saveBtn.style.display = 'none';
    clearBtn.style.display = 'none';
    manualBtn.style.display = ''; // 清空后回到空态,手写入口重新出现 / back to empty state
    statsEl.textContent = tr('settings.persona.disabledHint');
    statsEl.style.color = 'var(--muted)';
    msgEl.textContent = '';
    await api.savePersona('');
  };
}

// showMsg 已迁移到统一 uxToast 系统 / showMsg migrated to unified uxToast system
function showMsg(text: string, ok: boolean) {
  uxToast[ok ? 'ok' : 'err'](text);
}

// ---------- shell confirm modal ----------
let currentConfirm: string | null = null;
let confirmFocusRestore: (() => void) | null = null;
// ── 会话级"不再询问"(DSH 式粒度)──
// 之前勾选会全局把 approval 翻成 never —— 所有会话/所有引擎的 shell 确认全关,粒度过粗。
// 现在只记住本会话(renderer 运行期 Set,重启清零):该会话后续 shell 命令自动放行,其他会话照常弹窗。
const sessionApprovedConvs = new Set<string>();
let confirmConvId: string | null = null;

// 模型能力卡(P0-3):显示当前模型的窗口/最大输出/参考价/模态/推理档与来源(内置目录 / 用户覆盖 / 兜底)。
async function refreshModelCapsCard(model?: string): Promise<void> {
  const el = document.getElementById('s-model-caps');
  if (!el) return;
  try {
    const r = await api.getModelCaps(model);
    const c = r.current;
    const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : `${Math.round(n / 1000)}K`);
    el.textContent = `${c.resolvedFrom || c.id}: ` + tr('modelCaps.summary', {
      window: fmt(c.contextWindow), maxOut: fmt(c.maxOutput), priceIn: c.priceIn, priceOut: c.priceOut,
      vision: c.supportsVision ? tr('modelCaps.yes') : tr('modelCaps.no'),
      reasoning: c.reasoning ? tr('modelCaps.yes') : tr('modelCaps.no'),
      source: tr(`modelCaps.source.${c.source}`),
    });
    el.style.whiteSpace = 'pre-line';
  } catch { el.textContent = ''; }
}

// Guardian 审查统计区块(设置页):已记录 / 已对照 / 一致率 + 最近 4 条抽检。
async function refreshGuardianStatsBlock(): Promise<void> {
  const el = document.getElementById('s-guardian-stats');
  if (!el) return;
  try {
    const st = await api.getGuardianStats();
    if (!st.total) { el.textContent = tr('guardian.stats.empty'); return; }
    const rate = st.agreeRate == null ? '—' : `${Math.round(st.agreeRate * 100)}%`;
    const lines = [tr('guardian.stats.summary', { total: st.total, compared: st.compared, agreed: st.agreed, rate, auto: st.autoApproved })];
    for (const r of st.recent.slice(0, 4)) {
      const agree = r.agrees == null ? '' : r.agrees ? ' ✓' : ' ✗';
      const conf = r.confidence == null ? '-' : `${Math.round(r.confidence * 100)}%`;
      lines.push(`· [${r.mode}] ${r.human}${agree} ← ${r.verdict ?? '?'}(${r.risk ?? '?'} ${conf}) ${r.cmd.slice(0, 48)}`);
    }
    el.textContent = lines.join('\n');
    el.style.whiteSpace = 'pre-line';
  } catch { el.textContent = ''; }
}

type ConfirmReq = {
  id: string; cmd: string; rulesNote?: string;
  guardian?: import('../shared/types').GuardianSuggestionInfo;
  prefix?: string;
  rule?: { action: string; reason?: string; source?: string };
  trust?: { action: string; risk: string; decision: string; why: string };
};

function showConfirm(req: ConfirmReq) {
  const { id, cmd, rulesNote, guardian, prefix, rule, trust } = req;
  if (currentConfirm && currentConfirm !== id) api.confirmResponse(currentConfirm, false); // deny stacked
  confirmConvId = selectedId;
  // 本会话已选"不再询问" → 直接放行,不弹窗(旧会话级整包放行,保留兼容;新弹窗不再提供该选项)
  if (confirmConvId && sessionApprovedConvs.has(confirmConvId)) { api.confirmResponse(id, true); return; }
  currentConfirm = id;
  document.getElementById('modal-cmd')!.textContent = cmd;
  // 命中规则 / Trust Dial 分类与判定理由:让用户知道「为什么问」而不只是「要执行什么」(P0-2)
  const whyEl = document.getElementById('modal-why');
  if (whyEl) {
    const parts: string[] = [];
    if (trust) {
      const cls = tr(`trust.action.${trust.action}`);
      const risk = trust.risk === 'low' ? tr('guardian.risk.low') : trust.risk === 'medium' ? tr('guardian.risk.medium') : tr('guardian.risk.high');
      parts.push(tr('confirm.trustLine', { action: cls, risk, why: trust.why }));
    }
    if (rule && rule.action !== 'none') {
      parts.push(tr('confirm.ruleLine', { action: rule.action, reason: rule.reason || '', source: rule.source || '' }));
    }
    whyEl.textContent = parts.join(' · ');
    whyEl.hidden = parts.length === 0;
  }
  // Guardian 建议(P0-1 semiAuto 未达自动放行门槛时附上):让用户看到模型为什么没放行
  const gEl = document.getElementById('modal-guardian');
  if (gEl) {
    if (guardian) {
      const verdict = guardian.verdict === 'approve' ? tr('guardian.verdict.approve') : guardian.verdict === 'deny' ? tr('guardian.verdict.deny') : tr('guardian.verdict.abstain');
      const risk = guardian.risk === 'low' ? tr('guardian.risk.low') : guardian.risk === 'medium' ? tr('guardian.risk.medium') : tr('guardian.risk.high');
      gEl.textContent = `${tr('guardian.modalLine', { verdict, risk, confidence: Math.round((guardian.confidence || 0) * 100) })}${guardian.reason ? ` — ${guardian.reason}` : ''}`;
      gEl.hidden = false;
    } else {
      gEl.hidden = true;
      gEl.textContent = '';
    }
  }
  // 前缀白名单按钮(P0-2):仅可回滚写类命令有前缀;不可逆/系统级命令不给「总是允许」入口
  const prefixRow = document.getElementById('modal-prefix-row');
  const btnSession = document.getElementById('modal-allow-session') as HTMLButtonElement | null;
  const btnAlways = document.getElementById('modal-allow-always') as HTMLButtonElement | null;
  if (prefixRow && btnSession && btnAlways) {
    if (prefix) {
      btnSession.textContent = tr('confirm.allowSessionPrefix', { prefix });
      btnAlways.textContent = tr('confirm.allowAlwaysPrefix', { prefix });
      btnSession.onclick = () => void closeConfirm(true, 'session_prefix');
      btnAlways.onclick = () => void closeConfirm(true, 'always_prefix');
      prefixRow.hidden = false;
    } else {
      prefixRow.hidden = true;
    }
  }
  // 危险分级(2026-09):高危命令模式红显,保守正则宁漏勿误(误报会训练用户忽略红色)
  const dangerCmd = /\brm\s+(-[a-z]+\s+)*-\w*[rf]|git\s+push\b[^|]*(-f\b|--force)|drop\s+(table|database)|mkfs|\bdel\s+\/[a-z]*\s|rd\s+\/s|Remove-Item\b[^|]*-Recurse/i.test(cmd) || !!rulesNote || trust?.action === 'irreversible';
  document.getElementById('modal')!.classList.toggle('danger', dangerCmd);
  // 上下文行:哪个会话/哪个引擎在请求执行(之前只有裸命令文本)
  const ctxEl = document.getElementById('modal-ctx');
  if (ctxEl) {
    // 命中铁律(③动作闸)优先展示 —— 模型生成命令时可能没核对,人肉确认前必须看到
    if (rulesNote) {
      ctxEl.textContent = rulesNote;
      ctxEl.hidden = false;
    } else {
      const conv = confirmConvId ? convs.get(confirmConvId) : undefined;
      const label = conv ? `${conv.customTitle || conv.turns[0]?.prompt.slice(0, 40) || ''} · ${ENGINE_LABELS[conv.engine as keyof typeof ENGINE_LABELS] ?? conv.engine}` : '';
      ctxEl.textContent = label;
      ctxEl.hidden = !label;
    }
  }
  const modalEl = document.getElementById('modal')!;
  modalEl.classList.add('show');
  confirmFocusRestore = trapFocus(modalEl);
}
// scope:once = 只执行这一次;session_prefix / always_prefix = 同时把前缀记入会话级 / 用户级白名单
async function closeConfirm(approved: boolean, scope: import('../shared/types').ConfirmScope = 'once') {
  if (currentConfirm) api.confirmResponse(currentConfirm, approved, approved ? scope : 'once');
  currentConfirm = null;
  document.getElementById('modal')!.classList.remove('show');
  if (confirmFocusRestore) { confirmFocusRestore(); confirmFocusRestore = null; }
  if (!approved) confirmConvId = null;
  else confirmConvId = null;
}

// ---------- 远程 Agent 状态条 ----------
// 当远程机器通过 MCP 调用本机 run_agent 时,在底部显示浮动状态条。
// 远程机立即看到"有一个 Agent 被调起来了""在干什么""完成了/出错了"。
let remoteBannerEl: HTMLDivElement | null = null;
let remoteBannerTimer: ReturnType<typeof setTimeout> | null = null;

function ensureRemoteBanner(): void {
  if (remoteBannerEl) return;
  remoteBannerEl = document.createElement('div');
  remoteBannerEl.id = 'remote-agent-banner';
  remoteBannerEl.innerHTML = `
    <span class="ra-icon" style="display:inline-flex;flex-shrink:0"></span>
    <span class="ra-text" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
    <span class="ra-detail" style="font-size:11px;opacity:0.6;margin-left:8px;flex-shrink:0;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
  `;
  remoteBannerEl.style.cssText = `
    position: fixed; bottom: 16px; right: 16px; z-index: 9999;
    max-width: 480px; padding: 14px 18px; border-radius: 14px;
    background: var(--bg-card, #1e1e2e); color: var(--text-primary, #cdd6f4);
    border: 1.5px solid var(--accent, #e8b339);
    box-shadow: 0 8px 32px rgba(0,0,0,0.4);
    font-size: 13px; line-height: 1.5; display: none; align-items: center; gap: 10px;
    transition: opacity 0.3s; backdrop-filter: blur(16px);
    opacity: 0;
  `;
  document.body.appendChild(remoteBannerEl);
  // 注入脉动动画 CSS(只注入一次)。
  if (!document.getElementById('remote-pulse-style')) {
    const style = document.createElement('style');
    style.id = 'remote-pulse-style';
    style.textContent = `
      @keyframes remote-pulse {
        0%, 100% { box-shadow: 0 8px 32px rgba(0,0,0,0.4), 0 0 0 0 rgba(232,179,57,0.4); }
        50% { box-shadow: 0 8px 32px rgba(0,0,0,0.4), 0 0 0 8px rgba(232,179,57,0); }
      }
    `;
    document.head.appendChild(style);
  }
}

function showRemoteAgentBanner(ev: import('../shared/types').RemoteAgentEvent): void {
  ensureRemoteBanner();
  if (!remoteBannerEl) return;

  const iconEl = remoteBannerEl.querySelector('.ra-icon') as HTMLSpanElement;
  const textEl = remoteBannerEl.querySelector('.ra-text') as HTMLSpanElement;
  const detailEl = remoteBannerEl.querySelector('.ra-detail') as HTMLSpanElement;
  let icon = sv.boltOutline;
  let text = '';
  let detail = '';
  let autoHide = false;
  let pulse = false; // 脉动动画 = 正在执行中

  switch (ev.type) {
    case 'start':
      icon = sv.plug;
      text = `远程 Agent 已启动`;
      detail = ev.prompt.slice(0, 100) + (ev.prompt.length > 100 ? '…' : '');
      pulse = true;
      break;
    case 'tool':
      icon = sv.wrench;
      text = `远程 Agent 正在工作`;
      detail = `工具: ${ev.name}`;
      pulse = true;
      break;
    case 'token':
      return; // 太频繁,不更新 banner
    case 'status':
      icon = sv.clipboard;
      text = ev.text;
      pulse = true;
      break;
    case 'cost':
      icon = sv.chart;
      text = `远程 Agent 产生费用`;
      detail = `$${ev.usd.toFixed(4)} / ${ev.tokens} tokens`;
      pulse = true;
      break;
    case 'done':
      icon = sv.checkCircle;
      text = `远程 Agent 已完成`;
      detail = ev.summary.slice(0, 120) + (ev.summary.length > 120 ? '…' : '');
      autoHide = true;
      break;
    case 'error':
      icon = sv.xCircle;
      text = `远程 Agent 出错`;
      detail = ev.message;
      autoHide = true;
      break;
  }

  iconEl.innerHTML = icon;
  textEl.textContent = text;
  detailEl.textContent = detail;
  remoteBannerEl.style.display = 'flex';
  void remoteBannerEl.offsetHeight; // force reflow for transition
  remoteBannerEl.style.opacity = '1';
  remoteBannerEl.style.animation = pulse ? 'remote-pulse 2s ease-in-out infinite' : 'none';

  if (remoteBannerTimer) {
    clearTimeout(remoteBannerTimer);
    remoteBannerTimer = null;
  }
  if (autoHide) {
    remoteBannerTimer = setTimeout(() => {
      if (!remoteBannerEl) return;
      remoteBannerEl.style.opacity = '0';
      remoteBannerEl.style.animation = 'none';
      setTimeout(() => { if (remoteBannerEl) remoteBannerEl.style.display = 'none'; }, 300);
    }, 8000);
  }
}

// ---------- wiring ----------
function wireUi() {
  document.getElementById('btn-new')!.onclick = async () => {
    const conv = await api.newConversation();
    selectedId = conv.id;
    showChat();
    renderSidebar();
    renderMain();
    document.getElementById('composer')!.focus();
  };
  document.getElementById('btn-settings')!.onclick = () => {
    if (document.getElementById('settings-view')!.classList.contains('active')) showChat();
    else showSettings();
  };

  // ── 侧边栏折叠/展开 / Sidebar collapse toggle ──
  // 折叠时隐藏品牌/搜索/列表/底栏文字;头部/底部的图标按钮仍然可见,
  // 通过 CSS 改 `.collapsed` 类的样式来调整布局(垂直居中、wrap)。
  const applySidebarCollapsed = () => {
    document.getElementById('sidebar')!.classList.toggle('collapsed', sidebarCollapsed);
    localStorage.setItem('sb-collapsed', sidebarCollapsed ? '1' : '0');
  };

  document.getElementById('btn-collapse-sidebar')!.onclick = () => {
    sidebarCollapsed = true;
    applySidebarCollapsed();
  };
  document.getElementById('rail-expand')!.onclick = () => {
    sidebarCollapsed = false;
    applySidebarCollapsed();
  };
  // 折叠态图标栏的快捷按钮 / Rail icon shortcuts
  document.getElementById('rail-new')!.onclick = () => document.getElementById('btn-new')!.click();
  document.getElementById('rail-wb')!.onclick = () => document.getElementById('btn-wb')!.click();
  document.getElementById('rail-settings')!.onclick = () => document.getElementById('btn-settings')!.click();
  // 初始化折叠状态 / Apply persisted collapsed state on load
  applySidebarCollapsed();

  // ── 侧栏拖拽调宽 / Sidebar drag-to-resize ──
  // 夹在 sidebar 与 main 之间的 3px 热区;宽度记 localStorage('sb-width'),
  // 上下限 200/420(过窄内容溢出、过宽挤压聊天区)。折叠态不响应。
  const sbResizer = document.getElementById('sb-resizer')!;
  const SIDEBAR_MIN = 200, SIDEBAR_MAX = 420;
  const applySidebarWidth = (w: number) => {
    document.getElementById('sidebar')!.style.width = `${w}px`;
  };
  // 恢复持久化宽度(越界回 256)
  const savedW = parseInt(localStorage.getItem('sb-width') || '', 10);
  if (!Number.isNaN(savedW) && savedW >= SIDEBAR_MIN && savedW <= SIDEBAR_MAX) applySidebarWidth(savedW);
  sbResizer.addEventListener('pointerdown', (e) => {
    if (sidebarCollapsed) return;
    e.preventDefault();
    sbResizer.setPointerCapture(e.pointerId);
    sbResizer.classList.add('dragging');
    document.body.classList.add('resizing');
    const startX = e.clientX;
    const startW = document.getElementById('sidebar')!.getBoundingClientRect().width;
    const onMove = (ev: PointerEvent) => {
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(startW + ev.clientX - startX)));
      applySidebarWidth(w);
    };
    const onUp = (ev: PointerEvent) => {
      sbResizer.releasePointerCapture(e.pointerId);
      sbResizer.removeEventListener('pointermove', onMove);
      sbResizer.removeEventListener('pointerup', onUp);
      sbResizer.removeEventListener('pointercancel', onUp);
      sbResizer.classList.remove('dragging');
      document.body.classList.remove('resizing');
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(startW + ev.clientX - startX)));
      localStorage.setItem('sb-width', String(w));
    };
    sbResizer.addEventListener('pointermove', onMove);
    sbResizer.addEventListener('pointerup', onUp);
    sbResizer.addEventListener('pointercancel', onUp);
  });

// 收起 ⋯ 更多菜单 (Launchpad 风格浮层)
// Close the ⋯ more panel (Launchpad-style overlay)
function closeMoreMenu() {
  document.getElementById('sb-more-menu')?.classList.remove('open');
  document.getElementById('sb-more-overlay')?.classList.remove('open');
}
  document.getElementById('btn-wb')!.onclick = () => {
    if (document.getElementById('workbench-view')!.classList.contains('active')) showChat();
    else showWorkbench();
  };
  // 侧栏底部按钮:grouped ↔ flat 切换。图标和 title 跟随当前模式(显示「下一个会变成的」)。
  document.getElementById('sb-mode-toggle')!.onclick = () => {
    sidebarMode = sidebarMode === 'grouped' ? 'flat' : 'grouped';
    localStorage.setItem('sb-mode', sidebarMode);
    syncSidebarModeBtn();
    renderSidebar();
  };
  // 搜索框:实时过滤会话列表 / Search filter for sidebar
  const searchInput = document.getElementById('sb-search-input') as HTMLInputElement;
  const searchClear = document.getElementById('sb-search-clear')!;
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value.trim();
    searchClear.hidden = !searchQuery;
    renderSidebar();
  });
  searchClear.onclick = () => {
    searchInput.value = '';
    searchQuery = '';
    searchClear.hidden = true;
    renderSidebar();
    searchInput.focus();
  };
  // 命中区修复:X 按钮只有 ~16px,mousedown/mouseup 之间鼠标微抖就会一次落 input 一次落按钮,
  // click 不触发 → 表现为「点好几次才生效」。mousedown 阻默认后 input 不抢焦点,click 必达。
  searchClear.addEventListener('mousedown', (e) => e.preventDefault());
  // ⚡ 运行中筛选:点击切换 runningOnly,只显示 running 状态的会话。
  document.getElementById('sb-running-filter')!.onclick = () => {
    runningOnly = !runningOnly;
    renderSidebar();
  };
  // 🕐 按最近活动排序:点击切换 sortByRecent,按 updatedAt 倒序排列。状态持久化。
  const sortBtn = document.getElementById('sb-sort-toggle')!;
  sortBtn.classList.toggle('active', sortByRecent);
  sortBtn.onclick = () => {
    sortByRecent = !sortByRecent;
    localStorage.setItem('sb-sort-recent', sortByRecent ? '1' : '0');
    sortBtn.classList.toggle('active', sortByRecent);
    renderSidebar();
  };
  // ── 主题切换(并入 ⋯ 更多菜单「外观」分区,2026-11-06)──
  // moreMenuOpenHook 声明在使用点之前(TDZ),openMoreMenu 定义处(下方)消费。
  let moreMenuOpenHook: (() => void) | null = null;
  let themeCurObserver: MutationObserver | null = null;
  // 修前:foot 独立调色板按钮 + 向上弹出的 theme-popup,8 钮挤爆底栏。
  // 现在:主题九宫格常驻 ⋯ 菜单末分区,点色板即切换 + 持久化;激活项高亮在菜单
  // 每次打开时同步(openMoreMenu 内调 syncActiveTheme)。
  // Theme picker now lives in the ⋯ menu's "Appearance" section; clicking a swatch
  // applies + persists immediately. Active state syncs each time the menu opens.
  const themeMenu = document.getElementById('sb-more-menu');
  const themeItems = themeMenu?.querySelectorAll<HTMLElement>('.sb-theme-item');
  if (themeMenu && themeItems?.length) {
    // 标记当前激活的主题项。
    const syncActiveTheme = () => {
      const cur = document.documentElement.dataset.themeSetting || document.documentElement.dataset.theme || 'tahoe';
      themeItems.forEach(el => {
        el.classList.toggle('active', el.dataset.theme === cur);
      });
      // summary 右侧显示当前主题名(折叠态一眼可见,不必展开九宫格)。
      // observe <html> 的 data-theme* 变化:覆盖菜单/设置页/系统 auto 切换全部路径。
      const curEl = document.getElementById('sb-theme-cur');
      if (curEl && !themeCurObserver) {
        const syncCur = () => {
          const cur = document.documentElement.dataset.themeSetting || document.documentElement.dataset.theme || 'tahoe';
          const label = tr(`settings.theme.${cur}`);
          curEl.textContent = label && !label.startsWith('settings.theme.') ? label : cur;
        };
        themeCurObserver = new MutationObserver(syncCur);
        themeCurObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-setting'] });
        syncCur();
      }
    };
    // 选中某个主题 → 立即应用 + 保存。
    themeItems.forEach(el => {
      el.onclick = async () => {
        const theme = el.dataset.theme as AppSettings['theme'];
        applyTheme(theme);
        syncActiveTheme();
        // 持久化到 settings.json / persist to settings.json
        const s = await api.getSettings();
        if (s.theme !== theme) {
          s.theme = theme;
          await api.saveSettings(s);
        }
      };
    });
    // 菜单打开时同步激活态:openMoreMenu 是函数声明(后续块)不能重赋值,
    // 用模块级钩子变量,真正 openMoreMenu 每次执行时调用。
    moreMenuOpenHook = syncActiveTheme;
  }

  // 低频按钮收纳进 ⋯ 下拉菜单(图表/文件/Arena/记忆/快照)
  document.getElementById('m-dashboard')!.onclick = () => { closeMoreMenu(); void api.openDashboard(); };
  document.getElementById('m-files')!.onclick = () => { closeMoreMenu();
    const c = selectedId ? convs.get(selectedId)?.cwd : undefined;
    void api.openFiles(c);
  };
  document.getElementById('m-arena')!.onclick = () => { closeMoreMenu();
    const c = selectedId ? convs.get(selectedId)?.cwd : undefined;
    void api.openArena(c);
  };
  document.getElementById('m-memory')!.onclick = () => { closeMoreMenu(); void openMemoryPanel(); };
  document.getElementById('m-cron')!.onclick = () => { closeMoreMenu(); void openCronPanel(); };
  document.getElementById('m-snap')!.onclick = () => { closeMoreMenu(); void openSnapshotPanel(); };
  document.getElementById('m-pipeline')!.onclick = () => { closeMoreMenu(); showPipeline(); };
  document.getElementById('m-templates')!.onclick = () => { closeMoreMenu(); showTemplates(); };
  document.getElementById('m-town')!.onclick = () => { closeMoreMenu(); hideNexus(); showTown(); };
  document.getElementById('m-nexus')!.onclick = () => { closeMoreMenu(); showNexus(); };
  document.getElementById('m-cost')!.onclick = () => { closeMoreMenu(); showCost(); };
  document.getElementById('m-ctools')!.onclick = () => { closeMoreMenu(); showCTools(); };
  document.getElementById('m-timeline')!.onclick = () => { closeMoreMenu(); showTimeline(); };
  document.getElementById('m-mgraph')!.onclick = () => { closeMoreMenu(); void api.openMemoryGraph(); };

  // 减少透明度:全局关掉毛玻璃模糊(localStorage 持久化,重启保持)。
  // 玻璃只该出现在"浮在内容之上"的层;长时间盯屏或机器吃力时一键关掉更清爽。
  {
    const tpBtn = document.getElementById('m-transparency');
    if (tpBtn) {
      const applyTransparency = (on: boolean): void => {
        if (on) document.documentElement.dataset.transparency = 'reduced';
        else delete document.documentElement.dataset.transparency;
        tpBtn.setAttribute('aria-pressed', String(on));
      };
      applyTransparency(localStorage.getItem('reduce-transparency') === '1');
      tpBtn.onclick = () => {
        const on = document.documentElement.dataset.transparency !== 'reduced';
        try { localStorage.setItem('reduce-transparency', on ? '1' : '0'); } catch { /* quota */ }
        applyTransparency(on);
      };
    }
  }

  // 插件 Panel 入口(v2.1): 动态添加到 ⋯ 更多菜单底部
  // Plugin Panel entries (v2.1): dynamically appended to the ⋯ more menu
  void loadPluginPanels().then(() => { rebuildPluginPanelMenu(); });

  // 插件引擎下拉(v3): boot 即拉 pluginList,不等设置页打开 —— label 表 +
  // plugin:<name> 选项必须先于用户点下拉就位。与 renderPlugins 里的逻辑同源
  // (renderPlugins 开设置页时再刷一次,拿最新状态)。
  // Plugin engines (v3): fetch at boot so the dropdown is ready before first click.
  void api.pluginList().then((r) => {
    if (!r.ok || !r.items) return;
    const eps = r.items.filter((p) => p.engine && p.enabled && !p.engineError);
    setPluginEngineLabels(Object.fromEntries(eps.map((p) => [p.name, p.engine!.label ?? p.name])));
    pluginEngineIds = eps.map((p) => engineIdOf(p.name)).sort();
    syncEngineSelect(convs.get(selectedId ?? ''));
  });

  // ⋯ 更多菜单(Launchpad 风格浮层):点击切换 open,点遮罩收起
  // 关键:菜单 DOM 必须迁移到 <body> 下,否则 #sidebar 的 backdrop-filter
  // 会创建新的层叠上下文,导致 position:fixed 子元素被锁定在 sidebar 内部。
  // Key: the panel DOM must be reparented to <body>, otherwise #sidebar's
  // backdrop-filter creates a new stacking context that traps fixed children.
  const moreMenu = document.getElementById('sb-more-menu')!;
  const moreBtn = document.getElementById('btn-more')!;
  // 迁移到 body 顶层 — Reparent to body to escape sidebar stacking context
  document.body.appendChild(moreMenu);
  // 创建遮罩层 — Create a full-screen transparent overlay
  const moreOverlay = document.createElement('div');
  moreOverlay.className = 'sb-more-overlay';
  moreOverlay.id = 'sb-more-overlay';
  document.body.appendChild(moreOverlay);
  function openMoreMenu() { moreMenu.classList.add('open'); moreOverlay.classList.add('open'); moreMenuOpenHook?.(); }
  function closeMoreMenuPanel() { moreMenu.classList.remove('open'); moreOverlay.classList.remove('open'); moreMenuOpenHook = null; }
  moreBtn.onclick = (e) => { e.stopPropagation(); if (moreMenu.classList.contains('open')) closeMoreMenuPanel(); else openMoreMenu(); };
  moreOverlay.onclick = () => closeMoreMenuPanel();
  // Esc 键关闭
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMoreMenuPanel(); });

  // ── 侧栏右键上下文菜单 ──
  // 复制/重命名/删除等操作。菜单 DOM 同样迁移到 body 顶层(避开 sidebar stacking context)。
  ctxConvMenu = document.getElementById('ctx-conv-menu')!;
  ctxProjMenu = document.getElementById('ctx-proj-menu')!;
  document.body.appendChild(ctxConvMenu);
  document.body.appendChild(ctxProjMenu);

  // 会话菜单 action 处理 / Session menu action handlers
  ctxConvMenu.querySelectorAll<HTMLElement>('.ctx-item').forEach((btn) => {
    btn.onclick = async () => {
      const id = ctxTargetConvId;
      closeAllCtxMenus();
      if (!id) return;
      const c = convs.get(id);
      if (!c) return;
      switch (btn.dataset.act) {
        case 'select':
          if (selectedId !== id) {
            document.querySelectorAll('#conv-list li.active').forEach((el) => el.classList.remove('active'));
            selectedId = id;
            showChat();
            // 高亮目标行
            requestAnimationFrame(() => {
              document.querySelector(`#conv-list li[data-cid="${CSS.escape(id)}"]`)?.classList.add('active');
            });
          }
          break;
        case 'rename':
          await renameConv(id);
          break;
        case 'pin':
          await window.kinet.setPinned(id, !c.pinned);
          break;
        case 'ctx':
          await openCtxInspector(id);
          break;
        case 'copy-id':
          await copyText(id, btn);
          break;
        case 'copy-cwd':
          await copyText(c.cwd || '', btn);
          break;
        case 'copy-title':
          await copyText(c.customTitle || c.firstPrompt?.slice(0, 80) || c.turns[0]?.prompt?.slice(0, 80) || '', btn);
          break;
        case 'delete':
          await deleteConv(id);
          break;
      }
    };
  });

  // 项目菜单 action 处理 / Project menu action handlers
  ctxProjMenu.querySelectorAll<HTMLElement>('.ctx-item').forEach((btn) => {
    btn.onclick = async () => {
      const cwd = ctxTargetProjCwd;
      closeAllCtxMenus();
      switch (btn.dataset.act) {
        case 'new':
          if (cwd != null) await newTaskInProject(cwd);
          break;
        case 'copy-cwd':
          await copyText(cwd || '', btn);
          break;
        case 'collapse-all':
          // 把所有 cwd 都加进 collapsedProjects
          collapsedProjects.clear();
          for (const id of order) {
            const cc = convs.get(id);
            if (cc) collapsedProjects.add(cc.cwd || '');
          }
          saveCollapsedProjects();
          renderSidebar();
          break;
        case 'expand-all':
          collapsedProjects.clear();
          saveCollapsedProjects();
          renderSidebar();
          break;
      }
    };
  });

  // 全局事件:点别处 / Esc / 滚轮 关闭菜单
  document.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (!t?.closest('.ctx-menu')) closeAllCtxMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllCtxMenus();
  });
  // 滚轮/滚动时关闭菜单(避免菜单飘在错位位置);频道速览 tooltip 同理,滚走即收。
  document.addEventListener('scroll', closeAllCtxMenus, true);
  document.addEventListener('scroll', () => { if (convTipAnchor) hideConvTip(); }, true);

  // 聊天 tab:对话 / 文件 / Git / 规则 / 预览 / Team —— 非对话 tab 都在右侧停靠区展开,对话保留在左侧;
  // 再点当前 tab 或面板 ✕ 收起。文件面板首次点才懒挂载。
  document.getElementById('tab-chat')!.onclick = () => showTab('chat');
  document.getElementById('tab-files')!.onclick = () => toggleDockTab('files');
  document.getElementById('btn-files-close')!.onclick = () => toggleFilesDrawer(false);
  // 右侧停靠区左缘拖拽调宽,松手持久化(所有右侧面板共用同一宽度)
  const dockEl = document.getElementById('side-dock')!;
  document.getElementById('dock-resizer')!.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dockEl.getBoundingClientRect().width;
    const move = (ev: MouseEvent): void => { dockEl.style.width = dockWidthClamp(startW + (startX - ev.clientX)) + 'px'; };
    const up = (): void => {
      localStorage.setItem('cfp-width', String(Math.round(dockEl.getBoundingClientRect().width)));
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  window.addEventListener('resize', () => {
    if (!dockEl.hidden) dockEl.style.width = dockWidthClamp(dockEl.getBoundingClientRect().width) + 'px';
  });
  document.getElementById('tab-git')!.onclick = () => toggleDockTab('git');
  document.getElementById('btn-git-close')!.onclick = () => showTab('chat');
  // 右侧文件抽屉(聊天流点文件 chip 展开)/ right-side file drawer for chat file chips
  fileDrawer = mountFileDrawer(document.getElementById('file-drawer-host')!, tr);
  document.getElementById('btn-git-refresh')!.onclick = () => {
    const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
    if (cwd) void refreshGit(cwd);
  };
  // git 操作快捷按钮 / git action shortcut buttons
  document.getElementById('gh-stage-all')!.onclick = () => void doGitAction('stageAll');
  document.getElementById('gh-unstage-all')!.onclick = () => void doGitAction('unstageAll');
  document.getElementById('gh-commit')!.onclick = () => showCommitDialog();
  document.getElementById('gh-pull')!.onclick = () => void doGitAction('pull');
  document.getElementById('gh-push')!.onclick = () => void doGitAction('push');
  document.getElementById('gh-fetch')!.onclick = () => void doGitAction('fetch');
  document.getElementById('gh-stash')!.onclick = () => void doGitAction('stash');
  document.getElementById('gh-stash-pop')!.onclick = () => void doGitAction('stashPop');
  document.getElementById('gh-discard')!.onclick = () => void doGitAction('discard');
  document.getElementById('tab-rules')!.onclick = () => toggleDockTab('rules');
  document.getElementById('btn-rules-close')!.onclick = () => showTab('chat');
  // ── Team tab ──
  document.getElementById('tab-team')!.onclick = () => toggleDockTab('team');
  document.getElementById('btn-team-close')!.onclick = () => showTab('chat');
  document.getElementById('btn-team-refresh')!.onclick = () => void refreshTeamPane();
  document.getElementById('btn-team-new')!.onclick = () => showTeamCreateDialog();
  // ── Artifact 预览 tab + 控制按钮 ──
  document.getElementById('tab-preview')!.onclick = () => {
    if (activeTab === 'preview') { showTab('chat'); artifactAutoSwitch = true; }
    else openPreviewPane();
  };
  document.getElementById('btn-preview-refresh')!.onclick = () => {
    // 不是重放旧 blob:从最新 turns 重扫 artifact 流水线(尾 turn 流式缓存会在此刷新),
    // 有版本 → 看最新;一个都没有 → 清空进空态(避免幽灵预览残留)。
    const conv = selectedId ? convs.get(selectedId) : undefined;
    if (conv) {
      const list = collectArtifacts(conv);
      if (list.length) {
        artifactViewIdx = -1; // 刷新语义 = 回到最新版本
        // 刷新 = 强制重载:先清 blobUrl 标记,绕过 updatePreview 的同内容短路
        // (内容没变也要真的重载一次,iframe 内部卡死时靠它救活)
        const f = document.getElementById('preview-iframe') as HTMLIFrameElement | null;
        if (f?.dataset.blobUrl) { URL.revokeObjectURL(f.dataset.blobUrl); delete f.dataset.blobUrl; }
        updatePreview(list[list.length - 1].html);
        renderArtifactVersions(conv);
        return;
      }
    }
    currentArtifactHtml = null;
    showPreviewEmpty();
  };
  document.getElementById('btn-preview-open')!.onclick = () => {
    // 把 artifact HTML 写到临时文件,用系统浏览器打开
    if (currentArtifactHtml) {
      const blob = new Blob([currentArtifactHtml], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  };
  document.getElementById('btn-preview-close')!.onclick = () => {
    showTab('chat');
    artifactAutoSwitch = true;
  };
  document.getElementById('btn-rules-save')!.onclick = () => void saveRules();
  document.getElementById('btn-rules-reload')!.onclick = () => {
    if (rulesCwd) void loadRules(rulesCwd);
  };
  document.getElementById('btn-rules-gen')!.onclick = () => openRuleGenerator();
  document.getElementById('btn-clear')!.onclick = async () => {
    // v3.6.3:清空历史不可恢复 → 必须确认(修前一键直清)
    const conv = convs.get(selectedId ?? '');
    if (!conv) return;
    const name = conv.customTitle || conv.firstPrompt?.slice(0, 40) || conv.turns[0]?.prompt?.slice(0, 40) || '';
    const ok = await showConfirmDialog(tr('prompt.clearTitle'), tr('prompt.clearBody', { name }), { okLabel: tr('prompt.clearOk') });
    if (ok) api.clearConversation(conv.id);
  };
  // 上下文模式切换:standard(默认省 token) / hifi(不截断+大预算)。以后可扩展更多模式。
  const ctxSel = document.getElementById('ctx-mode-select') as HTMLSelectElement;
  ctxSel.innerHTML = CONTEXT_MODES.map((m) => `<option value="${m}">${esc(tr('ctxMode.' + m))}</option>`).join('');
  ctxSel.onchange = () => {
    if (!selectedId) return;
    void api.setContextMode(selectedId, ctxSel.value as ContextMode);
    ctxSel.classList.toggle('hifi', ctxSel.value === 'hifi');
  };
  // 替身画像 toggle:点击切换会话级 persona 注入。
  const personaBtn = document.getElementById('btn-persona');
  if (personaBtn) {
    personaBtn.onclick = () => {
      if (!selectedId) return;
      const conv = convs.get(selectedId);
      const newEnabled = !(conv?.personaEnabled !== false);
      void api.setPersonaEnabled(selectedId, newEnabled);
      personaBtn.classList.toggle('active', newEnabled);
      const cmp = document.getElementById('cm-persona');
      if (cmp) cmp.classList.toggle('active', newEnabled);
    };
  }
  // 跨项目记忆 toggle:true = 全局检索(默认关,只看本会话)。
  const xpmemBtn = document.getElementById('cm-xpmem');
  if (xpmemBtn) {
    xpmemBtn.onclick = () => {
      if (!selectedId) return;
      const conv = convs.get(selectedId);
      const newEnabled = !(conv?.crossProjectMemory === true);
      void api.setCrossProjectMemory(selectedId, newEnabled);
      xpmemBtn.classList.toggle('active', newEnabled);
    };
  }
  // Ralph 循环 toggle:true = DirectV5 会话走 Ralph 自迭代拓扑(默认关)。
  const ralphBtn = document.getElementById('cm-ralph');
  if (ralphBtn) {
    ralphBtn.onclick = () => {
      if (!selectedId) return;
      const conv = convs.get(selectedId);
      const newEnabled = !(conv?.loopRalph === true);
      void api.setLoopRalph(selectedId, newEnabled);
      ralphBtn.classList.toggle('active', newEnabled);
    };
  }
  // 清除目标:发送 /goal(无参数)清除
  document.getElementById('btn-goal-clear')!.onclick = () => { const id = selectedId; if (id) void api.clearGoal(id); };
  document.getElementById('btn-del')!.onclick = () => selectedId && void deleteConv(selectedId);
  document.getElementById('btn-ctx-inspector')!.onclick = () => selectedId && void openCtxInspector(selectedId);
  document.getElementById('ctx-insp-close')!.onclick = closeCtxInspector;
  document.getElementById('ctx-insp-cancel')!.onclick = closeCtxInspector;
  document.getElementById('ctx-insp-save')!.onclick = () => void saveCtxInspector();
  document.getElementById('ctx-insp-add')!.onclick = () => addCtxMsg();
  // 上下文满劝导 banner:+ 新对话 / × 关闭(关 = 本次会话不再弹,ctxAdvised 已置 true)
  document.getElementById('ctx-banner-new')!.onclick = () => document.getElementById('btn-clear')?.click();
  document.getElementById('ctx-banner-close')!.onclick = () => { const b = document.getElementById('ctx-banner'); if (b) b.hidden = true; };
  document.getElementById('btn-send')!.onclick = () => void send();
  // ── 聊天内容事件委托(单监听器;流式稳定前缀持续重建 DOM,委托天然免疫)──
  // .code-copy → 复制所在代码块;.file-ref → 右侧文件抽屉打开
  document.getElementById('turns')!.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const copyBtn = t.closest('.code-copy') as HTMLElement | null;
    if (copyBtn) {
      const code = copyBtn.closest('.code-block')?.querySelector('code');
      copyText(code?.textContent ?? '', copyBtn);
      return;
    }
    const ref = t.closest('.file-ref') as HTMLElement | null;
    if (ref?.dataset.path) {
      e.preventDefault();
      // Shift+单击 → 跳过抽屉,直接用系统默认程序/编辑器打开
      if (e.shiftKey) {
        void openPathExternal(ref.dataset.path);
        return;
      }
      void fileDrawer?.open(ref.dataset.path);
    }
  });
  // file-ref Shift+单击:相对路径按当前会话 cwd 补全,逐段编码转 file:// 交给系统默认程序。
function openPathExternal(path: string): void {
  const abs = /^[A-Za-z]:[\\/]|^\//.test(path)
    ? path
    : (selectedId ? convs.get(selectedId)?.cwd ?? '' : '') +(/[\\/]$/.test(selectedId ? convs.get(selectedId)?.cwd ?? '' : '') ? '' : '/') + path;
  const url = 'file:///' + abs.split(/[\\/]/).map(encodeURIComponent).join('/');
  void api.shellOpen(url);
}

// ── 会话内搜索条 ──
  const chatSearchInputEl = document.getElementById('chat-search-input') as HTMLInputElement;
  chatSearchInputEl.addEventListener('input', () => chatSearchInput());
  chatSearchInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); chatSearchNext(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { e.preventDefault(); chatSearchClose(); (document.getElementById('composer') as HTMLTextAreaElement).focus(); }
  });
  document.getElementById('chat-search-prev')!.onclick = () => chatSearchNext(-1);
  document.getElementById('chat-search-next')!.onclick = () => chatSearchNext(1);
  document.getElementById('chat-search-close')!.onclick = () => { chatSearchClose(); (document.getElementById('composer') as HTMLTextAreaElement).focus(); };
  // ── 命令面板 ──
  const paletteInput = document.getElementById('palette-input') as HTMLInputElement;
  paletteInput.addEventListener('input', () => { paletteSel = 0; renderPaletteList(paletteInput.value); });
  paletteInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); paletteMove(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); paletteMove(-1); }
    else if (e.key === 'Home') { e.preventDefault(); paletteJump('home'); }
    else if (e.key === 'End') { e.preventDefault(); paletteJump('end'); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const act = paletteFiltered[paletteSel];
      if (act) { paletteRecord(act.label); closePalette(); act.run(); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  });
  paletteEl().addEventListener('mousedown', (e) => { if (e.target === paletteEl()) closePalette(); });
  // ── 频道速跳面板(⌘P)──
  const jumpInput = document.getElementById('jump-input') as HTMLInputElement;
  jumpInput.addEventListener('input', () => { jumpSel = 0; onJumpInput(); });
  jumpInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); jumpMove(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); jumpMove(-1); }
    else if (e.key === 'Home') { e.preventDefault(); jumpJump('home'); }
    else if (e.key === 'End') { e.preventDefault(); jumpJump('end'); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const it = jumpFiltered[jumpSel];
      if (it) void jumpGo(it);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeJump();
    }
  });
  jumpEl().addEventListener('mousedown', (e) => { if (e.target === jumpEl()) closeJump(); });
  document.getElementById('modal-ok')!.onclick = () => closeConfirm(true);
  document.getElementById('modal-cancel')!.onclick = () => closeConfirm(false);
  // 项目背景编辑器(workbench 卡片「背景」按钮触发)。
  document.getElementById('cm-cancel')!.onclick = () => closeContextModal();
  document.getElementById('cm-save')!.onclick = () => void saveContext();

  // 长期记忆面板(🧠)。
  document.getElementById('mm-close')!.onclick = () => closeMemoryPanel();
  document.getElementById('mm-scope-this')!.onclick = async () => {
    mmScope = 'this'; mmPage = 0;
    await renderMemoryList();
  };
  document.getElementById('mm-scope-all')!.onclick = async () => {
    mmScope = 'all'; mmPage = 0;
    await renderMemoryList();
  };
  document.getElementById('mm-view-facts')!.onclick = async () => {
    mmView = 'facts'; mmPage = 0;
    await renderMemoryList();
  };
  document.getElementById('mm-view-graph')!.onclick = async () => {
    mmView = 'graph';
    await renderMemoryList();
  };
  document.getElementById('mm-view-blocks')!.onclick = async () => {
    mmView = 'blocks';
    await renderMemoryList();
  };
  document.getElementById('mm-filter')!.addEventListener('input', (e) => {
    memFilter = (e.target as HTMLInputElement).value.trim();
    mmPage = 0;
    if (mmView === 'facts') void renderMemoryList();
  });

  // 快照面板(⏪)。
  document.getElementById('snap-close')!.onclick = () => closeSnapshotPanel();
  document.getElementById('snap-scope-this')!.onclick = async () => {
    snapScope = 'this';
    await renderSnapshotList();
  };
  document.getElementById('snap-scope-all')!.onclick = async () => {
    snapScope = 'all';
    await renderSnapshotList();
  };

  // 上下文考古面板(🔬)。
  document.getElementById('m-events')!.onclick = () => { closeMoreMenu(); void openEventsPanel(); };
  document.getElementById('ev-close')!.onclick = () => document.getElementById('events-modal')!.classList.remove('show');

  // 全局:Escape 关 modal + 点 backdrop 关 modal(三个 modal 都安全,等同 cancel)。
  document.addEventListener('keydown', (e) => {
    // 全局搜索快捷键 Ctrl+Shift+F / Cmd+Shift+F
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'F') {
      e.preventDefault();
      openSearch();
      return;
    }
    if (e.key !== 'Escape') return;
    if (!document.getElementById('search-overlay')!.classList.contains('js-hidden')) { closeSearch(); return; }
    if (document.getElementById('modal')!.classList.contains('show')) closeConfirm(false);
    else if (document.getElementById('confirm-modal')!.classList.contains('show')) dismissConfirmDialog();
    else if (document.getElementById('prompt-modal')!.classList.contains('show')) dismissPrompt();
    else if (document.getElementById('context-modal')!.classList.contains('show')) closeContextModal();
    else if (document.getElementById('skill-editor-modal')!.classList.contains('show')) closeSkillEditor();
    else if (document.getElementById('profile-editor-modal')!.classList.contains('show')) closeProfileModal();
    else if (document.getElementById('ctx-inspector-modal')!.classList.contains('show')) closeCtxInspector();
  });
  for (const id of ['modal', 'confirm-modal', 'prompt-modal', 'context-modal', 'skill-editor-modal', 'profile-editor-modal', 'ctx-inspector-modal']) {
    document.getElementById(id)!.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        if (id === 'modal') closeConfirm(false);
        else if (id === 'confirm-modal') dismissConfirmDialog();
        else if (id === 'prompt-modal') dismissPrompt();
        else if (id === 'context-modal') closeContextModal();
        else if (id === 'skill-editor-modal') closeSkillEditor();
        else if (id === 'profile-editor-modal') closeProfileModal();
        else if (id === 'ctx-inspector-modal') closeCtxInspector();
      }
    });
  }

  const cwd = document.getElementById('cwd-input') as HTMLInputElement;
  cwd.addEventListener('change', () => {
    if (selectedId) api.setCwd(selectedId, cwd.value.trim());
  });
  document.getElementById('btn-cwd')!.onclick = async () => {
    if (!selectedId) return;
    const dir = await api.pickDirectory();
    if (dir) {
      api.setCwd(selectedId, dir);
      cwd.value = dir;
    }
  };

  const model = document.getElementById('model-input') as HTMLInputElement;
  model.addEventListener('change', () => {
    if (selectedId) api.setModel(selectedId, model.value.trim());
  });

  // 子 Agent 模型(composer-bar)— change 时保存到会话
  const subModelInput = document.getElementById('submodel-input') as HTMLInputElement | null;
  if (subModelInput) {
    subModelInput.addEventListener('change', () => {
      if (selectedId) api.setSubModel(selectedId, subModelInput.value.trim());
    });
  }

  // 余额查询(composer-bar)— 查当前会话所用配置档(无则全局),结果弹气泡展示。
  // 走同一个 get-balance IPC;显示逻辑与设置页 s-balance 一致,但独立 formatResetTime 由下方共用。
  const balBtn = document.getElementById('btn-balance') as HTMLButtonElement | null;
  const balPop = document.getElementById('balance-pop') as HTMLDivElement | null;
  if (balBtn && balPop) {
    const closePop = (e: MouseEvent): void => {
      if (balPop.hidden) return;
      const t = e.target as Node;
      if (balPop.contains(t) || balBtn.contains(t)) return;
      balPop.hidden = true;
    };
    document.addEventListener('click', closePop);
    balBtn.addEventListener('click', async () => {
      if (!balPop.hidden) { balPop.hidden = true; return; } // 再点一次 = 收起
      balPop.hidden = false;
      balPop.innerHTML = `<span class="bp-dim">${esc(tr('balance.loading'))}</span>`;
      balBtn.classList.add('loading');
      try {
        // 查询账号跟随 composer 当前选中的配置档(实时读下拉,不等会话对象回写):
        // 下拉可见且选中了某档 = 查该档账号;未选/无配置档 = null → 全局默认账号。
        const psel = document.getElementById('profile-select') as HTMLSelectElement | null;
        const pid = (psel && psel.style.display !== 'none' && psel.value) ? psel.value : null;
        const r = await api.getBalance(pid);
        if (r.ok && r.codingPlan) {
          const parts: string[] = [];
          if (r.level) parts.push(`📦 ${r.level}`);
          if (r.tiers && r.tiers.length > 0) {
            for (const t of r.tiers) {
              const label = t.window === '5h' ? tr('settings.balance.window5h') : tr('settings.balance.week');
              const resetStr = t.reset ? ` ${formatResetTime(t.reset)}` : '';
              parts.push(`${label}: ${t.pct.toFixed(1)}%${resetStr}`);
            }
          } else {
            parts.push(tr('settings.balance.noData'));
          }
          balPop.innerHTML = esc(parts.join('\n'));
        } else if (r.ok) {
          balPop.innerHTML = esc(tr('settings.balance.result', { balance: r.balance ?? '-', left: r.left ?? '-', gift: r.gift ?? '-' }));
        } else if (r.webUrl) {
          // 该 provider 不开放 API 余额查询(典型:MiniMax 普通 API key → token_type_mismatch),
          // 给个去网页控制台的链接,总比干瞪眼强。
          const link = esc(r.webUrl);
          balPop.innerHTML = `<span class="bp-err">${esc(r.message || tr('balance.fail'))}<br><a href="${link}" target="_blank" rel="noopener" class="bp-link">${esc(tr('balance.openConsole'))}</a></span>`;
        } else {
          balPop.innerHTML = `<span class="bp-err">${esc(r.message || tr('balance.fail'))}</span>`;
        }
      } catch (e) {
        balPop.innerHTML = `<span class="bp-err">${esc(tr('balance.fail'))}: ${esc((e as Error).message)}</span>`;
      } finally {
        balBtn.classList.remove('loading');
      }
    });
  }

  // 配置档下拉:切换时调用 setConvProfile,DirectEngine 运行时读取该 profile 的完整配置
  const profileSel = document.getElementById('profile-select') as HTMLSelectElement;
  profileSel.addEventListener('change', () => {
    if (!selectedId) return;
    const pid = profileSel.value || null;
    api.setConvProfile(selectedId, pid);
    // 更新 model-input 显示名
    if (pid) {
      const opt = profileSel.querySelector(`option[value="${pid}"]`);
      if (opt && document.activeElement !== model) model.value = opt.textContent || '';
    }
  });

  const eng = document.getElementById('engine-select') as HTMLSelectElement;
  eng.addEventListener('change', () => {
    if (!selectedId) return;
    closeSlash();
    const conv = convs.get(selectedId);
    const next = eng.value as EngineKind;
    // Switching wipes cross-engine context (Direct history + the CLI session id used for --resume).
    // Only confirm when there's actually something to lose.
    const hasContext = !!(conv && (conv.directHistory.length || conv.engineSessionId || conv.turns.length));
    if (next !== conv?.engine && hasContext && !confirm(tr('engine.switchConfirm'))) {
      syncEngineSelect(conv); // revert the dropdown
      return;
    }
    api.setEngine(selectedId, next);
    syncHeadPills();
  });
  initHeadPills();
  // ⚙ 高级小面板:点击 = 固定展开(aria-expanded),Esc / 点外部收起;hover 展开由纯 CSS 负责
  {
    const btn = document.getElementById('btn-adv');
    const group = document.getElementById('adv-group');
    if (btn && group) {
      const setPinned = (on: boolean) => btn.setAttribute('aria-expanded', on ? 'true' : 'false');
      btn.addEventListener('click', () => setPinned(btn.getAttribute('aria-expanded') !== 'true'));
      document.addEventListener('pointerdown', (e) => { if (!group.contains(e.target as Node)) setPinned(false); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && btn.getAttribute('aria-expanded') === 'true') { setPinned(false); (btn as HTMLElement).focus(); } });
    }
  }

  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  // IME composition 状态跟踪 —— e.isComposing 在某些中文输入法(微软拼音/搜狗)上可能卡 true,
  // 导致 Enter 永远被吞。用 compositionstart/end 手动跟踪作为 fallback。
  // Track IME state manually — e.isComposing can get stuck on some Windows IMEs.
  let composing = false;
  // compositionend 之后极短时间内可能还有一个 Enter(语音输入法确认/某些 IME 的行为),
  // 用时间戳标记,防止这个"确认 Enter"被误当成发送。
  // Some IMEs fire Enter immediately after compositionend (voice input confirmation).
  let composeEndedAt = 0;
  composer.addEventListener('compositionstart', () => { composing = true; });
  composer.addEventListener('compositionend', () => {
    composing = false;
    composeEndedAt = Date.now();
  });
  // 焦点被抢(webview tab 切换 / quick panel / 托盘通知)会硬中断 composition 且不派发
  // compositionend → composing 永久卡 true,之后所有 Enter 被吞(体感:输入法切不回来)。
  // blur 时 composition 必然已中断 → 强制复位。
  // Focus steal (webview tab / quick panel / tray) hard-aborts the composition without
  // firing compositionend → composing sticks true forever and every Enter is swallowed.
  // A blur guarantees the composition is over → force reset.
  composer.addEventListener('blur', () => {
    composing = false;
    composeEndedAt = 0;
  });
  composer.addEventListener('keydown', (e) => {
    // IME 组合输入中(中文/日文等还没确认候选):按键交给输入法,避免 Enter 确认词被误当成发送。
    // 自愈优先:浏览器实时回报已退出 composition(keyCode 非 229 且 isComposing=false)
    // 但手动标记还卡着 → 说明手动标记过时(焦点竞争丢事件),当场纠正。
    // Self-heal first: if the browser reports composition is over (keyCode !== 229 &&
    // isComposing === false) while our manual flag is still set, the flag is stale
    // (focus race dropped events) — correct it on the spot.
    if (composing && !e.isComposing && e.keyCode !== 229) composing = false;
    if (composing || e.isComposing || e.keyCode === 229) return;
    // compositionend 后短时间内的 Enter 视为 IME 确认键,不发送。
    // 搜狗输入法:确认候选词的 Enter 在 compositionend 之后几毫秒内到达,100ms 足够区分。
    // 之前 300ms 太长,用户快速打完字紧接着按 Enter 发送会被误吞(需按两次)。
    // Enter within 100ms after compositionend = IME confirmation, not user send intent.
    if (e.key === 'Enter' && !e.shiftKey && Date.now() - composeEndedAt < 100) return;
    if (!slashMenu.hidden) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSlash(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveSlash(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickSlash(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeSlash(); return; }
    }
    // @ 文件补全菜单打开时:Enter/Tab 选中,↑↓ 移动,Esc 关闭(优先级高于发送)
    if (atMenu.open) {
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const it = atMenu.items[atMenu.sel];
        if (it) atInsert(it);
        return;
      }
      if (e.key === 'ArrowDown') { e.preventDefault(); atMove(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); atMove(-1); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeAtMenu(); return; }
    }
    // shell 习惯:composer 为空时 ↑ 调出上一条发送过的输入;回填态中 ↓ 往回走新的,穿到底恢复空。
    // Shell habit: ↑ in an empty composer recalls the last sent input; ↓ walks back toward
    // newer entries while recalling, and past the newest restores the empty composer.
    // 手打态且非空时不劫持 ↑(光标移动/多行编辑不受影响)。IME 与菜单已在上游 return。
    // Don't hijack ↑ while typing (non-empty composer) — normal caret movement is preserved.
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      if (e.key === 'ArrowUp' && !composer.value.trim() && sendHistory.length) {
        e.preventDefault();
        sendHistoryIdx = sendHistoryIdx === -1 ? sendHistory.length - 1 : Math.max(0, sendHistoryIdx - 1);
        composer.value = sendHistory[sendHistoryIdx];
        autosize(composer);
        // 光标落末尾(shell 一致),否则回填后 ↑ 的下一次按键行为反直觉
        composer.setSelectionRange(composer.value.length, composer.value.length);
        return;
      }
      if (e.key === 'ArrowDown' && sendHistoryIdx !== -1) {
        e.preventDefault();
        sendHistoryIdx++;
        if (sendHistoryIdx >= sendHistory.length) {
          sendHistoryIdx = -1;
          composer.value = '';
        } else {
          composer.value = sendHistory[sendHistoryIdx];
        }
        autosize(composer);
        composer.setSelectionRange(composer.value.length, composer.value.length);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // 消息排队(DSH 式):running 时 Enter → 入队(发送键仍保留停止语义),回合结束自动发出。
      // ⌘/Ctrl+Enter → 立即打断(Steer):不排队,注入运行中的任务,原地转向。
      const runConv = selectedId ? convs.get(selectedId) : undefined;
      const draft = composer.value.trim();
      const hasAttach = attachments.length > 0 || imageAttachments.length > 0;
      if (runConv?.status === 'running' && (draft || hasAttach)) {
        // 排队/转向统一走这里(2026-11-06:附件一起入队,不再残留 chip)。
        // 修前:running+附件时文字入队、附件 chip 留在输入区 —— 用户视角即
        // 「发送之后图片没有消失」,且下次发送会把旧图再带上。
        // 排队通道存文本 + 图片快照;flushQueue 发出时按主 send 同款协议组装。
        const imgs = imageAttachments.length ? [...imageAttachments] : undefined;
        const hasFiles = attachments.length > 0;
        clearComposerDraft(runConv.id); // 内存+localStorage 双清
        if (imgs || hasFiles) { attachments = []; imageAttachments = []; renderAttach(); }
        recordSendHistory(draft || (imgs?.[0]?.name ?? 'image')); // 纯图无字也记一条,↑ 可回填
        if ((e.metaKey || e.ctrlKey) && !imgs && !hasFiles) {
          // Steer(interrupt 通道只走纯文本):有附件时降级为排队,等回合结束原样发出。
          void steerNow(runConv.id, draft);
        } else {
          enqueueMessage(runConv.id, draft, imgs);
          uxToast.info(tr('queue.enqueued'));
        }
        return;
      }
      void send();
    }
    // Escape:运行中 = 停止任务(cancel,语义同 ⏹ 按钮);空闲/有草稿时 = 清空输入框。
    // 2026-12-16:此前「停止」只有右下角 13px 小图标,⌘Enter 又叫「打断」(实为注入不停止),
    // 用户把打断当取消 → 任务停不下来。Esc 停止是对标 Claude Code 的肌肉记忆。
    // Escape while running = stop the turn (same as the ⏹ button); idle = clear composer.
    // 2026-12-16b:harness 取证发现原条件带「无草稿/无附件」前置 —— 运行中打字时按 Esc
    // 不停任务反而清光草稿(破坏性误伤)。改为:running 时 Esc 一律停止,草稿保留
    // (send() 的 cancel 分支不动 composer,停完可改词重发);斜杠/@ 菜单打开时
    // Esc 仍先关菜单(上游分支已处理,层级正确)。
    if (e.key === 'Escape') {
      const runningConv = selectedId ? convs.get(selectedId) : undefined;
      if (runningConv?.status === 'running') {
        e.preventDefault();
        void send(); // send() 复用:running 分支内部就是 api.cancel + 按钮复位
        return;
      }
      if (slashMenu.hidden) {
        composer.value = '';
        autosize(composer);
        composer.focus();
      }
    }
  });
  composer.addEventListener('input', () => {
    autosize(composer);
    handleSlash(composer);
    if (atDebounce) clearTimeout(atDebounce);
    atDebounce = setTimeout(() => void handleAtMenu(), 150);
  });
  // 初始挂载时强制 autosize — 避免 placeholder 自动换行撑高空 textarea
  // Force autosize on mount — long placeholder text would otherwise inflate scrollHeight
  // (Chrome actually wraps placeholder across multiple lines and grows textarea height)
  autosize(composer);
  // 延迟关闭,给 mousedown 标签拦截留时间;用 slashHolding flag 可靠取消。
  composer.addEventListener('blur', () => {
    setTimeout(() => { if (!slashHolding) closeSlash(); if (!atHolding) closeAtMenu(); }, 150);
  });

  // 文件附件:📎 选 / 拖入多个
  const fileInput = document.getElementById('file-input') as HTMLInputElement;
  document.getElementById('btn-attach')!.onclick = () => fileInput.click();
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files ?? []);
    if (files.length) void addFiles(files);
    fileInput.value = ''; // 允许重复选同一文件
  });
  const dropZone = document.getElementById('input')!;
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag');
  });
  dropZone.addEventListener('dragleave', (e) => {
    if (!dropZone.contains(e.relatedTarget as Node | null)) dropZone.classList.remove('drag');
  });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag');
    // 检测文件夹(暂不支持递归读)→ 提示
    const items = e.dataTransfer?.items;
    let hasDir = false;
    if (items) {
      for (const it of Array.from(items)) {
        const ent = it.webkitGetAsEntry?.() as { isDirectory?: boolean } | null | undefined;
        if (ent?.isDirectory) { hasDir = true; break; }
      }
    }
    if (hasDir) uxToast.warn(tr('toast.dirAlert'));
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length) void addFiles(files);
  });

  // 🖼️ 粘贴图片(Ctrl+V):直接从剪贴板读图片 → base64 附件。
  composer.addEventListener('paste', (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const it of Array.from(items)) {
      if (it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) {
          e.preventDefault();
          void addFiles([f]);
        }
      }
    }
  });

  // 📷 区域截图:点按钮 → 全屏截图 → overlay 框选区域 → canvas 裁剪 → 附件。
  // 流程:先调 captureScreen 拿全屏,再让用户在 overlay 上拖拽选区,裁剪后得到区域截图。
  // hideSelf=true 走"隐藏截图":main 把本 app 窗口透明化(不最小化、不抢焦点)再截,截完自动恢复。
  const bindCapture = (btnId: string, hideSelf: boolean): void => {
    const captureBtn = document.getElementById(btnId) as HTMLButtonElement | null;
    if (!captureBtn) return;
    captureBtn.onclick = async () => {
      console.log('[capture] 按钮点击', btnId, 'hideSelf =', hideSelf);
      captureBtn.classList.add('loading');
      closeComposerMore(); // 已移入 more 菜单:触发后立即收起菜单
      try {
        // 步骤 1:拿全屏截图(main 进程 desktopCapturer 优先,回退 getDisplayMedia)
        let fullDataUrl: string | null = null;

        // 路径 1:desktopCapturer(main 进程)
        try {
          const r = await api.captureScreen(hideSelf);
          console.log('[capture] desktopCapturer result:', r.ok, r.error ?? '', 'dataUrl len:', r.dataUrl?.length ?? 0);
          if (r.ok && r.dataUrl && r.dataUrl.length > 1000) fullDataUrl = r.dataUrl;
          else if (!r.ok) console.warn('[capture] desktopCapturer returned error:', r.error);
        } catch (e) { console.warn('[capture] desktopCapturer exception:', e); /* 忽略,走回退 */ }

        // 路径 2:getDisplayMedia(renderer 端)
        if (!fullDataUrl) {
          try {
            const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 } as MediaTrackConstraints, audio: false });
            const track = stream.getVideoTracks()[0];
            const video = document.createElement('video');
            video.srcObject = stream;
            video.muted = true;
            const cleanupVideo = (): void => {
              track.stop();
              stream.getTracks().forEach((t) => t.stop());
              video.srcObject = null;
              video.remove();
            };
            try {
              await new Promise<void>((resolve, reject) => {
                video.onloadedmetadata = () => { video.play().then(() => resolve()).catch(reject); };
                setTimeout(() => reject(new Error('video timeout')), 3000);
              });
              await new Promise((r) => requestAnimationFrame(r));
              await new Promise((r) => setTimeout(r, 100));
              const w = video.videoWidth;
              const h = video.videoHeight;
              if (w > 0 && h > 0) {
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d')!;
                ctx.drawImage(video, 0, 0);
                const url = canvas.toDataURL('image/png');
                if (url.length > 1000) fullDataUrl = url;
              }
            } finally {
              cleanupVideo();
            }
          } catch (e) {
            console.warn('[capture] getDisplayMedia exception:', e);
            // 用户取消或不支持
          }
        }

        captureBtn.classList.remove('loading');
        if (!fullDataUrl) {
          // 两条路径都失败 → 弹提示而非静默
          console.warn('[capture] 全屏截图失败:desktopCapturer 和 getDisplayMedia 都没拿到画面');
          uxToast.err(tr('toast.captureErr', { msg: 'No screen capture (permission denied?)' }));
          return;
        }
        console.log('[capture] 全屏截图成功, dataUrl length =', fullDataUrl.length);

        // 步骤 2:显示 overlay 让用户拖拽选区
        const croppedDataUrl = await pickRegionOverlay(fullDataUrl);
        if (!croppedDataUrl) return; // 用户取消或选区太小

        imageAttachments.push({ name: `screenshot-${Date.now()}.png`, dataUrl: croppedDataUrl });
        renderAttach();
        (document.getElementById('composer') as HTMLTextAreaElement).focus();
      } catch (e) {
        captureBtn.classList.remove('loading');
        uxToast.err(tr('toast.captureErr', { msg: (e as Error)?.message ?? String(e) }));
      }
    };
  };
  bindCapture('cm-capture', false);
  bindCapture('cm-capture-hide', true);

  // ── 区域截图 overlay:全屏显示截图 + 拖拽选区 → 裁剪返回 dataUrl ──
  // 复用 inspect overlay 的模式:全屏遮罩 + crosshair + 选择框。
  function pickRegionOverlay(fullDataUrl: string): Promise<string | null> {
    return new Promise((resolve) => {
      // 先加载图片获取自然尺寸
      const img = new Image();
      img.onload = () => {
        console.log('[capture] 图片加载成功', img.naturalWidth, '×', img.naturalHeight);
        const imgW = img.naturalWidth;
        const imgH = img.naturalHeight;
        const winW = window.innerWidth;
        const winH = window.innerHeight;
        // 计算图片在窗口内的等比缩放(contain)
        const scale = Math.min(winW / imgW, winH / imgH);
        const dispW = imgW * scale;
        const dispH = imgH * scale;
        const offX = (winW - dispW) / 2;
        const offY = (winH - dispH) / 2;

        // 创建全屏 overlay
        const overlay = document.createElement('div');
        overlay.style.cssText = `position:fixed;inset:0;z-index:99999;cursor:crosshair;background:#1a1a1a;`;
        // 用 canvas 绘制截图(而不是 <img>,方便后续裁剪)
        const bgCanvas = document.createElement('canvas');
        bgCanvas.width = winW;
        bgCanvas.height = winH;
        bgCanvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;`;
        const bctx = bgCanvas.getContext('2d')!;
        // 暗化绘制(未选中区域效果)
        bctx.drawImage(img, offX, offY, dispW, dispH);
        bctx.fillStyle = 'rgba(0,0,0,0.5)';
        bctx.fillRect(0, 0, winW, winH);
        overlay.appendChild(bgCanvas);

        // 选择框(另一个 canvas 叠在上面,画亮区 + 边框)
        const selCanvas = document.createElement('canvas');
        selCanvas.width = winW;
        selCanvas.height = winH;
        selCanvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;pointer-events:none;`;
        const sctx = selCanvas.getContext('2d')!;
        overlay.appendChild(selCanvas);

        // 提示文字
        const hint = document.createElement('div');
        hint.textContent = tr('vision.captureHint');
        hint.style.cssText = `position:absolute;top:20px;left:50%;transform:translateX(-50%);color:#fff;font-size:13px;background:rgba(0,0,0,0.7);padding:6px 16px;border-radius:8px;pointer-events:none;z-index:1;white-space:nowrap;`;
        overlay.appendChild(hint);

        document.body.appendChild(overlay);

        let dragging = false;
        let startX = 0, startY = 0, endX = 0, endY = 0;

        const cleanup = (): void => {
          document.removeEventListener('keydown', onKey);
          document.removeEventListener('mousemove', onMouseMove);
          document.removeEventListener('mouseup', onMouseUp);
          overlay.remove();
        };

        const onCancel = (): void => { cleanup(); resolve(null); };

        const onKey = (e: KeyboardEvent): void => {
          if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); onCancel(); }
        };
        document.addEventListener('keydown', onKey);

        const drawSelection = (sx: number, sy: number, ex: number, ey: number): void => {
          sctx.clearRect(0, 0, winW, winH);
          const x = Math.min(sx, ex), y = Math.min(sy, ey);
          const w = Math.abs(ex - sx), h = Math.abs(ey - sy);
          // 在选区内绘制亮版截图
          sctx.save();
          sctx.beginPath();
          sctx.rect(x, y, w, h);
          sctx.clip();
          sctx.drawImage(img, offX, offY, dispW, dispH);
          sctx.restore();
          // 选区边框
          sctx.strokeStyle = '#e8b339';
          sctx.lineWidth = 2;
          sctx.strokeRect(x, y, w, h);
          // 四角标记
          const cs = 8; // corner size
          sctx.strokeStyle = '#e8b339';
          sctx.lineWidth = 3;
          // 左上
          sctx.beginPath(); sctx.moveTo(x, y + cs); sctx.lineTo(x, y); sctx.lineTo(x + cs, y); sctx.stroke();
          // 右上
          sctx.beginPath(); sctx.moveTo(x + w - cs, y); sctx.lineTo(x + w, y); sctx.lineTo(x + w, y + cs); sctx.stroke();
          // 左下
          sctx.beginPath(); sctx.moveTo(x, y + h - cs); sctx.lineTo(x, y + h); sctx.lineTo(x + cs, y + h); sctx.stroke();
          // 右下
          sctx.beginPath(); sctx.moveTo(x + w - cs, y + h); sctx.lineTo(x + w, y + h); sctx.lineTo(x + w, y + h - cs); sctx.stroke();
          // 尺寸标签
          if (w > 30 && h > 20) {
            const label = `${Math.round(w / scale)} × ${Math.round(h / scale)}`;
            sctx.font = '12px ui-monospace, monospace';
            const tw = sctx.measureText(label).width;
            sctx.fillStyle = 'rgba(0,0,0,0.75)';
            sctx.fillRect(x + w - tw - 12, y + h + 4, tw + 10, 20);
            sctx.fillStyle = '#e8b339';
            sctx.fillText(label, x + w - tw - 7, y + h + 18);
          }
        };

        overlay.addEventListener('mousedown', (e) => {
          dragging = true;
          startX = endX = e.clientX;
          startY = endY = e.clientY;
          hint.style.display = 'none';
        });

        // mousemove 绑在 document 上 —— 防止鼠标快速移出 overlay 后丢失
        const onMouseMove = (e: MouseEvent): void => {
          if (!dragging) return;
          endX = e.clientX;
          endY = e.clientY;
          drawSelection(startX, startY, endX, endY);
        };
        document.addEventListener('mousemove', onMouseMove);

        // mouseup 绑在 document 上 —— 防止在 overlay 外释放鼠标导致永久遮挡
        const onMouseUp = (e: MouseEvent): void => {
          if (!dragging) return;
          dragging = false;
          document.removeEventListener('keydown', onKey);
          document.removeEventListener('mousemove', onMouseMove);
          document.removeEventListener('mouseup', onMouseUp);

          const x = Math.min(startX, e.clientX);
          const y = Math.min(startY, e.clientY);
          const w = Math.abs(e.clientX - startX);
          const h = Math.abs(e.clientY - startY);

          // 选区太小 → 取消
          if (w < 5 || h < 5) { cleanup(); resolve(null); return; }

          // 把窗口坐标映射回原图坐标
          const srcX = (x - offX) / scale;
          const srcY = (y - offY) / scale;
          const srcW = w / scale;
          const srcH = h / scale;

          // 裁剪
          const cropCanvas = document.createElement('canvas');
          cropCanvas.width = Math.round(srcW);
          cropCanvas.height = Math.round(srcH);
          const cctx = cropCanvas.getContext('2d')!;
          cctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, cropCanvas.width, cropCanvas.height);
          const croppedUrl = cropCanvas.toDataURL('image/png');
          cleanup();
          resolve(croppedUrl.length > 1000 ? croppedUrl : null);
        };
        document.addEventListener('mouseup', onMouseUp);
      };
      img.onerror = () => {
        console.error('[capture] 图片加载失败');
        resolve(null);
      };
      img.src = fullDataUrl;
    });
  }

  // Skill 按钮(已移入 composer-more-menu):打开 skill 菜单(复用 / 的逻辑)。Direct 才有意义。
  document.getElementById('cm-skill')!.onclick = () => {
    closeComposerMore();
    if (selectedId && convs.get(selectedId)?.engine !== 'direct') return;
    (document.getElementById('composer') as HTMLTextAreaElement).focus();
    void openSlash('');
  };

  // MCP 按钮(已移入 composer-more-menu):管理面板(与设置页 MCP tab 共用 renderMcpManager)。
  const renderMcpMenu = (): Promise<void> => {
    const menu = document.getElementById('mcp-menu');
    return menu ? renderMcpManager(menu) : Promise.resolve();
  };
  document.getElementById('cm-mcp')!.onclick = async (e) => {
    e.stopPropagation();
    closeComposerMore();
    const menu = document.getElementById('mcp-menu')!;
    if (!menu.hidden) { menu.hidden = true; return; }
    menu.innerHTML = `<div class="mcp-empty">${esc(tr('mcp.loading'))}</div>`; // 先占位再异步拉列表,避免闪"未连接"
    menu.hidden = false;
    await renderMcpMenu();
  };
  document.addEventListener('click', (e) => {
    const menu = document.getElementById('mcp-menu')!;
    if (!menu.hidden && !(e.target as HTMLElement)?.closest('#cm-mcp, #mcp-menu')) menu.hidden = true;
  });
  // Voice in/out —— MediaRecorder 录音 → main 进程 /audio/transcriptions → 文字填入 composer。
  // TTS 走 speechSynthesis(系统级,零依赖),每条 AI 回复自带 🔊 按钮(见 renderTurn)。
  // ponytail: STT 需要联网调 API,后续可换 whisper.cpp 离线。
  wireVoice();
  wireVoiceChat();

  // ── composer-more 菜单:低频工具弹出菜单(skill/mcp/voice-chat/persona) ──
  const cMoreBtn = document.getElementById('btn-composer-more');
  const cMoreMenu = document.getElementById('composer-more-menu');
  if (cMoreBtn && cMoreMenu) {
    cMoreBtn.onclick = (e) => {
      e.stopPropagation();
      cMoreMenu.hidden = !cMoreMenu.hidden;
    };
    // 点外部关闭菜单。
    document.addEventListener('click', (e) => {
      if (!cMoreMenu.hidden && !(e.target as HTMLElement)?.closest('#btn-composer-more, #composer-more-menu'))
        cMoreMenu.hidden = true;
    });
  }
  // persona 和 voice-chat 按钮转发原有逻辑。
  const cmPersona = document.getElementById('cm-persona');
  const cmVoiceChat = document.getElementById('cm-voice-chat');
  if (cmPersona) {
    cmPersona.onclick = () => {
      closeComposerMore();
      document.getElementById('btn-persona')?.click();
    };
  }
  if (cmVoiceChat) {
    cmVoiceChat.onclick = () => {
      closeComposerMore();
      document.getElementById('btn-voice-chat')?.click();
    };
  }
}

/** 关闭 composer-more 弹出菜单。*/
function closeComposerMore(): void {
  const m = document.getElementById('composer-more-menu');
  if (m) m.hidden = true;
}

// 录音状态:MediaRecorder → chunks → base64 → main 转写
let mediaRec: MediaRecorder | null = null;
let recActive = false;
let recChunks: Blob[] = [];

// ── 实时语音输入(VAD 自动发送模式)──
// 开启 voiceAutoSend 后,语音按钮切到此模式:持续录音 + Web Audio API 音量检测做 VAD。
// 检测到说话时录音,检测到静音后将已录音频分段发去转写,文字实时填入 composer。
// 长时间静音(1.5s)后自动发送。不依赖 Web Speech API(Electron 不支持),走已有 transcribeAudio 通道。
// ponytail: STT 需联网调 API,后续可换 whisper.cpp 离线。
let vadActive = false;               // VAD 模式是否活跃
let vadStream: MediaStream | null = null;
let vadAudioCtx: AudioContext | null = null;
let vadAnalyser: AnalyserNode | null = null;
let vadMediaRec: MediaRecorder | null = null;
let vadChunks: Blob[] = [];
let vadFinalText = '';               // 累积已转写的文本
let vadIsSpeaking = false;           // 当前是否在说话(音量超过阈值)
let vadSilenceStart = 0;             // 开始静音的时间戳
let vadRAF = 0;                       // requestAnimationFrame id
let vadTranscribing = false;         // 正在转写上一段(避免并发)
const VAD_THRESHOLD = 0.015;          // 音量阈值(0~1, 麦克风灵敏度不同需调)
const VAD_SPEECH_END_MS = 600;        // 说话→静音多久后截断并发转写
const VAD_AUTO_SEND_MS = 1500;        // 静音多久后判定全部说完,自动发送
let vadErrShown = false;              // 转写失败 toast 节流(30s 一次)

function wireVoice(): void {
  const btn = document.getElementById('btn-voice')!;
  btn.onclick = async () => {
    const settings = await api.getSettings();
    // ── 实时模式(VAD)── 设置开启 voiceAutoSend 时走此路径
    if (settings.voiceAutoSend) {
      if (vadActive) { stopVAD(); return; }
      startVAD();
      return;
    }
    // ── 兼容模式(MediaRecorder 录音 → API 转写 → 填入 composer)──
    // 正在录音 → 停止 + 转写
    if (recActive && mediaRec) {
      mediaRec.stop();
      return;
    }
    // 开始录音
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recChunks = [];
      // 优先 audio/webm;Safari 给 audio/mp4
      const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/ogg') ? 'audio/ogg'
        : 'audio/mp4';
      mediaRec = new MediaRecorder(stream, { mimeType: mime });
      mediaRec.ondataavailable = (e) => { if (e.data.size > 0) recChunks.push(e.data); };
      mediaRec.onstop = async () => {
        // 清理轨道
        stream.getTracks().forEach((t) => t.stop());
        recActive = false;
        btn.classList.remove('listening');
        btn.title = tr('voice.mic');
        if (!recChunks.length) return;
        const blob = new Blob(recChunks, { type: mime });
        // 太短(<0.3s)忽略
        if (blob.size < 1000) return;
        btn.classList.add('loading');
        // base64 编码
        const buf = await blob.arrayBuffer();
        // 分块编码,避免展开运算符在 >64KB 时栈溢出(V8 参数上限)。
        const bytes = new Uint8Array(buf);
        let b64 = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
        }
        b64 = btoa(b64);
        const r = await api.transcribeAudio(b64, mime);
        btn.classList.remove('loading');
        if (!r.ok || !r.text) {
          if (r.error) uxToast.err(tr('toast.transcribeErr', { msg: r.error }));
          return;
        }
        const text = r.text.trim();
        if (!text) return;
        const composer = document.getElementById('composer') as HTMLTextAreaElement;
        const cur = composer.value;
        composer.value = cur + (cur && !cur.endsWith(' ') ? ' ' : '') + text + ' ';
        composer.dispatchEvent(new Event('input'));
        autosize(composer);
        composer.focus();
      };
      mediaRec.start();
      recActive = true;
      btn.classList.add('listening');
      btn.title = tr('voice.listening');
      const composer = document.getElementById('composer') as HTMLTextAreaElement;
      composer.focus();
    } catch (e) {
      recActive = false;
      btn.classList.remove('listening');
      const err = (e as Error)?.message ?? String(e);
      if (err.includes('Permission') || err.includes('NotAllowed') || err.includes('denied')) {
        uxToast.err(tr('toast.micDenied'));
      } else {
        uxToast.err(tr('toast.transcribeErr', { msg: err }));
      }
    }
  };
}

// ── VAD 实时语音:开始 ──
// 打开麦克风 → AudioContext 做音量检测 + MediaRecorder 持续录音。
// requestAnimationFrame 循环检测音量:说话时标记 vadIsSpeaking,静音后截断当前录音段发去转写。
async function startVAD(): Promise<void> {
  const btn = document.getElementById('btn-voice')!;
  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  try {
    vadStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    const err = (e as Error)?.message ?? String(e);
    if (err.includes('Permission') || err.includes('NotAllowed') || err.includes('denied')) {
      uxToast.err(tr('toast.micDenied'));
    } else {
      uxToast.err(tr('toast.transcribeErr', { msg: err }));
    }
    return;
  }

  const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
    : MediaRecorder.isTypeSupported('audio/ogg') ? 'audio/ogg'
    : 'audio/mp4';

  // AudioContext 做音量检测
  vadAudioCtx = new AudioContext();
  const source = vadAudioCtx.createMediaStreamSource(vadStream);
  vadAnalyser = vadAudioCtx.createAnalyser();
  vadAnalyser.fftSize = 512;
  vadAnalyser.smoothingTimeConstant = 0.3;
  source.connect(vadAnalyser);

  vadFinalText = composer.value.trim();
  vadIsSpeaking = false;
  vadSilenceStart = performance.now();
  vadTranscribing = false;

  // MediaRecorder 录音段
  vadChunks = [];
  vadMediaRec = new MediaRecorder(vadStream, { mimeType: mime });
  vadMediaRec.ondataavailable = (e: BlobEvent) => {
    if (e.data.size > 0) vadChunks.push(e.data);
  };

  // 开始检测循环
  vadActive = true;
  btn.classList.add('listening');
  btn.title = tr('voice.liveListening');
  composer.focus();

  const buf = new Uint8Array(vadAnalyser.frequencyBinCount);

  // ── 分段录音 + 转写 ──
  function startSeg() {
    if (!vadMediaRec || vadMediaRec.state === 'recording') return;
    vadChunks = [];
    try { vadMediaRec.start(); } catch { /* already started */ }
  }
  function stopSegAndTranscribe(): Promise<void> {
    return new Promise((resolve) => {
      if (!vadMediaRec || vadMediaRec.state !== 'recording') { resolve(); return; }
      const mimeUsed = vadMediaRec.mimeType;
      vadMediaRec.onstop = async () => {
        if (vadChunks.length === 0) { resolve(); return; }
        const blob = new Blob(vadChunks, { type: mimeUsed });
        if (blob.size < 500) { resolve(); return; }  // 太短忽略
        vadTranscribing = true;
        try {
          const arrBuf = await blob.arrayBuffer();
          const bytes = new Uint8Array(arrBuf);
          let b64 = '';
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
          }
          b64 = btoa(b64);
          const r = await api.transcribeAudio(b64, mimeUsed);
          if (r.ok && r.text) {
            const t = r.text.trim();
            if (t) {
              vadFinalText += (vadFinalText && !vadFinalText.endsWith(' ') ? ' ' : '') + t;
              if (vadActive) {
                composer.value = vadFinalText + ' ';
                autosize(composer);
              }
            }
          } else if (!r.ok && r.error && !vadErrShown) {
            // 转写失败不再静默 —— 首次失败 toast 一次点明根因(如 provider 无 ASR 端点),
            // 不打断 VAD 循环(用户可继续说,配置修好后自动恢复出字)。
            vadErrShown = true;
            uxToast.err(tr('toast.transcribeErr', { msg: r.error }));
            setTimeout(() => { vadErrShown = false; }, 30000); // 30s 内只报一次,防刷屏
          }
        } catch { /* 转写失败,静默跳过 */ }
        vadTranscribing = false;
        resolve();
      };
      try { vadMediaRec.stop(); } catch { resolve(); }
    });
  }

  // 开始第一段录音
  startSeg();

  // VAD 检测循环 — 用 requestAnimationFrame 轮询音量
  function vadLoop() {
    if (!vadActive || !vadAnalyser) return;
    vadAnalyser.getByteTimeDomainData(buf);

    // 计算 RMS 音量
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;  // 归一化到 -1~1
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buf.length);

    const now = performance.now();

    if (rms > VAD_THRESHOLD) {
      // 检测到说话
      if (!vadIsSpeaking) vadIsSpeaking = true;
      vadSilenceStart = now;
    } else if (vadIsSpeaking) {
      // 之前在说话,现在静音了
      const silenceDur = now - vadSilenceStart;
      if (silenceDur > VAD_SPEECH_END_MS && !vadTranscribing) {
        // 静音超过阈值 → 截断当前段发去转写
        vadIsSpeaking = false;
        stopSegAndTranscribe().then(() => {
          // 转写完成后,如果 VAD 仍活跃 → 重启录音段等待下一句
          if (vadActive) startSeg();
        });
      }
      // 长时间静音 → 自动发送
      if (silenceDur > VAD_AUTO_SEND_MS && !vadTranscribing && vadFinalText) {
        doAutoSend();
        return;
      }
    } else if (!vadIsSpeaking && now - vadSilenceStart > VAD_AUTO_SEND_MS && vadFinalText) {
      // 从未检测到说话但已有文本(可能阈值太高漏检)→ 超时也尝试发送
      doAutoSend();
      return;
    }

    vadRAF = requestAnimationFrame(vadLoop);
  }

  function doAutoSend() {
    // 截断最后一段 → 转写 → 发送
    if (vadRAF) { cancelAnimationFrame(vadRAF); vadRAF = 0; }
    stopSegAndTranscribe().then(() => {
      const text = vadFinalText.trim();
      stopVAD();
      if (text) {
        composer.value = text + ' ';
        autosize(composer);
        btn.title = tr('voice.liveDone');
        send();
      }
    });
  }

  vadRAF = requestAnimationFrame(vadLoop);
}

// 停止 VAD — 清理所有资源(麦克风流、AudioContext、MediaRecorder、RAF)
function stopVAD(): void {
  vadActive = false;
  if (vadRAF) { cancelAnimationFrame(vadRAF); vadRAF = 0; }
  if (vadMediaRec) {
    try { if (vadMediaRec.state === 'recording') vadMediaRec.stop(); } catch { /* ignore */ }
    vadMediaRec = null;
  }
  if (vadStream) {
    vadStream.getTracks().forEach((t) => t.stop());
    vadStream = null;
  }
  if (vadAudioCtx) {
    try { vadAudioCtx.close(); } catch { /* ignore */ }
    vadAudioCtx = null;
  }
  vadAnalyser = null;
  vadIsSpeaking = false;
  const btn = document.getElementById('btn-voice')!;
  btn.classList.remove('listening');
  btn.title = tr('voice.mic');
}

// TTS:speechSynthesis 系统级,零依赖。再次点同一个正在读的消息 → 取消。
let lastUtterance: SpeechSynthesisUtterance | null = null;

// ── 实时语音对话(豆包实时语音大模型)──
// Realtime voice chat: WebSocket 双向音频流, 通过 IPC 桥接 main 进程 VoiceChat 管理器。
// 用户说话 → main → 火山引擎 → AI 音频回复 → renderer 播放。
// 同时:ASR 文本和 AI 文本实时显示在浮层中。
//
// 音频链路: getUserMedia(16kHz) → AudioWorklet → PCM Int16 → base64 → IPC → main → WebSocket
// 播放链路: WebSocket → main → base64 PCM → IPC → renderer → AudioWorklet/ScriptProcessor → 扬声器

let vcActive = false;             // 语音对话是否活跃
let vcMicStream: MediaStream | null = null;
let vcAudioCtx: AudioContext | null = null;
let vcWorkletNode: AudioWorkletNode | null = null;
let vcSourceNode: MediaStreamAudioSourceNode | null = null;
let vcMuted = false;
let vcPlayCtx: AudioContext | null = null;  // AI 音频播放 context
let vcPlayQueue: (Float32Array | null)[] = [];  // 待播放的 PCM chunks (null = sentinel, 一段播完)
let vcPlaying = false;
let vcUserText = '';               // 累积用户文本
let vcAiText = '';                 // 累积 AI 文本

function wireVoiceChat(): void {
  const btnChat = document.getElementById('btn-voice-chat');
  if (!btnChat) return;

  btnChat.onclick = async () => {
    const settings = await api.getSettings();
    const vc = settings.voiceChat;
    // 未配置或未启用 → 提示用户去设置
    // Not configured or disabled → prompt user to configure in settings
    if (!vc?.enable || !vc?.appId || !vc?.accessToken) {
      btnChat.classList.add('pulse');
      setTimeout(() => btnChat.classList.remove('pulse'), 600);
      uxToast.warn(tr('toast.voiceChatNeedConfig'));
      return;
    }
    if (vcActive) {
      endVoiceChat();
    } else {
      await startVoiceChat();
    }
  };

  // 浮层控制按钮
  document.getElementById('vc-close')!.onclick = () => endVoiceChat();
  document.getElementById('vc-end')!.onclick = () => endVoiceChat();
  document.getElementById('vc-mute')!.onclick = () => {
    vcMuted = !vcMuted;
    const muteBtn = document.getElementById('vc-mute')!;
    if (vcMuted) {
      muteBtn.classList.add('muted');
      if (vcSourceNode) vcSourceNode.disconnect();
    } else {
      muteBtn.classList.remove('muted');
      if (vcSourceNode && vcWorkletNode) vcSourceNode.connect(vcWorkletNode);
    }
  };

  // 监听 main 进程发来的语音事件
  api.onVoiceChatEvent((ev) => {
    if (!vcActive) return;
    switch (ev.type) {
      case 'state':
        updateVcState(ev.state);
        break;
      case 'ready':
        updateVcState('connected');
        document.getElementById('vc-hint')!.textContent = tr('voice.chatHintSpeak');
        break;
      case 'userText':
        // 增量追加用户文本
        vcUserText = ev.text;
        document.getElementById('vc-user-text')!.textContent = vcUserText;
        break;
      case 'aiText':
        // AI 文本(增量)
        if (!vcAiText) {
          vcAiText = ev.text;
        } else {
          // 接收增量块
          vcAiText += ev.text;
        }
        document.getElementById('vc-ai-text')!.textContent = vcAiText;
        break;
      case 'aiAudio':
        playAiAudio(ev.data);
        break;
      case 'aiAudioEnd':
        // P1 #4: 不直接操作 vcPlaying(会和 drainPlayQueue 竞争),
        // 改用 sentinel(null)让 drainPlayQueue 自然结束当前轮次
        vcPlayQueue.push(null);
        break;
      case 'error':
        document.getElementById('vc-status')!.textContent = tr('voice.chatStatusError', { msg: ev.message });
        document.getElementById('vc-hint')!.textContent = ev.message;
        document.getElementById('vc-orb')!.className = 'vc-orb error';
        break;
    }
  });
}

async function startVoiceChat(): Promise<void> {
  vcActive = true;
  vcUserText = '';
  vcAiText = '';
  vcMuted = false;

  // 显示浮层
  const overlay = document.getElementById('voice-chat-pane')!;
  overlay.hidden = false;
  document.getElementById('vc-user-text')!.textContent = '';
  document.getElementById('vc-ai-text')!.textContent = '';
  document.getElementById('vc-status')!.textContent = tr('voice.chatConnecting');
  document.getElementById('vc-orb')!.className = 'vc-orb connecting';

  // 连接 WebSocket(在 main 进程),传入当前活跃频道 ID
  const activeId = getActiveConvId();
  if (!activeId) {
    document.getElementById('vc-status')!.textContent = tr('voice.chatNoChannel');
    document.getElementById('vc-orb')!.className = 'vc-orb error';
    return;
  }
  const result = await api.voiceChatStart(activeId);
  if (!result.ok) {
    document.getElementById('vc-status')!.innerHTML = `${sv.xCircle} ` + esc(result.error || tr('voice.chatConnFail'));
    document.getElementById('vc-orb')!.className = 'vc-orb error';
    return;
  }

  // 请求麦克风 + 采集 PCM
  try {
    vcMicStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: 16000,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    vcAudioCtx = new AudioContext({ sampleRate: 16000 });
    vcSourceNode = vcAudioCtx.createMediaStreamSource(vcMicStream);

    // 用 AudioWorklet 采集 PCM(比 ScriptProcessor 更低延迟)
    // 兼容性兜底:如果 AudioWorklet 不可用,回退 ScriptProcessor
    if (vcAudioCtx.audioWorklet) {
      try {
        await vcAudioCtx.audioWorklet.addModule(createPcmWorkletUrl());
        vcWorkletNode = new AudioWorkletNode(vcAudioCtx, 'pcm-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 0,
          channelCount: 1,
        });
        vcWorkletNode.port.onmessage = (e: MessageEvent) => {
          if (vcActive && !vcMuted && e.data?.pcm) {
            // Float32Array → Int16Array PCM → ArrayBuffer → IPC
            const pcm = float32ToInt16(e.data.pcm as Float32Array);
            api.voiceChatSendAudio(pcm.buffer.slice(0) as ArrayBuffer);
          }        };
        vcSourceNode.connect(vcWorkletNode);
      } catch {
        // 回退 ScriptProcessor
        wireScriptProcessor();
      }
    } else {
      wireScriptProcessor();
    }
  } catch (e) {
    document.getElementById('vc-status')!.innerHTML = `${sv.xCircle} ` + esc(tr('voice.chatMicDenied'));
    document.getElementById('vc-orb')!.className = 'vc-orb error';
  }
}

function wireScriptProcessor(): void {
  if (!vcAudioCtx || !vcSourceNode) return;
  const bufSize = 4096;
  const proc = vcAudioCtx.createScriptProcessor(bufSize, 1, 1);
  proc.onaudioprocess = (e: AudioProcessingEvent) => {
    if (!vcActive || vcMuted) return;
    const input = e.inputBuffer.getChannelData(0);
    const pcm = float32ToInt16(input);
    api.voiceChatSendAudio(pcm.buffer.slice(0) as ArrayBuffer);
  };
  vcSourceNode.connect(proc);
  // ScriptProcessor 需要连接 destination 才会处理音频(即使不输出)
  proc.connect(vcAudioCtx.destination);
}

function endVoiceChat(): void {
  vcActive = false;

  // 停止麦克风采集
  if (vcWorkletNode) { try { vcWorkletNode.disconnect(); } catch {} vcWorkletNode = null; }
  if (vcSourceNode) { try { vcSourceNode.disconnect(); } catch {} vcSourceNode = null; }
  if (vcMicStream) { vcMicStream.getTracks().forEach(t => t.stop()); vcMicStream = null; }
  if (vcAudioCtx) { try { vcAudioCtx.close(); } catch {} vcAudioCtx = null; }

  // 停止播放
  vcPlayQueue = [];
  vcPlaying = false;
  if (vcPlayCtx) { try { vcPlayCtx.close(); } catch {} vcPlayCtx = null; }

  // 断开 WebSocket
  api.voiceChatStop();

  // 隐藏浮层
  document.getElementById('voice-chat-pane')!.hidden = true;
  document.getElementById('vc-orb')!.className = 'vc-orb';
}

function updateVcState(state: string): void {
  const orb = document.getElementById('vc-orb')!;
  const status = document.getElementById('vc-status')!;
  const hint = document.getElementById('vc-hint')!;

  orb.className = 'vc-orb';
  switch (state) {
    case 'connecting':
      orb.classList.add('connecting');
      status.textContent = tr('voice.chatConnecting');
      hint.textContent = tr('voice.chatHintWait');
      break;
    case 'connected':
      status.textContent = tr('voice.chatConnected');
      hint.textContent = tr('voice.chatHintSpeak');
      break;
    case 'listening':
      orb.classList.add('listening');
      status.textContent = tr('voice.chatListening');
      hint.textContent = tr('voice.chatHintSpeak');
      break;
    case 'speaking':
      orb.classList.add('speaking');
      status.textContent = tr('voice.chatSpeaking');
      hint.textContent = tr('voice.chatHintMute');
      break;
    case 'error':
      orb.classList.add('error');
      status.textContent = tr('voice.chatError');
      break;
    case 'idle':
      status.textContent = tr('voice.chatDisconnected');
      break;
  }
}

/** 播放 AI 回复音频(base64 PCM 24kHz 16-bit mono → AudioBuffer → 扬声器) */
function playAiAudio(base64Pcm: string): void {
  try {
    // base64 → Int16Array → Float32Array
    const bytes = atob(base64Pcm);
    const buf = new ArrayBuffer(bytes.length);
    const view = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) view[i] = bytes.charCodeAt(i);
    const int16 = new Int16Array(buf);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

    vcPlayQueue.push(float32);
    drainPlayQueue();
  } catch (e) {
    console.error('[voice-chat] playAiAudio error:', e);
  }
}

async function drainPlayQueue(): Promise<void> {
  if (vcPlaying || vcPlayQueue.length === 0) return;
  vcPlaying = true;

  // 服务端 TTS 返回 24kHz PCM s16le
  if (!vcPlayCtx) {
    vcPlayCtx = new AudioContext({ sampleRate: 24000 });
  }
  // 确保 context 是 running 状态
  if (vcPlayCtx.state === 'suspended') await vcPlayCtx.resume();

  while (vcPlayQueue.length > 0 && vcActive) {
    const chunk = vcPlayQueue.shift()!;
    // P1 #4: sentinel(null)表示一段音频播完,不播,继续 drain 剩余
    if (chunk === null) continue;
    const audioBuf = vcPlayCtx.createBuffer(1, chunk.length, 24000);
    audioBuf.copyToChannel(chunk as any, 0);
    const srcNode = vcPlayCtx.createBufferSource();
    srcNode.buffer = audioBuf;
    srcNode.connect(vcPlayCtx.destination);
    srcNode.start();
    // P1 #7: 用 onended 替代 setTimeout,消除 timing drift
    await new Promise<void>(resolve => { srcNode.onended = () => resolve(); });
  }
  vcPlaying = false;
}

/** Float32Array (-1.0 ~ 1.0) → Int16Array (PCM 16-bit) */
function float32ToInt16(float32: Float32Array | ArrayLike<number>): Int16Array {
  const len = float32.length;
  const int16 = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }
  return int16;
}

/** 创建 PCM capture AudioWorklet 的 Blob URL(内联代码) */
function createPcmWorkletUrl(): string {
  const code = `
    class PcmCaptureProcessor extends AudioWorkletProcessor {
      process(inputs) {
        const input = inputs[0];
        if (input && input[0]) {
          this.port.postMessage({ pcm: input[0] }, []);
        }
        return true;
      }
    }
    registerProcessor('pcm-capture', PcmCaptureProcessor);
  `;
  const blob = new Blob([code], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}

// 复制文本到剪贴板,带短暂"已复制"反馈
// Electron contextIsolation 下 navigator.clipboard 经常静默失效 → 走 IPC 主进程 clipboard 模块
async function copyText(text: string, btn?: HTMLElement): Promise<void> {
  // 空串防线(2026-10-21):clipboard.writeText('') 在 macOS 上"成功"返回但剪贴板等于被清空
  // —— 用户看到按钮变 ✓ / 以为复制了,⌘V 却什么都没有(实踩报障:「复制了但剪切板没有内容」)。
  // 空串来源:出错轮/流式未产出时复制 t.answer ?? ''、纯图片消息清掉 \x00IMAGES 块后为空、
  // 流式中代码块 textContent 尚未渲染。空 = 什么都不写 + 明确报错,绝不假装成功。
  if (!text || !text.trim()) {
    uxToast.err(tr('toast.copyEmpty'));
    return;
  }
  let ok = false;
  // 路径 1:IPC → 主进程 Electron clipboard(最可靠)
  try {
    const r = await api.clipboardWriteText(text);
    ok = !!r.ok;
  } catch { /* fall through */ }
  // 路径 2:navigator.clipboard(某些 Electron 版本/平台仍可用)
  if (!ok) {
    try { await navigator.clipboard.writeText(text); ok = true; } catch { /* fall through */ }
  }
  // 路径 3:execCommand 兜底(老旧 Chromium)
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch { /* give up */ }
  }
  if (ok && btn) {
    const orig = btn.innerHTML;
    btn.innerHTML = SVGI_SET.checkCircle();
    setTimeout(() => { btn.innerHTML = orig; }, 1200);
  }
  // 成功也给轻反馈:修前只有按钮 ✓(右键菜单/无 btn 调用点完全没有反馈),失败则静默
  if (ok) uxToast.ok(tr('toast.copied'));
  else uxToast.err(tr('toast.copyFailed'));
}

function speakText(text: string): void {
  if (window.speechSynthesis.speaking) {
    window.speechSynthesis.cancel();
    if (lastUtterance && lastUtterance.text === text) {
      lastUtterance = null;
      return;
    }
  }
  // strip markdown 噪声(代码块/链接),让朗读顺一点。ponytail:粗暴 replace,够用。
  const clean = text
    .replace(/```[\s\S]*?```/g, '(code)')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_>]/g, '')
    .slice(0, 2000);
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = lang === 'en' ? 'en-US' : lang === 'ja' ? 'ja-JP' : lang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  lastUtterance = u;
  window.speechSynthesis.speak(u);
}

// 发送防重入锁 —— send() 是 async,await 期间用户可能再按 Enter 或点按钮。
// Without this, rapid Enter presses cause duplicate sends or cancel/send races.
let sending = false;

async function send() {
  if (!selectedId) return;
  // 防重入:上一次 send 的 async 操作还没完(如 await api.send / api.cancel)。
  if (sending) return;
  // Running → the same button acts as Stop (cancel the in-flight task).
  if (convs.get(selectedId)?.status === 'running') {
    sending = true;
    // 立即更新 UI:按钮恢复"发送"状态,不等 onConversation 回来(避免竞态窗口)。
    // Update button immediately — don't wait for onConversation round-trip.
    const conv = convs.get(selectedId);
    if (conv) conv.status = 'ready';
    renderHead(conv);
    // 用户主动取消 → hold + 硬冻结:残余 token、done/error 的 renderMain、
    // 任何路径都不许再动滚动条。只有用户亲自滚轮/发新消息/切会话才解冻。
    // User-initiated cancel → hold + hard freeze. Residual tokens and the
    // done/error re-render must not move the viewport. Only a real user
    // action (wheel / send / switch) unfreezes.
    scrollFrozen = true;
    viewMode = 'hold';
    userAtBottom = false;
    scrollDownScheduled = false;
    try {
      await api.cancel(selectedId);
    } catch (err) {
      // cancel IPC 失败(handler 抛错/AC 已被引擎收尾删除的窗口)不能静默:
      // 状态被我们在上面乐观置回 ready,若真没停成会被下一个 token 打回 running。
      // 显式 toast + 恢复 running 态渲染,让用户知道"没停掉",而不是以为点了没反应。
      if (conv) conv.status = 'running';
      renderHead(conv);
      uxToast.err(tr('toast.cancelFailed', { msg: (err as Error)?.message ?? String(err) }));
    } finally {
      sending = false;
    }
    return;
  }
  closeSlash();
  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  const typed = composer.value;
  if (!typed.trim() && !attachments.length && !imageAttachments.length) return;
  sending = true;
  try {
    // @文件引用 + 📎 附件:内容拼到正文前(代码块包裹,模型可直接读取)。
    const cwd = convs.get(selectedId)?.cwd ?? '';
    const at = cwd ? await resolveAtFiles(typed, cwd) : { files: [], missing: [] };
    const files = [...attachments, ...at.files];
    let text = typed;
    if (files.length) {
      text = files.map((a) => `📎 文件 ${a.name}:\n\`\`\`\n${a.content}\n\`\`\``).join('\n\n') + '\n\n---\n\n' + typed;
    }
    // 🖼️ 图片附件:发给 Direct 引擎时,标记 prompt 含图片(主进程 send 把 imageAttachments 拼进 ChatMsg content parts)。
    if (imageAttachments.length) {
      const imgNote = imageAttachments.length === 1 ? `\n\n[📷 1 张图片已附加]` : `\n\n[📷 ${imageAttachments.length} 张图片已附加]`;
      text += imgNote;
      // 将图片 base64 作为特殊 JSON 块附加到 text 末尾,Direct 引擎的 send 拆解。
      const imgs = imageAttachments.map((a) => JSON.stringify(a));
      text += `\n\x00IMAGES${JSON.stringify(imgs)}\x00`;
    }
    if (at.missing.length) uxToast.warn(tr('toast.missingFiles', { list: at.missing.join('\n') }));
    if (currentView !== 'chat') showChat();
    // 用户显式发送 = 解冻 + 切回 follow 模式。必须在 await api.send 之前:
    // conversation-update 广播先于 invoke reply 到达 renderer,若此刻仍 hold/冻结,
    // renderMain 会走锚点恢复分支,新 turn 渲染了但视口留在旧位置。
    // Explicit send unfreezes + follows bottom — BEFORE the await: the
    // conversation-update broadcast reaches the renderer before the invoke
    // reply; if still hold/frozen, renderMain restores the old anchor and
    // the new turn renders off-screen.
    scrollFrozen = false;
    viewMode = 'follow';
    userAtBottom = true;
    scrollAnchorTurnIdx = null; // 旧锚点残留会让 renderMain 拉回旧位置
    // 先发送,成功后再清空(IPC 失败时用户数据不丢失)
    try {
      await api.send(selectedId, text);
    } catch (e) {
      uxToast.err(tr('toast.sendFailed', { msg: (e as Error)?.message ?? String(e) }));
      return; // 不清空,用户可重试
    }
    // 发送成功 → 清空 composer + 附件 + 强制滚到最新消息
    // chips 是手动渲染的(renderAttach 仅在粘贴/截图/删除时调用):数组清了不重画,
    // 附件 chip 会残留在输入框里(截图 chip 高频路径,2026-10-31 用户报告)。
    if (files.length || imageAttachments.length) {
      attachments = [];
      imageAttachments = [];
      renderAttach();
    }
    // 发送历史(shell 习惯):存用户手打原文(typed),供 composer 空时 ↑ 回填。
    // Send history (shell habit): remember the raw typed text so ↑ recalls it in an empty composer.
    // 去重相邻重复;有附件时 text 含包装块,只记手打部分,回填不惊扰。
    // Dedupe consecutive duplicates; store raw typed text only (attachment wrappers excluded).
    recordSendHistory(typed);
    sendHistoryIdx = -1;
    clearComposerDraft(selectedId); // 发送成功:清 composer + 内存 Map + localStorage 双清(裸 convDrafts.delete 漏 localStorage,重启回填已发文本)
    document.getElementById('composer')!.focus();
    // 发送后强制滚到底部;一层 rAF 确保 onConversation → renderMain 已渲染新 turn DOM。
    // scrollDownForce 现在是同步的,所以延迟一帧即可。
    // Force scroll after send; delay 1 frame so the new turn DOM is present.
    // 解冻已在 await api.send 之前完成(见上);这里仅强制贴底。
    requestAnimationFrame(() => scrollDownForce(true));
  } finally {
    sending = false;
  }
}

function showChat() {
  // 草稿跟随:切频道前保存旧频道草稿。所有切换路径(town/搜索/右键/侧栏)都经过 showChat。
  // Draft follows conversation: every switch path goes through showChat.
  if (draftPrevId !== selectedId) {
    trackConvOpen(selectedId); // 常用度埋点:真实切换才计数(reload 等同 id 重渲不进这里)
    saveDraft(draftPrevId);
    restoreDraft(selectedId);
    // 切频道总是跳到最新消息底部(不做滚动位置记忆)。
    // / Switching conversations always jumps to the latest message at bottom.
    scrollFrozen = false; // 切会话 = 用户显式操作 → 解冻
    viewMode = 'follow';
    syncAtBottomFlag();
    draftPrevId = selectedId;
    // 切会话收起文件抽屉:新会话的文件属于新 cwd,旧 tab 留着只会误导。
    // Drawer per conversation: collapse on switch (tabs belong to the old cwd).
    fileDrawer?.close();
    // 抽屉相对路径解析跟随当前会话 cwd(前缀拼 cwd;已是绝对路径则原样)。
    // Relative paths resolve against the active conv cwd; absolute pass through.
    if (fileDrawer) {
      const cwd = selectedId ? convs.get(selectedId)?.cwd ?? null : null;
      fileDrawer.setPathResolver(cwd ? (p) => /^[A-Za-z]:[\\/]|^\//.test(p) ? p : cwd.replace(/[\\/]+$/, '') + '/' + p.replace(/^\.\//, '') : null);
    }
  }
  currentView = 'chat';
  hideAllViews();
  document.getElementById('chat-view')!.classList.add('active');
  syncViewButtons();
  renderMain();
  // 切会话即刷新意图条(异步,不阻塞首屏)
  void refreshIntents(selectedId);
  // 切进被折叠分组里的频道 → 临时展开该组并滚动定位,否则"切过去了,侧栏找不到"。
  // sb-forced-open 临时展开,持久折叠态不写回:只是这次替用户打开,清筛选/重渲后按用户折叠态收回。
  // Switched into a channel inside a collapsed group → force-expand (transient,
  // sb-forced-open) + scroll into view. Persisted collapse state untouched.
  if (selectedId) {
    const li = document.querySelector(`#conv-list li[data-cid="${selectedId}"]`) as HTMLElement | null;
    const projLi = li?.closest('li.sb-proj') as HTMLElement | null;
    const cwd = projLi?.dataset.cwd || '';
    if (projLi && cwd && collapsedProjects.has(cwd) && !projLi.classList.contains('sb-forced-open')) {
      projLi.classList.add('sb-forced-open');
      (projLi.querySelector('.sb-proj-tasks') as HTMLElement | null)?.classList.remove('collapsed');
      projLi.querySelector('.sb-chevron')?.classList.remove('collapsed');
      syncProjRunningHint(cwd);
    }
    const target = document.querySelector(`#conv-list li[data-cid="${selectedId}"]`) as HTMLElement | null;
    target?.scrollIntoView({ block: 'nearest' });
  }
}

function showPipeline() {
  currentView = 'pipeline';
  hideAllViews();
  document.getElementById('pipeline-view')!.classList.add('active');
  syncViewButtons();
  renderPipeline();
}

function showTemplates() {
  currentView = 'templates';
  hideAllViews();
  document.getElementById('templates-view')!.classList.add('active');
  syncViewButtons();
  renderTemplates();
}

function showCost() {
  currentView = 'cost';
  hideAllViews();
  document.getElementById('cost-view')!.classList.add('active');
  syncViewButtons();
  renderCost();
}

function showCTools() {
  currentView = 'ctools';
  hideAllViews();
  document.getElementById('ctools-view')!.classList.add('active');
  syncViewButtons();
  renderCTools();
}

function showTimeline() {
  currentView = 'timeline';
  hideAllViews();
  document.getElementById('timeline-view')!.classList.add('active');
  syncViewButtons();
  tlPage = 0;
  memTimelineMsg = '';
  renderTimeline();
}

function hideAllViews(): void {
  for (const id of ['chat-view', 'settings-view', 'workbench-view', 'pipeline-view', 'templates-view', 'cost-view', 'ctools-view', 'timeline-view', 'town-view', 'nexus-view']) {
    const el = document.getElementById(id)!;
    el.classList.remove('active');
    // 切走时重置滚动位置,避免回来时停在底部 / 布局错乱
    el.scrollTop = 0;
  }
  // 隐藏所有插件 panel 视图 + 容器 / Hide all plugin panel views + container
  document.querySelectorAll('.plugin-panel-view').forEach((el) => el.classList.remove('active'));
  document.getElementById('plugin-panels-container')?.classList.remove('active');
  // 切走 NEXUS 时停止粒子动画(节省 CPU) / Stop NEXUS particle animation on switch
  if (currentView !== 'nexus') stopNexusAnimation();
}

function showWorkbench() {
  currentView = 'workbench';
  hideAllViews();
  document.getElementById('workbench-view')!.classList.add('active');
  syncViewButtons();
  renderWorkbench();
}

async function showTown() {
  currentView = 'town';
  hideAllViews();
  document.getElementById('town-view')!.classList.add('active');
  syncViewButtons();
  // 刷新远程节点状态(非阻塞) / Refresh remote node status (non-blocking)
  try {
    const raw = await api.listRemoteNodes();
    // 合并 settings 中的 URL 信息 / Merge URL info from settings cache
    remoteNodesCache = raw.map((n) => {
      const cfg = remoteMcpServersCache.find((r) => r.name === n.name);
      return { ...n, url: cfg?.url };
    });
    // 也把 settings 中配了但 main 进程还没连上的节点显示为离线 / Show offline nodes for configured-but-unconnected
    for (const cfg of remoteMcpServersCache) {
      if (!raw.find((r) => r.name === cfg.name)) {
        remoteNodesCache.push({ name: cfg.name, url: cfg.url, online: false, toolCount: 0 });
      }
    }
  } catch { /* ignore — main may not be ready yet */ }
  renderTown();
}

// ── NEXUS:空间认知 Agent 界面 ──
// 轨道视图 + 粒子数据流,复用现有会话数据。
function showNexus() {
  currentView = 'nexus';
  hideAllViews();
  document.getElementById('nexus-view')!.classList.add('active');
  syncViewButtons();
  // 注入回调 / Inject callbacks
  setNexusCallbacks({
    send: (id, text) => { void api.send(id, text); },
    cancel: (id) => { void api.cancel(id); },
    selectChat: (id) => { selectedId = id; renderSidebar(); },
    exit: () => { hideNexus(); showChat(); },
    newTask: (_cwd) => { void newTaskInProject(_cwd); },
    convs: () => convs,
    order: () => order,
    selectedId: () => selectedId,
    changeCwd: (convId, newCwd) => { void api.setCwd(convId, newCwd); },
  });
  setNexusLang(lang);
  renderNexus();
}

// 切走 NEXUS 时停止动画(节省 CPU) / Stop animation when leaving NEXUS
function hideNexus() {
  stopNexusAnimation();
}

// ── 插件 Panel 视图(v2.1: 渲染层扩展)──
// 从 main 加载已启用插件的 panel HTML, 注入 DOM 容器, 并在"更多"菜单中添加入口。
// 重建侧栏 ⋯ 更多菜单中的插件 Panel 按钮(toggle 后调用以刷新菜单)。
// Rebuild plugin panel entries in the ⋯ more menu (called after toggle to refresh).
function rebuildPluginPanelMenu(): void {
  const menu = document.getElementById('sb-more-menu')!;
  // 移除旧的插件入口和分隔/标题 — Remove old plugin entries + divider/header.
  menu.querySelectorAll('[data-plugin-section]').forEach((el) => el.remove());
  if (pluginPanelRegistry.length === 0) return;
  // 分区标题 — Section label.
  const header = document.createElement('div');
  header.className = 'sb-more-section-label';
  header.dataset.pluginSection = '';
  header.textContent = tr('sidebar.plugins');
  menu.appendChild(header);
  // 网格容器 — Grid container for plugin items.
  const grid = document.createElement('div');
  grid.className = 'sb-more-grid';
  grid.dataset.pluginSection = '';
  menu.appendChild(grid);
  // 重新添加 — Re-add.
  for (const panel of pluginPanelRegistry) {
    const btn = document.createElement('button');
    btn.className = 'sb-more-item';
    btn.dataset.pluginPanel = panel.name;
    btn.dataset.pluginSection = '';
    btn.innerHTML = `<span class="sb-mi-ico">${panel.icon ?? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 01-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 10-3.214 3.214c.446.166.855.497.925.968a.979.979 0 01-.276.837l-1.61 1.61a2.404 2.404 0 01-1.705.707 2.402 2.402 0 01-1.704-.706l-1.568-1.568a1.026 1.026 0 00-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 11-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 00-.289-.877l-1.568-1.568A2.402 2.402 0 012 12c0-.617.236-1.234.706-1.704L4.317 8.685a.98.98 0 01.837-.276c.47.07.802.48.968.925a2.501 2.501 0 003.214-3.214c-.166-.446-.497-.855-.968-.925a.979.979 0 01-.276-.837l1.61-1.61a2.402 2.402 0 011.705-.707c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 113.237 3.237c-.464.18-.894.527-.967 1.02z"/></svg>'}</span><span class="sb-mi-label">${esc(panel.title)}</span>`;
    btn.onclick = () => { document.getElementById('sb-more-menu')?.classList.remove('open'); document.getElementById('sb-more-overlay')?.classList.remove('open'); showPluginPanel(panel.name); };
    grid.appendChild(btn);
  }
}

async function loadPluginPanels(): Promise<void> {
  try {
    // splash 贡献名单先行(设置面板 option 列表要用;独立接口,面板加载失败不影响)
    api.splashOptions().then((r) => {
      (window as any).__pluginSplashNames = r.map((i) => i.kind.replace(/^plugin:/, ''));
    }).catch(() => { /* 忽略:内置款始终可用 */ });
    const res = await api.pluginPanels();
    if (!res.ok || !res.items) return;
    pluginPanelRegistry = res.items;

    // 注入 DOM: 每个面板创建一个空容器, iframe 延迟到首次打开时才注入
    // Create empty containers — defer iframe injection until first show.
    // 原因: Excalidraw 在 display:none 的 0×0 容器里初始化会永远卡在 loading。
    // Reason: Excalidraw gets stuck loading inside a 0×0 display:none container.
    const container = document.getElementById('plugin-panels-container')!;
    for (const panel of res.items) {
      const viewId = `plugin-panel-${panel.name}`;
      if (!document.getElementById(viewId)) {
        const viewEl = document.createElement('div');
        viewEl.id = viewId;
        viewEl.className = 'view plugin-panel-view';
        container.appendChild(viewEl);
      }
    }
  } catch { /* main 尚未就绪 / main not ready yet */ }
}

// 显示某个插件的面板 — 首次打开时延迟注入 iframe
// Show a plugin panel — lazy-inject iframe on first open
// 原因: Excalidraw 在 display:none 容器里无法正确测量尺寸, 会永远卡 loading
function showPluginPanel(name: string): void {
  currentView = `plugin:${name}`;
  hideAllViews();
  // 显示容器 + 指定面板 / Show container + specific panel
  document.getElementById('plugin-panels-container')?.classList.add('active');
  const viewEl = document.getElementById(`plugin-panel-${name}`);
  viewEl?.classList.add('active');

  // 延迟注入: 首次打开时才创建 iframe / Lazy inject: create iframe on first open
  if (viewEl && !viewEl.querySelector('iframe')) {
    const panel = pluginPanelRegistry.find((p) => p.name === name);
    if (panel) {
      const iframe = document.createElement('iframe');
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = 'none';
      iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-forms allow-modals allow-downloads');
      iframe.srcdoc = panel.html;
      viewEl.appendChild(iframe);
      // 收编窗口身份:bridge 只信任这个 WeakSet 里的 contentWindow(防 viz 卡伪造 plugin: 前缀)
      // Register window identity: bridge trusts only contentWindows in this WeakSet (viz cards can't forge the prefix)
      // 关键:sandbox iframe 未插入 DOM 前 contentWindow=null,必须 appendChild 之后再收编(顺序反了桥全死:
      // getTheme/promoList 静默无回包 → 面板深色兜底+空列表)。load 后再补一次(幂等)防时序缝隙。
      // Critical: a sandboxed iframe has no browsing context before insertion, so contentWindow is null —
      // register AFTER appendChild (wrong order killed the whole bridge). Re-register on load (idempotent).
      if (iframe.contentWindow) pluginBridgeWindows.add(iframe.contentWindow);
      iframe.addEventListener('load', () => {
        if (iframe.contentWindow) pluginBridgeWindows.add(iframe.contentWindow);
      });
    }
  }

  syncViewButtons();
}

// 插件面板通过 iframe srcdoc 运行, 需通过 postMessage 桥接 IPC
// Plugin panels run in iframe (srcdoc) — bridge IPC via postMessage
// 获取当前活动会话 ID — 如果没有选中, 自动选最近的会话
// Get active conv ID — auto-select most recent if none selected
function getActiveConvId(): string | null {
  if (selectedId && convs.has(selectedId)) return selectedId;
  // selectedId 无效或为 null, 尝试回退到最近的会话
  if (order.length > 0) {
    selectedId = order[0];
    return selectedId;
  }
  return null;
}

// 宿主主题 CSS 变量提取 — 传给 iframe 让面板跟主题 / Extract theme CSS vars for iframe
function getThemeCssVars(): Record<string, string> {
  const root = getComputedStyle(document.documentElement);
  const keys = ['--bg-side', '--bg-elev', '--bg-input', '--border', '--text', '--text-dim',
    '--text-faint', '--accent', '--accent-dim', '--danger', '--glass-bg', '--glass-blur'];
  const vars: Record<string, string> = {};
  for (const k of keys) {
    const v = root.getPropertyValue(k).trim();
    if (v) vars[k] = v;
  }
  return vars;
}

// 监听 iframe postMessage — 桥接到真实 KinetAPI
// Listen for iframe postMessage — bridge to real KinetAPI
// 身份校验:只信任「已挂载插件面板 iframe 的 contentWindow」,按窗口引用而非消息里的 source 字符串。
// Identity check: trust only contentWindow refs of mounted plugin-panel iframes — NOT the message's source string.
// 背景:viz-card 内层是模型生成的任意 HTML,可把 source 伪造成 'plugin:x';按字符串前缀放行等于
// 任意 HTML 可读会话列表/promo 数据/代发消息。2026-11-05 审计发现并修复。
// viz inner docs are model-generated HTML that can fake source:'plugin:x'; prefix matching
// would let any HTML read conversations/promo data or send messages. Fixed 2026-11-05.
const pluginBridgeWindows = new WeakSet<Window>();
// 插件面板 iframe 挂载时登记窗口引用(called from showPluginPanel)
function registerPluginBridgeWindow(w: Window): void {
  pluginBridgeWindows.add(w);
}

window.addEventListener('message', async (ev: MessageEvent) => {
  const data = ev.data;
  if (!data || typeof data !== 'object') return;
  // 只处理 plugin bridge 消息:source 字段仍须 plugin:* 格式,但真校验在窗口引用
  // Only handle plugin bridge messages — source field must still look like plugin:*, but the
  // real check is the contentWindow identity below.
  if (typeof data.source !== 'string' || !data.source.startsWith('plugin:')) return;
  const source = ev.source as (Window | null);
  if (!source || !pluginBridgeWindows.has(source)) return;

  const { id, method, args } = data;
  const replyOrigin = ev.origin; // 锁定来源 origin, 避免 '*' / Lock origin for security
  try {
    let result: unknown;
    switch (method) {
      case 'getActiveConvId':
        result = getActiveConvId();
        break;
      case 'getTheme':
        result = getThemeCssVars();
        break;
      case 'openExternal':
        // 插件 iframe(sandbox)内点外链会导航自身→srcdoc 白屏;转交宿主走 shell-open(协议白名单+系统浏览器)
        result = await api.shellOpen(String(args[0]));
        break;
      case 'send':
        result = await api.send(args[0], args[1]);
        break;
      case 'getConversations':
        result = await api.getConversations();
        break;
      // ── 推广 PR/渠道状态追踪(marketing-kit 面板)──
      case 'promoList':
        result = await api.promoList();
        break;
      case 'promoRefresh':
        result = await api.promoRefresh();
        break;
      case 'promoAdd':
        result = await api.promoAdd(args[0]);
        break;
      case 'promoRemove':
        result = await api.promoRemove(args[0]);
        break;
      case 'promoImport':
        result = await api.promoImport(args[0]);
        break;
      case 'promoExport':
        result = await api.promoExport();
        break;
      // ── 收入渠道追踪(marketing-kit 面板)──
      case 'revenueList':
        result = await api.revenueList();
        break;
      case 'revenueAdd':
        result = await api.revenueAdd(args[0]);
        break;
      case 'revenueUpdate':
        result = await api.revenueUpdate(args[0], args[1]);
        break;
      case 'revenueRemove':
        result = await api.revenueRemove(args[0]);
        break;
      case 'revenueImport':
        result = await api.revenueImport(args[0]);
        break;
      case 'revenueExport':
        result = await api.revenueExport();
        break;
      default:
        source?.postMessage({ target: data.source, id, error: `Unknown method: ${method}` }, replyOrigin);
        return;
    }
    source?.postMessage({ target: data.source, id, result }, replyOrigin);
  } catch (err) {
    source?.postMessage({ target: data.source, id, error: String(err) }, replyOrigin);
  }
});

// 转发 conversation 更新事件给所有插件 iframe (替代轮询)
// Forward conversation update events to all plugin iframes (replaces polling)
// 当对话有 turn 完成时，iframe 能立即收到通知
const pluginIframe = (): HTMLIFrameElement | null => {
  const container = document.getElementById('plugin-panels-container');
  if (!container) return null;
  // 优先返回当前可见的 iframe; 没有则返回第一个 / Prefer visible iframe; fallback first
  const visible = container.querySelector('.plugin-panel-view.active iframe');
  return (visible as HTMLIFrameElement) || container.querySelector('iframe');
};

// 向所有插件 iframe 广播事件 (多插件场景) / Broadcast to all plugin iframes
function broadcastToPlugins(msg: Record<string, unknown>): void {
  const container = document.getElementById('plugin-panels-container');
  if (!container) return;
  container.querySelectorAll('iframe').forEach((iframe) => {
    iframe.contentWindow?.postMessage(msg, '*');
  });
}

// 顶栏按钮的 active 态(📂 / ⚙):高亮当前所在视图,让用户知道点回去会切走。
function syncViewButtons(): void {
  document.getElementById('btn-wb')!.classList.toggle('active', currentView === 'workbench');
  document.getElementById('btn-settings')!.classList.toggle('active', currentView === 'settings');
}

// 侧栏底部模式按钮:用 data-mode 切换 SVG(不覆盖 textContent 保留 SVG)。
// grouped → 显示 list 图标(下一步变 flat);flat → 显示 grid 图标(下一步变 grouped)。
// 图标始终代表「点一下会变成什么」,与播放/暂停按钮同理。
function syncSidebarModeBtn(): void {
  const btn = document.getElementById('sb-mode-toggle')!;
  btn.dataset.mode = sidebarMode;
  btn.title = tr(sidebarMode === 'grouped' ? 'sidebar.modeFlat' : 'sidebar.modeGrouped');
  btn.dataset.i18nTitle = sidebarMode === 'grouped' ? 'sidebar.modeFlat' : 'sidebar.modeGrouped';
}

// ---------- workbench(项目卡片总览)----------
// 项目 = cwd,卡片显示项目下所有任务聚合的 token / 费用 / 最近活动。
// 小镇图标(Workbench 切换按钮用) / Town icon for Workbench switch button
const ICON_TOWN_BTN = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V8l5-4v17M19 21V11l-6-4"/><path d="M9 9v.01M9 12v.01M9 15v.01M9 18v.01"/></svg>';

let missionTimer: ReturnType<typeof setInterval> | null = null;
const wbRecentRefreshAt: Record<string, number> = {}; // status 事件→「最近活动」区重建的节流表(300ms)

// 单个 running 会话的进度卡:todo 进度条 + 当前步骤 + 耗时/花费
function missionCard(c: Conversation): string {  const last = c.turns[c.turns.length - 1];
  const todos = last?.todos ?? [];
  const done = todos.filter((x) => x.status === 'completed').length;
  const doing = todos.filter((x) => x.status === 'in_progress');
  const pct = todos.length ? Math.round((done / todos.length) * 100) : 0;
  const elapsed = last?.ts ? fmtElapsed(Date.now() - last.ts) : '';
  const now = doing[0]?.content ?? c.statusNote ?? '…';
  const title = c.customTitle || (c.turns[0]?.prompt.replace(/\s+/g, ' ').slice(0, 40) ?? '');
  return `<div class="mission-card" data-conv-id="${c.id}">
    <div class="mc-top"><span class="mc-title">${esc(title || '…')}</span><span class="mc-eng">${esc(engineLabel(lang, c.engine))}</span></div>
    ${todos.length ? `<div class="mc-bar"><span class="mc-bar-fill" style="width:${pct}%"></span></div><div class="mc-todo">${esc(tr('todo.card'))} ${done}/${todos.length} · ${esc(now.slice(0, 40))}</div>` : `<div class="mc-todo">${esc(now.slice(0, 60))}</div>`}
    <div class="mc-meta"><span>⏱ ${esc(elapsed)}</span>${c.cost ? `<span>$${c.cost.toFixed(4)}</span>` : ''}<span class="mc-go">${esc(tr('wb.open'))} →</span></div>
  </div>`;
}

let wbRenderScheduled = false;
// 工作台全量重建调度器:并发任务下 onConversation/status/missionTimer 会以每秒多次的
// 频率请求重建,直接执行 = innerHTML 风暴(重建整视图 + 重绑全部监听器 + scrollTop 归零)。
// 统一走 250ms 尾随节流:一串请求合并成一次,实时性够用(卡片文本秒级刷新)。
// Coalesce workbench full rebuilds: concurrent tasks trigger onConversation/status/
// missionTimer several times per second; rebuilding the whole view (innerHTML + all
// listeners + scroll reset) each time is a storm. Trailing 250ms throttle merges bursts.
function scheduleWorkbench(): void {
  if (wbRenderScheduled) return;
  wbRenderScheduled = true;
  setTimeout(() => {
    wbRenderScheduled = false;
    if (currentView === 'workbench') renderWorkbench();
  }, 250);
}

function renderWorkbench() {
  const root = document.getElementById('workbench')!;
  // 全量 innerHTML 替换会重置 scrollTop;保留视口位置,重建后恢复(内容高度缩小时浏览器自行 clamp)。
  // innerHTML replacement resets scrollTop — capture and restore it.
  const prevScroll = root.scrollTop;
  const groups = new Map<string, string[]>();
  for (const id of order) {
    const c = convs.get(id);
    if (!c) continue;
    const key = c.cwd || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(id);
  }
  const items = [...groups.entries()];
  // 项目排序:最近有活动的在前。updatedAt 优先(懒加载时 turns[last].ts 拿不到,createdAt 失真)。
  items.sort((a, b) => {
    const last = (ids: string[]): number => Math.max(0, ...ids.map((id) => convs.get(id)?.updatedAt ?? convs.get(id)?.turns.at(-1)?.ts ?? convs.get(id)?.createdAt ?? 0));
    return last(b[1]) - last(a[1]);
  });
  // ── 任务进度墙(mission control):所有 running 会话的实时卡 ──
  const running = order.map((id) => convs.get(id)).filter((c): c is Conversation => !!c && c.status === 'running');
  const wall = running.length
    ? `<div class="mission-sec"><div class="mission-head">${SVGI_SET.target(15)} ${esc(tr('wb.running'))} · ${running.length}</div><div class="mission-wall">${running.map(missionCard).join('')}</div></div>`
    : '';
  // ── 最近活动(wb.recent):全库频道按 updatedAt 倒序前 12 条;running 置顶 ──
  const RECENT_N = 12;
  const recents = order
    .map((id) => convs.get(id))
    .filter((c): c is Conversation => !!c)
    .sort((a, b) => {
      const ra = a.status === 'running' ? 1 : 0;
      const rb = b.status === 'running' ? 1 : 0;
      if (ra !== rb) return rb - ra;
      return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
    })
    .slice(0, RECENT_N);
  const recentSec = recents.length
    ? `<div class="mission-sec"><div class="mission-head">${sv.clock} ${esc(tr('wb.recent'))}</div><div class="wb-recent">${recents.map(recentRow).join('')}</div></div>`
    : `<div class="mission-sec"><div class="mission-head">${sv.clock} ${esc(tr('wb.recent'))}</div><div class="empty">${esc(tr('wb.recentEmpty'))}</div></div>`;
  root.innerHTML =
    `<div class="wb-head">
      <div class="wb-title">${esc(tr('wb.title'))}</div>
      <div class="wb-sub">${esc(tr('wb.sub'))}</div>
      <span class="wb-spacer"></span>
      <button class="ghost" id="wb-goto-town" title="${esc(tr('town.title'))}">${ICON_TOWN_BTN}</button>
      <button class="primary" id="wb-new-proj">${esc(tr('wb.newProject'))}</button>
    </div>` + wall + recentSec +
    (items.length === 0
      ? `<div class="empty">${esc(tr('wb.empty'))}</div>`
      : `<div class="wb-grid">${items.map(([cwd, ids]) => projCard(cwd, ids)).join('')}</div>`);
  document.getElementById('wb-new-proj')!.onclick = () => void newProject();
  // 最近活动行点击直达频道(同进度墙跳转逻辑:置顶 order + 选中 + 切 chat)
  root.querySelectorAll<HTMLElement>('.wb-recent-row').forEach((row) => {
    row.onclick = () => {
      const id = row.dataset.convId!;
      bgDoneConvs.delete(id);
      if (!order.includes(id)) order.unshift(id);
      selectedId = id;
      renderSidebar();
      showChat();
    };
  });
  // 进度墙点击直达会话
  root.querySelectorAll<HTMLElement>('.mission-card').forEach((card) => {
    card.onclick = () => {
      const id = card.dataset.convId!;
      bgDoneConvs.delete(id);
      if (!order.includes(id)) order.unshift(id);
      selectedId = id;
      renderSidebar();
      showChat();
    };
  });
  // running 存在时每秒刷新墙上的耗时/进度(仅 workbench 视图激活期间)
  // 走调度器节流:每秒的重建与 onConversation/status 触发的重建合并成 ≤4 次/秒,
  // 且全部带滚动恢复 —— 修前每秒 innerHTML 全量替换,滚动位置反复被打断。
  if (missionTimer) { clearInterval(missionTimer); missionTimer = null; }
  if (running.length) missionTimer = setInterval(() => { if (currentView === 'workbench') scheduleWorkbench(); else if (missionTimer) { clearInterval(missionTimer); missionTimer = null; } }, 1000);
  const townBtn = document.getElementById('wb-goto-town');
  if (townBtn) townBtn.onclick = () => showTown();
  root.querySelectorAll<HTMLElement>('.wb-card').forEach((card) => {
    const cwd = card.dataset.cwd!;
    card.querySelector<HTMLElement>('.wb-newtask')!.onclick = (e) => { e.stopPropagation(); void newTaskInProject(cwd); };
    card.querySelector<HTMLElement>('.wb-ctx')!.onclick = (e) => { e.stopPropagation(); void openContextModal(cwd); };
    card.onclick = () => void openProject(cwd);
  });
  root.scrollTop = prevScroll; // 恢复视口(内容缩短时浏览器自动 clamp)
}

function projCard(cwd: string, ids: string[]): string {
  let tokens = 0;
  let cost = 0;
  let lastTs = 0;
  let running = false;
  for (const id of ids) {
    const c = convs.get(id);
    if (!c) continue;
    tokens += c.tokens;
    cost += c.cost;
    // 最后活动时间:updatedAt(saveTurn 时主进程维护)优先;懒加载下 turns 为空,
    // turns[last].ts 不可靠 —— 旧逻辑在此场景全走 createdAt,排序失真。
    const t = c.updatedAt ?? c.turns[c.turns.length - 1]?.ts ?? c.createdAt;
    if (t > lastTs) lastTs = t;
    if (c.status === 'running') running = true;
  }
  const stats: string[] = [tr('wb.tasks', { n: ids.length })];
  if (tokens) stats.push(`${(tokens / 1000).toFixed(1)}k tok`);
  if (cost) stats.push(`$${cost.toFixed(4)}`);
  const when = lastTs ? timeAgo(lastTs) : tr('wb.noActivity');
  return `<div class="wb-card${running ? ' wb-live' : ''}" data-cwd="${esc(cwd)}">
    <div class="wb-card-head">
      <span class="wb-picon">${running ? ICON.bolt : ICON.folder}</span>
      <span class="wb-pname">${esc(projName(cwd))}</span>
      ${running ? '<span class="wb-live-dot"></span>' : ''}
      <span class="wb-spacer"></span>
      <button class="ghost wb-newtask" title="${esc(tr('wb.newTask'))}">＋</button>
    </div>
    <div class="wb-cwd">${esc(cwd || tr('wb.ungrouped'))}</div>
    <div class="wb-stats">${esc(stats.join(' · '))}</div>
    <div class="wb-last">${esc(tr('wb.last', { when }))}</div>
    <div class="wb-card-actions">
      <span class="wb-spacer"></span>
      <button class="ghost wb-ctx">${esc(tr('wb.context'))}</button>
    </div>
  </div>`;
}

// 最近活动条目:全库按 updatedAt 倒序取前 N 条频道(标题+项目+引擎+来源+时间),点击直达。
// 数据全在 renderer 内存(convs Map,head 模式含 turnCount/firstPrompt),零 IPC。
function recentRow(c: Conversation): string {
  const title = c.customTitle || c.firstPrompt?.replace(/\s+/g, ' ').slice(0, 40) || c.turns[0]?.prompt?.replace(/\s+/g, ' ').slice(0, 40) || tr('head.newConv');
  const running = c.status === 'running';
  const dot = running ? 'live' : '';
  const src = c.feishuKey ? `<span class="wr-src">${esc(tr('wb.srcFeishu'))}</span>`
    : c.wecomKey ? `<span class="wr-src">${esc(tr('wb.srcWecom'))}</span>` : '';
  const ts = c.updatedAt ?? c.createdAt;
  return `<div class="wb-recent-row${running ? ' wr-live' : ''}" data-conv-id="${c.id}">
    <span class="wr-dot ${dot}" style="${dot === 'live' ? '' : `--eng:${engineColor(c.engine)}`}"></span>
    <span class="wr-title">${esc(title)}</span>
    ${src}
    <span class="wr-proj">${esc(projName(c.cwd))}</span>
    <span class="wr-eng" style="--eng:${engineColor(c.engine)}">${esc(engineLabel(lang, c.engine))}</span>
    <span class="wr-time">${esc(timeAgo(ts))}</span>
  </div>`;
}

// 单卡增量:cost/done/error 事件时只改这一张卡的统计/时间/图标,不重建网格,保留滚动位置。
// 找不到卡(新 cwd 的首条事件先到 onConversation 之前)就 noop,下次 renderWorkbench 兜底。
function refreshWbCard(cwd: string): void {
  const card = document.querySelector<HTMLElement>(`.wb-card[data-cwd="${cssEsc(cwd)}"]`);
  if (!card) return;
  const ids = order.filter((id) => convs.get(id)?.cwd === cwd);
  let tokens = 0, cost = 0, lastTs = 0, running = false;
  for (const id of ids) {
    const c = convs.get(id);
    if (!c) continue;
    tokens += c.tokens; cost += c.cost;
    const t = c.turns[c.turns.length - 1]?.ts ?? c.createdAt;
    if (t > lastTs) lastTs = t;
    if (c.status === 'running') running = true;
  }
  const stats: string[] = [tr('wb.tasks', { n: ids.length })];
  if (tokens) stats.push(`${(tokens / 1000).toFixed(1)}k tok`);
  if (cost) stats.push(`$${cost.toFixed(4)}`);
  card.querySelector<HTMLElement>('.wb-stats')!.textContent = stats.join(' · ');
  card.querySelector<HTMLElement>('.wb-last')!.textContent =
    tr('wb.last', { when: lastTs ? timeAgo(lastTs) : tr('wb.noActivity') });
  card.querySelector<HTMLElement>('.wb-picon')!.innerHTML = running ? ICON.bolt : ICON.folder;
}

// attribute selector escaping: cwd may contain quotes / ] / backslash — escape for querySelector.
function cssEsc(s: string): string {
  return s.replace(/["\\\]]/g, '\\$&');
}

async function openProject(cwd: string): Promise<void> {
  const ids = order.filter((id) => convs.get(id)?.cwd === cwd);
  if (!ids.length) {
    void newTaskInProject(cwd);
    return;
  }
  selectedId = ids[0];
  showChat();
  renderSidebar();
}

// 新建项目:挑目录 → 在该目录建首个任务。
async function newProject(): Promise<void> {
  const dir = await api.pickDirectory();
  if (!dir) return;
  const conv = await api.newConversation(dir);
  selectedId = conv.id;
  showChat();
  renderSidebar();
  document.getElementById('composer')!.focus();
}

// 在已有项目下加任务(沿用 cwd,不重新挑目录)。
async function newTaskInProject(cwd: string): Promise<void> {
  const conv = await api.newConversation(cwd || undefined);
  selectedId = conv.id;
  showChat();
  renderSidebar();
  document.getElementById('composer')!.focus();
}

// 相对时间(本地化):刚刚 / N 分钟前 / N 小时前 / N 天前。
function timeAgo(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return tr('time.justNow');
  if (s < 3600) return tr('time.minutesAgo', { n: Math.floor(s / 60) });
  if (s < 86400) return tr('time.hoursAgo', { n: Math.floor(s / 3600) });
  return tr('time.daysAgo', { n: Math.floor(s / 86400) });
}

// ---------- 项目背景编辑器(KINET-CONTEXT.md)----------
// 用 modal + CodeEditor 全屏 + 保存/取消。空 cwd 不允许(workbench 卡片总是带 cwd)。
let contextCwd = '';
let contextEditor: CodeEditor | null = null;

// 技能源文件弹层的编辑器实例(模块级,供全局 Esc/backdrop 关闭链复用)。
// Editor instance for the skill source modal (module-level for the global close chain).
let skillEditorInstance: CodeEditor | null = null;
let skillEditing: { name: string; readOnly: boolean } | null = null;

function closeSkillEditor(): void {
  document.getElementById('skill-editor-modal')!.classList.remove('show');
  skillEditing = null;
  if (skillEditorInstance) { skillEditorInstance.destroy(); skillEditorInstance = null; }
}

async function openContextModal(cwd: string): Promise<void> {
  if (!cwd) return;
  contextCwd = cwd;
  const modal = document.getElementById('context-modal')!;
  const host = document.getElementById('cm-editor-host')!;
  const cwdLabel = document.getElementById('cm-cwd')!;
  const status = document.getElementById('cm-status')!;
  cwdLabel.textContent = cwd;
  status.textContent = '';

  // 每次打开重建编辑器（确保干净状态）
  if (contextEditor) { contextEditor.destroy(); contextEditor = null; }
  contextEditor = new CodeEditor(host, { lang: 'markdown', autoHeight: false });
  contextEditor.value = '…';
  modal.classList.add('show');
  const r = await api.readContext(cwd);
  contextEditor.value = r.ok ? r.content ?? '' : '';
  if (!r.ok) status.textContent = r.error ?? '';
  contextEditor.focus();
}

async function saveContext(): Promise<void> {
  if (!contextCwd || !contextEditor) return;
  const status = document.getElementById('cm-status')!;
  status.textContent = '…';
  const r = await api.writeContext(contextCwd, contextEditor.value);
  status.textContent = r.ok ? tr('wb.saved') : tr('wb.saveErr', { msg: r.error ?? '' });
}

function closeContextModal(): void {
  contextCwd = '';
  document.getElementById('context-modal')!.classList.remove('show');
}

// ---------- 上下文检查器 (Context Inspector) ----------
// 查看 / 编辑 Direct 引擎的 directHistory —— 实际发给 LLM 的消息列表。
// 支持展开折叠每条消息、编辑 content、删除、上下移动、新增。

let ctxInspConvId = '';
let ctxInspHistory: ChatMsg[] = [];
let ctxInspEngine: EngineKind = 'direct';

async function openCtxInspector(convId: string): Promise<void> {
  ctxInspConvId = convId;
  const modal = document.getElementById('ctx-inspector-modal')!;
  const status = document.getElementById('ctx-insp-status')!;
  status.textContent = tr('ctxInsp.loading');
  modal.classList.add('show');
  const r = await api.getDirectHistory(convId);
  if (!r.ok) {
    status.textContent = r.error ?? tr('ctxInsp.loadFail');
    ctxInspHistory = [];
    const editor0 = document.getElementById('ctx-insp-editor') as HTMLTextAreaElement;
    editor0.value = '[]';
    return;
  }
  ctxInspHistory = r.history ?? [];
  ctxInspEngine = r.engine ?? 'direct';
  // token 进度条
  const tokEl = document.getElementById('ctx-insp-tokens')!;
  const barFill = document.getElementById('ctx-insp-bar-fill')!;
  const pct = r.modelMax ? Math.min(100, Math.round(((r.tokens ?? 0) / r.modelMax) * 100)) : 0;
  tokEl.textContent = `${((r.tokens ?? 0) / 1000).toFixed(1)}k / ${((r.modelMax ?? 128000) / 1000).toFixed(0)}k (${pct}%)`;
  barFill.style.transform = 'scaleX(' + (pct / 100) + ')';
  barFill.className = 'ctx-insp-bar-fill' + (pct > 80 ? ' danger' : pct > 60 ? ' warn' : '');
  // 引擎标签
  const engEl = document.getElementById('ctx-insp-engine')!;
  engEl.textContent = engineLabel(lang, ctxInspEngine);
  status.textContent = '';
  // 把 history 序列化到 textarea
  const editor = document.getElementById('ctx-insp-editor') as HTMLTextAreaElement;
  editor.value = JSON.stringify(ctxInspHistory, null, 2);
}

function closeCtxInspector(): void {
  ctxInspConvId = '';
  ctxInspHistory = [];
  document.getElementById('ctx-inspector-modal')!.classList.remove('show');
}

// 提取消息完整文本(给编辑 textarea 用) — 保留给其他模块可能使用
// 消息预览 — 已废弃,上下文检查器改用 JSON 编辑器

// 添加一条新消息到编辑器末尾(默认 role=user)
function addCtxMsg(): void {
  const editor = document.getElementById('ctx-insp-editor') as HTMLTextAreaElement;
  try {
    const arr = JSON.parse(editor.value || '[]') as ChatMsg[];
    arr.push({ role: 'user', content: '' });
    editor.value = JSON.stringify(arr, null, 2);
    editor.scrollTop = editor.scrollHeight;
  } catch { /* 如果当前内容不是合法 JSON 就忽略 */ }
}

async function saveCtxInspector(): Promise<void> {
  const status = document.getElementById('ctx-insp-status')!;
  if (!ctxInspConvId) return;
  // 从 textarea 解析 JSON
  const editor = document.getElementById('ctx-insp-editor') as HTMLTextAreaElement;
  try {
    ctxInspHistory = JSON.parse(editor.value || '[]');
  } catch (e) {
    status.textContent = tr('ctxInsp.jsonErr', { msg: (e as Error).message });
    return;
  }
  status.textContent = tr('ctxInsp.saving');
  const r = await api.saveDirectHistory(ctxInspConvId, ctxInspHistory);
  if (r.ok) {
    status.textContent = tr('ctxInsp.saved');
    // 刷新 token 统计
    const hr = await api.getDirectHistory(ctxInspConvId);
    if (hr.ok) {
      const tokEl = document.getElementById('ctx-insp-tokens')!;
      const barFill = document.getElementById('ctx-insp-bar-fill')!;
      const pct = hr.modelMax ? Math.min(100, Math.round(((hr.tokens ?? 0) / hr.modelMax) * 100)) : 0;
      tokEl.textContent = `${((hr.tokens ?? 0) / 1000).toFixed(1)}k / ${((hr.modelMax ?? 128000) / 1000).toFixed(0)}k (${pct}%)`;
      barFill.style.transform = 'scaleX(' + (pct / 100) + ')';
      barFill.className = 'ctx-insp-bar-fill' + (pct > 80 ? ' danger' : pct > 60 ? ' warn' : '');
    }
    setTimeout(() => { status.textContent = ''; }, 2000);
  } else {
    status.textContent = tr('ctxInsp.saveFail', { msg: r.error ?? '' });
  }
}

// IME 组合期间跳过 autosize:每次 input 事件同步读 scrollHeight 会强制 reflow,
// 中文拼音逐字母触发 → 组合期间高频 reflow 叠加渲染进程繁忙时阻塞 IME 消息泵,
// 表现为输入框"打不出字"。compositionend 后补一次即可。
// Skip autosize during IME composition — sync scrollHeight read forces reflow per
// keystroke; under streaming load this blocks the IME pump and freezes typing.
let autosizeSkip = false;
document.getElementById('composer')?.addEventListener('compositionstart', () => { autosizeSkip = true; });
document.getElementById('composer')?.addEventListener('compositionend', () => {
  autosizeSkip = false;
  autosize(document.getElementById('composer') as HTMLTextAreaElement);
});
function autosize(el: HTMLTextAreaElement) {
  const isComposer = el.id === 'composer';
  if (autosizeSkip && isComposer) return;
  el.style.height = 'auto';
  // 空内容时用最小高度,避免 padding/border 撑大 / Use min-height for empty content
  const h = el.value ? Math.min(el.scrollHeight, 240) : 44;
  el.style.height = h + 'px';
}

// ---------- slash skill menu (Direct only) ----------
// Typing /<name> in the composer opens a filterable list of skills from ~/.claude/skills +
// ~/.codex/skills. Pick (Enter/click) inserts "/name " — sending it makes the Direct engine
// inject that skill's body. Non-Direct conversations never show the menu.
// 技能列表带 TTL 缓存:main 端 listSkills 已按目录 mtime 哨兵自动重扫(建完技能立即可见),
// renderer 这层的缓存只为避免每次敲 / 都走一次 IPC;30s TTL 内复用,过期重拉。
// 之前是"拉一次永不更新"——新建技能要重启 app 才出现在 slash 菜单(2026-09-14 反馈)。
// Skills list with TTL cache: main-side rescans on mtime change automatically;
// this layer only spares an IPC per keystroke. Previously fetched once and never
// refreshed — new skills required an app restart to show up in the slash menu.
const SKILLS_TTL_MS = 30_000;
let skillsFetchedAt = 0;
async function ensureSkills(): Promise<SkillInfo[]> {
  if (!skills.length || Date.now() - skillsFetchedAt > SKILLS_TTL_MS) {
    skills = await api.listSkills();
    skillsFetchedAt = Date.now();
  }
  return skills;
}

function handleSlash(composer: HTMLTextAreaElement): void {
  const conv = selectedId ? convs.get(selectedId) : undefined;
  const v = composer.value;
  // Only while the user is still typing the name token (no space yet) and only for Direct family.
  if (!conv || (conv.engine !== 'direct' && conv.engine !== 'directV2' && conv.engine !== 'directV3' && conv.engine !== 'directV4' && conv.engine !== 'directV5') || !v.startsWith('/') || /\s/.test(v.slice(1))) {
    closeSlash();
    return;
  }
  void openSlash(v.slice(1).toLowerCase());
}

// slash skill 菜单的分类标签(中英双语 → category key)。
// 用户输入 /营销 或 /marketing 都能匹配到分类。
const SLASH_CATEGORY_MAP: { key: string; labels: string[] }[] = [
  { key: 'marketing', labels: ['营销', 'marketing', '推广', '文案'] },
  { key: 'design',    labels: ['设计', 'design', 'ui', 'ux'] },
  { key: 'dev',       labels: ['开发', 'dev', 'code', '编程'] },
  { key: 'review',    labels: ['审查', 'review', 'qa', '审计'] },
  { key: 'docs',      labels: ['文档', 'docs', 'document', '报告'] },
  { key: 'ops',       labels: ['运维', 'ops', 'deploy', '部署'] },
  { key: 'media',     labels: ['媒体', 'media', '视频', 'video'] },
];

// 分类中文标签(渲染标签栏用)。
const SLASH_CATEGORY_LABELS: Record<string, string> = {
  marketing: '营销', design: '设计', dev: '开发', review: '审查',
  docs: '文档', ops: '运维', media: '媒体', other: '其它',
};

async function openSlash(q: string): Promise<void> {
  // 内置斜杠命令(不是 skill 文件,而是 app 硬编码的快捷指令)。
  const builtin: SkillInfo[] = [
    { name: 'goal', description: '设置会话目标(持续注入 systemPrompt,引导整个会话方向)', type: 'command', source: 'builtin' },
  ];
  const all = [...builtin, ...(await ensureSkills())];

  // 检查输入是否匹配某个分类标签(如 /营销 /marketing /dev)。
  const qLower = q.toLowerCase();
  const catMatch = SLASH_CATEGORY_MAP.find((c) => c.labels.some((l) => l.toLowerCase() === qLower));
  if (catMatch) {
    // 精确匹配分类 → 按分类筛选(不做 name 搜索)。
    slashCategory = catMatch.key;
    slashItems = all.filter((s) => s.category === catMatch.key)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 50);
  } else {
    // 模糊搜索:name + description + category 都参与匹配。
    slashCategory = null;
    slashItems = all
      .filter((s) => {
        const text = `${s.name} ${s.description} ${s.category ?? ''}`.toLowerCase();
        return text.includes(qLower);
      })
      .sort((a, b) => {
        const ai = a.name.toLowerCase().startsWith(qLower) ? 0 : 1;
        const bi = b.name.toLowerCase().startsWith(qLower) ? 0 : 1;
        return ai - bi || a.name.localeCompare(b.name);
      })
      .slice(0, 50);
  }
  slashIndex = 0;
  renderSlash();
}

function renderSlash(): void {
  // 分类标签栏:统计 all skills 里有哪些分类,渲染可点击标签。
  const allCats = new Set<string>();
  for (const s of skills) { if (s.category) allCats.add(s.category); }
  const catBar = [...allCats].sort().map((cat) => {
    const active = slashCategory === cat ? ' active' : '';
    const label = SLASH_CATEGORY_LABELS[cat] ?? cat;
    return `<button class="slash-cat${active}" data-cat="${esc(cat)}">${esc(label)}</button>`;
  }).join('');
  const catBarHtml = catBar
    ? `<div class="slash-cats"><button class="slash-cat${slashCategory === null ? ' active' : ''}" data-cat="">${esc(tr('skill.allCats'))}</button>${catBar}</div>`
    : '';

  if (!slashItems.length) {
    slashMenu.innerHTML = catBarHtml + '<div class="slash-empty">' + esc(tr('skill.noMatch')) + '</div>';
    slashMenu.hidden = false;
    bindSlashCats();
    return;
  }
  slashMenu.innerHTML = catBarHtml + slashItems
    .map(
      (s, i) =>
        `<div class="slash-item${i === slashIndex ? ' active' : ''}" data-i="${i}">` +
        `<span class="slash-name">${esc(s.name)}` +
        `<span class="slash-tag">${s.source}·${s.type}${s.category ? '·' + (SLASH_CATEGORY_LABELS[s.category] ?? s.category) : ''}</span></span>` +
        `<span class="slash-desc">${esc(s.description)}</span></div>`,
    )
    .join('');
  slashMenu.hidden = false;
  slashMenu.querySelectorAll<HTMLElement>('.slash-item').forEach((el) => {
    el.onclick = () => {
      const s = slashItems[Number(el.dataset.i)];
      if (s) pickSlash(s.name);
    };
  });
  bindSlashCats();
}

/** 绑定分类标签栏的点击事件:点击后筛选该分类,但不改变输入框内容。
 *  关键:用 mousedown + slashHolding flag 阻止 blur 关闭菜单。
 *  - onmousedown 设 flag → composer blur 定时器看到 flag=true 不执行 closeSlash
 *  - mouseup/click 后恢复 flag
 *  - preventDefault 阻止 button 抢焦点(双保险)
 */
function bindSlashCats(): void {
  slashMenu.querySelectorAll<HTMLElement>('.slash-cat').forEach((btn) => {
    btn.onmousedown = (e) => {
      e.preventDefault();
      slashHolding = true;     // 抑制 blur 的 closeSlash
      const cat = btn.dataset.cat || '';
      slashCategory = cat || null;
      const all = [
        { name: 'goal', description: '设置会话目标', type: 'command' as const, source: 'builtin' as const },
        ...skills,
      ];
      if (slashCategory) {
        slashItems = all.filter((s) => s.category === slashCategory)
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 50);
      } else {
        slashItems = all.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 50);
      }
      slashIndex = 0;
      renderSlash();
      // 恢复 flag,让后续正常 blur 能关菜单
      setTimeout(() => { slashHolding = false; }, 20);
    };
  });
}

function moveSlash(delta: number): void {
  if (!slashItems.length) return;
  slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
  renderSlash();
  slashMenu.querySelector<HTMLElement>('.slash-item.active')?.scrollIntoView({ block: 'nearest' });
}

function pickSlash(name?: string): void {
  const pick = name ?? slashItems[slashIndex]?.name;
  if (!pick) return;
  const composer = document.getElementById('composer') as HTMLTextAreaElement;
  composer.value = `/${pick} `;
  closeSlash();
  composer.focus();
  composer.setSelectionRange(composer.value.length, composer.value.length);
  autosize(composer);
}

function closeSlash(): void {
  slashMenu.hidden = true;
}

// ---------- 文件附件(📎 选 / 拖入多个)----------
// ponytail: 只读文本文件,内容用代码块拼进 prompt。二进制(图片/PDF/压缩包/音视频等)按扩展名跳过 ——
// 非 UTF-8 / 二进制无法纯文本喂模型;要支持图片得走多模态消息,标 TODO。
const BIN_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|rar|7z|exe|dll|so|dylib|class|jar|mp[34]|mov|avi|wav|flac|ogg|webm|ttf|otf|woff2?|eot|psd|ai|sketch|app|dmg|iso|db|sqlite?|node|xlsx?|docx?|pptx?|csv\.gz|tsv\.gz)$/i;

function isTextFile(name: string): boolean {
  return !BIN_EXT.test(name);
}

function readTextTruncated(f: File, max: number): Promise<string> {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => {
      const text = String(r.result ?? '');
      resolve(text.length > max ? text.slice(0, max) + '\n…[截断]' : text);
    };
    r.onerror = () => resolve('[读取失败]');
    // 只读开头 max*4 字节(留余量给多字节字符)—— 否则几 MB 的大文件会被整个读进内存,卡住/失败。
    r.readAsText(f.slice(0, max * 4));
  });
}

async function addFiles(files: File[]): Promise<void> {
  // 先收集结果,循环结束后统一渲染 / 提示,避免 alert 在循环中阻塞 UI。
  // Collect results first, render/alert once after loop — avoids blocking UI mid-iteration.
  const newImages: { name: string; dataUrl: string }[] = [];
  const newTexts: { name: string; content: string }[] = [];
  const skipped: { name: string; reason: string }[] = [];

  for (const f of files) {
    if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name)) {
      // 图片附件 → base64 data URL(多模态) / Image attachment → base64 data URL (multimodal)
      if (f.size > 10 * 1024 * 1024) { skipped.push({ name: f.name, reason: '>10MB' }); continue; }
      const dataUrl = await fileToDataUrl(f);
      if (dataUrl) {
        newImages.push({ name: f.name, dataUrl });
      } else {
        skipped.push({ name: f.name, reason: 'read error' });
      }
    } else if (isTextFile(f.name)) {
      newTexts.push({ name: f.name, content: await readTextTruncated(f, 20000) });
    } else {
      // 二进制非图片文件:不支持纯文本读取,提示用户 / Binary non-image: can't read as text, notify user
      skipped.push({ name: f.name, reason: 'binary' });
    }
  }

  imageAttachments.push(...newImages);
  attachments.push(...newTexts);
  renderAttach();

  if (skipped.length) {
    const detail = skipped.map((s) => `  • ${s.name} (${s.reason})`).join('\n');
    uxToast.info(tr('toast.skippedFiles', { list: detail }));
  }
}

// File → base64 data URL(用于图片附件) / File → base64 data URL (for image attachments)
// 带 5 秒超时:防止畸形 / 过大文件导致 FileReader 永不回调,UI 卡死。
// 5s timeout: prevents malformed / oversized files from hanging FileReader forever.
function fileToDataUrl(f: File): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const r = new FileReader();
    const timer = setTimeout(() => {
      if (!done) { done = true; resolve(''); }
    }, 5000);
    r.onload = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(String(r.result ?? ''));
    };
    r.onerror = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve('');
    };
    r.readAsDataURL(f);
  });
}

function renderAttach(): void {
  const row = document.getElementById('attach-row')!;
  const fileChips = attachments
    .map((a, i) => `<span class="chip"><span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:3px"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg> ${esc(a.name)}</span><span class="chip-x" data-kind="file" data-i="${i}">×</span></span>`)
    .join('');
  const imgChips = imageAttachments
    .map((a, i) => `<span class="chip img-chip"><img src="${a.dataUrl}" alt="${esc(a.name)}" width="32" height="32" loading="lazy" /><span class="chip-x" data-kind="img" data-i="${i}">×</span></span>`)
    .join('');
  row.innerHTML = fileChips + imgChips;
  row.querySelectorAll<HTMLElement>('.chip-x').forEach((x) => {
    x.setAttribute('role', 'button');
    x.setAttribute('tabindex', '0');
    x.setAttribute('aria-label', tr('a11y.removeAttachment'));
    x.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); x.click(); }
    });
    x.onclick = () => {
      const idx = Number(x.dataset.i);
      if (x.dataset.kind === 'img') imageAttachments.splice(idx, 1);
      else attachments.splice(idx, 1);
      renderAttach();
    };
  });
  // 附件增删会改变 #input 高度(--input-h 变量由 observer 自动同步),
  // #input 在滚动容器外,不需要也不应该动聊天滚动条 —— 看历史的用户
  // 加个附件就被拽到底部是纯 bug。此处原 scrollDownForce() 已删。
  // Attach changes resize #input (outside the scroll container); the CSS var
  // observer handles positioning. Never touch chat scroll here.
}

// @文件引用:解析正文里的 @path,经 main 读 cwd 内文件(@ 前需非单词字符以避开 email)。返回读到的 + 失败的。
async function resolveAtFiles(text: string, cwd: string): Promise<{ files: { name: string; content: string }[]; missing: string[] }> {
  // @ 引用必须含 / 或 . 才当文件路径解析(如 src/main/engines.ts、README.md)。
  // 否则粘贴的 Swift/ObjC 崩溃日志里的 @callee_guaranteed/@objc/@Sendable 等符号会被误判成缺失文件弹 toast。
  // Only treat @token as a path if it contains / or . — bare symbols in pasted
  // crash logs (@callee_guaranteed, @objc…) must not trigger missing-file toasts.
  const rels = [...new Set([...text.matchAll(/(?<![\w@])@([\w./\\-]*[./][\w./\\-]*)/g)].map((m) => m[1]))];
  const files: { name: string; content: string }[] = [];
  const missing: string[] = [];
  for (const rel of rels) {
    if (!isTextFile(rel)) continue;
    const r = await api.readFile(rel, cwd);
    if (r.ok && r.content != null) files.push({ name: rel, content: r.content });
    else missing.push(rel);
  }
  return { files, missing };
}

// Suggestions for the model picker's datalist (Direct only). Free-typing any id still works.
const MODEL_HINTS = [
  'glm-5.2', 'glm-4.6', 'glm-4-plus',
  'deepseek-chat', 'deepseek-reasoner',
  'qwen-max', 'qwen-plus', 'qwen-long',
  'claude-sonnet-5', 'claude-haiku-4-5-20251001',
];

async function fillModelHints(): Promise<void> {
  const dl = document.getElementById('model-list')!;
  const opts: string[] = [];
  try {
    const s = await api.getSettings();
    // 全局默认模型 / Global default model
    if (s.model) opts.push(s.model);
    // 配置档里的模型 / Models from saved profiles
    for (const p of s.modelProfiles || []) {
      if (p.model && !opts.includes(p.model)) opts.push(p.model);
    }
    // subAgentModel 如果配了 / Configured sub-agent model
    if (s.subAgentModel && !opts.includes(s.subAgentModel)) opts.push(s.subAgentModel);
  } catch { /* ignore */ }
  // 如果用户没配过任何模型,回退到内置列表 / Fallback to built-in hints
  if (opts.length === 0) opts.push(...MODEL_HINTS);
  dl.innerHTML = opts.map((m) => `<option value="${esc(m)}"></option>`).join('');
  // 同时填充 profile-select 下拉(从 settings 读取已保存的配置档)
  await fillProfileSelect();
}

/** 填充聊天界面的配置档下拉。返回当前 profiles 列表(给调用方用)。 */
async function fillProfileSelect(): Promise<any[]> {
  const sel = document.getElementById('profile-select') as HTMLSelectElement | null;
  if (!sel) return [];
  const s = await api.getSettings();
  const profiles = s.modelProfiles || [];
  sel.innerHTML = '<option value="">(默认配置)</option>' +
    profiles.map((p: any) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  sel.style.display = profiles.length > 0 ? '' : 'none';
  // 填充完成后重新渲染 head,确保 model-input 和 profile-select 的显隐同步(修复启动竞态)
  renderHead(selectedId ? convs.get(selectedId) : undefined);
  return profiles;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 用户气泡 inline markdown:先 HTML 转义,再应用 inline 格式(code/link/bold/del)。
// 不渲染 block 级(标题/列表/代码块),保持用户消息的简洁气泡形态。
// Inline-only markdown for user bubbles: escape first, then apply inline formatting.
// UI 层防御:超长 prompt(如误贴整份崩溃报告/日志,可达数 MB)若全文 innerHTML 进
// pre-wrap 气泡,布局引擎要测量几万行 → 主线程卡死 + 渲染进程 OOM 崩溃。
// 这里截断的只是显示层;数据不动,复制按钮仍取 t.prompt 全文。
// UI guard: megabyte-scale pastes would freeze layout for tens of thousands of lines.
// Display-only clip — the copy button still copies the full t.prompt.
const UI_TEXT_LIMIT = 5000;
function clipForUi(s: string): string {
  if (s.length <= UI_TEXT_LIMIT) return s;
  const omitted = s.length - UI_TEXT_LIMIT;
  return s.slice(0, UI_TEXT_LIMIT) + `\n\n… [${tr('ui.omitted', { n: String(omitted) })}]`;
}

// ── assistant answer 渲染:折叠 + 展开全文 ──
// prompt 用 5000 硬截断(clipForUi);answer 是任务产出主体,给更宽的头部(30K)+
// 「展开全文」按钮:默认只渲染头部,点击才做全量 md()(超大块配合 markdown.ts 的
// 高亮跳过护栏)。收起可折回,释放 DOM/内存。
// Answers render a 30K head by default with an "expand" button — full md() runs
// only on demand; collapse folds back to the head to release DOM/memory.
const ANSWER_HEAD_LIMIT = 30_000;
// 思维链流式期只渲染尾部 6K(头部中间推导价值低);done 后全量展示。
const REASONING_TAIL_LIMIT = 6_000;
// ── 可视化卡片装载(viz-card):innerHTML 里出现 viz-frame 占位后,真正建 iframe ──
// Viz-card mount: after an innerHTML swap the placeholder <div class="viz-frame">
// needs a live sandboxed <iframe> re-attached (innerHTML assignment destroys the
// previous one). Height auto-fits content; streaming-safe (cheap to re-run).
// 启动动画选择器的 <option> 列表:内置两款 + 已装插件各一项(插件名走 splash-options 快照注入的全局)。
function splashOptionTags(current: string): string {
  const builtin = [
    { value: 'default', label: 'Nebula · 星云脉冲' },
    { value: 'orbit', label: 'Orbit · 轨道环' },
  ];
  const plug: string[] = (window as any).__pluginSplashNames ?? [];
  const opts = [
    `<option value="none" ${current === 'none' ? 'selected' : ''}>${tr('settings.splash.none')}</option>`,
    ...builtin.map((b) => `<option value="${b.value}" ${current === b.value ? 'selected' : ''}>${b.label}</option>`),
    ...plug.map((n) => `<option value="plugin:${n}" ${current === `plugin:${n}` ? 'selected' : ''}>${tr('settings.splash.plugin')} · ${n}</option>`),
  ];
  return opts.join('');
}

function mountVizFrames(root: ParentNode): void {
  // 契约:markdown.ts 的 renderVizCard 发 iframe.viz-frame[data-viz-src="vizcard://N"],
  // 真实源码在兄弟 <details.viz-src> 的 <code> 里(HTML 转义)。这里读出 → blob URL → 喂 iframe。
  // Contract: the iframe placeholder carries vizcard://N; the escaped source lives in
  // the sibling details>code. We unescape → blob: URL → iframe.src (CSP frame-src allows blob:).
  const frames = root.querySelectorAll<HTMLIFrameElement>('iframe.viz-frame[data-viz-src]');
  for (const iframe of Array.from(frames)) {
    if (iframe.dataset.vizMounted === '1') continue; // 幂等:重挂载跳过
    const card = iframe.closest('.viz-card');
    const code = card?.querySelector<HTMLElement>('.viz-src code');
    if (!card || !code) continue;
    iframe.dataset.vizMounted = '1';
    // 唯一 id:跨域 sandbox 下 contentWindow 与 ev.source 不全等,高度/外链回写
    // 靠「消息带 id → 宿主按 id 精确找 frame」,不靠窗口引用比对。
    // Unique id: cross-origin contentWindow identity is unreliable; the inner doc
    // echoes this id in its postMessage so the host can locate the exact frame.
    const fid = `viz-${Math.random().toString(36).slice(2, 10)}`;
    iframe.dataset.vizId = fid;
    // textContent 永不为 null(DOM 属性),失败只可能是空 code → 空文档,不抛错
    let html = decodeHTMLEntities(code.textContent || '');
    // 内层首个 h1-h3 提为卡片标题;没有则保留 i18n 默认「可视化卡片」
    // Promote the first inner h1-h3 to the card title; fallback stays i18n default.
    const titleEl = card.querySelector<HTMLElement>('[data-viz-title]');
    if (titleEl) {
      const m = html.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
      if (m) {
        const plain = decodeHTMLEntities(m[1].replace(/<[^>]+>/g, '')).trim();
        if (plain) { titleEl.textContent = plain.slice(0, 60); titleEl.removeAttribute('data-i18n'); }
      }
    }
    // 留白治理改由内层实报内容宽(handler viz-narrow 收敛),不再猜类名。
    // Gutter handling moved to inner-reported content width (no class-name guessing).
    let url = 'about:blank';
    try {
      url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    } catch { /* 反序列化失败 → 白卡壳仍在,源码可查 */ }
    iframe.src = url;
    // 高度自适应:sandbox 无 allow-same-origin,读不到内层 scrollHeight,
    // 由内层脚本 postMessage({type:'viz-height',id,h}) 上报。
    // 只量 body 系高度:documentElement.scrollHeight 在内容不满屏时=视口高,
    // 宿主写回后再触发 resize → 正反馈死循环(每次 +8 直到上限)。
    // ⚠️ 100vh 正反馈(2026-11-07 用户截图「卡片下面一大片空白」):
    //   模型生成的卡片 HTML 常带 body{min-height:100vh} 或顶层 wrapper 100vh。
    //   body 被拉到当前 iframe 视口高 → 上报值随宿主写回逐轮 +8,一路顶到
    //   宿主 720px 上限 → 真实内容上方一大段空白被封进卡片。
    //   修法:量高前临时中和「撑满视口」类样式(根/body 的 height/min-height
    //   内联置 auto + 子树所有 vh 单位改写),量完立刻恢复,上报真实内容高。
    // Height auto-fit: the injected boot reports body height via postMessage.
    // NEVER use documentElement.scrollHeight — it equals viewport height when
    // content is shorter, causing a +8px feedback loop until the 720 cap.
    // 100vh feedback: model-generated cards often carry body{min-height:100vh};
    // body then stretches to the CURRENT iframe viewport → reported height grows
    // +8px per round-trip until the host cap → huge blank area inside the card.
    // Fix: inject a temporary <style> that forces natural heights everywhere
    // (!important beats inline styles too), measure, then remove it — the doc
    // returns to its authored look while we report the true content height.
    // (Per-element getComputedStyle detection is unreliable: Chrome resolves
    // min-height:100vh to used px, so /vh/ tests never match. el.style /
    // CSSOM getPropertyValue instead return the AUTHORED text "100vh".)
    // 策略 / Strategy: ① root override(html/body 强制自然高,永安全);
    // ② 全树 scrub 仅含 vh/svh/dvh/lvh 的 height 声明(内联 style + CSSOM 规则,
    //    authored 值可判 vh;量完同步还原 —— 同一 JS task 内无重绘,无闪烁)。
    //    不动 px 固定高(图表 canvas 容器等),100vh 正反馈源被精确切除。
    // ⚠️ 内容宽必须用 width:max-content 量,绝不能是 fit-content(2026-11-24「卡片
    //   一直不停地变宽」的根因):fit-content = min(max-content, 可用宽),iframe 被
    //   收窄后流体内容量回来的就是"刚给它的那个宽度",宿主再 +2 写回 → 每轮 +2px
    //   一路顶到满宽。max-content 与可用宽无关,写回不会让下次测量变大,成不了环。
    // Measure content width with max-content, NEVER fit-content: fit-content is
    // min(max-content, available), so a narrowed frame echoes back the width we
    // just gave it and the host adds +2px every round-trip → card creeps wider
    // until it fills the row. max-content is viewport-independent ⇒ no loop.
    const boot = `(function(){function r(){var b=document.body;if(!b)return;var de=document.documentElement;var quirks=!!(de&&de.compatMode==='BackCompat');var st0=document.createElement('style');st0.textContent='html::-webkit-scrollbar,body::-webkit-scrollbar{width:0!important;height:0!important}html{scrollbar-width:none!important}';if(document.head)document.head.appendChild(st0);var st=document.createElement('style');st.textContent='html,body{height:auto!important;min-height:0!important;max-height:none!important}';document.head.appendChild(st);var touched=[];var rxG=/[\\d.]+(?:svh|dvh|lvh|vh)/g,rxT=/[\\d.]+(?:svh|dvh|lvh|vh)/;function scrub(style){if(!style)return;var props=['min-height','height','max-height'];for(var k=0;k<3;k++){var p=props[k],v=style.getPropertyValue(p);if(v&&rxT.test(v)){touched.push([style,p,style.getPropertyPriority(p),v]);var rep=p==='min-height'?'0px':(p==='max-height'?'none':'auto');style.setProperty(p,v.replace(rxG,rep),style.getPropertyPriority(p));}}}try{var ss=document.styleSheets;for(var i=0;i<ss.length;i++){var rules=null;try{rules=ss[i].cssRules}catch(e){continue}if(!rules)continue;for(var j=0;j<rules.length;j++){var ru=rules[j];if(ru&&ru.style)scrub(ru.style);}}}catch(e){}var all=b.querySelectorAll('*');for(var i2=0;i2<all.length;i2++)scrub(all[i2].style);var h=quirks?b.offsetHeight:Math.max(b.offsetHeight,b.scrollHeight);var prevW=b.style.width;b.style.width='max-content';var w=b.offsetWidth||0;b.style.width=prevW;for(var j2=touched.length-1;j2>=0;j2--){var t=touched[j2];t[0].setProperty(t[1],t[3],t[2]);}st.remove();parent.postMessage({type:'viz-height',id:'${fid}',h:h,w:w},'*')}window.addEventListener('resize',r);if(document.readyState==='complete')r();else document.addEventListener('DOMContentLoaded',r);setTimeout(r,60);setTimeout(r,400);})();`;
    // 把 boot 脚本插到 </head>(无 head 则开头),不打断原文档结构
    // ⚠️ quirks mode 撑高(2026-11-07 截图「卡片下面一大片白」第二根因):
    //   碎片卡(<div…> 无 DOCTYPE/无 <html>)进 blob → BackCompat。
    //   quirks 下 body.scrollHeight=视口高 → 上报 741 → 宿主 clamp 720,
    //   内容仅 ~280 → 下半全白。统一给碎片包标准壳,全部卡片走 standards。
    //   (模型写 <html>… 不带 DOCTYPE 的文档卡同样 quirks → boot 里有
    //   compatMode 兜底量化,双保险。)
    // Quirks-mode inflation (2nd root cause of the blank-bottom card):
    // fragment cards enter BackCompat where body.scrollHeight == viewport
    // height → reported 741 → clamped 720 while content is ~280. Wrap
    // fragments in a standards shell so every card renders in standards mode.
    if (!/<html[\s>]/i.test(html)) {
      html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0">${html}</body></html>`;
    }
    const fed = /<\/head>/i.test(html)
      ? html.replace(/<\/head>/i, `<script>${boot}</script></head>`)
      : `<script>${boot}</script>` + html;
    try {
      const finalUrl = URL.createObjectURL(new Blob([fed], { type: 'text/html' }));
      URL.revokeObjectURL(url); // 用带上报脚本的版本
      iframe.src = finalUrl;
    } catch { /* 极端字符异常 → 退回未注入版 */ }
    // 主题透传 + 兜底高度(内层上报前先给个合理值,避免 0 高闪烁)
    iframe.style.height = '160px';
    iframe.addEventListener('load', () => {
      try {
        const win2 = iframe.contentWindow;
        const doc2 = win2?.document;
        if (win2 && doc2?.documentElement) {
          const dark = document.documentElement.classList.contains('theme-dark') || !document.documentElement.classList.contains('theme-light');
          doc2.documentElement.dataset.theme = dark ? 'dark' : 'light';
        }
      } catch { /* sandbox 跨域读不到就跳过(上报脚本已随文档自适配) */ }
    });
    // ── 卡片头操作条:下载 HTML / 下载图片 / 复制代码 / 查看代码 ──
    // Card header actions: download HTML / export as image / copy source / view source.
    const fileBase = `viz-${fid}.html`;
    const dlBtn = card.querySelector<HTMLButtonElement>('[data-viz-dl]');
    if (dlBtn) dlBtn.onclick = () => {
      // a[download] + blob URL:renderer 本地落盘,不经过 Node
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      a.download = fileBase;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      uxToast.ok(tr('viz.downloaded', { name: fileBase }));
    };
    const dlImgBtn = card.querySelector<HTMLButtonElement>('[data-viz-dlimg]');
    if (dlImgBtn) dlImgBtn.onclick = () => {
      // 拍帧通路:离屏 BrowserWindow 渲染同一份 HTML → capturePage → PNG。
      // (SVG foreignObject 方案实测不可行:整份 HTML 文档塞进 <img> 上下文
      //  是非法 XML 且 Chromium 对 img 内 foreignObject 支持不可靠;旧
      //  img.src = iframe.src 更是必挂 —— blob 里是 HTML 文档。)
      // Snapshot path: an offscreen BrowserWindow renders the same HTML,
      // then capturePage → PNG. (SVG foreignObject failed in practice;
      // the old `img.src = iframe.src` never worked — the blob holds an
      // HTML document, not an image.)
      const src = iframe.dataset.vizSource || html; // 卡片自带的原始源码
      const W = Math.max(80, Math.min(1200, iframe.clientWidth || 600));
      const H = Math.max(80, Math.min(2400, iframe.clientHeight || 200));
      void (async () => {
        try {
          dlImgBtn.disabled = true;
          const res = await window.kinet!.vizCapture(src, W, H);
          if (!res.ok || !res.dataUrl) throw new Error(res.error || 'capture failed');
          // blob 包装下载:data: URL 顶层导航会被 Chromium 直接拦(实测),
          // a[download] + blob: 与 HTML 下载按钮同通路。
          // Wrap in a blob for download: top-level data: navigation is
          // blocked by Chromium; a[download] + blob: matches the HTML button.
          const a = document.createElement('a');
          const b64 = res.dataUrl.split(',')[1] || '';
          const raw = atob(b64);
          const bin = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) bin[i] = raw.charCodeAt(i);
          a.href = URL.createObjectURL(new Blob([bin], { type: 'image/png' }));
          a.download = fileBase.replace(/\.html$/, '.png');
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          uxToast.ok(tr('viz.imgSaved'));
        } catch (e) { uxToast.err(tr('viz.imgFailed', { msg: (e as Error)?.message ?? String(e) })); }
        finally { dlImgBtn.disabled = false; }
      })();
    };
    const copyBtn = card.querySelector<HTMLButtonElement>('[data-viz-copy]');
    if (copyBtn) copyBtn.onclick = () => void copyText(html, copyBtn);
    const viewBtn = card.querySelector<HTMLButtonElement>('[data-viz-view]');
    if (viewBtn) viewBtn.onclick = () => {
      // 查看/收起源码(details 开关),文案随状态互换
      const det = card.querySelector<HTMLDetailsElement>('details.viz-src');
      if (!det) return;
      det.open = !det.open;
      const label = viewBtn.querySelector('[data-i18n="viz.viewCode"]');
      if (label) label.textContent = det.open ? tr('viz.collapse') : tr('viz.viewCode');
    };
  }
}

// viz-card blob 文档 postMessage 高度上报接收端(全局一次性注册)。
// Receiver for inner-doc height reports; also forwards anchor clicks to system browser
// (sandbox 里 target=_blank 默认被吞,且宿主 main 的 open handler 只挂顶层 webContents)。
if (!(window as unknown as { __vizMsgBound?: boolean }).__vizMsgBound) {
  (window as unknown as { __vizMsgBound?: boolean }).__vizMsgBound = true;
  window.addEventListener('message', (ev: MessageEvent) => {
    const d = ev.data as { type?: string; h?: number; w?: number; href?: string; id?: string } | null;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'viz-height' && typeof d.h === 'number' && d.h > 0) {
      // 按 mountVizFrames 播种的 data-viz-id 精确匹配发送者(跨域下 ev.source 不可比)
      // Exact match via the per-frame id seeded at mount time (ev.source unreliable cross-origin)
      const target = d.id
        ? document.querySelector<HTMLIFrameElement>(`iframe.viz-frame[data-viz-id="${d.id}"]`)
        : null;
      if (target) {
        const h = Math.min(Math.max(Math.round(d.h) + 8, 80), 720); // 上限 720 防失控文档
        // 只在真变化时写高:同值重写也会触发内层 resize → 内层重新上报,
        // 白烧一轮 IPC + 布局(高度不会涨,但会一直空转)。
        // 1px 以内视为噪声:滚动条出现/消失会让内容回流 ±1px,写回又触发 resize,
        // 形成 1px 乒乓 → 取消后界面持续抖动(实测症状)。
        // Only write height when it actually changed: rewriting the same value still
        // fires an inner resize → another report → endless no-op round-trips.
        // Treat ≤1px as noise: scrollbar appear/disappear reflows text by a line.
        if (Math.abs((parseFloat(target.style.height) || 0) - h) >= 2) target.style.height = `${h}px`;
        // 内容宽不足容器 78% → 卡片收敛到内容宽(留白治理,数据由内层实报,不猜类名)
        // Inner content narrower than 78% of container → shrink card to content width.
        if (typeof d.w === 'number' && d.w > 0) {
          const card = target.closest('.viz-card');
          if (card instanceof HTMLElement) {
            // 判定逻辑抽到 viz-width.ts(纯函数,带饱和闸 + 迟滞,可单测)。
            // 基准=父容器宽(恒定):不能用 card.clientWidth,它被上一次判定改写,
            // 窄态重判时基准变小 → 不再满足阈值 → 弹宽 → 基准又变大 → 又缩。
            // Decision lives in viz-width.ts; base = parent width (constant), never
            // card.clientWidth (rewritten by our own previous decision).
            const plan = planVizWidth({
              measuredW: d.w,
              frameW: target.clientWidth,
              parentW: card.parentElement?.clientWidth ?? card.clientWidth,
              wasNarrow: card.classList.contains('viz-narrow'),
            });
            card.classList.toggle('viz-narrow', plan.narrow);
            if (plan.narrow && plan.cardW != null && plan.frameW != null) {
              // 同值不写:每次写宽都会触发内层 resize(见上)
              if (Math.abs(card.offsetWidth - plan.cardW) >= 1) card.style.width = `${plan.cardW}px`;
              if (Math.abs(target.clientWidth - plan.frameW) >= 1) target.style.width = `${plan.frameW}px`;
            } else if (!plan.narrow) {
              if (card.style.width) card.style.width = '';
              if (target.style.width) target.style.width = '';
            }
          }
        }
      }
    } else if (d.type === 'viz-open' && typeof d.href === 'string' && /^https?:/i.test(d.href)) {
      void window.kinet.openExternal(d.href);
    }
  });
}
// 挂载点统一处理:凡 container innerHTML 被整体替换后调用(流式帧重渲 / mountAnswer / renderTurn)。
function afterAnswerRender(container: HTMLElement): void {
  mountVizFrames(container);
}

function mountAnswer(ans: HTMLElement, full: string): void {
  const renderHead = (): void => {
    ans.innerHTML = '';
    if (full.length <= ANSWER_HEAD_LIMIT) { ans.innerHTML = md(full); afterAnswerRender(ans); return; }
    ans.innerHTML = md(full.slice(0, ANSWER_HEAD_LIMIT));
    afterAnswerRender(ans);
    const btn = document.createElement('button');
    btn.className = 'ghost answer-expand';
    btn.textContent = `⤵ ${tr('ui.expandAll', { n: String(full.length - ANSWER_HEAD_LIMIT) })}`;
    btn.onclick = () => renderFull();
    ans.appendChild(btn);
  };
  const renderFull = (): void => {
    ans.innerHTML = '';
    ans.innerHTML = md(full);
    afterAnswerRender(ans);
    const btn = document.createElement('button');
    btn.className = 'ghost answer-expand';
    btn.textContent = `⤴ ${tr('ui.collapse')}`;
    btn.onclick = () => renderHead();
    ans.appendChild(btn);
  };
  renderHead();
}
function inlineMd(s: string): string {
  const clipped = clipForUi(s);
  const e = clipped.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return e
    .replace(/`([^`]+)`/g, (_m, c) => `<code class="ic">${c}</code>`)
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_m, t, u) => `<a href="${u.replace(/"/g, '&quot;')}" target="_blank" rel="noreferrer">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
}

// 长期记忆面板:modal 形态(不开新 BrowserWindow —— 列表轻量,modal 够用)。
// scope:this = 当前选中频道产生的记忆;all = 全部(包括 conversation_id 为 NULL 的历史/导入行)。
// 每行:文本 + 编辑(行内 textarea)+ 删除。来源频道显示 conv 的 customTitle 或 cwd 末段。
let mmScope: 'this' | 'all' = 'this';
let mmView: 'facts' | 'graph' | 'blocks' = 'facts';
let memFilter = ''; // 记忆时间线过滤词(客户端 contains)
let mmPage = 0;
const MM_PAGE_SIZE = 50;
async function openMemoryPanel(): Promise<void> {
  mmScope = selectedId ? 'this' : 'all';
  mmPage = 0;
  document.getElementById('memory-modal')!.classList.add('show');
  await renderMemoryList();
}
function closeMemoryPanel(): void {
  document.getElementById('memory-modal')!.classList.remove('show');
  // 停止力导向图动画 + 清理 RO/listener + 取消 pending rAF,释放 CPU
  stopGraphAnim();
  if (mmGraphPendingRaf) { cancelAnimationFrame(mmGraphPendingRaf); mmGraphPendingRaf = 0; }
  if (mmGraphCleanup) { mmGraphCleanup(); mmGraphCleanup = null; }
}
// ── Memory Blocks 面板(2026-09 接线):4 个结构化记忆块的可视化编辑。
// 修前 memoryBlocksList/memoryBlockUpdate IPC 无任何前端消费者。
async function renderMemoryBlocks(): Promise<void> {
  const listEl = document.getElementById('mm-list')!;
  const r = await api.memoryBlocksList();
  if (!r.ok || !r.blocks) {
    listEl.innerHTML = `<div class="mm-empty">${esc(r.error ?? 'error')}</div>`;
    return;
  }
  listEl.innerHTML = r.blocks.map((b) => `
    <div class="mb-card${b.readOnly ? ' readonly' : ''}" data-label="${esc(b.label)}">
      <div class="mb-head">
        <span class="mb-label">${esc(b.label)}</span>
        <span class="mb-count">${b.value.length}/${b.charLimit}</span>
        ${b.readOnly
          ? `<span class="mb-ro">${esc(tr('mem.blocks.readonly'))}</span>`
          : `<button class="ghost mb-save">${esc(tr('mem.blocks.save'))}</button>`}
      </div>
      ${b.readOnly
        ? `<div class="mb-value">${esc(b.value || tr('mem.blocks.empty'))}</div>`
        : `<textarea class="mb-value mb-edit" rows="5" spellcheck="false">${esc(b.value)}</textarea>`}
    </div>`).join('');
  listEl.querySelectorAll<HTMLElement>('.mb-card:not(.readonly)').forEach((card) => {
    const label = card.dataset.label!;
    const ta = card.querySelector<HTMLTextAreaElement>('.mb-edit')!;
    card.querySelector<HTMLElement>('.mb-save')!.onclick = async () => {
      const r2 = await api.memoryBlockUpdate(label, ta.value);
      if (!r2?.ok) { uxToast.err(r2?.error ?? tr('toast.error')); return; }
      if (r2.droppedTail) uxToast.warn(tr('mem.blocks.truncated', { n: r2.droppedTail }));
      else uxToast.info(tr('mem.blocks.saved'));
      void renderMemoryBlocks();
    };
  });
}

async function renderMemoryList(): Promise<void> {
  const listEl = document.getElementById('mm-list')!;
  // scope / view 按钮态(两条渲染路径都要刷,提到分流前)
  document.getElementById('mm-scope-this')!.classList.toggle('active', mmScope === 'this');
  document.getElementById('mm-scope-all')!.classList.toggle('active', mmScope === 'all');
  document.getElementById('mm-view-facts')!.classList.toggle('active', mmView === 'facts');
  document.getElementById('mm-view-graph')!.classList.toggle('active', mmView === 'graph');
  document.getElementById('mm-view-blocks')!.classList.toggle('active', mmView === 'blocks');
  // view 分流:blocks → 核心记忆卡;graph → 三元组列表;facts → 原有文本列表
  if (mmView === 'blocks') return renderMemoryBlocks();
  if (mmView === 'graph') return renderMemoryGraph();
  // this 模式必须有选中会话;否则强制 all
  const convId = mmScope === 'this' && selectedId ? selectedId : undefined;
  const r = await api.memoryList(convId);
  if (!r.ok || !r.items) {
    listEl.innerHTML = `<div class="mm-empty">${esc(r.error ?? 'error')}</div>`;
    return;
  }
  if (!r.items.length) {
    // 引导性空态:图标 + 说明 + 语义检索提示(embedding 配了才有的能力,值得点出)
    listEl.innerHTML =
      `<div class="mm-empty"><span class="mm-empty-icon">${ICON.doc}</span>` +
      `<span class="mm-empty-title">${esc(tr('mem.empty'))}</span>` +
      `<span class="mm-empty-sub">${esc(tr('mem.emptySub'))}</span></div>`;
    return;
  }
  // 客户端过滤(2026-09):记忆多时逐条翻页找不到目标,加即时 contains 过滤
  const items = memFilter
    ? r.items.filter((m) => m.content.toLowerCase().includes(memFilter.toLowerCase()))
    : r.items;
  if (memFilter && !items.length) {
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('mem.filterEmpty'))}</div>`;
    return;
  }
  // 分页
  const totalPages = Math.max(1, Math.ceil(items.length / MM_PAGE_SIZE));
  if (mmPage >= totalPages) mmPage = totalPages - 1;
  if (mmPage < 0) mmPage = 0;
  const pageItems = items.slice(mmPage * MM_PAGE_SIZE, (mmPage + 1) * MM_PAGE_SIZE);

  listEl.innerHTML = pageItems
    .map((m) => {
      const fromLabel = m.conversation_id
        ? convLabel(m.conversation_id)
        : '';
      return `<div class="mm-row" data-id="${esc(m.id)}">
        <div class="mm-text">${esc(m.content)}</div>
        ${fromLabel ? `<div class="mm-from">${esc(tr('mem.from'))}: ${esc(fromLabel)}</div>` : ''}
        <div class="mm-actions">
          <button class="ghost mm-edit" data-i18n="mem.edit">${esc(tr('mem.edit'))}</button>
          <button class="ghost mm-del" data-i18n="mem.del">${esc(tr('mem.del'))}</button>
        </div>
      </div>`;
    }).join('');
  // 分页器
  if (totalPages > 1) {
    const pager = document.createElement('div');
    pager.className = 'mm-pager';
    pager.innerHTML = `
      <button class="ghost mm-prev" ${mmPage === 0 ? 'disabled' : ''}>‹</button>
      <span class="mm-page-info">${mmPage + 1} / ${totalPages}（共 ${items.length} 条）</span>
      <button class="ghost mm-next" ${mmPage >= totalPages - 1 ? 'disabled' : ''}>›</button>
    `;
    listEl.appendChild(pager);
    (pager.querySelector('.mm-prev') as HTMLElement).onclick = () => { mmPage--; renderMemoryList(); };
    (pager.querySelector('.mm-next') as HTMLElement).onclick = () => { mmPage++; renderMemoryList(); };
  }
  listEl.querySelectorAll<HTMLElement>('.mm-row').forEach((row) => {
    const id = row.dataset.id!;
    row.querySelector<HTMLElement>('.mm-edit')!.onclick = () => memEdit(row, id);
    row.querySelector<HTMLElement>('.mm-del')!.onclick = async () => {
      if (!confirm(tr('mem.delConfirm'))) return;
      const r = await api.memoryDelete(id);
      if (!r.ok) { uxToast.err(tr('toast.deleteFailed', { msg: r.error ?? '' })); return; }
      await renderMemoryList();
    };
  });
}
// Memory Graph 视图:力导向图(默认) / 三元组列表(可切换)。按当前 scope 过滤。
let mmGraphMode: 'viz' | 'list' = 'viz';
let mmGraphAnim = 0; // requestAnimationFrame id(0 = 未运行)
let mmGraphPendingRaf = 0; // renderGraphViz 的延迟 rAF id(防止 closeMemoryPanel 竞态)
async function renderMemoryGraph(): Promise<void> {
  // 入口统一清理:不管走哪条分支(空/error/list/viz),上一次的 RO+listener 必须释放
  if (mmGraphCleanup) { mmGraphCleanup(); mmGraphCleanup = null; }
  stopGraphAnim();
  if (mmGraphPendingRaf) { cancelAnimationFrame(mmGraphPendingRaf); mmGraphPendingRaf = 0; }

  const listEl = document.getElementById('mm-list')!;
  document.getElementById('mm-scope-this')!.classList.toggle('active', mmScope === 'this');
  document.getElementById('mm-scope-all')!.classList.toggle('active', mmScope === 'all');
  document.getElementById('mm-view-facts')!.classList.toggle('active', mmView === 'facts');
  document.getElementById('mm-view-graph')!.classList.toggle('active', mmView === 'graph');
  // 图谱视图下显示「图/列表」切换按钮
  const vizBtn = document.getElementById('mm-graph-viz')!;
  vizBtn.classList.toggle('js-hidden', mmView !== 'graph');
  vizBtn.innerHTML = mmGraphMode === 'viz' ? ICON.list : ICON.graph;
  vizBtn.title = mmGraphMode === 'viz' ? '切换列表' : '切换力导向图';
  vizBtn.onclick = async () => {
    mmGraphMode = mmGraphMode === 'viz' ? 'list' : 'viz';
    await renderMemoryGraph();
  };
  const convId = mmScope === 'this' && selectedId ? selectedId : undefined;
  const r = await api.memoryTriples(convId);
  if (!r.ok || !r.items) {
    listEl.innerHTML = `<div class="mm-empty">${esc(r.error ?? 'error')}</div>`;
    return;
  }
  if (!r.items.length) {
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('graph.empty'))}</div>`;
    return;
  }
  if (mmGraphMode === 'viz') return renderGraphViz(listEl, r.items);
  return renderGraphList(listEl, r.items);
}

// 列表模式:[s] → predicate → [o](原有格式)
async function renderGraphList(
  listEl: HTMLElement,
  items: Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null }>,
): Promise<void> {
  listEl.innerHTML = items
    .map((t) => {
      const from = t.conversation_id ? convLabel(t.conversation_id) : '';
      return `<div class="mm-row mm-triple" data-id="${esc(t.id)}">
        <div class="mm-triple-line">
          <span class="mm-triple-node">${esc(t.subject)}</span>
          <span class="mm-triple-arrow">${esc(t.predicate)} →</span>
          <span class="mm-triple-node">${esc(t.object)}</span>
        </div>
        ${from ? `<div class="mm-from">${esc(from)}</div>` : ''}
        <div class="mm-actions">
          <button class="ghost mm-del" data-i18n="mem.del">${esc(tr('mem.del'))}</button>
        </div>
      </div>`;
    })
    .join('');
  listEl.querySelectorAll<HTMLElement>('.mm-triple').forEach((row) => {
    const id = row.dataset.id!;
    row.querySelector<HTMLElement>('.mm-del')!.onclick = async () => {
      if (!confirm(tr('graph.delConfirm'))) return;
      const r = await api.memoryTripleDelete(id);
      if (!r.ok) { uxToast.err(tr('toast.deleteFailed', { msg: r.error ?? '' })); return; }
      await renderMemoryGraph();
    };
  });
}

// ── 力导向图可视化(纯 Canvas,零依赖) ──
// 节点 = 去重实体(subject + object 合并),边 = predicate 关系。
// 力模型:库仑排斥 + 弹簧吸引 + 中心引力 + 阻尼。
interface GNode { label: string; x: number; y: number; vx: number; vy: number; r: number; degree: number; fixed: boolean; }
interface GEdge { from: string; to: string; label: string; tripleId: string; }
// 力导向图清理:StopAnim + disconnect ResizeObserver + abort 事件监听
// 跨 renderGraphViz 重建保留,避免泄漏(之前 RO 和 6 个 listener 从不清理)。
let mmGraphCleanup: (() => void) | null = null;
function stopGraphAnim(): void {
  if (mmGraphAnim) { cancelAnimationFrame(mmGraphAnim); mmGraphAnim = 0; }
}

async function renderGraphViz(
  listEl: HTMLElement,
  items: Array<{ id: string; subject: string; predicate: string; object: string; conversation_id: string | null }>,
): Promise<void> {
  // 构建去重节点和边
  const nodeMap = new Map<string, GNode>();
  const edges: GEdge[] = [];
  for (const t of items) {
    const sKey = t.subject, oKey = t.object;
    if (!nodeMap.has(sKey)) nodeMap.set(sKey, makeNode(sKey));
    if (!nodeMap.has(oKey)) nodeMap.set(oKey, makeNode(oKey));
    nodeMap.get(sKey)!.degree++;
    nodeMap.get(oKey)!.degree++;
    edges.push({ from: sKey, to: oKey, label: t.predicate, tripleId: t.id });
  }
  const nodes = [...nodeMap.values()];
  // 半径根据 degree 分级
  for (const n of nodes) n.r = 14 + Math.min(n.degree, 6) * 3;

  // 构建 DOM:canvas + 浮层 toolbar
  listEl.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.className = 'mm-graph-wrap';
  const canvas = document.createElement('canvas');
  canvas.className = 'mm-graph-canvas';
  const tipBar = document.createElement('div');
  tipBar.className = 'mm-graph-tip';
  tipBar.innerHTML = `<span>拖拽节点 · 滚轮缩放 · ${esc(tr('graph.tip'))}</span>`;
  wrap.appendChild(canvas);
  wrap.appendChild(tipBar);
  listEl.appendChild(wrap);

  // 等一帧让 layout 生效,拿容器尺寸(记 rAF id 防止 closeMemoryPanel 竞态)
  mmGraphPendingRaf = requestAnimationFrame(() => { mmGraphPendingRaf = 0; runForceGraph(canvas, nodes, edges, tipBar); });
}

function makeNode(label: string): GNode {
  const angle = Math.random() * Math.PI * 2;
  const dist = 80 + Math.random() * 80;
  return {
    label,
    x: Math.cos(angle) * dist,
    y: Math.sin(angle) * dist,
    vx: 0, vy: 0,
    r: 18, degree: 0, fixed: false,
  };
}

function runForceGraph(canvas: HTMLCanvasElement, nodes: GNode[], edges: GEdge[], tipBar: HTMLElement): void {
  // 清理上一次的 RO + listener(防止泄漏)
  if (mmGraphCleanup) { mmGraphCleanup(); mmGraphCleanup = null; }
  stopGraphAnim();
  const ac = new AbortController();
  const ctx = canvas.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  // 读一次主题色(用于 canvas 绘制,避免硬编码在浅色主题不可读)
  const cs = getComputedStyle(document.documentElement);
  const C = {
    edge: cs.getPropertyValue('--text-faint').trim() || 'rgba(120,120,130,0.3)',
    edgeHL: cs.getPropertyValue('--accent').trim() || 'rgba(232,179,57,0.6)',
    accent: cs.getPropertyValue('--accent').trim() || '#b88200',
    accentLight: cs.getPropertyValue('--accent-dim').trim() || '#f0c860',
    text: cs.getPropertyValue('--text').trim() || '#fff',
    textDim: cs.getPropertyValue('--text-dim').trim() || '#777',
  };

  // 视口状态:平移 + 缩放
  let panX = 0, panY = 0, zoom = 1;
  let dragging: GNode | null = null;
  let hoverNode: GNode | null = null;
  let mouseDown = false;
  let lastMX = 0, lastMY = 0;

  function resize(): void {
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // 初始居中
    panX = rect.width / 2;
    panY = rect.height / 2;
  }
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  // 注册清理:disconnect RO + abort 所有 listener
  mmGraphCleanup = () => { ro.disconnect(); ac.abort(); };

  // 屏幕坐标 → 世界坐标
  function s2w(sx: number, sy: number): [number, number] {
    return [(sx - panX) / zoom, (sy - panY) / zoom];
  }
  // 命中测试
  function hitTest(sx: number, sy: number): GNode | null {
    const [wx, wy] = s2w(sx, sy);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const dx = wx - n.x, dy = wy - n.y;
      if (dx * dx + dy * dy <= n.r * n.r) return n;
    }
    return null;
  }

  // ── 力模拟一步 ──
  function simulate(): void {
    const REPULSION = 6000;    // 库仑排斥常数
    const SPRING_K = 0.04;     // 弹簧弹力系数
    const SPRING_LEN = 120;    // 弹簧自然长度
    const CENTER_K = 0.005;    // 中心引力
    const DAMPING = 0.85;      // 阻尼

    // 排斥力(节点对)
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        let dist2 = dx * dx + dy * dy;
        if (dist2 < 1) { dist2 = 1; dx = Math.random() - 0.5; dy = Math.random() - 0.5; }
        const dist = Math.sqrt(dist2);
        const force = REPULSION / dist2;
        const fx = (dx / dist) * force, fy = (dy / dist) * force;
        if (!a.fixed) { a.vx -= fx; a.vy -= fy; }
        if (!b.fixed) { b.vx += fx; b.vy += fy; }
      }
    }
    // 弹簧力(边)
    const nodeMap = new Map(nodes.map((n) => [n.label, n]));
    for (const e of edges) {
      const a = nodeMap.get(e.from)!, b = nodeMap.get(e.to)!;
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = SPRING_K * (dist - SPRING_LEN);
      const fx = (dx / dist) * force, fy = (dy / dist) * force;
      if (!a.fixed) { a.vx += fx; a.vy += fy; }
      if (!b.fixed) { b.vx -= fx; b.vy -= fy; }
    }
    // 中心引力 + 阻尼 + 位置更新
    for (const n of nodes) {
      if (n.fixed || n === dragging) { n.vx = 0; n.vy = 0; continue; }
      n.vx += -n.x * CENTER_K;
      n.vy += -n.y * CENTER_K;
      n.vx *= DAMPING; n.vy *= DAMPING;
      n.x += n.vx; n.y += n.vy;
    }
  }

  // ── 渲染 ──
  function render(): void {
    const rect = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    // 边
    const nodeMap = new Map(nodes.map((n) => [n.label, n]));
    for (const e of edges) {
      const a = nodeMap.get(e.from), b = nodeMap.get(e.to);
      if (!a || !b) continue;
      const isHL = hoverNode && (hoverNode === a || hoverNode === b);
      // 线
      ctx.strokeStyle = isHL ? C.edgeHL : C.edge;
      ctx.lineWidth = isHL ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      // 箭头
      drawArrow(ctx, a.x, a.y, b.x, b.y, b.r);
      // 边标签(predicate)
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      ctx.font = '10px system-ui';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(e.label).width;
      ctx.fillStyle = isHL ? C.edgeHL : C.textDim;
      ctx.fillText(e.label, mx, my - 7);
    }

    // 节点
    for (const n of nodes) {
      const isHL = n === hoverNode;
      const isConnected = hoverNode && edges.some((e) =>
        (nodeMap.get(e.from) === hoverNode && nodeMap.get(e.to) === n) ||
        (nodeMap.get(e.to) === hoverNode && nodeMap.get(e.from) === n));
      const dim = hoverNode && !isHL && !isConnected;

      // 外圈光晕(hover 时)
      if (isHL) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 6, 0, Math.PI * 2);
        ctx.globalAlpha = 0.15;
        ctx.fillStyle = C.edgeHL;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      // 节点圆
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      const grad = ctx.createRadialGradient(n.x - n.r * 0.3, n.y - n.r * 0.3, 0, n.x, n.y, n.r);
      if (dim) {
        grad.addColorStop(0, C.textDim);
        grad.addColorStop(1, C.edge);
      } else {
        grad.addColorStop(0, C.accentLight);
        grad.addColorStop(1, C.accent);
      }
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = dim ? C.edge : C.edgeHL;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // 标签文字
      ctx.font = `${Math.max(10, Math.min(14, n.r * 0.6))}px system-ui`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // 文字描边(可读性)— 用 bg 色描边确保跨主题可读
      ctx.strokeStyle = cs.getPropertyValue('--bg').trim() || 'rgba(20,20,23,0.9)';
      ctx.lineWidth = 3;
      ctx.strokeText(n.label, n.x, n.y);
      ctx.fillStyle = dim ? C.textDim : C.text;
      ctx.fillText(n.label, n.x, n.y);
    }
    ctx.restore();
  }

  function drawArrow(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, targetR: number): void {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const tipX = x2 - Math.cos(angle) * (targetR + 2);
    const tipY = y2 - Math.sin(angle) * (targetR + 2);
    const aSize = 6;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - aSize * Math.cos(angle - 0.4), tipY - aSize * Math.sin(angle - 0.4));
    ctx.lineTo(tipX - aSize * Math.cos(angle + 0.4), tipY - aSize * Math.sin(angle + 0.4));
    ctx.closePath();
    ctx.fillStyle = C.edge;
    ctx.fill();
  }

  // ── 动画循环 ──
  let frame = 0;
  function tick(): void {
    simulate();
    render();
    frame++;
    // 收敛后降帧(省 CPU):速度都很小了 → skip 1 frame(~30fps)
    const totalV = nodes.reduce((s, n) => s + Math.abs(n.vx) + Math.abs(n.vy), 0);
    if (totalV < 0.5 && frame > 300) {
      // 基本稳定了,隔帧渲染
      mmGraphAnim = requestAnimationFrame(() => { mmGraphAnim = requestAnimationFrame(tick); });
      return;
    }
    mmGraphAnim = requestAnimationFrame(tick);
  }

  // ── 交互事件 ──
  canvas.addEventListener('mousedown', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    mouseDown = true;
    lastMX = sx; lastMY = sy;
    const hit = hitTest(sx, sy);
    if (hit) {
      dragging = hit;
      canvas.style.cursor = 'grabbing';
    }
  }, { signal: ac.signal });
  canvas.addEventListener('mousemove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    if (dragging) {
      const [wx, wy] = s2w(sx, sy);
      dragging.x = wx; dragging.y = wy;
      // 拖拽时重新激活模拟
      frame = 0;
    } else if (mouseDown) {
      // 拖拽画布 → 平移
      panX += sx - lastMX;
      panY += sy - lastMY;
      lastMX = sx; lastMY = sy;
    } else {
      // hover 检测
      const hit = hitTest(sx, sy);
      if (hit !== hoverNode) {
        hoverNode = hit;
        canvas.style.cursor = hit ? 'pointer' : 'default';
        // tip 栏显示关联信息
        if (hit) {
          const rels = edges.filter((e) => e.from === hit.label || e.to === hit.label);
          tipBar.querySelector('span')!.textContent = `${hit.label} · ${rels.length} 条关系`;
        } else {
          tipBar.querySelector('span')!.textContent = `拖拽节点 · 滚轮缩放 · ${tr('graph.tip')}`;
        }
      }
    }
  }, { signal: ac.signal });
  canvas.addEventListener('mouseup', () => {
    dragging = null;
    mouseDown = false;
    canvas.style.cursor = hoverNode ? 'pointer' : 'default';
  }, { signal: ac.signal });
  canvas.addEventListener('mouseleave', () => {
    dragging = null;
    mouseDown = false;
    hoverNode = null;
  }, { signal: ac.signal });
  // 滚轮缩放
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    const delta = ev.deltaY > 0 ? 0.9 : 1.1;
    // 以鼠标位置为中心缩放
    const [wx, wy] = s2w(sx, sy);
    zoom = Math.max(0.3, Math.min(3, zoom * delta));
    panX = sx - wx * zoom;
    panY = sy - wy * zoom;
  }, { passive: false, signal: ac.signal });
  // 双击节点 → 删除关联三元组
  canvas.addEventListener('dblclick', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const hit = hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
    if (hit && confirm(tr('graph.delNode').replace('{n}', hit.label))) {
      // 删除该节点相关的所有三元组
      const rels = edges.filter((e) => e.from === hit.label || e.to === hit.label);
      Promise.all(rels.map((r) => api.memoryTripleDelete(r.tripleId)))
        .then(() => renderMemoryGraph())
        .catch(() => { /* ignore */ });
    }
  }, { signal: ac.signal });

  // 启动动画
  stopGraphAnim();
  mmGraphAnim = requestAnimationFrame(tick);
}
// 把某行变成 textarea + 保存/取消。
function memEdit(row: HTMLElement, id: string): void {
  const original = row.querySelector<HTMLElement>('.mm-text')!.textContent ?? '';
  row.innerHTML = `<textarea class="mm-input"></textarea>
    <div class="mm-actions">
      <span class="mm-edit-msg"></span>
      <button class="primary mm-save">${esc(tr('mem.save'))}</button>
      <button class="ghost mm-cancel">${esc(tr('mem.cancel'))}</button>
    </div>`;
  const ta = row.querySelector<HTMLTextAreaElement>('.mm-input')!;
  const msgEl = row.querySelector<HTMLElement>('.mm-edit-msg')!;
  ta.value = original;
  ta.focus();
  ta.select();
  // Cmd/Ctrl+Enter 保存,Escape 取消
  ta.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); row.querySelector<HTMLElement>('.mm-save')!.click(); }
    if (e.key === 'Escape') { e.preventDefault(); void renderMemoryList(); }
  };
  row.querySelector<HTMLElement>('.mm-save')!.onclick = async () => {
    const v = ta.value.trim();
    if (!v) { msgEl.textContent = tr('memory.emptyContent'); return; }
    const r = await api.memoryUpdate(id, v);
    if (!r.ok) { msgEl.textContent = r.error ?? tr('memory.saveFail'); return; }
    await renderMemoryList();
  };
  row.querySelector<HTMLElement>('.mm-cancel')!.onclick = () => void renderMemoryList();
}
// 来源频道显示:customTitle > cwd 末段 > 兜底文案
function convLabel(convId: string): string {
  const c = convs.get(convId);
  if (!c) return tr('mem.unknownConv');
  if (c.customTitle) return c.customTitle;
  if (c.cwd) return c.cwd.split(/[\\/]/).pop() ?? c.cwd;
  return tr('mem.unknownConv');
}

// 快照面板(⏪):write_file/edit_file 写前自动存原文到 <cwd>/.kinet-snapshots/,这里列出 + 一键 restore。
// scope:this = 当前选中频道的快照;all = 当前 cwd 下全部频道的快照。
let snapScope: 'this' | 'all' = 'this';
async function openSnapshotPanel(): Promise<void> {
  snapScope = selectedId ? 'this' : 'all';
  document.getElementById('snapshot-modal')!.classList.add('show');
  await renderSnapshotList();
}
function closeSnapshotPanel(): void {
  document.getElementById('snapshot-modal')!.classList.remove('show');
}
async function renderSnapshotList(): Promise<void> {
  const listEl = document.getElementById('snap-list')!;
  document.getElementById('snap-scope-this')!.classList.toggle('active', snapScope === 'this');
  document.getElementById('snap-scope-all')!.classList.toggle('active', snapScope === 'all');
  const sel = selectedId ? convs.get(selectedId) : undefined;
  const cwd = sel?.cwd ?? '';
  if (!cwd) {
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('snap.noCwd'))}</div>`;
    return;
  }
  const convId = snapScope === 'this' && selectedId ? selectedId : undefined;
  const r = await api.snapshotList(cwd, convId);
  if (!r.ok || !r.items) {
    listEl.innerHTML = `<div class="mm-empty">${esc(r.error ?? 'error')}</div>`;
    return;
  }
  if (!r.items.length) {
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('snap.empty'))}</div>`;
    return;
  }
  listEl.innerHTML = r.items
    .map((s) => {
      const rel = relativize(s.absPath, cwd);
      const when = new Date(s.ts).toLocaleString();
      const from = convLabel(s.convId);
      return `<div class="mm-row" data-id="${esc(s.id)}">
        <div class="mm-text snap-path">${esc(rel)}</div>
        <div class="mm-from">${esc(s.tool)} · ${esc(when)} · ${esc(from)}</div>
        <div class="mm-actions">
          <button class="ghost snap-preview">${esc(tr('snap.preview'))}</button>
          <button class="ghost snap-restore" data-i18n="snap.restore">${esc(tr('snap.restore'))}</button>
        </div>
      </div>`;
    })
    .join('');
  listEl.querySelectorAll<HTMLElement>('.mm-row').forEach((row) => {
    const id = row.dataset.id!;
    // 预览:展示"回滚会改掉什么"(当前文件 → 快照原文),再决定是否还原。
    row.querySelector<HTMLElement>('.snap-preview')!.onclick = async () => {
      const btn = row.querySelector<HTMLElement>('.snap-preview')!;
      const prev = row.nextElementSibling as HTMLElement | null;
      if (prev && prev.classList.contains('snap-diff-preview')) {
        prev.remove();
        btn.textContent = tr('snap.preview');
        return;
      }
      const d = await api.snapshotDiff(cwd, id);
      if (!d.ok) {
        uxToast.err(tr('toast.restoreFailed', { msg: d.error ?? '' }));
        return;
      }
      const pre = document.createElement('pre');
      pre.className = 'snap-diff-preview';
      pre.style.cssText = 'white-space:pre-wrap;font:12px/1.45 ui-monospace,Menlo,monospace;background:rgba(127,127,127,.12);border-radius:8px;padding:8px 10px;margin:4px 0 8px;max-height:260px;overflow:auto';
      const head = d.fileMissing ? `${tr('snap.fileMissing')}\n\n` : '';
      pre.textContent = `${head}+${d.added ?? 0} -${d.removed ?? 0}${d.truncated ? ' (truncated)' : ''}\n${d.diff || tr('snap.diffEmpty')}`;
      row.insertAdjacentElement('afterend', pre);
      btn.textContent = tr('snap.hidePreview');
    };
    row.querySelector<HTMLElement>('.snap-restore')!.onclick = async () => {
      if (!confirm(tr('snap.restoreConfirm'))) return;
      const res = await api.snapshotRestore(cwd, id);
      if (!res.ok) {
        uxToast.err(tr('toast.restoreFailed', { msg: res.error ?? '' }));
        return;
      }
      await renderSnapshotList();
    };
  });
}
// abs 路径相对化(只显示项目内相对路径,项目外保留绝对)。 Ponytail: 简单前缀匹配。
function relativize(abs: string, cwd: string): string {
  if (abs.startsWith(cwd)) {
    const rel = abs.slice(cwd.length).replace(/^[\\/]+/, '');
    return rel || abs;
  }
  return abs;
}

// ── 上下文考古面板(🔬):透视 conv_events 事件流 —— "到底发生过什么"。
// 与 UI 时间线的区别:时间线显示 turns(派生快照),这里显示 append-only 事实源,
// 包括 UI 看不到的:compaction/spill(压缩丢掉的原文)、goal 存证、context/edit、session/started。
// Context archaeology: inspect the append-only event log (source of truth), incl. spills invisible in the UI.
type ConvEventRow = { seq: number; turnId: string; type: string; data: { type: string; [k: string]: unknown }; ts: number };
function evLabel(ev: ConvEventRow['data']): { icon: string; title: string; body: string } {
  const d = ev as never as Record<string, unknown>;
  switch (ev.type) {
    case 'user/message':
      return { icon: sv.user, title: tr('ev.user'), body: String(d.text ?? '') };
    case 'assistant/message':
      return { icon: sv.bot, title: tr('ev.assistant'), body: String(d.text ?? '') };
    case 'tool/call': {
      const result = String(d.result ?? '');
      const dur = d.durationMs ? ` · ${Math.round(Number(d.durationMs))}ms` : '';
      return { icon: sv.wrench, title: `${tr('ev.tool')}: ${String(d.name ?? '')}${dur}`, body: result };
    }
    case 'turn/error':
      return { icon: sv.xCircle, title: tr('ev.error'), body: String(d.message ?? '') };
    case 'turn/status':
      return { icon: SVGI_SET.target(), title: String(d.text ?? '').slice(0, 120), body: '' };
    case 'legis/compile': {
      // 立法编译结果存证(2026-10):节点/边/耗时/是否退化 std,复盘"立法成功还是静默降级"。
      const n = Number(d.nodes ?? 0), e = Number(d.edges ?? 0);
      const degrade = d.degraded ? ` → ${tr('ev.legisDegrade')}` : '';
      return {
        icon: SVGI_SET.target(),
        title: `${tr('ev.legisCompile')}: ${n} ${tr('ev.legisNodes')} / ${e} ${tr('ev.legisEdges')} · ${Math.round(Number(d.durationMs ?? 0))}ms${degrade}`,
        body: d.reason ? String(d.reason) : '',
      };
    }
    case 'turn/meta':
      const srcTag = d.source ? ` [${tokenSourceLabel(String(d.source))}]` : '';
      return { icon: sv.chart, title: tr('ev.meta') + srcTag, body: `$${Number(d.costUSD ?? 0).toFixed(4)} · ↑${d.tokensIn ?? 0} ↓${d.tokensOut ?? 0}` };
    case 'compaction/spill': {
      const dropped = Array.isArray(d.dropped) ? d.dropped.length : 0;
      const summary = d.summary ? String(d.summary) : '';
      return { icon: sv.compress, title: `${tr('ev.spill')} (${dropped} ${tr('ev.spillMsgs')})`, body: summary || `—` };
    }
    case 'context/edit':
      return { icon: sv.pencil, title: tr('ev.ctxEdit'), body: `${d.before} → ${d.after}` };
    case 'team/status':
      return { icon: sv.users, title: `${d.member} · ${String(d.status ?? '').slice(0, 120)}`, body: '' };
    case 'team/tool': {
      const result = String(d.result ?? '');
      const dur = d.durationMs ? ` · ${Math.round(Number(d.durationMs))}ms` : '';
      return { icon: sv.wrench, title: `[${d.member}] ${String(d.name ?? '')}${dur}`, body: result };
    }
    case 'team/done':
      return { icon: sv.checkCircle, title: `${d.member} · done`, body: String(d.answer ?? '') };
    case 'goal/set':
      return { icon: sv.target, title: tr('ev.goalSet'), body: String(d.goal ?? '') };
    case 'goal/clear':
      return { icon: sv.target, title: tr('ev.goalClear'), body: '—' };
    case 'goal/complete':
      return { icon: sv.checkCircle, title: tr('ev.goalComplete'), body: `${tr('ev.rounds')}: ${d.rounds ?? 0}` };
    case 'goal/limit':
      return { icon: SVGI_SET.target(), title: tr('ev.goalLimit'), body: `${tr('ev.rounds')}: ${d.rounds ?? 0}` };
    case 'session/started':
      return { icon: sv.link, title: tr('ev.session'), body: `${d.engine} · ${String(d.sessionId ?? '').slice(0, 12)}…` };
    default:
      return { icon: '·', title: ev.type, body: JSON.stringify(ev).slice(0, 400) };
  }
}
/** 事件面板每页条数。大会话有 68,490 条事件,一次性拉全量再建 DOM 会直接卡死(2026-11-20)。 */
const EVENTS_PAGE = 800;

async function openEventsPanel(): Promise<void> {
  const modal = document.getElementById('events-modal')!;
  modal.classList.add('show');
  const listEl = document.getElementById('ev-list')!;
  const countEl = document.getElementById('ev-count')!;
  if (!selectedId) {
    countEl.textContent = '';
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('ev.noConv'))}</div>`;
    return;
  }
  const convId = selectedId;
  let loaded: ConvEventRow[] = [];
  let total = 0;

  const rowHtml = (r: ConvEventRow): string => {
    const { icon, title, body } = evLabel({ type: r.type, ...(r.data as object) } as ConvEventRow['data']);
    const when = new Date(r.ts).toLocaleString();
    return `<div class="mm-row ev-row" title="seq=${r.seq} · turn=${esc(r.turnId)}">
      <div class="mm-text"><span class="ev-icon">${icon}</span> <b>${esc(title)}</b> <span class="mm-from">${esc(when)}</span></div>
      ${body && body !== '—' ? `<div class="ev-body">${esc(body.length > 2000 ? body.slice(0, 2000) + '…' : body)}</div>` : ''}
    </div>`;
  };

  const draw = (): void => {
    const older = total - loaded.length;
    countEl.textContent = older > 0 ? `${loaded.length} / ${total} events` : `${total} events`;
    listEl.innerHTML =
      (older > 0
        ? `<div class="mm-empty ev-more" id="ev-more" style="cursor:pointer">↑ 加载更早的 ${Math.min(EVENTS_PAGE, older)} 条</div>`
        : '') + loaded.map(rowHtml).join('');
    const more = document.getElementById('ev-more');
    if (!more) return;
    more.onclick = async (): Promise<void> => {
      more.textContent = '加载中…';
      try {
        const olderRows = (await api.convEventsBefore(convId, loaded[0]?.seq ?? 0, EVENTS_PAGE)) as ConvEventRow[];
        if (!olderRows.length) {
          more.remove();
          return;
        }
        // 新的插在前面:记下插入前的高度差,让视口停在用户正看的位置,不跳走。
        const prevH = listEl.scrollHeight;
        loaded = [...olderRows, ...loaded];
        draw();
        listEl.scrollTop += listEl.scrollHeight - prevH;
      } catch (e) {
        more.textContent = `加载失败:${String((e as Error)?.message ?? e)}`;
      }
    };
  };

  listEl.innerHTML = `<div class="mm-empty">加载中…</div>`;
  try {
    const r = await api.convEventsTail(convId, EVENTS_PAGE);
    total = r.total;
    loaded = r.rows as ConvEventRow[];
  } catch (e) {
    listEl.innerHTML = `<div class="mm-empty">${esc(String((e as Error)?.message ?? e))}</div>`;
    return;
  }
  if (!total) {
    countEl.textContent = '';
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('ev.empty'))}</div>`;
    return;
  }
  draw();
}

const PRESETS = [
  { id: 'glm', labelKey: 'preset.glm', baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.2', proto: 'openai', pin: 0.07, pout: 0.21 },  { id: 'deepseek', labelKey: 'preset.deepseek', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat', proto: 'openai', pin: 0.27, pout: 1.1 },
  { id: 'orcarouter', labelKey: 'preset.orcarouter', baseURL: 'https://api.orcarouter.ai/v1', model: 'orcarouter/auto', proto: 'openai', pin: 0, pout: 0 },
  { id: 'qwen', labelKey: 'preset.qwen', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-max', proto: 'openai', pin: 0.29, pout: 0.86 },
  // 阿里百炼 Token Plan(订阅制 Credits):Anthropic 兼容端点,官方推荐 model=auto 智能路由(opus=qwen3.8-max/sonnet=qwen3.8-flash/haiku=qwen3.6-flash)。
  // 价格不填(按套餐计费非按量);夜间 22:00-08:00 qwen3.8 系 Credits 4 折。
  { id: 'aliyun-token-plan', labelKey: 'preset.aliyun-token-plan', baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', model: 'auto', proto: 'anthropic', pin: 0, pout: 0 },
  { id: 'ollama', labelKey: 'preset.ollama', baseURL: 'http://localhost:11434/v1', model: 'llama3.2', proto: 'openai', pin: 0, pout: 0 },
  { id: 'custom', labelKey: 'preset.custom', baseURL: '', model: '', proto: 'openai', pin: 0, pout: 0 },
];
const REASONS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// MARK: 定时任务面板(cron)—— 「⋯ → 📅」入口
type CronItem = { id: string; cron: string; prompt: string; cwd: string | null; enabled: boolean; lastRun: number | null; createdAt: number };
async function openCronPanel(): Promise<void> {
  document.getElementById('cron-modal')!.classList.add('show');
  document.getElementById('cron-close')!.onclick = () => document.getElementById('cron-modal')!.classList.remove('show');
  document.getElementById('cron-new')!.onclick = () => editCronItem(null);
  await renderCronList();
}
async function renderCronList(): Promise<void> {
  const listEl = document.getElementById('cron-list')!;
  const r = await api.cronList();
  if (!r.ok || !r.items) {
    listEl.innerHTML = `<div class="mm-empty">${esc(r.error ?? 'error')}</div>`;
    return;
  }
  if (!r.items.length) {
    listEl.innerHTML = `<div class="mm-empty">${esc(tr('cron.empty'))}</div>`;
    return;
  }
  listEl.innerHTML = r.items
    .map((t) => {
      const last = t.lastRun ? new Date(t.lastRun).toLocaleString() : '—';
      return `<div class="mm-row cron-row" data-id="${esc(t.id)}">
        <div class="cron-row-head">
          <span class="cron-expr ${t.enabled ? '' : 'disabled'}">${esc(t.cron)}</span>
          <span class="cron-toggle">${t.enabled ? SVGI_SET.checkCircle() : SVGI_SET.xCircle()}</span>
        </div>
        <div class="cron-prompt">${esc(t.prompt.slice(0, 200))}${t.prompt.length > 200 ? '…' : ''}</div>
        <div class="cron-meta">${esc(t.cwd ?? tr('cron.noCwd'))} · ${esc(t.model ? (profileCache.find((p: any) => p.id === t.model)?.name ?? t.model) : tr('cron.modelDefault'))} · ${esc(tr('cron.lastRun'))}: ${esc(last)}</div>
        <div class="mm-actions">
          <button class="ghost cron-edit">${esc(tr('cron.edit'))}</button>
          <button class="ghost cron-toggle-btn">${t.enabled ? esc(tr('cron.pause')) : esc(tr('cron.enable'))}</button>
          <button class="ghost cron-del">${esc(tr('cron.delete'))}</button>
        </div>
      </div>`;
    })
    .join('');
  listEl.querySelectorAll<HTMLElement>('.cron-row').forEach((row) => {
    const id = row.dataset.id!;
    row.querySelector('.cron-edit')!.addEventListener('click', () => editCronItem(id));
    row.querySelector('.cron-del')!.addEventListener('click', async () => {
      if (!confirm(tr('cron.delConfirm'))) return;
      await api.cronDelete(id);
      renderCronList();
    });
    row.querySelector('.cron-toggle-btn')!.addEventListener('click', async () => {
      const item = (r.items ?? []).find((x) => x.id === id);
      if (!item) return;
      await api.cronUpdate(id, { enabled: !item.enabled });
      renderCronList();
    });
  });
}
function editCronItem(id: string | null): void {
  // 用 prompt-modal 改 cron / prompt / cwd,简单粗暴(没有自定义弹窗的工程量)。
  // ponytail: 用 prompt() 三连问,后续可换专门的编辑表单。
  const overlay = document.getElementById('cron-modal')!;
  // 直接在 cron-modal 上叠一个内联编辑卡。复用现有 DOM 不开新 modal。
  let existing = document.getElementById('cron-edit-card');
  if (existing) existing.remove();
  const card = document.createElement('div');
  card.id = 'cron-edit-card';
  card.className = 'cron-edit-card';
  // 先 load 现有值(编辑模式)。新建模式默认 cron=每分钟、cwd=当前会话 cwd。
  const cur = id ? null : { cron: '0 * * * *', prompt: '', cwd: selectedId ? convs.get(selectedId)?.cwd ?? '' : '' };
  card.innerHTML = `
    <h4>${id ? esc(tr('cron.editTitle')) : esc(tr('cron.newTitle'))}</h4>
    <label>${esc(tr('cron.cronLabel'))} <input id="ce-cron" value="${id ? '' : esc(cur!.cron)}" placeholder="分 时 日 月 周 (如 0 9 * * 1 = 每周一 9 点)"/></label>
    <label>${esc(tr('cron.promptLabel'))} <textarea id="ce-prompt" rows="3" placeholder="要自动执行的任务描述…"></textarea></label>
    <label>${esc(tr('cron.cwdLabel'))} <input id="ce-cwd" value="${id ? '' : esc(cur!.cwd)}" placeholder="(可选)工作目录"/></label>
    <label>${esc(tr('cron.modelLabel'))} <select id="ce-model"></select></label>
    <div class="cron-edit-actions">
      <button class="ghost" id="ce-cancel">${esc(tr('common.cancel'))}</button>
      <button class="primary" id="ce-save">${esc(tr('common.ok'))}</button>
    </div>
  `;
  overlay.querySelector('.modal-card')!.appendChild(card);
  // 模型下拉:全局配置档(modelProfiles)枚举,首项=跟随全局默认(value 空)。
  // Model dropdown: enumerate global modelProfiles; first option = follow global default.
  const modelSel = document.getElementById('ce-model') as HTMLSelectElement;
  const fillModelOptions = (picked: string | null) => {
    modelSel.innerHTML =
      `<option value="">${esc(tr('cron.modelDefault'))}</option>` +
      profileCache.map((p: any) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.model)})</option>`).join('');
    modelSel.value = picked ?? '';
  };
  // 编辑模式:异步拉详情回填
  if (id) {
    api.cronList().then((r) => {
      const item = (r.items ?? []).find((x) => x.id === id);
      if (!item) return;
      (document.getElementById('ce-cron') as HTMLInputElement).value = item.cron;
      (document.getElementById('ce-prompt') as HTMLTextAreaElement).value = item.prompt;
      (document.getElementById('ce-cwd') as HTMLInputElement).value = item.cwd ?? '';
      fillModelOptions(item.model);
    });
  } else {
    fillModelOptions(null);
  }
  document.getElementById('ce-cancel')!.onclick = () => card.remove();
  document.getElementById('ce-save')!.onclick = async () => {
    const cron = (document.getElementById('ce-cron') as HTMLInputElement).value.trim();
    const prompt = (document.getElementById('ce-prompt') as HTMLTextAreaElement).value.trim();
    const cwd = (document.getElementById('ce-cwd') as HTMLInputElement).value.trim();
    const model = modelSel.value || null;
    if (!cron || !prompt) return;
    const v = await api.cronValidate(cron);
    if (!v.ok) { uxToast.err(v.error ?? tr('toast.error')); return; }
    if (id) {
      await api.cronUpdate(id, { cron, prompt, cwd: cwd || undefined, model });
    } else {
      await api.cronAdd({ id: crypto.randomUUID(), cron, prompt, cwd: cwd || undefined, model });
    }
    card.remove();
    renderCronList();
  };
}

// ──────────────────────────────────────────────────────────────────────
// MARK: Pipeline 跨引擎编排 UI
// ──────────────────────────────────────────────────────────────────────

// pipeline 编辑器状态
let pipelineStages: PipelineStage[] = [];
let pipelineName = '';

function renderPipeline(): void {
  const root = document.getElementById('pipeline-root')!;
  const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
  root.innerHTML = `
    <div class="pl-head">
      <div class="pl-title">${esc(tr('pipeline.title'))}</div>
      <div class="pl-sub">${esc(tr('pipeline.sub'))}</div>
    </div>
    <div class="pl-editor">
      <div class="pl-field">
        <label>${esc(tr('pipeline.name'))}</label>
        <input id="pl-name" value="${esc(pipelineName)}" placeholder="${esc(tr('pipeline.namePh'))}" />
      </div>
      <div class="pl-field">
        <label>${esc(tr('pipeline.cwd'))}</label>
        <div class="row">
          <input id="pl-cwd" value="${esc(cwd)}" placeholder="${esc(tr('head.cwdPh'))}" />
          <button class="ghost" id="pl-pick">${esc(tr('head.pickDir'))}</button>
        </div>
      </div>
      <div class="pl-stages-label">${esc(tr('pipeline.stages'))}</div>
      <div id="pl-stages"></div>
      <div class="pl-add-stage">
        <button class="ghost" id="pl-add">${esc(tr('pipeline.addStage'))}</button>
      </div>
      <div class="pl-actions">
        <button class="primary" id="pl-run">${esc(tr('pipeline.run'))}</button>
        <button class="ghost" id="pl-save">${esc(tr('pipeline.save'))}</button>
        <span class="test-msg" id="pl-msg"></span>
      </div>
    </div>
    <div class="pl-templates">
      <h3>${esc(tr('pipeline.saved'))}</h3>
      <div id="pl-saved-list"></div>
    </div>
  `;

  // 初始 stage 列表
  if (!pipelineStages.length) {
    pipelineStages = [
      { engine: 'direct', prompt: '', label: 'Step 1' },
    ];
  }
  renderPipelineStages();
  renderPipelineSaved();

  document.getElementById('pl-add')!.onclick = () => {
    pipelineStages.push({ engine: 'direct', prompt: '', label: `Step ${pipelineStages.length + 1}` });
    renderPipelineStages();
  };
  document.getElementById('pl-pick')!.onclick = async () => {
    const dir = await api.pickDirectory();
    if (dir) (document.getElementById('pl-cwd') as HTMLInputElement).value = dir;
  };
  document.getElementById('pl-run')!.onclick = async () => {
    const name = (document.getElementById('pl-name') as HTMLInputElement).value.trim() || 'Pipeline';
    const cwdVal = (document.getElementById('pl-cwd') as HTMLInputElement).value.trim();
    if (!cwdVal) { showPlMsg(tr('pipeline.noCwd'), false); return; }
    // 从 DOM 读回所有 stage 数据
    collectPipelineStages();
    const valid = pipelineStages.filter((s) => s.prompt.trim());
    if (!valid.length) { showPlMsg(tr('pipeline.empty'), false); return; }
    showPlMsg(tr('pipeline.running'), true);
    const r = await api.pipelineRun({ name, stages: valid, cwd: cwdVal });
    if (r.ok && r.convId) {
      showPlMsg(tr('pipeline.done'), true);
      selectedId = r.convId;
      showChat();
      renderSidebar();
    } else {
      showPlMsg(r.error ?? 'error', false);
    }
  };
  document.getElementById('pl-save')!.onclick = async () => {
    const name = (document.getElementById('pl-name') as HTMLInputElement).value.trim();
    if (!name) { showPlMsg(tr('pipeline.nameRequired'), false); return; }
    const cwdVal = (document.getElementById('pl-cwd') as HTMLInputElement).value.trim();
    collectPipelineStages();
    await api.pipelineSave({ id: crypto.randomUUID(), name, stages: pipelineStages, cwd: cwdVal, createdAt: Date.now() });
    showPlMsg(tr('pipeline.savedOk'), true);
    renderPipelineSaved();
  };
}

function showPlMsg(text: string, ok: boolean): void {
  const el = document.getElementById('pl-msg')!;
  el.textContent = text;
  el.className = 'test-msg ' + (ok ? 'ok' : 'bad');
}

function renderPipelineStages(): void {
  const container = document.getElementById('pl-stages')!;
  container.innerHTML = pipelineStages.map((s, i) => `
    <div class="pl-stage" data-idx="${i}">
      <div class="pl-stage-head">
        <input class="pl-stage-label" value="${esc(s.label || '')}" placeholder="Step ${i + 1}" />
        <select class="pl-stage-engine">
          <option value="direct" ${s.engine === 'direct' ? 'selected' : ''}>${tr('engine.direct')}</option>
          <option value="directV2" ${s.engine === 'directV2' ? 'selected' : ''}>${tr('engine.directV2')}</option>
          ${pluginEngineIds.includes('claudeCode' as EngineKind) ? `<option value="claudeCode" ${s.engine === 'claudeCode' ? 'selected' : ''}>${tr('engine.claudeCode')}</option>` : ''}
          ${pluginEngineIds.includes('codex' as EngineKind) ? `<option value="codex" ${s.engine === 'codex' ? 'selected' : ''}>${tr('engine.codex')}</option>` : ''}
        </select>
        ${pipelineStages.length > 1 ? `<button class="ghost pl-stage-del" data-idx="${i}">✕</button>` : ''}
      </div>
      <textarea class="pl-stage-prompt" placeholder="${esc(tr('pipeline.stagePrompt'))}">${esc(s.prompt)}</textarea>
    </div>
  `).join('');
  // 绑定删除
  container.querySelectorAll<HTMLElement>('.pl-stage-del').forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.idx);
      pipelineStages.splice(idx, 1);
      renderPipelineStages();
    };
  });
}

function collectPipelineStages(): void {
  const stages = document.querySelectorAll<HTMLElement>('.pl-stage');
  pipelineStages = Array.from(stages).map((el, i) => ({
    engine: (el.querySelector('.pl-stage-engine') as HTMLSelectElement).value as EngineKind,
    prompt: (el.querySelector('.pl-stage-prompt') as HTMLTextAreaElement).value,
    label: (el.querySelector('.pl-stage-label') as HTMLInputElement).value || `Step ${i + 1}`,
  }));
}

async function renderPipelineSaved(): Promise<void> {
  const list = document.getElementById('pl-saved-list');
  if (!list) return;
  const templates = await api.pipelineTemplates();
  if (!templates.length) {
    list.innerHTML = `<div class="pl-empty">${esc(tr('pipeline.noSaved'))}</div>`;
    return;
  }
  list.innerHTML = templates.map((t) => `
    <div class="pl-saved-item" data-id="${esc(t.id)}">
      <div class="pl-saved-name">${esc(t.name)}</div>
      <div class="pl-saved-meta">${t.stages.length} steps · ${t.stages.map((s: PipelineStage) => s.label || s.engine).join(' → ')}</div>
      <div class="pl-saved-actions">
        <button class="ghost pl-load" data-id="${esc(t.id)}">${esc(tr('pipeline.load'))}</button>
        <button class="ghost pl-del-saved" data-id="${esc(t.id)}">${esc(tr('pipeline.delete'))}</button>
      </div>
    </div>
  `).join('');
  list.querySelectorAll<HTMLElement>('.pl-load').forEach((btn) => {
    btn.onclick = () => {
      const tpl = templates.find((t) => t.id === btn.dataset.id);
      if (!tpl) return;
      pipelineName = tpl.name;
      pipelineStages = tpl.stages.map((s: PipelineStage) => ({ ...s }));
      (document.getElementById('pl-name') as HTMLInputElement).value = tpl.name;
      if (tpl.cwd) (document.getElementById('pl-cwd') as HTMLInputElement).value = tpl.cwd;
      renderPipelineStages();
    };
  });
  list.querySelectorAll<HTMLElement>('.pl-del-saved').forEach((btn) => {
    btn.onclick = async () => {
      await api.pipelineDelete(btn.dataset.id!);
      renderPipelineSaved();
    };
  });
}

// ──────────────────────────────────────────────────────────────────────
// MARK: 模板库 UI
// ──────────────────────────────────────────────────────────────────────

// 模板卡图标:内置模板的 icon 字段是 emoji(main.ts 数据源,含历史自定义模板),
// 渲染层按 emoji→SVG 映射统一成系统图标;未映射的一律 fallback 剪贴板图标,emoji 不再直达 UI。
// Template card icon: builtin rows store emoji in `icon`; map them to SVGI at render time, fallback to clipboard.
const TPL_ICON_MAP: Record<string, string> = {
  '🔍': svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),                       // 代码审查→放大镜
  '🐛': svg('<rect x="8" y="9" width="8" height="10" rx="4"/><path d="M10 9a2 2 0 014 0"/><path d="M4 13h4M16 13h4M5 8.5L8.5 11M19 8.5L15.5 11M5 18l3.5-2.5M19 18l-3.5-2.5"/>'), // bug
  '📝': svg('<path d="M17 3.5a2.1 2.1 0 013 3L8 18.5 4 20l1.5-4z"/><path d="M14 6l3.5 3.5"/>'),   // 文档→钢笔
  '🧪': svg('<path d="M10 3v6L4.7 18a2 2 0 001.8 3h11a2 2 0 001.8-3L14 9V3"/><path d="M8.5 3h7M7.5 15h9"/>'), // 测试→试管
  '🔨': svg('<path d="M14 4l6 6-2.5 2.5-6-6z"/><path d="M12.5 8.5L4 17v3h3l8.5-8.5"/>'),          // 重构→锤子
  '📖': svg('<path d="M4 5.5A2.5 2.5 0 016.5 3H20v15H6.5A2.5 2.5 0 004 20.5z"/><path d="M4 18a2.5 2.5 0 012.5-2.5H20"/>'), // 解释→书
  '⚡': ICON.bolt,                                                                                // 性能→闪电(fill 已在 ICON 内)
  '🛡️': SVGI_SET.shield2(), '🛡': SVGI_SET.shield2(),                                            // 安全→盾
  '🔄': svg('<path d="M3.5 12a8.5 8.5 0 0114.8-5.7L21 9M21 3v6h-6"/><path d="M20.5 12a8.5 8.5 0 01-14.8 5.7L3 15M3 21v-6h6"/>'), // 迁移→双循环
  '🏗️': svg('<path d="M3 21h18M5 21V8l7-5 7 5v13"/><path d="M9 21v-5h6v5M9 10h.01M12 10h.01M15 10h.01"/>'), // 架构→楼
};
function tplIconSvg(icon: string | undefined): string {
  return (icon && TPL_ICON_MAP[icon]) || sv.clipboard;
}

function renderTemplates(): void {
  const root = document.getElementById('templates-root')!;
  root.innerHTML = `<div class="tpl-loading">${esc(tr('common.loading'))}</div>`;
  api.templateList().then((templates) => {
    // 按 category 分组
    const groups = new Map<string, typeof templates>();
    for (const tpl of templates) {
      const cat = tpl.category || '其他';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat)!.push(tpl);
    }
    root.innerHTML = `
      <div class="tpl-head">
        <div class="tpl-title">${esc(tr('templates.title'))}</div>
        <div class="tpl-sub">${esc(tr('templates.sub'))}</div>
      </div>
      <div class="tpl-body">
        ${[...groups.entries()].map(([cat, items]) => `
          <div class="tpl-cat">
            <h3>${esc(cat)}</h3>
            <div class="tpl-grid">
              ${items.map((tpl) => `
                <div class="tpl-card" data-id="${esc(tpl.id)}">
                  <div class="tpl-card-icon">${tplIconSvg(tpl.icon)}</div>
                  <div class="tpl-card-name">${esc(tpl.name)}</div>
                  <div class="tpl-card-desc">${esc(tpl.description)}</div>
                  <div class="tpl-card-engine">${esc(engineLabel(lang, tpl.engine))}</div>
                  <div class="tpl-card-actions">
                    <button class="primary tpl-use" data-id="${esc(tpl.id)}">${esc(tr('templates.use'))}</button>
                    ${tpl.builtin ? '' : `<button class="ghost tpl-del" data-id="${esc(tpl.id)}">✕</button>`}
                  </div>
                </div>
              `).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `;
    // 绑定使用按钮
    root.querySelectorAll<HTMLElement>('.tpl-use').forEach((btn) => {
      btn.onclick = async () => {
        const tpl = templates.find((t) => t.id === btn.dataset.id);
        if (!tpl) return;
        const cwd = selectedId ? convs.get(selectedId)?.cwd ?? '' : '';
        const conv = await api.newConversation(cwd || undefined, tpl.engine);
        selectedId = conv.id;
        showChat();
        renderSidebar();
        // 填入 prompt
        const composer = document.getElementById('composer') as HTMLTextAreaElement;
        composer.value = tpl.prompt;
        autosize(composer);
        composer.focus();
      };
    });
    root.querySelectorAll<HTMLElement>('.tpl-del').forEach((btn) => {
      btn.onclick = async () => {
        await api.templateDelete(btn.dataset.id!);
        renderTemplates();
      };
    });
  });
}

// ──────────────────────────────────────────────────────────────────────
// MARK: 成本看板 UI — Canvas 趋势图 + 预算熔断
// ──────────────────────────────────────────────────────────────────────

function renderCost(): void {
  const root = document.getElementById('cost-root')!;
  root.innerHTML = `<div class="cost-loading">${esc(tr('common.loading'))}</div>`;
  Promise.all([api.getCostStats(), api.getBudget()]).then(([stats, budget]) => {
    budgetCache = budget;
    const hasData = stats.today > 0 || stats.week > 0 || stats.month > 0 || Object.keys(stats.byEngine).length > 0;
    root.innerHTML = `
      <div class="cost-head">
        <div class="cost-title">${esc(tr('cost.title'))}</div>
        <div class="cost-sub">${esc(tr('cost.sub'))}</div>
      </div>
      ${!hasData ? `<div class="cost-empty">${esc(tr('cost.noData'))}</div>` : `
      <div class="cost-overview">
        <div class="cost-card"><div class="cc-num">$${stats.today.toFixed(4)}</div><div class="cc-lbl">${esc(tr('cost.today'))}</div></div>
        <div class="cost-card"><div class="cc-num">$${stats.week.toFixed(4)}</div><div class="cc-lbl">${esc(tr('cost.week'))}</div></div>
        <div class="cost-card"><div class="cc-num">$${stats.month.toFixed(4)}</div><div class="cc-lbl">${esc(tr('cost.month'))}</div></div>
      </div>
      <div class="cost-chart-section">
        <h3>${esc(tr('cost.trend'))}</h3>
        <canvas id="cost-canvas" width="800" height="200"></canvas>
      </div>
      <div class="cost-engine-section">
        <h3>${esc(tr('cost.byEngine'))}</h3>
        <div class="cost-engines">
          ${Object.entries(stats.byEngine).map(([eng, cost]) => {
            const maxC = Math.max(0.0001, ...Object.values(stats.byEngine));
            const pct = Math.round((cost / maxC) * 100);
            return `<div class="cost-eng">
              <span class="ce-name">${esc(engineLabel(lang, eng as EngineKind))}</span>
              <div class="ce-bar"><div class="ce-fill" style="width:${pct}%"></div></div>
              <span class="ce-val">$${cost.toFixed(4)}</span>
            </div>`;
          }).join('') || `<div class="cost-empty">${esc(tr('cost.noData'))}</div>`}
        </div>
      </div>`}
      <div class="cost-budget-section">
        <h3>${esc(tr('cost.budget'))}</h3>
        <div class="cost-budget-form">
          <div class="field">
            <label><input type="checkbox" id="cb-enabled" ${budget.enabled ? 'checked' : ''} style="width:auto;margin-right:6px" />${esc(tr('cost.budgetEnable'))}</label>
          </div>
          <div class="field">
            <label>${esc(tr('cost.perSession'))}</label>
            <input id="cb-session" type="number" step="0.01" value="${budget.perSessionLimit}" placeholder="0 = 不限" />
          </div>
          <div class="field">
            <label>${esc(tr('cost.dailyLimit'))}</label>
            <input id="cb-daily" type="number" step="0.01" value="${budget.dailyLimit}" placeholder="0 = 不限" />
          </div>
          <div class="field">
            <button class="primary" id="cb-save">${esc(tr('cost.saveBudget'))}</button>
            <span class="test-msg" id="cb-msg"></span>
          </div>
        </div>
      </div>
    `;
    // 画趋势图(仅在有数据时)
    if (hasData) drawCostChart(stats.byDay);
    // 保存预算
    document.getElementById('cb-save')!.onclick = async () => {
      const b = {
        enabled: (document.getElementById('cb-enabled') as HTMLInputElement).checked,
        perSessionLimit: Number((document.getElementById('cb-session') as HTMLInputElement).value) || 0,
        dailyLimit: Number((document.getElementById('cb-daily') as HTMLInputElement).value) || 0,
      };
      const r = await api.saveBudget(b);
      const msg = document.getElementById('cb-msg')!;
      msg.textContent = r.ok ? tr('cost.budgetSaved') : 'error';
      msg.className = 'test-msg ' + (r.ok ? 'ok' : 'bad');
      if (r.ok) budgetCache = b;
    };
  });
}

// Canvas 画 14 天成本趋势柱状图(零依赖)
function drawCostChart(data: Array<{ date: string; cost: number }>): void {
  const canvas = document.getElementById('cost-canvas') as HTMLCanvasElement;
  if (!canvas) return;
  const ctx = canvas.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  const cw = canvas.clientWidth || 800;
  const ch = 200;
  canvas.width = cw * dpr;
  canvas.height = ch * dpr;
  ctx.scale(dpr, dpr);
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-elev').trim() || '#242429';
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#e8b339';
  const border = getComputedStyle(document.documentElement).getPropertyValue('--border').trim() || '#34343c';
  const textDim = getComputedStyle(document.documentElement).getPropertyValue('--text-dim').trim() || '#9a9aa4';
  // 背景
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cw, ch);
  const maxCost = Math.max(0.001, ...data.map((d) => d.cost));
  const barW = (cw - 40) / data.length;
  const chartH = ch - 50;
  // 轴线
  ctx.strokeStyle = border;
  ctx.beginPath();
  ctx.moveTo(30, 10);
  ctx.lineTo(30, chartH + 10);
  ctx.lineTo(cw - 10, chartH + 10);
  ctx.stroke();
  // 柱状
  data.forEach((d, i) => {
    const h = maxCost > 0 ? (d.cost / maxCost) * chartH : 0;
    const x = 32 + i * barW;
    const y = chartH + 10 - h;
    ctx.fillStyle = accent;
    ctx.fillRect(x, y, barW - 3, h);
    // x 轴日期(只显示 月/日)
    if (i % 2 === 0) {
      ctx.fillStyle = textDim;
      ctx.font = '10px sans-serif';
      const label = d.date.slice(5); // MM-DD
      ctx.fillText(label, x, chartH + 22);
    }
  });
  // y 轴最大值标注
  ctx.fillStyle = textDim;
  ctx.font = '10px sans-serif';
  ctx.fillText(`$${maxCost.toFixed(4)}`, 2, 15);
}

// ──────────────────────────────────────────────────────────────────────
// MARK: 会话分支 — 在 turn 菜单中添加"从此处分叉"
// ──────────────────────────────────────────────────────────────────────

async function branchFromTurn(convId: string, turnIdx: number): Promise<void> {
  const r = await api.branchFromTurn(convId, turnIdx);
  if (r.ok && r.convId) {
    selectedId = r.convId;
    showChat();
    renderSidebar();
  }
}

// ──────────────────────────────────────────────────────────────────────
// MARK: 可视化规则生成器 — 在 rules tab 中添加
// ──────────────────────────────────────────────────────────────────────

function openRuleGenerator(): void {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.id = 'rule-gen-modal';
  modal.innerHTML = `
    <div class="modal-card" style="max-width:560px">
      <h3>${esc(tr('rules.gen.title'))}</h3>
      <div class="rg-body">
        <div class="field"><label>${esc(tr('rules.gen.lang'))}</label><select id="rg-lang">
          <option value="typescript">TypeScript</option>
          <option value="javascript">JavaScript</option>
          <option value="python">Python</option>
          <option value="rust">Rust</option>
          <option value="go">Go</option>
          <option value="swift">Swift</option>
        </select></div>
        <div class="field"><label>${esc(tr('rules.gen.naming'))}</label><select id="rg-naming">
          <option value="camelCase">camelCase</option>
          <option value="PascalCase">PascalCase</option>
          <option value="snake_case">snake_case</option>
          <option value="SCREAMING_SNAKE">SCREAMING_SNAKE (常量)</option>
        </select></div>
        <div class="field"><label>${esc(tr('rules.gen.indent'))}</label><select id="rg-indent">
          <option value="2spaces">2 空格</option>
          <option value="4spaces">4 空格</option>
          <option value="tabs">Tab</option>
        </select></div>
        <div class="field"><label>${esc(tr('rules.gen.comment'))}</label><select id="rg-comment">
          <option value="bilingual">中英双语</option>
          <option value="chinese">仅中文</option>
          <option value="english">仅英文</option>
          <option value="none">不加注释</option>
        </select></div>
        <div class="field"><label>${esc(tr('rules.gen.banned'))}</label><input id="rg-banned" placeholder="eval, exec, ..." /></div>
        <div class="field"><label>${esc(tr('rules.gen.extra'))}</label><textarea id="rg-extra" rows="3" placeholder="${esc(tr('rules.gen.extraPh'))}"></textarea></div>
      </div>
      <div class="actions">
        <button id="rg-cancel">${esc(tr('common.cancel'))}</button>
        <button class="primary" id="rg-gen">${esc(tr('rules.gen.generate'))}</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  document.getElementById('rg-cancel')!.onclick = () => modal.remove();
  document.getElementById('rg-gen')!.onclick = async () => {
    const cfg = {
      codeStyle: (document.getElementById('rg-lang') as HTMLSelectElement).value,
      namingConvention: (document.getElementById('rg-naming') as HTMLSelectElement).value,
      indent: (document.getElementById('rg-indent') as HTMLSelectElement).value as 'tabs' | '2spaces' | '4spaces',
      commentStyle: (document.getElementById('rg-comment') as HTMLSelectElement).value as 'bilingual' | 'chinese' | 'english' | 'none',
      bannedApis: (document.getElementById('rg-banned') as HTMLInputElement).value,
      extraRules: (document.getElementById('rg-extra') as HTMLTextAreaElement).value,
    };
    const r = await api.rulesGenerate(cfg);
    if (r.ok && r.content) {
      // 写入 rules editor
      if (rulesEditor) rulesEditor.value = r.content;
      modal.remove();
    }
  };
}

// ── Custom Tools 视图 ──
// 用户通过 UI 注册自定义工具(name + JSON Schema + shell 命令模板),Direct 引擎自动加载。
async function renderCTools(): Promise<void> {
  const root = document.getElementById('ctools-view')!;
  const r = await api.customToolList();
  const items = r.ok ? r.items ?? [] : [];
  root.innerHTML = `
    <div class="card">
      <h2>${tr('ctool.title')}</h2>
      <div class="sub">${tr('ctool.sub')}</div>
      <button id="ct-add" class="primary" style="margin:12px 0">${tr('ctool.add')}</button>
      <div id="ct-list"></div>
    </div>
  `;
  const listEl = document.getElementById('ct-list')!;
  if (!items.length) {
    listEl.innerHTML = `<div class="empty-hint">${tr('ctool.empty')}</div>`;
  } else {
    listEl.innerHTML = items.map((it) => `
      <div class="ctool-card" data-id="${it.id}">
        <div class="ctool-head">
          <div class="ctool-title-row">
            <strong>${esc(it.name)}</strong>
          </div>
          <span class="ctool-actions">
            <button class="ghost sm ct-edit" data-id="${it.id}">${tr('common.edit')}</button>
            <button class="ghost sm ct-del">${tr('ctool.delete')}</button>
          </span>
        </div>
        ${it.description ? `<div class="ctool-desc">${esc(it.description)}</div>` : ''}
        <div class="ctool-cmd"><code>${esc(it.commandTpl)}</code></div>
      </div>
    `).join('');
    listEl.querySelectorAll<HTMLElement>('.ct-del').forEach((btn) => {
      btn.onclick = async () => {
        const card = btn.closest('.ctool-card') as HTMLElement;
        await api.customToolDelete(card.dataset.id!);
        showMsg(tr('ctool.deleted'), true);
        renderCTools();
      };
    });
    listEl.querySelectorAll<HTMLElement>('.ct-edit').forEach((btn) => {
      btn.onclick = () => {
        const item = items.find((i) => i.id === btn.dataset.id);
        if (item) openCToolEditor(item);
      };
    });
  }
  document.getElementById('ct-add')!.onclick = () => openCToolEditor(null);
}

function openCToolEditor(existing: { id: string; name: string; description: string; parameters: Record<string, unknown>; commandTpl: string; timeoutMs: number } | null): void {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal-box" style="max-width:560px">
      <h3>${tr('ctool.title')}</h3>
      <div class="settings-grid">
        <div class="field"><label>${tr('ctool.name')}</label><input id="ct-name" placeholder="${esc(tr('ctool.namePh'))}" value="${existing?.name ?? ''}" /></div>
        <div class="field"><label>${tr('ctool.desc')}</label><input id="ct-desc" placeholder="${esc(tr('ctool.descPh'))}" value="${existing?.description ?? ''}" /></div>
        <div class="field"><label>${tr('ctool.cmd')}</label><input id="ct-cmd" placeholder="${esc(tr('ctool.cmdPh'))}" value="${existing?.commandTpl ?? ''}" /></div>
        <div class="field"><label>${tr('ctool.timeout')}</label><input id="ct-timeout" type="number" value="${existing?.timeoutMs ?? 120}" /></div>
        <div class="field" style="grid-column:1/-1"><label>${tr('ctool.params')}</label><textarea id="ct-params" rows="4" placeholder="${esc(tr('ctool.paramsPh'))}">${existing ? esc(JSON.stringify(existing.parameters, null, 2)) : ''}</textarea></div>
      </div>
      <div class="actions">
        <button id="ct-cancel">${tr('common.cancel')}</button>
        <button class="primary" id="ct-save">${tr('ctool.save')}</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  document.getElementById('ct-cancel')!.onclick = () => modal.remove();
  document.getElementById('ct-save')!.onclick = async () => {
    const name = (document.getElementById('ct-name') as HTMLInputElement).value.trim();
    if (!name) { uxToast.warn(tr('toast.ctoolNameRequired')); return; }
    await api.customToolSave({
      id: existing?.id ?? '',
      name,
      description: (document.getElementById('ct-desc') as HTMLInputElement).value,
      parameters: JSON.parse((document.getElementById('ct-params') as HTMLTextAreaElement).value || '{}'),
      commandTpl: (document.getElementById('ct-cmd') as HTMLInputElement).value,
      timeoutMs: Number((document.getElementById('ct-timeout') as HTMLInputElement).value) || 120,
    });
    modal.remove();
    showMsg(tr('ctool.saved'), true);
    renderCTools();
  };
}

// ── 记忆时间线视图 ──
// ── 记忆时间线 / Memory Timeline ──
// 衰减/去重按钮的反馈消息——跨 renderTimeline 重建保留。
let memTimelineMsg = '';
let tlPage = 0;
const TL_PAGE_SIZE = 50;
function setMemMsg(text: string, ok: boolean): void {
  memTimelineMsg = text;
  const el = document.getElementById('mem-msg');
  if (el) { el.textContent = text; el.className = 'test-msg ' + (ok ? 'ok' : 'bad'); }
}

async function renderTimeline(): Promise<void> {
  const root = document.getElementById('timeline-view')!;
  const r = await api.memoryTimeline();
  if (!r.ok) { setMemMsg(r.error ?? tr('memory.loadFail'), false); return; }
  const items = r.items ?? [];
  const sorted = [...items].sort((a, b) => b.created_at - a.created_at);
  const totalPages = Math.max(1, Math.ceil(sorted.length / TL_PAGE_SIZE));
  if (tlPage >= totalPages) tlPage = totalPages - 1;
  if (tlPage < 0) tlPage = 0;
  const pageItems = sorted.slice(tlPage * TL_PAGE_SIZE, (tlPage + 1) * TL_PAGE_SIZE);
  const msgHtml = memTimelineMsg ? `<span id="mem-msg" class="test-msg" style="margin-left:8px">${esc(memTimelineMsg)}</span>` : '';
  root.innerHTML = `
    <div class="card">
      <h2 style="font-size:16px;margin:0 0 4px">${tr('mem.timeline')}</h2>
      <div class="sub" style="margin-bottom:12px">${tr('mem.timelineSub')}</div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap">
        <div class="seg">
          <button class="seg-btn" id="mem-decay-btn">${tr('mem.decay')}</button>
          <button class="seg-btn" id="mem-dedup-btn">${tr('mem.dedup')}</button>
        </div>
        <span class="sub">${tr('mem.pruneThreshold')}</span>
        ${msgHtml}
      </div>
      <div id="mem-tl-list"></div>
      ${totalPages > 1 ? `
      <div class="tl-pager">
        <button class="ghost tl-prev" ${tlPage === 0 ? 'disabled' : ''}>‹</button>
        <span class="tl-page-info">${tlPage + 1} / ${totalPages}（共 ${sorted.length} 条）</span>
        <button class="ghost tl-next" ${tlPage >= totalPages - 1 ? 'disabled' : ''}>›</button>
      </div>` : sorted.length > 0 ? `<div class="tl-page-info" style="text-align:center;padding:8px;color:var(--text-faint)">共 ${sorted.length} 条</div>` : ''}
    </div>
  `;
  const listEl = document.getElementById('mem-tl-list')!;
  if (!pageItems.length) {
    listEl.innerHTML = `<div class="empty-hint">${esc(tr('mem.empty'))}</div>`;
  } else {
    listEl.innerHTML = pageItems.map((m) => {
      const date = new Date(m.created_at).toLocaleString();
      const w = Math.round(m.weight * 100);
      const wColor = w > 60 ? '#4caf50' : w > 30 ? '#e8b339' : '#f44336';
      const wLabel = w > 60 ? '高' : w > 30 ? '中' : '低';
      return `<div class="mem-tl-item">
        <div class="mem-tl-row">
          <span class="mem-tl-badge" style="background:${wColor}1a;color:${wColor}">${wLabel} ${w}%</span>
          <span class="mem-tl-date">${date}</span>
          <span class="mem-tl-used">使用 ${m.useCount} 次</span>
        </div>
        <div class="mem-tl-text">${esc(m.content)}</div>
      </div>`;
    }).join('');
  }
  document.getElementById('mem-decay-btn')!.onclick = async () => {
    const dr = await api.memoryDecay();
    if (dr.ok) setMemMsg(tr('mem.decayDone', { n: dr.pruned ?? 0 }), true);
    else setMemMsg(dr.error ?? 'error', false);
    renderTimeline();
  };
  document.getElementById('mem-dedup-btn')!.onclick = async () => {
    const dr = await api.memoryDedup();
    if (dr.ok) setMemMsg(tr('mem.dedupDone', { n: dr.pruned ?? 0 }), true);
    else setMemMsg(dr.error ?? 'error', false);
    renderTimeline();
  };
  // 分页按钮
  const prevBtn = root.querySelector('.tl-prev');
  const nextBtn = root.querySelector('.tl-next');
  if (prevBtn) (prevBtn as HTMLElement).onclick = () => { tlPage--; renderTimeline(); };
  if (nextBtn) (nextBtn as HTMLElement).onclick = () => { tlPage++; renderTimeline(); };
}

// ── 会话导出 ──
function openExportMenu(convId: string): void {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal-box" style="max-width:360px;text-align:center">
      <h3>${tr('export.title')}</h3>
      <div style="display:flex;gap:8px;justify-content:center;margin:16px 0">
        <button class="primary" id="ex-md">${ICON.doc} ${tr('export.md')}</button>
        <button class="primary" id="ex-html">${ICON.globe} ${tr('export.html')}</button>
        <button class="primary" id="ex-json">{ } ${tr('export.json')}</button>
      </div>
      <button class="ghost" id="ex-cancel">${tr('common.cancel')}</button>
    </div>
  `;
  document.body.appendChild(modal);
  const close = () => modal.remove();
  document.getElementById('ex-cancel')!.onclick = close;
  document.getElementById('ex-md')!.onclick = async () => { close(); await doExport(convId, 'markdown'); };
  document.getElementById('ex-html')!.onclick = async () => { close(); await doExport(convId, 'html'); };
  document.getElementById('ex-json')!.onclick = async () => { close(); await doExport(convId, 'json'); };
}

async function doExport(convId: string, format: 'markdown' | 'html' | 'json'): Promise<void> {
  const r = await api.exportConversation(convId, format);
  if (r.ok && r.path) showMsg(tr('export.saved', { path: r.path }), true);
  else if (!r.ok && r.error !== 'cancelled') showMsg(tr('export.failed', { msg: r.error ?? '' }), false);
}

// ── Agent 行为回放模态框 ──
// 逐步展示某 turn 的工具调用(steps),高亮当前步骤,显示 args 和 result。
function openReplay(turnIdx: number): void {
  if (!selectedId) return;
  const conv = convs.get(selectedId);
  if (!conv) return;
  const turn = conv.turns[turnIdx];
  if (!turn || !turn.steps.length) { uxToast.info(tr('toast.replayNoSteps')); return; }
  let stepIdx = 0;
  let playing = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  document.body.appendChild(modal);

  function render(): void {
    const step = turn.steps[stepIdx];
    const progress = `${stepIdx + 1} / ${turn.steps.length}`;
    modal.innerHTML = `
      <div class="modal-box" style="max-width:680px">
        <div class="replay-header">
          <h3>${tr('replay.title')} — ${tr('replay.step', { n: stepIdx + 1 })} (${progress})</h3>
        </div>
        <div class="replay-progress">
          ${turn.steps.map((_, i) => `<div class="replay-dot ${i < stepIdx ? 'done' : i === stepIdx ? 'active' : ''}"></div>`).join('')}
        </div>
        <div class="replay-body">
          <div class="replay-step">
            <div class="replay-tool">${ICON.wrench} ${esc(step.name)}</div>
            ${step.durationMs != null ? `<span class="replay-dur">${tr('replay.duration', { ms: step.durationMs })}</span>` : ''}
            <div class="replay-section">
              <div class="replay-label">${tr('replay.toolCall')}</div>
              <pre class="replay-args">${esc(step.args.slice(0, 4000))}</pre>
            </div>
            <div class="replay-section">
              <div class="replay-label">${tr('replay.result')}</div>
              <pre class="replay-result">${esc(step.result.slice(0, 3000))}</pre>
            </div>
          </div>
        </div>
        <div class="replay-controls">
          <button id="rp-prev" class="ghost" ${stepIdx === 0 ? 'disabled' : ''}>${tr('replay.prev')}</button>
          <button id="rp-play" class="primary">${playing ? tr('replay.pause') : tr('replay.play')}</button>
          <button id="rp-next" class="ghost" ${stepIdx === turn.steps.length - 1 ? 'disabled' : ''}>${tr('replay.next')}</button>
          <button id="rp-close" class="ghost">${tr('common.cancel')}</button>
        </div>
      </div>
    `;
    document.getElementById('rp-close')!.onclick = () => { stop(); modal.remove(); };
    document.getElementById('rp-prev')!.onclick = () => { stop(); if (stepIdx > 0) { stepIdx--; render(); } };
    document.getElementById('rp-next')!.onclick = () => { stop(); if (stepIdx < turn.steps.length - 1) { stepIdx++; render(); } };
    document.getElementById('rp-play')!.onclick = () => {
      if (playing) { stop(); render(); return; }
      playing = true;
      timer = setInterval(() => {
        if (stepIdx < turn.steps.length - 1) { stepIdx++; render(); }
        else { stop(); showMsg(tr('replay.done'), true); }
      }, 1500);
      render();
    };
  }

  function stop(): void {
    playing = false;
    if (timer) { clearInterval(timer); timer = null; }
  }

  render();
}

// ──────────────────────────────────────────────────────────────────────
// MARK: 全局对话搜索(Ctrl+Shift+F)— 跨所有会话 FTS5 搜索历史对话
// ──────────────────────────────────────────────────────────────────────
const searchOverlay = document.getElementById('search-overlay')!;
const searchInput = document.getElementById('search-input') as HTMLInputElement;
const searchResults = document.getElementById('search-results')!;
let searchDebounce: ReturnType<typeof setTimeout> | null = null;

let searchFocusRestore: (() => void) | null = null;
function openSearch(): void {
  searchOverlay.classList.remove('js-hidden');
  searchInput.value = '';
  searchResults.innerHTML = '';
  searchInput.focus();
  searchFocusRestore = trapFocus(searchOverlay);
}
function closeSearch(): void {
  searchOverlay.classList.add('js-hidden');
  if (searchFocusRestore) { searchFocusRestore(); searchFocusRestore = null; }
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

searchInput.addEventListener('input', () => {
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(async () => {
    const q = searchInput.value.trim();
    if (!q) { searchResults.innerHTML = ''; return; }
    try {
      const items = await api.searchHistory(q);
      if (!items.length) {
        searchResults.innerHTML = `<div class="search-empty">无匹配结果</div>`;
        return;
      }
      searchResults.innerHTML = items.map((r) => {
        const roleBadge = r.role === 'user' ? '<span class="search-role user">用户</span>' : '<span class="search-role ai">AI</span>';
        const convBadge = r.convTitle ? `<span class="search-conv">${escHtml(r.convTitle)}</span>` : '';
        const content = r.content.length > 200 ? r.content.slice(0, 200) + '…' : r.content;
        const clickable = r.convId ? 'search-clickable' : '';
        return `<div class="search-item ${clickable}" data-conv-id="${r.convId ?? ''}">${roleBadge}${convBadge}<div class="search-snippet">${escHtml(content)}</div></div>`;
      }).join('');
      searchResults.querySelectorAll<HTMLElement>('.search-item').forEach((el) => {
        el.onclick = () => {
          const convId = el.dataset.convId;
          if (convId) {
            closeSearch();
            selectedId = convId;
            showChat();
            renderSidebar();
          }
        };
      });
    } catch { /* ignore */ }
  }, 300);
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSearch();
});
document.getElementById('search-close')!.onclick = closeSearch;
searchOverlay.addEventListener('click', (e) => {
  if (e.target === searchOverlay) closeSearch();
});

// ──────────────────────────────────────────────────────────────────────
// MARK: 远程 Agent 直播面板 — 实时显示远程节点 Agent 的执行过程
// ──────────────────────────────────────────────────────────────────────
const livePanel = document.getElementById('live-panel')!;
const liveBody = document.getElementById('live-body')!;
const liveDot = document.getElementById('live-dot')!;
const liveTitle = document.getElementById('live-title')!;
let liveTokenBuf = '';

// 远程 Agent 事件转发到直播面板
window.kinet.onRemoteAgentEvent((ev) => {
  appendLiveEvent(ev);
});

// 聊天流链接预览:html/md 链接应用内渲染,不再丢系统浏览器看源码
mountLinkPreview(document.getElementById('turns')!);

function liveEv(text: string, extraClass = ''): HTMLElement {
  const d = document.createElement('div');
  d.className = `live-event ${extraClass}`;
  d.innerHTML = `<span class="live-ts">${fmtLiveTs()}</span>${text}`;
  return d;
}

function fmtLiveTs(): string {
  const d = new Date();
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0') + ':' + d.getSeconds().toString().padStart(2, '0');
}

function appendLiveEvent(ev: { type: string; text?: string; name?: string; usd?: number; tokens?: number; message?: string; prompt?: string; summary?: string }): void {
  livePanel.classList.remove('js-hidden');
  switch (ev.type) {
    case 'start':
      liveTokenBuf = '';
      liveDot.classList.add('active');
      liveTitle.textContent = tr('live.title') + ' · ' + tr('live.running');
      liveBody.innerHTML = '';
      liveBody.appendChild(liveEv(tr('live.taskStart', { prompt: escHtml(ev.prompt || '') }), 'live-start'));
      break;
    case 'token':
      liveTokenBuf += ev.text ?? '';
      let tokenBox = liveBody.querySelector('.live-tokens') as HTMLElement | null;
      if (!tokenBox) {
        tokenBox = document.createElement('div');
        tokenBox.className = 'live-event live-tokens';
        liveBody.appendChild(tokenBox);
      }
      tokenBox.innerHTML = `<span class="live-ts">${fmtLiveTs()}</span><div class="live-token-text">${escHtml(liveTokenBuf)}</div>`;
      liveBody.scrollTop = liveBody.scrollHeight;
      break;
    case 'tool':
      liveTokenBuf = '';
      liveBody.appendChild(liveEv(tr('live.toolCall', { name: escHtml(ev.name || '') })));
      break;
    case 'status':
      liveBody.appendChild(liveEv(tr('live.status', { text: escHtml(ev.text || '') })));
      break;
    case 'cost':
      liveBody.appendChild(liveEv(tr('live.cost', { usd: (ev.usd ?? 0).toFixed(4), tokens: (ev.tokens ?? 0).toLocaleString() })));
      break;
    case 'done':
      liveDot.classList.remove('active');
      liveTitle.textContent = tr('live.title') + ' · ' + tr('live.done');
      liveBody.appendChild(liveEv(tr('live.completed', { summary: escHtml((ev.summary || '').slice(0, 300)) }), 'live-done'));
      break;
    case 'error':
      liveDot.classList.remove('active');
      liveTitle.textContent = tr('live.title') + ' · ' + tr('live.error');
      liveBody.appendChild(liveEv(tr('live.errorMsg', { msg: escHtml(ev.message || '') }), 'live-error'));
      break;
  }
  liveBody.scrollTop = liveBody.scrollHeight;
}

document.getElementById('live-close')!.onclick = () => {
  livePanel.classList.add('js-hidden');
};


// ── 后台 Job 指示条(M2 UI)──
// 会话视口右上角浮动 pill:显示运行中 job 数/成本,点开菜单可查看/终止。
// 独立 IIFE,不侵入既有会话渲染管线(job 事件走独立 job-event 频道)。
(() => {
  const jobs = new Map<string, import('../shared/types').JobInfo>();
  let pill: HTMLDivElement | null = null;
  let menu: HTMLDivElement | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;

  const STATUS_ICON: Record<string, string> = {
    queued: sv.hourglass, running: SVGI_SET.run(), paused: sv.pauseCircle, done: sv.checkCircle, failed: sv.xCircle, killed: sv.slashCircle,
  };

  function ensureDom(): void {
    if (pill) return;
    const style = document.createElement('style');
    style.textContent = `
      #job-pill { position: fixed; top: 14px; right: 18px; z-index: 9998; display: none;
        align-items: center; gap: 8px; padding: 6px 14px; border-radius: 20px;
        background: var(--panel, #1c2129); border: 1px solid var(--border, #30363d);
        color: var(--text, #e6edf3); font-size: 13px; cursor: pointer; user-select: none;
        box-shadow: 0 4px 16px rgba(0,0,0,.35); }
      #job-pill .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent, #58a6ff);
        animation: jobPulse 1.2s ease-in-out infinite; }
      @keyframes jobPulse { 0%,100% { opacity: .3; } 50% { opacity: 1; } }
      #job-menu { position: fixed; top: 52px; right: 18px; z-index: 9999; display: none;
        width: 380px; max-height: 60vh; overflow: auto; border-radius: 12px;
        background: var(--panel, #1c2129); border: 1px solid var(--border, #30363d);
        box-shadow: 0 8px 32px rgba(0,0,0,.5); }
      #job-menu .jm-item { padding: 10px 14px; border-bottom: 1px solid var(--border, #30363d); font-size: 13px; }
      #job-menu .jm-item:last-child { border-bottom: none; }
      #job-menu .jm-title { color: var(--text, #e6edf3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #job-menu .jm-meta { color: var(--text-faint, #8b949e); font-size: 12px; margin-top: 2px; }
      #job-menu .jm-kill { float: right; border: none; background: none; color: var(--danger, #f85149);
        cursor: pointer; font-size: 12px; padding: 2px 6px; }
      #job-menu .jm-empty { padding: 16px; color: var(--text-faint, #8b949e); font-size: 13px; text-align: center; }
    `;
    document.head.appendChild(style);
    pill = document.createElement('div');
    pill.id = 'job-pill';
    pill.addEventListener('click', toggleMenu);
    document.body.appendChild(pill);
    menu = document.createElement('div');
    menu.id = 'job-menu';
    document.body.appendChild(menu);
    document.addEventListener('click', (e) => {
      if (menu && !menu.contains(e.target as Node) && e.target !== pill) menu.style.display = 'none';
    });
  }

  function activeCount(): number {
    // paused 也算可见后台任务(重启后 workflow job 停在 paused,pill 隐藏=用户不知道有任务在等续跑)
    let n = 0;
    for (const j of jobs.values()) if (j.status === 'running' || j.status === 'queued' || j.status === 'paused') n++;
    return n;
  }

  function renderPill(): void {
    ensureDom();
    const active = activeCount();
    if (!pill) return;
    if (!active) { pill.style.display = 'none'; return; }
    let cost = 0;
    let paused = 0;
    for (const j of jobs.values()) {
      if (j.status === 'running' || j.status === 'queued') cost += j.costUSD;
      if (j.status === 'paused') paused++;
    }
    pill.innerHTML = `<span class="dot"></span> ${active} 个后台任务${paused ? ` · ${paused} 个待续跑` : ''} · $${cost.toFixed(3)}`;
    pill.style.display = 'flex';
  }

  function renderMenu(): void {
    if (!menu) return;
    const list = [...jobs.values()].filter((j) => ['running', 'queued', 'done', 'failed', 'killed', 'paused'].includes(j.status)).slice(0, 20);
    menu.innerHTML = list.length
      ? list.map((j) => `
        <div class="jm-item">
          <div class="jm-title">${STATUS_ICON[j.status] ?? ''} ${escapeHtml(j.title)}</div>
          <div class="jm-meta">${j.status} · $${j.costUSD.toFixed(4)} · ${new Date(j.createdAt).toLocaleTimeString()}${j.error ? ' · ' + escapeHtml(j.error.slice(0, 80)) : ''}</div>
          ${(j.status === 'running' || j.status === 'queued') ? `<button class="jm-kill" data-job="${j.id}">终止</button>` : ''}
          ${(j.status === 'paused' || ((j.status === 'killed' || j.status === 'failed') && j.kind === 'v3-deep')) ? `<button class="jm-resume" data-job="${j.id}">继续</button>` : ''}
        </div>`).join('')
      : '<div class="jm-empty">暂无后台任务</div>';
    menu.querySelectorAll<HTMLButtonElement>('.jm-kill').forEach((btn) => {
      btn.onclick = (e) => { e.stopPropagation(); void api.killJob(btn.dataset.job!); };
    });
    menu.querySelectorAll<HTMLButtonElement>('.jm-resume').forEach((btn) => {
      btn.style.cssText = 'float:right;border:none;background:none;color:var(--accent,#58a6ff);cursor:pointer;font-size:12px;padding:2px 6px;';
      btn.onclick = (e) => {
        e.stopPropagation();
        const id = btn.dataset.job!;
        const j = jobs.get(id);
        // workflow job 重启后无内存 worker,走 rewire 通道;失败把原因写回条目给用户看
        if (j?.kind === 'workflow') {
          void api.resumeWorkflowJob(id).then((r) => {
            if (!r.ok) { j.error = r.error ?? '续跑失败'; renderMenu(); }
          });
        } else {
          void api.resumeJob(id);
        }
      };
    });
  }

  function toggleMenu(): void {
    if (!menu) return;
    const show = menu.style.display !== 'block';
    if (show) { renderMenu(); menu.style.display = 'block'; } else { menu.style.display = 'none'; }
  }

  api.onJobUpdate((info) => {
    jobs.set(info.id, info);
    renderPill();
    if (menu && menu.style.display === 'block') renderMenu();
  });
  api.onJobEvent(() => { /* 预留:M3 断点进度细化;当前 job 事件只用于面板刷新 */ });
  // 冷启动拉一次 + 定时对账(防广播丢失)
  void api.listJobs().then((list) => { for (const j of list) jobs.set(j.id, j); renderPill(); });
  refreshTimer = setInterval(renderPill, 5000);
  void refreshTimer;
})();
