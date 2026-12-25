// P1-2:运行中多条输入排队。steer 缓冲从 latest-wins 升级为 FIFO;新增 per-conv 排队输入
// (运行中 send 入队、轮间消费、可单条撤回);goal 修正队列同样 FIFO 不丢前面的修正。
import { assert, test, run } from './harness';
import {
  pushSteer, pullSteer, listSteer, clearSteer,
  enqueueInput, listQueuedInputs, pullQueuedInput, removeQueuedInput, clearQueuedInputs,
  pushCorrection, pullCorrection, peekCorrection, clearCorrection,
} from '../../src/main/steer';

test('steer:FIFO 追加而非覆盖,连发多条按序消费,取完即清', () => {
  clearSteer('c1');
  assert.equal(pushSteer('c1', 'first'), true);
  assert.equal(pushSteer('c1', 'second'), true);
  assert.equal(pushSteer('c1', '   '), false, '空白文本不入队');
  assert.deepEqual(listSteer('c1').map((x) => x.text), ['first', 'second'], '两条都保留');
  assert.equal(pullSteer('c1'), 'first');
  assert.equal(pullSteer('c1'), 'second');
  assert.equal(pullSteer('c1'), null);
  assert.equal(listSteer('c1').length, 0);

  pushSteer('c1', 'x');
  clearSteer('c1');
  assert.equal(pullSteer('c1'), null, 'clearSteer 清空');
});

test('steer:会话之间互不影响;超上限只保留最近 50 条', () => {
  clearSteer('a'); clearSteer('b');
  pushSteer('a', 'a1');
  pushSteer('b', 'b1');
  assert.equal(pullSteer('b'), 'b1');
  assert.equal(pullSteer('a'), 'a1');
  for (let i = 0; i < 60; i++) pushSteer('a', `m${i}`);
  const list = listSteer('a');
  assert.equal(list.length, 50);
  assert.equal(list[0]!.text, 'm10', '最旧的被淘汰');
  assert.equal(list[49]!.text, 'm59');
  clearSteer('a');
});

test('排队输入:enqueue 带 id 保留顺序;轮间按序取出;可单条撤回或撤回最早一条', () => {
  clearQueuedInputs('c2');
  assert.equal(enqueueInput('c2', '  '), null, '空白不入队');
  const a = enqueueInput('c2', 'add tests')!;
  const b = enqueueInput('c2', 'then refactor')!;
  const c = enqueueInput('c2', 'then docs')!;
  assert.ok(a.id && b.id && c.id && a.id !== b.id, '每条有唯一 id');
  assert.deepEqual(listQueuedInputs('c2').map((x) => x.text), ['add tests', 'then refactor', 'then docs']);

  // 撤回中间一条(b)
  const remain = removeQueuedInput('c2', b.id);
  assert.deepEqual(remain.map((x) => x.text), ['add tests', 'then docs']);

  // 轮间消费:先入先出
  assert.equal(pullQueuedInput('c2')?.text, 'add tests');
  assert.equal(pullQueuedInput('c2')?.text, 'then docs');
  assert.equal(pullQueuedInput('c2'), null, '取完返回 null');

  // 不传 queuedId = 撤回最早一条
  enqueueInput('c2', 'x');
  enqueueInput('c2', 'y');
  assert.deepEqual(removeQueuedInput('c2').map((x) => x.text), ['y']);
  // 不存在的 id 不误删
  assert.deepEqual(removeQueuedInput('c2', 'nope').map((x) => x.text), ['y']);
  clearQueuedInputs('c2');
  assert.equal(listQueuedInputs('c2').length, 0);
});

test('排队输入:多会话隔离 + 上限 50 条', () => {
  clearQueuedInputs('m1'); clearQueuedInputs('m2');
  enqueueInput('m1', 'one');
  enqueueInput('m2', 'two');
  assert.equal(listQueuedInputs('m1')[0]!.text, 'one');
  assert.equal(listQueuedInputs('m2')[0]!.text, 'two');
  for (let i = 0; i < 60; i++) enqueueInput('m1', `q${i}`);
  const q = listQueuedInputs('m1');
  assert.equal(q.length, 50);
  assert.equal(q[0]!.text, 'q10');
  assert.equal(q[49]!.text, 'q59');
  clearQueuedInputs('m1'); clearQueuedInputs('m2');
});

test('goal 修正队列:FIFO 不丢中间修正;peek 不消费', () => {
  clearCorrection('g1');
  pushCorrection('g1', '往左一点');
  pushCorrection('g1', '再快一点');
  assert.equal(peekCorrection('g1'), '往左一点', 'peek 只看最早一条');
  assert.equal(peekCorrection('g1'), '往左一点', 'peek 不消费');
  assert.equal(pullCorrection('g1'), '往左一点');
  assert.equal(peekCorrection('g1'), '再快一点');
  assert.equal(pullCorrection('g1'), '再快一点');
  assert.equal(pullCorrection('g1'), null);
  assert.equal(peekCorrection('g1'), null);
  clearCorrection('g1');
});

void run();
