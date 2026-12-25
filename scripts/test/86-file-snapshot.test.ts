// P2-2:文件搜索快照 + 模糊匹配(per-cwd 快照 / mtime 失效 / 模糊兜底 / 相关度+最近修改截断)。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getFileSnapshot,
  invalidateFileSnapshot,
  peekFileSnapshot,
  walkFiles,
  fuzzyScore,
  fuzzyFindFiles,
  rankGlobMatches,
  globFiles,
} from '../../src/main/file-snapshot';

function mkTree(files: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-fsnap-'));
  for (const rel of files) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `// ${rel}\n`);
  }
  return root;
}

const relsOf = (root: string, files: string[]): string[] =>
  files.map((f) => path.relative(root, f).split(path.sep).join('/'));

test('快照:缓存命中 → root mtime 失效 / TTL(maxAge) 失效 / 手动失效 / 跳过 node_modules', async () => {
  invalidateFileSnapshot();
  const root = mkTree(['src/a.ts', 'src/b.ts', 'node_modules/x.js', '.git/y', 'dist/z.js']);
  try {
    const files = await getFileSnapshot(root);
    assert.deepEqual(relsOf(root, files).sort(), ['src/a.ts', 'src/b.ts'], '排除 node_modules/.git/dist');
    assert.ok(peekFileSnapshot(root), '已建快照');

    // 缓存命中:子目录新增文件,root mtime 不变 + TTL 内 → 仍是旧快照(不重扫)
    fs.writeFileSync(path.join(root, 'src/c.ts'), 'c');
    const cached = await getFileSnapshot(root);
    assert.ok(!relsOf(root, cached).includes('src/c.ts'), 'TTL 内命中缓存(不重扫嵌套目录)');

    // TTL 到期(maxAge=0 强制过期)→ 重建看到新文件
    const afterTtl = await getFileSnapshot(root, { maxAgeMs: 0 });
    assert.ok(relsOf(root, afterTtl).includes('src/c.ts'), 'TTL 失效后重建');

    // root 目录 mtime 变化 → 失效(根级新增文件)
    fs.writeFileSync(path.join(root, 'root-new.ts'), 'r');
    const bumped = new Date(Date.now() + 5000);
    fs.utimesSync(root, bumped, bumped); // 确定性地推进 root mtime(规避同毫秒粒度)
    const afterRoot = await getFileSnapshot(root);
    assert.ok(relsOf(root, afterRoot).includes('root-new.ts'), 'root mtime 变化 → 重建');

    // 手动失效(watcher / 写工具落盘调用)
    fs.writeFileSync(path.join(root, 'src/d.ts'), 'd');
    invalidateFileSnapshot(root);
    assert.equal(peekFileSnapshot(root), null, 'invalidate 后快照清空');
    const afterInv = await getFileSnapshot(root);
    assert.ok(relsOf(root, afterInv).includes('src/d.ts'));

    // 小 limit 构建后,更大 limit 请求 → 自动扩容重建
    invalidateFileSnapshot();
    const small = await getFileSnapshot(root, { limit: 2 });
    assert.equal(small.length, 2);
    const big = await getFileSnapshot(root, { limit: 100 });
    assert.ok(big.length > 2, 'limit 不足时重建扩容');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

test('walkFiles:目录优先 BFS(浅层文件先收),收满 limit 不提前断子目录', async () => {
  const root = mkTree(['a.ts', 'b.ts', 'c.ts', 'sub/d.ts', 'sub/e.ts']);
  try {
    const files = await walkFiles(root, 100);
    const rels = relsOf(root, files);
    assert.ok(rels.includes('sub/d.ts') && rels.includes('sub/e.ts'));
    // 浅层排前:所有根级文件都在 sub/* 之前
    const firstDeep = rels.findIndex((r) => r.startsWith('sub/'));
    const lastRoot = rels.map((r, i) => (r.startsWith('sub/') ? -1 : i)).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(lastRoot < firstDeep, '根级文件先于子目录文件');
    const limited = await walkFiles(root, 2);
    assert.equal(limited.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fuzzyScore:子串命中 > 子序列;不匹配返回 null;多 token 全部需命中', () => {
  const exact = fuzzyScore('auth', 'src/authService.ts');
  assert.ok(exact != null && exact > 0);
  assert.equal(fuzzyScore('auth', 'docs/readme.md'), null);
  const subseq = fuzzyScore('autsvc', 'src/authService.ts');
  assert.ok(subseq != null, '子序列模糊命中');
  assert.ok(exact! > subseq!, '连续子串得分高于子序列');
  assert.ok(fuzzyScore('auth service', 'src/authService.ts') != null, '多 token 命中');
  assert.equal(fuzzyScore('auth zzz', 'src/authService.ts'), null, '任一 token 未命中 → null');
  assert.ok(fuzzyScore('AuthService', 'src/authservice.ts') != null, '大小写不敏感');
});

test('fuzzyFindFiles:按相关度排序,同分时最近修改优先', () => {
  const rels = ['src/authService.ts', 'lib/auth_service.py', 'docs/readme.md', 'src/main.ts'];
  const now = 1_700_000_000_000;
  const mtimes = new Map<string, number>([
    ['lib/auth_service.py', now - 1000],           // 刚刚修改
    ['src/authService.ts', now - 20 * 86_400_000], // 20 天前
  ]);
  const hits = fuzzyFindFiles(rels, 'auth', { limit: 10, mtimes, now });
  assert.equal(hits.length, 2, '只命中含 auth 的两个文件');
  assert.ok(!hits.includes('docs/readme.md'));
  assert.equal(hits[0], 'lib/auth_service.py', '相关度接近时最近修改优先');
  // 限制条数
  assert.equal(fuzzyFindFiles(rels, 'auth', { limit: 1, mtimes, now }).length, 1);
  // 文件名开头匹配加分:查 "main" 命中 src/main.ts 且排第一
  const m = fuzzyFindFiles(rels, 'main', { now });
  assert.equal(m[0], 'src/main.ts');
});

test('rankGlobMatches:相关度 + 最近修改 + 浅路径排序,按 limit 截断', () => {
  const rels = ['src/old.ts', 'src/new.ts', 'test/a.test.ts', 'top.ts'];
  const now = 1_700_000_000_000;
  // 同分时靠 mtime:src/new.ts 最近修改 → 排在 src/old.ts 前
  const mtimes = new Map<string, number>([
    ['src/new.ts', now - 60_000],
    ['src/old.ts', now - 10 * 86_400_000],
  ]);
  const r1 = rankGlobMatches(rels, '**/*.ts', { limit: 1, now }); // 不看 mtime:同分比浅路径
  assert.equal(r1.length, 1);
  assert.equal(r1[0], 'top.ts', '同为 .ts 命中时浅路径优先');
  // 文件名精准命中 token:test 文件名 test/a.test.ts 应在仅比深度时靠前
  const r2 = rankGlobMatches(['src/deep/x.ts', 'test/a.test.ts'], '**/*.test.ts', { limit: 1, now });
  assert.equal(r2[0], 'test/a.test.ts', 'test token 命中越深也优于无关路径');
  // 最近修改优先(同分候选:src/old.ts vs src/new.ts)
  const r3 = rankGlobMatches(['src/old.ts', 'src/new.ts'], 'src/*.ts', { limit: 1, mtimes, now });
  assert.equal(r3[0], 'src/new.ts', '同分时最近修改优先');
});

test('globFiles:精确走快照 / 无通配符无命中走模糊兜底 / 超 200 按相关度+最近修改截断并报总数', async () => {
  invalidateFileSnapshot();
  const root = mkTree([
    'a.ts', 'b.ts', 'src/main.ts', 'src/authService.ts', 'src/utils/helper.ts', 'docs/readme.md',
  ]);
  try {
    // 精确 glob(单段 *)
    const exact = await globFiles(root, 'src/*.ts');
    assert.equal(exact.fuzzy, false);
    assert.equal(exact.truncated, false);
    assert.deepEqual(exact.matched.sort(), ['src/authService.ts', 'src/main.ts']);
    assert.equal(exact.total, 2);

    // 无通配符 + 精确无命中 → 模糊兜底(不再直接「无匹配」)
    const fuzzy = await globFiles(root, 'authservice');
    assert.equal(fuzzy.fuzzy, true);
    assert.equal(fuzzy.matched[0], 'src/authService.ts', '模糊命中真实文件');
    assert.ok(fuzzy.matched.length === 1);
    // 带通配符无命中不模糊(避免 ** 之类的噪声结果)
    const none = await globFiles(root, '**/zzz*.ts');
    assert.equal(none.matched.length, 0);
    assert.equal(none.fuzzy, false);

    // 超限截断:many/f00..f11.ts,limit=5 → 报总数 + 最近修改的文件被保留
    fs.mkdirSync(path.join(root, 'many'), { recursive: true });
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, `many/f${String(i).padStart(2, '0')}.ts`), 'x');
    const newest = path.join(root, 'many/f11.ts');
    const future = new Date(Date.now() + 10000);
    fs.utimesSync(newest, future, future);
    invalidateFileSnapshot(root);
    const cut = await globFiles(root, 'many/*.ts', { limit: 5 });
    assert.equal(cut.truncated, true);
    assert.equal(cut.total, 12, '报告截断前总数');
    assert.equal(cut.matched.length, 5);
    assert.ok(cut.matched.includes('many/f11.ts'), '最近修改的文件在截断后仍保留');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    invalidateFileSnapshot();
  }
});

void run();
