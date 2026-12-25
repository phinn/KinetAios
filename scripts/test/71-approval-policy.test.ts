// 审批三档 + 命令前缀白名单 + Trust Dial 接线(P0-2)。
// 重点:前缀匹配绝不能被 `&& rm -rf` 这类追加绕过;档位只放宽「可回滚写」,
// 不可逆/系统级动作除 never 外一律人工确认。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  prefixMatches,
  checkAgentPolicy,
  checkApprovedPrefix,
  addApprovedPrefix,
  removeApprovedPrefix,
  loadApprovedPrefixes,
  setApprovedPrefixesFile,
} from '../../src/main/agent-policy';
import { classifyShellCommand, decideTrust, decideApproval, type ActionProfile, type TrustVerdict, type ToolStat } from '../../src/main/trust-dial';
import { suggestCommandPrefix } from '../../src/main/shell-readonly';

const REV: ActionProfile = { tool: 'shell', action: 'reversible_write', risk: 'low', reason: '开发命令' };
const IRREV: ActionProfile = { tool: 'shell', action: 'irreversible', risk: 'high', reason: '破坏性' };
const SYS: ActionProfile = { tool: 'computer-use', action: 'system', risk: 'high', reason: '桌面操作' };
const AUTO: TrustVerdict = { ...REV, decision: 'auto', decideReason: '失败率低' };
const ASK: TrustVerdict = { ...REV, decision: 'ask', decideReason: '样本不足' };
const GOOD: ToolStat = { calls: 20, measured: 20, errors: 1, rate: 0.05 };
const BAD: ToolStat = { calls: 20, measured: 20, errors: 6, rate: 0.3 };

test('前缀匹配:等于前缀 / 前缀+空格参数可以;追加命令分隔符/替换/子 shell 一律不行', () => {
  assert.equal(prefixMatches('git status', 'git status'), true);
  assert.equal(prefixMatches('git status -s', 'git status'), true);
  assert.equal(prefixMatches('  git   status   --short ', 'git status'), true, '空白归一后匹配');
  assert.equal(prefixMatches('git statusx', 'git status'), false, '不按词边界匹配');
  assert.equal(prefixMatches('git status && rm -rf ~', 'git status'), false, '&& 追加必须拒绝');
  assert.equal(prefixMatches('git status; rm x', 'git status'), false);
  assert.equal(prefixMatches('git status | sh', 'git status'), false);
  assert.equal(prefixMatches('git status $(rm x)', 'git status'), false);
  assert.equal(prefixMatches('git status `id`', 'git status'), false);
  assert.equal(prefixMatches('anything', ''), false);
});

test('策略文件 match:prefix allow 真正生效;regex allow 仍是文档白名单', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-prefix-'));
  fs.writeFileSync(path.join(cwd, 'agent.policy.json'), JSON.stringify({
    version: 1,
    allow: [
      { match: 'prefix', pattern: 'npm run test', reason: '常规测试' },
      { pattern: '^pnpm\\s+(install|add)', reason: '仅文档' },
    ],
  }));
  const v = checkAgentPolicy('npm run test -- --watch', cwd);
  assert.equal(v.action, 'allow');
  assert.equal(v.prefix, 'npm run test');
  // 命中前缀 allow 的判给 confirm 短路
  assert.equal(checkApprovedPrefix('npm run test -- --watch', cwd)?.source, 'policy');
  assert.equal(checkApprovedPrefix('npm run test && rm -rf /', cwd), null, '追加命令不能被策略前缀放行');
  // regex allow 不产生 prefix,也不进 checkApprovedPrefix
  assert.equal(checkAgentPolicy('pnpm install', cwd).action, 'allow');
  assert.equal(checkApprovedPrefix('pnpm install', cwd), null, 'regex allow 不参与放行');
});

test('用户「总是允许」前缀:落盘、去重、被更短前缀吸收、删除', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-approved-')), 'approved-prefixes.json');
  setApprovedPrefixesFile(file);
  try {
    addApprovedPrefix('git status', '手动允许');
    assert.equal(checkApprovedPrefix('git status -s', '/nonexistent')?.source, 'user');
    assert.equal(checkApprovedPrefix('git status && rm -rf ~', '/nonexistent'), null);
    addApprovedPrefix('npm run build');
    const list = addApprovedPrefix('npm run');
    assert.deepEqual(list.map((x) => x.prefix).sort(), ['git status', 'npm run'], '被更短前缀吸收,避免冗余');
    assert.equal(checkApprovedPrefix('npm run lint', '/nonexistent')?.prefix, 'npm run');
    assert.equal(loadApprovedPrefixes().length, 2, '文件落盘后可重新加载');
    removeApprovedPrefix('npm run');
    assert.equal(checkApprovedPrefix('npm run lint', '/nonexistent'), null);
    assert.equal(loadApprovedPrefixes().length, 1);
  } finally {
    setApprovedPrefixesFile(null);
  }
});

test('shell 分类:工作区开发命令降为可回滚写,破坏性/重定向/未知仍为不可逆', () => {
  assert.equal(classifyShellCommand('npm run build').action, 'reversible_write');
  assert.equal(classifyShellCommand('git add -A && git commit -m "x"').action, 'reversible_write');
  assert.equal(classifyShellCommand('node scripts/build.js').action, 'reversible_write');
  assert.equal(classifyShellCommand('node scripts/build.js').risk, 'medium', '脚本内容不可见 → 风险中');
  assert.equal(classifyShellCommand('npm test | tee out.log').action, 'irreversible', '管道到 tee 不在安全清单');
  assert.equal(classifyShellCommand('npm run build && rm -rf dist').action, 'irreversible', '任一片段破坏性 → 整个不可逆');
  assert.equal(classifyShellCommand('npm run build > out.log').action, 'irreversible', '重定向不算开发命令');
  assert.equal(classifyShellCommand('python3 -c "import os"').action, 'irreversible', '内联脚本不可见');
  assert.equal(classifyShellCommand('rm -rf /').risk, 'high');
});

test('档位矩阵:always/never/onRequest/onFailure/untrusted 只放宽可回滚写', () => {
  const run = (mode: Parameters<typeof decideApproval>[0]['mode'], action: ActionProfile, verdict: TrustVerdict, extra: Partial<Parameters<typeof decideApproval>[0]> = {}) =>
    decideApproval({ mode, action, verdict, ruleAction: 'none', ...extra });

  // always:非只读都问
  assert.equal(run('always', REV, AUTO).ask, true);
  assert.equal(run('always', { ...REV, action: 'read' }, AUTO).ask, false);

  // never:全放行
  assert.equal(run('never', IRREV, ASK).ask, false);
  assert.equal(run('never', SYS, ASK).ask, false);

  // onRequest:可回滚写放行;不可逆/系统级/规则 ask 仍问
  assert.equal(run('onRequest', REV, ASK).ask, false);
  assert.equal(run('onRequest', IRREV, ASK).ask, true);
  assert.equal(run('onRequest', SYS, ASK).ask, true);
  assert.equal(run('onRequest', REV, ASK, { ruleAction: 'ask' }).ask, true, '策略 ask 命中永远要问');
  assert.equal(run('onRequest', REV, ASK, { ruleAction: 'deny' }).ask, true);

  // onFailure:样本不足先放行;有证据的高失败率才问
  assert.equal(run('onFailure', REV, ASK, { stat: { calls: 2, measured: 2, errors: 0, rate: 0 } }).ask, false);
  assert.equal(run('onFailure', REV, { ...REV, decision: 'ask', decideReason: '失败率高' }, { stat: BAD }).ask, true);
  assert.equal(run('onFailure', REV, AUTO, { stat: GOOD }).ask, false);
  assert.equal(run('onFailure', IRREV, ASK).ask, true, '不可逆在 onFailure 仍要问');

  // untrusted:样本不足(ask)要问;样本足够且低失败率才放行
  assert.equal(run('untrusted', REV, ASK).ask, true);
  assert.equal(run('untrusted', REV, AUTO, { stat: GOOD }).ask, false);
  assert.equal(run('untrusted', IRREV, AUTO).ask, true);
});

test('Trust Dial 分类与 decideTrust 仍按失败率区分', () => {
  const profile = classifyShellCommand('npm run test');
  assert.equal(decideTrust(profile, { calls: 10, measured: 10, errors: 0, rate: 0 }).decision, 'auto');
  assert.equal(decideTrust(profile, { calls: 3, measured: 3, errors: 0, rate: 0 }).decision, 'ask');
  assert.equal(decideTrust(classifyShellCommand('rm -rf /tmp/x'), { calls: 99, measured: 99, errors: 0, rate: 0 }).decision, 'ask');
});

test('前缀建议:取命令首词+子命令,选项/路径不吞;npm run X 精确到脚本', () => {
  assert.equal(suggestCommandPrefix('git status'), 'git status');
  assert.equal(suggestCommandPrefix('git status -s'), 'git status');
  assert.equal(suggestCommandPrefix('npm run build --watch'), 'npm run build');
  assert.equal(suggestCommandPrefix('npm run test'), 'npm run test');
  assert.equal(suggestCommandPrefix('node scripts/build.js --x'), 'node scripts/build.js');
  assert.equal(suggestCommandPrefix('FOO=1 npm test'), 'npm test');
  assert.equal(suggestCommandPrefix('ls -la'), 'ls');
  assert.equal(suggestCommandPrefix('npm run test && rm -rf /'), 'npm run test', '只取第一条简单命令');
  assert.equal(prefixMatches('npm run test && rm -rf /', suggestCommandPrefix('npm run test && rm -rf /')), false, '整条命令不会被这条前缀放行');
});

run();
