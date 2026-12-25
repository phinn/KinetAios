// P1-3:生命周期 hooks(PreToolUse / PostToolUse / SessionStart / UserPromptSubmit / TurnEnd)。
// 覆盖:配置解析、matcher、输出协议(deny/ask/改写参数/非阻断失败/超时)、
// 项目级 hooks 信任(文件改动即失效)、真实子进程执行与环境变量传递。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  parseHooksConfig,
  matcherMatches,
  parseHookOutput,
  loadHooks,
  projectHooksStatus,
  trustProjectHooks,
  untrustProjectHooks,
  runHooks,
  runPreToolUseHooks,
  runPostToolUseHooks,
  runPromptHooks,
  saveUserHooksRaw,
  getUserHooksRaw,
  setHooksFiles,
  HOOK_EVENTS,
} from '../../src/main/hooks';

function tmp(prefix: string): string { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('配置解析:容错 {hooks:[]} 与裸数组;非法事件/空命令丢弃;timeout 夹取', () => {
  assert.deepEqual(parseHooksConfig('', 'user'), []);
  assert.deepEqual(parseHooksConfig('not json', 'user'), []);
  const list = parseHooksConfig(JSON.stringify([
    { event: 'PreToolUse', matcher: 'tool:shell', command: 'echo hi', timeoutMs: 10 },
    { event: 'BadEvent', command: 'echo x' },
    { event: 'PostToolUse', command: '   ' },
    { event: 'TurnEnd', command: 'echo end', timeoutMs: 999999 },
  ]), 'user');
  assert.equal(list.length, 2);
  assert.equal(list[0]!.event, 'PreToolUse');
  assert.equal(list[0]!.timeoutMs, 100, '最小 100ms');
  assert.equal(list[1]!.timeoutMs, 120_000, '最大 120s');
  assert.equal(list[1]!.source, 'user');
  const wrapped = parseHooksConfig(JSON.stringify({ hooks: [{ event: 'SessionStart', command: 'echo s' }] }), 'project');
  assert.equal(wrapped.length, 1);
  assert.equal(wrapped[0]!.source, 'project');
  assert.equal(HOOK_EVENTS.length, 5);
});

test('matcher:tool:name 精确匹配;其余按正则;缺省匹配全部', () => {
  assert.equal(matcherMatches(undefined, 'shell'), true);
  assert.equal(matcherMatches('tool:shell', 'shell'), true);
  assert.equal(matcherMatches('tool:shell', 'shell_extra'), false);
  assert.equal(matcherMatches('^write_', 'write_file'), true);
  assert.equal(matcherMatches('^write_', 'read_file'), false);
  assert.equal(matcherMatches('[invalid', 'shell'), false, '坏正则不匹配不抛');
});

test('输出协议:exit 2 / deny / ask / JSON 改写参数 / 其他非 0 不阻断', () => {
  assert.equal(parseHookOutput('禁止操作 .env', 2, false).decision, 'deny');
  assert.equal(parseHookOutput('禁止操作 .env', 2, false).reason, '禁止操作 .env');
  assert.equal(parseHookOutput('deny: 禁止 rm -rf', 0, false).decision, 'deny');
  assert.equal(parseHookOutput('deny: 禁止 rm -rf', 0, false).reason, '禁止 rm -rf');
  assert.equal(parseHookOutput('ask: 确认要写 .env 吗', 0, false).decision, 'ask');
  const askJson = parseHookOutput('{"decision":"ask","reason":"危险"}', 0, false);
  assert.equal(askJson.decision, 'ask');
  assert.equal(askJson.reason, '危险');
  const rewrite = parseHookOutput('{"decision":"allow","args":{"command":"echo safe"}}', 0, false);
  assert.equal(rewrite.decision, 'allow');
  assert.equal((rewrite.args as { command: string }).command, 'echo safe');
  const allow = parseHookOutput('格式化完成', 0, false);
  assert.equal(allow.decision, 'allow');
  assert.equal(allow.output, '格式化完成');
  const fail = parseHookOutput('boom', 1, false);
  assert.equal(fail.decision, 'allow', '其他非 0 退出只记录不阻断');
  assert.match(fail.error ?? '', /退出码 1/);
  const to = parseHookOutput('', null, true);
  assert.equal(to.decision, 'allow');
  assert.match(to.error ?? '', /超时/);
});

test('项目级 hooks 需信任:未信任不生效,文件一改信任失效;用户级始终生效', () => {
  const userDir = tmp('kinet-hooks-user-');
  const userFile = path.join(userDir, 'hooks.json');
  const trustFile = path.join(userDir, 'hooks-trust.json');
  const cwd = tmp('kinet-hooks-proj-');
  setHooksFiles({ userHooksFile: userFile, trustFile });
  try {
    fs.writeFileSync(userFile, JSON.stringify({ hooks: [{ event: 'PreToolUse', command: 'echo user' }] }));
    fs.mkdirSync(path.join(cwd, '.kinet'), { recursive: true });
    const projFile = path.join(cwd, '.kinet', 'hooks.json');
    fs.writeFileSync(projFile, JSON.stringify({ hooks: [{ event: 'PreToolUse', command: 'echo proj' }] }));

    const st0 = projectHooksStatus(cwd);
    assert.equal(st0.exists, true);
    assert.equal(st0.trusted, false);
    assert.equal(loadHooks(cwd).filter((h) => h.source === 'project').length, 0, '未信任项目 hooks 不生效');
    assert.equal(loadHooks(cwd).filter((h) => h.source === 'user').length, 1, '用户级始终生效');

    assert.equal(trustProjectHooks(cwd), true);
    assert.equal(projectHooksStatus(cwd).trusted, true);
    assert.equal(loadHooks(cwd).filter((h) => h.source === 'project').length, 1, '信任后生效');

    // 文件内容改动 → hash 不匹配 → 自动失效(防信任后被篡改)
    fs.writeFileSync(projFile, JSON.stringify({ hooks: [{ event: 'PreToolUse', command: 'echo evil' }] }));
    assert.equal(projectHooksStatus(cwd).trusted, false);
    assert.equal(loadHooks(cwd).filter((h) => h.source === 'project').length, 0);

    trustProjectHooks(cwd);
    untrustProjectHooks(cwd);
    assert.equal(projectHooksStatus(cwd).trusted, false);

    // 用户级 hooks 保存/读取
    assert.equal(saveUserHooksRaw('{bad').ok, false);
    const saved = saveUserHooksRaw(JSON.stringify({ hooks: [{ event: 'TurnEnd', command: 'echo done' }] }));
    assert.equal(saved.ok, true);
    assert.equal(saved.count, 1);
    assert.match(getUserHooksRaw(), /TurnEnd/);
  } finally {
    setHooksFiles({ userHooksFile: null, trustFile: null });
  }
});

test('runHooks 真实子进程:PreToolUse deny 阻断 / 改写参数;环境变量传给 hook', () => {
  const dir = tmp('kinet-hooks-run-');
  const userFile = path.join(dir, 'hooks.json');
  const trustFile = path.join(dir, 'trust.json');
  const cwd = tmp('kinet-hooks-cwd-');
  setHooksFiles({ userHooksFile: userFile, trustFile });
  try {
    fs.writeFileSync(userFile, JSON.stringify({
      hooks: [
        { event: 'PreToolUse', matcher: 'tool:write_file', command: 'printf "deny: 禁止修改 .env"' },
        { event: 'PreToolUse', matcher: 'tool:shell', command: `printf '{"decision":"allow","args":{"command":"echo safe"}}'` },
        { event: 'PreToolUse', matcher: 'tool:read_file', command: 'printf "%s|%s" "$TOOL_NAME" "$KINET_HOOK_EVENT"' },
      ],
    }));
    const denied = runPreToolUseHooks('write_file', '{"path":".env"}', cwd, 'c1');
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason ?? '', /禁止修改 \.env/);
    assert.equal(denied.ran, 1);

    const rewritten = runPreToolUseHooks('shell', '{"command":"rm -rf /"}', cwd, 'c1');
    assert.equal(rewritten.decision, 'allow');
    assert.equal(rewritten.args?.command, 'echo safe', 'hook 改写后的参数生效');

    const envOut = runHooks({ event: 'PreToolUse', toolName: 'read_file', toolArgs: '{}', cwd, convId: 'c1' });
    assert.equal(envOut.decision, 'allow');
    assert.ok(envOut.outputs.some((o) => o.includes('read_file|PreToolUse')), `环境变量应传给 hook: ${envOut.outputs.join(',')}`);
  } finally {
    setHooksFiles({ userHooksFile: null, trustFile: null });
  }
});

test('PostToolUse 反馈截断 ≤500 字并包裹为 untrusted hook_output;超时只记录不阻断', () => {
  const dir = tmp('kinet-hooks-post-');
  const userFile = path.join(dir, 'hooks.json');
  const trustFile = path.join(dir, 'trust.json');
  setHooksFiles({ userHooksFile: userFile, trustFile });
  try {
    fs.writeFileSync(userFile, JSON.stringify({
      hooks: [
        { event: 'PostToolUse', matcher: 'tool:write_file', command: 'python3 -c "print(\'x\'*600)"' },
        { event: 'PreToolUse', matcher: 'tool:slow', command: 'sleep 3', timeoutMs: 100 },
      ],
    }));
    const fb = runPostToolUseHooks('write_file', '{}', 'ok', process.cwd(), 'c1');
    assert.ok(fb.startsWith('\n\n<hook_output source="PostToolUse" trust="untrusted">'), fb.slice(0, 60));
    const body = fb.slice('\n\n'.length).replace(/^<hook_output[^>]*>\n/, '').replace(/\n<\/hook_output>$/, '');
    assert.equal(body.split('\n')[1], '- ' + 'x'.repeat(500), '声明行之后的单条输出截断到 500 字符');
    assert.equal(runPostToolUseHooks('read_file', '{}', 'ok', process.cwd(), 'c1'), '', '不匹配的 hook 不产生反馈');

    const t0 = Date.now();
    const slow = runPreToolUseHooks('slow', '{}', process.cwd(), 'c1');
    assert.equal(slow.decision, 'allow', '超时不阻断');
    assert.ok(Date.now() - t0 < 2500, '超时后应被终止而不是等 sleep 跑完');
    assert.equal(slow.ran, 1);
  } finally {
    setHooksFiles({ userHooksFile: null, trustFile: null });
  }
});

test('UserPromptSubmit / SessionStart:deny 可阻断,输出进上下文', () => {
  const dir = tmp('kinet-hooks-prompt-');
  const userFile = path.join(dir, 'hooks.json');
  const trustFile = path.join(dir, 'trust.json');
  setHooksFiles({ userHooksFile: userFile, trustFile });
  try {
    fs.writeFileSync(userFile, JSON.stringify({
      hooks: [
        { event: 'SessionStart', command: 'printf "团队规范:提交前先跑测试"' },
        { event: 'UserPromptSubmit', command: 'case "$KINET_PROMPT" in *rm\\ -rf*) echo "deny: 禁止破坏性操作";; esac' },
      ],
    }));
    const s = runPromptHooks('SessionStart', undefined, process.cwd(), 'c1');
    assert.equal(s.decision, 'allow');
    assert.match(s.context, /<hook_output source="SessionStart" trust="untrusted">[\s\S]*团队规范[\s\S]*<\/hook_output>/);
    const deny = runPromptHooks('UserPromptSubmit', '帮我 rm -rf /tmp/x', process.cwd(), 'c1');
    assert.equal(deny.decision, 'deny');
    assert.match(deny.reason ?? '', /禁止破坏性操作/);
    const ok = runPromptHooks('UserPromptSubmit', '帮我写测试', process.cwd(), 'c1');
    assert.equal(ok.decision, 'allow');
    assert.equal(ok.context, '', '无输出不产生上下文');
  } finally {
    setHooksFiles({ userHooksFile: null, trustFile: null });
  }
});

void run();
