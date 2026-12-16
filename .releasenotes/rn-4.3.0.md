**发布日期:** 2026-12-16(自 v4.2.9 起 15 commits)

# v4.3.0 — 宠物成为状态面板 + 取消语义收口

## 新功能
- **桌面宠物从卖萌升级为常驻状态面板** — 宠物右键即原生菜单:最近会话直选、运行中会话带角标、待确认数量提醒(有确认挂起才提示);拖拽投喂 = 拖文件/文本到宠物身上直接进当前会话;还能截图当前屏幕、感知剪贴板内容

## 修复
- **Esc/停止后三个点永远不散(严重)** — 只在高负载长会话复现,双根因:`onConversation` 的合并分支只认 turnCount 增长,而取消走的是"同一条 turn 原地写终态"(不发 done 事件),超长会话的广播还会被瘦身成"只带最后一条 turn + turnsLoaded:false",终态 turn 因此被本地旧副本覆盖丢弃 → 渲染层始终认为还在跑,冻结分支不再重建;同时"终态残响闸"把取消后到来的 done 也一并拦掉。修复:合并分支新增终态升级判定(同 prompt 且广播已终态、本地未终态 → 并入),残响闸放行 done/error(仍在拦 token/tool/cost 的残响)
- **停止会话后宠物还在思考/干活** — 宠物状态机只吃事件流,而取消不产生事件,状态永远停在 working;改为跟随会话终态
- **点停止后界面还在动** — 协作式 abort 让残余 token 继续推流,渲染层没有按会话终态 gating;补终态闸,残响不再改写已结束的回合
- **宠物右键菜单里会话全叫「(未命名)」** — 侧栏是 head 模式加载(turns 为空、首条 prompt 存在 firstPrompt 字段),而菜单/通知/导出文件名只读 turns[0].prompt,恒为空;统一走 convTitle 兜底链
- **「待确认」气泡一直冒、点了没反应** — 渲染层把手写的 preload 类型写成裸 boolean,实际透传的是 `{ on }` 对象,`{}` 恒真 → 无确认也提示;气泡又在 `#pet` 之外,mousemove 监听收不到 → 穿透没关,点击穿到下层窗口。类型对齐真实形状 + hover 改挂 document 并按光标下实际元素判定
- **右键弹菜单后宠物跟着光标漂移** — 原生菜单是模态的,菜单外点击的 pointerup 被菜单吞掉,拖动状态永不复位;菜单关闭回调里强制结束拖动
- **视觉验收发现的三处** — 状态图标从未真正显示、文案不跟设置语言、气泡溢出窗口
- **界面显示键名/残留中文** — 补齐缺失 i18n 键与硬编码文案,非中文界面不再出现中文残留
- **侧栏底栏会话计数被截断** — 运行态文案比「401 会话」长,默认 256px 侧栏下底栏按钮已占满

## 界面
- **Tahoe 主题降噪** — 背景色斑减淡不抢正文、正文区雾化、active 会话行改中性浅白底 + 左侧细蓝条(不再整行染蓝)
- **设置项归位** — 桌面宠物开关从「引擎」移到「外观」,与它自己的实际归属一致

## 工程
- **回归测试** — 新增 41-pet.test.ts(7 项):投喂目标选择取 updatedAt 最大、空表返回 null、无时间戳排最后;并锁住渲染层手写类型与 preload 真实 payload 的形状契约(tsc 对照不到这一层)
- **取消链路探针** — 6 个探针覆盖按钮取消 / 广播翻态 / Esc 停止 / 空闲清空 / 草稿保留 / 超长会话瘦身广播终态收敛

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

---

**English**

**Released:** 2026-12-16 (15 commits since v4.2.9)

# v4.3.0 — the pet becomes a status panel, and cancel semantics tightened up

## New
- **The desktop pet graduates from mascot to always-on status panel** — right-click it for a native menu: jump to recent sessions, see which are running, and how many confirmations are pending (only shown when something is actually waiting); drag a file or text onto it to feed it straight into the active session; it can also capture the current screen and sense what's on the clipboard

## Fixes
- **Typing dots never cleared after Esc/stop (critical)** — reproduced only in heavy long sessions, with two root causes. First, the `onConversation` merge path only accepted broadcasts whose `turnCount` had grown, but a cancel writes the terminal state onto the *same* turn in place (no `done` event), and broadcasts for very long sessions are slimmed down to "last turn only + turnsLoaded:false" — so the terminal turn was discarded in favour of the stale local copy and the renderer kept believing the turn was still running, leaving the frozen path with no reason to re-render. Second, the "terminal echo gate" also swallowed the `done` that follows a cancel. Fixed by adding a terminal-upgrade branch to the merge (same prompt, broadcast terminal, local not → adopt it) and letting the gate pass `done`/`error` through while still blocking late token/tool/cost echoes
- **Pet kept thinking/working after a session was stopped** — its state machine was fed purely by the event stream, and cancels emit no events, so it stayed in `working` forever; it now follows the session's terminal state
- **The UI kept moving after you pressed stop** — cooperative abort lets residual tokens keep streaming in and the renderer had no terminal gate, so a finished turn could still be rewritten; late echoes are now dropped once the conversation is terminal
- **Every session in the pet's context menu was "(untitled)"** — the sidebar loads conversations in head mode (empty `turns`, first prompt kept in `firstPrompt`), while the menu/notifications/export filename only read `turns[0].prompt`, which is always empty; all of them now go through the `convTitle` fallback chain
- **The "pending confirmation" bubble showed up constantly and didn't respond to clicks** — the renderer's hand-written preload type declared a bare boolean while the real payload is `{ on }`, and `{}` is always truthy, so it prompted even with nothing pending; the bubble also lives outside `#pet`, so the `mousemove` listener never saw it, click-through stayed on and clicks fell through to the window below. Types now match the real shape, and hover tracking moved to `document` with an actual element-under-cursor test
- **The pet drifted with the cursor after right-clicking** — the native menu is modal and swallows the pointerup from a click outside it, so the drag state never reset; the menu's close callback now force-ends the drag
- **Three issues found by visual acceptance** — the status icon never actually rendered, copy didn't follow the configured language, and the bubble overflowed the window
- **Raw i18n keys and leftover Chinese text in the UI** — filled in missing keys and hardcoded strings so non-Chinese locales no longer show Chinese leftovers
- **Sidebar footer session count was clipped** — the running-state label is longer than "401 sessions" and the footer buttons already fill a default 256 px sidebar

## UI
- **Tahoe theme cleanup** — background blobs softened so they no longer compete with the text, content area frosted, and the active session row switched to a neutral light fill with a thin blue left edge instead of a fully tinted row
- **Settings reorganization** — the desktop pet toggle moved from "Engine" to "Appearance", where it belongs

## Engineering
- **Regression tests** — new 41-pet.test.ts (7 cases): feed target picks the newest `updatedAt`, returns null on an empty table, sorts entries without timestamps last; plus tests that pin the shape contract between the renderer's hand-written types and the real preload payload (tsc cannot check across that boundary)
- **Cancel-path probes** — six probes covering button cancel, broadcast-driven state flip, Esc-to-stop, idle Esc clearing, draft retention, and terminal convergence for the slimmed broadcast of very long sessions

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.2.9...v4.3.0