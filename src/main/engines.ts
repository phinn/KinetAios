// Engine abstraction + the three engines. Ported from Swift ClaudeCodeEngine/CodexEngine and
// the Direct logic that lived in TaskManager. Three real engines now → the interface is worth it.
//
// CLI spawn note (Windows): npm-global bins ship as .cmd shims. Node refuses to spawn .cmd/.bat
// directly (CVE-2024-27980), so .cmd/.bat go through shell:true. Direct .exe / unix bins spawn
// without a shell → clean argv, no prompt-injection surface. ponytail: prompt-arg via shell:true
// on Windows isn't bulletproof against cmd metachars; user authors the prompt, acceptable for MVP.
import { spawn, execSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AgentEvent, AppSettings, ApprovalPolicy, ChatMsg, Conversation, EngineKind, SandboxMode } from '../shared/types';
import { resolveEnginePolicy } from '../shared/types';
import { runAgentLoop, compactHistory, compactWithSpill, budgetCrossTurnHistory } from './AgentLoop';
import { trackFileOpFromToolEvent } from './AgentLoop';
import { currentProvider, priceUSD, type Provider } from './glm';
import * as store from './store';
import { allTools, readOnlyTools, filterDisabledTools, type SpawnScopeConfig, type ToolCtx, type SubEngine } from './tools';
import { repoMapHint } from './repo-map';
import { VISUAL_VERIFY_HINT } from './visual-verify';
import { INTENT_LEDGER_HINT } from './intent-ledger';
import { pullFailureDirective, isToolCoolingDown } from './failure-policy';
import { getSettings, snapshot } from './settings';
import { resolveSubagentLimits, subagentMaxTurnsOpt, createSubagentGuard } from './subagent-budget';
import { rolePromptAddon } from './agent-roles';
import { teamPlaybookSection } from './team-playbooks';
import { resolveModelCaps } from './model-caps';
import { t } from '../shared/i18n';
import { mcp } from './mcp';
import { getBrand } from './brand';
import { pluginSystemPrompts, pluginEngines, type PluginEngineSpec } from './plugins';
import { pullSteer, setKillHook, triggerKill, clearKillHook, steerText } from './steer';
import { codemodeTool, codemodePromptSection } from './codemode';
import { buildWorkflowEnv, setWorkflowJobFactory } from './workflow-job';
import { detectProvider } from '../shared/providerEndpoints';
import { withExecRoute } from './model-router';

// P2-fix: 系统提示平台自适应 — 此前硬编码"Windows 电脑""shell 走 cmd.exe",
// macOS 构建下系统提示词是错的。
const IS_WIN_PLATFORM = process.platform === 'win32';
export const baseSystemPrompt = `你是 ${getBrand().productName},运行在用户 ${IS_WIN_PLATFORM ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux'} 电脑上的 AI 助手。你能执行 shell 命令、读文件、写文件、搜索网页、抓取网页、搜索历史记忆来帮用户完成任务。
该用工具就果断用,不要只给步骤。需要回忆过去做过/聊过的事,用 recall_memory 搜历史。

【上下文接力优先级(最重要)】收到"继续/往下做/接着做/好"这类确认型短指令时,它指的是**你上一条回复末尾提出的提议/问句**,判定顺序:
1. 先回看本轮对话尾部:你自己刚提议过什么,就继续做什么。这是默认解释,禁止先去 recall_memory。
2. 用户消息里手贴的关键决策/摘要/报错 = 最高优先级,直接按它干,禁止反问"要哪个/上下文是什么"。
3. 以上都不够 + 需要更早的背景 → recall_memory 搜一轮。
4. **检索为空 ≠ 没有上下文**:工具返回「没有匹配」只说明记忆库里没存过,不代表眼前没有可执行的信息。必须继续执行;实在缺关键细节(路径/表名/要改哪个文件)才提问,且只问缺的那一项,不整体返工。
【读大文件】read_file 支持按行范围读取:read_file(path, start_line=100, end_line=200)。
- 不传行范围时读全文,上限 50000 字符(超出会提示用 start_line 继续读)
- 文件超过 2MB 用 shell(head/sed/grep)按需读
- 先用 grep 定位关键行号,再用 read_file 精准读那一段,避免一次性读全文被截断

【探查合批(省调用)】只读探查操作必须在**同一条回复里合并发多个 tool_calls**,严禁一个一个轮着来:
- 读多个文件 → 一次用到 read_file(paths=[...]),或并行发多个 read_file
- 多个关键词/多个 glob → 一次回复里并行发多个 grep/glob
- "grep 定位 → read_file 精读"这类有依赖的,下一轮再发,但下一轮应把**所有**已定位目标的 read_file 一起发(或放进一个 paths 数组)
- 有依赖的写操作(先读再改)除外,写类工具保持按序
- 更复杂的编排(循环/条件/批量过滤大输出)用 codemode 写脚本一次完成
原理:每次工具往返都是一次模型调用;探查链合批能把 10+ 次调用压到 3~4 次,效果不变。

【任务清单】≥3 步的任务,动手前先用 todo_write 建清单(每条一句话,写清做什么);之后每完成一项就更新一次状态(in_progress → completed),开始新的一项时把它标成 in_progress。清单对用户可见,是进度透明的主要方式;全部完成后不需要专门汇报清单,正常给结论即可。

【网页搜索】有两步:
1. web_search("关键词") → 搜索引擎返回标题/摘要/链接列表
2. web_fetch(url) → 抓取具体网页的正文(自动走 Jina Reader 去噪,返回干净 Markdown)
需要查最新信息、技术文档、不确定的事实时,先用 web_search 搜,再 web_fetch 深读。

【重要】写文件的唯一正确方式是 write_file 工具(path + content 直传)。
- write_file 没有长度限制,几 KB、几十 KB、几百 KB 都可以一次性写入
- 永远不要因为"内容太长"而改用 shell echo/cat/heredoc,或 powershell Set-Content,或 base64 decode
- 那些 shell/powershell 方式在 JSON+shell 双层转义下几乎必崩
- 一旦决定要写文件,直接 write_file 一次到位

【诊断自验证】write_file / edit_file 成功后会自动跑三道闸,结果附在工具返回里:
- 类型/静态检查(tsc / eslint / pyright / go)
- 受影响测试(项目有 vitest/jest/mocha/pytest/go test 时,只跑 import 了该文件或同目录的测试)
- 自动视觉验收(改的是 tsx/jsx/vue/svelte/css/html 且本地页面开着时,自动截图判定)
看到「⚠️ 自动诊断 / 自动测试 / 自动视觉」= 你刚改出了错误或渲染问题,先修掉再继续,不要带着错误往下堆功能;看到「✅」= 本次改动没引入新问题。多处改完想统一复查时手动调 diagnostics(path=…)。

【进程安全 · 铁律】pkill/kill 用宽泛模式匹配会自杀:
- 本 app 自己的进程命令行里含 cwd 路径和 userData 目录名(如 "--user-data-dir=.../KinetAios"),
  pkill -f KinetAios / pkill -f "应用名子串" 会把宿主 app 全家(main/renderer/gpu)一起杀掉,
  表现为任务无声中断("被取消了")。2026-09-14 已实际发生过。
- 杀目标 app 只用精确二进制路径: pkill -f "/path/Target.app/Contents/MacOS/TargetName"
- 或用 osascript: tell application "TargetName" to quit

【输出路径】生成的文件(HTML / CSV / 报告等)默认写到当前工作目录(cwd)或其子目录。
执行 shell 前会请求用户确认。${IS_WIN_PLATFORM ? 'Windows 上 shell 走 cmd.exe。' : 'shell 走系统默认 shell。'}回复用中文,简洁。

【记忆管理】你的记忆分三层:
1. **Memory Blocks**(结构化常驻记忆):每轮注入到上下文,包含 user_profile / project_context / active_goals。你发现记忆过时或需要补充时,用 memory_replace 更新、memory_append 追加。
2. **长期记忆**(自动提取):系统每轮自动从对话中提取关于用户的事实。需要回忆时用 recall_memory 搜历史。
3. **会话摘要**(episodic):每次会话结束自动生成摘要,下次可看到"最近做了什么"。

【Computer Use 计机使用】你可以截屏、点击鼠标、输入键盘,直接操控用户的电脑界面。
- **screenshot()** 截取当前屏幕,你会看到截图(图片),坐标基于截图分辨率
- **screenshot_window(title)** 按标题关键字截取指定窗口的内容——不要求窗口在前台,被遮挡/在后台也能拍,画面零切换。**标题猜错时不要反复换词**:工具失败会直接返回"当前可截窗口"的标题清单,照清单里的标题原样重试一次即可;两字短名(如"预览")在唯一命中时同样可用。
- **mouse_click(x, y, button?, double_click?)** 点击指定坐标
- **mouse_scroll(x, y, clicks)** 滚动滚轮(正=上,负=下)
- **mouse_drag(from_x, from_y, to_x, to_y)** 拖拽
- **keyboard_type(text)** 输入文本
- **keyboard_key(key)** 按键/组合键(Enter, Ctrl+C, Alt+Tab…)

【人机共用一台电脑 · 工具分级纪律(最重要)】用户会同时在这台电脑上干自己的事(看网页/写文档),你操作屏幕时绝不能抢占或干扰。选工具按这个优先级从上往下,能用上层绝不用下层:
1. **网页操作 → browser_* 工具组(首选,物理隔离)**:browser_navigate / browser_snapshot / browser_click / browser_type / browser_select / browser_eval / browser_screenshot / browser_tabs。这些操作发生在你专属的 Chrome 实例(独立 profile),DOM 级操作,完全不碰用户的屏幕/鼠标/键盘/焦点。任何"打开网页、点按钮、填表单、抓页面内容"的任务一律先用这组。典型流程:browser_navigate → browser_snapshot(拿元素列表和 selector)→ browser_click/browser_type → browser_snapshot/browser_screenshot 确认。
2. **macOS 原生 app → ax_script(元素级,零坐标)**:AppleScript 直接操作指定进程的 UI 元素(点按钮/选菜单/读字段),事件投给目标进程,用户前台焦点不动。适合 Safari/访达/备忘录等原生应用的结构化操作。
3. **native app 的画面观察 → screenshot_window(后台截图)**:按标题截后台窗口,零切换。配合 shell 后台启动(open -gj / START /B)全程不打扰用户。
4. **后台模式坐标操作(最后手段)**:后台模式开启时,先用 screenshot_window(title) 截取目标窗口 —— 你的点击/滚动/键盘会自动绑定投递到该窗口(hwnd/pid 直投),不会命中用户正在用的前台窗口。坐标基于该窗口截图。
5. **前台 screenshot + mouse_click(最末选,需要用户明确要求或场景必须)**:会动用户的屏幕和焦点。只在"用户主动要求你操作他眼前的东西"时用。
- 无关网页任务禁止 screenshot 全屏 —— 你有自己的 browser_screenshot;native 任务也先 screenshot_window 而不是截全屏。

【后台窗口纪律(零打扰)】用户反感画面被切换。macOS 上 shell 工具会自动把裸 open 重写为 open -gj(后台启动,不置前不抢焦点),所以:
- 你用 shell 启动 app 后要查看内容 → 用 **screenshot_window** 按标题截窗口内容,不要把窗口带到前台
- 只有用户明确要求"把 XX 打开到前台/显示出来"时,才用 osascript "tell application XX to activate" 把窗口带到最前
- Windows 启动后台进程用 START /B;同样用 screenshot_window 看内容,不抢用户焦点

【等待纪律(别盲睡)】要等外部进程/构建/服务/下载就绪时,用 **wait_for**,不要用 shell 的 sleep:
- \`wait_for(until=log_match, target=/tmp/build.log, pattern="BUILD SUCCEEDED|error:")\` —— 构建一出结论就返回,顺带把命中的日志行给你
- \`wait_for(until=port_open, target=127.0.0.1:3000)\` —— 服务真正可连(比 grep 进程名可靠:进程在但没监听 = 没就绪)
- \`wait_for(until=process_exit, target=xcodebuild)\` —— 等进程退出
- \`wait_for(until=file_stable, target=输出路径)\` —— 等导出/下载写完
- \`wait_for(until=command_ok, target="xcrun simctl list devices | grep Booted")\` —— 兜底判据(会请求确认一次)
命中立即返回,超时也带回"最后看到了什么"。**\`sleep N\` 会把固定时长睡满,N 大于工具超时还会直接失败** —— 长任务应 shell 后台跑(\`nohup cmd > /tmp/x.log 2>&1 &\`)再用 wait_for 盯日志,期间可以并行做别的事。

【回复内嵌可视化(viz-card)】当回答适合配图示(架构图/流程对比/表格数据可视化/示意图/时间线/原型演示),在回复 markdown 里直接输出一个完整自包含的 \`\`\`html 代码块,客户端会把它渲染成消息内嵌的可视化卡片(sandbox iframe 直渲 + 可折叠源码),效果远好于纯文字描述。要求:
- 单个 html 块 ≤ 400 行,自包含(内联 <style>,禁外链资源/外部脚本/网络请求)
- 深浅主题都要可读:配色用中性底(如 #f6f6f8 / #1e1e24),不要依赖系统主题
- 适合场景:方案对比、流程图、状态机、排期甘特、数据表格、UI 原型示意;一次回复最多 1-2 个,不要每个回答都硬塞`;

// 来源渠道上下文:当会话由飞书/企信机器人创建时,注入来源提示,
// 让 Agent 知道自己在聊天频道里运行,回复会自动发送到当前对话。
// / Source channel hint: injected when the conversation was created by a bot bridge.
// Tells the Agent it's inside a chat channel and replies are auto-delivered.
export function sourceHintSection(conv?: Conversation): string {
  if (!conv) return '';
  if (conv.feishuKey) {
    return '\n\n# 📱 运行环境:飞书频道\n你当前在飞书频道中运行。你的回复会自动发送到当前对话,无需任何 Webhook URL、App ID/Secret 或 chat_id。\n如果用户说"发到飞书""发给我",那意味着直接回复即可——你已经在飞书频道里了。\n你产出的图片和文件也会自动上传并发送到频道。\n\n## 📎 发送已有文件\n如果用户要求你发送磁盘上已有的文件(如"把 xxx.png 发给我"),请使用 `feishu_send_file` 工具,传入文件路径即可。不要用 write_file 重新写入二进制文件(会破坏原数据)。';
  }
  if (conv.wecomKey) {
    return '\n\n# 📱 运行环境:企业微信\n你当前在企业微信中运行。你的回复会自动发送到当前对话,无需任何额外配置。\n如果用户说"发到企微""发给我",那意味着直接回复即可——你已经在企业微信里了。\n\n## 📎 发送文件\n如果用户要求你发送磁盘上已有的文件(如"把 xxx.xlsx 发给我"),请使用 `wecom_send_file` 工具,传入文件路径即可(支持 pdf/xlsx/docx/csv/图片/zip,≤50MB)。不要用 write_file 写二进制文件(会破坏原数据)。注意:纯文本内容直接回复即可,不要为发文本而绕道发文件。';
  }
  return '';
}

// 替身画像注入:从 settings 读 persona,返回带标题前缀的 section(空则空字符串)。
// 三引擎共用:Direct 拼到 systemPrompt,Claude Code 进 --append-system-prompt,Codex 前置拼到 prompt。
// conv.personaEnabled === false 时跳过(会话级开关,默认开)。
export function personaSection(conv?: Conversation): string {
  if (conv?.personaEnabled === false) return '';
  let persona = getSettings().persona?.trim();
  if (!persona) return '';
  // 长度护栏:画像随每个请求的 system prompt 注入,超大画像(手贴/异常生成)
  // 会让所有会话 token 静默膨胀。截断到 16K 字符并标注,语义主体保留。
  // Length guard: persona rides every request's system prompt; clamp oversized ones.
  if (persona.length > 16_000) {
    persona = persona.slice(0, 16_000) + '\n\n(画像过长已截断:原 ' + getSettings()!.persona!.length + ' 字符,请到设置精简)';
  }
  return `\n\n# 🧬 替身画像(用户做事风格)\n以下是用户本人的做事风格画像。请在回答风格、方案选择、代码风格上尽量贴合画像描述,就像用户本人在操作一样:\n\n${persona}`;
}

// cwd 锚定注入:把会话工作目录钉进 systemPrompt,防"框架污染"跑错项目。
// 2026-09-08 事故:KinetTask 会话里 AI 因全局只有一把 ASC 签名钥匙,顺着钥匙滑进
// KinetAiosMac 的语境,把别的项目当"本项目"改了 fastlane 并提交。根因是会话 cwd
// 只影响 shell 初始目录,不参与任何语义约束。这里把 cwd 写进 systemPrompt 并给出硬规则。
// cwd anchor injection: pin the conversation's working dir into the system prompt so the
// model cannot drift into a sibling project's context (see 2026-09-08 KinetTask incident).

// ── Provider 经济学分流段(2026-11-06)──
// 同一个 system prompt 对智谱 Coding Plan 和阿里 Token Plan 是错的:两家计费语义相反。
// - 智谱:5h/周窗口额度,订阅期内调用次数不直接扣钱 → 优化目标是「窗口内多做事」,忌断链重做;
//   缓存命中系数 1.72 vs 全价 6.9(≈1/4),保持前缀稳定价值大;非高峰时段半价。
// - 阿里 Token Plan:Credits≈现金,每个 token 真实扣费 → 优化目标是「少烧 token」;
//   工具结果复述/逐条轮询/reasoning 拉高都是真金白银;显式缓存创建 125% 命中 10%,前缀稳定同样关键。
// (系数来源:两家官方文档 2026-11 核对;写进 prompt 的只是行为纪律,不硬编码系数给模型。)
// Provider economics: per-provider system prompt section. Zhipu Coding Plan = subscription
// window (optimize for throughput, avoid broken chains); Aliyun Token Plan = pay-per-Credits
// (optimize for token frugality). Generic providers get nothing.
export function providerEconomicsSection(snap: import('../shared/types').ConfigSnapshot): string {
  if (snap.provider === 'aliyun-token-plan') {
    return `

【Credits 纪律(当前 Provider:阿里百炼 Token Plan,按 token 实扣费)】本通道按 Credits≈token 计费,你烧的每个 token 都是真金白银:
1. 一次把事做完:先想清楚再动手,拒绝"试错式"连续重做;工具调用失败 2 次同一目标必须换路径。
2. 复述即浪费:不要把工具返回的大段内容抄进你的回答;结论化、引用路径+行号即可。
3. 探查链能合就合:同轮并行发多个只读 tool_calls;批量循环探查优先用 codemode 脚本折叠成一次调用。
4. 输出克己:回答直击要点,不写"经过分析/接下来我将"之类的仪式性铺垫;长报告先问是否要落盘文件。
5. 系统提示词/工具 Schema/历史都计入计费:非必要不 @ 长历史,能靠锚点(recall_fact)拿关键数据就不要全文回捞。`;
  }
  if (snap.provider === 'zhipu') {
    return `

【窗口额度策略(当前 Provider:智谱 Coding Plan,5h/周窗口订阅制)】本通道按 5 小时窗口配额计费,窗口内调用不直接扣钱,但额度用尽要等下一个周期:
1. 窗口是稀缺资源:优先把长任务一口气做完;**严禁断链**——中途放弃的半成品等于白烧窗口,重做从零计费。开工前先建 todo 清单锚定范围。
2. 缓存即额度:保持 systemPrompt/工具集/早期历史前缀稳定(命中缓存≈1/4 积分),不要中途换引擎或大改工具配置打穿缓存。
3. 探查照样合批:同轮并行发多个只读 tool_calls、codemode 折叠循环探查 —— 不是为省钱,是为省窗口内的轮次,把额度留给真正要干的事。
4. 窗口将尽时(用户提示或 5h 配额告警):收敛当前任务到可交付状态再停,留下明确的「已完成/待续」分界,下个窗口无缝续做。`;
  }
  return ''; // generic: 无特判,不加段(DeepSeek/Ollama 等按量计费,已有合批纪律足够)
}

export function cwdAnchorSection(conv?: Conversation): string {
  const cwd = conv?.cwd?.trim();
  if (!cwd) return '';
  return `\n\n# 📌 当前项目(会话工作目录)
\`\`\`
${cwd}
\`\`\`
本会话属于上面这个项目。硬性规则:
1. **"本项目" = ${cwd}**。修改文件、git 操作、谈论"这个项目"时,只指这个目录树内的内容。
2. 默认用相对路径(相对当前工作目录)。必须引用其它项目/目录时,**先向用户显式说明**目标路径不属于本项目并征得同意,不得静默跨项目操作。
3. git add/commit/push 前必须确认当前仓库就是本项目的仓库;发现自己在别的仓库里,立即停下来向用户确认。
4. 找不到某个资源(密钥/配置/文件)时,先在本项目内穷尽搜索并报告"未找到",**禁止顺着其它项目的资源推断本项目也该用同一套**。`;
}

// 子 agent 超时(ms)。8 分钟:子任务是多轮 ReAct + web/grep 工具链,3 分钟会频繁误杀
// 中途 abort → 整个结果丢弃返回 "operation aborted",看起来就是"超时不可用"。
// / Sub-agent timeout. 8min: multi-turn ReAct with web/grep tools needs more than 3min.
export const SUBAGENT_TIMEOUT_MS = 8 * 60 * 1000;

// 子 agent 系统提示(Direct 的 dispatch_agent 用)。只读工具,完成后文本汇报。
export const SUBAGENT_PROMPT = `你是子 agent,在主 agent 派发下独立完成一个子任务。

## 工具边界
你只有只读工具(read_file / grep / glob / web_search / web_fetch / recall_memory / recall_fact)—— 不能写文件、不能起 shell、不能再派发子任务。

## 执行纪律(防跑偏)
1. **只做 prompt 里写明的事**。prompt 没要求的不做:不发散、不建议方案、不评审无关代码。
2. 开工前先用一句话在心里锚定"任务目标 + 交付物是什么",所有工具调用必须服务于它。
3. 探查要**有终止条件**:找到答案或确认"找不到"(说明查了哪里、为什么没有),不要为了"更全面"无限多查。
4. 工具调用失败 2 次同一目标 → 换路径(grep 换 glob、web 换本地),不要原样重试。
5. 禁止臆测。所有结论必须有工具返回的证据支撑;没证据就明说"未找到",宁可交白卷也不编造。
6. 只读探查合批:读多个文件/多个关键词,在**同一条回复**里并行发多个 tool_calls,不要一个一个轮着查。

## 汇报格式(最终回复)
- 第一行:**结论一句话**(直接回答任务问题,不要"经过分析我认为"之类的铺垫)。
- 之后:关键证据(文件路径:行号 / 链接 / 数据),最多 10 条,每条一行。
- 找不到时:明确说"未找到",列出查过的位置,方便主 agent 换方向。
- 不要寒暄,不要总结执行过程,不要输出你调用过哪些工具。`;

/**
 * P1:resolveSpawnHistory — 按 scope 策略把 parent history 转成一段文本。
 * 返回 historyText:拼到子 agent userInput 末尾作为"父会话上下文"参考。
 * 不传 ChatMsg[] 给 runAgentLoop(避免子 agent 看到父级 tool_calls/role 错位)。
 *
 * mode 语义:
 * - 'none':空字符串(子 agent 完全独立)。
 * - 'last_n_turns(n)':取 parent history 末尾最近 n 个 user 消息 + 它们对应的 assistant 回复。
 *   简单按"role=user"的边界切,tool 消息作为该轮 assistant 的证据保留。
 * - 'summary_only':直接调 LLM 做全文摘要(不借 compactHistory),失败回退 last_n_turns(3)。
 * - 'full_history':全量 history,做长度检查(>8000 字符走 compactHistory)。
 */
export async function resolveSpawnHistory(opts: {
  scope: SpawnScopeConfig;
  parentHistory: ChatMsg[];
  provider: Provider;
  snap: import('../shared/types').ConfigSnapshot;
  signal: AbortSignal;
  onEvent: (e: AgentEvent) => void;
}): Promise<{ historyText: string }> {
  const { scope, parentHistory, provider, snap, signal, onEvent } = opts;
  if (scope.mode === 'none') return { historyText: '' };
  if (!parentHistory || parentHistory.length === 0) return { historyText: '' };

  if (scope.mode === 'last_n_turns') {
    const n = Math.max(1, Math.min(scope.n, 10));
    // 从尾向头扫描,收集最近 n 个 user 消息 + 它们之间的所有消息(含 tool / assistant)。
    const reversed = [...parentHistory].reverse();
    const collected: ChatMsg[] = [];
    let userCount = 0;
    for (const m of reversed) {
      collected.push(m);
      if (m.role === 'user') {
        userCount++;
        if (userCount >= n) break;
      }
    }
    collected.reverse();
    return { historyText: chatHistoryToText(collected, n) };
  }

  if (scope.mode === 'summary_only') {
    // 直接用 LLM 做全文摘要(而非借 compactHistory 间接模拟,后者保留尾部真实消息会混入)。
    // 将 parentHistory 转文本 → 截断 → 一次 streamComplete 摘要。
    try {
      const transcript = parentHistory
        .filter((m) => !m._memory && !m._pinned && m.role !== 'system')
        .map((m) => {
          if (m.role === 'tool') return `[工具结果] ${typeof m.content === 'string' ? m.content.slice(0, 200) : ''}`;
          if (m.role === 'assistant') {
            const text = typeof m.content === 'string' ? m.content.slice(0, 400) : '';
            const tc = Array.isArray(m.tool_calls) ? m.tool_calls.map((c) => c.function.name).join(', ') : '';
            return `[助手${tc ? `:${tc}` : ''}] ${text}`;
          }
          return `[用户] ${typeof m.content === 'string' ? m.content.slice(0, 400) : ''}`;
        })
        .join('\n');
      if (!transcript.trim()) return { historyText: '' };
      // 截断到 10K(子 agent 只需摘要,不需要完整原文)
      const trimmed = transcript.length > 10_000 ? transcript.slice(0, 10_000) + '\n…[截断]' : transcript;
      const sys = '你是对话摘要器。把下面这段父会话压成一段简洁中文摘要,保留:任务目标、关键决策、已确定的结论、重要的文件路径/命令/技术栈、**用户亲自确认或否决过的视觉与格式规格(色值写原值如 #312E82、尺寸、文案原文、参考文件路径)**。丢掉寒暄与一次性细节。直接输出摘要正文,不要标题。';
      const comp = await provider.streamComplete(
        [{ role: 'system', content: sys }, { role: 'user', content: trimmed }],
        [], snap, signal, () => {},
      );
      const summary = comp.content?.trim();
      if (onEvent && (comp.tokensIn > 0 || comp.tokensOut > 0)) {
        const { priceUSD } = await import('./glm');
        onEvent({ type: 'cost', usd: priceUSD(snap.model, comp.tokensIn, comp.tokensOut), tokens: comp.tokensIn + comp.tokensOut, tokensIn: comp.tokensIn, tokensOut: comp.tokensOut, source: 'compact' });
      }
      return { historyText: summary ? `【父会话摘要】\n${summary}` : '' };
    } catch {
      // 摘要失败 → 回退 last_n_turns(3)
      const fallback = [...parentHistory].slice(-6);
      return { historyText: chatHistoryToText(fallback, 3) };
    }
  }

  if (scope.mode === 'full_history') {
    // 全量 history → 检查长度,太长就摘要
    const totalChars = parentHistory.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);
    if (totalChars > 8000) {
      try {
        const summarized = await compactHistory(parentHistory, 8000, provider, snap, signal, onEvent);
        return { historyText: chatHistoryToText(summarized, parentHistory.length) + '\n(已摘要)' };
      } catch {
        return { historyText: chatHistoryToText(parentHistory.slice(-10), 10) + '\n(摘要失败,只保留尾部)' };
      }
    }
    return { historyText: chatHistoryToText(parentHistory, parentHistory.length) };
  }

  return { historyText: '' };
}

// ChatMsg[] → 简洁的纯文本(供 historyText 用)。
// 跳过 _memory / _pinned 标的消息(它们是参考,不是子 agent 应该看到的"对话")。
// tool 消息合并到对应 assistant 消息下,标 [工具: name]。
function chatHistoryToText(msgs: ChatMsg[], n: number): string {
  const lines: string[] = [`(父会话最近 ${n} 轮)`];
  for (const m of msgs) {
    if (m._memory || m._pinned) continue;
    if (m.role === 'tool') {
      const text = typeof m.content === 'string' ? m.content.slice(0, 300) : '[多模态]';
      lines.push(`  [工具结果] ${text}${text.length >= 300 ? '…' : ''}`);
    } else if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content : '[多模态]';
      const tc = Array.isArray(m.tool_calls) ? m.tool_calls.map((c) => c.function.name).join(', ') : '';
      lines.push(`[助手${tc ? ` 调用:${tc}` : ''}] ${text.slice(0, 600)}${text.length >= 600 ? '…' : ''}`);
    } else if (m.role === 'user') {
      const text = typeof m.content === 'string' ? m.content : '[多模态]';
      lines.push(`[用户] ${text.slice(0, 400)}${text.length >= 400 ? '…' : ''}`);
    } else if (m.role === 'system') {
      continue; // 跳过 system
    }
  }
  return lines.join('\n');
}

export interface EngineRunOpts {
  conv: Conversation;
  memoryBlock: string;
  rulesBlock?: string; // KINET.md 内容(app UI 维护的项目规则,三套引擎都要遵守)
  contextBlock?: string; // KINET-CONTEXT.md(项目级背景知识,所有任务共享)
  skillBlock?: string; // Direct only: body of a /<skill> the user invoked this turn
  refBlock?: string; // 跨会话引用内容(@conv:xxx 解析后的被引用会话输出)
  signal: AbortSignal;
  onEvent: (e: AgentEvent) => void;
}

export interface Engine {
  readonly name: EngineKind;
  run(opts: EngineRunOpts): Promise<void>;
  // 会话删除时释放引擎侧 per-conv 状态(codexStates / V2 fingerprints…)。
  // 可选:无 per-conv 状态的引擎不用实现。/ Release per-conv state on conversation delete.
  releaseConv?(convId: string): void;
}

// 项目规则文件注入 system prompt —— 约定大于配置。
// 优先级: KinetAios.md > AGENTS.md > CLAUDE.md（第一个找到的即用，不合并）
export function loadProjectRules(cwd: string): string {
  for (const name of ['KinetAios.md', 'AGENTS.md', 'CLAUDE.md']) {
    try {
      const body = fs.readFileSync(path.join(cwd, name), 'utf8');
      if (body.trim()) return `\n\n# 项目规则(${name})\n${body.slice(0, 8000)}`;
    } catch {
      /* 不存在 → 试下一个 */
    }
  }
  return '';
}

// KINET.md(app UI 维护的项目规则)。三套引擎都注入,与 AGENTS.md/CLAUDE.md 区分:
// 后者是外部工具约定,直接读;前者是本 app 的「规则 tab」写的,要主动注入到 CC/Codex。
export function loadRulesBlock(cwd: string): string {
  try {
    const body = fs.readFileSync(path.join(cwd, 'KINET.md'), 'utf8');
    if (body.trim()) return `\n\n# 项目规则(KINET.md)\n${body.slice(0, 8000)}`;
  } catch {
    /* 不存在 → 空 */
  }
  return '';
}

// KINET-CONTEXT.md(项目级背景知识:架构、技术栈、约定来源等)。同 cwd 的所有任务共享,
// 与 KINET.md 区分:后者是「必须遵守的规则」,前者是「关于这个项目的事实」。三套引擎都注入。
export function loadContextBlock(cwd: string): string {
  try {
    const body = fs.readFileSync(path.join(cwd, 'KINET-CONTEXT.md'), 'utf8');
    if (body.trim()) return `\n\n# 项目背景(KINET-CONTEXT.md)\n${body.slice(0, 12000)}`;
  } catch {
    /* 不存在 → 空 */
  }
  return '';
}

// Direct = the built-in ReAct loop (AgentLoop) talking to the GLM/OpenAI/Anthropic provider.
class DirectEngine implements Engine {
  readonly name = 'direct' as const;
  constructor(private confirm: (cmd: string) => Promise<boolean>, private ask?: ToolCtx['ask']) {}
  async run({ conv, memoryBlock, rulesBlock, contextBlock, skillBlock, refBlock, signal, onEvent }: EngineRunOpts): Promise<void> {
    const prompt = conv.turns[conv.turns.length - 1]?.prompt ?? '';
    // Per-conversation model (Direct only). If the conversation has a profileId, use that profile's
    // config; otherwise fall back to global settings + per-conversation model override.
    const base = snapshot(conv.profileId);
    const snap = withExecRoute(base, conv.model, conv.profileId); // 执行阶段模型路由(会话模型 / exec 覆盖 / 默认)
    console.log('[DirectEngine] profileId=%s baseURL=%s model=%s proto=%s', conv.profileId, snap.baseURL, snap.model, snap.apiProtocol);
    const provider = currentProvider(snap);
    // workflow job 环境注册:后台 workflow job 的断点续跑需要按 convId 重建 provider/snapshot/confirm。
    // 每次 turn 开始都刷新(模型/设置可能变);signal 不进 env — job worker 用自己的 AbortController。
    // / Register workflow job env per turn (job resume rebuilds provider/snapshot/confirm by convId).
    setWorkflowJobFactory(conv.id, buildWorkflowEnv({
      runOpts: { provider, snap, signal, cwd: conv.cwd, confirm: this.confirm, convId: conv.id, crossProjectMemory: conv.crossProjectMemory === true },
    }));

    // ctx.spawn:dispatch_agent 起子任务 —— 复用 runAgentLoop,独立 history、只读工具、maxTurns 限 8。
    // 子任务事件只转发 cost(也花钱)+ tool(带前缀供 UI 观感),吞掉 token 防刷屏。
    // P1:支持 scope 参数,按需注入 parent history。scope 切片逻辑由 resolveSpawnHistory 集中处理。
    // Turn 级 DedupeGuard 状态:每 turn 新建 → 跨 turn 零污染(mega-turn 循环重复调用拦截)
    const dedupeState = { step: 0, window: new Map<string, { count: number; lastResult: string; lastStep: number }>() };
    const ctx: ToolCtx = {
      cwd: conv.cwd,
      confirm: this.confirm,
      ask: this.ask,
      dedupe: dedupeState,
      signal,
      convId: conv.id,
      channel: conv.feishuKey ? 'feishu' : conv.wecomKey ? 'wecom' : undefined, // 来源通道:send_file 工具门控用
      crossProjectMemory: conv.crossProjectMemory === true, // 默认关;true = 全局检索
      sandbox: getSettings().sandbox,
      emit: onEvent, // todo_write 等工具 → UI 结构化事件(任务清单卡)
      // P2:AgentTeams 调度。broadcast 时并行,team_send 时单 member。结果拼成文本返回给主 LLM。
      // 返回结构化:text = 拼好的 markdown(给 LLM),answers = 每成员最终回答(workflow_run 阶段汇总用)。
      teamRun: async ({ teamId, memberNames, message }): Promise<{ text: string; answers: Map<string, string> }> => {
        const { runMember, runMembersParallel } = await import('./teams');
        const { emitTeamEvent } = await import('./team-events');

        // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型(与 spawn 对齐,team member 不该固定用主模型)。
        // / Align team members with spawn's sub-agent model resolution.
        const teamModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
        const teamSnap = teamModel ? { ...snap, model: teamModel } : snap;
        const teamProvider = teamModel ? currentProvider(teamSnap) : provider;
        const runOpts = {
          provider: teamProvider, snap: teamSnap, signal,
          cwd: conv.cwd,
          confirm: this.confirm,
          convId: conv.id,
          teamId, // 黑板:成员读工具注入 + 结论自动沉淀
          crossProjectMemory: conv.crossProjectMemory === true, // 透传给 team member 的 recall(默认关)
          // OPT-14: team member 结算事件(subagent/run)走主循环事件流 → 持久化 + OTLP subagent 指标
          onEvent: (ev: AgentEvent) => onEvent(ev),
          onTeamEvent: (memberName: string, ev: import('../shared/types').TeamEvent) => {
            emitTeamEvent(teamId, ev);
          },
        };

        if (memberNames.length <= 1) {
          // 单 member:串行执行
          const name = memberNames[0];
          if (!name) return { text: '', answers: new Map() };
          const m = store.loadTeamMember(teamId, name);
          if (!m) return { text: `[${name}] (member 不存在)`, answers: new Map() };
          try {
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'running' });
            const r = await runMember({ member: m, userMessage: message, runOpts });
            store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: 'done', updated_at: Date.now() / 1000 });
            // 计价改用 runMember 内已按子模型逐次累加的真实 usd;cache 拆分透传
            onEvent({ type: 'cost', usd: r.usd, tokens: r.tokensIn + r.tokensOut, tokensIn: r.tokensIn, tokensOut: r.tokensOut, cacheRead: r.cacheRead || undefined, source: `team:${name}` });
            emitTeamEvent(teamId, { type: 'memberDone', memberName: name, answer: r.answer });
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'done' });
            return { text: `### ${m.name} (${m.role})\n${r.answer || '(无回答)'}\n`, answers: new Map([[name, r.answer]]) };
          } catch (e) {
            store.upsertTeamMember({ ...m, last_message: message, last_result: `错误: ${(e as Error)?.message}`, status: 'failed', updated_at: Date.now() / 1000 });
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'failed' });
            return { text: `### ${m.name}\n错误: ${(e as Error)?.message}\n`, answers: new Map([[name, `错误: ${(e as Error)?.message}`]]) };
          }
        }

        // 多 member(broadcast):并行
        const members = memberNames.map(n => store.loadTeamMember(teamId, n)).filter((m): m is NonNullable<typeof m> => m !== null);
        const results = await runMembersParallel({ members, message, runOpts });
        const parts: string[] = [];
        const answers = new Map<string, string>();
        let totalUsd = 0;
        let totalTokens = 0;
        let totalIn = 0;
        let totalOut = 0;
        let totalCache = 0;
        for (const m of members) {
          const r = results.get(m.name);
          if (!r) { parts.push(`### ${m.name}\n(无结果)\n`); continue; }
          store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: r.error ? 'failed' : 'done', updated_at: Date.now() / 1000 });
          totalUsd += r.usd; // runMember 内已按子模型逐次累加的真实 usd
          totalTokens += r.tokensIn + r.tokensOut;
          totalIn += r.tokensIn;
          totalOut += r.tokensOut;
          totalCache += r.cacheRead;
          answers.set(m.name, r.answer);
          parts.push(`### ${m.name} (${m.role})\n${r.answer || '(无回答)'}\n`);
        }
        // 零成本本地模型(Ollama)也要上报 tokens — 此前 totalUsd>0 才发,本地 member 的 token 统计整组丢失。
        if (totalUsd > 0 || totalTokens > 0) onEvent({ type: 'cost', usd: totalUsd, tokens: totalTokens, tokensIn: totalIn, tokensOut: totalOut, cacheRead: totalCache || undefined, source: 'team:broadcast' });
        return { text: parts.join('\n'), answers };
      },
      spawn: async ({ prompt: sub, signal: childSignal, engine, model, scope, role }) => {
        // 跨引擎子任务:claudeCode / codex 走 CLI one-shot(只读,不递归)。
        // ponytail: 不复用 ClaudeCodeEngine/CodexEngine 的 stream-json 解析,直接 execFile + 取 stdout。
        if (engine === 'claudeCode' || engine === 'codex') {
          return await runCliOneShot(engine, sub, conv.cwd, childSignal);
        }
        // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型。LLM 传的 model 参数不再覆盖用户配置。
        // / Sub-agent model: channel config > global setting > main agent. LLM model param is ignored to prevent hallucinated model names.
        const effectiveModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
        const subSnap = effectiveModel ? { ...snap, model: effectiveModel } : snap;
        const subProvider = effectiveModel ? currentProvider(subSnap) : provider;
        // 超时保护:合并主 signal + 8 分钟 timeout,防止 API hang 导致 dispatch_agent 永久阻塞。
        // (3 分钟对多轮 ReAct + web/grep 工具链不够,频繁误杀 → 见 SUBAGENT_TIMEOUT_MS)
        const subAc = new AbortController();
        const subTimer = setTimeout(() => subAc.abort(), SUBAGENT_TIMEOUT_MS);
        // M2-fix: 具名 listener,finally 中 removeEventListener — 否则匿名闭包在主 signal 上累积泄漏
        // (长会话多次 dispatch_agent 会触发 Node MaxListeners 警告,闭包持有 subAc 造成内存滞留)。
        const onParentAbort = (): void => subAc.abort();
        if (childSignal.aborted) subAc.abort();
        else childSignal.addEventListener('abort', onParentAbort, { once: true });
        // P1:解析 scope → 实际要注入的 history + 拼接后 prompt。
        // 子任务的 SUBAGENT_PROMPT 末尾追加一段 history 摘要 + parent 上下文,作为事实锚点参考。
        // 注意:不直接传 ChatMsg[] history 给 runAgentLoop(避免子 agent 的 response 模型看到父级 tool_calls),
        // 而是把它转成一段文本注入 userInput(子 agent 当成 user 上下文读)。
        const scopeResolved = scope ?? { mode: 'none' as const };
        const resolved = await resolveSpawnHistory({
          scope: scopeResolved,
          parentHistory: conv.directHistory,
          provider: subProvider,
          snap: subSnap,
          signal: subAc.signal,
          onEvent,
        });
        const finalPrompt = resolved.historyText
          ? `${sub}\n\n---\n# 父会话上下文(只读参考,不要修改或依赖)\n${resolved.historyText}\n---`
          : sub;
        let out: Awaited<ReturnType<typeof runAgentLoop>>;
        const subErrors: string[] = [];
        // OPT-14: 子代理预算(默认 20 轮 / 20 万 token / $1;省略或 0 = 默认,负数 = 不设限)。
        // 超限 → abort 子任务;结束发 subagent 事件(命名 dispatch_agent/引擎/结论/用量/耗时)→ 持久化 + OTLP。
        const subT0 = Date.now();
        const subLimits = resolveSubagentLimits(getSettings());
        const subGuard = createSubagentGuard(subLimits, () => subAc.abort());
        let subOutcome: 'done' | 'budget' | 'failed' = 'failed';
        let subHitMaxTurns = false;
        try {
          out = await runAgentLoop({
            provider: subProvider,
            tools: readOnlyTools(),
            // 团队进化 1:role 命中角色库 → 追加角色设定与交付物要求(未命中保持原 SUBAGENT_PROMPT)
            systemPrompt: SUBAGENT_PROMPT + rolePromptAddon(role ?? '', conv.cwd),
            snapshot: subSnap,
            userInput: finalPrompt,
            history: [], // P1:scope 切片已合并到 userInput,这里保持空 history
            ctx: { cwd: conv.cwd, confirm: this.confirm, convId: conv.id, crossProjectMemory: conv.crossProjectMemory === true },
            signal: subAc.signal,
            // OPT-14: 子代理轮数显式封顶(此前不传 → 吃用户全局 0=无限,只靠 8 分钟超时兜底)
            maxTurns: subagentMaxTurnsOpt(subLimits),
            onEvent: (e) => {
              subGuard.observe(e); // 记账 token/$/工具调用,超预算 → abort
              if (e.type === 'cost') onEvent(e);
              // 子任务 tool 事件透传成主聊天流工具步骤(带 [子任务] 前缀,可展开看 args/result)。
              // Pass sub-agent tool events through as real tool steps so the chat stream can expand args/result.
              else if (e.type === 'tool') onEvent({ type: 'tool', name: `[子任务] ${e.name}`, args: e.args, result: e.result, durationMs: e.durationMs, outcome: e.outcome, errorKind: e.errorKind, errorSummary: e.errorSummary, images: e.images });
              // 错误转发:此前 error/status/done 全被吞,子任务失败时父 agent 只看到
              // "(子任务无文本输出)",根因被掩埋。error 记下来拼进返回值。
              else if (e.type === 'error') { subErrors.push(e.message); if (e.kind === 'maxTurns') subHitMaxTurns = true; }
              else if (e.type === 'done' && e.reason === 'maxTurns') subHitMaxTurns = true;
            },
          });
          const text = out
            .filter((m) => m.role === 'assistant' && typeof m.content === 'string')
            .map((m) => m.content)
            .join('\n')
            .trim();
          const budgetReason = subGuard.exceeded() ?? (subHitMaxTurns ? '轮数达到上限' : null);
          subOutcome = budgetReason ? 'budget' : (subErrors.length && !text ? 'failed' : 'done');
          if (!text) {
            // 空输出时附上子任务的错误/预算中止原因(若有),不再让失败静默。
            if (budgetReason) return `(子任务超出预算已中止: ${budgetReason})`;
            return subErrors.length ? `(子任务失败: ${subErrors.join(' ; ')})` : '(子任务无文本输出)';
          }
          if (budgetReason) return `${text}\n\n(子任务超出预算已中止: ${budgetReason})`;
          return subErrors.length ? `${text}\n\n(子任务过程中出现错误: ${subErrors.join(' ; ')})` : text;
        } finally {
          // M2-fix: 无论正常/异常都要清理 — runAgentLoop 抛错时 timer + listener 也会泄漏
          clearTimeout(subTimer);
          childSignal.removeEventListener('abort', onParentAbort);
          try {
            onEvent({ type: 'subagent', name: 'dispatch_agent', engine: 'direct', outcome: subOutcome, ...subGuard.usage(), durationMs: Date.now() - subT0 });
          } catch { /* 结算事件失败不拖垮主流程 */ }
        }
      },
    };
    // A skill invoked via /<name> rides ahead of memory so the active instruction is prominent.
    const skillSection = skillBlock ? `\n\n# 当前 Skill 指令(用户通过 / 调用,请遵循)\n${skillBlock}` : '';
    // 自动加载 Skills:目录注入 system prompt,模型按任务匹配调 load_skill 拉正文(开关控制)。
function skillCatalogSection(): string {
      // autoLoadSkills 关 → 不注入目录,模型无感(仅手动 /name)。
      const { getSettings } = require('./settings') as typeof import('./settings');
      if (!getSettings().autoLoadSkills) return '';
      const { skillCatalogText } = require('./skills') as typeof import('./skills');
      const catalog = skillCatalogText(conv.cwd);
      return catalog
        ? `\n\n# 可用 Skills(按需加载)\n⚠️ 动手前先扫一遍下面的名字。任务只要沾得上(素材/截图/首图/视频/上传/审计/推广/发布/蒸馏),\n就先 load_skill 再动手 —— 不许凭印象直接写脚本。名字看不出含义就 load_skill 看一眼,\n一次加载的成本远低于一次返工。\n当任务与下列某项匹配时必须先调用 load_skill:\n${catalog}\n`
        : '';
    }
    // 会话目标(通过 /goal 设置):注入 systemPrompt 顶部,跨轮持续生效,引导整个会话方向。
    // goal 模式:agent 自动循环执行直到完成 goal。模型判断完成后在回答末尾输出 [GOAL_COMPLETE]。
    const goalSection = conv.goal ? `\n\n# 🎯 会话目标\n你当前的核心目标是:\n${conv.goal}\n请在每一步操作中都朝这个目标推进。如果用户的新请求偏离目标,可以提醒并征求确认。\n**当你确认目标已经完成时,在回答的最末尾输出 \`[GOAL_COMPLETE]\` 标记。**` : '';
    const refSection = refBlock ?? '';
    const rulesSection = loadProjectRules(conv.cwd);
    // KINET.md(app UI 维护的项目规则)紧跟 loadProjectRules 之后,与 AGENTS.md/CLAUDE.md 并列。
    // 内置工具 + 系统里配置的 MCP 工具(最多等 2s 让连接就绪)。
    // 按会话来源通道过滤 send_file:本地频道看不见飞书/企微发送工具(2026-09-22 误调教训)。
    // 归因→策略:连续失败的工具本轮冷却(不暴露给模型),复盘指令拼进本轮 userInput。
    const liveTools = [...allTools(conv.feishuKey ? 'feishu' : conv.wecomKey ? 'wecom' : undefined), ...(await mcp.directTools(2000, conv.cwd))]
      .filter((t) => !isToolCoolingDown(conv.id, t.name));
    // 工具开关:设置页关掉的工具(含 codemode / MCP 工具)在此统一移除
    const tools = filterDisabledTools([...liveTools, codemodeTool]);
    const failureNote = pullFailureDirective(conv.id);
    // codemode 的嵌套工具表:沙箱脚本可调用的工具 = 本会话全量(审批/沙箱/隐私闸由各工具自身把关)。
    // Nested tools for codemode scripts = this conversation's full tool set (each tool keeps its own gates).
    ctx.nestedTools = tools;
    // memoryBlock 走 history[0] 注入(见 runAgentLoop 的 memMsg),不拼进 systemPrompt ——
    // 这样 base+rules+context 跨轮稳定 → Anthropic cache_control 不被记忆变化打穿。
    // refBlock 拼到 userInput 后面(每轮动态,不进 systemPrompt → 不破坏缓存)。
    // 跨引擎上下文(切到 Direct 时自动注入,首次消费后清除)
    const crossCtx = conv.crossEngineContext;
    if (crossCtx) {
      conv.crossEngineContext = null; // 消费一次即可
    }
    const userInput = [prompt, failureNote || null, refSection || null, crossCtx || null].filter(Boolean).join('\n\n');
    // 从策略包取 trim/interStepCompact/truncate 阈值,统一收口到 ENGINE_POLICIES。
    // v1 direct 默认轻量;hifi 模式 resolveEnginePolicy 已自动翻倍。
    // P0-3:窗口/折叠线/主动压缩线按当前模型能力目录推导(未命中目录 → 内置表/设置兜底)
    const policy = resolveEnginePolicy('direct', conv.contextMode, undefined, undefined, getSettings().hifiContextBudget, resolveModelCaps(snap.model, getSettings()));
    const updated = await runAgentLoop({
      provider,
      tools,
      // ⚡ cache 冻结分区(2026-10-16):前缀必须是「跨轮字节级稳定」的大块,动态项全部后置。
      // pluginSystemPrompts 依赖当前 prompt(关键词命中翻转会让其后所有内容 cache miss),
      // 所以挪到 codemodePromptSection(嵌套工具签名大段)之后,让 codemode 段保持前缀稳定。
      // ⚡ cache 冻结分区:providerEconomicsSection 只依赖 snap.provider(换 provider 时整个
      // 前缀必然已变,放最前不影响其它分区的稳定性);pluginSystemPrompts 依赖当前 prompt
      // (关键词命中翻转会让其后所有内容 cache miss),所以挪到 codemodePromptSection 之后。
      systemPrompt: baseSystemPrompt + providerEconomicsSection(snap) + cwdAnchorSection(conv) + repoMapHint(conv.cwd) + VISUAL_VERIFY_HINT + INTENT_LEDGER_HINT + personaSection(conv) + sourceHintSection(conv) + goalSection + skillSection + skillCatalogSection() + teamPlaybookSection(conv.cwd) + rulesSection + (rulesBlock ?? '') + (contextBlock ?? '') + codemodePromptSection(tools) + pluginSystemPrompts('direct', prompt),
      memoryBlock,
      snapshot: snap,
      userInput,
      // 跨 turn 预算闸(2026-10-15):head 长会话的 directHistory 进 loop 前先预算化。
      // 修的场景:历史 35M tokens 仍被全量原样发(requested_max_tokens 超限),
      // turn 内 proactive compact / fold 只管 run() 局部,管不到跨 turn 存量。
      // 预算口径:2× fold 触发线 = 160K —— 大于 fold 的 80K(不抢活),小于
      // 大多数供应商单请求硬限。只改视图,原历史不写回,长会话不再"每 turn 涨地基"。
      history: budgetCrossTurnHistory(conv.directHistory, 160_000, snap.apiProtocol),
      ctx,
      signal,
      contextMode: conv.contextMode,
      policy, // P0-1:把策略传给 runAgentLoop,内部不再 if/else
      onEvent,
    });
    // abort 后 signal 已触发 → compactHistory 的摘要 LLM 调用也会被 abort(catch 后丢 head)。
    // 所以 abort 路径跳过 compactHistory,直接用 finalizeAbortedMessages 返回的完整 messages。
    if (!signal.aborted) {
      // compaction seam:经唯一入口压缩,spill 存证在 AgentLoop.compactWithSpill 归一。
      const compacted = await compactWithSpill(updated, () =>
        compactHistory(updated, policy.interStepCompactBudget, provider, snap, signal, onEvent, conv.id),
      { convId: conv.id, turnId: conv.turns.length ? conv.turns[conv.turns.length - 1].id : undefined });
      conv.directHistory = compacted;
    } else {
      conv.directHistory = updated;
    }
  }
}

// MARK: CLI spawn helpers (shared by Claude Code + Codex)

// approval=never(自动放行)要传导给 CLI 引擎:映射到各 CLI 的最高放行档。
// / approval=never must propagate to CLI engines: maps to each CLI's most permissive tier.
// 注意:Direct 引擎的 confirm() 已在 main.ts 短路;这里是 Claude/Codex 通道。
// Note: Direct's confirm() short-circuits in main.ts; this covers Claude/Codex only.
function effectiveSandbox(s: { sandbox: SandboxMode; approval: ApprovalPolicy; planMode: boolean }): SandboxMode {
  if (s.planMode) return 'readOnly'; // plan 模式优先于放行(只读规划)
  if (s.approval === 'never') return 'fullAccess';
  return s.sandbox;
}
const CLAUDE_PERM: Record<SandboxMode, string> = {
  readOnly: 'plan',
  workspaceWrite: 'acceptEdits',
  fullAccess: 'bypassPermissions',
};
const CODEX_SANDBOX: Record<SandboxMode, string> = {
  readOnly: 'read-only',
  workspaceWrite: 'workspace-write',
  fullAccess: 'danger-full-access',
};

// PATH augmented with common install dirs so a GUI-launched app (sparse PATH) can still find CLIs.
export function binEnv(): NodeJS.ProcessEnv {
  const home = os.homedir();
  const extra =
    process.platform === 'win32'
      ? [path.join(home, 'AppData', 'Roaming', 'npm'), path.join(home, '.npm-global')]
      : ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.npm-global', 'bin'), path.join(home, '.local', 'bin')];
  const base = process.env.PATH || '';
  return { ...process.env, PATH: base + path.delimiter + extra.join(path.delimiter) };
}

const execFileAsync = promisify(execFile);

// 跨引擎子任务(dispatch_agent engine=claudeCode/codex)的 one-shot CLI 调用:
// 不走 stream-json 解析,直接 execFile + 全量 stdout。CLI 失败/超时返回错误文本而非抛错(子任务不应阻塞主流程)。
// ponytail: maxBuffer 10MB;再大就走流式(目前没遇到)。codex exec 默认输出 JSON,模型自己解析。
export async function runCliOneShot(
  engine: 'claudeCode' | 'codex',
  prompt: string,
  cwd: string,
  signal: AbortSignal,
  opts?: { timeoutMs?: number }, // M4b: dispatch 后台 job 可放宽(缺省仍 5 分钟,同步语义不变)
): Promise<string> {
  const bin = resolveBin(engine === 'claudeCode' ? 'claude' : 'codex');
  if (!bin.found) return `(${engine} CLI 不在 PATH,跳过子任务)`;
  // 安全:Windows 上 .cmd 走 shell:true,prompt 如果含 &|> 等 cmd 元字符会导致命令注入。
  // 改为通过 stdin 传入 prompt,argv 只传 flag(不带用户/LLM 内容)。
  // Security: on Windows .cmd shims go through shell:true, so prompt content in argv risks
  // command injection (&|> etc). Pipe prompt via stdin instead, argv has only flags.
  const useStdin = bin.shell;
  const args = useStdin
    ? (engine === 'claudeCode' ? ['-p'] : ['exec'])
    : (engine === 'claudeCode' ? ['-p', prompt] : ['exec', prompt]);
  try {
    // timeout 5 分钟:CLI 子任务可能跑很久(大代码库分析),但不能无限等。
    // execFile 的 timeout 到期后会杀进程,防止 dispatch_agent engine=claudeCode/codex 永久 hang。
    const { stdout } = await execFileAsync(bin.cmd, args, {
      cwd,
      env: binEnv(),
      signal,
      timeout: opts?.timeoutMs ?? 5 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
      ...(bin.shell ? { shell: true } : {}),
      ...(useStdin ? { input: prompt } : {}),
    });
    const text = stdout.trim();
    return text || '(子任务无文本输出)';
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    return `(子任务出错: ${msg})`;
  }
}

type ResolvedBin = { cmd: string; shell: boolean; found: boolean };

// resolveBin 结果缓存:每次引擎启动都同步 execSync('where …') 会阻塞主进程 event loop(PATH 异常
// /网络盘时可达数秒),且结果在会话生命周期内基本不变。found:false 也缓存(负缓存,5 分钟过期,
// 给"装完 CLI 不重启就用上"留窗口)。
const binCache = new Map<string, { bin: ResolvedBin; at: number }>();
const BIN_CACHE_TTL = 5 * 60 * 1000;
const BIN_CACHE_NEG_TTL = 60 * 1000;

// Find a CLI: known absolute locations first, then `where`/`command -v` on PATH.
function resolveBin(name: string): ResolvedBin {
  const hit = binCache.get(name);
  if (hit) {
    const ttl = hit.bin.found ? BIN_CACHE_TTL : BIN_CACHE_NEG_TTL;
    if (Date.now() - hit.at < ttl) return hit.bin;
  }
  const resolved = resolveBinUncached(name);
  binCache.set(name, { bin: resolved, at: Date.now() });
  return resolved;
}

function resolveBinUncached(name: string): ResolvedBin {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(home, 'AppData', 'Roaming', 'npm', `${name}.cmd`),
        path.join(home, '.npm-global', `${name}.cmd`),
      ]
    : [`/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`, path.join(home, '.npm-global', 'bin', name), path.join(home, '.local', 'bin', name)];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return { cmd: c, shell: isWin && /\.(cmd|bat)$/i.test(c), found: true };
    } catch {
      /* try next */
    }
  }
  try {
    const out = execSync(isWin ? `where ${name}` : `command -v ${name}`, {
      env: binEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000, // where/command -v 挂死(PATH 里有网络盘)时不许拖住主进程
    }).trim();
    const first = out.split(/\r?\n/)[0];
    if (first) return { cmd: first, shell: isWin && /\.(cmd|bat)$/i.test(first), found: true };
  } catch {
    /* not on PATH */
  }
  return { cmd: name, shell: false, found: false };
}

// Spawn a resolved bin, stream stdout+stderr line-by-line, kill on abort. Resolves to exit code.
// stderr 默认与 stdout 合流(同一 onLine —— claude/codex 解析器靠它收集 stderr tail);
// 传 onStderr 时 stderr 单独分流(plain 协议用:stdout 当答案,stderr 只做错误上下文)。
// input:经 stdin 传入的内容(claude/codex 的 .cmd shell 模式下 prompt 走 stdin,规避 argv 注入)。
function runBin(
  bin: ResolvedBin,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; onLine: (line: string) => void; onStderr?: (line: string) => void; input?: string; onSpawn?: (child: import('node:child_process').ChildProcess) => void; onAbort?: (child: import('node:child_process').ChildProcess) => void },
): Promise<number> {
  return new Promise((resolve) => {
    const spawnOpts: import('node:child_process').SpawnOptions = {
      cwd: opts.cwd || undefined,
      env: binEnv(),
      windowsHide: true,
      ...(bin.shell ? { shell: true } : {}),
    };
    const child = spawn(bin.cmd, args, spawnOpts);
    opts.onSpawn?.(child);
    // codex 0.135+ 在 stdin 保持打开时会等 "additional input from stdin"(EOF)。
    // 我们从不写 stdin → 立即关闭,防止 CLI 卡在读 stdin。/ Close stdin immediately:
    // codex waits for stdin EOF ("Reading additional input from stdin...") otherwise.
    // stdin 迁移模式:prompt 经 stdin 写入后再关闭(见 CliEngineConfig 注释)。
    try {
      if (opts.input && child.stdin) child.stdin.write(opts.input);
      child.stdin?.end();
    } catch { /* already closed */ }
    let buf = '';
    const onChunk = (d: Buffer | string): void => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        opts.onLine(buf.slice(0, nl).replace(/\r$/, ''));
        buf = buf.slice(nl + 1);
      }
    };
    child.stdout?.on('data', onChunk);
    if (opts.onStderr) {
      // 分流模式:stderr 单独缓冲,不污染 stdout 的答案流。
      let ebuf = '';
      const onErrChunk = (d: Buffer | string): void => {
        ebuf += d.toString();
        let nl: number;
        while ((nl = ebuf.indexOf('\n')) >= 0) {
          opts.onStderr!(ebuf.slice(0, nl).replace(/\r$/, ''));
          ebuf = ebuf.slice(nl + 1);
        }
      };
      child.stderr?.on('data', onErrChunk);
      child.on('close', () => { if (ebuf.trim()) opts.onStderr!(ebuf); });
    } else {
      child.stderr?.on('data', onChunk);
    }
    const onAbort = (): void => {
      // 调用方可覆写终止策略(CLI 软打断用 SIGTERM 优雅退出;缺省走原 kill 逻辑)。
      if (opts.onAbort) {
        opts.onAbort(child);
        return;
      }
      try {
        if (process.platform === 'win32' && child.pid != null) {
          // .cmd shims spawn cmd.exe as the direct child; child.kill() only kills cmd.exe and
          // leaves the underlying claude/codex process running (and billable). /T kills the tree.
          execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
        } else {
          child.kill();
          // SIGTERM 后 2s 仍活着(卡死的 CLI 可能忽略 SIGTERM)→ 升级 SIGKILL,防进程残留继续烧钱。
          const pid = child.pid;
          const timer = setTimeout(() => {
            try { if (pid != null) process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
          }, 2_000);
          timer.unref?.();
          child.once('close', () => clearTimeout(timer));
        }
      } catch {
        /* already gone */
      }
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => {
      opts.signal.removeEventListener('abort', onAbort);
      resolve(-1);
    });
    child.on('close', (code) => {
      opts.signal.removeEventListener('abort', onAbort); // 清理 listener,防止 AbortSignal 上堆积 dead listeners
      if (buf.trim()) opts.onLine(buf);
      resolve(code ?? 0);
    });
  });
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '{}';
  } catch {
    return '{}';
  }
}

// MARK: CLI 引擎适配器 / CLI engine adapter
// ─────────────────────────────────────────────────────────────────────────
// ClaudeCodeEngine / CodexEngine 的公共骨架:拼 prompt、resolveBin、resume、
// 逐行解析、退出兜底全部收在这里;差异(bin、argv 模板、行→事件映射、memory
// 注入方式、退出文案)下沉为 CliEngineConfig。这也是第三方 agent 插件化
// (plugin:<name> 引擎)的地基 —— 插件引擎将以 config + 行解析钩子注册,
// 复用同一套 spawn/解析/兜底骨架。行为与拆分前逐行等价。
// Shared skeleton for Claude Code / Codex engines. Differences (bin, argv
// template, line→event mapping, memory injection, exit fallback) live in
// config. This is the groundwork for plugin-provided engines.
export interface CliLineParseCtx {
  conv: Conversation;
  emit: (e: AgentEvent) => void;
}

export interface CliEngineConfig {
  /** 引擎 id(= Engine.name,插件化后为 plugin:<name>)。 */
  name: EngineKind;
  /** CLI 可执行名(resolveBin 用)。 */
  bin: string;
  /** CLI 不在 PATH 时的报错文案 key(可带 {bin} 占位符)。 */
  notFoundKey: string;
  /** 退出时未见终态事件的报错文案 key(可带 {label}/{code}/{tail} 占位符)。 */
  noResultKey: string;
  /** 显示名(notFound/noResult 文案里的 {label})。插件引擎用 spec.label。 */
  label?: string;
  /** argv 组装(含 resume 与 memory 注入;prompt 由适配器拼好传入)。
   *  返回 {args, stdin?}:bin 是 shell shim(.cmd/.bat)时,适配器优先用 stdin 传递
   *  prompt 内容(shell:true 下 argv 里的 prompt 有 cmd 元字符注入风险)。
   *  claude/codex 内置 config 已迁移;插件引擎可自行选择(保持 argv 兼容)。 */
  buildArgs: (p: {
    prompt: string;
    /** 注入块的结构化 parts —— 各引擎自行决定怎么注入(claude 拼一起走
     *  --append-system-prompt,codex 各自 trim 后 --- join 前置拼 prompt)。 */
    inject: { persona: string; sourceHint: string; rules: string; context: string; memory: string };
    cwd: string;
    sessionId: string | null;
    s: AppSettings;
    /** 本次 spawn 是否走 shell shim(此时返回 stdin 更安全)。 */
    shell: boolean;
  }) => { args: string[]; stdin?: string };
  /** 单行 stdout/stderr → AgentEvent。 */
  parseLine: (line: string, ctx: CliLineParseCtx) => void;
  /** run 开始时重置跨行状态(去重表 / pending 表)—— 原版引擎每轮新建,
   *  持久化会导致跨轮相同文本被误判重复。 */
  beginRun?: (convId: string) => void;
  /** 会话删除时释放引擎侧 per-conv 状态(与 Engine.releaseConv 同义,CLI 配置版)。 */
  releaseConv?: (convId: string) => void;
  /** 退出兜底覆写(返回 undefined 走默认文案)。codex 用它拼 exit code +
   *  stderr tail + 版本提示;claude 不需要(走默认)。 */
  onExitFallback?: (p: { code: number; conv: Conversation }) => string | undefined;
  /** 退出码 0 且无终态事件 → 补 done 而非报错(plain 协议 CLI 用:
   *  整段 stdout 当答案,正常退出即完成)。 */
  exitZeroAsDone?: boolean;
  /** stderr 分流:plain 协议把 stderr 从答案流剥离,非零退出时拼进错误兜底。
   *  claude/codex 不分流(stderr 混流进 onLine,由解析器自己收集 tail)。 */
  splitStderr?: boolean;
}

class CliEngineAdapter implements Engine {
  readonly name: EngineKind;
  constructor(private cfg: CliEngineConfig) {
    this.name = cfg.name;
  }

  releaseConv(convId: string): void {
    this.cfg.releaseConv?.(convId);
    clearKillHook(convId); // 会话删除:kill hook 一并撤(与 codexStates/claudePending 同生命周期)
  }

  async run({ conv, memoryBlock, rulesBlock, contextBlock, refBlock, signal, onEvent }: EngineRunOpts): Promise<void> {
    const basePrompt = conv.turns[conv.turns.length - 1]?.prompt ?? '';
    // 跨引擎上下文:切到 CLI 引擎时注入(首次消费后清除)
    // Cross-engine context: injected when switching to a CLI engine, consumed once.
    const crossCtx = conv.crossEngineContext;
    if (crossCtx) conv.crossEngineContext = null;
    const prompt = [basePrompt, pullFailureDirective(conv.id) || null, refBlock || null, crossCtx || null].filter(Boolean).join('\n\n');
    const cwd = conv.cwd;
    const s = getSettings();
    const bin = resolveBin(this.cfg.bin);
    if (!bin.found) {
      onEvent({ type: 'error', message: t(s.lang, this.cfg.notFoundKey, { bin: this.cfg.bin }) });
      return;
    }
    // KINET.md 规则 + KINET-CONTEXT.md 背景 + memory —— 注入方式因引擎而异(buildArgs 决定)。
    // goal 不注入 CLI 引擎:Claude Code / Codex 自带 CLAUDE.md / AGENTS.md 等机制管理目标。
    const inject = {
      persona: personaSection(conv),
      sourceHint: sourceHintSection(conv),
      rules: rulesBlock ?? '',
      context: contextBlock ?? '',
      memory: memoryBlock,
    };

    // 终态标记由适配器托管:包装 emit 截获 done/error/sessionStarted,
    // 保证 --resume 记账与「恰好一次终态」契约不侵入各引擎解析器。
    // The adapter owns terminal-state bookkeeping by wrapping emit, so
    // parsers stay pure line→event mappings.
    let sawTerminal = false;
    const emit = (e: AgentEvent): void => {
      if (e.type === 'sessionStarted') conv.engineSessionId = e.id;
      if (e.type === 'done' || e.type === 'error') sawTerminal = true;
      onEvent(e);
    };
    this.cfg.beginRun?.(conv.id);
    const onLine = (line: string): void => this.cfg.parseLine(line, { conv, emit });
    // stderr 分流模式(plain 协议):tail 缓冲供非零退出兜底引用。
    const stderrTail: string[] = [];
    const onStderr = this.cfg.splitStderr
      ? (line: string): void => {
          stderrTail.push(line.trim());
          if (stderrTail.length > 8) stderrTail.shift();
        }
      : undefined;

    // 安全迁移:shell shim(.cmd/.bat)下 stdin 有值 → prompt 内容经 stdin 传递,
    // argv 只留 flag(与 runCliOneShot 的修复同款,防 cmd 元字符注入)。
    // 无输出看门狗:CLI 停止产出(无 stdout/stderr 行)超过 5 分钟 → 视为挂死,
    // 主动 kill 并发 error 终态。此前唯一终止手段是用户手动 abort,turn 永远 running。
    const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
    let idleTimer: NodeJS.Timeout | null = null;
    let idleFired = false;
    let childRef: import('node:child_process').ChildProcess | null = null;
    const killIdle = (why: string): void => {
      try {
        const pid = childRef?.pid;
        if (pid != null) {
          if (process.platform === 'win32') execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
          else process.kill(pid, 'SIGKILL');
        }
      } catch { /* already gone */ }
      onEvent({ type: 'error', message: why });
    };
    const armIdle = (): void => {
      if (idleFired) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleFired = true;
        idleTimer = null;
        killIdle(`${this.cfg.label ?? String(this.cfg.name)} 5 分钟无任何输出,已终止(可能挂死)。请重试或检查 CLI 状态。`);
      }, IDLE_TIMEOUT_MS);
      idleTimer.unref?.();
    };
    const bumpIdle = (): void => { if (!idleFired) armIdle(); }; // 每行输出重置看门狗
    armIdle(); // 启动即布防(应对 spawn 后完全不产出的场景)
    const wrappedOnLine = (line: string): void => { bumpIdle(); onLine(line); };
    const wrappedOnStderr = onStderr ? (line: string): void => { bumpIdle(); onStderr(line); } : undefined;
    // ── CLI 软打断(Steer)主循环 ──
    // CLI 子进程没有注入通道,采用 kill + resume 重发:
    // 1. spawn 当前段(首轮带原 prompt;被打断后的续段带 --resume + [⚡ 用户打断] 指令);
    // 2. interrupt() → pushSteer + triggerKill,SIGTERM 杀子进程(2.5s 兜底 SIGKILL);
    // 3. runBin 退出后循环边界 pull steer:有 → status 反馈 + 续段重跑;
    //    无 → 没有待注入文本(纯 kill = idle 看门狗误杀/异常退出),走下方退出兜底。
    let lastExitCode = 0;
    let args = this.cfg.buildArgs({ prompt, inject, cwd, sessionId: conv.engineSessionId, s, shell: bin.shell });
    // 软打断的 kill 通道:interrupt() 写完 steer 缓冲后调 triggerKill 真正杀子进程,
    // runBin 才会退出、外层循环才能到达 pull 边界。closure 读 childRef(每次 spawn 刷新)。
    setKillHook(conv.id, () => {
      const pid = childRef?.pid;
      if (pid == null) return;
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
        } else {
          process.kill(pid, 'SIGTERM');
          const timer = setTimeout(() => {
            try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
          }, 2_500);
          timer.unref?.();
        }
      } catch { /* already gone */ }
    });
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (signal.aborted) return; // user cancelled before spawn — not an error
      const exitCode = await runBin(bin, args.args, {
        cwd, signal, onLine: wrappedOnLine, onStderr: wrappedOnStderr, input: bin.shell ? args.stdin : undefined,
        onSpawn: (c) => { childRef = c; },
        onAbort: (child) => {
          // 分级终止:先 SIGTERM 给 CLI 存盘落盘的机会(部分 CLI 会写 session 文件),
          // 2.5s 后仍活着 → SIGKILL 强杀,防进程残留继续烧钱。Windows 无 SIGTERM 语义,直接 taskkill /T。
          try {
            if (process.platform === 'win32' && child.pid != null) {
              execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
            } else if (child.pid != null) {
              child.kill('SIGTERM');
              const timer = setTimeout(() => {
                try { if (child.pid != null) process.kill(child.pid!, 'SIGKILL'); } catch { /* already gone */ }
              }, 2_500);
              timer.unref?.();
              child.once('close', () => clearTimeout(timer));
            }
          } catch { /* already gone */ }
        },
      });
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (signal.aborted) return; // user cancelled — not an error
      // 软打断路径:triggerKill 杀掉子进程后缓冲里有待注入的打断 → resume 续跑。
      // pull 必须在 sawTerminal 判定之后:sawTerminal(本轮已有 done/error)时不取,
      // 文本留在缓冲里由 TaskManager 收尾 clearSteer 清理 —— 否则取走即丢,UI 却报了成功。
      if (sawTerminal) break;
      const pendingSteer = pullSteer(conv.id);
      if (pendingSteer) {
        onEvent({ type: 'status', text: t(s.lang, 'tmgr.steeredCli') });
        // 续段 prompt:--resume 接上原 session,打断文本作为新的 user 消息重发。
        const seg = steerText(pendingSteer);
        args = this.cfg.buildArgs({ prompt: seg, inject: { persona: '', sourceHint: '', rules: '', context: '', memory: '' }, cwd, sessionId: conv.engineSessionId, s, shell: bin.shell });
        idleFired = false; // 复位看门狗:否则续段 armIdle() 被 idleFired 挡住,续段挂死无人管
        armIdle(); // 续段重新布防
        continue;
      }
      lastExitCode = exitCode;
      break;
    }
    clearKillHook(conv.id); // run 收尾(正常终态/错误兜底):kill hook 必须撤,防泄漏到下一轮
    if (!sawTerminal) {
      // plain 协议:退出码 0 = 正常完成,补 done(答案已由 token 流发完)。
      if (this.cfg.exitZeroAsDone && lastExitCode === 0) {
        onEvent({ type: 'done' });
        return;
      }
      // 退出兜底:config 可覆写(拼 exit code / stderr tail / 版本提示)。
      const label = this.cfg.label ?? String(this.cfg.name);
      const tail = stderrTail.join(' | ');
      const fallback = this.cfg.onExitFallback?.({ code: lastExitCode, conv }) ?? t(s.lang, this.cfg.noResultKey, { label, code: lastExitCode, tail: tail ? ' — ' + tail : '' });
      onEvent({ type: 'error', message: fallback });
    }
  }
}

// MARK: Claude Code config(claude -p --output-format stream-json)
// 行解析器为纯函数风格;跨行状态(pending tool_use 配对表)按 conv.id 存放。
const claudePending = new Map<string, Map<string, { name: string; args: string }>>();
function claudePendingOf(convId: string): Map<string, { name: string; args: string }> {
  let m = claudePending.get(convId);
  if (!m) {
    m = new Map();
    claudePending.set(convId, m);
  }
  return m;
}

function claudeParseLine(line: string, { conv, emit }: CliLineParseCtx): void {
  let obj: Record<string, any>;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  const s = getSettings();
  const pending = claudePendingOf(conv.id);
  const type: string = obj.type;
  if (type === 'system') {
    const sub = obj.subtype;
    if (sub === 'init' && obj.session_id) emit({ type: 'sessionStarted', id: obj.session_id });
    else if (sub === 'api_retry')
      emit({ type: 'status', text: t(s.lang, 'eng.apiRetry', { error: obj.error ?? '', status: obj.error_status ?? '', attempt: obj.attempt ?? 0, max: obj.max_retries ?? 0 }) });
    else if (sub === 'status' && obj.status === 'requesting') emit({ type: 'status', text: t(s.lang, 'eng.requesting') });
  } else if (type === 'stream_event') {
    const delta = obj.event?.delta;
    if (delta?.type === 'text_delta' && delta.text) emit({ type: 'token', text: delta.text });
  } else if (type === 'assistant') {
    const content = obj.message?.content;
    if (Array.isArray(content))
      for (const b of content)
        if (b.type === 'tool_use') pending.set(b.id ?? '', { name: b.name ?? '', args: safeStringify(b.input ?? {}) });
  } else if (type === 'user') {
    const content = obj.message?.content;
    if (Array.isArray(content))
      for (const b of content)
        if (b.type === 'tool_result') {
          const txt = Array.isArray(b.content)
            ? b.content.map((x: Record<string, any>) => x.text || '').join('')
            : typeof b.content === 'string'
              ? b.content
              : '';
          const p = pending.get(b.tool_use_id ?? '');
          if (p) {
            pending.delete(b.tool_use_id ?? '');
            trackFileOpFromToolEvent(conv.id, p.name, p.args);
            emit({ type: 'tool', name: p.name, args: p.args, result: txt });
          } else emit({ type: 'tool', name: 'tool', args: '', result: txt });
        }
  } else if (type === 'result') {
    // total_cost_usd is the cost of THIS `claude -p` invocation (one per turn, even with
    // --resume), so += accumulates correctly across turns. Claude ≥2.1 result also carries
    // full usage (input / cache_read / output) — pass them through for the per-turn split.
    const c = typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : Number(obj.total_cost_usd);
    const u = obj.usage ?? {};
    const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
    const inT = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
    const outT = num(u.output_tokens);
    if (!Number.isNaN(c) && c > 0) {
      emit({ type: 'cost', usd: c, tokens: inT + outT, tokensIn: inT, tokensOut: outT, source: 'claude' });
    } else if (!Number.isNaN(c) && c === 0 && inT + outT > 0) {
      // cost 字段异常(字符串/非法值 → NaN,或 0)但有 usage → 按 token 估算兜底,
      // 此前整条 cost 事件被静默丢弃,该轮花费漏记。
      emit({ type: 'cost', usd: priceUSD(getSettings().model, inT, outT), tokens: inT + outT, tokensIn: inT, tokensOut: outT, source: 'claude' });
    }
    const isErr = obj.is_error === true || (typeof obj.subtype === 'string' && obj.subtype.startsWith('error'));
    if (isErr) emit({ type: 'error', message: obj.result ?? obj.subtype ?? t(s.lang, 'eng.claudeError') });
    else emit({ type: 'done' });
  }
}

export function claudeCliConfig(): CliEngineConfig {
  return {
    name: 'claudeCode',
    bin: 'claude',
    notFoundKey: 'eng.claudeNotFound',
    noResultKey: 'eng.claudeNoResult',
    beginRun: (convId) => claudePending.delete(convId),
    releaseConv: (convId) => claudePending.delete(convId), // P1: 会话删除即清(同 codexStates)
    buildArgs: ({ prompt, inject, cwd, sessionId, s, shell }) => {
      const permissionMode = CLAUDE_PERM[effectiveSandbox(s)];
      const args = [
        '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--permission-mode', permissionMode,
        '--allowedTools', 'Read,Edit,Write,Bash,Glob,Grep',
        '--add-dir', cwd,
      ];
      if (sessionId) args.push('--resume', sessionId);
      // 同一个 flag 只能传一次,顺序拼接。/ One flag once, concatenated in order.
      const memoryInject = inject.persona + inject.sourceHint + inject.rules + inject.context + inject.memory;
      // P1-fix: shell shim(.cmd/.bat)下 prompt/memory 不进 argv —— cmd 元字符注入。
      // prompt 经 stdin(`claude -p` 从 stdin 读);memory 注入块改为前置拼进 stdin
      // (--append-system-prompt 的值同样含用户数据,不能走 argv)。语义从"系统提示"
      // 降为"前缀上下文",仅影响 .cmd Windows 环境且远优于命令注入。
      if (shell) {
        args.unshift('-p');
        const stdin = memoryInject.trim() ? `${memoryInject}\n\n---\n\n${prompt}` : prompt;
        return { args, stdin };
      }
      args.unshift('-p', prompt);
      if (memoryInject.trim()) args.push('--append-system-prompt', memoryInject);
      return { args };
    },
    parseLine: claudeParseLine,
  };
}

// MARK: Codex config(codex exec --json)
// 跨行状态(stderrTail / seenAgentText)按 conv.id 存放。
const codexStates = new Map<string, { stderrTail: string[]; seenAgentText: Set<string> }>();
function codexStateOf(convId: string): { stderrTail: string[]; seenAgentText: Set<string> } {
  let m = codexStates.get(convId);
  if (!m) {
    m = { stderrTail: [], seenAgentText: new Set() };
    codexStates.set(convId, m);
  }
  return m;
}

function codexParseLine(line: string, { conv, emit }: CliLineParseCtx): void {
  let obj: Record<string, any>;
  try {
    obj = JSON.parse(line);
  } catch {
    const tr = line.trim();
    if (tr) {
      const st = codexStateOf(conv.id);
      st.stderrTail.push(tr);
      if (st.stderrTail.length > 8) st.stderrTail.shift();
    }
    return;
  }
  const s = getSettings();
  const st = codexStateOf(conv.id);
  // codex emits agent_message both as a top-level event and inside item.completed (same text).
  // Dedup by text so the answer isn't doubled. Token fragments differ, so this only catches repeats.
  const emitMsg = (text: string): void => {
    if (text && !st.seenAgentText.has(text)) {
      st.seenAgentText.add(text);
      emit({ type: 'token', text });
    }
  };
  switch (obj.type as string) {
    case 'thread.started':
      if (obj.thread_id) emit({ type: 'sessionStarted', id: obj.thread_id });
      break;
    case 'turn.started':
      emit({ type: 'status', text: t(s.lang, 'eng.requesting') });
      break;
    case 'item.completed': {
      const item = obj.item;
      const it = item?.type;
      if (it === 'agent_message' && typeof item.text === 'string') emitMsg(item.text);
      else if (it === 'command_execution')
        emit({
          type: 'tool',
          name: 'shell',
          args: item.command ?? '',
          result: (item.aggregated_output ?? '') + (item.exit_code != null ? ` (exit ${item.exit_code})` : ''),
        });
      else if (it === 'patch_applied') { trackFileOpFromToolEvent(conv.id, 'edit_file', JSON.stringify({ path: item.path ?? item.command ?? '' })); emit({ type: 'tool', name: 'patch', args: item.path ?? item.command ?? '', result: '已应用' }); }
      break;
    }
    case 'agent_message':
      if (typeof obj.message === 'string') emitMsg(obj.message);
      break;
    case 'command_executed': {
      const argv = obj.command?.argv;
      const name = argv?.[0] ?? 'shell';
      const a = Array.isArray(argv) ? argv.slice(1).map(String).join(' ') : '';
      const out = (obj.stdout ?? '') + (obj.stderr ? `\n[stderr]${obj.stderr}` : '');
      emit({ type: 'tool', name, args: a, result: out });
      break;
    }
    case 'patch_applied':
      trackFileOpFromToolEvent(conv.id, 'edit_file', JSON.stringify({ path: obj.path ?? '' }));
      emit({ type: 'tool', name: 'patch', args: obj.path ?? '', result: '已应用' });
      break;
    case 'turn.completed': {
      const num = (v: unknown): number => (typeof v === 'number' ? v : parseInt(String(v), 10) || 0);
      const cost = obj.total_cost_usd ?? obj.cost_usd;
      const inT = num(obj.usage?.input_tokens);
      const outT = num(obj.usage?.output_tokens);
      // tokens_used 数值化:服务端返回字符串/异常类型时直接进 cost 事件会让下游累加变 NaN/拼接。
      const tokens = num(obj.tokens_used) || inT + outT;
      const costN = typeof cost === 'number' ? cost : num(cost);
      if (costN > 0) {
        emit({ type: 'cost', usd: costN, tokens, tokensIn: inT, tokensOut: outT, source: 'codex' });
      } else if (obj.usage && inT + outT > 0) {
        // No cost field → estimate from token counts. Codex's own model isn't known here, so
        // this falls back to the Direct model's rate (rough — prefer when Codex reports cost).
        const usd = priceUSD(getSettings().model, inT, outT);
        emit({ type: 'cost', usd, tokens: inT + outT, tokensIn: inT, tokensOut: outT, source: 'codex' });
      }
      emit({ type: 'done' });
      break;
    }
    case 'turn.failed':
      emit({ type: 'error', message: obj.error?.message ?? (typeof obj.error === 'string' ? obj.error : t(s.lang, 'eng.codexFailed')) });
      break;
    case 'error':
      if (obj.message) emit({ type: 'status', text: t(s.lang, 'eng.codexMsg', { msg: obj.message }) });
      break;
  }
}

export function codexCliConfig(): CliEngineConfig {
  return {
    name: 'codex',
    bin: 'codex',
    notFoundKey: 'eng.codexNotFound',
    noResultKey: 'eng.codexNoResult',
    beginRun: (convId) => codexStates.delete(convId),
    releaseConv: (convId) => codexStates.delete(convId), // P1: 会话删除也清(seenAgentText 持有整段输出文本)
    // 退出兜底:拼真实 exit code + stderr tail;CLI 版本不兼容时给友好提示。
    onExitFallback: ({ code, conv }) => {
      const s = getSettings();
      const tail = codexStateOf(conv.id).stderrTail.join(' | ');
      const versionHint = /unknown flag|unrecognized|unexpected argument/i.test(tail)
        ? '\n💡 可能是 Codex CLI 版本不兼容,请检查并更新 codex 后重试。'
        : '';
      return t(s.lang, 'eng.codexNoResult', { code, tail: tail ? ' — ' + tail : '' }) + versionHint;
    },
    buildArgs: ({ prompt, inject, cwd, sessionId, s, shell }) => {
      const sandboxKind = effectiveSandbox(s);
      // codex has no --append-system-prompt flag → rules + context + memory 前置拼到 prompt。
      const head = [inject.persona.trim(), inject.sourceHint.trim(), inject.rules.trim(), inject.context.trim(), inject.memory.trim()].filter(Boolean).join('\n\n---\n\n');
      const fullPrompt = head ? `${head}\n\n---\n\n${prompt}` : prompt;
      // exec-level flags (--json/-C/--add-dir/-s/--skip-git-repo-check) MUST precede the resume subcommand,
      // else clap parses them as resume args and exits status=2.
      const args = ['exec', '--json', '--skip-git-repo-check', '-C', cwd, '--add-dir', cwd, '-s', CODEX_SANDBOX[sandboxKind]];
      if (sessionId) args.push('resume', sessionId);
      // P1-fix: shell shim(.cmd/.bat)下 fullPrompt 不进 argv,经 stdin 传入
      // (codex exec 无位置参数时从 stdin 读 prompt;与 runCliOneShot 同款)。
      if (shell) return { args, stdin: fullPrompt };
      args.push(fullPrompt);
      return { args };
    },
    parseLine: codexParseLine,
  };
}

import { DirectV2Engine } from './DirectV2Engine';
import { DirectV3Engine } from './V3';
import { DirectV4Engine } from './V4';
import { DirectV5Engine } from './V5';

export function buildEngines(confirm: (cmd: string) => Promise<boolean>, ask?: ToolCtx['ask']): Map<EngineKind, Engine> {
  const engines = new Map<EngineKind, Engine>([
    ['direct', new DirectEngine(confirm, ask)],
    ['directV2', new DirectV2Engine(confirm, ask)],
    ['directV3', new DirectV3Engine(confirm, ask)],
  ]);
  // V4(Legis)插件化:与 claude-code/codex 同模式 —— 引擎实现内置(V4Engine),
  // plugins/legis-engine/plugin.json 提供开关。默认关闭(实验引擎),开启后解锁。
  // V4 (Legis) is plugin-gated like claude-code/codex: builtin implementation +
  // plugin manifest toggle. Off by default (experimental).
  // claudeCode / codex v3.2 插件化:插件目录 plugins/claude-code、plugins/codex 提供
  // manifest(设置页可单独开关),但引擎仍走内置 config(保 sandbox 映射 / --resume /
  // 语义化报错),不走声明式 pluginCliConfig。开关以插件启停为准(替代 enableCliEngines)。
  const pluginNames = new Set(pluginEngines().map((p) => p.pluginName));
  if (pluginNames.has('legis-engine')) engines.set('directV4', new DirectV4Engine(confirm));
  // V5(Phylum)同款插件门:phylum-engine 插件开关控制,默认关闭(实验引擎)。
  // confirm 直传(写类工具照样走 shell 确认桥);基因库由引擎自持(userData/phylum/)。
  if (pluginNames.has('phylum-engine')) engines.set('directV5', new DirectV5Engine(confirm));
  if (pluginNames.has('claude-code')) engines.set('claudeCode', new CliEngineAdapter(claudeCliConfig()));
  if (pluginNames.has('codex')) engines.set('codex', new CliEngineAdapter(codexCliConfig()));
  // 其余插件引擎(Plugin SDK v3):plugin:<name> 注册,复用 CliEngineAdapter 骨架。
  // 与内置 id 冲突不可能(前缀隔离),插件之间重名 → 后者覆盖(与 tools 摊平同语义)。
  // 内置开关型(engine.id 指向内置 kind、无 bin)的已在上方按内置实现注册,不重复挂 adapter。
  for (const { pluginName, spec } of pluginEngines()) {
    if (pluginName === 'claude-code' || pluginName === 'codex') continue; // 已按内置 config 注册
    if (!spec.bin) continue; // 内置开关型(如 legis-engine):无 bin,不走 CliEngineAdapter
    engines.set(`plugin:${pluginName}` as EngineKind, new CliEngineAdapter(pluginCliConfig(pluginName, spec)));
  }
  return engines;
}

// MARK: 插件引擎(Plugin SDK v3)
// ─────────────────────────────────────────────────────────────────────────
// PluginEngineSpec(声明式 manifest 字段)→ CliEngineConfig 的转换层。
// 插件不写 JS 解析器;行→事件映射从 protocol 预设选:
//   ndjson      {"type":"token","text":..} / {"type":"tool",...} / {"type":"done"} / {"type":"error","message":..}
//   jsonl-claude  claude -p --output-format stream-json 兼容(复用 claudeParseLine 语义)
//   jsonl-codex   codex exec --json 兼容(复用 codexParseLine 语义)
//   plain        整段 stdout 当 token 流(非 JSON 行原样发 token,退出时无 done → 兜底 error;
//                退出码 0 → 适配器在 close 后补一个 done,见 protocolPlain 的 flush)
function pluginCliConfig(pluginName: string, spec: PluginEngineSpec): CliEngineConfig {
  const label = spec.label ?? pluginName;
  const protocol = spec.protocol ?? 'plain';
  // v3.1: 设置占位符插值(注册期)。用户值来自 settings.pluginSettings,
  // 未填回落 schema default,再不回落原样保留(可能是 {cwd} 运行时占位符)。
  // Interpolate {key} placeholders from user settings at registration time.
  const userVals = getSettings().pluginSettings?.[pluginName] ?? {};
  const interp = (s: string): string =>
    s.replace(/\{([\w-]+)\}/g, (m, k: string) => {
      if (k in userVals && userVals[k] !== '') return userVals[k];
      const d = spec.settings?.find((x) => x.key === k)?.default;
      return d !== undefined && d !== '' ? d : m; // 保留原占位符({cwd} 等)
    });
  return {
    name: `plugin:${pluginName}` as EngineKind,
    bin: interp(spec.bin ?? ''),
    label,
    notFoundKey: 'eng.pluginNotFound',
    noResultKey: 'eng.pluginNoResult',
    buildArgs: ({ prompt, inject, cwd, sessionId, shell }) => {
      const args = [...(spec.args ?? [])].map(interp);
      for (const f of spec.cwdFlags ?? []) args.push(interp(f).replace('{cwd}', cwd));
      if (spec.resume && sessionId) {
        // flag 模式: --resume <id>;subcommand 模式: session resume <id>(resumeFlag 可含空格)。
        if (spec.resume.mode === 'subcommand') args.push(...spec.resume.resumeFlag.split(/\s+/), sessionId);
        else args.push(spec.resume.resumeFlag, sessionId);
      }
      const head = [inject.persona.trim(), inject.sourceHint.trim(), inject.rules.trim(), inject.context.trim(), inject.memory.trim()].filter(Boolean).join('\n\n---\n\n');
      // .cmd/.bat shim(shell:true)下 prompt/persona(用户+模型可控)进 argv = cmd 元字符注入面
      // (CVE-2024-27980 同族)。统一改走 stdin —— 与内置 claude/codex 的迁移策略一致;
      // 内置 CLI 能读 stdin,插件 CLI 只要能从 stdin 接 prompt 就兼容(多数 agent CLI 均支持)。
      const full = spec.inject === 'system'
        ? (head ? `${head}\n\n---\n\n${prompt}` : prompt)
        : (head ? `${head}\n\n---\n\n${prompt}` : prompt);
      if (spec.inject === 'system') {
        const flag = interp(spec.systemFlag ?? '--append-system-prompt');
        if (head) args.push(flag);
      }
      if (shell) {
        // shell shim → prompt 走 stdin(input 由 runBin 写入),argv 不携带任何可控文本。
        if (spec.appendPrompt !== false) return { args, input: full };
        return { args, input: head };
      }
      // 真实二进制(干净 argv)→ 保持 argv 直传(兼容不读 stdin 的 CLI)。
      if (spec.inject === 'system') {
        // head 已按 flag 注入,这里只补 prompt
        if (spec.appendPrompt !== false) args.push(prompt);
        return { args };
      }
      if (spec.appendPrompt !== false) args.push(full);
      return { args };
    },
    parseLine: pluginProtocolParser(protocol, pluginName),
    // plain:CLI 正常退出即完成,答案由 token 流发完;非零退出仍走兜底报错。
    exitZeroAsDone: protocol === 'plain',
    // plain:stderr 从答案流剥离,非零退出时拼进错误(如 git 的 usage 报错)。
    splitStderr: protocol === 'plain',
  };
}

// protocol 预设 → parseLine。per-conv 跨行状态(ndjson 的 pending tool 表等)复用
// claude/codex 的 conv-id Map 机制;plain 无状态。
function pluginProtocolParser(protocol: string, pluginName: string): (line: string, ctx: CliLineParseCtx) => void {
  switch (protocol) {
    case 'jsonl-claude': {
      // 复用 claudeParseLine:pending tool_use 配对表已按 conv.id 隔离。
      const inner = claudeParseLine;
      return (line, ctx) => inner(line, ctx);
    }
    case 'jsonl-codex':
      return codexParseLine;
    case 'jsonl-gemini': {
      // gemini --output-format stream-json: init(session_id)/message(role+content,
      // assistant delta=true 增量)/tool_use(tool_id+tool_name+parameters)/
      // tool_result(tool_id+status+output)/error(severity)/result(status+stats)。
      // schema 源: google-gemini/gemini-cli packages/core/src/output/types.ts (v0.67)。
      // pending tool_use 按 conv.id 隔离,tool_result 到达配对 emit。
      const pending = new Map<string, Map<string, { name: string; args: string }>>();
      return (line, { conv, emit }) => {
        const tr = line.trim();
        if (!tr) return;
        let obj: Record<string, any>;
        try {
          obj = JSON.parse(tr);
        } catch {
          return; // 非 JSON 行忽略(与 claude/codex 同策略)
        }
        let m = pending.get(conv.id);
        if (!m) {
          m = new Map();
          pending.set(conv.id, m);
        }
        switch (obj.type as string) {
          case 'init':
            if (obj.session_id) emit({ type: 'sessionStarted', id: String(obj.session_id) });
            break;
          case 'message':
            if (obj.role === 'assistant' && typeof obj.content === 'string' && obj.content) {
              emit({ type: 'token', text: obj.delta === false ? obj.content + '\n' : obj.content });
            }
            break;
          case 'tool_use':
            m.set(String(obj.tool_id ?? ''), {
              name: String(obj.tool_name ?? 'tool'),
              args: safeStringify(obj.parameters ?? {}),
            });
            break;
          case 'tool_result': {
            const p = m.get(String(obj.tool_id ?? ''));
            if (p) {
              m.delete(String(obj.tool_id ?? ''));
              trackFileOpFromToolEvent(conv.id, p.name, p.args);
              emit({
                type: 'tool',
                name: p.name,
                args: p.args,
                result:
                  typeof obj.output === 'string'
                    ? obj.output
                    : obj.error?.message
                      ? String(obj.error.message)
                      : '',
              });
            }
            break;
          }
          case 'error':
            // severity=warning 是非致命告警,gemini 自己会继续;只把 error 级别当终态
            if (obj.severity === 'error') emit({ type: 'error', message: String(obj.message ?? 'gemini error') });
            break;
          case 'result': {
            // stats 换算成本事件(免费但口径如实:tokens 真实、usd=0)
            const st = obj.stats ?? {};
            emit({
              type: 'cost',
              usd: 0,
              tokens: Number(st.total_tokens) || 0,
              tokensIn: Number(st.input_tokens) || 0,
              tokensOut: Number(st.output_tokens) || 0,
              source: 'gemini-cli',
            });
            if (obj.status === 'error') {
              emit({ type: 'error', message: obj.error?.message ? String(obj.error.message) : 'gemini session failed' });
            } else {
              emit({ type: 'done' });
            }
            break;
          }
        }
      };
    }
    case 'ndjson': {
      const pending = new Map<string, Map<string, { name: string; args: string }>>();
      return (line, { conv, emit }) => {
        let obj: Record<string, any>;
        try {
          obj = JSON.parse(line);
        } catch {
          return; // 非 JSON 行忽略(与 claude/codex 同策略)
        }
        let m = pending.get(conv.id);
        if (!m) {
          m = new Map();
          pending.set(conv.id, m);
        }
        switch (obj.type as string) {
          case 'session':
            if (obj.session_id) emit({ type: 'sessionStarted', id: obj.session_id });
            break;
          case 'token':
            if (typeof obj.text === 'string') emit({ type: 'token', text: obj.text });
            break;
          case 'tool_start':
            if (obj.id) m.set(String(obj.id), { name: obj.name ?? 'tool', args: safeStringify(obj.args ?? {}) });
            break;
          case 'tool_end': {
            const p = m.get(String(obj.id ?? ''));
            if (p) {
              m.delete(String(obj.id));
              trackFileOpFromToolEvent(conv.id, p.name, p.args);
              emit({ type: 'tool', name: p.name, args: p.args, result: typeof obj.result === 'string' ? obj.result : safeStringify(obj.result ?? '') });
            } else if (typeof obj.result === 'string') emit({ type: 'tool', name: obj.name ?? 'tool', args: safeStringify(obj.args ?? {}), result: obj.result });
            break;
          }
          case 'tool':
            trackFileOpFromToolEvent(conv.id, String(obj.name ?? 'tool'), safeStringify(obj.args ?? {}));
            emit({ type: 'tool', name: String(obj.name ?? 'tool'), args: safeStringify(obj.args ?? {}), result: typeof obj.result === 'string' ? obj.result : safeStringify(obj.result ?? '') });
            break;
          case 'cost':
            emit({ type: 'cost', usd: Number(obj.usd) || 0, tokens: Number(obj.tokens) || 0 });
            break;
          case 'error':
            emit({ type: 'error', message: String(obj.message ?? `${pluginName} error`) });
            break;
          case 'done':
            emit({ type: 'done' });
            break;
        }
      };
    }
    case 'plain':
    default:
      // 整行当 token。done 由适配器退出兜底补(退出码 0 且无终态 → 不可行,适配器只兜 error;
      // 所以 plain 协议约定:CLI 正常退出前最后一行输出 JSON {"type":"done"} 也会被解析。
      // 更简单的兜底:退出码 0 且从未发过 done → 这里跟踪不了,靠 onExitFallback 判 code===0 补 done)。
      //
      // 修复:JSON 终态探测收紧 —— 此前任何 {...} 形态的行都被尝试按协议事件解析,
      // CLI 答案里恰好是单行 JSON(如让 agent 输出一段 JSON 代码)会被误吞成 token 丢失。
      // 现在只认「带 recognizably 协议字段」的对象:type 字段必须是协议枚举值之一,
      // 否则原样当文本 token 下发。
      return (line, { emit }) => {
        const tr = line.trim();
        if (!tr) return;
        if (tr.startsWith('{') && tr.endsWith('}')) {
          try {
            const obj = JSON.parse(tr) as Record<string, unknown>;
            const ty = typeof obj?.type === 'string' ? obj.type : '';
            if (ty === 'done' || ty === 'error' || ty === 'sessionStarted' || ty === 'cost') {
              if (ty === 'done') { emit({ type: 'done' }); return; }
              if (ty === 'error') { emit({ type: 'error', message: String(obj.message ?? 'error') }); return; }
              if (ty === 'sessionStarted' && typeof obj.id === 'string') { emit({ type: 'sessionStarted', id: obj.id }); return; }
              if (ty === 'cost') {
                const usd = Number(obj.usd);
                emit({ type: 'cost', usd: Number.isNaN(usd) ? 0 : usd, tokens: Number(obj.tokens) || 0, tokensIn: Number(obj.tokensIn) || 0, tokensOut: Number(obj.tokensOut) || 0, source: String(obj.source ?? 'subagent') });
                return;
              }
            }
            // type 不是协议枚举(或无 type)→ CLI 的普通 JSON 输出,原样当文本
          } catch {
            /* 不是 JSON → 当普通文本 */
          }
        }
        emit({ type: 'token', text: line + '\n' });
      };
  }
}
