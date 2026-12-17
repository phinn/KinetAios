// 桌面宠物回归:穿透/拖动链路的纯函数契约。
// 背景(2026-12-08 实测):旧版靠 80ms 轮询切穿透,macOS forward 模式只转发 mousemove 不转发
// mousedown,用户按下先于切换 → down 穿到下层窗口 → 拖不动。修法:渲染层 mousemove 实时驱动
// pet-hover 关穿透,dragEnd 用 computeTick 的 inside 决定是否恢复穿透。这里锁住 inside 判定
// 与状态映射,防止回退。
// Desktop pet regression: pure contracts behind the click-through / drag path.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, test, run } from './harness';
import { computeTick, petStateFromEvent, petStateAfterConvs, pickActiveConv, PET_W, PET_H } from '../../src/main/pet';
import { convTitle } from '../../src/shared/types';

const bounds = { x: 1000, y: 600, width: PET_W, height: PET_H };

// 宠物投喂/截图的目标 = updatedAt 最大的会话(与渲染层 getActiveConvId 的回退语义一致)。
// Feeding/screenshot targets the conversation with the latest updatedAt.
test('pickActiveConv: 取 updatedAt 最大的会话;空表 → null;无 updatedAt 的排最后', () => {
  assert.equal(pickActiveConv([]), null);
  assert.equal(pickActiveConv([{ id: 'a' }, { id: 'b', updatedAt: 5 }, { id: 'c', updatedAt: 9 }]), 'c');
  assert.equal(pickActiveConv([{ id: 'a' }, { id: 'b' }]), 'a');
});

test('computeTick: 光标在头中心(W/2, H·0.42)→ inside=true 且零偏移', () => {
  const r = computeTick(bounds, { x: 1000 + PET_W / 2, y: 600 + PET_H * 0.42 });
  assert.equal(r.inside, true);
  assert.equal(r.hx, 0);
  assert.equal(r.hy, 0);
});

test('computeTick: 头中心在窗口 42% 高度(与 SVG 头部对齐),几何中心 hy 为正', () => {
  // 光标在几何中心(比头中心低)→ hy > 0(眼睛向下看)。改 SVG 头部位置时此值必须同步。
  const r = computeTick(bounds, { x: 1000 + PET_W / 2, y: 600 + PET_H / 2 });
  assert.ok(r.hy > 0.1 && r.hy < 0.2, `hy=${r.hy}`);
});

test('computeTick: 光标贴边(含边界)→ inside=true', () => {
  assert.equal(computeTick(bounds, { x: 1000, y: 600 }).inside, true);
  assert.equal(computeTick(bounds, { x: 1000 + PET_W, y: 600 + PET_H }).inside, true);
});

test('computeTick: 光标出界 1px → inside=false(dragEnd 据此恢复穿透)', () => {
  assert.equal(computeTick(bounds, { x: 999, y: 600 + 50 }).inside, false);
  assert.equal(computeTick(bounds, { x: 1000 + PET_W + 1, y: 600 + 50 }).inside, false);
  assert.equal(computeTick(bounds, { x: 1000 + 50, y: 599 }).inside, false);
});

test('computeTick: 窗口外的偏移按半宽/半高归一化,可超过 1(头看向远处)', () => {
  // 光标 x 距头中心 2.5W → / (W/2) = 5;与头中心同高 → hy=0。
  const r = computeTick(bounds, { x: 1000 + PET_W * 3, y: 600 + PET_H * 0.42 });
  assert.equal(r.hx, 5);
  assert.equal(r.hy, 0);
  assert.equal(r.inside, false);
});

test('petStateFromEvent: token/status→thinking, tool→working, done→done, error→error', () => {
  assert.equal(petStateFromEvent({ type: 'token' }), 'thinking');
  assert.equal(petStateFromEvent({ type: 'status' }), 'thinking');
  assert.equal(petStateFromEvent({ type: 'tool_start' }), 'working');
  assert.equal(petStateFromEvent({ type: 'tool' }), 'working');
  assert.equal(petStateFromEvent({ type: 'done' }), 'done');
  assert.equal(petStateFromEvent({ type: 'error' }), 'error'); // 曾被错映射成 done
});

// handoff(2026-12-17 实测):deep 任务交给后台 Job 时引擎发 done + handoff:true,
// 但活还没干完(后台还在跑)。此时映射成 done 会让用户以为收工,实际还在烧钱。
// A handoff done means work continues in the background — never show 'done'.
test('petStateFromEvent: done + handoff=true → 保持 working(后台 Job 还在跑)', () => {
  assert.equal(petStateFromEvent({ type: 'done', handoff: true }), 'working');
  assert.equal(petStateFromEvent({ type: 'done', handoff: false }), 'done');
});

test('petStateFromEvent: 未知事件保持当前状态', () => {
  assert.equal(petStateFromEvent({ type: 'cost' }), 'idle');
  assert.equal(petStateFromEvent({ type: 'sessionStarted' }), 'idle');
});

// handoff 收尾契约(2026-12-17 实测):后台 Job 回贴必须
//  ① 收尾【全部】pending 交接轮(并发 deep job 下会有多个;修前 find 只摘一条)
//  ② 把 conv.status 复位 ready(修前从不复位 → 宠物角标恒为 1、侧栏一直呼吸)
//  ③ 复位必须在历史合并判断之前(否则卡住的会话永远合并不进 job 历史)
// Source-shape contract for the handoff settle path in appendJobResult.
test('appendJobResult: 收尾全部 handoff + 复位 status + 复位先于历史合并', () => {
  const tm = readFileSync(join(process.cwd(), 'src/main/TaskManager.ts'), 'utf8');
  const start = tm.indexOf('appendJobResult(convId');
  assert.ok(start > 0, '找不到 appendJobResult');
  const body = tm.slice(start, start + 3000);
  assert.ok(!/\.find\(\(x\) => x\.handoffPending\)/.test(body), '不得用 find 只摘一条 handoff');
  assert.ok(/for \(const x of conv\.turns\)[\s\S]{0,200}handoffPending/.test(body), '应遍历全部 turn 收尾');
  assert.ok(/!this\.aborts\.has\(conv\.id\) && conv\.status === 'running'/.test(body), '应复位 conv.status=ready');
  // 顺序:status 复位必须出现在 directHistory 合并判断之前
  const iStatus = body.indexOf("conv.status = 'ready'");
  const iMerge = body.indexOf("conv.status !== 'running'");
  assert.ok(iStatus > 0 && iMerge > 0, '两处都应存在');
  assert.ok(iStatus < iMerge, 'status 复位必须先于历史合并判断');
});
// 桥的形状契约:主进程发对象 → 渲染层必须按对象读。
// 2026-12-09 实测:主进程发 { on: false },渲染层当裸 boolean 用 → {} 恒 truthy →
// 没有确认挂起也一直冒「待确认」,更早一版直接把对象塞进文案成了「[object Object]」。
// 渲染层的 kinetPet 声明是手写的(不像 KinetAPI 有 shared/types 单一真源),tsc 对照不到
// preload,只能在这里锁住两边源码。
// Bridge shape contract: main sends objects, so the renderer must read them as objects.
test('pet-confirm / pet-badge: 主进程发 { on } / { running },渲染层按 .on / .running 读', () => {
  const main = readFileSync(join(process.cwd(), 'src/main/pet.ts'), 'utf8');
  const renderer = readFileSync(join(process.cwd(), 'src/renderer/pet.ts'), 'utf8');
  assert.ok(/sendPet\('pet-confirm', \{ on \}\)/.test(main), 'main 应发 { on }');
  assert.ok(/sendPet\('pet-badge', \{ running: /.test(main), 'main 应发 { running }');
  assert.ok(/onConfirm\(\(p\) => \{ confirmPending = p\.on === true/.test(renderer), '渲染层应读 p.on === true');
  assert.ok(/onBadge\(\(p\) => setBadge\(p\.running\)\)/.test(renderer), '渲染层应读 p.running');
  // 当裸值用 = 回归。Using the payload as a bare value is the regression.
  assert.ok(!/onConfirm\(\((pending|on|p)\) => \{ confirmPending = \1;/.test(renderer), '不得把对象当 boolean');
});

// 会话标题兜底(2026-12-09 实测):loadConversations 是 head 模式,turns 为空,右键菜单全部「(未命名)」。
// Display title must fall back to firstPrompt when turns are not hydrated (head mode).
test('convTitle: head 模式 turns 为空时走 firstPrompt;customTitle 优先;超长截断', () => {
  const base = { customTitle: null, firstPrompt: '帮我把这个 xlsx 按月汇总', turns: [] as { prompt: string }[] };
  assert.equal(convTitle(base), '帮我把这个 xlsx 按月汇总');
  assert.equal(convTitle({ ...base, customTitle: '财务汇总' }), '财务汇总');
  assert.equal(convTitle({ ...base, firstPrompt: undefined }), ''); // 三者皆空 → 空,不抛
  assert.equal(convTitle({ ...base, firstPrompt: undefined, turns: [{ prompt: '已加载的首轮' }] }), '已加载的首轮');
  assert.equal(convTitle({ ...base, firstPrompt: 'x'.repeat(60) }, 10).length, 10);
});

// 停止后宠物仍在转(2026-12-09 实测):cancel 不发 done 事件,宠物只吃事件流 → 永远忙。
// 真源是会话表:running 归零 + 挂着忙态 → 拉回 idle。
test('petStateAfterConvs: 全部会话停止且宠物挂着忙态 → idle;有会话在跑保持忙;done/error/idle 不动', () => {
  assert.equal(petStateAfterConvs('working', 0), 'idle');
  assert.equal(petStateAfterConvs('thinking', 0), 'idle');
  assert.equal(petStateAfterConvs('working', 1), 'working'); // 还有别的会话在跑
  assert.equal(petStateAfterConvs('done', 0), 'done');       // done/error 由 3s 自动回 idle,不抢
  assert.equal(petStateAfterConvs('error', 0), 'error');
  assert.equal(petStateAfterConvs('idle', 0), 'idle');
});

run();
