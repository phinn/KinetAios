// OPT-3(2026-12 调整):沙箱完全访问授权持久化 + 启动校验。
// 审批「自动」(approval=never)已改为持久生效、不占存证、不随过期回落;本测试同时锁住这一点。
// 覆盖:guardSettingsSave 写回存证 / 降级清存证 / 被拒保留旧存证 / 启动校验(缺失、过期、有效续期、时钟回拨钳制)/ revert 清存证并按存证回落。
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

test('guardSettingsSave:沙箱通过二次确认后,授权存证随设置返回(until + 开启前档位),审批自动档不触发生存证', async () => {
  reset();
  setFullAccessClock(() => 1_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  const res = await guardSettingsSave(
    baseSettings({ approval: 'untrusted', sandbox: 'readOnly' }),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => true, setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout), clearTimer: () => {} },
  );
  assert.deepEqual(res.granted, ['sandbox'], '只为沙箱登记授权');
  assert.equal(res.settings.approval, 'never', '审批自动档直接生效');
  assert.ok(!!res.settings.fullAccessGrant, '设置里带回 fullAccessGrant');
  assert.equal(res.settings.fullAccessGrant!.until, 1_600_000);
  assert.equal(res.settings.fullAccessGrant!.prevSandbox, 'readOnly');
});

test('guardSettingsSave:被拒保留已有存证;降级关掉沙箱 fullAccess 清掉存证与定时器', async () => {
  reset();
  setFullAccessClock(() => 2_000_000);
  process.env.KINET_FULL_ACCESS_TTL_MS = '600000';
  // 先批准 sandbox=fullAccess(存证 until 2_600_000)
  const okRes = await guardSettingsSave(
    baseSettings(),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => true, setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout), clearTimer: () => {} },
  );
  const grant1 = okRes.settings.fullAccessGrant!;
  assert.equal(grant1.until, 2_600_000);
  assert.equal(okRes.settings.approval, 'never');
  // 清掉存证后再次尝试切 fullAccess(模拟被拒):保留旧存证
  clearFullAccessExpiry({ clearTimer: () => {} });
  setFullAccessClock(() => 2_100_000);
  const blocked = await guardSettingsSave(
    baseSettings({ approval: 'never' }),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => false },
  );
  assert.deepEqual(blocked.blocked, ['sandbox']);
  assert.equal(blocked.settings.sandbox, 'workspaceWrite');
  assert.equal(blocked.settings.fullAccessGrant ?? null, null, '被拒且无活跃授权 → 无存证');
  assert.equal(blocked.settings.approval, 'never', '审批自动档不受影响');
  // 降级:撤销沙箱授权不影响审批自动档
  setFullAccessClock(() => 2_200_000);
  await guardSettingsSave(
    baseSettings({ approval: 'never' }),
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    { confirm: async () => true, setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout), clearTimer: () => {} },
  );
  assert.ok(getFullAccessState(), '重新授权');
  const downgraded = await guardSettingsSave(
    baseSettings({ approval: 'never', sandbox: 'fullAccess' }),
    baseSettings({ approval: 'never', sandbox: 'workspaceWrite' }),
    { confirm: async () => true, clearTimer: () => {} },
  );
  assert.deepEqual(downgraded.granted, []);
  assert.equal(downgraded.settings.fullAccessGrant ?? null, null, '安全档位不携带存证');
  assert.equal(downgraded.settings.approval, 'never', '审批自动档仍在');
  assert.equal(getFullAccessState(), null, '内存态已清');
});

test('reconcileFullAccessOnBoot:审批自动档无存证 → 不再被判过期(持久生效);只有沙箱 fullAccess 才校验存证', () => {
  reset();
  setFullAccessClock(() => 5_000_000);
  // 仅 approval=never:没有任何存证也应原样保留
  const approvalOnly = reconcileFullAccessOnBoot(baseSettings({ approval: 'never' }));
  assert.equal(approvalOnly.expired, false);
  assert.equal(approvalOnly.changed, false);
  assert.equal(approvalOnly.settings.approval, 'never', '自动档跨重启保持');
  assert.equal(approvalOnly.settings.fullAccessGrant ?? null, null);
  assert.equal(approvalOnly.resumed, false);
  // 沙箱 fullAccess 但无存证(旧版本遗留/异常)→ 回落并标 expired,审批自动档不动
  const r = reconcileFullAccessOnBoot(baseSettings({ approval: 'never', sandbox: 'fullAccess' }), {
    setTimer: () => ({ unref() {} } as unknown as NodeJS.Timeout),
  });
  assert.equal(r.changed, true);
  assert.equal(r.expired, true);
  assert.equal(r.resumed, false);
  assert.deepEqual(r.scopes, ['sandbox']);
  assert.equal(r.settings.approval, 'never', '审批自动档不被沙箱过期牵连');
  assert.equal(r.settings.sandbox, 'workspaceWrite');
  assert.equal(r.settings.fullAccessGrant, null);
  assert.equal(getFullAccessState(), null);
});

test('reconcileFullAccessOnBoot:沙箱存证已过期 → 按存证里的开启前沙箱档位回落,审批不动', () => {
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
  assert.deepEqual(r.scopes, ['sandbox']);
  assert.equal(r.settings.approval, 'never', '审批自动档保持');
  assert.equal(r.settings.sandbox, 'readOnly', '回落到存证里记录的开启前沙箱档位');
  assert.equal(r.settings.fullAccessGrant, null);
});

test('reconcileFullAccessOnBoot:沙箱存证仍在有效期 → 恢复内存态并按剩余时间续定时器,到期回调回落沙箱', () => {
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
      approval: 'never', sandbox: 'fullAccess',
      fullAccessGrant: { until: 10_300_000, prevApproval: 'untrusted', prevSandbox: 'readOnly' },
    })).settings;
  });
  const r = reconcileFullAccessOnBoot(
    baseSettings({
      approval: 'never', sandbox: 'fullAccess',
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
  assert.equal(reverted!.approval, 'never', '审批自动档不回落');
  assert.equal(reverted!.sandbox, 'readOnly', '沙箱回落到开启前档位');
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

test('reconcileFullAccessOnBoot:设置里没有 fullAccess 沙箱 → 清掉遗留存证;干净设置无变化', () => {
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

test('revertFullAccess:内存态丢失时仍按设置里的存证回落沙箱,并清掉存证;审批永不改动', () => {
  reset();
  const r = revertFullAccess(baseSettings({
    approval: 'never', sandbox: 'fullAccess',
    fullAccessGrant: { until: 123, prevApproval: 'always', prevSandbox: 'workspaceWrite' },
  }));
  assert.equal(r.changed, true);
  assert.deepEqual(r.scopes as FullAccessScope[], ['sandbox']);
  assert.equal(r.settings.approval, 'never', '审批自动档保留');
  assert.equal(r.settings.sandbox, 'workspaceWrite');
  assert.equal(r.settings.fullAccessGrant, null);
});

void run();
