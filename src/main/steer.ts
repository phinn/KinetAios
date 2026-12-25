// ── 用户打断(Steer)缓冲:运行中会话的"原地转向"通道 ──
// User-interruption (steer) buffer: lets the user redirect an in-flight turn
// without cancelling it.
//
// 链路:UI ⌘/Ctrl+Enter → IPC 'interrupt' → TaskManager.interrupt() 写这里
// → Direct 系引擎(AgentLoop 轮边界 / DirectV2 步骤边界)pull 时注入为 user 消息;
//   CLI 引擎(claudeCode/codex)无注入通道,走 kill+resume:interrupt 同时调
//   triggerKill 杀子进程,run() 外层循环在退出边界 pull → --resume 续段重发。
//
// 语义约定:
// - 不 abort、不换 turn:同一个 turn 继续流式输出,进度零丢失。
// - 注入的消息**不带 _transient**:打断是真实用户输入,应写回 directHistory,
//   后续轮次(甚至后续 turn 的 planner/Judge)都要看得到。
// - P1-2:多条打断按 FIFO 排队(不再 latest-wins 覆盖):每个循环边界取一条,
//   连发多条不会只剩最后一条。
// - pull 是"取走即清除":引擎仅在确定要消费时才 pull;终态(done/error 已发)
//   后禁止 pull,残留文本由 TaskManager 收尾 clearSteer 统一清理。
import type { ChatMsg } from '../shared/types';

export interface QueuedInput {
  id: string;
  text: string;
  at: number;
}

const steerQueues = new Map<string, QueuedInput[]>();
let qSeq = 0;
function nextQid(): string {
  return `q${Date.now().toString(36)}_${qSeq++}`;
}

/** UI → 主进程:登记一条打断文本(FIFO 追加,多条按序消费)。返回 false = 文本为空。 */
export function pushSteer(convId: string, text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  const q = steerQueues.get(convId) ?? [];
  q.push({ id: nextQid(), text: t, at: Date.now() });
  if (q.length > 50) q.splice(0, q.length - 50);
  steerQueues.set(convId, q);
  return true;
}

/** 引擎循环边界调用:取走(并清除)最早一条待注入的打断文本;无则返回 null。 */
export function pullSteer(convId: string): string | null {
  const q = steerQueues.get(convId);
  if (!q?.length) return null;
  const head = q.shift()!;
  if (!q.length) steerQueues.delete(convId);
  return head.text;
}

/** 当前待注入的打断条数/TaskManager 同步给 UI 用 */
export function listSteer(convId: string): QueuedInput[] {
  return (steerQueues.get(convId) ?? []).map((x) => ({ ...x }));
}

/** 会话删除/引擎退出时清理,防 Map 无限累积。 */
export function clearSteer(convId: string): void {
  steerQueues.delete(convId);
}

// ── P1-2:运行中输入排队(per-conversation queued inputs)──
// 运行中普通 send 不再 cancel 旧轮(丢工具进度),而是入队;回合结束(ready)后主进程按序取出、
// 自动开下一轮。每条带 id,UI 可单条撤回(dequeueInput)或全部撤回。
// 与 steer 的区别:queued input 在「轮间」按序消费(下一轮),steer 在「轮内」立即注入当前轮。
const inputQueues = new Map<string, QueuedInput[]>();

export function enqueueInput(convId: string, text: string): QueuedInput | null {
  const t = text.trim();
  if (!t) return null;
  const q = inputQueues.get(convId) ?? [];
  const item: QueuedInput = { id: nextQid(), text: t, at: Date.now() };
  q.push(item);
  if (q.length > 50) q.splice(0, q.length - 50);
  inputQueues.set(convId, q);
  return item;
}

export function listQueuedInputs(convId: string): QueuedInput[] {
  return (inputQueues.get(convId) ?? []).map((x) => ({ ...x }));
}

/** 取出最早一条排队输入(轮间消费);无则返回 null。 */
export function pullQueuedInput(convId: string): QueuedInput | null {
  const q = inputQueues.get(convId);
  if (!q?.length) return null;
  const head = q.shift()!;
  if (!q.length) inputQueues.delete(convId);
  return head;
}

/** 撤回一条(queuedId 省略 = 撤回最早一条)。返回剩余列表。 */
export function removeQueuedInput(convId: string, queuedId?: string): QueuedInput[] {
  const q = inputQueues.get(convId);
  if (!q?.length) return [];
  const idx = queuedId ? q.findIndex((x) => x.id === queuedId) : 0;
  if (idx >= 0) q.splice(idx, 1);
  if (!q.length) inputQueues.delete(convId);
  return listQueuedInputs(convId);
}

export function clearQueuedInputs(convId: string): void {
  inputQueues.delete(convId);
}

// ── Goal 修正队列:goal 循环运行中用户发的消息 ≠ 普通消息,是「方向修正」──
// Goal correction queue: messages sent while the goal loop is running are
// directional corrections, not regular turns. They are parked here and consumed
// at the next loop boundary, where they become the HIGHEST-priority instruction
// for both the Worker (dispatch prompt) and the Supervisor (verdict context).
//
// 与 steer 缓冲的区别:steer = 轮内原地注入(引擎正在跑,打断当前 turn);
// 修正队列 = 轮间注入(goal loop 每轮 dispatch 之前消费,作为下一轮的驱动)。
// P1-2:多条修正按 FIFO 排队(不再 latest-wins 丢弃前面的修正)。
const correctionQueues = new Map<string, string[]>();

/** 用户在 goal 循环运行中发消息 → 入队(FIFO)。 */
export function pushCorrection(convId: string, text: string): void {
  const t = text.trim();
  if (!t) return;
  const q = correctionQueues.get(convId) ?? [];
  q.push(t);
  if (q.length > 20) q.splice(0, q.length - 20);
  correctionQueues.set(convId, q);
}

/** goal loop 每轮 dispatch 前取走最早一条修正(取走即清除);无则返回 null。 */
export function pullCorrection(convId: string): string | null {
  const q = correctionQueues.get(convId);
  if (!q?.length) return null;
  const head = q.shift()!;
  if (!q.length) correctionQueues.delete(convId);
  return head;
}

/** 监工评估前「偷看」修正但不消费(监工和 Worker 都要看到同一条)。 */
export function peekCorrection(convId: string): string | null {
  return correctionQueues.get(convId)?.[0] ?? null;
}

/** 会话删除/cancel 时清理,防 Map 无限累积。 */
export function clearCorrection(convId: string): void {
  correctionQueues.delete(convId);
}

/**
 * 修正文本的标准包裹格式。明确优先级:用户实时修正 > 监工 requirement > 原 goal。
 * Standard wrapper for corrections. Explicit priority: live user correction
 * beats Supervisor requirement beats the original goal text.
 */
export function correctionText(text: string): string {
  return `[⚡ 用户方向修正] 用户在目标推进过程中发来实时修正,优先级最高,覆盖此前的所有指令(包括监工要求):\n${text}\n\n不要重做已完成的工作。以这条修正为准调整后续方向;若修正与原目标冲突,以修正为准。`;
}

// ── CLI 软打断的 kill 通道 ──
// Direct 系只需 pull 注入;CLI 引擎(claudeCode/codex)没有注入通道,必须真的杀掉
// 子进程,run() 的外层循环才能在边界 pull 到 steer 并 --resume 续段。
// run() 注册 kill hook(TaskManager.interrupt 触发),收尾时清理。
const killHooks = new Map<string, () => void>();

/** 引擎 run 期间注册当前子进程的终止器(closure 读 childRef,触发时取最新)。 */
export function setKillHook(convId: string, fn: () => void): void {
  killHooks.set(convId, fn);
}

/** interrupt 调用:杀掉当前 CLI 子进程。返回 false = 无注册(引擎已收尾)。 */
export function triggerKill(convId: string): boolean {
  const fn = killHooks.get(convId);
  killHooks.delete(convId);
  fn?.();
  return !!fn;
}

/** run 收尾清理(正常结束/abort/异常路径统一走这里)。 */
export function clearKillHook(convId: string): void {
  killHooks.delete(convId);
}

/**
 * 打断文本的标准包裹格式。让模型明确知道:这是用户在任务执行中插话,
 * 已完成的不要重做,按新指令调整后续动作。
 */
export function steerText(text: string): string {
  return `[⚡ 用户打断] 用户在任务执行过程中插入了新指令:\n${text}\n\n不要重做已完成的工作。评估这条指令对当前任务的影响:若需要改变方向,立即调整后续动作;若是补充信息,把它纳入后续步骤。`;
}

/**
 * 构造注入消息。包裹格式让模型明确知道:这是用户在任务执行中插话,
 * 已完成的不要重做,按新指令调整后续动作。
 */
export function steerMessage(text: string): ChatMsg {
  return {
    role: 'user',
    content: steerText(text),
  };
}
