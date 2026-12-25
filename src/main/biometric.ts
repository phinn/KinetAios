// P2-4: 完全访问(approval=never / sandbox=fullAccess)的系统级二次确认 —— 生物识别适配层。
// macOS: Electron systemPreferences.canPromptTouchID() / promptTouchID(reason)(底层 LAContext / Touch ID)。
// Windows Hello: Electron 无官方 API → biometricAvailable() 返回 false,由 full-access-guard 回退到
// 显式确认弹窗(二次确认,强制 prompt)。
// 测试可注入 hooks(setBiometricTestHooks)避免依赖真实硬件/弹系统框。

let testAvailable: boolean | null = null;
let testPrompt: ((reason: string) => Promise<boolean>) | null = null;

export function setBiometricTestHooks(h: { available?: boolean | null; prompt?: ((reason: string) => Promise<boolean>) | null } | null): void {
  testAvailable = h?.available ?? null;
  testPrompt = h?.prompt ?? null;
}

function electronSystemPreferences(): typeof import('electron').systemPreferences | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { systemPreferences } = require('electron') as typeof import('electron');
    return systemPreferences ?? null;
  } catch {
    return null;
  }
}

/** 当前环境是否支持系统生物识别(仅 macOS Touch ID;Windows Hello 无 Electron API → false)。 */
export function biometricAvailable(): boolean {
  if (testAvailable !== null) return testAvailable;
  if (process.platform !== 'darwin') return false;
  const sp = electronSystemPreferences();
  try {
    return !!sp && typeof sp.canPromptTouchID === 'function' && sp.canPromptTouchID();
  } catch {
    return false;
  }
}

/**
 * 弹出系统生物识别确认。返回 true = 通过;false = 取消/失败/不可用。
 * 注意:可用但用户取消 → false(不降级成普通点确认,否则生物识别形同虚设)。
 */
export async function promptBiometric(reason: string): Promise<boolean> {
  if (testPrompt) {
    try { return !!(await testPrompt(reason)); } catch { return false; }
  }
  if (testAvailable === false) return false;
  if (process.platform !== 'darwin') return false;
  const sp = electronSystemPreferences();
  if (!sp || typeof sp.canPromptTouchID !== 'function' || typeof sp.promptTouchID !== 'function') return false;
  try {
    if (!sp.canPromptTouchID()) return false;
    await sp.promptTouchID(reason);
    return true;
  } catch {
    return false;
  }
}
