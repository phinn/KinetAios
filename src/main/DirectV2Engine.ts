// DirectV2Engine — Plan · Execute · Verify · Judge 四层架构引擎
//
// 核心思路:不是更快的 ReAct loop,而是像人类工程师一样工作 —— 先规划再执行,执行完验证。
//
// ┌─────────┐     ┌───────────┐     ┌──────────┐     ┌───────┐
// │ Planner │ ──► │ Executor  │ ──► │ Verifier │ ──► │ Judge │
// │ (规划)  │     │ (ReAct)   │     │ (验证)   │     │(裁决) │
// └─────────┘     └───────────┘     └──────────┘     └───────┘
//      ▲                                                 │
//      └────────────── 未完成? 重新规划 ─────────────────┘
//
// 与 v1 DirectEngine 的关键区别:
// 1. Plan-first:第一轮不执行任何工具,只输出结构化 plan(JSON)
// 2. Per-step execution:按 plan 步骤串行执行,每步独立的 ReAct loop
// 3. Verifier:每个步骤完成后自动验证(tsc / lint / test),失败自动重试(MAX_RETRIES)
// 4. Judge:独立 LLM 调用判定目标是否真正完成(不信模型自己说"搞定了")
// 5. Replan:Judge 判定未完成 → 重新规划(MAX_REPLANS 次)
//
// 设计约束:复用现有 runAgentLoop / provider / tools 基础设施,不重新发明轮子。
// 对于简单任务(无需分步),自动退化为 v1 单轮 ReAct + autoVerify。

import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, ChatMsg, Conversation } from '../shared/types';
import { resolveEnginePolicy } from '../shared/types';
import { runAgentLoop, compactHistory, trimHistoryToTokenBudget, estTokenCount, compactWithSpill, spillToFile } from './AgentLoop';
import { currentProvider, priceUSD } from './glm';
import { allTools, readOnlyTools, filterDisabledTools, shellExec, enforceBackgroundOpen, guardFocus, type Tool, type ToolCtx } from './tools';
import { repoMapHint } from './repo-map';
import { VISUAL_VERIFY_HINT } from './visual-verify';
import { INTENT_LEDGER_HINT } from './intent-ledger';
import { pullFailureDirective, isToolCoolingDown } from './failure-policy';
import { codemodeTool, codemodePromptSection } from './codemode';
import { getSettings, snapshot } from './settings';
import { resolveSubagentLimits, subagentMaxTurnsOpt, createSubagentGuard } from './subagent-budget';
import { rolePromptAddon } from './agent-roles';
import { teamPlaybookSection } from './team-playbooks';
import { resolveModelCaps } from './model-caps';
import { withExecRoute, withPlanRoute } from './model-router';
import { pullSteer, steerMessage } from './steer';
import { mcp } from './mcp';
import { pluginSystemPrompts } from './plugins';
import * as store from './store';
import {
  baseSystemPrompt,
  cwdAnchorSection,
  providerEconomicsSection,
  personaSection,
  sourceHintSection,
  loadProjectRules,
  SUBAGENT_PROMPT,
  SUBAGENT_TIMEOUT_MS,
  type Engine,
  type EngineRunOpts,
} from './engines';

// ════════════════════════════════════════════════════════════════════════
// Plan 数据结构
// ════════════════════════════════════════════════════════════════════════

interface PlanStep {
  id: string;
  title: string;
  description: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  verifyCommand?: string; // 验证命令(如 "npx tsc --noEmit")
  result?: string; // 执行后的输出摘要
  retryCount: number;
}

interface Plan {
  goal: string;
  steps: PlanStep[];
  summary: string; // 规划摘要(给用户看的)
}

// ════════════════════════════════════════════════════════════════════════
// 常量
// ════════════════════════════════════════════════════════════════════════

const MAX_RETRIES = 3; // 每步最多重试 3 次
const MAX_REPLANS = 2; // 最多重新规划 2 次

// v2 引擎追加的 systemPrompt 片段 —— 告诉模型 v2 的工作模式。
// P2-fix: <plan> 格式说明已移除 — 它只属于规划阶段(PLANNER_PROMPT 里有完整版),
// 常驻 system 会让执行阶段的模型反复输出 plan JSON,浪费输出预算且挤占
// write_file 等长参数的 max_tokens。
const V2_SYSTEM_SUFFIX = `
# 你是 Kaios v2 引擎 — 具备「先规划、再执行、执行完验证」能力

与传统 ReAct agent 不同,你的工作模式:
1. **先规划**:复杂任务会先由系统进入规划阶段产出执行计划
2. **再执行**:按照计划逐步执行,每步完成后报告进度
3. **会验证**:写完代码/配置后,主动运行验证命令(类型检查 / 测试 / lint)

## 中间结果落地(P0-2 重要):
当任务涉及多文件数据处理时(如 CSV/Excel 分析、跨文件统计),关键产出必须**显式持久化**:
- **首选 \`remember_fact(key, value)\`**:把数据存到 SQLite,后续步骤 \`recall_fact(key)\` 读出。持久、抗 trim/compact。
- **次选 临时文件**:把大数据写 \`_step1_summary.json\`、\`_step2_result.csv\`,后续步骤 \`read_file\` 读取。体积大但要全文搜时用。
- **绝对不要**只把数据塞进 step.result 摘要(会被截断,数据就丢了)
- 跨步骤共享时,key 用语义化命名(\`step1_file_list\` / \`step2_decisions\` / \`target_csv_paths\`)
`;

// Planner prompt —— 引导模型先探查再规划(只读工具,不执行写操作)。
const PLANNER_PROMPT = `你现在处于 v2 引擎的**规划阶段**。

你的任务:
1. 用只读工具(read_file / grep / glob / web_search / git_diff / recall_fact)探查项目现状
2. 理解代码结构、找到需要修改的文件、确认技术方案
3. 在回答末尾输出 \`<plan>\` JSON

**规划阶段只有内置只读工具(无 shell、无 MCP)。** 你只探查,不修改 —— 修改发生在执行阶段。

Plan 格式:
\`\`\`<plan>
{"goal":"任务目标","steps":[{"id":"1","title":"步骤标题","description":"具体做什么(足够详细,包含文件路径和关键逻辑)","verifyCommand":"验证命令(可选,如 npx tsc --noEmit)"}]}
</plan>\`\`\`

如果任务太简单不需要分步(比如单文件修改、快速查询),直接输出答案,不要输出 \`<plan>\`。
引擎会检测到没有 plan 并自动退化为普通模式。`;

// 自动加载 Skills:目录文本(autoLoadSkills 开关控制;executor 可见,planner 剥除)。
// Skill catalog for auto-load mode (executor sees it; planner strips it — readOnlyTools
// has no load_skill, so the catalog would instruct it to call a nonexistent tool).
function skillCatalogSection(cwd?: string): string {
  const { getSettings } = require('./settings') as typeof import('./settings');
  if (!getSettings().autoLoadSkills) return '';
  const { skillCatalogText } = require('./skills') as typeof import('./skills');
  const catalog = skillCatalogText(cwd);
  return catalog
    ? `\n\n# 可用 Skills(按需加载)\n⚠️ 动手前先扫一遍下面的名字。任务只要沾得上(素材/截图/首图/视频/上传/审计/推广/发布/蒸馏),\n就先 load_skill 再动手 —— 不许凭印象直接写脚本。名字看不出含义就 load_skill 看一眼,\n一次加载的成本远低于一次返工。\n当任务与下列某项匹配时必须先调用 load_skill:\n${catalog}\n`
    : '';
}

// Per-step executor prompt —— 告诉模型当前执行 plan 的哪个步骤。
const STEP_EXECUTOR_PROMPT = (step: PlanStep, allSteps: PlanStep[], planGoal: string) => `你现在处于 v2 引擎的**执行阶段**,正在执行以下 plan 步骤。

**会话目标:** ${planGoal}

**当前步骤 [${step.id}/${allSteps.length}]:** ${step.title}
**具体描述:** ${step.description}
${step.verifyCommand ? `**验证命令:** ${step.verifyCommand}` : ''}

**已完成步骤:**
${allSteps.filter((s) => s.status === 'done').map((s) => `  ✅ [${s.id}] ${s.title}: ${(s.result || '完成').slice(0, 500)}`).join('\n') || '  (无)'}

> 💡 前步关键数据:**优先用 \`recall_fact(key)\`** 读回(不被 trim 砍掉),其次 \`read_file\` 读临时文件。
> 📤 当前步完成时:如果产生了**后续步骤会用到**的关键数据(文件路径列表、决策、临时文件名),**用 \`remember_fact\` 存好**,不要只塞 step.result。

请执行当前步骤。完成后用简洁中文汇报你做了什么。`;

// Judge prompt —— 独立 LLM 调用判定 plan 是否真正完成。
const JUDGE_PROMPT = (planGoal: string, steps: PlanStep[], execEvidence?: string) => `你是独立的验收裁判(Judge)。你的任务是判定以下 plan 的执行结果是否真正完成了目标。

**目标:** ${planGoal}

**步骤执行情况:**
${steps.map((s) => `  [${s.id}] ${s.title} — 状态: ${s.status}${s.result ? `\n    结果: ${s.result.slice(0, 300)}` : ''}`).join('\n')}

${execEvidence ? `**实际执行输出(尾部摘要):**\n${execEvidence}\n` : ''}
请回答一个问题:**目标是否已经完成?**

输出 JSON:
\`\`\`{"completed": true/false, "reason": "简要说明为什么完成/未完成", "nextAction": "如果未完成,建议下一步做什么(可为空)"}
\`\`\``;

// extractBalancedJson — 从文本中提取第一个完整的 `{...}` JSON 对象(brace-counting)。
// 解决非贪婪正则 `\{[\s\S]*?\}` 在嵌套对象中被第一个 `}` 截断的问题。
// 标记: 只在字符串字面量外计数 `{`/`}`，避免 JSON 值中的花括号干扰。
function extractBalancedJson(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];

    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }

    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;

    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }

  return null; // 括号不平衡 → 返回 null
}

// ════════════════════════════════════════════════════════════════════════
// DirectV2Engine 实现
// ════════════════════════════════════════════════════════════════════════

export class DirectV2Engine implements Engine {
  readonly name = 'directV2' as const;
  // P0-fix: autoVerify 批准按会话隔离 — 引擎实例在应用生命周期内复用且被所有会话共享,
  // 实例级 boolean 会让并发会话互相跳过/重置验证确认(A 批准 → B 静默放行;B 重置 → A 反复弹窗)。
  // / Per-conversation autoVerify approval — the engine instance is shared across
  // / conversations; an instance-level boolean leaked approvals across concurrent runs.
  private autoVerifyApprovedByConv = new Map<string, boolean>();
  // P0-2: interStepCompact fingerprint 缓存 — history 没变就不重复调 LLM 摘要。
  // fingerprint = `${msgs.length}:${最后一条消息 content 的简单 hash}`
  // P0-fix: 改为 Map<convId, fingerprint>,避免并发会话共享实例时 fingerprint 串扰。
  private lastCompactFingerprints = new Map<string, string>();
  constructor(private confirm: (cmd: string) => Promise<boolean>, private ask?: ToolCtx['ask']) {}

  releaseConv(convId: string): void {
    this.lastCompactFingerprints.delete(convId); // P1: 会话删除即释放,不再等下次 run 重置
    this.autoVerifyApprovedByConv.delete(convId);
  }

  /**
   * 策略收口:引擎内所有 resolveEnginePolicy('directV2', …) 调用的唯一入口。
   * / Single entry for engine policy resolution (was repeated inline 10+ times).
   */
  private policy(conv: Conversation): ReturnType<typeof resolveEnginePolicy> {
    // P0-3:窗口/折叠线/主动压缩线按会话实际模型(exec 路由后)的能力目录推导
    const model = withExecRoute(snapshot(conv.profileId), conv.model, conv.profileId).model;
    return resolveEnginePolicy('directV2', conv.contextMode, getSettings().v2ModelWindow, getSettings().v2BudgetRatio, getSettings().hifiContextBudget, resolveModelCaps(model, getSettings()));
  }

  // ════════════════════════════════════════════════════════════════════
  // 统一步骤执行循环(TurnMachine 思想的最小落地)
  // ════════════════════════════════════════════════════════════════════

  /**
   * executePlanSteps — run() 主流程与 replan() 共用的唯一步骤执行循环。
   * / Single owner of the per-step execution loop (retry + verify + checkpoint),
   * / shared by run() Phase 2 and replan(); the two previously drifted as copies.
   *
   * 差异点参数化:
   * - ckptPrefix: checkpoint step_id 前缀("" / "replanN_")
   *
   * 返回最终 execHistory(compact/追加会换数组,调用方必须接收返回值)。
   * [GOAL_COMPLETE] 只影响循环内部(跳过剩余 pending 步骤),两个调用方
   * 此后都照常走全局验证 + Judge(与改造前行为一致)。
   */
  private async executePlanSteps(opts: {
    plan: Plan;
    execHistory: ChatMsg[];
    conv: Conversation;
    snap: ReturnType<typeof snapshot>;
    provider: ReturnType<typeof currentProvider>;
    tools: Tool[];
    systemPrompt: string;
    memoryBlock: string;
    ctx: ToolCtx;
    signal: AbortSignal;
    onEvent: (e: AgentEvent) => void;
    label: string;
    ckptPrefix: string;
    stepMaxChars: number;
    stepFullChars: number;
  }): Promise<ChatMsg[]> {
    const { plan, conv, snap, provider, tools, systemPrompt, memoryBlock, ctx, signal, onEvent, label, ckptPrefix, stepMaxChars, stepFullChars } = opts;
    let execHistory = opts.execHistory;

    for (const step of plan.steps) {
      if (signal.aborted) break;
      // Crash recovery: 已完成的步骤直接跳过(不重新执行)。
      if (step.status === 'done' || step.status === 'skipped') continue;
      // 用户打断(Steer)补漏:步骤间的间隙里若积压了打断(轮边界已被消费则此为空),
      // 先记下来,随下一个 stepExecutorPrompt 一起进模型上下文 —— 打断不该停在步骤间隙。
      const stepSteer = pullSteer(conv.id);
      step.status = 'running';
      onEvent({ type: 'status', text: `🔨 v2: ${label} [${step.id}] ${step.title}` });

      let stepDone = false;
      let verifyApproved = false; // 同一步骤首次 confirm 后记住,重试不再弹窗
      let goalComplete = false; // [GOAL_COMPLETE] 检测(在 stepAnswer 截断前)
      // P0-B: 记录步骤开始时的 execHistory 长度,用于成功后精确截取增量。
      // 重试失败的中间过程(大量工具调用+错误结果)不应永久追加到 execHistory ——
      // 否则后续重试的上下文会被上一次失败的完整 ReAct 历史撑爆。
      const stepStartLen = execHistory.length;
      for (let attempt = 0; attempt < MAX_RETRIES && !stepDone && !signal.aborted; attempt++) {
        const retryNote = attempt > 0 ? `\n\n**⚠️ 这是第 ${attempt + 1} 次尝试。上一次失败,请修正问题后重试。**\n上一次结果: ${step.result ?? '(无)'}` : '';
        // 用户打断(Steer):追加在步骤执行指令后。轮边界(AgentLoop)是主注入点;
        // 这里兜底"打断落在步骤间隙"的场景 —— 取到了就并入 retryNote 位置,模型第一步就看到。
        const steerNote = stepSteer && attempt === 0
          ? `\n\n${steerMessage(stepSteer).content as string}`
          : '';

        const stepMessages = await runAgentLoop({
          provider,
          tools, // 执行阶段:完整工具集(含写工具)
          systemPrompt,
          memoryBlock, // 每步都注入长期记忆:dropTransient 会从返回值里剔除,模型必须在调用时看到
          snapshot: snap,
          userInput: STEP_EXECUTOR_PROMPT(step, plan.steps, plan.goal) + retryNote + steerNote,
          history: execHistory,
          ctx,
          signal,
          maxTurns: 30, // 单步上限 30 轮:防止模型陷入循环反复 read_file 同一文件烧 token
          contextMode: conv.contextMode,
          policy: this.policy(conv),
          onEvent: (ev) => this.forwardEvent(ev, onEvent),
        });

        // 检测 maxTurns 截断:runAgentLoop 到达上限时 forwardEvent 吞了 error 事件,
        // 返回值尾部是 tool 消息(非正常完成)。此时模型可能没做完 → 标记失败让重试。
        const truncated = this.wasTruncatedByMaxTurns(stepMessages);
        const stepAnswer = truncated ? '' : this.extractLastAssistantText(stepMessages);
        // 在截断前检测 [GOAL_COMPLETE]:prompt 要求模型放在回答最末尾,
        // step.result 被 slice(0,2000) 截断后会漏掉(长回答场景)
        goalComplete = !truncated && stepAnswer.includes('[GOAL_COMPLETE]');

        if (truncated) {
          // maxTurns 截断 → 视为失败,让重试逻辑接管
          step.status = attempt + 1 < MAX_RETRIES ? 'pending' : 'failed';
          step.result = `步骤执行达到轮次上限(30 轮),可能未完成`;
          step.retryCount = attempt + 1;
          if (attempt + 1 < MAX_RETRIES) {
            onEvent({ type: 'status', text: `⚠️ v2: 步骤 [${step.id}] 达到轮次上限,重试 ${attempt + 1}/${MAX_RETRIES}` });
          }
        } else if (step.verifyCommand) {
          const verifyResult = await this.runVerify(step.verifyCommand, conv.cwd, ctx, signal, onEvent, verifyApproved);
          verifyApproved = true; // 首次 confirm 后,后续重试不再弹窗
          if (verifyResult.ok) {
            step.status = 'done';
            // P0-1: 存完整版(stepFullChars)
            step.result = stepAnswer.slice(0, stepFullChars);
            stepDone = true;
            onEvent({ type: 'status', text: `✅ v2: 步骤 [${step.id}] 验证通过` });
          } else {
            step.status = attempt + 1 < MAX_RETRIES ? 'pending' : 'failed';
            step.result = `验证失败: ${verifyResult.output.slice(0, stepFullChars)}`;
            step.retryCount = attempt + 1;
            if (attempt + 1 < MAX_RETRIES) {
              onEvent({ type: 'status', text: `⚠️ v2: 步骤 [${step.id}] 验证失败,重试 ${attempt + 1}/${MAX_RETRIES}` });
            }
          }
        } else {
          // 无验证命令 → 信任模型输出
          step.status = 'done';
          step.result = stepAnswer.slice(0, stepFullChars);
          stepDone = true;
          onEvent({ type: 'status', text: `✅ v2: 步骤 [${step.id}] 完成` });
        }

        // P0-B: 只有步骤成功才把增量追加到 execHistory。
        // 失败/截断的重试中间过程(大量工具调用 + 错误结果)不追加 —— 否则后续重试的上下文
        // 会被上一次失败的完整 ReAct 历史撑爆(3 次重试 = 3 倍失败历史累积)。
        // 失败时重试仍能看到 step.result(验证失败原因/截断说明)通过 retryNote 传入。
        if (stepDone) {
          const newMessages = stepMessages.slice(stepStartLen);
          execHistory = [...execHistory, ...newMessages];
        }
      }

      // 步骤最终失败(MAX_RETRIES 耗尽)→ 告知用户,继续下一步
      if (!stepDone && step.status === 'failed') {
        onEvent({ type: 'status', text: `❌ v2: 步骤 [${step.id}] ${step.title} 最终失败,继续下一步` });
      }

      // 检测模型是否声明目标已完成(goal 模式)→ 跳过剩余步骤,直接进 Judge
      if (stepDone && goalComplete) {
        // 标记后续步骤为 skipped
        for (const s of plan.steps) {
          if (s.status === 'pending') s.status = 'skipped';
        }
        onEvent({ type: 'status', text: '🎯 v2: 模型声明目标已完成 [GOAL_COMPLETE],跳过剩余步骤' });
        break;
      }

      // 步骤间上下文压缩:防止多步 plan 的 history 累积爆炸。
      // 步骤间压缩 execHistory,防止后续步骤因上下文膨胀丢失前步产出。
      if (!signal.aborted) {
        execHistory = await this.interStepCompact(execHistory, conv, provider, snap, signal, onEvent);
        // P0-C: 摘要消息必须区分成功/失败 — 旧版无脑写"完成",
        // 失败步骤也显示"📋 步骤[X] 完成"→ 后续步骤误以为前步成功,依赖失败的产出。
        const summaryTag = stepDone ? '✅ 完成' : '❌ 失败';
        const summaryResult = stepDone
          ? (step.result ?? '(无)').slice(0, stepMaxChars)
          : `失败: ${(step.result ?? '(无)').slice(0, stepMaxChars)}`;
        execHistory.push({
          role: 'user',
          content: `\n---\n📋 步骤[${step.id}] ${summaryTag}: ${step.title}\n结果: ${summaryResult}\n---\n`,
        });
        // P2-1: 逐步持久化 checkpoint — crash 后可 resume。
        // ckptPrefix: replan 轮次的 checkpoint 带 "replanN_" 前缀,与主流程区分。
        store.saveV2Checkpoint(conv.id, ckptPrefix ? `${ckptPrefix}${step.id}` : step.id, JSON.stringify(plan), JSON.stringify(execHistory));
      }
    }

    // 原地回写:调用方持有同一数组引用(slice/push 不换引用)。
    // 这里 execHistory 是局部 let,若中途被 compactWithSpill 换成新数组,需同步回参数数组。
    if (execHistory !== opts.execHistory) {
      opts.execHistory.length = 0;
      opts.execHistory.push(...execHistory);
    }
    return execHistory;
  }

  async run({ conv, memoryBlock, rulesBlock, contextBlock, skillBlock, refBlock, signal, onEvent }: EngineRunOpts): Promise<void> {
    this.autoVerifyApprovedByConv.set(conv.id, false); // 每次 run 重置:同一会话的新 turn 重新走确认
    this.lastCompactFingerprints.delete(conv.id); // P0-2: 重置当前会话的 compact 缓存

    // Skill 标记:在首个 status 中显示,让用户知道 skill 已加载(不被后续 status 闪掉)。
    // / Skill tag shown in the first status so the user knows the skill was loaded.
    const skillTag = skillBlock ? `📦 ${conv.turns[conv.turns.length - 1]?.prompt?.match(/^\/([\w-]+)/)?.[1] ?? 'skill'} | ` : '';

    // P2-1: Crash recovery — 检查是否有未完成的 checkpoint(非 final)。
    // 如果存在且 plan 有未完成步骤,从 checkpoint 恢复 plan + execHistory,跳过已完成步骤。
    const ckpt = store.loadLatestV2Checkpoint(conv.id);
    let resumedPlan: Plan | null = null;
    let resumedHistory: ChatMsg[] | null = null;
    if (ckpt && ckpt.row_type !== 'final' && ckpt.step_id !== 'final') {
      try {
        const parsedPlan = JSON.parse(ckpt.plan_json) as Plan;
        const parsedHistory = JSON.parse(ckpt.history_json) as ChatMsg[];
        // 只有 plan 里还有未完成步骤(pending/running/failed)才 resume;
        // 全部 done/skipped 说明只是没存 final checkpoint,不需要 resume。
        const hasPending = parsedPlan.steps.some((s) => s.status === 'pending' || s.status === 'running' || s.status === 'failed');
        if (hasPending && Array.isArray(parsedHistory) && parsedHistory.length > 0) {
          resumedPlan = parsedPlan;
          resumedHistory = parsedHistory;
          onEvent({ type: 'status', text: `🔄 v2: 检测到崩溃恢复点(步骤 ${ckpt.step_id}),从上次中断处继续` });
        }
      } catch { /* checkpoint 损坏 → 正常从头开始 */ }
    }
    if (!resumedPlan) {
      store.clearV2State(conv.id); // 正常开始:清除上一轮的 checkpoint
    }

    const prompt = conv.turns[conv.turns.length - 1]?.prompt ?? '';
    const base = snapshot(conv.profileId);
    const snap = withExecRoute(base, conv.model, conv.profileId);
    const planSnap = withPlanRoute(base, conv.model, conv.profileId); // 规划阶段可单独指定模型(默认跟随会话)
    const provider = currentProvider(snap);

    // ── 工具集(按会话来源通道过滤 send_file:本地频道看不见飞书/企微发送工具)──
    // 工具集先于 systemPrompt 组装:codemodePromptSection(tools) 要把嵌套工具签名拼进 system。
    // Tool set is built before the prompt so codemodePromptSection(tools) can inline the signatures.
    const channel = conv.feishuKey ? 'feishu' : conv.wecomKey ? 'wecom' : undefined;
    // 归因→策略:冷却中的工具本轮不暴露(见 failure-policy),避免对着坏工具反复烧轮次。
    const liveTools = [...allTools(channel), ...(await mcp.directTools(2000, conv.cwd))]
      .filter((t) => !isToolCoolingDown(conv.id, t.name));
    // 工具开关:设置页关掉的工具(含 codemode / MCP 工具)在此统一移除
    const tools = filterDisabledTools([...liveTools, codemodeTool]);

    // ── 构建 systemPrompt(与 v1 共享 base,追加 v2 能力描述)──
    const goalSection = conv.goal
      ? `\n\n# 🎯 会话目标\n你当前的核心目标是:\n${conv.goal}\n请在每一步操作中都朝这个目标推进。\n**当你确认目标已经完成时,在回答的最末尾输出 \`[GOAL_COMPLETE]\` 标记。**`
      : '';
    const skillSection = skillBlock ? `\n\n# 当前 Skill 指令(用户通过 / 调用,请遵循)\n${skillBlock}` : '';
    // 自动加载 Skills:目录进 system(执行阶段可见;executor 走 runAgentLoop 全工具集,可直接调 load_skill)。
    const skillCatalog = skillCatalogSection(conv.cwd);
    // 团队进化 2:团队路由规则(何时用 assemble_team / 选哪个模板)。静态文本,跨轮稳定,不影响 prompt 缓存。
    const teamSection = teamPlaybookSection(conv.cwd); // 团队进化 6:合并项目级 .kinetaios/teams/*.json 自定义模板
    const rulesSection = loadProjectRules(conv.cwd);    // 技能目录只拼进 executor 用的 systemPrompt。planner(run() 开头的规划轮,replan 同理)
    // 用的是 systemPrompt + PLANNER_PROMPT,但其工具集是 readOnlyTools()(不含 load_skill)
    // —— 目录里"必须先调用 load_skill"会让 planner 去调一个不存在的工具,得到
    // "未知工具"报错浪费一轮(2026-09-14 排查)。规划阶段本来也不该加载技能正文,
    // 技能匹配发生在执行阶段(executor 的 tools=allTools 含 load_skill)。
    // Skill catalog goes into the executor prompt only: the planner's readOnlyTools()
    // has no load_skill, so the catalog would instruct it to call a nonexistent tool.
    const systemPrompt =
      baseSystemPrompt +
      providerEconomicsSection(snap) +
      cwdAnchorSection(conv) +
      repoMapHint(conv.cwd) +
      VISUAL_VERIFY_HINT +
      INTENT_LEDGER_HINT +
      V2_SYSTEM_SUFFIX +
      personaSection(conv) +
      sourceHintSection(conv) +
      goalSection +
      skillSection + skillCatalog +
      teamSection +
      rulesSection +
      (rulesBlock ?? '') +
      (contextBlock ?? '') +
      // ⚡ cache 冻结分区:plugin(依赖当前 prompt,动态)放 codemode 大段之后,同 v1。
      codemodePromptSection(tools) +
      pluginSystemPrompts('directV2', prompt);

    // ── 构建 ToolCtx ──
    const ctx: ToolCtx = this.buildCtx(conv, snap, signal, onEvent);
    // codemode 的嵌套工具表:沙箱脚本可调用的工具 = 本会话全量(审批/沙箱/隐私闸由各工具自身把关)。
    ctx.nestedTools = tools;

    // P0-1:从策略包取 stepSummaryMaxChars(给 execHistory 的精简版) + stepResultMaxChars(给 PlanStep.result 的完整版)。
    // PlanStep.result 存完整版(最多 stepResultMaxChars),Judge/replan 引用;execHistory 追加的摘要用 stepSummaryMaxChars 截断。
    const policy = this.policy(conv);
    const stepMaxChars = policy.stepSummaryMaxChars || 500;
    const stepFullChars = policy.stepResultMaxChars || 4000;

    // ── 构建 user input ──
    const refSection = refBlock ?? '';
    // 跨引擎上下文:切到 DirectV2 时注入(首次消费后清除)
    const crossCtx = conv.crossEngineContext;
    if (crossCtx) conv.crossEngineContext = null;
    const userInput = [prompt, pullFailureDirective(conv.id) || null, refSection || null, crossCtx || null].filter(Boolean).join('\n\n');

    // ── Phase 1: Planner — 探查 + 规划(只读工具)──
    // Crash recovery: 如果有 resumedPlan,跳过 Planner,直接用恢复的 plan + history 进 Executor。
    let plan: Plan | null;
    let execHistory: ChatMsg[];

    if (resumedPlan && resumedHistory) {
      // Crash recovery 路径:跳过 Planner,直接用恢复的 plan + execHistory。
      plan = resumedPlan;
      // P0-14: 恢复的 execHistory 可能很长(crash 发生在步骤 8 → 累积了 8 步完整历史)。
      // 直接传入 Executor 会导致第一轮 LLM 调用就超长。先 trim 到策略预算内。
      // 删前全文备份(resume 的 execHistory 是崩溃前的全部工作痕迹,砍了就找不回)
      spillToFile(conv.id, 'v2-resume-trim', resumedHistory);
      const recoveryPolicy = this.policy(conv);
      execHistory = trimHistoryToTokenBudget(resumedHistory, recoveryPolicy.trimBudget ?? 40_000, snap.apiProtocol);
      const doneCount = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
      const remaining = plan.steps.filter((s) => s.status !== 'done' && s.status !== 'skipped');
      onEvent({ type: 'status', text: `${skillTag}📋 v2: 恢复计划(${plan.steps.length} 步,已完成 ${doneCount},剩余 ${remaining.length})— 跳过规划阶段` });
    } else {
    // ── 正常路径:Planner 探查 + 规划 ──
    onEvent({ type: 'status', text: `${skillTag}🧠 v2: 规划中...` });

    // P0-fix: planner 只给内置只读工具 — 此前把全量 MCP 工具混进规划阶段,
    // "规划阶段禁止写操作"只剩 prompt 约束,装了带写能力的 MCP(filesystem 等)
    // 时规划阶段可以真的改系统。执行阶段(下方)仍持有完整工具集。
    const planProvider = currentProvider(planSnap);
    const plannerTools = readOnlyTools();
    const plannerMessages = await runAgentLoop({
      provider: planProvider,
      tools: plannerTools,
      // plannerSystem = 去掉技能目录与团队路由的 systemPrompt:它们教模型调 load_skill / assemble_team,
      // 但 planner 工具集只有只读集 —— 承诺不存在的工具会吃"未知工具"报错。
      systemPrompt: systemPrompt.replace(skillCatalog, '').replace(teamSection, '') + '\n\n' + PLANNER_PROMPT,
      memoryBlock,
      snapshot: planSnap,
      userInput,
      history: conv.directHistory,
      ctx: { ...ctx, sandbox: 'readOnly' }, // planner 强制只读
      signal,
      // maxTurns 不设限 — Planner 需要充分探查复杂项目,使用全局设置值
      contextMode: conv.contextMode,
      policy: this.policy(conv),
      onEvent: (ev) => this.forwardEvent(ev, onEvent),
    });

    if (signal.aborted) {
      // H3-fix: abort 也存 final checkpoint — 否则残留的非 final checkpoint 会触发下次 send 误 resume 旧 plan。
      // 语义:用户主动停止 = 放弃当前任务,下次 send 是新任务,不应续跑旧 plan。
      store.saveV2Checkpoint(conv.id, 'final', JSON.stringify({ steps: [], summary: 'aborted' }), JSON.stringify(plannerMessages), 'final');
      conv.directHistory = plannerMessages;
      onEvent({ type: 'done' });
      return;
    }

    // 提取 planner 输出中的 plan JSON
    const plannerAnswer = this.extractLastAssistantText(plannerMessages);
    plan = this.parsePlan(plannerAnswer);

    // Planner 失败检测:API 报错时 runAgentLoop 返回 [...history, user_input]——
    // extractLastAssistantText 会命中 history 里的旧 assistant 消息(上一轮的过期回答)。
    // 正确检测:如果 messages 尾部不是 assistant 消息(或新 assistant 前面没有新的 user input),
    // 说明本轮没有产生新的 assistant 回复 → API 报错。
    const lastMsg = plannerMessages[plannerMessages.length - 1];
    const hasNewAssistant = lastMsg?.role === 'assistant';
    if (!hasNewAssistant && !signal.aborted) {
      onEvent({ type: 'status', text: '⚠️ v2: 规划阶段未产生有效输出(可能是 API 错误),请重试' });
      onEvent({ type: 'error', message: 'v2 规划阶段失败:模型未返回有效内容。请检查 API 连接后重试。' });
      // H3-fix: 失败路径也要存 final,防止残留旧 checkpoint 导致下次 send 误 resume。
      store.saveV2Checkpoint(conv.id, 'final', JSON.stringify({ steps: [], summary: 'planner-failed' }), JSON.stringify(plannerMessages), 'final');
      conv.directHistory = plannerMessages;
      return;
    }

    if (!plan || plan.steps.length === 0) {
      // 简单任务退化为 v1 模式:planner 用只读工具探查后直接给了答案。
      // 但如果任务需要写操作(创建文件/修改代码),planner 没有写工具 → 模型会说"我无法创建文件"。
      // 修复:退化时用完整工具集(含 write_file/shell)再跑一轮,让模型真正执行任务。
      onEvent({ type: 'status', text: `${skillTag}⚡ v2: 任务简单,直接执行(完整工具集)` });
      // P2-1-fix: 退化路径也要 trim plannerMessages,防止探查阶段的大段工具输出撑爆 executor。
      // 不像正常路径那样只取 planConclusion —— 退化场景没有 plan,executor 需要探查发现的文件路径。
      const fallbackPolicy = this.policy(conv);
      spillToFile(conv.id, 'v2-fallback-trim', plannerMessages);
      const trimmedPlannerMsgs = trimHistoryToTokenBudget(plannerMessages, fallbackPolicy.trimBudget, snap.apiProtocol);
      const execMessages = await runAgentLoop({
        provider,
        tools, // 完整工具集(含写工具)
        systemPrompt,
        memoryBlock,
        snapshot: snap,
        userInput: prompt, // 原始用户请求(不含 PLANNER_PROMPT 的规划指令)
        history: trimmedPlannerMsgs, // P2-1: trim 后的探查上下文(不再全量灌入)
        ctx,
        signal,
        maxTurns: 30,
        contextMode: conv.contextMode,
        policy: fallbackPolicy,
        onEvent: (ev) => this.forwardEvent(ev, onEvent),
      });
      await this.autoVerifyFromSteps(conv, ctx, signal, onEvent, execMessages);
      try {
        await this.finalizeContext(conv, execMessages, provider, snap, signal, onEvent);
      } catch (e) {
        console.error('[DirectV2] fallback finalizeContext failed:', (e as Error)?.message);
        conv.directHistory = execMessages;
      }
      // 退化路径也存 final checkpoint,防止下次 send 误触发 crash recovery。
      store.saveV2Checkpoint(conv.id, 'final', JSON.stringify({ steps: [], summary: 'fallback' }), JSON.stringify(execMessages), 'final');
      onEvent({ type: 'done' });
      return;
    }

    // 有 plan → 进入分步执行模式
    onEvent({ type: 'status', text: `📋 v2: 计划 ${plan.steps.length} 个步骤 — ${plan.summary}` });

    // P0-3: Planner → Executor history 隔离:只保留 planner 最后一条 assistant(plan 结论 + 探查总结),
    // 丢掉探查中间过程(grep/read_file 结果等)。这些中间输出会迅速膨胀上下文,对后续步骤无价值。
    // 用户原始 prompt 必须保留(否则后续步骤不知道任务是什么)。
    const planConclusion = plannerMessages.filter((m) => m.role === 'assistant').at(-1);
    execHistory = [];
    if (planConclusion) {
      // 保留 user input + plan 结论,跳过中间探查噪声
      const userInputIdx = plannerMessages.findIndex((m, i) =>
        i > 0 && m.role === 'user' && !m._memory && typeof m.content === 'string' && m.content.includes(prompt.slice(0, 50))
      );
      const userMsg = userInputIdx >= 0 ? plannerMessages[userInputIdx] : { role: 'user' as const, content: prompt };
      execHistory = [userMsg, planConclusion];
    } else {
      execHistory = [...plannerMessages]; // fallback: 全量(理论上不会走到)
    }
    } // end else (正常路径)

    // 到这里 plan 和 execHistory 都已就绪(正常路径或 crash recovery)。
    if (!plan) { // 理论上不会走到(正常路径的 plan===null 已在 else 内 return)
      onEvent({ type: 'error', message: 'v2: 无法获取执行计划' });
      onEvent({ type: 'done' });
      return;
    }

    // ── Phase 2: Executor — 按 plan 步骤串行执行 ──
    // Crash recovery: 跳过已完成(done/skipped)的步骤,从第一个 pending/running/failed 开始。
    // 统一循环收口在 executePlanSteps(与 replan 共用,防两份 copy 漂移)。
    execHistory = await this.executePlanSteps({
      plan,
      execHistory,
      conv,
      snap,
      provider,
      tools,
      systemPrompt,
      memoryBlock,
      ctx,
      signal,
      onEvent,
      label: '执行步骤',
      ckptPrefix: '',
      stepMaxChars,
      stepFullChars,
    });

    if (signal.aborted) {
      // H3-fix: abort 也存 final checkpoint(同 planner abort 路径)。
      // 用户停止 = 放弃任务;且 replan 递归内 abort 返回后也会落到这里,统一收口。
      store.saveV2Checkpoint(conv.id, 'final', JSON.stringify(plan), JSON.stringify(execHistory), 'final');
      conv.directHistory = execHistory;
      onEvent({ type: 'done' });
      return;
    }

    // ── Phase 3: Verifier — 全局验证(自动检测项目类型)──
    onEvent({ type: 'status', text: '🔬 v2: 全局验证...' });
    await this.autoVerifyFromSteps(conv, ctx, signal, onEvent, execHistory);

    // ── Phase 4: Judge — 独立判定是否完成 ──
    const judgeResult = await this.judge(plan, provider, snap, signal, onEvent, execHistory);

    if (!judgeResult.completed) {
      onEvent({ type: 'status', text: `⚖️ v2: Judge 判定未完成 — ${judgeResult.reason}` });
      // 未完成 → 重新规划(如果还有额度);replan 内部会递归 + judge,返回最终 execHistory
      execHistory = await this.replan(prompt, conv, snap, provider, ctx, tools, systemPrompt, memoryBlock, signal, onEvent, execHistory, plan, stepMaxChars);
    } else {
      onEvent({ type: 'status', text: `⚖️ v2: Judge 判定已完成 — ${judgeResult.reason}` });
    }

    // ── Phase 5: Context 压缩(与 v1 共享)──
    try {
      await this.finalizeContext(conv, execHistory, provider, snap, signal, onEvent);
    } catch (e) {
      // compactHistory 可能因 API 失败抛异常 → 不能阻断 done 事件和 final checkpoint。
      // 降级:直接用原始 execHistory 作为 directHistory。
      console.error('[DirectV2] finalizeContext failed, fallback to raw history:', (e as Error)?.message);
      conv.directHistory = execHistory;
    }
    // P2-1: 存最终 checkpoint(标记为 final,crash recovery 可区分)。
    // 必须在 done 之前执行,否则下次 send 会误触发 crash recovery(resume 旧 plan)。
    store.saveV2Checkpoint(conv.id, 'final', JSON.stringify(plan), JSON.stringify(execHistory), 'final');
    onEvent({ type: 'done' });
  }

  // ════════════════════════════════════════════════════════════════════
  // Replan:Judge 判定未完成时,重新规划并执行(递归,最多 MAX_REPLANS 次)
  // ════════════════════════════════════════════════════════════════════

  // Replan:Judge 判定未完成时,重新规划并执行(递归,最多 MAX_REPLANS 次)。
  // 返回最终的 execHistory(可能被 replan 步骤更新过),供 run() 写入 directHistory。
  private async replan(
    originalPrompt: string,
    conv: Conversation,
    snap: ReturnType<typeof snapshot>,
    provider: ReturnType<typeof currentProvider>,
    ctx: ToolCtx,
    tools: Tool[],
    systemPrompt: string,
    memoryBlock: string,
    signal: AbortSignal,
    onEvent: (e: AgentEvent) => void,
    execHistory: ChatMsg[],
    prevPlan: Plan,
    stepMaxChars: number, // 给 execHistory 摘要用(精简版)
    replanCount = 0,
  ): Promise<ChatMsg[]> {
    if (replanCount >= MAX_REPLANS) {
      onEvent({ type: 'status', text: `🛑 v2: 已达最大重规划次数 (${MAX_REPLANS}),停止` });
      return execHistory;
    }
    if (signal.aborted) return execHistory;

    onEvent({ type: 'status', text: `🔄 v2: 重新规划 (${replanCount + 1}/${MAX_REPLANS})...` });

    // 重新规划同样走 plan 能力档(可在设置里单独指定更强的规划模型)。
    const planSnap = withPlanRoute(snapshot(conv.profileId), conv.model, conv.profileId);
    const planProvider = currentProvider(planSnap);

    // P0-1: replan 中也取完整版上限(与主 run 一致)
    const replanPolicy = this.policy(conv);
    const stepFullChars = replanPolicy.stepResultMaxChars || 4000;

    // P1-1: 只传失败/跳过的步骤 + Judge 的 reason,不传全部步骤(避免长 plan 撑爆 prompt)。
    const failedSteps = prevPlan.steps.filter((s) => s.status === 'failed' || s.status === 'pending' || s.status === 'skipped');
    const completedSummary = prevPlan.steps
      .filter((s) => s.status === 'done')
      .map((s) => `  ✅ [${s.id}] ${s.title}`)
      .join('\n');
    const failedDetail = failedSteps
      .map((s) => `  ❌ [${s.id}] ${s.title} — ${s.status}: ${(s.result || '(无结果)').slice(0, stepMaxChars)}`)
      .join('\n');
    const replanInput = `原始任务: ${originalPrompt}

已完成的步骤(不需重做):
${completedSummary || '  (无)'}

需要重新处理的步骤:
${failedDetail || '  (无)'}

请根据失败原因修正方案,重新输出 <plan>。只包含需要做的步骤,不要重复已完成的。`;

    const plannerMessages = await runAgentLoop({
      provider: planProvider,
      tools: readOnlyTools(), // P0-fix: replan 规划同样只读,不带 MCP 工具(同 run() 的 planner)
      // 同 run() 的 planner:去掉技能目录(工具集无 load_skill,目录会教它调不存在的工具)。
      // replan 收到的 systemPrompt 是 run() 传的完整版(含目录),按前缀剥:目录段落固定
      // 以 "\n\n# 可用 Skills(按需加载)" 起、下一个 "\n\n#" 段落止,正则剥除。
      systemPrompt: systemPrompt.replace(/\n\n# 可用 Skills\(按需加载\)[\s\S]*?(?=\n\n# |$)/, '') + '\n\n' + PLANNER_PROMPT,
      memoryBlock,
      snapshot: planSnap,
      userInput: replanInput,
      history: execHistory,
      ctx: { ...ctx, sandbox: 'readOnly' },
      signal,
      // maxTurns 不设限 — Replan 同样需要充分探查
      contextMode: conv.contextMode, // 与 run() 的 planner 保持一致
      policy: this.policy(conv),
      onEvent: (ev) => this.forwardEvent(ev, onEvent),
    });

    // P0-15: replan 隔离 — 与 run() 的 P0-3 一致,只取 planner 最后一条 assistant(新 plan 结论),
    // 丢掉探查中间过程。原版 `execHistory = plannerMessages` 把 Planner 的探查消息全部带入 Executor,
    // 破坏了 P0-3 的隔离设计。
    const replanPlanConclusion = plannerMessages.filter((m) => m.role === 'assistant').at(-1);
    if (replanPlanConclusion) {
      // 保留已有的 execHistory(前序步骤结果)+ replanInput(用户可看到)+ 新 plan 结论
      execHistory = [...execHistory, { role: 'user' as const, content: replanInput }, replanPlanConclusion];
    }
    // 如果没找到 assistant(fallback):保持 execHistory 不变,不整体覆盖

    // Planner 失败检测:同 run()——检查尾部是否有新 assistant 消息
    const replanLastMsg = plannerMessages[plannerMessages.length - 1];
    if (replanLastMsg?.role !== 'assistant' && !signal.aborted) {
      onEvent({ type: 'status', text: '⚠️ v2: 重新规划阶段未产生有效输出(可能是 API 错误)' });
      return execHistory;
    }

    const replanAnswer = this.extractLastAssistantText(plannerMessages);
    if (!replanAnswer.trim() && !signal.aborted) {
      onEvent({ type: 'status', text: '⚠️ v2: 重新规划阶段未产生有效输出(可能是 API 错误)' });
      return execHistory;
    }

    const newPlan = this.parsePlan(replanAnswer);
    if (!newPlan || newPlan.steps.length === 0) {
      // 模型没出新 plan → 说明它觉得可以直接给出答案,走退化模式
      onEvent({ type: 'status', text: '⚠️ v2: 重新规划未产出新 plan — 任务可能未真正完成,请检查输出' });
      return execHistory;
    }

    // ── 执行新 plan 的步骤 ──
    // 与 Phase 2 共用 executePlanSteps(重试 + 验证 + 压缩 + checkpoint 全一致;
    // 此前这里是 Phase 2 的复制版,P0-B/P0-C 修复要打两遍,漏一遍就行为分叉)。
    // 差异:label="重执行步骤";checkpoint 带 replanN_ 前缀;新 plan 步骤无
    // done/skipped 状态(全新生成),executePlanSteps 的 crash-recovery 跳过逻辑天然不触发。
    execHistory = await this.executePlanSteps({
      plan: newPlan,
      execHistory,
      conv,
      snap,
      provider,
      tools,
      systemPrompt,
      memoryBlock,
      ctx,
      signal,
      onEvent,
      label: '重执行步骤',
      ckptPrefix: `replan${replanCount}_`,
      stepMaxChars,
      stepFullChars,
    });

    if (signal.aborted) return execHistory;

    // 最终验证
    await this.autoVerifyFromSteps(conv, ctx, signal, onEvent, execHistory);

    // ── Judge 再次判定 ──
    const judgeResult = await this.judge(newPlan, provider, snap, signal, onEvent, execHistory);
    if (!judgeResult.completed && replanCount + 1 < MAX_REPLANS) {
      // 仍未完成 → 递归 replan,传入更新后的 execHistory 和 newPlan
      return this.replan(originalPrompt, conv, snap, provider, ctx, tools, systemPrompt, memoryBlock, signal, onEvent, execHistory, newPlan, stepMaxChars, replanCount + 1);
    } else if (!judgeResult.completed) {
      onEvent({ type: 'status', text: `🛑 v2: Judge 仍未判定完成,已达最大重规划次数 (${MAX_REPLANS})` });
    } else {
      onEvent({ type: 'status', text: `⚖️ v2: Replan 后 Judge 判定已完成 — ${judgeResult.reason}` });
    }

    return execHistory;
  }

  // ════════════════════════════════════════════════════════════════════
  // Plan 解析:从模型回答中提取 <plan> JSON
  // ════════════════════════════════════════════════════════════════════

  private parsePlan(text: string): Plan | null {
    // 策略 1:提取 <plan>...</plan> 标签内容,然后用 brace-counting 找到完整 JSON 对象。
    // 不再用 \{[\s\S]*?\} 非贪婪匹配 —— 那会在嵌套对象的第一个 `}` 处截断。
    const planTagMatch = text.match(/<plan>\s*([\s\S]*?)<\/plan>/i);
    let jsonStr: string | null = null;

    if (planTagMatch) {
      jsonStr = extractBalancedJson(planTagMatch[1]);
    }

    // 策略 2:fallback —— 无标签时,在全文中搜索裸 JSON（以 {"goal" 开头）。
    if (!jsonStr) {
      jsonStr = extractBalancedJson(text);
    }

    if (!jsonStr) return null;

    try {
      const raw = JSON.parse(jsonStr) as { goal?: string; steps?: unknown[]; summary?: string };
      if (!Array.isArray(raw.steps) || raw.steps.length === 0) return null;

      // P0-fix: 步骤形状校验 — 兜底策略会在全文抓第一个 JSON,普通回答里的示例配置
      // (恰好含 steps 数组)会被误当 plan 进入分步执行。真正的 plan 步骤至少要有
      // title 或 description 字符串;缺形状的一律拒绝。
      const plausibleStep = (s: unknown): boolean => {
        const o = s as Record<string, unknown>;
        return typeof o?.title === 'string' && !!o.title.trim()
          || typeof o?.description === 'string' && !!o.description.trim();
      };
      if (!raw.steps.every(plausibleStep)) return null;

      const steps: PlanStep[] = raw.steps.map((s, i) => {
        const obj = s as Record<string, unknown>;
        return {
          id: String(obj.id ?? i + 1),
          title: String(obj.title ?? `步骤 ${i + 1}`),
          description: String(obj.description ?? ''),
          status: 'pending' as const,
          verifyCommand: obj.verifyCommand ? String(obj.verifyCommand) : undefined,
          retryCount: 0,
        };
      });

      return {
        goal: String(raw.goal ?? ''),
        steps,
        summary: String(raw.summary ?? steps.map((s) => s.title).join(', ')),
      };
    } catch {
      return null; // JSON 解析失败 → 当作无 plan
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // Judge:独立 LLM 调用判定目标是否完成
  // ════════════════════════════════════════════════════════════════════

  private async judge(
    plan: Plan,
    provider: ReturnType<typeof currentProvider>,
    snap: ReturnType<typeof snapshot>,
    signal: AbortSignal,
    onEvent: (e: AgentEvent) => void,
    execHistory?: ChatMsg[],
  ): Promise<{ completed: boolean; reason: string }> {
    // 从 execHistory 尾部提取最近的 assistant 文本 + tool 结果,作为执行证据传给 Judge
    const execEvidence = execHistory ? this.extractExecEvidence(execHistory) : undefined;
    // P0-fix: Judge 解析失败重试一次 — 此前任何解析失败/调用异常都静默判"完成",
    // Verify·Judge 架构在最需要它的场景(API 抖动/输出不带 JSON)直接失效。
    // 现在重试一次;仍失败则放行但显性告警(失败会触发昂贵的 replan,且 replan 用同一
    // 个已故障的 API,大概率也失败 — 放行 + 可见告警是更安全的降级)。
    const ask = async (userContent: string): Promise<string> => {
      const comp = await provider.streamComplete(
        [
          { role: 'system', content: '你是验收裁判。严格判定,不要因为模型说"完成了"就轻信。只有验证通过且逻辑自洽才算完成。' },
          { role: 'user', content: userContent },
        ],
        [],
        snap,
        signal,
        () => {},
      );
      // 消费 Judge LLM 调用的 cost
      if (comp.tokensIn > 0 || comp.tokensOut > 0) {
        onEvent({ type: 'cost', usd: priceUSD(snap.model, comp.tokensIn, comp.tokensOut), tokens: comp.tokensIn + comp.tokensOut, tokensIn: comp.tokensIn, tokensOut: comp.tokensOut, source: 'judge' });
      }
      return comp.content ?? '';
    };
    const judgeInput = JUDGE_PROMPT(plan.goal, plan.steps, execEvidence);
    try {
      // 第一次:用 brace-counting 提取 JSON(而非贪婪 \{[\s\S]*\}——会在多段 JSON 时取到最后一个 })
      let text = await ask(judgeInput);
      let parsed = this.parseJudgeVerdict(text);
      if (!parsed) {
        // 重试:要求只输出 JSON
        onEvent({ type: 'status', text: '⚠️ v2: Judge 输出无法解析,重试一次…' });
        text = await ask(`${judgeInput}\n\n【重试要求】上一次输出无法解析。这次只输出一个 JSON 对象,不要任何其他文字:\n{"completed": true/false, "reason": "…", "nextAction": "…"}`);
        parsed = this.parseJudgeVerdict(text);
      }
      if (parsed) return parsed;
      onEvent({ type: 'status', text: '⚠️ v2: Judge 输出无法解析(已重试),默认判定完成 — 请人工确认执行结果' });
      return { completed: true, reason: 'Judge 响应解析失败(已重试),默认判定完成' };
    } catch {
      onEvent({ type: 'status', text: '⚠️ v2: Judge 调用失败,默认判定完成 — 请人工确认执行结果' });
      return { completed: true, reason: 'Judge 调用失败,默认判定完成' };
    }
  }

  /** 从 Judge 回复文本中提取判定 JSON;失败返回 null。 */
  private parseJudgeVerdict(text: string): { completed: boolean; reason: string } | null {
    const jsonStr = extractBalancedJson(text);
    if (!jsonStr) return null;
    try {
      const obj = JSON.parse(jsonStr) as { completed?: boolean; reason?: string };
      if (typeof obj.completed !== 'boolean') return null;
      return {
        completed: obj.completed,
        reason: String(obj.reason ?? '(无说明)'),
      };
    } catch {
      return null;
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // 验证命令执行:走 confirm/sandbox,不再绕过
  // ════════════════════════════════════════════════════════════════════

  /** 运行指定验证命令(走 confirm 审批 + shellExec 统一执行)。
   *  skipConfirm: 同一步骤的重试不再重复弹窗(首次 confirm 过即可)。
   */
  private async runVerify(
    command: string,
    cwd: string,
    ctx: ToolCtx,
    signal: AbortSignal,
    onEvent: (e: AgentEvent) => void,
    skipConfirm = false,
  ): Promise<{ ok: boolean; output: string }> {
    // 安全:验证命令必须走 confirm(和 shell 工具一致);同一步骤重试时跳过
    if (!skipConfirm) {
      const approved = await ctx.confirm(`[v2 验证] ${command}`);
      if (!approved) {
        // P0-fix: 拒绝 ≠ 验证通过 — 此前静默返回 ok:true,步骤照常标 done,
        // 用户无从知道这步没验证过。现在如实告知(继续流程但标记可见)。
        onEvent({ type: 'status', text: `⚠️ v2: 用户拒绝验证命令,步骤将在未验证状态下继续: ${command}` });
        return { ok: true, output: '(用户拒绝执行验证 — 步骤未经验证)' };
      }
    }

    try {
      // 焦点守卫 + open 重写:验证命令(可能起 dev server/open app)与 shell 工具同规
      const finalCmd = enforceBackgroundOpen(command);
      const output = await guardFocus(finalCmd, () => shellExec(finalCmd, cwd, 120_000, signal)); // 与 shell 工具一致 120s;30s 会误杀 npx tsc 冷启动/大项目
      // shellExec 非零退出码加 [exit N] 前缀;超时返回 [超时(Ns),已终止。] —— 两种都必须判为失败,否则超时会被静默当作验证通过
      const ok = !/\[exit \d+\]/.test(output) && !output.startsWith('[超时');
      return { ok, output: output.slice(0, 3000) };
    } catch {
      return { ok: false, output: '验证命令执行失败' };
    }
  }

  /**
   * 自动验证:从实际工具调用记录(不是文字)检测文件修改,
   * 检测到后运行项目级验证命令(走 confirm)。
   */
  private async autoVerifyFromSteps(
    conv: Conversation,
    ctx: ToolCtx,
    signal: AbortSignal,
    onEvent: (e: AgentEvent) => void,
    messages: ChatMsg[],
  ): Promise<void> {
    // 检查实际工具调用(而非文字描述)是否包含写操作
    const hasFileChange = this.detectFileChangesFromMessages(messages);
    if (!hasFileChange) return;

    const verifyCmd = this.detectVerifyCommand(conv.cwd);
    if (!verifyCmd) return;

    onEvent({ type: 'status', text: `🔬 v2: 自动验证 (${verifyCmd.name})...` });

    // autoVerify 在一次 run 中可能被调用多次(主流程 + replan),记住首次 confirm 即可
    // (按 conv.id 隔离 — 引擎实例被所有会话共享,实例级标记会跨会话泄漏批准)。
    if (!this.autoVerifyApprovedByConv.get(conv.id)) {
      const approved = await ctx.confirm(`[v2 验证] ${verifyCmd.command}`);
      this.autoVerifyApprovedByConv.set(conv.id, approved);
      if (!approved) return; // 用户拒绝 → 跳过全局验证
    }

    const result = await this.runVerify(verifyCmd.command, conv.cwd, ctx, signal, onEvent, true);
    onEvent({
      type: 'tool',
      name: 'verify',
      args: verifyCmd.name,
      result: result.ok
        ? `✅ ${verifyCmd.name} 通过\n${result.output.slice(0, 2000)}`
        : `⚠️ ${verifyCmd.name} 发现问题:\n${result.output}`,
    });
    if (!result.ok) {
      onEvent({ type: 'status', text: `⚠️ v2: 验证发现问题(${verifyCmd.name}),请检查` });
    }
  }

  /**
   * 从 ChatMsg[] 中检测实际工具调用是否包含写操作。
   * 检查 assistant 消息的 tool_calls(而非文字内容)—— 更可靠。
   */
  private detectFileChangesFromMessages(messages: ChatMsg[]): boolean {
    const writeTools = ['write_file', 'edit_file', 'shell'];
    return messages.some((m) => {
      if (!m.tool_calls) return false;
      return m.tool_calls.some((tc) => writeTools.includes(tc.function.name));
    });
  }

  /** 检测项目类型,返回最合适的验证命令。 */
  private detectVerifyCommand(cwd: string): { name: string; command: string } | null {
    try {
      // TypeScript 项目:tsc --noEmit
      if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) {
        return { name: 'tsc', command: 'npx tsc --noEmit 2>&1' };
      }
      // package.json 但无 tsconfig:npm test(如果有)
      if (fs.existsSync(path.join(cwd, 'package.json'))) {
        const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
        if (pkg.scripts?.test && pkg.scripts.test !== 'echo "Error: no test specified" && exit 1') {
          return { name: 'npm test', command: 'npm test 2>&1' };
        }
      }
      // Python 项目:暂不支持
      if (fs.existsSync(path.join(cwd, 'pyproject.toml')) || fs.existsSync(path.join(cwd, 'setup.py'))) {
        return null;
      }

      // 数据分析场景:检查目录下是否有数据文件或产出文件
      const dataExts = ['.csv', '.xlsx', '.xls', '.json'];
      const outputExts = ['.html', '.xlsx'];
      const pyPattern = /\.(py|ipynb)$/;
      const entries = fs.readdirSync(cwd);
      const hasData = entries.some((f) => dataExts.some((ext) => f.toLowerCase().endsWith(ext)));
      const hasOutput = entries.some((f) => outputExts.some((ext) => f.toLowerCase().endsWith(ext)));
      const hasPy = entries.some((f) => pyPattern.test(f));
      if (hasData || hasOutput || hasPy) {
        return {
          name: 'data-check',
          // 纯 ASCII 输出:emoji/中文在 Windows cmd 默认 GBK 代码页下 print 会 UnicodeEncodeError → 误报失败
          command: `python -c "import os; files=[f for f in os.listdir('.') if f.lower().endswith(('.html','.csv','.xlsx','.xls','.json'))]; print('output files ('+str(len(files))+'): ' + ', '.join(sorted(files)[:20]) if files else '(no output files found)')"`,
        };
      }
    } catch {
      // 检测失败 → 不验证
    }
    return null;
  }

  // ════════════════════════════════════════════════════════════════════
  // 工具方法
  // ════════════════════════════════════════════════════════════════════

  /** 检测 runAgentLoop 返回值是否因 maxTurns 被截断。
   *  runAgentLoop 到达 maxTurns 时发 error 事件(被 forwardEvent 吞掉),然后返回 messages。
   *  此时 messages 尾部是 tool 消息(模型在调工具时被截断)或带 tool_calls 的 assistant(还没执行工具)。
   *  正常完成时尾部是无 tool_calls 的 assistant 消息(模型给了最终文字回答)。 */
  private wasTruncatedByMaxTurns(messages: ChatMsg[]): boolean {
    if (!messages.length) return false;
    const last = messages[messages.length - 1];
    // 正常完成:最后一条是无 tool_calls 的 assistant
    if (last.role === 'assistant' && (!last.tool_calls || last.tool_calls.length === 0)) return false;
    // 被截断:最后一条是 tool 消息,或带 tool_calls 的 assistant(缺 tool result)
    return true;
  }

  /** 从 messages 中提取最后一条有实际文本内容的 assistant 消息。
   *  跳过 content="" 的纯 tool_call assistant 消息 —
   *  模型在最后一步可能只调工具不写文字,用空字符串会导致 Planner 失败误报。 */
  private extractLastAssistantText(messages: ChatMsg[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        return m.content;
      }
    }
    return '';
  }

  /**
   * P1-2: 从 execHistory 按步骤提取证据,整体压缩到 budget 内。
   * 旧方案只取尾部 30 条 → 多步任务前面的关键产出被丢弃。
   * 新方案:跳过中间工具噪声(grep/read_file 的大段输出),只保留 assistant 的文本回答
   * 和关键 tool result(短结果保留,长结果截断到 300 字符),按时间均匀采样。
   */
  private extractExecEvidence(messages: ChatMsg[]): string {
    const BUDGET = 8000;
    // 过滤掉 _memory 消息和纯系统消息
    const relevant = messages.filter((m) => !m._memory && m.role !== 'system');
    if (!relevant.length) return '(无执行记录)';

    const parts: string[] = [];
    let totalLen = 0;

    for (const m of relevant) {
      let line = '';
      if (m.role === 'assistant') {
        const text = typeof m.content === 'string' ? m.content : '';
        // 有文本内容的 assistant 消息是关键决策点 → 保留 600 字符
        if (text.trim()) {
          line = `[助手] ${text.slice(0, 600)}`;
        }
        // tool_calls 只记工具名 + 参数摘要
        const tools = (m.tool_calls ?? []).map((tc) => `${tc.function.name}(${tc.function.arguments.slice(0, 60)})`).join(', ');
        if (tools && line) line += `  🔧 ${tools}`;
        else if (tools && !line) line = `[助手🔧] ${tools}`;
      } else if (m.role === 'tool') {
        const text = typeof m.content === 'string' ? m.content : '';
        // 工具结果:只保留短结果(≤500 字符)的头 300 字符,长结果跳过(中间探查噪声)
        if (text.length <= 500) {
          line = `[工具结果] ${text.slice(0, 300)}`;
        }
        // 长工具结果跳过(它是中间过程,不是决策证据)
      } else if (m.role === 'user' && !m._memory) {
        const text = typeof m.content === 'string' ? m.content : '';
        // 步骤摘要消息(📋 开头)是重要里程碑 → 保留
        if (text.includes('📋') || text.includes('步骤[')) {
          line = `[里程碑] ${text.slice(0, 200)}`;
        }
      }
      if (line) {
        totalLen += line.length;
        if (totalLen > BUDGET) break;
        parts.push(line);
      }
    }
    return parts.join('\n') || '(无执行记录)';
  }

  /**
   * 转发事件给上层,给 status 事件加 v2 前缀(防重复嵌套)。
   * 如果事件文本已经包含 "v2:" 前缀,直接透传。
   */
  // forwardEvent: 转发中间事件给上层,但拦截 done/error。
  // runAgentLoop 每次调用结束都会发 done/error,而 v2 会连续调多次(planner + 每步 + replan),
  // 如果全部透传,applyEvent 会在每步之间把 conv.status 设成 ready + 触发 extractMemories。
  // 解决:中间的 done/error 被吞掉,只在 run() 的最终退出点手动发一次 done。
  private forwardEvent(ev: AgentEvent, onEvent: (e: AgentEvent) => void): void {
    // done/error 不转发 —— 由 run() 在最终退出时统一发。
    // 但 error 不能静默吞掉:planner/executor 内部的网络/API 错误如果不可见,
    // 表现为"执行到一半静默停了"。转为 status 透出,终态仍由 run() 统一收口。
    if (ev.type === 'error') {
      onEvent({ type: 'status', text: `⚠️ ${ev.message}` });
      return;
    }
    if (ev.type === 'done') return;
    if (ev.type === 'status') {
      const text = ev.text.startsWith('v2:') ? ev.text : `v2: ${ev.text}`;
      onEvent({ type: 'status', text });
    } else {
      onEvent(ev);
    }
  }

  /** Context 压缩(与 v1 共享逻辑)。 */
  // interStepCompact:步骤间压缩 execHistory,防止多步累积导致上下文膨胀。
  // P0-1:预算从 ENGINE_POLICIES.directV2.interStepCompactBudget 取,统一收口。
  // P0-2: fingerprint 缓存 — 如果 history 自上次压缩后没变(消息条数 + 最后一条 hash 一致),跳过 LLM 调用。
  // 同时在每个步骤完成后追加一条步骤摘要消息,确保后续步骤即使被 trim 也能看到前步结论。
  private async interStepCompact(
    messages: ChatMsg[],
    conv: Conversation,
    provider: ReturnType<typeof currentProvider>,
    snap: ReturnType<typeof snapshot>,
    signal: AbortSignal,
    onEvent: (e: AgentEvent) => void,
  ): Promise<ChatMsg[]> {
    const policy = this.policy(conv);
    // P0-2: fingerprint = 消息条数 + 首尾消息 content 前 100 字符。
    // P1-fix: 旧版只看最后一条 → 步骤摘要都以 "📋 步骤[X]" 开头,前 200 字符可能碰撞 → 跳过压缩。
    // 改为首条 + 末条 content 各取前 100 字符:两个不同步骤几乎不可能首尾都一样。
    const firstContent = typeof messages[0]?.content === 'string'
      ? (messages[0]!.content as string).slice(0, 100)
      : '';
    const lastContent = typeof messages.at(-1)?.content === 'string'
      ? (messages.at(-1)!.content as string).slice(0, 100)
      : '';
    const fingerprint = `${messages.length}:${firstContent}ↇ${lastContent}`;
    if (fingerprint === this.lastCompactFingerprints.get(conv.id)) {
      // history 没变 → 跳过(上一步刚压缩过,这步没新消息)
      return messages;
    }
    // P0-fix: fingerprint 改为压缩成功后写入 — 此前在压缩前写入,压缩 LLM 调用
    // 失败后相同 fingerprint 会被跳过,压缩静默丢失且永不重试。
    const compacted = await compactWithSpill(messages, () =>
      compactHistory(messages, policy.interStepCompactBudget, provider, snap, signal, onEvent, conv.id),
    { convId: conv.id, turnId: conv.turns.length ? conv.turns[conv.turns.length - 1].id : undefined });
    this.lastCompactFingerprints.set(conv.id, fingerprint);
    return compacted;
  }

  /**
   * 最终上下文持久化(hybrid resume 策略)。
   *
   * 短 session(<8K tokens)→ 全量续接,不压缩。对标 Claude Code --resume:
   * 完整保留语义,下一 turn 的 LLM 能看到所有历史细节。
   *
   * 长 session(≥8K tokens)→ 走 compactHistory 结构化压缩。
   * 预算用 interStepCompactBudget(standard 40K / hifi 80K)。
   *
   * 阈值 HYBRID_FULL_TOKENS=8000 的依据:
   * - GLM-4.6 窗口 128K,8K 历史 + system prompt(~2K)+ 当前 turn(~4K)= ~14K,远未触顶
   * - 8K 约等于 5-8 个正常 ReAct 轮次(每轮 ~1K tokens),覆盖大部分单步任务
   * - 超过 8K 说明多步骤累积,此时 compact 的信息密度收益 > 全量保留的信息损失
   */
  private static readonly HYBRID_FULL_TOKENS = 8_000;

  private async finalizeContext(
    conv: Conversation,
    messages: ChatMsg[],
    provider: ReturnType<typeof currentProvider>,
    snap: ReturnType<typeof snapshot>,
    signal: AbortSignal,
    // P0-5: 传 onEvent → compactHistory 摘要 LLM 的 cost/status 事件不再被吞。
    onEvent?: (e: AgentEvent) => void,
  ): Promise<void> {
    if (signal.aborted) {
      conv.directHistory = messages;
      return;
    }
    // Hybrid resume:估算 messages 总 token 数,短 session 全量保留。
    // P0-fix: 用 estTokenCount(走校准系数)替代硬编码 0.6,与 AgentLoop 的 token 估算一致。
    const estTokens = estTokenCount(messages, snap.apiProtocol);
    if (estTokens <= DirectV2Engine.HYBRID_FULL_TOKENS) {
      conv.directHistory = messages;
      return;
    }
    // 长 session → compactHistory 结构化压缩。
    // compaction seam:经唯一入口压缩,spill 存证在 AgentLoop.compactWithSpill 归一。
    const policy = this.policy(conv);
    const compacted = await compactWithSpill(messages, () =>
      compactHistory(
        messages,
        policy.interStepCompactBudget,
        provider,
        snap,
        signal,
        onEvent, // P0-5: 传 onEvent → 摘要 LLM 的 cost/status 事件不再被吞
        conv.id, // 文件追踪:程序化提取 + 持久化到 conv_facts
      ),
    { convId: conv.id, turnId: conv.turns.length ? conv.turns[conv.turns.length - 1].id : undefined });
    conv.directHistory = compacted;
  }

  // ════════════════════════════════════════════════════════════════════
  // 构建 ToolCtx(复用 v1 的逻辑,子 agent prompt 引用共享的 SUBAGENT_PROMPT)
  // ════════════════════════════════════════════════════════════════════

  private buildCtx(conv: Conversation, snap: ReturnType<typeof snapshot>, signal: AbortSignal, onEvent: (e: AgentEvent) => void): ToolCtx {
    const provider = currentProvider(snap);
    // Turn 级 DedupeGuard 状态:每 turn 新建 → 跨 turn 零污染(mega-turn 循环重复调用拦截)
    const dedupeState = { step: 0, window: new Map<string, { count: number; lastResult: string; lastStep: number }>() };
    return {
      cwd: conv.cwd,
      confirm: this.confirm,
      ask: this.ask, // ask_user 决策卡(仅主 agent ctx;子 agent readOnly ctx 不给)
      dedupe: dedupeState,
      signal,
      convId: conv.id,
      channel: conv.feishuKey ? 'feishu' : conv.wecomKey ? 'wecom' : undefined, // 来源通道:send_file 工具门控用
      crossProjectMemory: conv.crossProjectMemory === true, // 默认关;true = 全局检索
      sandbox: getSettings().sandbox,
      emit: onEvent, // todo_write 等工具 → UI 结构化事件(任务清单卡)
      // P2:AgentTeams 调度(v2 也支持)。broadcast 时并行,team_send 时单 member。
      teamRun: async ({ teamId, memberNames, message }): Promise<{ text: string; answers: Map<string, string> }> => {
        const { runMember, runMembersParallel } = await import('./teams');
        const { emitTeamEvent } = await import('./team-events');

        // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型(与 spawn 对齐)。
        // / Align team members with spawn's sub-agent model resolution.
        const teamModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
        const teamSnap = teamModel ? { ...snap, model: teamModel } : snap;
        const teamProvider = teamModel ? currentProvider(teamSnap) : provider;
        const runOpts = {
          provider: teamProvider, snap: teamSnap, signal,
          cwd: conv.cwd,
          confirm: this.confirm,
          convId: conv.id,
          crossProjectMemory: conv.crossProjectMemory === true, // 透传给 team member 的 recall(默认关)
          // OPT-14: team member 结算事件(subagent/run)走主循环事件流 → 持久化 + OTLP subagent 指标
          onEvent: (ev: AgentEvent) => onEvent(ev),
          onTeamEvent: (memberName: string, ev: import('../shared/types').TeamEvent) => {
            emitTeamEvent(teamId, ev);
          },
        };

        if (memberNames.length <= 1) {
          const name = memberNames[0];
          if (!name) return { text: '', answers: new Map() };
          const m = store.loadTeamMember(teamId, name);
          if (!m) return { text: `[${name}] (member 不存在)`, answers: new Map() };
          try {
            emitTeamEvent(teamId, { type: 'memberStatus', memberName: name, status: 'running' });
            const r = await runMember({ member: m, userMessage: message, runOpts });
            store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: 'done', updated_at: Date.now() / 1000 });
            // 计价改用 runMember 逐次累加的真实 usd(子模型/缓存差异已含)
            onEvent({ type: 'cost', usd: r.usd, tokens: r.tokensIn + r.tokensOut, tokensIn: r.tokensIn, tokensOut: r.tokensOut, cacheRead: r.cacheRead || undefined, source: `team:${m.name}` });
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
        for (const m of members) {
          const r = results.get(m.name);
          if (!r) { parts.push(`### ${m.name}\n(无结果)\n`); continue; }
          store.upsertTeamMember({ ...m, history: JSON.stringify(r.newHistory), last_message: message, last_result: r.answer, status: r.error ? 'failed' : 'done', updated_at: Date.now() / 1000 });
          totalUsd += r.usd; // runMember 逐次累加的真实 usd(子模型/缓存差异已含)
          totalTokens += r.tokensIn + r.tokensOut;
          totalIn += r.tokensIn;
          totalOut += r.tokensOut;
          parts.push(`### ${m.name} (${m.role})\n${r.answer || '(无回答)'}\n`);
          answers.set(m.name, r.answer);
        }
        if (totalUsd > 0) onEvent({ type: 'cost', usd: totalUsd, tokens: totalTokens, tokensIn: totalIn, tokensOut: totalOut, source: 'team:broadcast' });
        return { text: parts.join('\n'), answers };
      },
      spawn: async ({ prompt: sub, signal: childSignal, engine, model, scope, role }) => {
        // 跨引擎子任务(v2 也支持调用 claude/codex 一次性任务)
        if (engine === 'claudeCode' || engine === 'codex') {
          const { runCliOneShot } = await import('./engines');
          return await runCliOneShot(engine, sub, conv.cwd, childSignal);
        }
        // 子 agent model:频道子模型 > 全局子模型 > 主 agent 模型。LLM 传的 model 参数不再覆盖用户配置。
        // / Sub-agent model: channel config > global setting > main agent. LLM model param is ignored to prevent hallucinated model names.
        const effectiveModel = conv.subAgentModel || getSettings().subAgentModel || undefined;
        const subSnap = effectiveModel ? { ...snap, model: effectiveModel } : snap;
        const subProvider = effectiveModel ? currentProvider(subSnap) : provider;
        // Direct 子任务:只读工具、独立上下文。
        // 超时保护:合并主 signal + timeout,防止 API hang 导致 dispatch_agent 永久阻塞。
        // SUBAGENT_TIMEOUT_MS = 8min(与 v1 spawn / teams 对齐;3 分钟对多轮 ReAct 不够,见 engines.ts 注释)。
        // AbortSignal.any 在 Node 20+ 可用;旧版 fallback 到手动 AbortController。
        const subAc = new AbortController();
        const subTimer = setTimeout(() => subAc.abort(), SUBAGENT_TIMEOUT_MS);
        // 主 signal abort 时也 abort 子任务。
        // 必须在子任务结束后 removeEventListener,防止 dead listener 堆积在 parent signal 上。
        const onParentAbort = (): void => subAc.abort();
        if (childSignal.aborted) subAc.abort();
        else childSignal.addEventListener('abort', onParentAbort, { once: true });
        // P1:复用 engines.resolveSpawnHistory 处理 scope(与 v1 一致)
        const { resolveSpawnHistory } = await import('./engines');
        const scopeResolved = scope ?? { mode: 'none' as const };
        // M2-fix(v1 同款):清理放 finally —— runAgentLoop/resolveSpawnHistory 抛错时
        // 不再漏 8min 定时器和挂在 parent signal 上的 listener。
        let out;
        const subErrors: string[] = [];
        // OPT-14: 子代理预算(默认 20 轮 / 20 万 token / $1;省略或 0 = 默认,负数 = 不设限)。
        // 超限 → abort;结束发 subagent 事件(结算事件进 finally,异常路径也逃不掉)。
        const subT0 = Date.now();
        const subLimits = resolveSubagentLimits(getSettings());
        const subGuard = createSubagentGuard(subLimits, () => subAc.abort());
        let subOutcome: 'done' | 'budget' | 'failed' = 'failed';
        let subHitMaxTurns = false;
        try {
          const { historyText } = await resolveSpawnHistory({
            scope: scopeResolved,
            parentHistory: conv.directHistory,
            provider: subProvider,
            snap: subSnap,
            signal: subAc.signal,
            onEvent,
          });
          const finalPrompt = historyText
            ? `${sub}\n\n---\n# 父会话上下文(只读参考,不要修改或依赖)\n${historyText}\n---`
            : sub;
          out = await runAgentLoop({
            provider: subProvider,
            tools: readOnlyTools(),
            // 团队进化 1:role 命中角色库 → 追加角色设定与交付物要求
            systemPrompt: SUBAGENT_PROMPT + rolePromptAddon(role ?? '', conv.cwd),
            snapshot: subSnap,
            userInput: finalPrompt,
            history: [], // P1:scope 已合并到 userInput,保持空 history
            ctx: { cwd: conv.cwd, confirm: this.confirm, convId: conv.id, crossProjectMemory: conv.crossProjectMemory === true, sandbox: 'readOnly' as const },
            signal: subAc.signal,
            // OPT-14: 子代理轮数显式封顶(此前不传 → 吃用户全局 0=无限,只靠 8 分钟超时兜底)
            maxTurns: subagentMaxTurnsOpt(subLimits),
            onEvent: (e) => {
              subGuard.observe(e); // 记账 token/$/工具调用,超预算 → abort
              if (e.type === 'cost') onEvent(e);
              // 子任务 tool 事件透传成主聊天流工具步骤(带 [子任务] 前缀,可展开看 args/result)。与 v1 同款。
              else if (e.type === 'tool') onEvent({ type: 'tool', name: `[子任务] ${e.name}`, args: e.args, result: e.result, durationMs: e.durationMs, outcome: e.outcome, errorKind: e.errorKind, errorSummary: e.errorSummary, images: e.images });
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
          if (!text) return budgetReason ? `(子任务超出预算已中止: ${budgetReason})` : '(子任务无文本输出)';
          return budgetReason ? `${text}\n\n(子任务超出预算已中止: ${budgetReason})` : text;
        } finally {
          clearTimeout(subTimer);
          childSignal.removeEventListener('abort', onParentAbort); // 清理 parent signal listener
          try {
            onEvent({ type: 'subagent', name: 'dispatch_agent', engine: 'directV2', outcome: subOutcome, ...subGuard.usage(), durationMs: Date.now() - subT0 });
          } catch { /* 结算事件失败不拖垮主流程 */ }
        }
      },
    };
  }
}
