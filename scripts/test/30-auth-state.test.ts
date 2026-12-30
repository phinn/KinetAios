// 登录门禁状态机单测(纯 node,不拉 electron):scrypt 往返/防爆破/自动锁/令牌/状态机。
// Auth-state unit tests (pure node, no electron): scrypt round-trip, brute-force
// throttle, auto-lock timer, unlock tokens, lock/unlock hooks. Module-level
// singleton API — tests run against the real shared state.
import { assert, test, run } from './harness';
import {
  hashPassword, verifyPassword,
  canAttempt, recordFail, resetThrottle, newThrottle,
  shouldAutoLock, mintUnlockToken, verifyUnlockToken,
  unlockNow, lockNow, isUnlocked, onUnlocked, onLocked,
  shouldIntercept,
} from '../../src/main/auth-state';

test('scrypt 往返:正确/错误/异形输入', () => {
  const { passHash, salt } = hashPassword('hunter2');
  assert.ok(salt.length >= 32, 'salt 应为随机 16 字节 hex(32 字符)');
  assert.ok(verifyPassword('hunter2', salt, passHash), '正确密码应通过');
  assert.ok(!verifyPassword('hunter3', salt, passHash), '错误密码应拒绝');
  assert.ok(!verifyPassword('', salt, passHash), '空密码应拒绝');
  assert.ok(!verifyPassword('hunter2', salt, 'deadbeef'), '坏 hash 应拒绝而非抛');
  assert.ok(!verifyPassword('hunter2', salt, ''), '空 hash 应拒绝');
  const again = hashPassword('hunter2');
  assert.ok(again.salt !== salt, '同密码两次散列盐应不同(防彩虹表)');
});

test('防爆破:5 连败锁定,重置放行', () => {
  const t = newThrottle();
  for (let i = 0; i < 5; i++) {
    const g = canAttempt(t);
    assert.ok(g.ok, `第 ${i + 1} 次尝试应放行`);
    recordFail(t);
  }
  const g = canAttempt(t);
  assert.ok(!g.ok && (g.retryInMs ?? 0) > 0, '5 连败后应锁定且带等待时间');
  resetThrottle(t);
  assert.ok(canAttempt(t).ok, '重置后应放行');
});

test('闸门判定:未启用门禁永不拦截(启动顺序回归),锁定才拦', () => {
  unlockNow();
  assert.ok(!shouldIntercept(false), '门禁未启用 → 永不拦截(即便状态机初始为锁定)');
  assert.ok(!shouldIntercept(true), '门禁启用但已解锁 → 不拦');
  lockNow();
  assert.ok(shouldIntercept(true), '门禁启用且锁定 → 拦');
  assert.ok(!shouldIntercept(false), '门禁未启用且锁定(异常态)→ 仍不拦');
  unlockNow();
});

test('空闲自动锁:0=永不,阈值判定正确', () => {
  unlockNow(); // 保证 unlocked,否则 shouldAutoLock 恒 false
  assert.ok(!shouldAutoLock(0), 'lockOnIdleMin=0 永不自动锁');
  assert.ok(!shouldAutoLock(5), '刚有活动(阈值 5 分钟)不应触发');
  const future = Date.now() + 6 * 60_000; // 把"now"拨到 6 分钟后探测超时分支
  assert.ok(shouldAutoLock(5, future), '空闲 6 分钟 > 阈值 5 分钟应触发');
  assert.ok(!shouldAutoLock(10, future), '阈值 10 分钟未到不应触发');
});

test('解锁令牌:铸造/验证/失配/异形输入', () => {
  const a = mintUnlockToken();
  assert.ok(verifyUnlockToken(a.token, a.tokenHash), '原令牌应通过');
  const b = mintUnlockToken();
  assert.ok(!verifyUnlockToken(b.token, a.tokenHash), '不同令牌不得通过');
  assert.ok(!verifyUnlockToken('', a.tokenHash), '空令牌应拒绝');
  assert.ok(!verifyUnlockToken(a.token, 'zz'), '坏 hash 应拒绝而非抛');
});

test('状态机:hooks 恰好一次、幂等、可反注册', () => {
  lockNow(); // 归零到锁定态
  assert.ok(!isUnlocked(), '初始为锁定');
  let unlocked = 0, locked = 0;
  const offU = onUnlocked(() => { unlocked++; });
  const offL = onLocked(() => { locked++; });
  unlockNow();
  assert.ok(isUnlocked(), 'unlock 后应解锁');
  unlockNow(); // 幂等
  assert.equal(unlocked, 1, '解锁回调恰好一次(幂等不重复)');
  lockNow();
  assert.ok(!isUnlocked(), 'lock 后应回锁定');
  lockNow(); // 幂等
  assert.equal(locked, 1, '锁定回调恰好一次(幂等不重复)');
  offU(); offL(); // 反注册不抛
  unlockNow(); lockNow(); // hooks 已摘除,不再计数
  assert.equal(unlocked, 1, '反注册后解锁回调不再触发');
});

run();
