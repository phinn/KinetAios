// 宠物视觉验收 harness / Pet visual-acceptance harness.
// 用独立 Electron 加载真实 dist 的 pet.html + preload,推几个状态后截图,供 verify_visual 验收。
// Loads the real dist pet.html + preload in a standalone Electron, pushes states, screenshots.
// 用法 / Usage: npx electron scripts/_pet_visual_harness.js  (产出 scripts/_pet_shots/*.png)
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'scripts', '_pet_shots');
const PRELOAD = path.join(ROOT, 'dist', 'preload', 'preload.js');
const HTML = path.join(ROOT, 'dist', 'renderer', 'pet.html');

// 宠物窗自己的 IPC 注册在主进程 createPet 里,这里手动补齐 preload 会 invoke 的几个通道。
// The pet-window IPC normally lives in main/pet.ts; stub the channels preload invokes.
for (const ch of ['pet-hover', 'pet-drag-start', 'pet-drag-end', 'pet-open', 'pet-menu', 'pet-feed', 'pet-feed-clipboard', 'pet-screenshot']) {
  ipcMain.on(ch, () => {});
}
ipcMain.handle('pet-conversations', () => []);

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const win = new BrowserWindow({
    width: 180, height: 190, show: false, frame: false, transparent: true, alwaysOnTop: true,
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  await win.loadFile(HTML);
  await new Promise((r) => setTimeout(r, 600)); // 等首帧动画稳定 / let the first frames settle
  win.webContents.send('pet-lang', 'zh-CN'); // 与宿主设置一致 / match the host setting
  const shot = async (name) => {
    await new Promise((r) => setTimeout(r, 350));
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, name), img.toPNG());
    console.log('shot', name);
  };
  await shot('1-idle.png');
  win.webContents.send('pet-badge', 2);
  await shot('2-badge.png');
  win.webContents.send('pet-confirm', true);
  await shot('3-confirm.png');
  win.webContents.send('pet-confirm', false);
  win.webContents.send('pet-badge', 0);
  win.webContents.send('pet-clipboard', { has: true, preview: 'const x = 1;' });
  await shot('4-clipboard.png');
  win.webContents.send('pet-clipboard', { has: false });
  win.webContents.send('pet-state', 'working');
  const gear = await win.webContents.executeJavaScript(`(() => { const g = document.querySelector('.pet-gear'); const cs = getComputedStyle(g); return { opacity: cs.opacity, svgClass: document.getElementById('pet-svg').className.baseVal, anim: cs.animationName }; })()`);
  console.log('gear', JSON.stringify(gear));
  await shot('5-working.png');
  app.quit();
});
