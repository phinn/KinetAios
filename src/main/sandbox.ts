// P0-4:Direct shell 的 OS 级沙箱(macOS Seatbelt 先行)。
//
// 现状(sandboxCheck)只管 write_file/edit_file/computer-use 的路径字符串;shell 工具直接起子进程,
// 既没有文件系统边界也没有网络边界。这里给 shell 补上内核层边界:
//   - macOS(darwin):/usr/bin/sandbox-exec 加载 SBPL 策略。基础 deny default + 只读放行,
//     readOnly 不放行任何写入(仅 /dev/null 等设备);workspaceWrite 只放行 cwd + 临时目录,
//     网络只放行 localhost(deny network* 其余)；fullAccess 不套沙箱。
//   - Windows / 其他平台:没有 Seatbelt。一期「降级但可解释」:
//       readOnly → 只读命令白名单(非白名单直接拒绝,含重定向/删除/写入的特征失败);
//       workspaceWrite → 原样执行并在输出里标注「暂不支持内核级沙箱」;
//       fullAccess → 原样执行。
// 违规识别:输出里出现 Operation not permitted / sandbox deny(且非 0 退出)→ 结构化「沙箱拒绝」,
// 由 shell.run 通过 ctx.confirm 询问是否本次脱离沙箱重跑一次(复用现有确认桥)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { app } from 'electron';
import type { SandboxMode } from '../shared/types';
import { isReadOnlyCommand } from './shell-readonly';

export interface WrapShellOptions {
  /** 会话 id,用于 profile 文件名(userData/sandbox/<convId>.sbpl) */
  convId?: string;
  /** profile 落盘目录;默认 <userData>/sandbox */
  profileDir?: string;
  /** 覆盖平台判定(测试用) */
  platform?: NodeJS.Platform;
  /** 覆盖临时目录(测试用) */
  tmpDir?: string;
  /** 覆盖 seatbelt 可用性探测(测试用) */
  seatbelt?: boolean;
}

export interface WrappedShell {
  /** 实际交给 exec 的命令(已套沙箱时为 sandbox-exec 包装后的命令) */
  cmd: string;
  /** 是否真的套上了 OS 级沙箱 */
  wrapped: boolean;
  mode: SandboxMode;
  /** SBPL profile 文件路径(macOS 且套了沙箱时) */
  profilePath?: string;
  /** 降级说明(非 macOS/Seatbelt 不可用);工具输出头部会带上 */
  notice?: string;
  /** 非空 = 当前档位下这条命令必须直接拒绝,不要执行(Windows readOnly 降级) */
  blocked?: string;
}

// ── Seatbelt 可用性探测(进程级缓存)──
// 某些环境(已被外层沙箱/虚拟化限制)连 sandbox_apply 都会被拒(exit 71: Operation not permitted)。
// 探测失败则全部降级为无沙箱执行并给出 notice,避免所有命令都报沙箱错。
let seatbeltProbe: boolean | null = null;
export function seatbeltAvailable(): boolean {
  if (process.platform !== 'darwin') return false;
  if (seatbeltProbe !== null) return seatbeltProbe;
  try {
    const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
      timeout: 3000,
      stdio: 'ignore',
    });
    seatbeltProbe = r.status === 0;
  } catch {
    seatbeltProbe = false;
  }
  return seatbeltProbe;
}

/** 测试用:重置探测缓存 */
export function resetSeatbeltProbe(): void {
  seatbeltProbe = null;
}

// ── SBPL 生成 ──
function sbplString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function canonical(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * 生成 Seatbelt profile(SBPL 文本)。
 * 基础:deny default + 允许进程执行/系统只读查询/读取文件/设备空写。
 * workspaceWrite:额外放行 cwd + 临时目录写入 + localhost 网络;readOnly 不放行任何持久写入。
 */
export function buildSeatbeltProfile(mode: SandboxMode, cwd: string, opts: { tmpDir?: string } = {}): string {
  const lines: string[] = ['(version 1)', '(deny default)'];
  lines.push('(allow process*)');
  lines.push('(allow sysctl-read)');
  lines.push('(allow mach-lookup)');
  lines.push('(allow file-read*)');
  lines.push('(allow signal (target self))');
  // 设备:stdout/stderr/null/zero/tty 在任何档位都要可写,否则连输出都出不来
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (literal "/dev/zero") (literal "/dev/dtracehelper"))',
  );
  if (mode === 'workspaceWrite') {
    const dirs = new Set<string>();
    if (cwd) {
      dirs.add(cwd);
      dirs.add(canonical(cwd));
    }
    const tmp = opts.tmpDir || os.tmpdir();
    if (tmp) {
      dirs.add(tmp);
      dirs.add(canonical(tmp));
    }
    dirs.add('/tmp');
    dirs.add('/private/tmp');
    dirs.add('/var/folders');
    dirs.add('/private/var/folders');
    const writeRules = [...dirs].filter(Boolean).map((d) => `(subpath ${sbplString(d)})`).join(' ');
    lines.push(`(allow file-write* ${writeRules})`);
    // 网络默认 deny,只放行 localhost(dev server / 本地调试)
    lines.push('(allow network-bind (local ip "localhost:*"))');
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
  }
  return lines.join('\n') + '\n';
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function profileDirOf(opts: WrapShellOptions): string {
  if (opts.profileDir) return opts.profileDir;
  try {
    return path.join(app.getPath('userData'), 'sandbox');
  } catch {
    return path.join(os.tmpdir(), 'kinet-sandbox');
  }
}

function writeProfile(profile: string, opts: WrapShellOptions): string {
  const dir = profileDirOf(opts);
  fs.mkdirSync(dir, { recursive: true });
  const safe = (opts.convId || 'global').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
  const file = path.join(dir, `${safe}.sbpl`);
  fs.writeFileSync(file, profile, 'utf8');
  return file;
}

/** 当前档位下是否真的启用了 OS 级沙箱(供 shell.run 决定要不要做违规重试判断) */
export function sandboxActive(mode: SandboxMode, platform: NodeJS.Platform = process.platform): boolean {
  if (mode === 'fullAccess') return false;
  if (platform !== 'darwin') return false;
  return seatbeltAvailable();
}

/**
 * 按沙箱档位包装命令。
 * - macOS 且 Seatbelt 可用:写 profile(便于排障)并用 /usr/bin/sandbox-exec -f 执行;
 * - 非 macOS / Seatbelt 不可用:降级(Win readOnly 走只读命令白名单,其余标注 notice)。
 */
export function wrapShell(command: string, cwd: string, mode: SandboxMode, opts: WrapShellOptions = {}): WrappedShell {
  if (mode === 'fullAccess') return { cmd: command, wrapped: false, mode };
  const platform = opts.platform ?? process.platform;
  if (platform === 'darwin') {
    const available = opts.seatbelt ?? seatbeltAvailable();
    if (!available) {
      return {
        cmd: command,
        wrapped: false,
        mode,
        notice: 'Seatbelt 沙箱当前不可用,本条已降级为无沙箱执行。',
      };
    }
    try {
      const profile = buildSeatbeltProfile(mode, cwd, { tmpDir: opts.tmpDir });
      const profilePath = writeProfile(profile, opts);
      const wrapped = `/usr/bin/sandbox-exec -f ${shQuote(profilePath)} /bin/sh -c ${shQuote(command)}`;
      return { cmd: wrapped, wrapped: true, mode, profilePath };
    } catch (e) {
      return {
        cmd: command,
        wrapped: false,
        mode,
        notice: `Seatbelt 策略准备失败(${(e as Error)?.message ?? e}),本条已降级为无沙箱执行。`,
      };
    }
  }
  // ── 非 macOS:降级但可解释 ──
  if (mode === 'readOnly') {
    if (!isReadOnlyCommand(command)) {
      return {
        cmd: command,
        wrapped: false,
        mode,
        blocked:
          '🚫 沙箱拒绝(只读模式 · ' + platform + ' 降级):当前平台没有 Seatbelt 内核沙箱,只读档只允许只读命令白名单(ls/cat/grep/git status 等);含写入/重定向/删除/替换的命令一律拒绝。请改用 read_file/grep 等只读工具,或在设置中切换到「工作区写入」。',
      };
    }
    return {
      cmd: command,
      wrapped: false,
      mode,
      notice: '当前平台暂不支持内核级沙箱:只读档按只读命令白名单放行。',
    };
  }
  // workspaceWrite 降级
  return {
    cmd: command,
    wrapped: false,
    mode,
    notice: '当前平台(Windows/Linux)暂不支持内核级文件/网络沙箱:本条按普通方式执行,写入边界仅由文件工具层检查约束。',
  };
}

// ── 违规识别 ──
// seatbelt 拒绝特征:Operation not permitted(内核 EPERM)或 sandbox 相关 deny 文本。
const VIOLATION_RE = /Operation not permitted|Sandbox:\s*.*\bdeny\b|sandbox[^\n]*denied/i;

/**
 * 输出是否像「被沙箱拒绝」:必须是非 0 退出(或带失败标记)且命中拒绝特征。
 * 注意:普通权限错误也可能打 Operation not permitted —— 只在套了沙箱时由调用方使用。
 */
export function isSandboxViolation(output: string): boolean {
  if (!output) return false;
  if (!VIOLATION_RE.test(output)) return false;
  if (/\[exit 0\]/.test(output) && !/\[exit (?!0\])\d+\]/.test(output)) return false;
  return /\[exit (?!0\])\d+\]/.test(output) || /\[exit (?!0\])\d+\b/.test(output);
}

/** sandbox-exec 本身没能应用策略(外层已受限/被禁用),应自动降级重跑而不是报工具失败 */
export function isSeatbeltSetupFailure(output: string): boolean {
  return /sandbox_apply:\s*Operation not permitted|sandbox-exec:.*(?:sandbox_apply|failed to apply|Operation not permitted)/i.test(output);
}

/** 把沙箱拒绝输出整理成结构化说明(证据行 + 下一步),替代原始 stderr 直接回给模型 */
export function formatSandboxDenial(output: string, mode: SandboxMode): string {
  const evidence = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && VIOLATION_RE.test(l))
    .slice(0, 4);
  const scope = mode === 'readOnly' ? '只读' : '工作区';
  return (
    `🚫 沙箱拒绝(sandbox=${mode}):命令试图越过${scope}边界(写工作区外文件或访问非 localhost 网络),已被系统沙箱在内核层拦下。\n` +
    (evidence.length ? `证据:\n${evidence.map((l) => `  ${l}`).join('\n')}\n` : '') +
    `这次调用没有执行完。可以改走工作区内的路径或文件工具重试;如需保留原命令,只能在确认弹窗中允许本次脱离沙箱重跑一次。`
  );
}

/** 清理 profile 目录(会话结束/测试用);失败无所谓 */
export function clearSandboxProfiles(dir: string): void {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.sbpl')) fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {
    /* ignore */
  }
}
