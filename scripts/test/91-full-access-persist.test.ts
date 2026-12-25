// OPT-3: 完全访问授权持久化 + 启动校验(修「重启即永久全放行」)。
// 覆盖:guardSettingsSave 写回存证 / 禁用清存证 / 被拒保留旧存证 / 启动校验(缺失、过期、有效续期、时钟回拨钳制)/ revert 清存证并按存证回落。
import { assert, test, run } from './harness';
import {
  guardSettingsSave,
  revertFullAccess,
  reconcileFullAccessOnBoot,
  clearFullAccessExpiry,
  getFullAccessState,
  setFullAccessExpireHandler,
  setFullAccessClock,
  setPrivilegeFallbackConfirm,
  type FullAccessScope,
} from '../../src/main/full-access-guard';
import type { AppSettings } from '../../src/shared/types';

const baseSettings = (over: Partial<AppSettings> = {}): AppSettings => ({
  approval: 'always', sandbox: 'workspaceWrite', model: 'glm-5.2', ...over,
} as unknown as AppSettings);

function reset(): void {
  clearFullAccessExpiry({ clearTimer: () => {} });
  setFullAccessExpireHandler(null);
  setFullAccessClock(null);
  setPrivilegeFallbackConfirm(null);
  delete process.env.KINET_FULL_ACCESS_TTL_MS;
}

test('guardSettingsSave:通过二次确认后,授权存证随设置返回(until + 开启前档位)', async () => {
  reset();
  setFullAccessClock(() => 1_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  const res = await guardSettingsSave(
    baseSettings({ approval: 'untrusted', sandbox: 'readOnly' }),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => true, setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout), clearTimer: () => {} },
  );
  assert.deepEqual(res.granted, ['approval', 'sandbox']);
  assert.ok(!!res.settings.fullAccessGrant, '设置里带回 fullAccessGrant');
  assert.equal(res.settings.fullAccessGrant!.until, 1_600_000);
  assert.equal(res.settings.fullAccessGrant!.prevApproval, 'untrusted');
  assert.equal(res.settings.fullAccessGrant!.prevSandbox, 'readOnly');
});

test('guardSettingsSave:拒绝时保留已有存证(或 null);降级回安全档清掉存证与定时器', async () => {
  reset();
  setFullAccessClock(() => 2_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  // 先批准 approval=never(存证上限 2026...? no: 2_600_000)
  const okRes = await guardSettingsSave(
    baseSettings(),
    baseSettings({ approval: 'never' }),
    { confirm: async () => true, setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout), clearTimer: () => {} },
  );
  const grant1 = okRes.settings.fullAccessGrant!;
  assert.equal(grant1.until, 2_600_000);
  // 再切 sandbox=fullAccess 被拒 → 只回退 sandbox,已有 approval 存证保留
  const blocked = await guardSettingsSave(
    baseSettings({ approval: 'never' }),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => false },
  );
  assert.deepEqual(blocked.blocked, ['sandbox']);
  assert.equal(blocked.settings.sandbox, 'workspaceWrite');
  assert.deepEqual(blocked.settings.fullAccessGrant, grant1, '被拒不动已有存证');
  // 降级:approval never → always。无切换 → 清 state 与存证
  const downgraded = await guardSettingsSave(
    baseSettings({ approval: 'never' }),
    baseSettings({ approval: 'always' }),
    { confirm: async () => true, clearTimer: () => {} },
  );
  assert.deepEqual(downgraded.granted, []);
  assert.equal(downgraded.settings.fullAccessGrant ?? null, null, '安全档位不携带存证');
  assert.equal(getFullAccessState(), null, '内存态已清');
});

test('reconcileFullAccessOnBoot:危险档位但无存证(旧版本遗留/异常)→ 回落默认安全档并标 expired', () => {
  reset();
  setFullAccessClock(() => 5_000_000);
  const r = reconcileFullAccessOnBoot(baseSettings({ approval: 'never', sandbox: 'fullAccess' }), {
    setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout),
  });
  assert.equal(r.changed, true);
  assert.equal(r.expired, true);
  assert.equal(r.resumed, false);
  assert.deepEqual(r.scopes, ['approval', 'sandbox']);
  assert.equal(r.settings.approval, 'onRequest');
  assert.equal(r.settings.sandbox, 'workspaceWrite');
  assert.equal(r.settings.fullAccessGrant, null);
  assert.equal(getFullAccessState(), null);
});

test('reconcileFullAccessOnBoot:存证已过期 → 按存证里的开启前档位回落', () => {
  reset();
  setFullAccessClock(() => 9_000_000);
  const r = reconcileFullAccessOnBoot(
    baseSettings({
      approval: 'never', sandbox: 'fullAccess',
      fullAccessGrant: { until: 8_000_000, prevApproval: 'onFailure', prevSandbox: 'readOnly' },
    }),
    { setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout) },
  );
  assert.equal(r.expired, true);
  assert.deepEqual(r.scopes, ['approval', 'sandbox']);
  assert.equal(r.settings.approval, 'onFailure', '回落到存证里记录的开启前审批档位');
  assert.equal(r.settings.sandbox, 'readOnly', '回落到存证里记录的开启前沙箱档位');
  assert.equal(r.settings.fullAccessGrant, null);
});

test('reconcileFullAccessOnBoot:存证仍在有效期 → 恢复内存态并按剩余时间续定时器,到期回调回落', () => {
  reset();
  setFullAccessClock(() => 10_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  let scheduledMs = -1;
  let scheduledFn: (() => void) | null = null;
  let expiredCalls = 0;
  let reverted: AppSettings | null = null;
  setFullAccessExpireHandler(() => {
    expiredCalls++;
    reverted = revertFullAccess(baseSettings({
      approval: 'never', sandbox: 'workspaceWrite',
      fullAccessGrant: { until: 10_300_000, prevApproval: 'untested' as unknown as AppSettings['approval'], prevSandbox: 'readOnly' },
    })).settings;
  });
  const r = reconcileFullAccessOnBoot(
    baseSettings({
      approval: 'never',
      fullAccessGrant: { until: 10_300_000, prevApproval: 'untrusted', prevSandbox: 'readOnly' },
    }),
    {
      setTimer: (fn, ms) => { scheduledFn = fn; scheduledMs = ms; return { unref() {} } as unknown as NodeJS.Timeout; },
      clearTimer: () => {},
    },
  );
  assert.equal(r.expired, false);
  assert.equal(r.resumed, true);
  assert.equal(scheduledMs, 300_000, '按剩余 5 分钟续期,而不是重置成完整 TTL');
  assert.equal(getFullAccessState()?.until, 10_300_000, '内存态恢复');
  assert.equal(r.settings.fullAccessGrant!.until, 10_300_000);
  assert.ok(!!scheduledFn);
  scheduledFn!();
  assert.equal(expiredCalls, 1, '到期回调被触发');
  assert.equal(reverted!.approval, 'untrusted', '回落到开启前档位');
  assert.equal(reverted!.fullAccessGrant, null, '回落后清掉存档');
});

test('reconcileFullAccessOnBoot:存证到期时间被改到远超一个 TTL → 钳制到 now+TTL(防时钟回拨/手改配置)', () => {
  reset();
  setFullAccessClock(() => 20_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  let scheduledMs = -1;
  const r = reconcileFullAccessOnBoot(
    baseSettings({
      sandbox: 'fullAccess',
      fullAccessGrant: { until: 99_000_000, prevApproval: 'always', prevSandbox: 'readOnly' },
    }),
    {
      setTimer: (_fn, ms) => { scheduledMs = ms; return { unref() {} } as unknown as NodeJS.Timeout; },
      clearTimer: () => {},
    },
  );
  assert.equal(r.resumed, true);
  assert.equal(scheduledMs, 600_000, '钳制为一个完整 TTL');
  assert.equal(getFullAccessState()?.until, 20_600_000);
  assert.deepEqual(r.scopes, ['sandbox']);
});

test('reconcileFullAccessOnBoot:设置里没有危险档位 → 清掉遗留存证;干净设置无变化', () => {
  reset();
  const withStale = reconcileFullAccessOnBoot(baseSettings({ fullAccessGrant: { until: 1, prevApproval: 'always', prevSandbox: 'workspaceWrite' } }));
  assert.equal(withStale.changed, true);
  assert.equal(withStale.expired, false);
  assert.equal(withStale.settings.fullAccessGrant, null);
  assert.equal(withStale.settings.approval, 'always', '不碰无关档位');
  const clean = reconcileFullAccessOnBoot(baseSettings());
  assert.equal(clean.changed, false);
  assert.equal(clean.expired, false);
  assert.equal(clean.resumed, false);
});

test('revertFullAccess:内存态丢失时仍按设置里的存证回落,并清掉存证', () => {
  reset();
  const r = revertFullAccess(baseSettings({
    approval: 'never', sandbox: 'fullAccess',
    fullAccessGrant: { until: 123, prevApproval: 'always', prevSandbox: 'workspaceWrite' },
  }));
  assert.equal(r.changed, true);
  assert.deepEqual(r.scopes as FullAccessScope[], ['approval', 'sandbox']);
  assert.equal(r.settings.approval, 'always');
  assert.equal(r.settings.sandbox, 'workspaceWrite');
  assert.equal(r.settings.fullAccessGrant, null);
});

void run();
