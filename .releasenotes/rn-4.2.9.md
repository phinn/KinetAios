**发布日期:** 2026-12-08(自 v4.2.8 起 8 commits)

# v4.2.9 — 桌面宠物:头眼跟随鼠标 + Agent 状态表情

## 新功能
- **桌面宠物** — 可在「设置 → 外观」或托盘菜单开启的透明置顶小机器人:头/眼实时跟随鼠标(头部按相对角度小幅转头 + 瞳孔朝向偏移 + 身体轻倾),呼吸/眨眼/悬浮微动效;默认关闭,开关即时生效
- **表情随 Agent 状态联动** — 空闲呼吸、回答中思考气泡、工具执行火花、完成绿勾、报错红叉;done/error 展示 3 秒后自动回空闲
- **直接拖动** — 光标悬停宠物即变为可交互,按住拖到任意位置;拖动与穿透互不打断,拖动结束按光标位置智能恢复
- **双击切主窗** — 双击宠物:主窗可见时收起,隐藏/最小化时还原置前(遵循托盘关闭行为设置)

## 修复
- **宠物拖不动(严重)** — macOS 置顶透明窗默认鼠标穿透,forward 模式只转发 mousemove 不转发 mousedown;旧实现靠 80ms 轮询切换穿透,用户按下先于切换 → 按下穿透到下层窗口,拖动序列永远无法开始。改为渲染层 mousemove 实时驱动切换(进身形即关穿透),拖动期间锁定、结束按光标位置恢复;CGEvent 实测窗口精确跟随光标位移
- **状态推送崩溃防护** — 宠物窗关闭/重载瞬间 webContents 可能已回收,80ms 轮询 tick 撞上会抛 "Cannot read properties of undefined (reading 'send')";推送前判空 + isDestroyed + try/catch 兜底
- **双击开主窗被压缩尺寸** — 从置顶宠物窗直接抢焦点时 macOS 把主窗 zoom 成最小尺寸;先激活 app 再还原主窗
- **全屏丢尺寸** — 宠物窗禁用 fullscreenable,避免误入全屏破坏透明窗几何

## 工程
- **回归测试** — 新增 41-pet.test.ts(7 项):computeTick inside 判定含边界、头中心与 SVG 对齐(窗口 42% 高度)、状态映射(error≠done);全套 66 个测试文件全绿
- **README** — 中英特性表新增桌面宠物行

---

**English**

**Release date:** 2026-12-08 (8 commits since v4.2.8)

# v4.2.9 — Desktop Pet: head & eyes track the cursor + expressions follow agent state

## New
- **Desktop pet** — a small always-on-top transparent robot, toggleable in Settings → Appearance or from the tray menu: head/eyes track the cursor in real time (slight head rotation toward the cursor, pupil offset, gentle body lean) plus breathing/blinking/float micro-motion; off by default, toggles take effect immediately
- **Expressions follow agent state** — idle breathing, thinking bubble while answering, tool sparks while working, green check on done, red cross on error; done/error revert to idle after 3 seconds
- **Drag it around** — hovering the pet makes it interactive; press and drag anywhere. Dragging and click-through never interrupt each other; interactivity is restored based on cursor position after release
- **Double-click toggles the main window** — double-click the pet: hides the dashboard if visible, restores/brings it front if hidden or minimized (respecting the tray close behavior setting)

## Fixes
- **Pet couldn't be dragged (critical)** — macOS transparent always-on-top windows are click-through by default, and forward mode only forwards mousemove, not mousedown. The old implementation toggled click-through via an 80 ms poll, so the user's press landed before the toggle → the mousedown went through to the window below and the drag sequence never started. Now the renderer drives the toggle in real time via mousemove (click-through off the moment the cursor enters the body), locked during drag and restored per cursor position after release; verified with CGEvent — the window follows the cursor exactly
- **Crash guard on state push** — when the pet window closes/reloads, webContents may already be collected and the 80 ms polling tick can hit it, throwing "Cannot read properties of undefined (reading 'send')"; pushes now check null/isDestroyed and wrap in try/catch
- **Main window zoomed tiny on double-click** — grabbing focus straight from the always-on-top pet window made macOS zoom the dashboard to minimum size; the app is activated first, then the dashboard restored
- **Fullscreen size loss** — the pet window disables fullscreenable to keep the transparent window geometry intact

## Engineering
- **Regression tests** — new 41-pet.test.ts (7 tests): computeTick inside checks incl. boundary, head center aligned with the SVG (42% of window height), state mapping (error ≠ done); all 66 test files green
- **README** — desktop pet row added to the feature tables (EN & zh-CN)

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.2.8...v4.2.9
