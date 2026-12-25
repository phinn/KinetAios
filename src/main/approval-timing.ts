// P1-1:审批等待计时(审批等多久)。
// confirm() 弹窗展示时记 t0,人工回应/超时时把等待毫秒记到会话上;
// TaskManager 在 turn 结束时 drain 出来交给 OTLP 作为 span 维度(kinetaios.approval.wait_ms)。
// 只保留内存最近 200 条,不落库(OTLP 导出是可选遥测,不应拖累确认路径)。
const waits = new Map<string, number[]>();
const MAX_PER_CONV = 200;

export function recordApprovalWait(convId: string | undefined, ms: number): void {
  if (!convId || !Number.isFinite(ms) || ms < 0) return;
  let arr = waits.get(convId);
  if (!arr) { arr = []; waits.set(convId, arr); }
  arr.push(Math.round(ms));
  if (arr.length > MAX_PER_CONV) arr.splice(0, arr.length - MAX_PER_CONV);
}

export function drainApprovalWaits(convId: string | undefined): { count: number; totalMs: number; maxMs: number } {
  if (!convId) return { count: 0, totalMs: 0, maxMs: 0 };
  const arr = waits.get(convId) ?? [];
  waits.delete(convId);
  let totalMs = 0;
  let maxMs = 0;
  for (const ms of arr) { totalMs += ms; if (ms > maxMs) maxMs = ms; }
  return { count: arr.length, totalMs, maxMs };
}
