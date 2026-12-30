// 桌面宠物(pet):透明置顶小窗,头/眼跟随鼠标,表情随 Agent 状态变化。
// Desktop pet: a transparent always-on-top window whose head/eyes track the cursor
// and whose expression follows the Agent state.
//
// 设计要点 / Design notes:
// - 窗口默认 setIgnoreMouseEvents(true, { forward: true })(仅 macOS 支持转发):宠物身上
//   的鼠标事件穿透到下层窗口,不挡桌面操作。
// - 穿透切换由渲染层 mousemove 实时驱动,不靠主进程轮询:forward 只转发 mousemove(不转发
//   mousedown),所以必须在「光标进入身形」的第一次 mousemove 就把穿透关掉,用户随后按下才
//   不会穿到下层窗口。轮询 80ms 才切换的话,按下先于切换 = down 事件丢失 = 拖不动。
//   Click-through toggling is driven by renderer mousemove, not the poll loop: forward only
//   forwards mousemove (never mousedown), so the first mousemove inside the body must already
//   disable click-through, or the user's press lands on the window below and the drag never starts.
// - 不走 preload:宠物窗不需要任何主进程能力(状态由主进程 webContents.send 推过来),
//   和 splash 一样是纯展示窗,攻击面最小。
// - 鼠标轮询在主进程用 screen.getCursorScreenPoint() 而不是渲染层 mousemove:
//   光标在宠物窗外时渲染层收不到事件,但转头必须仍然工作。
// - 拖动:渲染层 pointerdown → ipc 'pet-drag-start' 记下光标/窗口原位,pointerup → 'pet-drag-end'。
//   拖动期间每帧 setPosition(原位 + 光标位移),与渲染层像素无关,缩放安全。
import { app, BrowserWindow, Menu, clipboard, desktopCapturer, ipcMain, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { getSettings, saveSettings } from './settings';
import { isAuthGateEnabled, isUnlocked, focusLoginWindow } from './auth';
import { t } from '../shared/i18n';

// 宠物窗尺寸(与 renderer/pet.ts 的 SVG viewBox 对齐;改尺寸必须同步改渲染层 CSS)。
// Pet window size — must match the SVG viewBox in renderer/pet.ts.
export const PET_W = 180;
export const PET_H = 190;

// 轮询频率:80ms 足够顺滑(眼睛/头部转动有 CSS 过渡兜底),CPU 可忽略。
// Poll rate: 80ms is smooth enough (CSS transitions smooth the head/eye motion).
const POLL_MS = 80;

// 状态类型:主进程把 AgentEvent 折叠成 PetState 推给窗口,渲染层按状态画表情。
// Pet state — the renderer draws an expression per state.
export type PetState = 'idle' | 'thinking' | 'working' | 'done' | 'error';

let petWin: BrowserWindow | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
// 当前状态:关掉再开宠物窗时沿用(不丢"正在工作"的上下文)。
// Current state: remembered across hide/show so reopening keeps the live context.
let curState: PetState = 'idle';

// ── 拖动状态机 / Drag state machine ──────────────────────────────────
// dragStartScreen = pointerdown 时光标屏幕坐标;dragStartWin = 当时窗口位置。
// 每帧新位置 = 窗口原位置 + (光标现在 - 光标当时),与渲染层像素无关,缩放安全。
// New window pos = original window pos + (cursor now − cursor then). DIP-safe.
let dragStartScreen: { x: number; y: number } | null = null;
let dragStartWin: { x: number; y: number } | null = null;

/** 创建宠物窗 / Create the pet window. */
export function createPet(): void {
  if (petWin && !petWin.isDestroyed()) return;
  const win = new BrowserWindow({
    width: PET_W,
    height: PET_H,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    transparent: true,
    show: false,
    // mac:不出现在 Mission Control / 应用切换里。
    // (跳过 expose 不在 BrowserWindow 可选项里,靠 skipTaskbar + setAlwaysOnTop level)
    webPreferences: {
      // 与主窗同一份 preload(sandbox + contextIsolation),只多暴露 window.kinetPet:
      // 收 pet-eyes/pet-state,发 pet-drag-start/end、pet-open。无 Node 能力。
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // mac: 所有桌面可见 + 浮在全屏 App 之上。'floating' 比 'screen-saver' 温和:
  // 仍在菜单栏/其它 floating 窗之下,不抢全屏注意。
  win.setAlwaysOnTop(true, 'floating');
  // 初始位置:主屏右下角,离边缘 24px。
  const d = screen.getPrimaryDisplay();
  const x = d.workArea.x + d.workArea.width - PET_W - 24;
  const y = d.workArea.y + d.workArea.height - PET_H - 24;
  win.setPosition(x, y, false);
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'pet.html'));
  win.on('closed', () => { petWin = null; stopPolling(); });
  win.webContents.on('did-finish-load', () => {
    sendState(curState);
    sendPet('pet-lang', getSettings().lang); // 渲染层文案跟主进程 lang,不跟系统 locale
  });
  petWin = win;
  registerPetIpc();
}

// ── 宠物窗专用 IPC(幂等注册)/ Pet-window IPC (idempotent) ─────────
let ipcRegistered = false;
function registerPetIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  // 渲染层 mousemove 进入身形 → 立即关穿透(forward 模式下 mousemove 能到渲染层,
  // mousedown 不能,所以必须在按下前完成切换)。
  // Renderer mousemove entered the body → disable click-through right away.
  ipcMain.on('pet-hover', (_e, inside: boolean) => {
    if (!petWin || petWin.isDestroyed() || dragStartScreen) return;
    petWin.setIgnoreMouseEvents(!inside, { forward: true });
    // 光标进入身形时顺带看一眼剪贴板:有新内容就冒「发给 Agent」气泡(不轮询,内容不出主进程)。
    // On enter, peek at the clipboard: new content → "send to agent" bubble (no polling; content stays in main).
    if (inside) peekClipboard();
  });
  ipcMain.on('pet-drag-start', () => {
    if (!petWin || petWin.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    dragStartScreen = { x: cur.x, y: cur.y };
    dragStartWin = petWin.getBounds();
    petWin.setIgnoreMouseEvents(false); // 拖动全程锁定不穿透
  });
  ipcMain.on('pet-drag-end', () => endDrag());
  ipcMain.on('pet-open', () => {
    // 宠物窗是 alwaysOnTop 的 key 窗口;从它直接 focus 主窗,macOS 会在焦点过渡时
    // 对主窗触发一次 zoom(缩成最小尺寸,看起来像"点了只会缩小")。
    // 先把 app 整体激活(与点 dock 图标同效),再打开主窗 —— 不从宠物窗直接抢焦点。
    // The pet is an always-on-top key window; focusing the dashboard straight from it
    // makes macOS zoom the dashboard to its min size on the focus transition. Activate
    // the app first (same as clicking the dock icon), then open the dashboard.
    if (process.platform === 'darwin') app.focus({ steal: true });
    petOpenCallback?.();
  });
  // 单击:有确认挂起 → 跳主窗;否则让渲染层切迷你状态条。Click: jump on confirm, else mini list.
  ipcMain.on('pet-click', () => onPetClick());
  // 右键:原生菜单弹在光标处。Right-click: native menu at cursor.
  ipcMain.on('pet-menu', () => popupContextMenu());
  // 迷你列表里选会话 / 新会话 / 停止。Pick a conversation / new / stop from the mini list.
  ipcMain.on('pet-focus-conv', (_e, id: string) => {
    if (process.platform === 'darwin') app.focus({ steal: true });
    deps?.focusConversation(id);
  });
  ipcMain.on('pet-new-conv', () => { void deps?.newConversation(); });
  ipcMain.on('pet-cancel-conv', (_e, id: string) => deps?.cancel(id));
  // 投喂:渲染层 drop 事件给的路径列表。Feed: file paths from the renderer's drop event.
  ipcMain.handle('pet-feed', async (_e, files: string[]) => {
    if (!files?.length) return { ok: false, error: 'no files' };
    if (!activeConvId()) return { ok: false, error: 'no active conversation' };
    await feedFiles(t(getSettings().lang, 'pet.feedFiles'), files);
    return { ok: true };
  });
  // 截图 → 文件 → 投喂。Screenshot → file → feed.
  ipcMain.handle('pet-screenshot', () => petScreenshotAndFeed());
  // 剪贴板感知:光标进入时主进程自己读(见 pet-hover),渲染层只收「有新内容」+ 预览首行。
  // 点气泡 → 把剪贴板全文作为消息发送。Clipboard: main reads on hover; renderer gets a hint.
  ipcMain.on('pet-clipboard', (_e, has: boolean) => sendPet('pet-clipboard', { has }));
  ipcMain.handle('pet-feed-clipboard', async () => {
    const text = lastClipboardText;
    lastClipboardText = '';
    if (!text) return { ok: false, error: 'empty' };
    if (!activeConvId()) return { ok: false, error: 'no active conversation' };
    await feedText(t(getSettings().lang, 'pet.feedClipboard'), text);
    sendPet('pet-clipboard', { has: false });
    return { ok: true };
  });
}

/** 上次看到的剪贴板文本(只用于判「是否有新内容」+ 投喂)。Last seen clipboard text. */
let lastClipboardText = '';
function peekClipboard(): void {
  try {
    const text = (clipboard.readText() || '').trim();
    if (!text || text === lastClipboardText) return;
    lastClipboardText = text;
    // 预览切 24 字符:气泡最宽 168px,再长靠 CSS 省略号。24-char preview; CSS ellipsis beyond.
    sendPet('pet-clipboard', { has: true, preview: text.split('\n')[0].slice(0, 24) });
  } catch { /* 剪贴板不可读 → 忽略 */ }
}

/** 推送任意消息到宠物窗(与 sendState 同样的帧销毁防御)。
 *  Push an arbitrary message to the pet window (same destroyed-frame guard). */
function sendPet(channel: string, payload: unknown): void {
  const win = petWin;
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.send(channel, payload);
  } catch { /* 帧已销毁 */ }
}

// 双击宠物 → 打开主窗:由 main.ts 注入(避免 pet.ts 反向依赖 main.ts)。
// Double-click → show the dashboard; injected by main.ts to avoid a circular import.
let petOpenCallback: (() => void) | null = null;
export function setPetOpenCallback(fn: () => void): void {
  petOpenCallback = fn;
}

/** 显示宠物窗(不存在则创建)。Show the pet window (creating it if needed). */
export function showPet(): void {
  if (!petWin || petWin.isDestroyed()) createPet();
  if (!petWin) return;
  petWin.show();
  startPolling();
}

/** 隐藏宠物窗(窗口保留,状态不丢)。Hide the pet window (kept alive, state preserved). */
export function hidePet(): void {
  if (petWin && !petWin.isDestroyed()) petWin.hide();
  stopPolling();
}

/** 宠物开关:开 → 显示,关 → 隐藏。Toggle the pet on/off. */
export function togglePet(): void {
  // 门禁:锁定时宠物不显形(锁定 hook 已 hidePet;这里是托盘等其它入口的再入守卫)。
  // Gate: pet stays hidden while locked — tray is a direct caller that bypasses IPC.
  if (isAuthGateEnabled() && !isUnlocked()) { focusLoginWindow(); return; }
  if (isPetVisible()) hidePet();
  else showPet();
}

/** 宠物当前是否可见 / Whether the pet is currently visible. */
export function isPetVisible(): boolean {
  return !!petWin && !petWin.isDestroyed() && petWin.isVisible();
}

/** 根据设置启动/关闭宠物(启动时 + 设置变更时调)。Apply pet on/off from settings. */
export function applyPetSetting(): void {
  if (getSettings().petEnabled) showPet();
  else hidePet();
}

/** 语言切换 → 宠物窗重载(did-finish-load 会重推 lang)。Reload the pet on language change. */
export function petLangChanged(): void {
  const win = petWin;
  if (win && !win.isDestroyed()) win.webContents.reload();
}

/** 开关并落盘(托盘/快捷入口用;与设置页改 petEnabled 等价)。
 *  Toggle and persist (tray/shortcuts); equivalent to editing petEnabled in settings. */
export function setPetEnabled(on: boolean): void {
  const s = getSettings();
  if (s.petEnabled === on) return;
  saveSettings({ ...s, petEnabled: on });
  applyPetSetting();
}

/** 推送状态到宠物窗 / Push a state to the pet window. */
function sendState(st: PetState): void {
  const win = petWin;
  if (!win || win.isDestroyed()) return;
  // 窗口对象存活 ≠ webContents 可用:关闭/重载/渲染进程退出的瞬间,
  // webContents 可能已被回收成 undefined,直接 .send 会抛
  // "Cannot read properties of undefined (reading 'send')"。
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.send('pet-state', st);
  } catch { /* 帧已销毁:忽略这次状态推送 */ }
}

function startPolling(): void {
  if (timer) return;
  timer = setInterval(tick, POLL_MS);
}

function stopPolling(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/** 一帧轮询:读光标 → 推送 eyes 坐标(相对宠物头中心的 DIP 偏移)→ 处理拖动/穿透。 */
function tick(): void {
  const win = petWin;
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  const cursor = screen.getCursorScreenPoint();
  const pt = computeTick(win.getBounds(), cursor);
  // 拖动中:按光标位移移动窗口;穿透由 dragStart 锁定为「不穿透」,这里不碰。
  // While dragging: move the window by cursor delta; click-through stays locked off.
  if (dragStartScreen && dragStartWin) {
    const nb = {
      x: dragStartWin!.x + (cursor.x - dragStartScreen.x),
      y: dragStartWin!.y + (cursor.y - dragStartScreen.y),
    };
    win.setPosition(nb.x, nb.y, false);
    return;
  }
  if (pt.inside) {
    // 相对宠物头中心的偏移(归一化到 -1..1,按窗口半宽/半高)。
    // Offset from head center, normalized to -1..1 by half window size.
    const wc = win.webContents;
    if (wc && !wc.isDestroyed()) {
      try { wc.send('pet-eyes', { x: pt.hx, y: pt.hy }); } catch { /* 帧已销毁 */ }
    }
  }
}

/** AgentEvent → PetState 映射(纯函数,导出供测试)。
 *  token → thinking(正文流式);tool_start/tool → working;done → done;error → error。
 *  ⚠️ done 带 handoff=true 时任务已交给后台 Job、引擎并未真结束,这里必须保持 working:
 *  显示 done 会让用户以为收工了,而实际还在烧钱跑(2026-12-17)。
 *  A handoff done means the work moved to a background job — stay 'working', never 'done'.
 *  Map an AgentEvent to a PetState (pure; exported for tests). */
export function petStateFromEvent(ev: { type: string; handoff?: boolean }): PetState {
  switch (ev.type) {
    case 'token':
    case 'status':
      return 'thinking';
    case 'tool_start':
    case 'tool':
      return 'working';
    case 'done':
      return ev.handoff === true ? 'working' : 'done';
    case 'error':
      return 'error';
    default:
      return curState;
  }
}

/** 一帧轮询核心(纯函数,导出供测试):返回头中心相对光标的归一化偏移 + 是否命中矩形。 */
export function computeTick(
  b: { x: number; y: number; width: number; height: number },
  cursor: { x: number; y: number },
): { hx: number; hy: number; inside: boolean } {
  const headCx = b.x + b.width / 2;
  const headCy = b.y + b.height * 0.42; // 头中心在窗口上半部(与 SVG 对齐)
  // 向量 = 光标 - 头中心;按窗口半宽/半高归一化,渲染层再乘一个视觉增益。
  const hx = (cursor.x - headCx) / (b.width / 2);
  const hy = (cursor.y - headCy) / (b.height / 2);
  const inside = cursor.x >= b.x && cursor.x <= b.x + b.width && cursor.y >= b.y && cursor.y <= b.y + b.height;
  return { hx, hy, inside };
}

/** 收到 AgentEvent:折叠成状态并推送。Call from the main emitter for every agent event. */
export function petOnAgentEvent(ev: { type: string }): void {
  const st = petStateFromEvent(ev);
  curState = st;
  sendState(st);
}

// ── 会话感知 / Conversation awareness ─────────────────────────────
// 宠物是「常驻可视的 Agent 状态面板」:多会话并行时头顶显示运行中数量,有确认挂起时
// 变 confirm 态 + 冒「待确认」气泡 —— 主窗收起后 confirm-request 弹在看不见的地方,
// agent 会一直等(5 分钟后自动 deny),这是最贵的盲等。
// 系统通知不在这里做:main.ts 的 notifyOnDone 链路已覆盖 done/error 且尊重设置。
// The pet is the always-visible status panel: a running-count badge for parallel
// sessions, and a confirm state + bubble when a confirmation is pending — with the
// dashboard hidden, the modal is invisible and the agent waits until auto-deny.
// System notifications stay in main.ts's notifyOnDone path (respects the setting).

/** 主进程注入的能力(避免 pet.ts 反向依赖 main.ts / TaskManager)。
 *  Capabilities injected by main (keeps pet.ts free of main.ts / TaskManager imports). */
export interface PetDeps {
  /** 当前会话快照。Current conversation snapshots. */
  conversations(): { id: string; title: string; status: string; running: boolean; updatedAt?: number }[];
  /** 挂起的确认数。Number of pending confirmations. */
  pendingConfirms(): number;
  /** 发消息到会话(投喂)。Send a message to a conversation (drop-to-feed). */
  send(convId: string, text: string): Promise<{ ok: boolean; error?: string }>;
  /** 停止会话。Cancel a conversation. */
  cancel(convId: string): void;
  /** 打开主窗并切到会话。Open the dashboard on a conversation. */
  focusConversation(convId: string): void;
  /** 新建会话并切过去,返回 id。Create a conversation, switch to it, return its id. */
  newConversation(): Promise<string | null>;
}
let deps: PetDeps | null = null;
export function setPetDeps(d: PetDeps): void {
  deps = d;
}

/** 会话快照 → 宠物元信息(纯函数,导出供测试):运行中数量 + 是否有确认挂起。 */
export function petMetaFromConversations(
  convs: { id: string; status: string; running: boolean }[],
  pendingConfirms: number,
): { running: number; confirm: boolean } {
  const running = convs.filter((c) => c.running || c.status === 'running').length;
  return { running, confirm: pendingConfirms > 0 };
}

/** 会话表变化后的状态修正(纯函数,导出供测试):全部会话已停 + 当前挂着忙态 → idle。
 *  ⚠️ 这里只回 idle,不冒充完成:取消/孤儿 run 都走这条路,亮对勾会是假信号。
 *  真正的完成反馈挂在 notifyDone(所有真实终态的唯一漏斗),见 main.ts。
 *  State correction from the conversation table: everything stopped while busy → idle.
 *  Completion feedback lives in notifyDone (the single real-terminal funnel) — never fake it here. */
export function petStateAfterConvs(cur: PetState, running: number): PetState {
  if (running === 0 && (cur === 'thinking' || cur === 'working')) return 'idle';
  return cur;
}

/** 最近活跃会话 id(按 updatedAt;与渲染层 getActiveConvId 的回退语义一致)。
 *  Most recently active conversation (by updatedAt; matches the renderer's fallback). */
export function pickActiveConv(convs: { id: string; updatedAt?: number }[]): string | null {
  if (!convs.length) return null;
  return convs.reduce((a, b) => ((b as { updatedAt?: number }).updatedAt ?? 0) > ((a as { updatedAt?: number }).updatedAt ?? 0) ? b : a).id;
}
function activeConvId(): string | null {
  return pickActiveConv(deps?.conversations() ?? []);
}

let lastBadge = -1;
let lastConfirm: boolean | null = null;
/** 会话表或确认队列变化时调:推运行中数量角标 + 确认态。Call on conversation/confirm changes. */
export function petOnConversations(
  convs: { id: string; title: string; status: string; running: boolean }[],
): void {
  if (!deps) return;
  const meta = petMetaFromConversations(convs, deps.pendingConfirms());
  sendPet('pet-badge', { running: meta.running });
  lastBadge = meta.running;
  setConfirm(meta.confirm);
  // 全停拉回:取消/停止不发 done/error 事件(AgentLoop abort 路径静默 return,
  // TaskManager.cancel 只 emitConversation),宠物若只吃事件流会永远停在 thinking/working。
  // 会话表是真源 —— running 归零而宠物还挂着「忙」态,立即拉回 idle。
  // Same for orphaned runs (engine died without emitting done).
  // All sessions stopped but pet still showing busy → snap back to idle.
  const next = petStateAfterConvs(curState, meta.running);
  if (next !== curState) { curState = next; sendState(next); }
}

/** 推/清「待确认」态。Push or clear the pending-confirm state. */
function setConfirm(on: boolean): void {
  if (lastConfirm === on) return;
  lastConfirm = on;
  sendPet('pet-confirm', { on });
}

/** 确认队列变化(弹出新确认 / 用户回应)时调。Call when the confirm queue changes. */
export function petOnConfirmsChanged(): void {
  if (!deps) return;
  setConfirm(deps.pendingConfirms() > 0);
}

// ── 宠物动作 / Pet actions (context menu, feed, screenshot, clipboard) ─────
/** 把一段正文作为消息发给最近活跃会话(复用 send 链路;Agent 用 read_file 自己读文件)。
 *  Send a message body to the most recent conversation (reuses send; the agent reads files itself). */
async function feedText(label: string, body: string): Promise<void> {
  if (!deps) return;
  const id = activeConvId();
  if (!id) return;
  await deps.send(id, `${label}\n\n${body}`);
}

/** 文件路径列表 → 列表正文。File paths → list body. */
function feedFiles(label: string, files: string[]): Promise<void> {
  return feedText(label, files.map((f) => `- ${f}`).join('\n'));
}

/** 截全屏(隐藏宠物自身)→ 落到项目 .kinet/screenshots/ → 投喂给当前会话。
 *  复用 tools.ts capture-screen 的取源与空图判定逻辑(macOS 无权限时 thumbnail 为空)。
 *  Full-screen capture (pet hidden) → saved under .kinet/screenshots/ → fed to the active
 *  conversation. Mirrors capture-screen in tools.ts (empty thumbnail = no permission). */
export async function petScreenshotAndFeed(): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (!deps) return { ok: false, error: 'deps missing' };
  const win = petWin;
  if (!win || win.isDestroyed()) return { ok: false, error: 'no pet window' };
  const id = activeConvId();
  if (!id) return { ok: false, error: 'no active conversation' };
  const lang = getSettings().lang;
  // 宠物自己 alwaysOnTop 会出现在截图里:先隐藏再截。The always-on-top pet would be in the shot.
  win.hide();
  try {
    await new Promise((r) => setTimeout(r, 120));
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } });
    const source = sources.find((s) => s.display_id === '') || sources[0];
    const thumb = source?.thumbnail;
    if (!thumb || thumb.isEmpty()) return { ok: false, error: t(lang, 'common.emptyCapture') };
    const dataUrl = thumb.toDataURL();
    if (!dataUrl || dataUrl.length < 1000) return { ok: false, error: t(lang, 'common.emptyCapture') };
    const dir = path.join(process.cwd(), '.kinet', 'screenshots');
    const file = path.join(dir, `pet-${Date.now()}.png`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
    await feedFiles(t(lang, 'pet.feedScreenshot'), [file]);
    deps.focusConversation(id);
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  } finally {
    win.show(); // 无论成败都还原宠物 / always bring the pet back
  }
}

/** 右键菜单(原生 Menu 弹在光标处,不占 180px 窄窗;四语)。Native context menu at cursor. */
function popupContextMenu(): void {
  const lang = getSettings().lang;
  const convs = deps?.conversations() ?? [];
  const active = activeConvId() ?? null;
  const recent = convs
    .filter((c) => !c.running)
    .slice(0, 3)
    .map((c) => ({
      label: c.title || t(lang, 'pet.noTitle'),
      type: 'checkbox' as const,
      checked: c.id === active,
      click: () => deps?.focusConversation(c.id),
    }));
  const tmpl: Electron.MenuItemConstructorOptions[] = [
    { label: t(lang, 'pet.menu.new'), click: () => { void deps?.newConversation(); } },
    { label: t(lang, 'pet.menu.stop'), enabled: active !== null, click: () => { if (active) deps?.cancel(active); } },
    { type: 'separator' },
    { label: t(lang, 'pet.menu.screenshot'), click: () => { void petScreenshotAndFeed(); } },
    { label: t(lang, 'pet.menu.hide'), click: () => setPetEnabled(false) },
    { type: 'separator' },
    ...recent,
  ];
  const menu = Menu.buildFromTemplate(tmpl);
  menu.popup({
    window: petWin ?? undefined,
    // 菜单关闭时强制结束拖动状态:原生菜单是模态的,在菜单外点一下收起它会吞掉
    // pointerup —— 渲染层 dragEnd 不触发,主进程 dragStartScreen 一直非空,宠物就
    // 随光标漂移直到下一次完整的按下/松开(「右键后宠物跟着动」)。
    // Force-end any drag when the menu closes: a native menu is modal and swallows the
    // pointerup of the click that dismisses it, so the renderer's dragEnd never fires.
    callback: () => endDrag(),
  });
}

/** 结束拖动并按光标位置恢复穿透(不依赖渲染层的 pointerup)。
 *  End a drag and restore click-through by cursor position (no renderer pointerup needed). */
function endDrag(): void {
  const wasDragging = dragStartScreen !== null;
  dragStartScreen = null;
  if (!wasDragging || !petWin || petWin.isDestroyed()) return;
  const pt = computeTick(petWin.getBounds(), screen.getCursorScreenPoint());
  petWin.setIgnoreMouseEvents(!pt.inside, { forward: true });
}

/** 宠物窗单击(非拖动/非双击):有确认挂起 → 跳主窗;否则弹迷你状态条(渲染层画)。 */
function onPetClick(): void {
  if (lastConfirm) {
    if (process.platform === 'darwin') app.focus({ steal: true });
    petOpenCallback?.();
  }
}

export function petWindowTitle(lang: string): string {
  return t(lang as Parameters<typeof t>[0], 'pet.title');
}
