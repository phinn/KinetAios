// 登录门禁核心(纯 Node,零 electron 依赖 → scripts/test 可直接单测)。
// Auth gate core: scrypt password hashing, unlock-token mint/verify,
// brute-force throttling and the lock/unlock state machine. Pure node so
// the test runner can exercise every path without an Electron runtime.
import crypto from 'node:crypto';

// ── scrypt 口令散列:PBKDF2 家族里抗 GPU 最优;N=16384/r=8/p=1 ≈ 50~100ms/次 ──
// scrypt password hashing (memory-hard; ~50-100ms per verify by design).
const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, KEYLEN = 32;

function scryptPw(password: string, salt: string): Buffer {
  return crypto.scryptSync(password, salt, KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
}

/** 生成 password+salt 的散列对。明文密码永不落盘,只存 hex 散列。 */
export function hashPassword(password: string, salt?: string): { passHash: string; salt: string } {
  const useSalt = salt ?? crypto.randomBytes(16).toString('hex');
  return { passHash: scryptPw(password, useSalt).toString('hex'), salt: useSalt };
}

/** 校验口令:timingSafeEqual 防时序侧信道;脏数据(长度异常)一律 false。 */
export function verifyPassword(password: string, salt: string, expectedHex: string): boolean {
  try {
    const got = scryptPw(password, salt);
    const want = Buffer.from(expectedHex, 'hex');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}

export function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

// ── 自动解锁令牌:256bit 随机数;settings 只存哈希,明文交给 safeStorage 落盘一次 ──
// Auto-unlock token: 256-bit random; settings stores only the hash.
export function mintUnlockToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: sha256Hex(token) };
}

export function verifyUnlockToken(token: string, tokenHashHex: string): boolean {
  if (!token || !tokenHashHex) return false;
  const got = Buffer.from(sha256Hex(token), 'hex');
  const want = Buffer.from(tokenHashHex, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ── 防爆破节流(滑动惩罚):连续失败 ≥5 次锁 30s,此后每多败一次 ×2,封顶 15min ──
// Brute-force throttle: 5 consecutive fails → 30s lockout, doubling per extra fail (cap 15min).
export const MAX_ATTEMPTS = 5;
export const BASE_COOLDOWN_MS = 30_000;
export const COOLDOWN_CAP_MS = 15 * 60_000;

export interface ThrottleState { fails: number; lockUntil: number; }

export function newThrottle(): ThrottleState { return { fails: 0, lockUntil: 0 }; }

/** 是否允许再试一次;被锁时返回剩余等待毫秒。 */
export function canAttempt(st: ThrottleState, now = Date.now()): { ok: true } | { ok: false; retryInMs: number } {
  if (st.lockUntil > now) return { ok: false, retryInMs: st.lockUntil - now };
  return { ok: true };
}

/** 记一次失败:达阈值即锁,惩罚指数递增(封顶 15min)。返回新 lockUntil。 */
export function recordFail(st: ThrottleState, now = Date.now()): number {
  st.fails += 1;
  if (st.fails >= MAX_ATTEMPTS) {
    const over = st.fails - MAX_ATTEMPTS; // 第 5 次失败锁 30s,第 6 次 60s,…
    const cd = Math.min(BASE_COOLDOWN_MS * 2 ** over, COOLDOWN_CAP_MS);
    st.lockUntil = now + cd;
  }
  return st.lockUntil;
}

/** 成功后清零。 */
export function resetThrottle(st: ThrottleState): void { st.fails = 0; st.lockUntil = 0; }

// ── 锁定状态机(进程内单例):main 各入口与 TaskManager choke 都读这里 ──
// Lock state machine (process-wide singleton). Every side door reads this.
let unlocked = false;
const unlockHooks: Array<() => void> = [];
const lockHooks: Array<() => void> = [];
let lastActivity = Date.now();

// 闸门判定:门禁启用且当前锁定 → 拦截。未启用门禁时恒 false(闸门对普通用户零影响)。
// Gate decision: intercept only when the gate is enabled AND currently locked.
// A disabled gate NEVER intercepts (guards the boot-order regression where the
// flag defaults to unlocked=false and would brick the app without the gate).
export function shouldIntercept(gateEnabled: boolean): boolean {
  return gateEnabled && !unlocked;
}

export function isUnlocked(): boolean { return unlocked; }

/** 解锁(幂等):置状态 + 触发一次性 hooks(resume dashboard/服务)。 */
export function unlockNow(): void {
  if (unlocked) return;
  unlocked = true;
  lastActivity = Date.now();
  for (const h of unlockHooks.splice(0)) { try { h(); } catch { /* hook 自吞 */ } }
}

/** 上锁(幂等):置状态 + 触发 hooks(杀任务/收窗/弹登录)。 */
export function lockNow(): void {
  lastActivity = Date.now();
  if (!unlocked) return;
  unlocked = false;
  for (const h of lockHooks.splice(0)) { try { h(); } catch { /* hook 自吞 */ } }
}

/** 注册一次性解锁回调(首次解锁恢复主界面);返回反注册函数。 */
export function onUnlocked(cb: () => void): () => void {
  unlockHooks.push(cb);
  return () => { const i = unlockHooks.indexOf(cb); if (i >= 0) unlockHooks.splice(i, 1); };
}

export function onLocked(cb: () => void): () => void {
  lockHooks.push(cb);
  return () => { const i = lockHooks.indexOf(cb); if (i >= 0) lockHooks.splice(i, 1); };
}

/** 活动心跳:IPC 闸门每次用户驱动的调用都会戳一下,驱动「空闲自动锁定」。 */
export function touchActivity(): void { if (unlocked) lastActivity = Date.now(); }

export function idleMs(now = Date.now()): number { return now - lastActivity; }

/** 空闲判定:lockOnIdleMin>0 且空闲超阈值 → 应自动上锁。 */
export function shouldAutoLock(lockOnIdleMin: number, now = Date.now()): boolean {
  if (!unlocked || !lockOnIdleMin || lockOnIdleMin <= 0) return false;
  return idleMs(now) >= lockOnIdleMin * 60_000;
}
