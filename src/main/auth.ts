// 登录门禁(electron 侧):IPC 全量闸门 + 登录窗生命周期 + 手动/空闲锁定。
// Auth gate (electron side): global IPC gate, login window lifecycle,
// manual/idle locking. Side doors closed here: hotkey/tray/quick/pet/dock/
// second-instance focus login; localMcp + webCompanion servers are STOPPED
// while locked (their tool calls bypass TaskManager and would run shell).
// 纯状态机在 auth-state.ts(可单测);本文件只做 electron 接线。
import { app, BrowserWindow, ipcMain, safeStorage, shell } from 'electron';
import path from 'node:path';
import { getSettings, saveSettings, encStr, decStr } from './settings';
import {
  isUnlocked as stateIsUnlocked, unlockNow, lockNow, onUnlocked as stateOnUnlocked, onLocked,
  canAttempt, recordFail, resetThrottle, newThrottle, ThrottleState,
  touchActivity, shouldAutoLock, verifyPassword, mintUnlockToken, verifyUnlockToken,
  shouldIntercept,
} from './auth-state';
// 供 main.ts 判定门禁态(本地以 state* 别名持有,原名单独再导出)
// Re-export for main.ts (kept under state* aliases locally to avoid shadowing).
export { stateIsUnlocked as isUnlocked, stateOnUnlocked as onUnlocked };
import type { AuthSettings } from '../shared/types';

// ── 依赖注入(仿 setPetDeps):main.ts 把窗口/服务操作注入进来,避免循环 import ──
// Dependency injection (mirrors setPetDeps) to dodge a circular import with main.ts.
export interface AuthDeps {
  hideMainWindows(): void;      // 锁定时藏起 dashboard/quick/files/metrics/arena/宠物
  showMainWindows(): void;      // 手动锁定后解锁 → 恢复显示(boot 路径窗口尚不存在,no-op)
  cancelAllTasks(): void;       // taskManager.cancelAll():锁定即停所有运行中 agent
  drainPendingBridges(): void;  // 锁定时按拒绝解脱挂起的 confirm/ask/privacy resolver(防 Promise 悬空)
  startGatedServices(): void;   // cron + localMcpServer + webCompanion(解锁后恢复)
  stopGatedServices(): void;    // 同上三者的停(锁定时;localMcp/webCompanion 可绕过 TaskManager,必须停)
  isQuitting(): boolean;
}
let deps: AuthDeps | null = null;
export function initAuth(d: AuthDeps): void { deps = d; }

// ── 防爆破节流(进程内;重启即清零 —— 磁盘级持久化属升级路径,不做) ──
const throttle: ThrottleState = newThrottle();

// ── 登录窗 ──
let loginWin: BrowserWindow | null = null;

// 登录窗导航防护:与 main.ts 的 hardenWindowNav 同策略(window-open 一律拒、
// 整窗导航只放行自身 login.html;外链转系统浏览器)。auth.ts 不 import main.ts(防循环),
// 这里内联一份最小实现 —— 登录窗是锁定态唯一暴露面,钓鱼跳转面必须封死。
// Login window nav hardening: same policy as hardenWindowNav; inlined to avoid
// a circular import — the login window is the only exposed surface while locked.
function hardenLoginWindowNav(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 右键菜单一并禁掉:默认菜单含 Inspect,会给锁定态留一个 DevTools 面(试密码/探测白名单通道)。
  // Kill the default context menu too: it has Inspect — an unneeded DevTools surface while locked.
  win.webContents.on('context-menu', (e) => e.preventDefault());
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return; // 自身 login.html 放行
    e.preventDefault();
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') void shell.openExternal(u.href);
    } catch { /* 非法 URL → 静默拒绝 */ }
  });
}

function createLoginWindow(allowAutoUnlock: boolean): void {
  if (loginWin && !loginWin.isDestroyed()) { loginWin.focus(); return; }
  loginWin = new BrowserWindow({
    width: 380, height: 540,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, // 锁定画面浮在最上;主窗已 hide,不给窥屏留缝
    show: false, autoHideMenuBar: true,
    title: 'KinetAios',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  loginWin.once('ready-to-show', () => loginWin?.show());
  loginWin.loadFile(path.join(__dirname, '..', 'renderer', 'login.html'));
  hardenLoginWindowNav(loginWin); // 锁定态唯一暴露面:封 window-open / 整窗跳转
  // 锁定状态下关登录窗 = 用户要退出(不留一个无门禁后台进程)。
  // Closing the login window while locked → quit the app (no unlocked background leftover).
  loginWin.on('closed', () => {
    loginWin = null;
  if (!stateIsUnlocked() && !(deps?.isQuitting() ?? false)) app.quit();
  });
  void allowAutoUnlock; // 自动解锁在启动序列 tryAutoUnlock() 里做,登录窗只管展示
}

function closeLoginWindow(): void {
  if (loginWin && !loginWin.isDestroyed()) loginWin.destroy();
  loginWin = null;
}

export function focusLoginWindow(): void {
  if (!loginWin || loginWin.isDestroyed()) createLoginWindow(false);
  else { if (loginWin.isMinimized()) loginWin.restore(); loginWin.show(); loginWin.focus(); }
}

// ── 自动解锁:boot 时用 safeStorage 解出的令牌校验;仅启动路径调用,手动锁定永不自动解 ──
// Auto-unlock ONLY at boot (a manual lock must never silently unlock itself).
export function tryAutoUnlock(): boolean {
  const a = getSettings().auth;
  if (!a?.enabled || !a.autoUnlock || !a.unlockTokenHash || !a.unlockTokenEnc) return false;
  if (!safeStorage.isEncryptionAvailable()) return false;
  const plain = decStr(a.unlockTokenEnc);
  if (!plain || plain.startsWith('@enc:')) return false; // 解不开(换了系统账户)→ 不解锁
  if (!verifyUnlockToken(plain, a.unlockTokenHash)) return false;
  unlockNow();
  return true;
}

// ── 锁定入口:手动(auth:lock IPC / 托盘)与空闲定时共用 ──
export function doLock(): void {
  if (!stateIsUnlocked()) return;
  try { deps?.cancelAllTasks(); } catch { /* 无任务 */ }
  try { deps?.drainPendingBridges(); } catch { /* 无挂起决策 */ }
  try { deps?.stopGatedServices(); } catch { /* 服务未启 */ }
  lockNow(); // 触发 hook:藏主窗 + 出登录窗
}

// ── 启用判定与初始化(在 main.ts whenReady 早期调用一次) ──
export function isAuthGateEnabled(): boolean {
  return getSettings().auth?.enabled === true && !!getSettings().auth?.passHash;
}

let idleTimer: ReturnType<typeof setInterval> | null = null;

export function initAuthHooks(): void {
  // 锁定 → 藏所有主窗 + 出登录窗(不自动解锁;手动锁就是要把门关上)
  onLocked(() => {
    try { deps?.hideMainWindows(); } catch { /* 窗口不存在 */ }
    createLoginWindow(false);
  });
  // 解锁 → 收登录窗 + 恢复主窗可见(boot 路径的主窗由 main.ts 的 onUnlocked 建)
  stateOnUnlocked(() => {
    closeLoginWindow();
    try { deps?.showMainWindows(); } catch { /* 窗口不存在 */ }
    try { deps?.startGatedServices(); } catch { /* 已在跑 */ }
  });
  // 空闲自动锁定巡检:30s 一查;lockOnIdleMin=0 永不触发
  idleTimer = setInterval(() => {
    const a = getSettings().auth;
    if (a?.enabled && shouldAutoLock(a.lockOnIdleMin ?? 0)) doLock();
  }, 30_000);
  if (idleTimer && typeof idleTimer === 'object' && 'unref' in idleTimer) (idleTimer as NodeJS.Timeout).unref?.();
}

// ── IPC 全量闸门:双层 —— handle(注册侧包装)+ emit(派发侧包装)──
// ① ipcMain.handle 注册侧包装:注册先后无关,所有 invoke 通道都过闸。
// ② ipcMain.emit 派发侧包装:.on 单向通道(confirm-response / pet-* / renderer-heartbeat 等)
//    有的是模块 import 顶层就注册,先于闸门安装 —— 只包注册函数罩不住已注册的监听器,
//    必须在派发侧拦(消息到达 = ipcMain.emit(channel, event, ...)),注册时序彻底无关。
// Global IPC gate, two layers: handle-wrapper at registration + emit-wrapper at dispatch
// (some .on channels are registered at module top-level, BEFORE the gate installs —
// dispatch-side interception is the only order-independent choke point).
// 锁定期白名单:invoke 仅 auth 状态/登录/锁定(改密与令牌签发必须先解锁,
// 否则已控渲染层可借 auth:setup 直接改凭据 = 绕过门禁);单向通道仅心跳遥测。
const AUTH_ALLOW = new Set(['auth:status', 'auth:login', 'auth:lock']);
const AUTH_ALLOW_UNLOCKED = new Set(['auth:setup', 'auth:auto-unlock']); // 文档用:这两个必须先解锁才能改(见上方注释)
const ON_ALLOW = new Set([
  'renderer-heartbeat', // 显式放行(可读性;实际它经 '-ipc-message' 总线到达,见下)
]);
// Electron 内部总线前缀:C++ IpcDispatcher 以 EmitWithoutEvent("-ipc-message"/"-ipc-invoke", ...)
// 进入 JS 层,内部通道一律以 '-' 开头。总线本身只是路由壳(真实通道名在参数里),必须放行 ——
// 否则锁定时连 auth:login 的 invoke 都到不了 handler(登录死锁)。
// 真正的闸:①invoke 走 handle 包装(_invokeHandlers 里存的就是包装函数,C++ 直取也拦得住);
// ②on 单向通道锁定态风险已由「锁定即 drain 三张 pending 表 + 下游函数(showDashboard/toggle* )各自带闸」覆盖。
const INTERNAL_PREFIX = '-';
const origHandle = ipcMain.handle.bind(ipcMain);
let gateInstalled = false;

export function installIpcGate(): void {
  if (gateInstalled) return;
  gateInstalled = true;
  (ipcMain as unknown as { handle: (ch: string, fn: unknown) => void }).handle = (ch: string, fn: unknown) => {
    if (AUTH_ALLOW.has(ch)) return origHandle(ch, fn as never);
    return origHandle(ch, async (...args: unknown[]) => {
      if (shouldIntercept(isAuthGateEnabled())) {
        throw new Error('kinet:locked'); // 渲染层按 locked 弹登录/禁用交互;auth:setup/auto-unlock 也在内(改密必须先解锁)
      }
      touchActivity(); // 用户驱动的调用 = 活动心跳(喂空闲自动锁)
      return await (fn as (...a: unknown[]) => unknown)(...args);
    });
  };
  // 派发侧:门禁启用且锁定时吞掉非 Electron 内部总线('-' 前缀)的单向事件。
  // 注意 invoke/on 都以 '-ipc-*' 总线到达,这里放行总线;invoke 的真实拦截在 handle 包装层。
  const origEmit = ipcMain.emit.bind(ipcMain);
  (ipcMain as unknown as { emit: (ch: string, ...a: unknown[]) => boolean }).emit = (ch: string, ...a: unknown[]) => {
    if (!shouldIntercept(isAuthGateEnabled())) return origEmit(ch, ...a);
    if (ON_ALLOW.has(ch) || ch.startsWith(INTERNAL_PREFIX)) return origEmit(ch, ...a);
    return false; // 锁定:非白名单直达事件丢弃(防御纵深;真实通道都经总线,不受影响)
  };
}

// ── auth:* 通道本体(白名单内,锁定期间唯一可用) ──
export function registerAuthIpc(): void {
  ipcMain.handle('auth:status', () => {
    const a = getSettings().auth;
    const now = Date.now();
    return {
      locked: !stateIsUnlocked(),
      enabled: a?.enabled === true && !!a?.passHash,
      username: a?.username ?? '',
      retryInMs: throttle.lockUntil > now ? throttle.lockUntil - now : 0,
    };
  });

  ipcMain.handle('auth:login', (_e, username: string, password: string) => {
    const a = getSettings().auth;
    if (!a?.enabled || !a.passHash) return { ok: false, error: 'auth-disabled' };
    const gate = canAttempt(throttle);
    if (!gate.ok) return { ok: false, error: 'throttled', retryInMs: gate.retryInMs };
    if (verifyPassword(String(password ?? ''), a.salt, a.passHash)) {
      resetThrottle(throttle);
      // 记住用户信息:用户名 + 登录时间(密码永不落盘)
      const next: AuthSettings = { ...a, username: String(username ?? a.username ?? ''), lastLoginAt: Date.now() };
      saveSettings({ ...getSettings(), auth: next });
      unlockNow(); // hooks:收登录窗/恢复主窗/重启被停的服务
      return { ok: true };
    }
    const lockUntil = recordFail(throttle);
    return { ok: false, error: 'wrong-password', retryInMs: Math.max(0, lockUntil - Date.now()) };
  });

  ipcMain.handle('auth:lock', () => { doLock(); return { ok: true }; });

  ipcMain.handle('auth:setup', (_e, opts: { enabled: boolean; username?: string; password?: string; lockOnIdleMin?: number }) => {
    // 只能从设置页(已解锁)进入;渲染层 save-settings 已剥离 auth 字段,改凭据只走这里
    if (!stateIsUnlocked()) return { ok: false, error: 'kinet:locked' };
    const old = getSettings().auth ?? {
      enabled: false, username: '', passHash: '', salt: '', autoUnlock: false,
      unlockTokenHash: '', unlockTokenEnc: '', lockOnIdleMin: 0, lastLoginAt: 0,
    };
    const enabled = opts?.enabled === true;
    if (!enabled) {
      // 关闭门禁:清空全部凭据(含自动解锁令牌 —— 开关与凭据同生命周期)
      saveSettings({ ...getSettings(), auth: { ...old, enabled: false, passHash: '', salt: '', autoUnlock: false, unlockTokenHash: '', unlockTokenEnc: '' } });
      return { ok: true };
    }
    const pw = String(opts?.password ?? '');
    if (pw.length < 4) return { ok: false, error: 'password-too-short' };
    // 改密/首启:保留用户名回填;scrypt 现算(50~100ms,一次性可接受)
    // 密码变更后旧的自动解锁令牌照旧有效(令牌不绑密码)—— 显式重开 autoUnlock 才轮换。
    const next: AuthSettings = {
      ...old,
      enabled: true,
      username: String(opts?.username ?? old.username ?? '').trim(),
      lockOnIdleMin: Math.max(0, Math.min(1440, Number(opts?.lockOnIdleMin ?? old.lockOnIdleMin ?? 0) || 0)),
    };
    const { hashPassword } = require('./auth-state') as typeof import('./auth-state');
    const { passHash, salt } = hashPassword(pw, old.salt || undefined);
    next.passHash = passHash;
    next.salt = salt;
    saveSettings({ ...getSettings(), auth: next });
    return { ok: true };
  });

  ipcMain.handle('auth:auto-unlock', (_e, on: boolean) => {
    if (!stateIsUnlocked()) return { ok: false, error: 'kinet:locked' };
    const a = getSettings().auth;
    if (!a?.enabled) return { ok: false, error: 'auth-disabled' };
    if (!on) {
      // 吊销:三个字段一起清(autoUnlock 开关 = 令牌生命周期)
      saveSettings({ ...getSettings(), auth: { ...a, autoUnlock: false, unlockTokenHash: '', unlockTokenEnc: '' } });
      return { ok: true };
    }
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'safeStorage-unavailable' };
    const { token, tokenHash } = mintUnlockToken();
    saveSettings({ ...getSettings(), auth: { ...a, autoUnlock: true, unlockTokenHash: tokenHash, unlockTokenEnc: encStr(token) } });
    return { ok: true };
  });
}
