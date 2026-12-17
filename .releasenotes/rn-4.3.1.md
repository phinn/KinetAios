**发布日期:** 2026-12-17(自 v4.3.0 起 1 commit)

# v4.3.1 — 收工有回音:宠物状态闭环

## 修复

- **任务跑完宠物毫无反应** — 状态机的计算顺序是「先折算事件进会话、再把事件转给宠物」,而折算 done/error 时会话已经从"运行中"翻成"就绪",宠物入口却只认"运行中"这一个状态 → 真实终态被 100% 挡在门外,完成瞬间永远不落地面。改为 done/error 无条件放行,残响闸只继续拦过程性事件(token/tool/cost);完成反馈也不再跟"系统通知"开关绑在一起 —— 宠物是常驻状态面板,不是通知
- **宠物角标一直显示 1 个任务在执行** — deep 任务交接给后台 Job 时 deliberately 把会话状态留在"运行中"等结果回贴补终态,但回贴路径从不复位 → 状态永久卡住:角标恒为 1、侧栏一直呼吸。修法是在回贴入口最先复位状态
- **同会话并发多个后台 Job 时,交接轮收不干净** — 收尾只摘"最近一条"交接轮,会话里同时挂多个时(实测 2 个),第二个 Job 回贴把第一条重复收尾了一遍、自己那条永远挂着 pending,那一轮在界面上一直转圈。改为收尾全部 pending 交接轮
- **卡住的会话永远合并不进后台 Job 的历史** — 复位与"能否合并历史"的判断顺序写反了,判断读到的是复位前的旧状态。已把复位提到最前
- **交接完成的瞬间误报"收工"** — 后台 Job 交接时引擎会发一个带 handoff 标记的结束事件,活其实还在后台跑。此时映射成"完成"(亮对勾)等于骗用户收工了,改为保持"工作中"

## 工程

- **存量自愈** — 启动时收尾「后台 Job 已终态、交接轮仍挂在 pending」的孤儿轮次(旧版本 bug、取消、崩溃都会留下),否则那些轮次重启也带不走、在界面上永远转圈。按 job 表与会话关联收窄范围,不做全表 JSON 扫描
- **回归测试 +4** — 锁住 handoff 映射语义,以及回贴路径的三条结构契约(收尾全部交接轮、必须复位状态、复位先于历史合并),防止以后又被改回去
- **typecheck + 66 个测试文件全绿**

---

**English**

**Release date:** 2026-12-17 (1 commit since v4.3.0)

# v4.3.1 — Closing the loop on "did it finish?"

## Fixes

- **The pet showed no reaction when a task finished** — events are folded into the conversation before being forwarded to the pet, and folding a `done`/`error` flips the conversation from "running" to "ready". The pet entry point only accepted the "running" state, so every real terminal event was rejected 100% of the time and completion never landed anywhere. Terminal events are now let through unconditionally, while the residual-event gate keeps filtering process events (token/tool/cost). Completion feedback is also no longer tied to the system-notification toggle — the pet is a persistent status panel, not a notification
- **The pet badge stayed stuck at "1 task running"** — when a deep task hands off to a background job, the session is deliberately left in "running" until the result is posted back, but the post-back path never reset it. The status stuck forever: badge stuck at 1, sidebar breathing indefinitely. It is now reset at the very top of the post-back path
- **Handoff turns not cleaned up when a conversation has several concurrent background jobs** — cleanup only picked the most recent handoff turn. With multiple pending handoffs in one conversation (2 observed in practice), the second job's post-back closed the first one a second time while its own turn stayed pending forever and spun on screen indefinitely. Cleanup now closes every pending handoff turn
- **Stuck conversations could never merge background-job history** — the reset and the "can we merge history" check were ordered backwards, so the check read the pre-reset status. The reset now happens first
- **False "done" at the moment of handoff** — when handing off to a background job the engine emits an end event carrying a handoff flag, while the work is in fact still running in the background. Mapping that to "done" (with a checkmark) told you it was over when it wasn't; it now stays in "working"

## Engineering

- **Startup self-heal** — turns whose background job already reached a terminal state but whose handoff is still marked pending (left behind by the older bug, by cancellation, or by a crash) are closed at launch — otherwise they survive restarts and spin forever. Scope is narrowed via the job table's conversation links rather than a full-table JSON scan
- **Regression tests +4** — pinning the handoff state mapping and three structural contracts on the post-back path (close every handoff turn, always reset the status, reset before the history merge) so they can't quietly regress
- **typecheck and all 66 test files green**

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.3.0...v4.3.1
