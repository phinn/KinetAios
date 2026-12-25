// P0-4:Direct shell 的 OS 级沙箱(macOS Seatbelt 先行;其他平台降级)。
// 重点:readOnly/workspaceWrite 的 SBPL 边界、Windows 降级的只读白名单、
// 违规识别/结构化说明,以及真实 shellExec 接线(Seatbelt 可用时实测越界写入被拒)。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildSeatbeltProfile,
  wrapShell,
  sandboxActive,
  isSandboxViolation,
  isSeatbeltSetupFailure,
  formatSandboxDenial,
  seatbeltAvailable,
} from '../../src/main/sandbox';
import { shellExec } from '../../src/main/tools';

test('SBPL:readOnly 禁写禁网;workspaceWrite 只放行 cwd/临时目录与 localhost', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-sbpl-'));
  const ro = buildSeatbeltProfile('readOnly', cwd);
  assert.match(ro, /\(version 1\)/);
  assert.match(ro, /\(deny default\)/);
  assert.match(ro, /\(allow file-read\*\)/);
  assert.ok(!ro.includes('(subpath'), 'readOnly 不应放行任何目录写入');
  assert.ok(!ro.includes('network-bind') && !ro.includes('network-outbound'), 'readOnly 不放行网络');
  assert.match(ro, /\(allow file-write\* \(literal "\/dev\/null"\)/);

  const ww = buildSeatbeltProfile('workspaceWrite', cwd);
  assert.ok(ww.includes(`(subpath "${cwd}")`) || ww.includes(`(subpath "${fs.realpathSync(cwd)}")`), 'workspaceWrite 放行 cwd 写入');
  assert.match(ww, /\(subpath "\/private\/tmp"\)/);
  assert.match(ww, /network-outbound \(remote ip "localhost:\*"\)/);
  assert.ok(!ww.includes('"0.0.0.0"') && !ww.includes('(remote ip "*")'), '网络只放行 localhost,其余默认拒绝');
});

test('wrapShell:fullAccess 不套沙箱;macOS Seatbelt 可用时包装并落盘 profile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-sb-'));
  const full = wrapShell('rm -rf /tmp/x', dir, 'fullAccess', { profileDir: dir });
  assert.equal(full.wrapped, false);
  assert.equal(full.cmd, 'rm -rf /tmp/x');
  assert.equal(full.notice, undefined);
  assert.equal(full.blocked, undefined);

  const w = wrapShell('echo hi', dir, 'workspaceWrite', { platform: 'darwin', seatbelt: true, profileDir: dir, convId: 'conv/a b' });
  assert.equal(w.wrapped, true);
  assert.ok(w.cmd.startsWith('/usr/bin/sandbox-exec -f '), w.cmd);
  assert.ok(w.cmd.endsWith(`/bin/sh -c 'echo hi'`), w.cmd);
  assert.ok(w.profilePath && fs.existsSync(w.profilePath), 'profile 落盘便于排障');
  assert.equal(path.basename(w.profilePath!), 'conv_a_b.sbpl', 'convId 中的斜杠/空格已清洗');
  assert.match(fs.readFileSync(w.profilePath!, 'utf8'), /\(deny default\)/);

  const degraded = wrapShell('echo hi', dir, 'workspaceWrite', { platform: 'darwin', seatbelt: false, profileDir: dir });
  assert.equal(degraded.wrapped, false);
  assert.equal(degraded.cmd, 'echo hi');
  assert.match(degraded.notice ?? '', /Seatbelt.*不可用/);
});

test('wrapShell:Windows/Linux 降级 —— readOnly 只放行只读命令白名单,其余档位标注说明', () => {
  const dir = os.tmpdir();
  for (const platform of ['win32', 'linux'] as const) {
    const blockedDel = wrapShell('rm -rf build', dir, 'readOnly', { platform });
    assert.equal(blockedDel.wrapped, false);
    assert.match(blockedDel.blocked ?? '', /沙箱拒绝\(只读模式/);
    const blockedRedir = wrapShell('echo hi > a.txt', dir, 'readOnly', { platform });
    assert.ok((blockedRedir.blocked ?? '').length > 0, '重定向写入被拒');
    const blockedChain = wrapShell('ls && rm -rf build', dir, 'readOnly', { platform });
    assert.ok((blockedChain.blocked ?? '').length > 0, '白名单命令追加写操作被拒');

    const ok = wrapShell('git status -s', dir, 'readOnly', { platform });
    assert.equal(ok.blocked, undefined);
    assert.equal(ok.wrapped, false);
    assert.match(ok.notice ?? '', /只读命令白名单/);

    const ww = wrapShell('npm run build', dir, 'workspaceWrite', { platform });
    assert.equal(ww.blocked, undefined);
    assert.equal(ww.wrapped, false);
    assert.match(ww.notice ?? '', /暂不支持内核级/);

    const full = wrapShell('npm run build', dir, 'fullAccess', { platform });
    assert.equal(full.notice, undefined);
  }
});

test('sandboxActive:仅 macOS 且非 fullAccess 且 Seatbelt 可用时为真', () => {
  assert.equal(sandboxActive('fullAccess', 'darwin'), false);
  assert.equal(sandboxActive('workspaceWrite', 'win32'), false);
  assert.equal(sandboxActive('readOnly', 'win32'), false);
  assert.equal(sandboxActive('workspaceWrite', 'darwin'), seatbeltAvailable());
});

test('违规识别:非 0 退出 + Operation not permitted 才算沙箱拒绝;setup 失败单独识别', () => {
  assert.equal(isSandboxViolation('[exit 1] touch: /Users/x/out.txt: Operation not permitted\n\n[exit 1]\n'), true);
  assert.equal(isSandboxViolation('Operation not permitted\n[exit 0]\n'), false, 'exit 0 不算违规');
  assert.equal(isSandboxViolation('[exit 1] bash: foo: command not found\n[exit 1]\n'), false);
  assert.equal(isSandboxViolation('[exit 1] Sandbox: bash(123) deny(1) file-write-create /tmp/x\n[exit 1]\n'), true);
  assert.equal(isSandboxViolation(''), false);

  assert.equal(isSeatbeltSetupFailure('sandbox-exec: sandbox_apply: Operation not permitted\n[exit 71]\n'), true);
  assert.equal(isSeatbeltSetupFailure('[exit 1] ls: Operation not permitted\n[exit 1]\n'), false);

  const msg = formatSandboxDenial('[exit 1] touch: /Users/x/out.txt: Operation not permitted\n[exit 1]\n', 'readOnly');
  assert.match(msg, /沙箱拒绝\(sandbox=readOnly\)/);
  assert.match(msg, /Operation not permitted/);
  assert.match(msg, /只读/);
});

test('shellExec 接线:沙箱可用时越界写入被拒且不产生文件;不可用时降级仍可执行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-sb-live-'));
  const cwd = path.join(root, 'ws');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const outsideFile = path.join(outside, 'pwn.txt');

  if (!seatbeltAvailable()) {
    // 当前环境(外层受限)无法应用 Seatbelt:验证降级路径不破坏普通命令,且带 notice。
    const out = await shellExec('echo ok-degraded', cwd, 10_000, undefined, { sandbox: 'readOnly', convId: 'live', profileDir: root });
    assert.match(out, /ok-degraded/);
    assert.match(out, /\[sandbox\] Seatbelt 沙箱当前不可用/);
    return;
  }

  // 越界写:readOnly 与 workspaceWrite 都必须被 Seatbelt 拒绝,且文件不被创建
  for (const mode of ['readOnly', 'workspaceWrite'] as const) {
    fs.rmSync(outsideFile, { force: true });
    const out = await shellExec(`echo pwn > '${outsideFile}'`, cwd, 10_000, undefined, { sandbox: mode, convId: 'live', profileDir: root });
    assert.equal(fs.existsSync(outsideFile), false, `${mode}: 工作区外写入必须被拒且不产生文件`);
    assert.equal(isSandboxViolation(out), true, `${mode}: 输出应识别为沙箱拒绝,实际:${out}`);
    assert.match(formatSandboxDenial(out, mode), /沙箱拒绝/);
  }
  // 工作区内写入:workspaceWrite 允许
  const inside = path.join(cwd, 'ok.txt');
  const okOut = await shellExec(`echo ok > '${inside}'`, cwd, 10_000, undefined, { sandbox: 'workspaceWrite', convId: 'live', profileDir: root });
  assert.equal(fs.existsSync(inside), true, 'workspaceWrite 应允许 cwd 内写入');
  assert.match(okOut, /\[exit 0\]/);
  // 工作区内写入:readOnly 拒绝
  const roInside = path.join(cwd, 'ro.txt');
  const roOut = await shellExec(`echo no > '${roInside}'`, cwd, 10_000, undefined, { sandbox: 'readOnly', convId: 'live', profileDir: root });
  assert.equal(fs.existsSync(roInside), false, 'readOnly 不允许 cwd 内写入');
  assert.equal(isSandboxViolation(roOut), true);
  // fullAccess 不套沙箱:越界写成功
  const fullOut = await shellExec(`echo yes > '${outsideFile}'`, cwd, 10_000, undefined, { sandbox: 'fullAccess', convId: 'live', profileDir: root });
  assert.equal(fs.existsSync(outsideFile), true, 'fullAccess 不套沙箱');
  assert.match(fullOut, /\[exit 0\]/);
});

void run();
