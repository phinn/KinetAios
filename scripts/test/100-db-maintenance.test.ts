// OPT-13: 数据库体积治理 —— 新库增量回收模式、体检、启动增量回收、手动压缩、孤儿清理。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-dbmaint-'));
process.env.HOME = tmpHome;

import * as store from '../../src/main/store';

store.initStore();

const conv = (id: string) => ({
  id, engine: 'direct', model: '', cwd: '/tmp',
  createdAt: Date.now(), updatedAt: Date.now(), customTitle: null,
  directHistory: [], engineSessionId: null, turns: [], turnsLoaded: false,
  status: 'ready', statusNote: null, cost: 0, tokens: 0, tokensIn: 0, tokensOut: 0,
});

test('新建库自动开启增量回收:autoVacuum=2 + WAL + 体检字段完整', () => {
  const h = store.storeHealth();
  assert.equal(h.autoVacuum, 2, '新库应为 INCREMENTAL(2)');
  assert.equal(h.journalMode.toLowerCase(), 'wal');
  assert.ok(h.pageSize >= 512);
  assert.ok(h.pageCount > 0);
  assert.ok(h.sizeBytes > 0);
  assert.equal(h.reclaimableBytes, h.freelistPages * h.pageSize);
  assert.ok(Array.isArray(h.warnings));
  assert.ok(h.tables.some((t) => t.name === 'conversations'), '体检应含各表行数');
});

test('删数据后空闲页可被增量回收:compactStore(incremental) 让 freelist 下降', () => {
  store.saveConversation(conv('c-db1') as never);
  // 写一批大事件撑出可回收页
  const big = 'x'.repeat(4000);
  for (let i = 0; i < 240; i++) {
    store.appendEvent('c-db1', 't1', { type: 'tool/call', name: 'shell', args: '{}', result: big });
  }
  const before = store.storeHealth();
  assert.ok(before.freelistPages === 0 || before.freelistPages >= 0);
  store.deleteConversation('c-db1');
  const h1 = store.storeHealth();
  assert.ok(h1.freelistPages > 0, `删会话后应有空闲页,实际 ${h1.freelistPages}`);

  const r = store.compactStore();
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'incremental');
  const h2 = store.storeHealth();
  assert.ok(h2.freelistPages < h1.freelistPages, `增量回收后 freelist 应下降: ${h1.freelistPages} → ${h2.freelistPages}`);
  assert.ok(r.reclaimedBytes >= 0);
  assert.ok(r.afterBytes <= r.beforeBytes + 4096);
});

test('incrementalVacuumOnBoot:只回收有限页数,无空闲页时返回 0', () => {
  store.saveConversation(conv('c-db2') as never);
  const big = 'y'.repeat(4000);
  for (let i = 0; i < 200; i++) store.appendEvent('c-db2', 't1', { type: 'assistant/message', text: big });
  store.deleteConversation('c-db2');
  const free0 = store.storeHealth().freelistPages;
  assert.ok(free0 > 0);
  const n = store.incrementalVacuumOnBoot(5);
  assert.equal(n, 5, '最多回收 5 页');
  const free1 = store.storeHealth().freelistPages;
  assert.equal(free0 - free1, 5);
  // 全部回收完后再调 → 0
  store.incrementalVacuumOnBoot(100000);
  assert.equal(store.incrementalVacuumOnBoot(10), 0);
});

test('cleanupOrphans:删掉已不存在会话的残留行,幂等且保留正常会话', () => {
  store.saveConversation(conv('c-keep') as never);
  store.appendEvent('c-keep', 't1', { type: 'user/message', text: 'keep me' });
  // 孤儿:conv_id 不在 conversations 表
  store.appendEvent('ghost-conv', 't9', { type: 'user/message', text: 'orphan 1' });
  store.appendEvent('ghost-conv', 't9', { type: 'tool/call', name: 'shell', args: '{}', result: 'orphan 2' });
  const r1 = store.cleanupOrphans();
  assert.ok((r1.tables.conv_events ?? 0) >= 2, `应清掉孤儿事件,实际 ${JSON.stringify(r1.tables)}`);
  const r2 = store.cleanupOrphans();
  assert.equal(r2.total, 0, '第二次清理应为 0(幂等)');
  // 正常会话的数据没被误删
  const rows = store.loadEvents('c-keep');
  assert.ok(rows.some((e) => e.type === 'user/message'), '正常会话事件保留');
});

test('compactStore(full):VACUUM 成功且模式保持增量', () => {
  const r = store.compactStore({ full: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.mode, 'full');
  assert.equal(store.storeHealth().autoVacuum, 2);
});

void run();
