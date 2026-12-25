// P2-4: 完全访问守卫(approval='never' / sandbox='fullAccess')。
// 三个保证:
//   1) 打开危险档位要过二次确认:系统生物识别(macOS Touch ID)优先;不可用(Windows/Linux/无硬件)时
//      回退到显式确认弹窗(主进程注入的强制 confirm,绕不过自动放行);用户拒绝 → 该档位保留旧值;
//   2) 授权有效期 FULL_ACCESS_TTL_MS(默认 30 分钟),到期自动回落到开启前的安全档位
//      (approval → 上一档/onRequest;sandbox → workspaceWrite),避免「开了一次永远全放行」;
//   3) 高危命令(rm -rf / git push --force / mkfs / 写设备节点 … 复用 trust-dial 的 SHELL_DESTRUCTIVE)
//      即使 approval=never / sandbox=fullAccess 也强制人工确认(requiresForcedConfirm → main.ts confirm)。
// 时钟/定时器/确认函数均可注入,便于单测。

import type { AppSettings } from '../shared/types';
import { biometricAvailable, promptBiometric } from './biometric';
import { isDestructiveShellCommand } from './trust-dial';

/** 危险档位授权有效期:到期自动回落(可通过 KINET_FULL_ACCESS_TTL_MS 覆盖,测试/现场调优用) */
export function fullAccessTtlMs(): number {
  const v = Number(process.env.KINET_FULL_ACCESS_TTL_MS);
  return Number.isFinite(v) && v > 0 ? v : 30 * 60_000;
}
export const FULL_ACCESS_TTL_MS = 30 * 60_000;

export type FullAccessScope = 'approval' | 'sandbox';

export interface FullAccessState {
  until: number;
  scope: FullAccessScope[];
  prevApproval: AppSettings['approval'];
  prevSandbox: AppSettings['sandbox'];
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

/** 本次保存相对旧设置新打开的危险档位(已处于危险档位不算切换)。 */
export function dangerousSwitches(prev: Pick<AppSettings, 'approval' | 'sandbox'>, next: Pick<AppSettings, 'approval' | 'sandbox'>): FullAccessScope[] {
  const out: FullAccessScope[] = [];
  if (next.approval === 'never' && prev.approval !== 'never') out.push('approval');
  if (next.sandbox === 'fullAccess' && prev.sandbox !== 'fullAccess') out.push('sandbox');
  return out;
}

export function privilegeReason(scopes: FullAccessScope[]): string {
  const bits: string[] = [];
  if (scopes.includes('approval')) bits.push('审批策略切换为「从不询问」—— 所有命令将自动放行');
  if (scopes.includes('sandbox')) bits.push('沙箱切换为「完全访问」—— shell 不再受文件系统/网络隔离');
  const mins = Math.round(fullAccessTtlMs() / 60_000);
  return `确认开启完全访问权限:\n${bits.join('\n')}\n\n授权 ${mins} 分钟后自动回落;期间高危命令(rm -rf / git push / mkfs 等)仍会强制询问。`;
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
 * 保存设置前的守门:切到危险档位需二次确认;拒绝则这些档位保留旧值(其余字段照常保存);
 * 通过则登记有效期并启动到期回落定时器。
 */
export async function guardSettingsSave(
  prev: AppSettings,
  next: AppSettings,
  deps: GuardDeps,
): Promise<GuardResult> {
  const scopes = dangerousSwitches(prev, next);
  if (!scopes.length) {
    // 没有新开关危险档位:若当前已全部退出危险档位 → 撤销旧的到期回落
    if (next.approval !== 'never' && next.sandbox !== 'fullAccess') clearFullAccessExpiry(deps);
    return { settings: next, granted: [], blocked: [] };
  }
  const ok = await deps.confirm(privilegeReason(scopes), scopes);
  const settings: AppSettings = { ...next };
  const blocked: FullAccessScope[] = [];
  if (!ok) {
    for (const sc of scopes) {
      blocked.push(sc);
      if (sc === 'approval') settings.approval = prev.approval === 'never' ? 'onRequest' : prev.approval;
      if (sc === 'sandbox') settings.sandbox = prev.sandbox === 'fullAccess' ? 'workspaceWrite' : prev.sandbox;
    }
    return { settings, granted: [], blocked };
  }
  const now = (deps.now ?? nowFn)();
  const ttl = fullAccessTtlMs();
  state = {
    until: now + ttl,
    scope: scopes,
    prevApproval: prev.approval === 'never' ? 'onRequest' : prev.approval,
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
  return { settings, granted: scopes, blocked: [], until: state.until };
}

export function clearFullAccessExpiry(deps?: { clearTimer?: (t: NodeJS.Timeout) => void }): void {
  if (timer) {
    (deps?.clearTimer ?? clearTimeout)(timer);
    timer = null;
  }
  state = null;
}

/** 到期回落:把仍在危险档位的字段改回开启前的安全值。 */
export function revertFullAccess(settings: AppSettings): { settings: AppSettings; changed: boolean; scopes: FullAccessScope[] } {
  const prevApproval = state?.prevApproval ?? 'onRequest';
  const prevSandbox = state?.prevSandbox ?? 'workspaceWrite';
  const next: AppSettings = { ...settings };
  const scopes: FullAccessScope[] = [];
  if (next.approval === 'never') {
    next.approval = prevApproval === 'never' ? 'onRequest' : prevApproval;
    scopes.push('approval');
  }
  if (next.sandbox === 'fullAccess') {
    next.sandbox = prevSandbox === 'fullAccess' ? 'workspaceWrite' : prevSandbox;
    scopes.push('sandbox');
  }
  state = null;
  return { settings: next, changed: scopes.length > 0, scopes };
}

/**
 * 高危命令是否必须强制人工确认(即使 approval=never / sandbox=fullAccess):
 * - meta.forcePrompt(守卫自身的二次确认弹窗)→ 强制;
 * - shell / 沙箱重跑来源:命中 trust-dial SHELL_DESTRUCTIVE(rm -rf / git push / mkfs / sudo …)→ 强制;
 * - 其它非 shell 来源不在此判定(它们本来按系统级高风险处理)。
 */
export function requiresForcedConfirm(rawCmd: string, meta?: { source?: string; forcePrompt?: boolean }): boolean {
  if (meta?.forcePrompt === true) return true;
  const source = meta?.source;
  if (source && source !== 'shell' && source !== 'sandbox') return false;
  return isDestructiveShellCommand(rawCmd);
}
