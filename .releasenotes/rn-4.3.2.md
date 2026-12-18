**发布日期:** 2026-12-18(自 v4.3.1 起 3 commits)

# v4.3.2 — 企业微信终态收口:文件发送、串台与「正在思考」残留

## 修复(企业微信)

- **文件永远发不出去** — 文件此前走被动回复通道,而 SDK 按 req_id 把回复排成串行队列、每条都要等服务端回执(固定 5s 超时)。同一条用户消息共用一个 reqId:发「正在思考…」占位帧已经用掉了它,agent 跑完再发文件时,文件帧排在该队列末尾,而被动回复窗口早已过期 —— 上传一直成功,失败只发生在最后一步,表现为「怎么试都发不出去」。改为主动推送通道(自带新 req_id,不排流式队列,不受被动窗口时效限制)
- **文件发给错误的人(串台)** — 发送目标此前依赖「最近活跃会话」这一个全局单值:A 的 agent 还在跑时 B 发来一条消息,A 的文件就会被发给 B。多用户/多群并发时必现。新增按会话 ID 精确反查目标的发送路径,工具侧优先使用它,全局值仅在拿不到会话时兜底
- **群聊消息发错地址 / 单聊 ID 被截断** — 主动推送的 chatid 单聊填 userid、群聊填群 ID,而会话键的编码里群聊前缀本身以同一前缀开头,判定顺序反了会把群 ID 当 userid 发出去;按冒号取末段还会截断含冒号的 userid。抽出统一的 ID 解析函数并加测试锁死判定顺序与解析方式
- **「正在思考…」有时候去不掉** — 流式占位气泡发出后必须补一帧 finish=true 才算收尾,但收尾代码里有三条静默 return(会话不存在 / 没有新轮次 / error 与 answer 都为空)一条 finish 都不发,气泡永久停在「正在思考」。之所以是"有时候":正常答完 answer 有值会被替换,而本轮被打断时(企微再发一条、或在桌面端点停止)被取消的轮次里两者皆空,正好落进静默分支。收尾改为幂等状态机 + try/finally 全出口兜底,任何路径都不许留悬挂占位帧
- **技能调用气泡同样会悬死** — 调用 Skill 时先发「📦 已加载技能… ⏳ 正在执行…」提示气泡,它先于占位帧记账建立,而技能路径会跳过占位帧发送,兜底判定永远不成立。提示帧现在也登记进同一个收尾账本
- **终帧失败时气泡仍卡住** — 最终收尾帧发送失败后,旧逻辑直接"另发一条普通消息":内容确实到了,但原流式气泡仍停在「正在思考」。改为先重试终帧(终帧幂等,刷新同一会话流,重试无副作用)500ms×2,再降级兜底
- **收尾可能重发上一轮的答案** — 收尾只看「最后一条轮次」,一旦本轮没有产出新轮次(空 prompt / 提前返回),会把上一轮的答案原样重发一遍。改用本轮轮次基线,只认本轮新增的轮次

## 修复(界面)

- **焦点环兜底 + 按压反馈** — 部分控件在系统强制配色/高对比下焦点环消失,补了统一的焦点可见性兜底;按钮按压时有即时反馈
- **去 AI 味配色 + 骨架屏** — 调整强调色与信息层级,减少"生成感";列表加载改用骨架屏过渡,不再闪空白
- **减少透明度开关** — 尊重系统「减少透明度」设置,开启后玻璃拟态层自动降级为实色,文字对比度不受影响

## 工程

- **企微回归测试 +15** — ID 解析(单聊/群聊/含冒号/顺序)、看门狗存在性与启停、入站帧刷新判活真值、发送前自愈重连、占位帧 finish 状态机四条结构契约(幂等收尾、发出即记账、skill 帧跨方法登记、终帧重试先于另发),防止回归
- **typecheck + 全部 67 个测试文件绿**

---

**English**

## Fixes (WeCom)

- **Files could never be sent** — file delivery went through the passive reply channel, but the SDK serializes replies per req_id and waits for a server receipt on each (fixed 5s timeout). One user message shares one reqId: the "thinking…" placeholder frame already consumed it, so by the time the agent finished and the file frame entered the queue, the passive reply window had long expired — upload always succeeded, only the final step failed. Delivery now uses the proactive push channel (own req_id, not queued behind streaming, no passive-window limit)
- **Files delivered to the wrong chat** — the target was a single global "most recently active chat" value: while A's agent was running, one message from B would re-point it, and A's file went to B. Inevitable with concurrent users/groups. Added a send path that resolves the target from the conversation ID; tools prefer it, the global value remains only as a fallback
- **Wrong address for group chats / truncated user IDs** — proactive push fills chatid with the userid for DMs and the group id for groups, but the group prefix inside the session key shares the same leading token, so the check order could send a group id as if it were a userid; splitting on ":" also truncated userids containing colons. Extracted a unified ID resolver with the ordering and parsing locked by tests
- **The "thinking…" bubble sometimes never went away** — a streaming placeholder must be closed with a finish=true frame, but the closing code had three silent returns (conversation missing / no new turn / both error and answer empty) that emitted no finish at all, leaving the bubble spinning forever. It was "sometimes" because a normal answer replaced the bubble, while an interrupted turn — a new message from WeCom or Stop clicked on desktop — cancels with both fields empty, falling exactly into the silent branch. Closing is now an idempotent state machine with a try/finally safety net: no exit path may leave a placeholder hanging
- **Skill invocation bubbles could hang too** — invoking a Skill first emits an "📦 skill loaded… ⏳ running…" bubble that predates the placeholder ledger, while the skill path skips the placeholder send, so the safety-net condition never held. The skill bubble now registers into the same ledger
- **Bubble stuck when the final frame failed** — on final-frame failure the old code just sent a separate plain message: content arrived, but the original streaming bubble kept spinning. It now retries the finish frame first (finish frames are idempotent — same stream refreshed, retries are side-effect free) at 500ms×2 before degrading to the fallback
- **Closing could resend the previous turn's answer** — the closing logic only looked at the last turn; when a dispatch produced no new turn (empty prompt / early return), the previous turn's answer was resent verbatim. It now uses the turn-count baseline and only accepts turns produced by this dispatch

## Fixes (UI)

- **Focus-ring fallback + pressed feedback** — some controls lost their focus ring under forced colors / high contrast; a unified visibility fallback is now in place, and buttons give immediate pressed feedback
- **De-AI-flavored palette + skeleton screens** — accent and hierarchy tuned to feel less generated; list loading transitions use skeletons instead of flashing blank
- **Reduce-transparency toggle** — the system "reduce transparency" setting is now respected: glass layers degrade to solid fills with text contrast preserved

## Engineering

- **WeCom regression tests +15** — ID resolution (DM/group/colon/order), watchdog existence and start/stop, inbound-frame liveness refresh, self-healing reconnect before send, and four structural contracts on the finish state machine (idempotent close, ledger on emit, cross-method skill registration, retry-before-fallback) so they can't quietly regress
- **typecheck and all 67 test files green**

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.3.1...v4.3.2

