// 桌面宠物渲染层 / Desktop pet renderer.
// 通过 contextBridge 暴露的 window.kinetPet(见 preload.ts)与主进程通信:
//   ← pet-eyes  { x, y }  头中心相对光标的归一化偏移(-1..1)
//   ← pet-state PetState   idle | thinking | working | done | error
//   → dragStart / dragEnd 拖动信号;open 双击切换主窗显隐
export {}; // 本文件无其它 import/export,显式声明为 module 让下方 declare global 生效
//
// Talks to main through the contextBridge-exposed window.kinetPet (see preload.ts):
//   ← pet-eyes  { x, y }  normalized cursor offset from the head center (-1..1)
//   ← pet-state PetState   idle | thinking | working | done | error
//   → dragStart / dragEnd drag signal; open = double-click to show the dashboard
type PetState = 'idle' | 'thinking' | 'working' | 'done' | 'error';

const root = document.getElementById('pet')!;

// ── SVG 小机器人(品牌形象:渐变 + Kinet 蓝)/ Brand robot built from SVG layers ──
// 坐标系 180×190,头中心 (90, 78),脖子枢轴同位置;身体底部在 y=186。
// 分层:float(整体浮动) > body(呼吸) > head(转头) > eyes(瞳孔)。
const SVG = `
<svg id="pet-svg" viewBox="0 0 180 190" width="180" height="190" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="petBody" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5ac8fa"/>
      <stop offset="1" stop-color="#0a84ff"/>
    </linearGradient>
    <linearGradient id="petHead" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="1" stop-color="#dbe7f5"/>
    </linearGradient>
    <radialGradient id="petGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0" stop-color="#5ac8fa" stop-opacity=".55"/>
      <stop offset="1" stop-color="#5ac8fa" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g class="pet-float">
    <!-- 地面阴影 / Ground shadow -->
    <ellipse cx="90" cy="184" rx="44" ry="6" fill="rgba(0,0,0,.22)"/>
    <!-- 身体 / Body -->
    <g class="pet-body">
      <rect x="52" y="108" width="76" height="70" rx="22" fill="url(#petBody)"/>
      <!-- 胸口 K 标 / Chest badge -->
      <circle cx="90" cy="142" r="13" fill="rgba(255,255,255,.92)"/>
      <text x="90" y="147" text-anchor="middle" font-family="Inter,Segoe UI,PingFang SC,sans-serif" font-weight="700" font-size="14" fill="#0a84ff">K</text>
      <!-- 手臂 / Arms -->
      <rect x="38" y="118" width="14" height="38" rx="7" fill="url(#petBody)" opacity=".9"/>
      <rect x="128" y="118" width="14" height="38" rx="7" fill="url(#petBody)" opacity=".9"/>
    </g>
    <!-- 头(可转动)/ Head (rotates toward the cursor) -->
    <g class="pet-head">
      <!-- 头顶天线 / Antenna -->
      <rect x="88" y="22" width="4" height="16" rx="2" fill="#0a84ff"/>
      <circle cx="90" cy="20" r="6" fill="#5ac8fa"/>
      <!-- 头壳 / Head shell -->
      <rect x="42" y="36" width="96" height="84" rx="28" fill="url(#petHead)" stroke="#0a84ff" stroke-width="3"/>
      <!-- 面罩 / Face plate -->
      <rect x="54" y="52" width="72" height="52" rx="16" fill="#0b1a2b"/>
      <!-- 眼睛(瞳孔可偏移)/ Eyes (pupils shift) -->
      <g class="pet-eyes">
        <ellipse cx="76" cy="78" rx="11" ry="13" fill="#5ac8fa"/>
        <ellipse cx="104" cy="78" rx="11" ry="13" fill="#5ac8fa"/>
        <circle class="pet-pupil" cx="76" cy="78" r="6" fill="#0b1a2b"/>
        <circle class="pet-pupil" cx="104" cy="78" r="6" fill="#0b1a2b"/>
        <!-- 眼皮(眨眼)/ Eyelids (blink) -->
        <ellipse class="pet-eyelid" cx="76" cy="78" rx="11" ry="13" fill="#0b1a2b"/>
        <ellipse class="pet-eyelid" cx="104" cy="78" rx="11" ry="13" fill="#0b1a2b"/>
      </g>
      <!-- 嘴 / Mouth -->
      <path class="pet-mouth" d="M82 96 Q90 102 98 96" stroke="#5ac8fa" stroke-width="3" fill="none" stroke-linecap="round"/>
      <!-- 头顶状态指示(默认隐藏;thinking 转圈 / done 对勾 / error 感叹号)/ Status gear -->
      <g class="pet-gear" opacity="0">
        <circle cx="140" cy="40" r="13" fill="#0a84ff"/>
        <text class="pet-gear-text" x="140" y="45" text-anchor="middle" font-size="15" font-weight="700" fill="#fff">…</text>
      </g>
    </g>
  </g>
</svg>`;
root.innerHTML = SVG;

const head = root.querySelector<SVGGElement>('.pet-head')!;
const pupils = root.querySelectorAll<SVGCircleElement>('.pet-pupil')!;
const gearText = root.querySelector<SVGTextElement>('.pet-gear-text')!;
const svg = root.querySelector<SVGSVGElement>('#pet-svg')!;

// ── 眼睛/头部跟随 / Eye & head tracking ─────────────────────────────
// 主进程只在光标进入宠物矩形时推 pet-eyes(穿透模式下渲染层收不到 mousemove);
// 离开后保持最后朝向(像真的在"目送"),下次进入再更新。
let cur = { x: 0, y: 0 };

function setEyes(x: number, y: number): void {
  cur = { x, y };
  // 头:小幅旋转(±8°)+ 朝光标平移(±3px),视觉上就是"转头看向鼠标"。
  // Head: rotate up to ±8° and translate up to ±3px toward the cursor.
  const rot = Math.max(-8, Math.min(8, x * 8));
  head.style.transform = `translate(${(x * 3).toFixed(1)}px, ${(y * 3).toFixed(1)}px) rotate(${rot.toFixed(1)}deg)`;
  // 瞳孔:在眼眶内偏移(±4px 横 / ±3px 纵)。
  // Pupils: shift inside the sockets (±4px horizontal, ±3px vertical).
  const px = Math.max(-4, Math.min(4, x * 4));
  const py = Math.max(-3, Math.min(3, y * 3));
  pupils.forEach((p) => { p.style.transform = `translate(${px}px, ${py}px)`; });
}

// ── 覆盖层:气泡 / 运行角标 / 迷你列表 / 投喂高亮 ──────────────────────
// 宠物窗只有 180×190,文字类 UI 用 DOM 覆盖在 SVG 上(不要塞进 SVG)。
// Overlays (bubbles / badge / mini list / drop highlight) are DOM on top of the SVG.
type ConvRow = { id: string; customTitle?: string; status: string; updatedAt?: number; turns?: { prompt: string }[] };

// 渲染层独立 locale(与主窗 renderer 同策略):按 navigator.language 选四语之一,与 src/shared/i18n.ts 的 pet.* 键对齐。
// Renderer-side locale (same policy as the dashboard renderer); mirrors the pet.* keys in i18n.ts.
// 初始按系统 locale 猜,主进程推 pet-lang 后以设置为准(用户切语言宠物跟着变)。
// Guess from the OS locale first; main's pet-lang push is authoritative.
function langKey(lang: string): string {
  const l = (lang || 'en').toLowerCase();
  if (l.startsWith('zh')) return /tw|hk|mo|hant/.test(l) ? 'zh-TW' : 'zh-CN';
  if (l.startsWith('ja')) return 'ja';
  return 'en';
}
let LANG = langKey(navigator.language);
type MsgKey = 'confirm' | 'clipboard' | 'drop';
const MSG_TABLE: Record<string, Record<MsgKey, string>> = {
  'zh-CN': { confirm: '待确认 · 点此处理', clipboard: '发给 Agent', drop: '松手发给 Agent' },
  'zh-TW': { confirm: '待確認 · 點此處理', clipboard: '發給 Agent', drop: '放開發給 Agent' },
  ja: { confirm: '確認待ち · クリックで対応', clipboard: 'Agent に送る', drop: 'ドロップで Agent に送る' },
  en: { confirm: 'Awaiting approval · click', clipboard: 'Send to Agent', drop: 'Drop to send to Agent' },
};
const MSG_EN = MSG_TABLE.en;
let MSG = MSG_TABLE[LANG] ?? MSG_EN;
function applyLang(lang: string): void {
  LANG = langKey(lang);
  MSG = MSG_TABLE[LANG] ?? MSG_EN;
  renderBubble();
  dropEl.textContent = MSG.drop;
}
const ui = document.createElement('div');
ui.id = 'pet-ui';
ui.innerHTML = `
  <div id="pet-badge" hidden></div>
  <div id="pet-bubble" hidden><span id="pet-bubble-text"></span></div>
  <div id="pet-drop" hidden></div>`;
document.body.appendChild(ui);
const badgeEl = ui.querySelector<HTMLElement>('#pet-badge')!;
const bubbleEl = ui.querySelector<HTMLElement>('#pet-bubble')!;
const bubbleText = ui.querySelector<HTMLElement>('#pet-bubble-text')!;
const dropEl = ui.querySelector<HTMLElement>('#pet-drop')!;

// 气泡:confirm(待确认,黄)/ clipboard(有新内容,蓝)。同一时间只显示优先级高的。
// Bubble: confirm (amber) / clipboard (blue); the higher-priority one wins.
let confirmPending = false;
let clipboardPending: { preview: string } | null = null;
function renderBubble(): void {
  if (confirmPending) {
    bubbleEl.className = 'is-confirm';
    bubbleText.textContent = MSG.confirm;
    bubbleEl.hidden = false;
  } else if (clipboardPending) {
    bubbleEl.className = 'is-clipboard';
    bubbleText.textContent = `${MSG.clipboard}: ${clipboardPending.preview}`;
    bubbleEl.hidden = false;
  } else {
    bubbleEl.hidden = true;
  }
  svg.classList.toggle('pet-confirm', confirmPending);
}
// 气泡点击:待确认 → 跳主窗;剪贴板 → 发给 Agent。
bubbleEl.addEventListener('click', (e) => {
  e.stopPropagation();
  if (confirmPending) { window.kinetPet?.open(); return; }
  if (clipboardPending) void window.kinetPet?.feedClipboard();
});

// 运行中角标:≥1 显示数字,0 隐藏。Running badge: count or hidden.
function setBadge(running: number): void {
  badgeEl.textContent = running > 9 ? '9+' : String(running);
  badgeEl.hidden = running <= 0;
}

// ── 状态表情 / State expressions ───────────────────────────────────
const STATE_ICON: Record<PetState, string> = { idle: '', thinking: '…', working: '⚙', done: '✓', error: '!' };
function setState(st: PetState): void {
  svg.classList.remove('pet-idle', 'pet-thinking', 'pet-working', 'pet-done', 'pet-error');
  svg.classList.add(`pet-${st}`);
  gearText.textContent = STATE_ICON[st];
  svg.classList.toggle('pet-show-gear', st !== 'idle');
  if (st === 'done' || st === 'error') {
    // done/error 3s 后回 idle(主进程不额外发 idle,渲染层自己收尾)。
    setTimeout(() => setState('idle'), 3000);
  }
}

// ── 眨眼 / Blink ───────────────────────────────────────────────────
function scheduleBlink(): void {
  const delay = 3000 + Math.random() * 4000;
  setTimeout(() => {
    svg.classList.add('pet-blink');
    setTimeout(() => svg.classList.remove('pet-blink'), 140);
    scheduleBlink();
  }, delay);
}
scheduleBlink();

// ── 悬停 → 穿透切换 / Hover → click-through toggle ──
// 窗口默认鼠标穿透(不挡桌面),但 forward 模式下 mousemove 仍能到这里。所以用 mousemove
// 判定「光标在身形上」并通知主进程关穿透——必须在用户按下之前完成,否则 mousedown 会穿到
// 下层窗口,拖动永远触发不了。
// The window is click-through by default, yet mousemove still reaches us (forward mode). Use it
// to tell main when the cursor is over the body, so click-through is OFF before the user presses —
// otherwise mousedown lands on the window below and the drag never starts.
// 挂在 document 上而不是 #pet:气泡/角标在 #pet-ui(body 下、#pet 之外),鼠标直接进气泡
// 不经过 #pet;只听 #pet 就不会关穿透,气泡点击会穿到下层窗口(「待确认点了没反应」)。
// Listen on document, not #pet: the bubble/badge live in #pet-ui (outside #pet), so entering
// them never crosses #pet — click-through would stay on and the click would fall through.
// 判定按「光标下有可见元素」(#pet-svg 或气泡),窗口四角/头顶的透明区不挡桌面。
// "Over something visible" = the SVG body or the bubble; the transparent corners don't block.
function overVisible(x: number, y: number): boolean {
  const el = document.elementFromPoint(x, y);
  if (!el) return false;
  return el.id === 'pet-bubble' || !!el.closest('#pet-svg, #pet-bubble');
}
document.addEventListener('mousemove', (e) => window.kinetPet?.hover(overVisible(e.clientX, e.clientY)));
document.addEventListener('mouseleave', () => {
  if (!dragging) window.kinetPet?.hover(false);
});

// ── 拖动 / 单击 / 双击 / Drag · click · double-click ──
// 按下 → 通知主进程开始拖(主进程按光标位移移动窗口);松开 → 结束。
// 位移 < 4px 的松开算「单击」(弹原生菜单:最近会话/新会话/截图/隐藏);双击(切换主窗)
// 优先,单击延迟 280ms 让位。菜单用原生 Menu 而不是 DOM:窗口只有 180px 宽,装不下列表。
// Pointer down → tell main to start dragging; up → end. A release within 4px of the press is a
// click (native menu: recent / new / screenshot / hide); double-click (toggle dashboard) wins —
// the single click is delayed 280ms to yield to it. Native Menu instead of DOM: the window is
// only 180px wide and cannot host a list.
let dragging = false;
let pressXY: { x: number; y: number } | null = null;
let clickTimer: number | null = null;
let ignoreClickUntil = 0;
root.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  dragging = true;
  pressXY = { x: e.clientX, y: e.clientY };
  root.classList.add('dragging');
  window.kinetPet?.dragStart();
  root.setPointerCapture(e.pointerId);
});
const endDrag = (e: PointerEvent): void => {
  if (!dragging) return;
  dragging = false;
  root.classList.remove('dragging');
  window.kinetPet?.dragEnd();
  const moved = pressXY ? Math.hypot(e.clientX - pressXY.x, e.clientY - pressXY.y) : 99;
  pressXY = null;
  if (moved < 4 && Date.now() >= ignoreClickUntil) {
    if (clickTimer) clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => { clickTimer = null; window.kinetPet?.menu(); }, 280);
  }
};
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);
// 双击:取消挂起的单击,切主窗。Double-click: cancel the pending single click, toggle dashboard.
root.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
  ignoreClickUntil = Date.now() + 350;
  window.kinetPet?.open();
});

// ── 拖拽投喂 / Drop to feed ──
// 拖文件到宠物身上 → 高亮 → 松手发路径给最近会话。Drag files over the pet → highlight → send paths.
let dragDepth = 0;
root.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; dropEl.hidden = false; });
root.addEventListener('dragover', (e) => e.preventDefault());
root.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; dropEl.hidden = true; } });
root.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropEl.hidden = true;
  // Electron 给 File 挂了非标准的 .path(sandbox 下可用)。Electron adds a non-standard .path on File.
  const files = Array.from(e.dataTransfer?.files ?? []).map((f) => (f as File & { path?: string }).path).filter((p): p is string => !!p);
  if (files.length) void window.kinetPet?.feed(files);
});

// 右键 → 与单击同一个原生菜单。菜单是模态的,收起时会吞掉 pointerup,所以弹出前先
// 把本地拖动态收干净(主进程侧在菜单关闭时也会强制 endDrag)。
// Right-click → the same native menu. The menu is modal and swallows the pointerup on
// dismiss, so clear local drag state before popping (main also force-ends on close).
root.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  // 只收拖动态、不触发单击(否则菜单会弹两次)。
  // Clear drag state only — never arm the click timer (it would pop the menu twice).
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
  if (dragging) {
    dragging = false;
    root.classList.remove('dragging');
    window.kinetPet?.dragEnd();
  }
  window.kinetPet?.menu();
});

// ── 主进程消息 / Messages from main ───────────────────────────────
// 宠物窗加载与主窗同一份 preload(sandbox + contextIsolation),只多暴露一个 kinetPet。
declare global {
  interface Window {
    kinetPet?: {
      onEyes(cb: (p: { x: number; y: number }) => void): void;
      onLang(cb: (lang: string) => void): void;
      onState(cb: (s: PetState) => void): void;
      // 形状必须与 preload.ts 的 kinetPet 一致:tsc 只能对照这里的声明,写错就抓不到。
      // Must mirror preload.ts: tsc only sees this declaration, not the real bridge.
      onBadge(cb: (p: { running: number }) => void): void;
      onConfirm(cb: (p: { on: boolean }) => void): void;
      onClipboard(cb: (p: { has: boolean; preview?: string }) => void): void;
      hover(inside: boolean): void;
      dragStart(): void;
      dragEnd(): void;
      open(): void;
      menu(): void;
      feed(files: string[]): Promise<void>;
      feedClipboard(): Promise<void>;
    };
  }
}
if (window.kinetPet) {
  window.kinetPet.onEyes((p) => setEyes(p.x, p.y));
  window.kinetPet.onLang((lang) => applyLang(lang));
  window.kinetPet.onState((s) => setState(s));
  window.kinetPet.onBadge((p) => setBadge(p.running));
  // preload 透传的是 { on } 对象,不是裸 boolean:当 boolean 用时 {} 恒为 truthy,
  // 没有确认挂起也会冒「待确认」(2026-12-09 实测)。
  // The payload is { on }, not a bare boolean: an object is always truthy.
  window.kinetPet.onConfirm((p) => { confirmPending = p.on === true; renderBubble(); });
  window.kinetPet.onClipboard((p) => {
    clipboardPending = p.has && p.preview ? { preview: p.preview } : null;
    renderBubble();
  });
} else {
  // 没有 preload(纯 file:// 场景):退化成只做呼吸/眨眼,不跟随鼠标。
  console.warn('[pet] preload missing: eye tracking disabled');
}

// 投喂高亮文案。Drop-hint text.
dropEl.textContent = MSG.drop;
