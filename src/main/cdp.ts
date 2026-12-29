// ── CDP (Chrome DevTools Protocol) client + agent-owned Chrome instance ──
// 方案 A:给 agent 一个专属 Chrome 实例(profile 独立),DOM 级操作零鼠标零键盘零前台,
// 与用户物理隔离 —— 用户看 B 站,agent 在自己的后台窗口里操作它自己的网页。
// 自写 raw WebSocket 客户端(ws 已在 dependencies),不引入 Playwright/Puppeteer。
// Plan A: a dedicated Chrome instance (isolated profile) driven at the DOM level via CDP —
// no mouse, no keyboard, no focus. The user keeps the screen; the agent works its own pages
// in the background. Hand-rolled CDP over `ws` (already a dependency); no Playwright.
//
// 生命周期:首个 browser_* 工具调用时惰性拉起 Chrome(独立 user-data-dir),进程随 app 退出清理。
// Launch is lazy (first browser_* call); the child process is killed on app quit.

import { spawn, ChildProcess, execFileSync } from 'node:child_process';
import * as path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import http from 'node:http';
import WebSocket from 'ws';

// ── Chrome 进程管理 ── Chrome process management ──

let chromeProc: ChildProcess | null = null;
let chromePort = 0;
let chromePid: number | null = null; // macOS open 拉起的 Chrome 不是子进程,记 PID 供退出清理
let chromeStarting: Promise<string> | null = null; // 并发去重:同时多个工具调用只拉起一次

function chromeBinCandidates(): string[] {
  if (process.platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
  }
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const lf = process.env['LOCALAPPDATA'] ?? '';
    return [
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(lf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'];
}

// agent 专属 profile:与用户日常 Chrome 完全隔离(登录态独立、无扩展、无历史)。
function agentProfileDir(): string {
  // Electron userData 下的子目录,随 app 卸载走
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron');
    if (app?.getPath) return path.join(app.getPath('userData'), 'agent-chrome-profile');
  } catch { /* fallthrough */ }
  return path.join(os.tmpdir(), 'kinetaios-agent-chrome');
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function httpGetJson(url: string, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error(`CDP HTTP 响应非 JSON: ${(e as Error).message}`)); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

/**
 * 探活一个 CDP 端口(/json/version 可达 = DevTools 端点在监听)。
 */
async function cdpAlive(port: number, timeoutMs = 1500): Promise<boolean> {
  try {
    await httpGetJson(`http://127.0.0.1:${port}/json/version`, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * 找回「已经活着但本进程不认识的」agent Chrome 端口。
 *
 * 1229 根修(真实事故):app 重启后内存里的 chromeProc/chromePid 全丢,
 * 但上一次拉起的 agent Chrome 进程还活着(实测 PID 65846 跑了 8 天,端口 63663)。
 * 于是 ensureAgentChrome 直接去【重新拉起】一个同 profile 的 Chrome →
 * Chrome 发现 profile 被 SingletonLock 占用 → 新实例【秒退】→
 * 报 "Chrome 启动后立即退出(端口被占用或 profile 损坏)" → 所有 browser_* 工具全废。
 *
 * 根因是"进程存活 ≠ 本进程记得它"。认领顺序按【profile 归属】从严到宽:
 *   ① ps 里 --user-data-dir 命中 agent profile 的 Chrome → 取它的端口(最准)
 *   ② DevToolsActivePort 文件(Chrome 写在 --user-data-dir 根目录)
 *   ③ 兜底:扫本机所有 LISTEN 端口,认任何 Chrome DevTools 端点
 * ①②③ 都要 /json/version 探活通过才认领。
 */
async function adoptExistingAgentChrome(): Promise<number | null> {
  const profile = agentProfileDir();

  // ① ps 找同 profile 的 Chrome 进程 → 它的 --remote-debugging-port
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
    for (const line of out.split('\n')) {
      if (!line.includes('remote-debugging-port')) continue;
      if (!line.includes(profile)) continue;
      const m = line.match(/--remote-debugging-port=(\d+)/);
      if (m && await cdpAlive(Number(m[1]))) return Number(m[1]);
    }
  } catch { /* ps 不可用 → 走 ② */ }

  // ② DevToolsActivePort(Chrome 写在 --user-data-dir 根目录;
  //    app 的 user-data-dir 就是 agent profile 目录本身)
  for (const dap of [
    path.join(profile, 'DevToolsActivePort'),
    path.join(path.dirname(profile), 'DevToolsActivePort'),
  ]) {
    try {
      const port = Number(fs.readFileSync(dap, 'utf8').split('\n')[0].trim());
      if (port > 0 && await cdpAlive(port)) return port;
    } catch { /* 文件不存在/读不到 → 继续 */ }
  }

  // ③ 兜底:扫本机所有 LISTEN 端口,认任何 Chrome DevTools 端点
  // ⚠️ 1229:这里【不能】拿到第一个就返回 —— 本机常同时存在多个 Chrome DevTools 实例:
  //   - agent profile(正确,带 eleduck 登录态)
  //   - /tmp/kinet-agent-chrome(旧版遗留 profile,没有登录态)
  // 认错实例 → 后续所有 cookie 读取全空(实测 9222 上 eleduck token 数 = 0)。
  // 所以:候选【全部】收集起来,优先选 agent profile 那个,最后才用其它端口兜底。
  let ports: number[] = [];
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of out.split('\n')) {
      const m = line.match(/TCP\s+(?:127\.0\.0\.1|\*|localhost):(\d+)\s+\(LISTEN\)/);
      if (m) ports.push(Number(m[1]));
    }
  } catch { /* lsof 不可用 → 没有可认领的实例 */ }

  const fallback: number[] = [];
  for (const p of [...new Set(ports)]) {
    if (p === chromePort) continue;
    try {
      const ver = await httpGetJson(`http://127.0.0.1:${p}/json/version`, 1200);
      if (!ver || !ver.Browser) continue;
      // 认领前确认这个端口背后的 Chrome 用的确实是 agent profile
      if (chromeInstanceUsesProfile(p, profile)) return p;
      fallback.push(p);
    } catch { /* 不是 DevTools 或不可达 */ }
  }
  // 只有实在找不到 agent profile 实例时才用别的端口兜底
  return fallback.length ? fallback[0] : null;
}

/** 某个 DevTools 端口背后的 Chrome 进程,是否在用指定的 user-data-dir */
function chromeInstanceUsesProfile(port: number, profile: string): boolean {
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
    for (const line of out.split('\n')) {
      if (!line.includes(`--remote-debugging-port=${port}`)) continue;
      if (line.includes(`--user-data-dir=${profile}`)) return true;
    }
  } catch { /* ps 不可用 → 判不出,交给调用方兜底 */ }
  return false;
}

/** 确保 agent Chrome 已启动并返回 DevTools 端口。 */
export async function ensureAgentChrome(): Promise<string> {
  // 已在跑:验证 DevTools 端口还活着(用户手动关掉 Chrome 的场景)
  // open -n 分支 chromeProc=null,靠 chromePid 判断
  if ((chromeProc || chromePid) && chromePort) {
    try {
      await httpGetJson(`http://127.0.0.1:${chromePort}/json/version`, 2000);
      return String(chromePort);
    } catch {
      // 端口死了 → 当作未启动,重新拉
      try { chromeProc?.kill(); } catch { /* already dead */ }
      if (chromePid) { try { process.kill(chromePid, 'SIGTERM'); } catch { /* already dead */ } }
      chromeProc = null; chromePort = 0; chromePid = null;
    }
  }
  if (chromeStarting) return chromeStarting;

  // 1229 根修:内存句柄丢了但 agent Chrome 可能还活着(app 重启场景)。
  // 先认领活着的实例,认领不到再拉起 —— 否则会撞 profile 锁 → 新实例秒退。
  const adopted = await adoptExistingAgentChrome();
  if (adopted) {
    chromePort = adopted;
    chromeProc = null;
    chromePid = null; // 不拥有这个进程,退出时不要去 kill 别人的实例
    return String(adopted);
  }

  chromeStarting = (async () => {
    const bin = chromeBinCandidates().find((p) => { try { fs.accessSync(p); return true; } catch { return false; } });
    if (!bin) throw new Error('未找到 Chrome/Edge/Chromium。请安装 Google Chrome 后重试。');

    const port = await freePort();
    const profile = agentProfileDir();
    fs.mkdirSync(profile, { recursive: true });
    const chromeArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
      '--disable-background-networking', '--disable-component-update',
      '--window-size=1440,900',
      // 不加 --headless:headless 模式部分网站(验证码/风控)会拦。
      // --no-startup-window:启动时不建窗口 → macOS 上 open -n 仍会被 Chrome 激活置前盖掉
      // 用户窗口(2026-11-02 实测 PID 前后对照证实),但配合 no-startup-window 后前台 PID
      // 全程不变(实测 VERDICT: no-steal)。页面由 browser_navigate 经 CDP Target.createTarget
      // 造出来(实测 /json/new + 页面加载正常),不是 GUI 启动页,验证码/风控场景不受影响。
      '--no-startup-window',
      'about:blank',
    ];
    let child: ChildProcess;
    let pid: number;
    if (process.platform === 'darwin') {
      // macOS 直接 spawn .app 内二进制会被 LaunchServices 激活置前,盖掉用户正在用的窗口
      // (2026-11-02 用户报告:agent Chrome 反复盖掉手头浏览器)。open -n -gj = 新实例 +
      // 后台启动不抢焦点,CDP/DevTools 端口行为与直接 spawn 完全一致。
      // -n 必须带:用户自己的 Chrome 在跑时,不带 -n 的 open -gj 会复用用户实例(丢专属 profile)。
      await new Promise<void>((resolve, reject) => {
        const o = spawn('/usr/bin/open', [
          '-n', '-g', '-j',
          '-a', bin,
          '--args', ...chromeArgs,
        ], { stdio: 'ignore' });
        o.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`open -n -gj 失败 exit=${code}`))));
        o.on('error', reject);
      });
      // open 拉起的是独立进程(pgrep 匹配专属 profile 参数,不会误中用户日常 Chrome)
      pid = await new Promise<number>((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          try {
            const out = require('node:child_process').execSync(
              `pgrep -f "user-data-dir=${profile}"`, { encoding: 'utf8' });
            const first = out.split('\n').map((s: string) => Number(s.trim())).find((n: number) => n > 0);
            if (first) return resolve(first);
          } catch { /* not yet */ }
          if (Date.now() > deadline) return reject(new Error('open 后 10s 未发现 agent Chrome 进程'));
          setTimeout(tick, 300);
        };
        tick();
      });
      child = null as unknown as ChildProcess; // 非 app 子进程,清理由 chromePid 分支负责
    } else {
      child = spawn(bin, chromeArgs, { stdio: 'ignore', detached: false });
      pid = child.pid ?? 0;
      child.on('exit', () => { if (chromeProc === child) { chromeProc = null; chromePort = 0; chromePid = null; } });
    }
    chromeProc = child;
    chromePid = pid;
    chromePort = port;

    // 轮询等 DevTools HTTP 就绪(Chrome 启动要 1-3s)
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      // open -n 拉起时 child=null,用 kill(pid,0) 探活(存在性检查,不真发信号)
      if (child && child.exitCode !== null) throw new Error('Chrome 启动后立即退出(端口被占用或 profile 损坏)');
      if (!child && pid) { try { process.kill(pid, 0); } catch { throw new Error('Chrome 启动后立即退出(端口被占用或 profile 损坏)'); } }
      try {
        await httpGetJson(`http://127.0.0.1:${port}/json/version`, 1500);
        return String(port);
      } catch { await new Promise((r) => setTimeout(r, 300)); }
    }
    throw new Error('Chrome DevTools 端口 15s 内未就绪');
  })();

  try {
    return await chromeStarting;
  } finally {
    chromeStarting = null;
  }
}

/** app 退出时清理 Chrome 子进程。main.ts 的 will-quit 钩子调用。 */
export function killAgentChrome(): void {
  if (chromeProc) {
    try { chromeProc.kill(); } catch { /* already dead */ }
  }
  // open -n 拉起的 macOS 分支:不是子进程,按 PID 收掉(只杀带专属 profile 的那个实例)
  if (chromePid) {
    try { process.kill(chromePid, 'SIGTERM'); } catch { /* already dead */ }
  }
  chromeProc = null; chromePort = 0; chromePid = null;
}

// ── Tab(页面)管理 ── Tab management ──

interface CdpTarget { id: string; title: string; url: string; type: string; webSocketDebuggerUrl?: string }

async function listTargets(): Promise<CdpTarget[]> {
  const port = await ensureAgentChrome();
  const targets: CdpTarget[] = await httpGetJson(`http://127.0.0.1:${port}/json/list`);
  return targets.filter((t) => t.type === 'page');
}

export async function listTabs(): Promise<Array<{ id: string; title: string; url: string }>> {
  return (await listTargets()).map((t) => ({ id: t.id, title: t.title, url: t.url }));
}

/**
 * 只看一眼当前已打开的页面,**不启动 Chrome、不创建窗口**。
 * 自动视觉验收用:没有正在跑的浏览器会话时直接返回空,绝不能因为一次编辑把 Chrome 拉起来。
 */
export async function peekTabs(): Promise<Array<{ id: string; title: string; url: string }>> {
  if (!chromePort) return [];
  try {
    const targets = await httpGetJson(`http://127.0.0.1:${chromePort}/json/list`, 1500);
    return (targets as CdpTarget[]).filter((t) => t.type === 'page').map((t) => ({ id: t.id, title: t.title, url: t.url }));
  } catch {
    return [];
  }
}

async function findTarget(tabId?: string, urlSubstr?: string): Promise<CdpTarget> {
  const pages = await listTargets();
  if (!pages.length) throw new Error('agent Chrome 中没有打开的页面(意外状态)');
  if (tabId) {
    const hit = pages.find((t) => t.id === tabId);
    if (!hit) throw new Error(`未找到 tab "${tabId}",用 browser_tabs 查看现有 tab`);
    return hit;
  }
  if (urlSubstr) {
    const hit = pages.find((t) => t.url.toLowerCase().includes(urlSubstr.toLowerCase()));
    if (!hit) throw new Error(`未找到 URL 含「${urlSubstr}」的 tab,用 browser_tabs 查看现有 tab`);
    return hit;
  }
  return pages[0]; // 无参 → 第一个页面(通常是 agent 刚 navigate 的那个)
}

// ── CDP WebSocket 会话 ── CDP WebSocket session ──
// 一次工具调用 = 一个连接 + 一串命令。CDP 的 Runtime.evaluate 默认在当前 frame 执行,
// 每命令 await 回包,顺序语义天然串行,无需跨调用维持会话状态。

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void }

class CdpSession {
  private ws: WebSocket;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private events: Array<{ method: string; params: any }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    // P0-fix: 必须挂 error handler —— 目标 tab 意外关闭/导航跳转时 socket 会 emit error,
    // 没有监听器就是 uncaught exception,直接崩掉 Electron main 进程。
    // Must attach an 'error' listener: an unexpectedly closed tab/navigation makes the
    // socket emit 'error'; without a handler that's an uncaught exception in main.
    // ⚠️ 实测(ws 回归脚本):tab 被关闭时 ws 库只 emit 'close'(code=1006),不 emit 'error'
    // —— 只挂 error 的话 pending 全部永久悬挂,工具调用永不返回。close 必须同样清 pending。
    // Real-world probe: closing the tab emits only 'close' (1006), never 'error' —
    // without the close handler every pending call hangs forever.
    const flushPending = (why: string) => {
      for (const [, p] of this.pending) p.reject(new Error(`CDP 连接已断开(${why})`));
      this.pending.clear();
    };
    ws.on('error', () => flushPending('socket error'));
    ws.on('close', (code) => flushPending(`tab 已关闭或导航中, code=${code}`));
    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: any;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params });
      }
    });
  }

  static async connect(url: string): Promise<CdpSession> {
    const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => { ws.close(); reject(new Error('CDP WebSocket 连接超时')); }, 10000);
      ws.once('open', () => { clearTimeout(t); resolve(); });
      ws.once('error', (e) => { clearTimeout(t); reject(e); });
    });
    return new CdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    // 守卫:socket 已死(CLOSED=3/CLOSING=2)时 send() 被 ws 库静默丢弃 —— 不抛错、
    // 不触发 error/close,请求会白等 15s 超时再报误导性的"CDP 超时"。
    // (前提已实测:close 后 readyState=3,send 无 callback 静默丢弃。)
    // Guard: send() on a dead socket is silently discarded by the ws lib — the call
    // would hang until the 15s timeout with a misleading "timed out" error.
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 连接已断开(tab 已关闭或导航中)'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时(15s)`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  takeEvents(): Array<{ method: string; params: any }> {
    const out = this.events;
    this.events = [];
    return out;
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

// ── 页面操作原语 ── Page operation primitives ──

// Runtime.evaluate + awaitPromise:selector 等待(CDP 没有 waitForSelector,自己轮询)
async function evalInPage<T>(s: CdpSession, expr: string): Promise<T> {
  const r = await s.send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`页面 JS 异常: ${d.exception?.description ?? d.text ?? 'unknown'}`);
  }
  return r.result?.value as T;
}

// 等待 selector 出现(最多 timeoutMs)。用 MutationObserver 比轮询快且不漏。
async function waitForSelector(s: CdpSession, selector: string, timeoutMs: number, visible: boolean): Promise<void> {
  const ok = await evalInPage<boolean>(s, `
    new Promise((resolve) => {
      const q = () => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        if (${visible ? 'true' : 'false'}) {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        }
        return true;
      };
      if (q()) return resolve(true);
      const ob = new MutationObserver(() => { if (q()) { ob.disconnect(); resolve(true); } });
      ob.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      setTimeout(() => { ob.disconnect(); resolve(false); }, ${timeoutMs});
    })`);
  if (!ok) throw new Error(`元素未出现: ${selector}(等待 ${timeoutMs}ms)`);
}

// 滚动到元素可见位置
function scrollIntoViewExpr(selector: string): string {
  return `(function(){ const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' }); })()`;
}

// 合成点击:mouseMoved 预移动 + 真实 mousedown/mouseup(比 el.click() 兼容性好 —— React/Vue 的
// 合成事件系统、关闭的 shadow DOM 宿主都能收到)。坐标取元素中心。
// mouseMoved 必须发:部分框架组件(自定义 dropdown/hover 菜单)只在收到过 pointer 移动后
// 才响应 press —— 知乎发布实录同款坑(CDP 多步 mouseMoved 轨迹才点中)。
// Synthetic click: mouseMoved warm-up + real mousedown/mouseup (better compat than
// el.click() for React/Vue synthetic events and closed shadow roots). The move is
// required: hover-aware components ignore presses without a preceding pointer move.
async function realClick(s: CdpSession, selector: string): Promise<void> {
  await waitForSelector(s, selector, 10000, true);
  await s.send('Runtime.evaluate', { expression: scrollIntoViewExpr(selector) });
  // Input.dispatchMouseEvent 的坐标系是 CSS 像素相对视口,中心点直接从 getBoundingClientRect 拿
  const { x, y } = await evalInPage<{ x: number; y: number }>(s, `
    (function(){ const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('gone');
      const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const common = { x, y, pointerType: 'mouse' as const };
  // 预移动:hover 状态就位(两步,模拟真实轨迹起点→目标)
  await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...common, button: 'none', clickCount: 0 });
  await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common, button: 'left', clickCount: 1 });
  await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common, button: 'left', clickCount: 1 });
}

// ── 导出:工具实现层直接调 ── Exported tool implementations ──

export async function browserNavigate(url: string, newTab: boolean): Promise<string> {
  // URL 归一化:裸域名补 https;本地绝对路径走 file:// 协议直开,不强加 https
  // (否则 file:///... 被拼成 https://file///... 直接 ERR_CONNECTION_CLOSED)。
  // 覆盖:Unix 绝对路径(任意 /开头目录,不只白名单)、Windows 盘符(转正斜杠+三斜杠)、
  // ~ 展开、./ 与 ../ 相对路径(相对项目 cwd 解析)。
  // Normalize: bare domains get https; local paths (unix abs / win drive / ~ / ./ ../)
  // become file:// URLs instead of being forced onto https.
  if (/^file:\/\//i.test(url)) {
    // 已是 file://,原样
  } else if (/^[A-Za-z]:[\\/]/.test(url)) {
    // Windows 盘符 C:\a\b.html → file:///C:/a/b.html(host 位不能是盘符,须三斜杠)
    url = 'file:///' + url.replace(/\\/g, '/').replace(/^([A-Za-z]):\/?/, '$1:/');
    if (url.includes(' ')) url = encodeURI(url);
  } else if (/^\/|^~\/|^\.\/|^\.\.\//.test(url)) {
    // Unix 绝对路径 / ~/x(展开 home)/ ./ 与 ../(相对 cwd)
    let p = url;
    if (p.startsWith('~/')) p = (process.env.HOME || '') + p.slice(1);
    if (!path.isAbsolute(p)) p = path.resolve(process.cwd(), p);
    url = 'file://' + (url.includes(' ') || /[\u4e00-\u9fa5]/.test(url) ? encodeURI(p) : p);
  } else if (!/^https?:\/\//i.test(url)) {
    url = 'https://' + url;
  }
  const targets = await listTargets();
  let target: CdpTarget;
  if (newTab || !targets.length) {
    // 新 tab:PUT /json/new?url= (Chrome 111+ 要求 PUT,GET 已废弃)
    const port = await ensureAgentChrome();
    target = await new Promise<CdpTarget>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: Number(port), path: `/json/new?${encodeURIComponent(url)}`, method: 'PUT' }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      });
      req.on('error', reject);
      req.end();
    });
  } else {
    target = targets[0];
  }
  const s = await CdpSession.connect(target.webSocketDebuggerUrl!);
  try {
    await s.send('Page.enable');
    await s.send('Page.navigate', { url });
    // 等主 frame load 事件(12s 上限;导航已发出,事件只是收尾确认)
    await Promise.race([
      (async () => {
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          if (s.takeEvents().some((e) => e.method === 'Page.loadEventFired')) return;
          await new Promise((r) => setTimeout(r, 150));
        }
      })(),
      new Promise((r) => setTimeout(r, 12500)), // 兜底:慢站点不卡死工具
    ]);
    return `✅ 已导航到 ${url} (tab ${target.id}${newTab ? ', 新建' : ''})`;
  } finally { await s.close(); }
}

export async function browserSnapshot(tabId?: string, urlSubstr?: string): Promise<string> {
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    // 结构化快照:交互元素抽出 tag/text/aria/selector。比全 DOM 干净,LLM 可直接引用 selector。
    const data = await evalInPage<{ url: string; title: string; elements: Array<{ i: number; tag: string; text: string; sel: string; aria?: string; value?: string }> }>(s, `
      (function() {
        const els = Array.from(document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="textbox"], summary, label[for]'));
        const out = [];
        let i = 0;
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue; // 不可见跳过
          const st = getComputedStyle(el);
          if (st.visibility === 'hidden' || st.display === 'none') continue;
          i++;
          // 稳定 selector:优先 id,再 name/唯一 class,最后 nth-of-type 链
          let sel = '';
          if (el.id) sel = '#' + CSS.escape(el.id);
          else {
            const name = el.getAttribute('name');
            if (name) sel = el.tagName.toLowerCase() + '[name="' + name + '"]';
            else {
              // nth-of-type 路径(最多 4 层)
              const parts = [];
              let cur = el;
              for (let d = 0; d < 4 && cur && cur !== document.body; d++) {
                const parent = cur.parentElement;
                if (!parent) break;
                const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
                const idx = same.indexOf(cur) + 1;
                parts.unshift(cur.tagName.toLowerCase() + (same.length > 1 ? ':nth-of-type(' + idx + ')' : ''));
                cur = parent;
              }
              sel = parts.join(' > ');
            }
          }
          const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title || '').trim().slice(0, 80);
          const aria = el.getAttribute('aria-label') || undefined;
          const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : undefined;
          out.push({ i, tag: el.tagName.toLowerCase(), text, sel, aria, value });
          if (out.length >= 150) break; // 上限,防巨型页面爆 token
        }
        return { url: location.href, title: document.title, elements: out };
      })()`);
    const lines = data.elements.map((e) => {
      const attrs = [e.tag, e.aria ? `aria="${e.aria}"` : '', e.value !== undefined ? `value="${e.value.slice(0, 40)}"` : ''].filter(Boolean).join(' ');
      return `[${e.i}] <${attrs}> ${e.text || '(无文本)'} | sel: ${e.sel}`;
    });
    return `📄 ${data.title}\n🔗 ${data.url}\n\n可交互元素 ${data.elements.length} 个:\n${lines.join('\n')}\n\n(用 browser_click/select/type 时 selector 从上面复制)`;
  } finally { await s.close(); }
}

export async function browserClick(selector: string, mode: 'auto' | 'dom' = 'auto', tabId?: string, urlSubstr?: string): Promise<string> {
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    if (mode === 'dom') {
      await domClick(s, selector);
      return `✅ 已点击(DOM 合成) ${selector}`;
    }
    // auto 模式:CDP 真实坐标点击。前置命中校验 —— 遮罩在场时点击会被吃掉,
    // 先剥透明遮罩再点;两轮都命中不了就明说,让上层换 dom 模式或换 selector。
    // Auto mode: CDP real-coordinate click with a pre-click hit-test — if a mask
    // intercepts, strip transparent masks once; if still blocked, say so explicitly.
    // 先分"元素根本不存在"和"存在但被挡":旧实现把两者都算 hitTest 失败,统一报"被拦截",
    // 模型于是换 mode=dom 再试一遍仍然失败 —— 诊断错了,补救必然也错。
    // / Distinguish "missing" from "blocked": the old code reported both as an intercepted click.
    if (!(await evalInPage<boolean>(s, `!!document.querySelector(${JSON.stringify(selector)})`))) {
      return await missingElementReport(s, selector);
    }
    if (!(await hitTestOk(s, selector))) {
      const removed = await stripTransparentMasks(s);
      if (removed > 0) {
        await new Promise((r) => setTimeout(r, 120));
        if (!(await hitTestOk(s, selector))) {
          return `⚠️ 点击被拦截:中心点命中非目标元素(已移除 ${removed} 个透明遮罩仍被挡)。用 browser_screenshot 看遮挡物,或 mode=dom 改走 DOM 合成点击。`;
        }
        await realClick(s, selector);
        return `✅ 已点击(移除 ${removed} 个遮罩后) ${selector}`;
      }
      return `⚠️ 点击被拦截:中心点 elementFromPoint 未命中目标(可能被遮罩/closed shadow DOM 挡住)。可试 mode=dom(DOM 合成事件)或换 selector。`;
    }
    await realClick(s, selector);
    return `✅ 已点击 ${selector}`;
  } finally { await s.close(); }
}

// selector 不存在时的候选回吐:从页面里找"最像的"几个可点元素,直接给出可复制的 selector。
// 为什么值得做:模型拿到的 selector 往往是自己拼的(id 猜错、nth-of-type 数错),失败后它
// 没有别的依据,只能再猜一次;把真实存在的候选摆出来,它一次就能改对。
// / Enumerate near-miss clickables so a wrong selector is corrected in one shot instead of guessed twice.
async function missingElementReport(s: CdpSession, selector: string): Promise<string> {
  const token = selector
    .replace(/^[#.]/, '')
    .split(/[\s>+~[\]=.:#"']/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length)[0] ?? '';
  let cands: string[] = [];
  try {
    cands = await evalInPage<string[]>(s, `(function(){
      var q = ${JSON.stringify(token.toLowerCase())};
      function sel(el){
        if (el.id) return '#' + CSS.escape(el.id);
        var dt = el.getAttribute('data-testid');
        if (dt) return '[data-testid="' + dt + '"]';
        var aria = el.getAttribute('aria-label');
        if (aria) return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '') + '"]';
        var cls = (typeof el.className === 'string') ? (el.className.trim().split(/\\s+/)[0] || '') : '';
        var tag = el.tagName.toLowerCase();
        if (cls) return tag + '.' + CSS.escape(cls);
        var idx = Array.prototype.indexOf.call(document.getElementsByTagName(tag), el) + 1;
        return tag + ':nth-of-type(' + idx + ')';
      }
      function label(el){
        var cls = typeof el.className === 'string' ? el.className : '';
        return [el.id, el.getAttribute('name'), el.getAttribute('aria-label'),
                el.getAttribute('data-testid'), (el.textContent || '').trim().slice(0, 30), cls]
               .filter(Boolean).join(' ').toLowerCase();
      }
      var all = document.querySelectorAll('a,button,input,select,textarea,summary,[role="button"],[onclick],[data-testid]');
      var out = [];
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (q && label(el).indexOf(q) < 0) continue;
        out.push(sel(el) + '  —  ' + (label(el).slice(0, 46) || el.tagName.toLowerCase()));
        if (out.length >= 6) break;
      }
      return out;
    })()`);
  } catch { /* 页面可能已跳走,退回纯文本报告 */ }
  if (!cands?.length) {
    return `❌ 元素不存在: ${selector}\n页面上找不到可点元素(可能是空白页/弹层未加载/选择器写错)。先用 browser_snapshot 看当前页面结构,不要继续猜。`;
  }
  return (
    `❌ 元素不存在: ${selector}\n` +
    `页面上最接近的可点元素(可直接复制 selector):\n` +
    cands.map((c) => `   ${c}`).join('\n') +
    `\n→ 从上面挑一个原样用;要看完整结构用 browser_snapshot。`
  );
}

// DOM 合成点击(tippy 类浮层的独木桥):CDP Input 事件对 tippy 弹层无效(实测),
// 必须在页面内合成 mousedown+mouseup+click(bubbles)才被收 —— 与 realClick 相反,逐站二选一。
// DOM synthetic click for tooltip/popover layers: CDP Input is ignored there, page-level
// mousedown/mouseup/click bubbles are required — the exact opposite of realClick.
async function domClick(s: CdpSession, selector: string): Promise<void> {
  await waitForSelector(s, selector, 10000, true);
  const r = await evalInPage<string>(s, `
    (function() {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'ERR gone';
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const opts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0 };
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
      return 'OK';
    })()`);
  if (r === 'ERR gone') throw new Error(`元素不存在: ${selector}`);
}

// 命中校验:遮罩吃点击的防线。发真实坐标前先 elementFromPoint 试点 ——
// 命中的不是目标及其后代 = 有遮罩拦截,移除透明遮罩后重试一次(小红书实录)。
// Hit-test guard against overlay masks eating clicks: if elementFromPoint at the target
// center is not the element (or a descendant), drop transparent masks and retry once.
async function hitTestOk(s: CdpSession, selector: string): Promise<boolean> {
  return evalInPage<boolean>(s, `
    (function() {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
    })()`);
}

async function stripTransparentMasks(s: CdpSession): Promise<number> {
  return evalInPage<number>(s, `
    (function() {
      let n = 0;
      for (const el of document.querySelectorAll('[class*="mask" i], [class*="overlay" i], [class*="modal-backdrop" i]')) {
        const st = getComputedStyle(el);
        // 只动全屏透明/近透明遮罩;有实际内容的弹层不碰
        // Only full-viewport (near-)transparent masks; leave real dialogs alone.
        const cov = el.getBoundingClientRect();
        if (st.opacity !== '' && parseFloat(st.opacity) <= 0.05 && cov.width >= innerWidth * 0.9 && cov.height >= innerHeight * 0.9) {
          el.remove(); n++;
        }
      }
      return n;
    })()`);
}

export type TypeMode = 'value' | 'paste' | 'insertText';

// 统一注入 + 回读验证。三种 mode 对应三类编辑器(逐站实测,别混用):
// - value(默认):native setter + input/change —— input/textarea + React/Vue 受控组件
// - paste:ClipboardEvent 携带 text/plain —— ProseMirror(Discourse)只有 paste 可靠,
//   keyboard_type/execCommand 长文会静默丢字
// - insertText:document.execCommand —— contenteditable + React state 直插(X 实录:
//   paste 后 DOM 有字但 state 没收,按钮永久 disabled)
// 注入后一律回读 textContent/value 验证长度 —— 「DOM 有字 ≠ 框架收了字」是两类坑的公共根因。
// Unified injection + read-back verification. Value length is verified after every mode —
// "text visible in DOM but framework state missed it" is the shared root cause of the
// silent-drop class of bugs.
export async function browserType(selector: string, text: string, clearFirst: boolean, submit: boolean, mode: TypeMode = 'value', tabId?: string, urlSubstr?: string): Promise<string> {
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    await waitForSelector(s, selector, 10000, true);
    const r = await evalInPage<{ ok: string; len: number; expect: number }>(s, `
      (async function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: 'ERR gone', len: 0, expect: 0 };
        el.focus();
        const cur = el.isContentEditable ? (el.textContent || '') : (el.value || '');
        const expect = ${JSON.stringify(text)}.length + cur.length;
        const mode = ${JSON.stringify(mode)};
        try {
          if (mode === 'paste') {
            const dt = new DataTransfer();
            dt.setData('text/plain', ${JSON.stringify(text)});
            el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          } else if (mode === 'insertText') {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            if (clearFirst) range.deleteContents(); else range.collapse(false);
            sel.removeAllRanges(); sel.addRange(range);
            document.execCommand('insertText', false, ${JSON.stringify(text)});
          } else {
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
            ${clearFirst ? 'el.select && el.select();' : 'var _prev = el.value;'}
            setter.call(el, ${clearFirst ? '' : '(_prev ?? "") + '} ${JSON.stringify(text)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const now = el.isContentEditable ? (el.textContent || '') : (el.value || '');
          return { ok: 'OK', len: now.length, expect };
        } catch (e) { return { ok: 'ERR ' + (e && e.message || e), len: 0, expect }; }
      })()`);
    if (r.ok === 'ERR gone') throw new Error(`元素不存在: ${selector}`);
    if (r.ok.startsWith('ERR')) throw new Error(`注入失败: ${r.ok.slice(4)}`);
    // 回读验证:注入后实际字符数必须 ≥ 期望的 90%(粘贴类编辑器可能规范化空白,留余量)
    // Read-back: actual length must be ≥90% of expected (editors may normalize whitespace).
    if (r.len < Math.floor(r.expect * 0.9)) {
      return `⚠️ 已注入但回读不符:期望 ${r.expect} 字符,页面实读 ${r.len}。编辑器可能静默丢字 —— 不要直接提交,先 browser_snapshot/browser_eval 核实内容。`;
    }
    if (submit) await realClick(s, 'button[type="submit"], form button:not([type])');
    return `✅ 已输入 ${text.length} 字符到 ${selector}(回读 ${r.len}/${r.expect} ✓)${submit ? ' 并提交' : ''}`;
  } finally { await s.close(); }
}

export async function browserSelect(selector: string, value: string, tabId?: string, urlSubstr?: string): Promise<string> {
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    await waitForSelector(s, selector, 10000, false);
    const ok = await evalInPage<string>(s, `
      (function() {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.tagName !== 'SELECT') return 'ERR notselect';
        const opt = Array.from(el.options).find((o) => o.value === ${JSON.stringify(value)} || o.text.trim() === ${JSON.stringify(value)});
        if (!opt) return 'ERR nooption:' + Array.from(el.options).map((o) => o.value).join(',').slice(0, 200);
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(el, opt.value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'OK';
      })()`);
    if (ok === 'ERR notselect') throw new Error(`${selector} 不是 <select> 元素`);
    if (ok.startsWith('ERR nooption')) throw new Error(`选项不存在。可用: ${ok.slice('ERR nooption:'.length)}`);
    return `✅ 已选择 ${value}`;
  } finally { await s.close(); }
}

export async function browserEval(expr: string, tabId?: string, urlSubstr?: string): Promise<string> {
  // 目标失效重试一次(2026-11-20):近 30 天 browser_eval 9614 次里 363 次报错,
  // 其中 65 次是 `Inspected target navigated or closed` —— 页面刚好在 eval 前导航,
  // 旧 target 的 ws 会话直接作废。这类失败重取 target 基本立刻成功,而旧实现一次就放弃,
  // 模型只能整段脚本重发。只在"目标失效"类错误上重试,**超时不重试**(否则等待翻倍)。
  // / Retry once on target-invalidated errors only: a navigation between findTarget and
  // evaluate kills the session, and re-resolving the target normally succeeds immediately.
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = await findTarget(tabId, urlSubstr);
    const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
    try {
      const r = await s.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        return `❌ JS 异常: ${d.exception?.description ?? d.text}`;
      }
      const v = r.result?.value;
      return typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? String(v);
    } catch (e) {
      lastErr = e;
      const msg = String((e as Error)?.message ?? e);
      // 只认"目标已失效";连接超时/求值超时一律不重试 —— 那会把 15s 等待翻倍成 30s。
      const retriable = !/超时|timeout/i.test(msg)
        && /navigated|closed|detached|no longer|Inspected target/i.test(msg);
      if (attempt === 0 && retriable) continue;
      throw e;
    } finally { await s.close(); }
  }
  throw lastErr;
}

export async function browserScreenshot(tabId?: string, urlSubstr?: string): Promise<{ ok: boolean; base64?: string; error?: string; note?: string }> {
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    // captureBeyondViewport=false 只拍视口内容(和真实浏览器看到的一致)。
    // clip 限宽 1600:此截图只用于视觉确认(真实点击走 DOM selector),全宽 2560 PNG
    // 每张多烧 ~2K vision tokens,长跑会话里是主要 input 来源之一。
    // Clip width to 1600: visual confirmation only (real clicks go through DOM selectors).
    const metrics = await s.send('Page.getLayoutMetrics').catch(() => null);
    const cw = metrics?.contentSize?.width ?? metrics?.cssContentSize?.width ?? 0;
    const ch = metrics?.contentSize?.height ?? metrics?.cssContentSize?.height ?? 0;
    const vw = Math.min(cw || 1600, 1600);
    const vh = Math.min(ch || 1200, 1200);
    const r = await s.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
      ...(cw > 1600 || ch > 1200 ? { clip: { x: 0, y: 0, width: vw, height: vh, scale: 1 } } : {}),
    });
    return { ok: true, base64: r.data, note: `窗口内容截图成功 (${t.title})` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally { await s.close(); }
}

export async function browserTabs(action: 'list' | 'close' | 'activate', tabId?: string): Promise<string> {
  if (action === 'list') {
    const tabs = await listTabs();
    return tabs.map((t, i) => `[${i}] ${t.id} "${t.title}" ${t.url}`).join('\n') || '(无 tab)';
  }
  if (!tabId) throw new Error('close/activate 需要 tab_id(用 browser_tabs action=list 查看)');
  const targets = await listTargets();
  const t = targets.find((x) => x.id === tabId);
  if (!t) throw new Error(`未找到 tab ${tabId}`);
  if (action === 'close') {
    const port = await ensureAgentChrome();
    await httpGetJson(`http://127.0.0.1:${port}/json/close/${tabId}`);
    return `✅ 已关闭 tab ${tabId}`;
  }
  // activate:Chrome 111+ /json/activate 也要求 PUT... 实测 /json/activate GET 在多数版本仍可用,
  // 但 agent Chrome 不在前台展示,activate 意义不大 — 用 CDP Target.activateTarget 更稳。
  const port = await ensureAgentChrome();
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(port), path: '/json/activate/' + tabId, method: 'PUT' }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end();
  });
  return `✅ 已激活 tab ${tabId}`;
}

// ── 文件上传(CDP DOM.setFileInputFiles 独木桥)──
// 浏览器安全模型下其余三条路全废(实测):页面内 fetch 本地文件被拦(私网请求);
// DataTransfer + drop 事件大多数上传组件不认;给 input.value 赋值被浏览器忽略。
// 只有 DOM.setFileInputFiles 这一条真路 —— 需要 WebSocket 连到 page target,
// 先 DOM.getDocument 拿 root nodeId,再 DOM.querySelector 定位。
// File upload: DOM.setFileInputFiles is the only working path — page-side fetch of
// local files is blocked, DataTransfer/drop is ignored by upload widgets, and
// setting input.value directly is a no-op by spec.
export async function browserUpload(selector: string, filePath: string, tabId?: string, urlSubstr?: string): Promise<string> {
  if (!path.isAbsolute(filePath)) throw new Error(`file_path 必须是绝对路径(收到 ${filePath})`);
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat) throw new Error(`文件不存在: ${filePath}`);
  const t = await findTarget(tabId, urlSubstr);
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    // 非 file input 的场景:很多站点上传按钮是 button,点击后动态生成 input[type=file]。
    // 先尝试直接匹配;selector 不是 file input 时把它当"可点击触发器"点一下,再找任意 file input。
    // If the selector is a trigger button rather than the input itself, click it first
    // then look for any file input that materialized.
    let fileInputSel = selector;
    const direct = await evalInPage<boolean>(s, `(function(){ const el = document.querySelector(${JSON.stringify(selector)}); return !!el && el.tagName === 'INPUT' && el.type === 'file'; })()`);
    if (!direct) {
      await evalInPage(s, `(function(){ const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.click(); })()`).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      const anyInput = await evalInPage<boolean>(s, `!!document.querySelector('input[type="file"]')`);
      if (anyInput) fileInputSel = 'input[type="file"]';
    }
    await waitForSelector(s, fileInputSel, 10000, false);
    const { root } = await s.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await s.send('DOM.querySelector', { nodeId: root.nodeId, selector: fileInputSel });
    if (!nodeId) throw new Error(`未找到 file input: ${fileInputSel}`);
    await s.send('DOM.setFileInputFiles', { files: [filePath], nodeId });
    // 回读验证:input.files[0] 名字和大小对得上才算成功
    // Read-back: verify the file actually landed in the input.
    const v = await evalInPage<{ name: string; size: number } | null>(s, `
      (function(){ const el = document.querySelector(${JSON.stringify(fileInputSel)});
        if (!el || !el.files || !el.files.length) return null;
        return { name: el.files[0].name, size: el.files[0].size }; })()`);
    if (!v) return `⚠️ setFileInputFiles 已执行但 input.files 为空(组件可能在 change 前就校验)。确认 selector 指向 input[type=file] 或改用真实触发按钮再试。`;
    if (v.name !== path.basename(filePath)) return `⚠️ 回读文件名不符:期望 ${path.basename(filePath)},实读 ${v.name}`;
    return `✅ 已上传 ${v.name}(${(v.size / 1024).toFixed(1)} KB)→ ${fileInputSel}`;
  } finally { await s.close(); }
}

// ── Cookie 注入/读取 ──
// set 走 cookieStore 独木桥(实测):document.cookie 被大站 CSP/安全策略拒(SecurityError);
// CDP Network.setCookie 写成功但 jar 是空的(静默假成功)。cookieStore.set 是唯一真通路:
// 必须 secure context(HTTPS 页上执行)、domain 不能带前导点、长 JWT 要写完整 host
// (reddit_session 写 reddit.com malformed,必须写 www.reddit.com)。
// get 走 CDP Network.getCookies —— 能读到 HttpOnly(document.cookie 读不到)。
// Cookie set goes through cookieStore.set (the only path that actually sticks);
// cookie get goes through CDP Network.getCookies (reads HttpOnly too).
export async function browserCookie(
  action: 'set' | 'get',
  cookies: Array<{ name: string; value: string; domain?: string; path?: string }>,
  tabId?: string,
  urlSubstr?: string,
): Promise<string> {
  const t = await findTarget(tabId, urlSubstr);
  if (action === 'get') {
    const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
    try {
      await s.send('Network.enable');
      const r = await s.send('Network.getCookies', {});
      const lines = (r.cookies as Array<{ name: string; value: string; domain: string; httpOnly: boolean }>)
        .map((c) => `${c.name}=${c.value.length > 40 ? c.value.slice(0, 24) + `…(${c.value.length}B)` : c.value}  [${c.domain}${c.httpOnly ? ' httpOnly' : ''}]`);
      return `🍪 ${t.url} 的 cookies(${r.cookies.length} 个):\n${lines.join('\n') || '(空)'}`;
    } finally { await s.close(); }
  }
  if (!/^https:/i.test(t.url)) {
    return `❌ cookie 注入必须在目标域的 HTTPS 页面上执行(当前 ${t.url})。先 browser_navigate 到目标域任意页(哪怕 404),再注入。`;
  }
  const s = await CdpSession.connect(t.webSocketDebuggerUrl!);
  try {
    const results: string[] = [];
    for (const c of cookies) {
      // domain 不带前导点(cookieStore 会 malformed);缺省从当前页 host 推导
      // No leading dot in domain (cookieStore rejects it); default to current page host.
      const domain = (c.domain || new URL(t.url).host).replace(/^\./, '');
      const r = await evalInPage<{ ok: boolean; msg: string }>(s, `
        (async function() {
          try {
            await cookieStore.set({ name: ${JSON.stringify(c.name)}, value: ${JSON.stringify(c.value)}, domain: ${JSON.stringify(domain)}, path: ${JSON.stringify(c.path || '/')}, secure: true, sameSite: 'lax' });
            return { ok: true, msg: 'set ok' };
          } catch (e) { return { ok: false, msg: String(e && e.message || e) }; }
        })()`);
      // 写完立即回读确认 —— CDP 假成功教训的镜像:写成功 ≠ jar 里有
      const back = await evalInPage<string | null>(s, `(async function(){ const c = await cookieStore.get(${JSON.stringify(c.name)}); return c ? c.value : null; })()`);
      const stuck = back === c.value;
      results.push(`${c.name}: ${r.ok ? (stuck ? '✅ 已写入并回读确认' : `⚠️ set 无报错但回读不一致(可能被服务端/策略 rotate)`) : `❌ ${r.msg}`}`);
    }
    return `🍪 注入完成(${t.url}):\n${results.join('\n')}\n注:注入后建议刷新/导航验证登录态真正生效(服务端可能校验设备指纹,如小红书 web_session)。`;
  } finally { await s.close(); }
}
