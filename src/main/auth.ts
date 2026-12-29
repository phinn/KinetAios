// 登录门禁(electron 侧):IPC 全量闸门 + 登录窗生命周期 + 手动/空闲锁定。
// Auth gate (electron side): global IPC gate, login window lifecycle,
// manual/idle locking. Side doors closed here: hotkey/tray/quick/pet/dock/
// second-instance focus login; localMcp + webCompanion servers are STOPPED
// while locked (their tool calls bypass TaskManager and would run shell).
// 纯状态机在 auth-state.ts(可单测);本文件只做 electron 接线。
import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import path from 'node:path';
import { getSettings, saveSettings, encStr, decStr } from './settings';
import {
  isUnlocked as stateIsUnlocked, unlockNow, lockNow, onUnlocked as stateOnUnlocked, onLocked,
  canAttempt, recordFail, resetThrottle, newThrottle, ThrottleState,
  touchActivity, shouldAutoLock, verifyPassword, mintUnlockToken, verifyUnlockToken,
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

// ── IPC 全量闸门:包住 ipcMain.handle,锁定期间白名单外一律拒绝 ──
// Global IPC gate: wraps ipcMain.handle; while locked everything outside the
// allow-list throws. Renderer holds no Node, so this IS the only doorway.
const AUTH_ALLOW = new Set([
  'auth:status', 'auth:login', 'auth:lock', 'auth:setup', 'auth:auto-unlock',
]);
const origHandle = ipcMain.handle.bind(ipcMain);
let gateInstalled = false;

export function installIpcGate(): void {
  if (gateInstalled) return;
  gateInstalled = true;
  (ipcMain as unknown as { handle: (ch: string, fn: unknown) => void }).handle = (ch: string, fn: unknown) => {
    if (AUTH_ALLOW.has(ch)) return origHandle(ch, fn as never);
    return origHandle(ch, async (...args: unknown[]) => {
      if (!stateIsUnlocked()) throw new Error('kinet:locked'); // 渲染层按 locked 弹登录/禁用交互
      touchActivity(); // 用户驱动的调用 = 活动心跳(喂空闲自动锁)
      return await (fn as (...a: unknown[]) => unknown)(...args);
    });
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
