// P2-4: 完全访问守卫(沙箱档位 sandbox='fullAccess')。
// 2026-12 调整:审批档位「自动」(approval='never')不再走本守卫 —— 用户明确选了「自动」就应当
// 持久生效、不再二次确认、不再 30 分钟自动回落、也不再对高危命令强制弹窗(否则「自动」与
// 「高风险才问」没有区别,用户选了自动仍被打断)。自动档的语义由 trust-dial.decideApproval 直接
// 返回 ask:false 兜底。
//
// 本守卫现在只负责沙箱的「完全访问」(shell 脱离 Seatbelt/内核隔离),仍然保留三个保证:
//   1) 打开 fullAccess 要过二次确认:系统生物识别(macOS Touch ID)优先;不可用(Windows/Linux/无硬件)时
//      回退到显式确认弹窗(主进程注入的强制 confirm,绕不过自动放行);用户拒绝 → 沙箱保留旧值;
//   2) 授权有效期 FULL_ACCESS_TTL_MS(默认 30 分钟),到期自动回落到开启前的沙箱档位
//      (通常 workspaceWrite),避免「开了一次永远不套沙箱」;
//   3) forcePrompt(守卫自身的二次确认弹窗)在 confirm 里绕过一切自动放行(含 approval=never)。
// 时钟/定时器/确认函数均可注入,便于单测。

import type { AppSettings } from '../shared/types';
import { biometricAvailable, promptBiometric } from './biometric';

/** 危险档位授权有效期:到期自动回落(可通过 KINET_FULL_ACCESS_TTL_MS 覆盖,测试/现场调优用) */
export function fullAccessTtlMs(): number {
  const v = Number(process.env.KINET_FULL_ACCESS_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : 30 * 60_000;
}
export const FULL_ACCESS_TTL_MS = 30 * 60_000;

/** 需要二次确认 + 定时回落的范围:只剩沙箱完全访问。 */
export type FullAccessScope = 'sandbox';

export interface FullAccessState {
  until: number;
  scope: FullAccessScope[];
  prevApproval: AppSettings['approval'];
  prevSandbox: AppSettings['sandbox'];
}

/** OPT-3: 随 AppSettings 落盘的授权存证(重启后据此校验/续期/回落) */
export interface FullAccessGrant {
  until: number;
  prevApproval: AppSettings['approval'];
  prevSandbox: AppSettings['sandbox'];
}

function grantOf(s: FullAccessState | null): FullAccessGrant | null {
  return s ? { until: s.until, prevApproval: s.prevApproval, prevSandbox: s.prevSandbox } : null;
}

let state: FullAccessState | null = null;
let timer: NodeJS.Timeout | null = null;
let nowFn: () => number = () => Date.now();
let expireHandler: (() => void) | null = null;
let fallbackConfirmImpl: ((reason: string) => Promise<boolean>) | null = null;

export function setFullAccessClock(fn: (() => number) | null): void {
  nowFn = fn ?? (() => Date.now());
}

/** 主进程注册:到期回落处理器(读当前设置 → revertFullAccess → 落盘 + 通知渲染层) */
export function setFullAccessExpireHandler(fn: (() => void) | null): void {
  expireHandler = fn;
}

/** 主进程注册:生物识别不可用时的回退确认实现(强制 confirm 弹窗,见 main.ts) */
export function setPrivilegeFallbackConfirm(fn: ((reason: string) => Promise<boolean>) | null): void {
  fallbackConfirmImpl = fn;
}

export function getFullAccessState(): FullAccessState | null {
  return state;
}

export function fullAccessRemainingMs(): number {
  return state ? Math.max(0, state.until - nowFn()) : 0;
}

/**
 * 二次确认入口:生物识别可用 → 以 Touch ID 结果为准(取消即拒绝);
 * 不可用 → 回退显式确认弹窗(未注入实现则拒绝,安全侧)。
 */
export async function requestPrivilegeConfirm(reason: string): Promise<boolean> {
  if (biometricAvailable()) {
    return promptBiometric(reason);
  }
  if (!fallbackConfirmImpl) return false;
  try { return await fallbackConfirmImpl(reason); } catch { return false; }
}

/** 本次保存相对旧设置新打开的危险档位(已处于危险档位不算切换)。审批「自动」已不必确认。 */
export function dangerousSwitches(prev: Pick<AppSettings, 'approval' | 'sandbox'>, next: Pick<AppSettings, 'approval' | 'sandbox'>): FullAccessScope[] {
  const out: FullAccessScope[] = [];
  if (next.sandbox === 'fullAccess' && prev.sandbox !== 'fullAccess') out.push('sandbox');
  return out;
}

export function privilegeReason(scopes: FullAccessScope[]): string {
  const bits: string[] = [];
  if (scopes.includes('sandbox')) bits.push('沙箱切换为「完全访问」—— shell 不再受文件系统/网络隔离');
  const mins = Math.round(fullAccessTtlMs() / 60_000);
  return `确认开启完全访问权限:\n${bits.join('\n')}\n\n授权 ${mins} 分钟后自动回落。`;
}

export interface GuardDeps {
  /** 二次确认(由调用方接入 requestPrivilegeConfirm 或测试桩) */
  confirm: (reason: string, scopes: FullAccessScope[]) => Promise<boolean>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (t: NodeJS.Timeout) => void;
}

export interface GuardResult {
  settings: AppSettings;
  /** 本次通过二次确认并开启的档位 */
  granted: FullAccessScope[];
  /** 二次确认被拒/失败 → 已回退为旧安全值 */
  blocked: FullAccessScope[];
  until?: number;
}

/**
 * 保存设置前的守门:沙箱切到 fullAccess 需二次确认;拒绝则沙箱保留旧值(其余字段照常保存);
 * 通过则登记有效期并启动到期回落定时器。审批档位(含 approval='never')直接保存,不弹确认。
 */
export async function guardSettingsSave(
  prev: AppSettings,
  next: AppSettings,
  deps: GuardDeps,
): Promise<GuardResult> {
  const scopes = dangerousSwitches(prev, next);
  if (!scopes.length) {
    // 没有新开关危险档位:若当前已退出危险档位 → 撤销旧的到期回落
    if (next.sandbox !== 'fullAccess') clearFullAccessExpiry(deps);
    // OPT-3: 渲染层表单不带 fullAccessGrant —— 由守卫重新写回(活跃授权续期存证;无授权则清空)
    const settingsKeep: AppSettings = { ...next, fullAccessGrant: grantOf(state) };
    return { settings: settingsKeep, granted: [], blocked: [] };
  }
  const ok = await deps.confirm(privilegeReason(scopes), scopes);
  const settings: AppSettings = { ...next };
  const blocked: FullAccessScope[] = [];
  if (!ok) {
    for (const sc of scopes) {
      blocked.push(sc);
      if (sc === 'sandbox') settings.sandbox = prev.sandbox === 'fullAccess' ? 'workspaceWrite' : prev.sandbox;
    }
    // 被拒但仍可能已有别的活跃授权 → 保留原存证
    settings.fullAccessGrant = grantOf(state);
    return { settings, granted: [], blocked };
  }
  const now = (deps.now ?? nowFn)();
  const ttl = fullAccessTtlMs();
  state = {
    until: now + ttl,
    scope: scopes,
    prevApproval: prev.approval,
    prevSandbox: prev.sandbox === 'fullAccess' ? 'workspaceWrite' : prev.sandbox,
  };
  if (timer) {
    (deps.clearTimer ?? clearTimeout)(timer);
    timer = null;
  }
  const schedule = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  timer = schedule(() => {
    timer = null;
    const h = expireHandler;
    try { h?.(); } catch { /* 回落失败不影响进程 */ }
  }, ttl);
  (timer as unknown as { unref?: () => void }).unref?.();
  // OPT-3: 授权存证随设置落盘(重启后仍能校验到期时间与回落档位)
  settings.fullAccessGrant = grantOf(state);
  return { settings, granted: scopes, blocked: [], until: state.until };
}

export function clearFullAccessExpiry(deps?: { clearTimer?: (t: NodeJS.Timeout) => void }): void {
  if (timer) {
    (deps?.clearTimer ?? clearTimeout)(timer);
    timer = null;
  }
  state = null;
}

/** 到期回落:把仍处于 fullAccess 的沙箱改回开启前的档位;审批档位不动(自动档持久生效)。 */
export function revertFullAccess(settings: AppSettings): { settings: AppSettings; changed: boolean; scopes: FullAccessScope[] } {
  const g = settings.fullAccessGrant ?? null;
  const storedPrevSandbox = g?.prevSandbox ?? null;
  const prevSandbox = state?.prevSandbox ?? (storedPrevSandbox && storedPrevSandbox !== 'fullAccess' ? storedPrevSandbox : 'workspaceWrite');
  const next: AppSettings = { ...settings };
  const scopes: FullAccessScope[] = [];
  if (next.sandbox === 'fullAccess') {
    next.sandbox = prevSandbox === 'fullAccess' ? 'workspaceWrite' : prevSandbox;
    scopes.push('sandbox');
  }
  if (timer) {
    try { clearTimeout(timer); } catch { /* 测试桩 timer 无妨 */ }
    timer = null;
  }
  state = null;
  next.fullAccessGrant = null;
  return { settings: next, changed: scopes.length > 0 || g !== null, scopes };
}

export interface BootReconcileResult {
  settings: AppSettings;
  changed: boolean;
  scopes: FullAccessScope[];
  /** 启动时发现授权缺失/已过期 → 已回落 */
  expired: boolean;
  /** 启动时授权仍在有效期内 → 已恢复内存态与到期定时器 */
  resumed: boolean;
  until?: number;
}

/**
 * OPT-3: 进程启动时的授权校验。修「重启即洗白」:此前 until 只在内存,重启后
 * sandbox='fullAccess' 仍留在磁盘设置里,却没有定时器/校验 → 永久不套沙箱。
 * 规则(只针对 sandbox='fullAccess'):
 *  - 沙箱不是 fullAccess → 清掉遗留存证(审批自动档不需要存证);
 *  - 是 fullAccess 但无存证 / 存证已过期 → 回落到存证里的开启前档位(缺省 workspaceWrite);
 *  - 存证仍有效 → 恢复内存态并按剩余时间续上到期定时器(上限一个完整 TTL,防时钟回拨)。
 */
export function reconcileFullAccessOnBoot(
  settings: AppSettings,
  opts: { now?: () => number; setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout; clearTimer?: (t: NodeJS.Timeout) => void } = {},
): BootReconcileResult {
  const now = (opts.now ?? nowFn)();
  const dangerous: FullAccessScope[] = [];
  if (settings.sandbox === 'fullAccess') dangerous.push('sandbox');
  const next: AppSettings = { ...settings };
  if (!dangerous.length) {
    const had = settings.fullAccessGrant != null;
    if (had) next.fullAccessGrant = null;
    return { settings: next, changed: had, scopes: [], expired: false, resumed: false };
  }
  const g = settings.fullAccessGrant ?? null;
  const ttl = fullAccessTtlMs();
  if (!g || !Number.isFinite(g.until) || g.until <= now) {
    const prevSandbox = g?.prevSandbox && g.prevSandbox !== 'fullAccess' ? g.prevSandbox : 'workspaceWrite';
    const scopes: FullAccessScope[] = [];
    if (next.sandbox === 'fullAccess') { next.sandbox = prevSandbox; scopes.push('sandbox'); }
    next.fullAccessGrant = null;
    return { settings: next, changed: true, scopes, expired: true, resumed: false };
  }
  const until = Math.min(g.until, now + ttl);
  state = {
    until,
    scope: dangerous,
    prevApproval: g.prevApproval,
    prevSandbox: g.prevSandbox === 'fullAccess' ? 'workspaceWrite' : g.prevSandbox,
  };
  if (timer) {
    (opts.clearTimer ?? clearTimeout)(timer);
    timer = null;
  }
  const schedule = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  timer = schedule(() => {
    timer = null;
    const h = expireHandler;
    try { h?.(); } catch { /* 回落失败不影响进程 */ }
  }, Math.max(1, until - now));
  (timer as unknown as { unref?: () => void }).unref?.();
  next.fullAccessGrant = grantOf(state);
  return { settings: next, changed: until !== g.until, scopes: dangerous, expired: false, resumed: true, until };
}

/**
 * 必须强制人工确认(绕过一切自动放行,包括 approval=never)的情况:
 * 只剩 meta.forcePrompt —— 守卫自身的二次确认弹窗(开启沙箱完全访问)。
 * 2026-12 起,shell 破坏性命令(rm -rf/git push/mkfs/sudo…)不再在「自动」档强制弹窗:
 * 用户明确选择「自动」即全部自动执行;需要在高风险命令前确认请用「高风险才问」档
 * (trust-dial.decideApproval 会把 irreversible/system 动作判为 ask)。
 */
export function requiresForcedConfirm(_rawCmd: string, meta?: { source?: string; forcePrompt?: boolean }): boolean {
  return meta?.forcePrompt === true;
}
