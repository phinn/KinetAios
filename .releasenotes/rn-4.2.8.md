**发布日期:** 2026-12-08(自 v4.2.7 起 25 commits)

# v4.2.8 — 进化闭环:证据闸 / 追溯选择 / 化石竞争与净化 / 成本感知

## 新功能
- **进化选择压力可真** — Direct 引擎的 V5 进化层接上证据闸:任务成功结算前必须通过契约断言核验,未核验的"交付"不再产生进化信号;失败按错误类型(tool / plan / env / context / model / user / unknown)区分并定向突变,工具超时和计划错误不再走同一套随机漂移
- **意图账本与可执行契约** — 会话头部新增意图条:展示当前目标、验收契约与逐条判定的断言证据;完成声明不再相信口头结论,`intent_done` 从事件流核对证据(改过文件必须有通过的诊断/测试/视觉验收记录,否则拒绝完成)。断言 DSL 抽成共享模块,意图账本同时覆盖 V3/V4/V5 三个引擎
- **追溯选择 + 化石竞争与净化** — 进化不再只看单步成败:结算体检回溯整条轨迹,成功只沉积真正起作用的动作;同一签名多份化石竞争上岗,连续 miss 的化石退役;失败信号进入 lesson 抽取,用户纠正/重问写回基因与化石,连续否决的配子出池留疤
- **成本感知选择** — 同等成功率下更便宜的路线胜出:化石重放、配子选择、bench 全部成本感知;修复"0 成功高步数模板 cost=0 反被当最便宜"的排序反转
- **仓库索引槽位兜底** — 路径槽位填充失败时借仓库索引(语义地图/glob)兜底,重放命中率提升
- **离线评测任务集 runBench** — 新增离线 bench,失败用例注入结算体检,进化效果可离线回归
- **仓库级疤痕横向遗传** — 整仓教训(如反复踩过的坑)横向遗传给新支系,老支系带疤不换血改用个体 scarNote,避免永久失去换血资格
- **Trust Dial v1 + 轨迹反事实对比** — 动作信任分级可查(只读/可回滚/不可逆/系统级),轨迹支持反事实对比分析

## 修复
- **化石重放覆写注册表档案(严重)** — 重放的槽位填充此前直接改写注册表里的活模板对象,污染跨进程落盘永久生效;现在入口深克隆,槽位写入全落私有副本,档案不可变
- **截断 shell 证据误判通过** — 输出超限截断丢失 `[exit:N]` 标记时,outcome 兜底误判为 ok;现在截断标记两侧一致性回收 + 兜底收紧,宁可误拦不放水
- **断言基准被无关失败劫持** — 断言此前绑定"任意 shell",无关命令失败会翻红;改绑最后一个退出码为 0 的 shell
- **意图证据跨轮顶包** — 上一轮遗留的 answer 证据会顶包当前轮;answer 类证据只认当前轮,编辑/验证证据仍跨轮有效
- **化石沉积/收敛判定口径** — 累计成功率永远到不了 0.8,改用支系近窗口径(方向保守,只会少存不错存)
- **新化石模板饿死** — untried 模板此前按 bornAt 排序被 slice 淘汰;现在乐观置顶保证至少一次探索,沉积淘汰保护不被砍掉
- **多意图预算双计** — spent 口径改时间片:预算窗口为意图创建到下一意图创建之间,多意图并存不双计,预算硬闸不被别意图烧钱顶爆
- **H9 测试偶发翻车** — untried 置顶语义变化后,跨毫秒 bornAt 平局导致 3 !== 1;测试进入已试同口径,压跑 40 轮零失败
- **取消后界面抖动** — 冻结期去重重建 + viz 卡片高度死区 1px→2px;冻结签名拼入会话 id,冻结期切会话不再误用旧签名
- **硬额度 429 重试** — 硬额度 429 不再盲目重试;子任务/V5 工具事件补全遥测

## Engineering
- **release 流程防复发** — 本次 v4.2.8 首次打 tag 未 bump package.json 导致产物全为 4.2.7 命名,删除坏 release 重打;pre-tag-check 已覆盖版本号三处同步(pending 改动也算),README 版本由 workflow 自动跟进
- 补齐 v4.2.7 双语 release note,workflow 优先读取 `.releasenotes/`

---

**English**

# v4.2.8 — Evolution loop: evidence gate / retrospective selection / fossil competition & hygiene / cost awareness

## New
- **Real selection pressure** — the V5 evolution layer of the Direct engine now routes through an evidence gate: task settlement requires contract assertions to pass, so unverified "deliverables" no longer produce evolution signal; failures are classified by error kind (tool / plan / env / context / model / user / unknown) and trigger targeted mutation, so a tool timeout no longer drifts like a planning mistake
- **Intent ledger & executable contracts** — a new intent bar in the conversation header shows the current goal, acceptance contract, and per-assertion judged evidence; completion claims are verified against the event stream (`intent_done` refuses without passing diagnostics / tests / visual acceptance after file changes). The assertion DSL is a shared module; the ledger covers V3/V4/V5 engines alike
- **Retrospective selection + fossil competition & hygiene** — evolution no longer judges single steps: settlement audits the whole trace and only deposits actions that actually worked; multiple fossils per signature compete, consecutively missing ones retire; failure signals feed lesson extraction, user corrections/re-asks write back to genomes and fossils, and repeatedly rejected gametes leave the pool with a scar
- **Cost-aware selection** — at equal success rate the cheaper path wins: fossil replay, gamete selection, and bench are all cost-aware; fixes the inversion where a zero-success high-step template scored cost=0 and ranked cheapest
- **Repo-index slot fallback** — path slot filling falls back to the repository index (repo_map / glob) when the exact path is missing, improving replay hit rate
- **Offline eval suite (runBench)** — a new offline bench injects failing cases into settlement audits so evolution progress can be regression-tested offline
- **Repo-level scar horizontal inheritance** — whole-repo lessons are inherited horizontally by new lineages; scarred old lineages keep individual scarNotes instead of permanently losing blood-swap eligibility
- **Trust Dial v1 + counterfactual trace compare** — action trust levels (read-only / rollback-able / irreversible / system-level) are queryable, and traces support counterfactual comparison

## Fixed
- **Fossil replay overwrote the registry archive (critical)** — slot filling during replay previously mutated the live template object in the registry, and the pollution persisted to disk across processes; replay now deep-clones at entry and all slot writes land on a private copy — the archive is immutable
- **Truncated shell evidence judged as pass** — when output truncation dropped the `[exit:N]` marker, the outcome fallback misjudged failures as ok; truncation markers are now reconciled on both sides and the fallback tightened (prefer false alarms over letting failures through)
- **Assertion baseline hijacked by unrelated failures** — assertions previously bound to "any shell"; an unrelated command failure flipped them red. They now bind to the last shell that exited 0
- **Cross-turn intent evidence** — a leftover answer from the previous turn could stand in for the current one; answer-kind evidence now must come from the current turn while edit/verification evidence still spans turns
- **Fossil deposit / convergence semantics** — cumulative success rate could never reach 0.8; both now use the lineage recent-window (conservative direction: stores less, never wrong)
- **New fossil starvation** — untried templates previously ranked by bornAt and got sliced away; they now optimistically rank first to guarantee at least one exploration, and deposit-time pruning protects them from the slice
- **Multi-intent budget double counting** — spent is now computed per time slice: a budget window spans from an intent's creation to the next intent's creation, so coexisting intents no longer burn each other's budget or trip the hard gate
- **H9 test flake** — after the untried-first change, a same-millisecond bornAt tie flipped 3 !== 1 across a millisecond boundary; the test now puts both templates in the tried pool, 40 stress runs clean
- **UI jitter after cancel** — freeze-period dedup rebuild + viz card height deadzone 1px→2px; the frozen signature now includes the conversation id so switching sessions mid-freeze no longer reuses the stale one
- **Hard-quota 429 retries** — hard-quota 429s are no longer retried blindly; sub-agent / V5 tool events now carry complete telemetry

## Engineering
- **Release process hardening** — the first v4.2.8 tag shipped without bumping package.json, so every artifact was named 4.2.7; the bad release was deleted and retagged. pre-tag-check now covers the three-way version sync (including pending changes), and README versions are auto-followed by the workflow
- Backfilled the bilingual v4.2.7 release note; the workflow now prefers `.releasenotes/`

---

Part of the Kinet family — 22 apps, all live: https://phinn.github.io/kinetapp/index.html
Kinet 家族成员 —— 22 个应用,全部在架: https://phinn.github.io/kinetapp/index.html

**Full Changelog**: https://github.com/phinn/KinetAios/compare/v4.2.7...v4.2.8
