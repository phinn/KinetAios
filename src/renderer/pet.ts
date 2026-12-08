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
root.addEventListener('mousemove', () => window.kinetPet?.hover(true));
root.addEventListener('mouseleave', () => {
  if (!dragging) window.kinetPet?.hover(false);
});

// ── 拖动 / Drag ──
// 按下 → 通知主进程开始拖(主进程按光标位移移动窗口);松开 → 结束。
// Pointer down → tell main to start dragging (main moves the window by cursor delta); up → end.
let dragging = false;
root.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  dragging = true;
  root.classList.add('dragging');
  window.kinetPet?.dragStart();
  root.setPointerCapture(e.pointerId);
});
const endDrag = (): void => {
  if (!dragging) return;
  dragging = false;
  root.classList.remove('dragging');
  window.kinetPet?.dragEnd();
};
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);

// ── 主进程消息 / Messages from main ───────────────────────────────
// 宠物窗加载与主窗同一份 preload(sandbox + contextIsolation),只多暴露一个 kinetPet。
declare global {
  interface Window {
    kinetPet?: {
      onEyes(cb: (p: { x: number; y: number }) => void): void;
      onState(cb: (s: PetState) => void): void;
      hover(inside: boolean): void;
      dragStart(): void;
      dragEnd(): void;
      open(): void;
    };
  }
}
if (window.kinetPet) {
  window.kinetPet.onEyes((p) => setEyes(p.x, p.y));
  window.kinetPet.onState((s) => setState(s));
} else {
  // 没有 preload(纯 file:// 场景):退化成只做呼吸/眨眼,不跟随鼠标。
  console.warn('[pet] preload missing: eye tracking disabled');
}

// 双击宠物 → 切换主窗(可见→收起,否则→还原)。Double-click toggles the dashboard.
root.addEventListener('dblclick', () => {
  window.kinetPet?.open();
});
