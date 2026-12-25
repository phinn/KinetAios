// P0-5:Arena worktree 隔离。用真实临时 git 仓库验证:
// 每引擎独立 detached worktree / 主工作区不被并发改坏 / diff 统计 / 回并 / 清理 / 索引只留最近 10 场。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  startArenaRun,
  arenaRunDiff,
  arenaRunMerge,
  arenaRunCleanup,
  loadArenaRuns,
  isGitRepo,
  setWorktreeRoot,
  setArenaRunsFile,
  ARENA_RUN_CAP,
} from '../../src/main/worktree';

function g(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-wt-'));
  g(repo, ['init', '-q']);
  g(repo, ['config', 'user.email', 'test@example.com']);
  g(repo, ['config', 'user.name', 'tester']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'line1\nline2\nline3\n');
  fs.writeFileSync(path.join(repo, 'sub', 'keep.txt'), 'keep\n');
  g(repo, ['add', '.']);
  g(repo, ['commit', '-qm', 'init']);
  return repo;
}

test('非 git 仓库降级:isolated=false 且给出原因', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-nogit-'));
  assert.equal(isGitRepo(dir), false);
  const r = startArenaRun(dir, ['direct', 'codex']);
  assert.equal(r.isolated, false);
  assert.deepEqual(r.engines, {});
  assert.match(r.reason ?? '', /不是 git 仓库/);
  assert.equal(r.runId.length > 0, true);
});

test('每引擎独立 worktree:互不污染、主工作区不被改动、保留相对子目录', () => {
  const repo = makeRepo();
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-wtroot-'));
  const runsFile = path.join(wtRoot, 'arena-runs.json');
  setWorktreeRoot(wtRoot);
  setArenaRunsFile(runsFile);
  try {
    const r = startArenaRun(path.join(repo, 'sub'), ['direct', 'codex']);
    assert.equal(r.isolated, true);
    assert.equal(r.baseSha, g(repo, ['rev-parse', 'HEAD']));
    assert.equal(Object.keys(r.engines).length, 2);
    assert.ok(r.engines.direct!.cwd.endsWith(path.join('sub')), '保留源 cwd 相对子目录');
    assert.notEqual(r.engines.direct!.path, r.engines.codex!.path, '每个引擎独立 worktree');
    assert.ok(fs.existsSync(path.join(r.engines.direct!.cwd, 'keep.txt')), '子目录内容在 worktree 中存在');

    // 两个引擎各自改同一个文件 + 新增文件
    fs.writeFileSync(path.join(r.engines.direct!.path, 'src', 'a.txt'), 'direct-line1\nline2\nline3\ndirect-line4\n');
    fs.writeFileSync(path.join(r.engines.direct!.path, 'src', 'new-direct.txt'), 'hello\nworld\n');
    fs.writeFileSync(path.join(r.engines.codex!.path, 'src', 'a.txt'), 'codex\n');
    // 主工作区未被任何引擎改动
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'line1\nline2\nline3\n');
    assert.equal(fs.existsSync(path.join(repo, 'src', 'new-direct.txt')), false);

    // diff 统计:direct 改了 1 个文件(+2/-1? 实际 line1 改 + line4 增 = +2 −1) + 新文件 +2
    const d = arenaRunDiff(r.runId);
    assert.equal(d.ok, true);
    const dd = d.engines.direct!;
    assert.equal(dd.fileCount, 2);
    assert.equal(dd.added, 4);
    assert.equal(dd.deleted, 1);
    assert.deepEqual(dd.files.map((f) => f.path).sort(), ['src/a.txt', 'src/new-direct.txt']);
    const cd = d.engines.codex!;
    assert.equal(cd.fileCount, 1);
    assert.equal(cd.added, 1);
    assert.equal(cd.deleted, 3);

    // 回并 direct 到主工作区
    const merged = arenaRunMerge(r.runId, 'direct');
    assert.equal(merged.ok, true, merged.error);
    assert.equal(merged.files, 2);
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8'), 'direct-line1\nline2\nline3\ndirect-line4\n');
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'new-direct.txt'), 'utf8'), 'hello\nworld\n');

    // 清理:worktree 目录移除、索引记录删除、git worktree 列表不再包含
    const cleaned = arenaRunCleanup(r.runId);
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed.length, 2);
    assert.equal(fs.existsSync(r.engines.direct!.path), false);
    assert.equal(fs.existsSync(r.engines.codex!.path), false);
    assert.equal(loadArenaRuns().length, 0);
    assert.ok(!g(repo, ['worktree', 'list']).includes(r.engines.direct!.path));
  } finally {
    setWorktreeRoot(null);
    setArenaRunsFile(null);
  }
});

test('无改动回并是 no-op;回并到非法目标报错而非崩溃', () => {
  const repo = makeRepo();
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-wtroot2-'));
  setWorktreeRoot(wtRoot);
  setArenaRunsFile(path.join(wtRoot, 'arena-runs.json'));
  try {
    const r = startArenaRun(repo, ['direct']);
    assert.equal(r.isolated, true);
    const m = arenaRunMerge(r.runId, 'direct');
    assert.equal(m.ok, true);
    assert.equal(m.files, 0);
    const bad = arenaRunMerge('nope', 'direct');
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /找不到/);
    const badDiff = arenaRunDiff('nope');
    assert.equal(badDiff.ok, false);
    arenaRunCleanup(r.runId);
  } finally {
    setWorktreeRoot(null);
    setArenaRunsFile(null);
  }
});

test('索引只留最近 10 场,被淘汰场次的 worktree 同步清理', () => {
  const repo = makeRepo();
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-wtroot3-'));
  setWorktreeRoot(wtRoot);
  setArenaRunsFile(path.join(wtRoot, 'arena-runs.json'));
  try {
    const runs: string[] = [];
    for (let i = 0; i < ARENA_RUN_CAP + 2; i++) {
      const r = startArenaRun(repo, ['direct']);
      assert.equal(r.isolated, true);
      runs.push(r.runId);
    }
    const kept = loadArenaRuns();
    assert.equal(kept.length, ARENA_RUN_CAP);
    const keptIds = new Set(kept.map((r) => r.runId));
    // 最早两场被淘汰,目录已清
    for (const old of runs.slice(0, 2)) {
      assert.equal(keptIds.has(old), false);
      assert.equal(fs.existsSync(path.join(wtRoot, old)), false, '被淘汰的 worktree 目录应清理');
    }
    assert.equal(keptIds.has(runs[runs.length - 1]!), true, '最新一场保留');
    assert.equal(fs.existsSync(path.join(wtRoot, runs[runs.length - 1]!, 'direct')), true);
    // 收尾清理全部
    for (const id of keptIds) arenaRunCleanup(id);
    assert.equal(loadArenaRuns().length, 0);
  } finally {
    setWorktreeRoot(null);
    setArenaRunsFile(null);
  }
});

void run();
