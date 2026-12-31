**发布日期:** 2026-12-31(自 v4.3.2 起 52 commits)

# v4.3.3 — 工程底座补齐 + 团队协作成型 + 界面重排与工具瘦身

## 新功能

- **Agent 团队(团队进化 1~6)** — 从「一个要求 → 自动组队」跑通全链路:14 个内置角色库(开发/营销/内容/调研等,支持用户级与项目级自定义覆盖)、四套团队模板与 `assemble_team` 一键组队、成员工具包按角色分层(只读/研究只给只读工具,视觉加浏览器与截图,开发可写但隔离在独立 git worktree + 沙箱里)、编排闭环(评审打回/failed、交付物落盘与摘要、团队级预算与统计)、成员间协作(受控黑板写、成员提问由宿主转发、跨阶段结构化 handoff)、产品化与可观测(`/team` 一键组队、团队面板总览、项目级自定义模板、团队级 OTLP、角色/模板使用统计)
- **登录门禁** — 本地口令保护(用户名 + scrypt 口令散列、防爆破阶梯节流、锁定后 213 个 IPC handler 全拒、四类侧门封堵、登录窗接管首屏),支持空闲自动锁与系统钥匙串自动解锁;功能与系统设置相互隔离,保存普通设置不会碰凭据
- **本机安全与审批** — 审批五档 + 命令前缀白名单;「自动」档改为真正的持久自动(不二次确认、不 30 分钟回落、不强制弹高危),胶囊改为下拉菜单直选;完全访问授权二次确认并随设置持久化,过期/缺失自动回落
- **可观测与配额** — OTLP/HTTP 导出(span 树 + 指标:LLM 用量/成本、上下文分节、工具计数与耗时直方图、审批等待;失败落盘续传);上下文账单按六节计量 token 与窗口利用率;工具输出 token 预算随模型窗口伸缩,按工具配额 spill;图片 token 按尺寸估算;模型能力目录(窗口/压缩线/价格/最大输出按模型走)
- **自动化能力** — 生命周期 hooks(PreToolUse / PostToolUse / SessionStart / UserPromptSubmit / TurnEnd,hook 输出按不可信数据包裹);运行中多条输入排队(steer/修正 FIFO + chip 撤回);首轮/每 6 轮自动标题建议(一键采纳,不覆盖用户命名);Guardian 影子自动审批
- **MCP** — 项目级 `.mcp.json` 按 cwd 向上发现,内容 hash 信任闸,换项目自动断旧连新;能力声明后暴露 `mcp_resources` / `mcp_prompts`
- **性能与上下文** — 按需工具检索(tool_search / tool_help 渐进披露,结果按 schema token 预算排名装填,激活顺序稳定);文件搜索快照 + 模糊匹配(per-cwd、mtime+TTL 失效);记忆注入按节预算、记忆检索向量按代缓存;压缩失败可见化 + 摘要模型回退;子代理预算(默认 20 轮 / 20 万 token / $1 封顶,结算事件落库与 OTLP);技能发现边界(大文件按头部解析、每根上限、符号链接越界拒绝);数据库体积治理(auto_vacuum 增量回收、体检、手动压缩、孤儿清理)

## 界面

- **右侧停靠区** — 文件 / Git / 规则 / 预览 / Team 面板统一收进对话右侧一块可拖拽调宽的分屏区,对话与输入框始终留在左侧,再点当前 tab 或 ✕ 收起;宽度记忆
- **顶栏整洁化** — 引擎与目录从带底色胶囊改为安静文字(hover 才浮起浅底),面板 tab 去掉容器底块与默认阴影,与操作图标统一 28px 扁平规格,标题行收敛为 46px 单行
- **界面层级重排** — header 单行化、composer 高级项收进折叠面板、外观设置折叠、首启示例;设置页新增「工具」标签页:按 12 个细分组列出全部工具,逐个/整组开关、筛选与 token 估算,关闭的工具立即从请求、目录、子代理工具包与 codemode 脚本里移除
- **工具瘦身** — 工具懒加载统一到所有引擎:codemode 嵌套声明只展开核心工具签名,扩展工具按组给名字索引(139 个内置工具声明从 27.6k 字符压到 5.5k);V5 引擎接入同一套工具目录;团队子代理不再固定关闭懒加载

## 修复

- **引擎胶囊点击死路** — `showPicker` 对 hidden 元素必抛错、回退分支又被全局 `[hidden]` 样式压死;打开前先解除 hidden 并同步恢复
- **顶栏图标塌成小点** — svg 宽高被样式覆盖,统一钉死 14px 并禁止压缩
- **Agent Chrome 启动后立即退出** — app 重启后丢失已存活 Chrome 的句柄,又去拉第二个实例撞 profile 锁;新增三级兜底认领已存活实例
- **拒绝/拦截不再算工具失败** — 工具结果分五档(ok/error/aborted/denied/blocked),用户拒绝与策略拦截不计入错误率与教训抽取
- **快照截断可见化** — grep/glob 明确提示只扫了前 2000 个文件或命中封顶;发起模型请求前再查一次排队 steer
- **安全加固** — 门禁覆盖所有 IPC 时序、登录窗禁 DevTools/右键、锁定态清待处理决策、隐藏窗口补内存图谱;停止/取消路径不再残留占位消息

## 工程

- 全量 **105 个测试文件**通过;新增团队(6 组)、登录门禁、工具目录/懒加载/开关、OTLP、上下文账单、审批、沙箱、hooks、队列等回归测试
- `npm run typecheck` / `npm run build` 全绿

---

**English**

## New features

- **Agent teams (team evolution 1–6)** — the full "one requirement → auto-assembled team" loop: a library of 14 built-in roles (dev / marketing / content / research, with user- and project-level overrides), four team templates and one-call assembly via `assemble_team`, per-role toolkits (read-only for research, browser + screenshots for visual, writable for dev inside a dedicated git worktree and sandbox), an orchestration loop (review bounce / failed, deliverables with summaries, team-level budget and stats), member collaboration (controlled blackboard writes, member questions relayed by the host, structured cross-stage handoffs), and productization/observability (`/team` one-liner, team panel overview, project-level custom templates, team-level OTLP, role/template usage stats)
- **Local login gate** — username + scrypt-hashed passphrase, brute-force backoff, all 213 IPC handlers rejected while locked, four side doors closed, login window taking over the first screen; optional idle auto-lock and OS keychain auto-unlock; keeps credentials separate from ordinary settings saves
- **Security and approvals** — five approval modes plus command-prefix allowlist; the "Auto" mode is now truly persistent (no second confirmation, no 30-minute fallback, no forced high-risk prompt) and the pill is a direct dropdown; full-access grants require confirmation and persist across restarts, falling back automatically when expired/missing
- **Observability and budgets** — OTLP/HTTP export (span trees + metrics: LLM usage/cost, context sections, tool counters and latency histograms, approval wait; spool + retry on failure); a per-request context ledger measuring tokens and window utilization across six sections; tool-output token budgets scaling with the model window and per-tool quotas; image tokens estimated from dimensions; a model capability catalog (window / compaction line / pricing / max output per model)
- **Automation** — lifecycle hooks (PreToolUse / PostToolUse / SessionStart / UserPromptSubmit / TurnEnd, with hook output wrapped as untrusted data); queueing multiple inputs while a turn is running (steer/correction FIFO + chip withdrawal); automatic title suggestions (first turn and every 6 turns, one-click adopt, never overwrites a user-set title); Guardian shadow auto-approval
- **MCP** — project-level `.mcp.json` discovered upward from cwd, content-hash trust gate, automatic reconnect when switching projects; `mcp_resources` / `mcp_prompts` exposed once servers declare the capabilities
- **Performance and context** — on-demand tool retrieval (progressive disclosure via tool_search / tool_help, results ranked and packed under a schema token budget, stable activation order); file-search snapshots with fuzzy matching (per-cwd, mtime+TTL invalidation); per-section memory injection budgets and generational vector caching; visible compaction failures with model fallback; sub-agent budgets (default 20 turns / 200k tokens / $1 cap, settlement events recorded and exported via OTLP); skill discovery boundaries (large files parsed from headers only, per-root caps, symlink escape rejected); database size management (incremental auto_vacuum, health check, manual compaction, orphan cleanup)

## UI

- **Right-side dock** — files / Git / rules / preview / team panels share one resizable split pane docked to the right of the conversation; the chat and composer stay on the left, and clicking the active tab again or ✕ collapses it; width is remembered
- **Cleaner header** — engine and directory pickers are quiet text instead of filled pills (subtle fill on hover), panel tabs drop their container block and default shadows and match the 28px flat icon buttons, and the title row collapses to a single 46px line
- **Layout hierarchy pass** — single-row header, composer advanced options folded, appearance settings folded, first-run example; a new "Tools" settings tab lists every tool across 12 fine-grained groups with per-tool and per-group switches, filtering and token estimates — disabled tools disappear immediately from requests, the catalog, sub-agent toolkits and codemode scripts
- **Tool slimming** — lazy tool loading unified across engines: codemode nested declarations expand only core tool signatures with extended tools indexed by group (139 built-in tools shrink from 27.6k to 5.5k characters), the V5 engine uses the same catalog, and team sub-agents no longer hard-disable lazy loading

## Fixes

- **Engine pill click dead end** — `showPicker` always throws on a hidden element and the fallback was suppressed by the global `[hidden]` rule; the element is now un-hidden before opening and restored on fallback
- **Header icons collapsing to specks** — svg dimensions were overridden by CSS; now pinned to 14px with shrink disabled
- **Agent Chrome exiting right after launch** — after an app restart the handle to a still-running Chrome was lost and a second instance collided with the profile lock; a three-level fallback now adopts the live instance
- **User denial / policy blocks no longer count as tool failures** — tool results carry five states (ok/error/aborted/denied/blocked); denials and intercepts are excluded from error rates and lesson extraction
- **Visible snapshot truncation** — grep/glob explicitly report when only the first 2000 files were scanned or matches were capped; queued steers are checked once more right before the model request
- **Security hardening** — gate covers all IPC timing paths, DevTools/context menu disabled in the login window, pending decisions cleared on lock, memory graph restored for hidden windows; stop/cancel paths no longer leave placeholder messages behind

## Engineering

- All **105 test files** pass; new regression tests for teams (6 suites), the login gate, tool catalog/lazy loading/switches, OTLP, context ledger, approvals, sandbox, hooks, queue and more
- `npm run typecheck` and `npm run build` green

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.3.2...v4.3.3
