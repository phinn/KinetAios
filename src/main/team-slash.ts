// team-slash — `/team <要求>` 一键组队指令(团队进化 6)。
// 在 TaskManager.sendCore 入口拦截(不发给引擎的原始 "/team ..." 文本),改写成显式团队模式指令:
//   主 agent 先 assemble_team(按领域自动选模板/角色/阶段/验收/预算),再按返回的 stages 调 workflow_run 执行并汇报。
// 可选模板前缀:/team @dev 把登录改成 SSO 或 /team --template=marketing 给新品做上市推广。
// 纯函数(仅依赖 team-playbooks 解析),便于无 LLM 单测;实际 dispatch 由 TaskManager 继续走正常路径。

import { resolvePlaybook, listPlaybooks } from './team-playbooks';

export interface TeamSlashResult {
  /** 是否命中 /team 指令 */
  handled: boolean;
  /** 改写后的 prompt(未命中 = 原文;用法错误 = 原文,由 error 给出回执文本) */
  prompt: string;
  /** 用户要求正文(去掉 /team 与前缀) */
  goal?: string;
  /** 建议模板 id(命中关键词或显式前缀时) */
  template?: string;
  /** 用法错误提示(应作为回执直接展示给用户,不分发给引擎) */
  error?: string;
}

/**
 * 解析并展开 `/team` 指令。仅当整条输入以 `/team` 开头(后跟空白或结束)时命中;
 * 其他以 `/` 开头的输入(如 /goal、技能名)原样返回 handled=false。
 */
export function expandTeamSlashCommand(input: string, opts: { cwd?: string } = {}): TeamSlashResult {
  const raw = String(input ?? '').trim();
  const m = raw.match(/^\/team(?:\s+([\s\S]*))?$/i);
  if (!m) return { handled: false, prompt: raw };

  let rest = (m[1] ?? '').trim();
  let explicitTemplate: string | undefined;
  // 可选模板前缀:@dev <要求> / --template=dev <要求> / --template dev <要求>
  const tm = rest.match(/^(?:--template[=\s]+|@)([a-z][a-z0-9-]{0,31})(?:\s+([\s\S]*))?$/i);
  if (tm) {
    explicitTemplate = tm[1]!.toLowerCase();
    rest = (tm[2] ?? '').trim();
  }
  const validIds = listPlaybooks(opts.cwd).map((p) => p.id);
  if (explicitTemplate && !validIds.includes(explicitTemplate)) {
    return {
      handled: true,
      prompt: raw,
      error: `❌ 未知团队模板: ${explicitTemplate}\n可用模板: ${validIds.join(' / ')}\n用法: /team <要求>,或 /team @<模板> <要求>`,
    };
  }
  if (!rest) {
    return {
      handled: true,
      prompt: raw,
      error:
        '❌ 用法: /team <要求>\n' +
        '  例: /team 把登录模块改成支持 SSO\n' +
        '  也可指定模板: /team @dev 把登录改成 SSO 或 /team @marketing 给新品做上市推广\n' +
        `  可用模板: ${validIds.join(' / ')};省略模板时按要求关键词自动选择。\n` +
        '  自定义模板: 项目下 .kinetaios/teams/*.json(同结构,同 id 覆盖内置)。',
    };
  }

  const pb = resolvePlaybook({ goal: rest, ...(explicitTemplate ? { template: explicitTemplate } : {}), cwd: opts.cwd });
  const route = pb
    ? `命中模板: ${pb.id}（${pb.title},领域 ${pb.domain}）。调用 assemble_team 时传 template: "${pb.id}" 与 goal(用户要求原话+约束)。`
    : '未命中模板关键词;请根据要求选择最合适的 domain(dev / marketing / research / content),或在项目 .kinetaios/teams/ 下放自定义模板后传 template。';

  const prompt = [
    '[团队模式 /team] 用户显式要求以团队形式完成下列任务,请直接组建团队并执行,不要只口头答应。',
    '',
    `用户要求: ${rest}`,
    '',
    '执行流程:',
    `1. 调用 assemble_team 组建团队 —— ${route}`,
    '2. 用返回的 team_id / title / stages 调用 workflow_run(短流程同步)或 workflow_job(长流程后台)执行;',
    '3. 结束后向用户汇报:交付物清单(含落盘路径)、团队成本与预算/评审打回轮次、待合回的 dev 改动(team_diff / team_merge);若被预算叫停说明原因。',
  ].join('\n');
  return { handled: true, prompt, goal: rest, ...(pb ? { template: pb.id } : {}) };
}
