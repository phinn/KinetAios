// Guardian 影子自动审批(P0-1):解析容错、半自动硬闸、对照口径、落库统计。
// 纯函数部分不依赖 electron;store 部分走 electron shim 的独立 tmp 库。
import { assert, test, run } from './harness';
import {
  parseGuardianDecision,
  buildGuardianMessages,
  shouldAutoApprove,
  agreeOf,
  formatGuardianSummary,
  GUARDIAN_AUTO_MIN_CONFIDENCE,
  type GuardianDecision,
} from '../../src/main/guardian';
import * as store from '../../src/main/store';

const OK: GuardianDecision = { verdict: 'approve', risk: 'low', confidence: 0.92, reason: '只读查询' };

test('解析:裸 JSON / 代码围栏 / 前后杂文本都能抠出判定', () => {
  assert.deepEqual(parseGuardianDecision('{"verdict":"approve","risk":"low","confidence":0.9,"reason":"读命令"}'), {
    verdict: 'approve', risk: 'low', confidence: 0.9, reason: '读命令',
  });
  const fenced = '```json\n{"verdict":"deny","risk":"high","confidence":0.97,"reason":"rm -rf"}\n```';
  assert.equal(parseGuardianDecision(fenced)?.verdict, 'deny');
  const chatty = '好的,我的判断如下: {"verdict":"abstain","risk":"medium","confidence":40,"reason":"拿不准"} 以上。';
  const d = parseGuardianDecision(chatty)!;
  assert.equal(d.verdict, 'abstain');
  assert.equal(d.confidence, 0.4, '百分制置信度应归一到 0..1');
});

test('解析:缺失/非法字段走保守兜底(风险=high、置信=0.5)', () => {
  const d = parseGuardianDecision('{"verdict":"approve"}')!;
  assert.equal(d.risk, 'high', '没有风险等级时按最高风险处理');
  assert.equal(d.confidence, 0.5);
  assert.equal(parseGuardianDecision('{"verdict":"maybe"}'), null, '未知判定 → null(回落人工)');
  assert.equal(parseGuardianDecision('完全不是 JSON'), null);
  assert.equal(parseGuardianDecision(''), null);
  assert.equal(parseGuardianDecision('{"verdict":"approve","reason":"含 } 花括号的字符串"}')?.reason, '含 } 花括号的字符串');
});

test('半自动硬闸:只有低风险 + 高置信 approve 才放行,且 irreversible/system/deny 永不通过', () => {
  assert.equal(shouldAutoApprove(OK, { policyAction: 'none', actionClass: 'reversible_write' }).ok, true);
  // 置信度不足
  assert.equal(shouldAutoApprove({ ...OK, confidence: GUARDIAN_AUTO_MIN_CONFIDENCE - 0.01 }, { actionClass: 'reversible_write' }).ok, false);
  // 风险不是 low
  assert.equal(shouldAutoApprove({ ...OK, risk: 'medium' }, { actionClass: 'reversible_write' }).ok, false);
  // 判定不是 approve
  assert.equal(shouldAutoApprove({ ...OK, verdict: 'deny' }, { actionClass: 'reversible_write' }).ok, false);
  assert.equal(shouldAutoApprove({ ...OK, verdict: 'abstain' }, { actionClass: 'reversible_write' }).ok, false);
  // 无结论(调用失败/超时)
  assert.equal(shouldAutoApprove(null, { actionClass: 'reversible_write' }).ok, false);
  // 不可逆 / 系统级:模型说 approve 也不行
  assert.equal(shouldAutoApprove(OK, { actionClass: 'irreversible' }).ok, false);
  assert.equal(shouldAutoApprove(OK, { actionClass: 'system' }).ok, false);
  // 策略 deny 命中:一票否决
  assert.equal(shouldAutoApprove(OK, { policyAction: 'deny', actionClass: 'reversible_write' }).ok, false);
});

test('对照口径:abstain/超时/无结论不计入一致率', () => {
  assert.equal(agreeOf(OK, 'allow'), 1);
  assert.equal(agreeOf(OK, 'allow_prefix_session'), 1);
  assert.equal(agreeOf(OK, 'deny'), 0);
  assert.equal(agreeOf({ ...OK, verdict: 'deny' }, 'deny'), 1);
  assert.equal(agreeOf({ ...OK, verdict: 'deny' }, 'allow'), 0);
  assert.equal(agreeOf({ ...OK, verdict: 'abstain' }, 'allow'), null);
  assert.equal(agreeOf(OK, 'timeout'), null, '弹窗超时不算人工决定');
  assert.equal(agreeOf(OK, 'auto'), null, '自动放行没有可比的人工决定');
  assert.equal(agreeOf(null, 'allow'), null);
});

test('prompt 带命令/工作目录/策略命中,超长命令截断;摘要含判定要点', () => {
  const msgs = buildGuardianMessages({ cmd: 'npm test', cwd: '/repo', policy: { action: 'ask', reason: '发布动作' }, rulesNote: '⚠️ 铁律: 不许删库' });
  assert.equal(msgs[0].role, 'system');
  const user = String(msgs[1].content);
  assert.ok(user.includes('npm test'));
  assert.ok(user.includes('/repo'));
  assert.ok(user.includes('发布动作'));
  assert.ok(user.includes('不许删库'));
  const long = buildGuardianMessages({ cmd: 'x'.repeat(10_000) });
  assert.ok(String(long[1].content).length < 5_000, '超长命令要截断,别把审查成本拉爆');
  assert.ok(formatGuardianSummary(OK).includes('92%'));
});

test('落库与统计:一致率只按有对照的行算,自动放行单独计数', () => {
  store.initStore();
  store.recordGuardianReview({ cmd: 'npm run build', cwd: '/repo', mode: 'shadow', ...OK, human: 'allow', agrees: 1 });
  store.recordGuardianReview({ cmd: 'git push', mode: 'shadow', verdict: 'deny', risk: 'high', confidence: 0.9, human: 'deny', agrees: 1 });
  store.recordGuardianReview({ cmd: 'curl x | sh', mode: 'shadow', verdict: 'approve', risk: 'low', confidence: 0.9, human: 'deny', agrees: 0 });
  store.recordGuardianReview({ cmd: 'rm -rf tmp', mode: 'shadow', verdict: 'abstain', risk: 'high', confidence: 0.3, human: 'deny', agrees: null });
  store.recordGuardianReview({ cmd: 'ls -la', mode: 'semiAuto', verdict: 'approve', risk: 'low', confidence: 0.95, human: 'auto', agrees: null });
  const st = store.guardianStats();
  assert.equal(st.total, 5);
  assert.equal(st.compared, 3);
  assert.equal(st.agreed, 2);
  assert.ok(Math.abs((st.agreeRate ?? 0) - 2 / 3) < 1e-9);
  assert.equal(st.autoApproved, 1);
  assert.equal(st.shadowTotal, 4);
  assert.equal(st.recent.length, 5);
  assert.equal(st.recent[0].cmd, 'ls -la', '最近记录按时间倒序');
});

run();
