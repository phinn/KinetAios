// 桌面宠物 IPC 域 / Desktop pet IPC domain (hand-written, same pattern as promo.ts).
// 只放渲染层(主窗设置页/托盘)调用的 handler;宠物窗自己的 drag/open 信号在 main/pet.ts 内注册。
// Only handlers the dashboard (settings page) calls; the pet window's own drag/open
// signals are registered inside main/pet.ts.
import { ipcMain } from 'electron';
import { togglePet, isPetVisible, setPetEnabled } from '../pet';

export function register(): void {
  // 托盘/快捷入口切换宠物开关(同步落盘 petEnabled,与设置页一致)。
  // Toggle the pet (tray/shortcuts); persists petEnabled so it matches the settings page.
  ipcMain.handle('pet-toggle', () => {
    setPetEnabled(!isPetVisible());
    return { visible: isPetVisible() };
  });
}
