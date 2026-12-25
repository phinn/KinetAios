// Arena 独立窗口:同一 prompt 三引擎(Direct / Claude Code / Codex)并跑,三栏并排显示。
// 复用主进程的 newConversation + send + onAgentEvent。每栏按 convId 过滤事件,本地 fold 成 status + answer。
// 新增:Diff 对比(选两引擎输出做逐行 diff)+ AI 裁判(第三个引擎评分)。
import type { KinetAPI, AgentEvent, EngineKind, ArenaStartRunResult, ArenaEngineDiff } from '../shared/types';
import { t } from '../shared/i18n';
import type { Lang } from '../shared/i18n';
import { uxToast } from './ux-toast';

declare global {
  interface Window {
    kinet: KinetAPI;
  }
}

type Col = {
  engine: EngineKind;
  id: string | null;    // null = 未起跑或引擎不可用
  status: string;       // running | done | error | '' (idle)
  answer: string;
  error: string | null;
  usd: number;
  cwd?: string;                              // 本栏实际工作目录(隔离时 = 独立 worktree)
  diff?: ArenaEngineDiff | null;             // P0-5:相对 baseSha 的改动统计
};

const ENGINES: Array<{ kind: EngineKind; label: string; icon: string }> = [
  { kind: 'direct', label: 'Direct', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><circle cx="9" cy="14" r="1.2"/><circle cx="15" cy="14" r="1.2"/><path d="M12 8V4M9 4h6"/><circle cx="12" cy="3" r="1"/></svg>' },
  { kind: 'directV2', label: 'Direct v2', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg>' },
  { kind: 'directV3', label: 'Direct v3', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>' },
  { kind: 'directV4', label: 'Direct v4', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M5 7l7-4 7 4M5 7v10l7 4 7-4V7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/></svg>' },
  { kind: 'claudeCode', label: 'Claude Code', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6L2 12l6 6M16 6l6 6-6 6"/></svg>' },
  { kind: 'codex', label: 'Codex', icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/></svg>' },
];

let lang: Lang = 'zh-CN';
let cwd = '';
const cols: Col[] = ENGINES.map((e) => ({ engine: e.kind, id: null, status: '', answer: '', error: null, usd: 0 }));
// P0-5:当前这场 Arena 的运行信息(worktree 隔离 / baseSha / 各引擎目录)
let activeRun: ArenaStartRunResult | null = null;

function renderCol(col: Col): HTMLElement {
  const meta = ENGINES.find((e) => e.kind === col.engine)!;
  const root = document.createElement('div');
  root.className = 'arena-col';
  root.dataset.engine = col.engine;
  const head = document.createElement('div');
  head.className = 'arena-col-head';
  const status = col.status === 'running' ? '· 运行中…' : col.status === 'done' ? '· 完成' : col.status === 'error' ? '· 出错' : '';
  const iso = activeRun?.isolated && activeRun.baseSha
    ? `<span class="arena-iso" title="${escapeHtml(col.cwd ?? '')}">${escapeHtml(t(lang, 'arena.isolated', { sha: activeRun.baseSha.slice(0, 7) }))}</span>`
    : '';
  head.innerHTML = `<span class="arena-col-engine">${meta.icon} ${meta.label}</span><span class="arena-col-meta"><span class="arena-col-status ${col.status}">${status}</span>${iso}</span>`;
  const body = document.createElement('div');
  body.className = 'arena-col-body';
  if (col.error) {
    body.innerHTML = `<div class="arena-err">${escapeHtml(col.error)}</div>`;
  } else if (col.answer) {
    body.innerHTML = `<pre class="arena-answer"></pre>`;
    (body.querySelector('.arena-answer') as HTMLElement).textContent = col.answer;
  } else if (col.status === 'running') {
    body.innerHTML = `<div class="arena-waiting">${t(lang, 'arena.waiting')}</div>`;
  } else {
    body.innerHTML = `<div class="arena-idle">${t(lang, 'arena.idle')}</div>`;
  }
  root.append(head, body);
  // 脚注:费用 + worktree diff 统计 + 回并按钮 / 文件清单(P0-5)
  const footBits: HTMLElement[] = [];
  if (col.usd > 0) {
    const cost = document.createElement('span');
    cost.textContent = `$${col.usd.toFixed(4)}`;
    footBits.push(cost);
  }
  if (col.diff) {
    const d = col.diff;
    const sum = document.createElement('span');
    sum.className = 'arena-diff-sum';
    sum.textContent = d.error ? `diff: ${d.error}` : t(lang, 'arena.diffSummary', { n: d.fileCount, a: d.added, d: d.deleted });
    footBits.push(sum);
    if (d.fileCount > 0) {
      const btn = document.createElement('button');
      btn.className = 'arena-merge-btn';
      btn.textContent = t(lang, 'arena.merge');
      btn.onclick = () => void mergeCol(col);
      footBits.push(btn);
      const det = document.createElement('details');
      det.className = 'arena-diff-files';
      const s2 = document.createElement('summary');
      s2.textContent = t(lang, 'arena.files', { n: d.fileCount });
      det.append(s2);
      const ul = document.createElement('ul');
      for (const f of d.files.slice(0, 50)) {
        const li = document.createElement('li');
        li.textContent = `${f.path} +${f.added} −${f.deleted}${f.binary ? ' (binary)' : ''}`;
        ul.append(li);
      }
      det.append(ul);
      footBits.push(det);
    }
  }
  if (footBits.length) {
    const foot = document.createElement('div');
    foot.className = 'arena-col-foot';
    footBits.forEach((el, i) => {
      if (i > 0) foot.append(document.createTextNode(' · '));
      foot.append(el);
    });
    root.append(foot);
  }
  return root;
}

function renderCols(): void {
  const root = document.getElementById('arena-cols')!;
  root.innerHTML = '';
  for (const col of cols) root.append(renderCol(col));
  // 如果至少两栏完成,显示 Diff 对比按钮;隔离运行时附「清理隔离」按钮
  const doneCols = cols.filter((c) => c.status === 'done' && c.answer && c.id);
  const toolbar = document.getElementById('arena-toolbar');
  if (toolbar) {
    const btns: string[] = [];
    if (doneCols.length >= 2) {
      btns.push(`<button id="arena-diff-btn" class="primary"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><path d="M3 3v18h18"/><path d="M7 14l3-3 3 3 4-4"/></svg> ${t(lang, 'arena.diff')}</button>`);
    }
    if (activeRun?.isolated) {
      btns.push(`<button id="arena-cleanup-btn" class="ghost">${escapeHtml(t(lang, 'arena.cleanup'))}</button>`);
    }
    toolbar.innerHTML = btns.join(' ');
    const diffBtn = document.getElementById('arena-diff-btn');
    if (diffBtn) diffBtn.onclick = () => void showArenaDiff(doneCols[0], doneCols[doneCols.length - 1]);
    const cleanupBtn = document.getElementById('arena-cleanup-btn');
    if (cleanupBtn) cleanupBtn.onclick = () => void cleanupRun();
  }
}

// P0-5:刷新各栏相对 baseSha 的 diff 统计(文件数 / +N −M / 文件清单)
async function refreshRunDiff(): Promise<void> {
  if (!activeRun?.isolated) return;
  try {
    const d = await window.kinet.arenaRunDiff(activeRun.runId);
    if (!d.ok) return;
    for (const col of cols) col.diff = d.engines[col.engine] ?? null;
    renderCols();
  } catch { /* 统计失败不影响答案展示 */ }
}

// P0-5:回并某栏改动到主工作区(二次确认)
async function mergeCol(col: Col): Promise<void> {
  if (!activeRun?.isolated) return;
  const label = ENGINES.find((e) => e.kind === col.engine)?.label ?? col.engine;
  if (!window.confirm(t(lang, 'arena.mergeConfirm', { engine: label }))) return;
  const r = await window.kinet.arenaRunMerge(activeRun.runId, col.engine);
  if (r.ok) {
    uxToast.info(t(lang, 'arena.mergeOk', { n: r.files }));
    await refreshRunDiff();
  } else {
    uxToast.err(t(lang, 'arena.mergeFail', { err: r.error ?? '' }));
  }
}

// P0-5:清理本场 worktree 与索引记录
async function cleanupRun(): Promise<void> {
  if (!activeRun?.isolated) return;
  if (!window.confirm(t(lang, 'arena.cleanupConfirm'))) return;
  const r = await window.kinet.arenaRunCleanup(activeRun.runId);
  if (r.ok) {
    uxToast.info(t(lang, 'arena.cleanupDone'));
    activeRun = null;
    for (const col of cols) col.diff = null;
    renderCols();
  } else {
    uxToast.err(r.error ?? 'cleanup failed');
  }
}

// Diff 对比:调主进程 computeLineDiff → 显示 colored diff
async function showArenaDiff(left: Col, right: Col): Promise<void> {
  if (left.answer === right.answer) {
    uxToast.info(t(lang, 'toast.arenaDiffEmpty'));
    return;
  }
  const r = await window.kinet.arenaDiff(left.id!, right.id!);
  if (!r.ok || !r.diff) { uxToast.err(r.error ?? 'Diff failed'); return; }
  const panel = document.getElementById('arena-diff-panel')!;
  const diffHtml = r.diff.split('\n').map((line) => {
    const e = escapeHtml(line);
    if (line.startsWith('+ ')) return `<span class="d-add">${e}</span>`;
    if (line.startsWith('- ')) return `<span class="d-del">${e}</span>`;
    return e;
  }).join('\n');
  panel.innerHTML = `
    <div class="arena-diff-head">
      <h3><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;margin-right:4px"><path d="M3 3v18h18"/><path d="M7 14l3-3 3 3 4-4"/></svg> ${escapeHtml(r.leftEngine ?? left.engine)} vs ${escapeHtml(r.rightEngine ?? right.engine)}</h3>
      <button id="arena-diff-close" class="ghost">×</button>
    </div>
    <pre class="arena-diff-body">${diffHtml}</pre>
  `;
  panel.style.display = 'block';
  document.getElementById('arena-diff-close')!.onclick = () => { panel.style.display = 'none'; };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function handleEvent(convId: string, ev: AgentEvent): void {
  const col = cols.find((c) => c.id === convId);
  if (!col) return;
  switch (ev.type) {
    case 'token':
      col.answer += ev.text;
      break;
    case 'status':
      // status 事件 text 是引擎给的细粒度状态("thinking" / "running shell" 等),不算完成
      break;
    case 'cost':
      col.usd += ev.usd;
      break;
    case 'done':
      col.status = 'done';
      break;
    case 'error':
      col.error = ev.message;
      col.status = 'error';
      break;
  }
  renderCols();
}

async function runArena(prompt: string): Promise<void> {
  if (!prompt.trim() || !cwd) return;
  const runBtn = document.getElementById('arena-run') as HTMLButtonElement;
  runBtn.disabled = true;
  for (const col of cols) {
    col.id = null;
    col.status = '';
    col.answer = '';
    col.error = null;
    col.usd = 0;
    col.cwd = undefined;
    col.diff = null;
  }
  renderCols();
  // P0-5:起跑前为每个引擎建独立 detached worktree;非 git 仓库/git 失败 → 降级共用 cwd 并提示。
  let run: ArenaStartRunResult;
  try {
    run = await window.kinet.arenaStartRun(cwd, cols.map((c) => c.engine));
  } catch (e) {
    run = { runId: '', isolated: false, engines: {}, reason: (e as Error)?.message ?? String(e) };
  }
  activeRun = run;
  if (run.isolated) uxToast.info(t(lang, 'arena.isoOn', { sha: (run.baseSha ?? '').slice(0, 7), n: Object.keys(run.engines).length }));
  else if (run.reason) uxToast.info(t(lang, 'arena.isoUnavailable', { reason: run.reason }));
  // 各引擎并行:每栏独立 newConversation + send(隔离时用各自 worktree 目录)。
  await Promise.all(
    cols.map(async (col) => {
      try {
        const isoCwd = run.isolated ? run.engines[col.engine]?.cwd : undefined;
        col.cwd = isoCwd || cwd;
        const conv = await window.kinet.newConversation(col.cwd, col.engine);
        col.id = conv.id;
        col.status = 'running';
        renderCols();
        await window.kinet.send(conv.id, prompt);
      } catch (e) {
        col.error = (e as Error)?.message ?? String(e);
        col.status = 'error';
        renderCols();
      }
    }),
  );
  runBtn.disabled = false;
  await refreshRunDiff();
}

(async () => {
  const [settings, brand] = await Promise.all([window.kinet.getSettings(), window.kinet.getBrand()]);
  lang = settings.lang;
  document.documentElement.dataset.theme = settings.theme;
  document.title = `${brand.productName} · ${t(lang, 'arena.title')}`;
  // 文案绑定
  const cwdEl = document.getElementById('arena-cwd')!;
  cwdEl.textContent = cwd || t(lang, 'arena.noCwd');
  const input = document.getElementById('arena-input') as HTMLInputElement;
  input.placeholder = t(lang, 'arena.ph');
  (document.getElementById('arena-run') as HTMLButtonElement).textContent = t(lang, 'arena.run');
  document.getElementById('arena-run')!.onclick = () => {
    if (!cwd) return;
    void runArena(input.value);
    input.value = '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      (document.getElementById('arena-run') as HTMLButtonElement).click();
    }
  });
  // 监听主进程推 cwd(已开窗口切目录)+ agent 事件(按 convId 路由到对应栏)
  window.kinet.onArenaCwd((next) => {
    cwd = next;
    cwdEl.textContent = cwd;
  });
  window.kinet.onAgentEvent((convId, ev) => handleEvent(convId, ev));
  renderCols();
})();
