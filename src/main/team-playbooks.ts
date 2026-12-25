// team-playbooks — 团队模板与一键组队(团队进化 2)。
// 解决的问题:此前"自己组建开发团队/市场团队"完全靠主模型用 spawn_team 临场发挥成员名单与阶段,
// 结果要么只起两个 explorer,要么根本没有分工结构。现在按领域给现成模板:
//   用户一个要求 → 主 agent 调 assemble_team(goal, domain) → 实例化 team + 成员(绑定角色库角色) + stages 计划
//   → 直接交 workflow_run / workflow_job 执行。
//
// 设计:
// - 内置 dev / marketing / research / content 四个模板:角色清单、阶段计划、验收标准、默认团队预算。
// - 模板里成员用「成员名 + 角色 id」,角色 id 引用 agent-roles(专业提示词/交付物/工具包按角色生效)。
// - 模板纯数据 + 纯函数解析(不碰 DB,便于单测);实例化(写 team_members/建黑板)在 tools.ts 的 assemble_team 工具里。
// - goal 里的占位符 {goal} 在生成 stage prompt 时替换。
// - 团队进化 6:支持用户级(~/.kinetaios/teams/*.json)与项目级(<cwd>/.kinetaios/teams/*.json)自定义模板,
//   覆盖顺序 project > user > builtin(按 id 覆盖);JSON 结构校验后规范化(非法文件跳过并可经 playbookLoadReport 查看)。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type PlaybookSource = 'builtin' | 'user' | 'project';

export interface PlaybookMember {
  /** 成员名(team 内唯一,也是 workflow stages 里引用的 name) */
  name: string;
  /** 角色 id(agent-roles 的 AgentRole.id) */
  role: string;
}

export interface StageReviewDef {
  /** 被打回后需要修订的成员名(原作者) */
  authors: string[];
  /** 评审成员名;省略 = 本阶段全部成员中输出 VERDICT 的 */
  reviewers?: string[];
  /** 最多打回(修订+复审)轮数,默认 1,上限 3;0 = 不打回 */
  maxRounds?: number;
}

export interface PlaybookStage {
  label: string;
  /** 参与本阶段的成员名(必须在 members 里存在) */
  members: string[];
  /** 阶段任务说明(可含 {goal}) */
  prompt: string;
  depends_on?: string[];
  /** 团队进化 4:评审打回配置(reviewer 输出 VERDICT: CHANGES_REQUESTED → 把意见回灌给 authors 修订并复审) */
  review?: StageReviewDef;
}

export interface TeamBudget {
  maxMembers: number;
  maxStages: number;
  /** 团队级成本上限(USD),0 = 不设限(编排层执行) */
  maxUsd: number;
  /** 团队成员并发上限(同阶段并行成员一次最多跑几个;默认 4) */
  maxConcurrency: number;
}

export interface TeamPlaybook {
  id: string;
  title: string;
  domain: string;
  /** 何时用(一句话) */
  description: string;
  /** 路由关键词(goal 文本命中时自动选此模板) */
  keywords: string[];
  members: PlaybookMember[];
  stages: PlaybookStage[];
  /** 验收标准(给主 agent 与成员对齐"做完的标准") */
  acceptance: string[];
  budget: TeamBudget;
  /** 来源:内置 / 用户级 ~/.kinetaios/teams / 项目级 <cwd>/.kinetaios/teams(内置模板未显式赋值时视为 builtin) */
  source?: PlaybookSource;
}

/** 模板默认团队预算:6 人 / 5 阶段 / $3 上限 / 并发 4(可被 assemble_team 的 budget 参数覆盖)。 */
export const DEFAULT_TEAM_BUDGET: TeamBudget = { maxMembers: 6, maxStages: 5, maxUsd: 3, maxConcurrency: 4 };

/** 内置模板(4 个)。id 稳定,UI 与 system prompt 按 id 引用。 */
export const BUILTIN_PLAYBOOKS: readonly TeamPlaybook[] = [
  {
    id: 'dev',
    title: '开发团队',
    domain: 'dev',
    description: '写代码、改架构、修 bug、加功能:架构设计 → 实现 → 代码评审 → 测试验证',
    keywords: ['代码', '开发', 'bug', '修复', '重构', '架构', '接口', 'api', '实现', '功能', '模块', '前端', '后端', '测试', '部署', '仓库', 'sdk', 'cli', 'sso', '登录'],
    members: [
      { name: 'architect', role: 'architect' },
      { name: 'backend', role: 'backend-dev' },
      { name: 'frontend', role: 'frontend-dev' },
      { name: 'reviewer', role: 'code-reviewer' },
      { name: 'qa', role: 'qa' },
    ],
    stages: [
      {
        label: '方案设计',
        members: ['architect'],
        prompt: '目标：{goal}\n先读清相关代码与约束，产出实施方案：改动范围、接口/数据流、兼容与回滚、风险。只给方案，不写代码。',
      },
      {
        label: '实现',
        members: ['backend', 'frontend'],
        depends_on: ['方案设计'],
        prompt: '目标：{goal}\n按上一阶段架构师方案实现你负责的部分（后端/接口/存储 或 界面/交互/样式）。具备写工具时直接改文件并说明改动；若只有只读工具，输出完整改动清单与补丁片段（文件:行号 + 改前/改后）。',
      },
      {
        label: '代码评审',
        members: ['reviewer'],
        depends_on: ['实现'],
        prompt: '目标：{goal}\n评审上一阶段的实现：正确性、边界条件、安全、可维护性。按交付物格式给出 VERDICT（PASS / CHANGES_REQUESTED）与分级问题清单。\n若判 CHANGES_REQUESTED，作者会自动按你的意见修订并由你复审（最多 1 轮）——问题要具体到文件:行号与改法。',
        review: { authors: ['backend', 'frontend'], reviewers: ['reviewer'], maxRounds: 1 },
      },
      {
        label: '测试验证',
        members: ['qa'],
        depends_on: ['代码评审'],
        prompt: '目标：{goal}\n为本次改动补充最小但有效的测试并运行；若评审要求修改，先核对修改是否解决了评审问题。输出测试清单、运行结果与未覆盖风险。',
      },
    ],
    acceptance: ['有明确的实施方案与改动清单', '代码评审给出结构化 VERDICT', '测试通过或如实列出未覆盖风险'],
    budget: DEFAULT_TEAM_BUDGET,
  },
  {
    id: 'marketing',
    title: '市场营销团队',
    domain: 'marketing',
    description: '新品上市、推广、竞品、定位、文案、视觉、渠道投放:调研 → 策略 → 内容创作 → 渠道计划',
    keywords: ['营销', '推广', '市场', '竞品', '文案', '品牌', '宣传', '上市', '获客', '增长', '广告', '渠道', '落地页', 'landing', 'campaign', '投放', 'social', '小红书', '抖音', '公众号推广'],
    members: [
      { name: 'strategist', role: 'marketing-strategist' },
      { name: 'researcher', role: 'market-researcher' },
      { name: 'copywriter', role: 'copywriter' },
      { name: 'designer', role: 'visual-designer' },
      { name: 'channel', role: 'channel-analyst' },
    ],
    stages: [
      {
        label: '市场调研',
        members: ['researcher', 'channel'],
        prompt: '目标：{goal}\nresearcher 调研目标市场、竞品与目标人群痛点（带来源）；channel 梳理候选渠道现状（触达/成本/转化特征）。',
      },
      {
        label: '策略定位',
        members: ['strategist'],
        depends_on: ['市场调研'],
        prompt: '目标：{goal}\n基于上一阶段调研给出定位（为谁解决什么问题）、差异化卖点、分阶段节奏、成功指标与预算区间。',
      },
      {
        label: '内容创作',
        members: ['copywriter', 'designer'],
        depends_on: ['策略定位'],
        prompt: '目标：{goal}\n按策略产出面向各渠道的文案（标题/正文/CTA）与视觉方向（风格关键词/配色/版式/素材规格）。',
      },
      {
        label: '渠道投放计划',
        members: ['channel'],
        depends_on: ['内容创作'],
        prompt: '目标：{goal}\n基于策略与内容产出，给出渠道优先级表（理由/预估成本/关键指标）、投放节奏、预算分配与 ROI 测算口径。',
      },
    ],
    acceptance: ['策略有调研依据与可衡量的成功指标', '文案与视觉可直接使用并适配渠道', '渠道计划含优先级、预算与衡量口径'],
    budget: DEFAULT_TEAM_BUDGET,
  },
  {
    id: 'research',
    title: '调研团队',
    domain: 'research',
    description: '行业/技术/竞品调研与可行性分析:拆题 → 并行调研 → 综合结论',
    keywords: ['调研', '研究', '可行性', '技术选型', '综述', '行业', '学术', 'benchmark', '对比分析', 'research', 'survey'],
    members: [
      { name: 'planner', role: 'planner' },
      { name: 'researcher', role: 'researcher' },
      { name: 'analyst', role: 'data-analyst' },
    ],
    stages: [
      {
        label: '拆解问题',
        members: ['planner'],
        prompt: '目标：{goal}\n把调研目标拆成 3-6 个可核查的问题与信息需求清单（每个问题需要什么证据/数据/来源）。',
      },
      {
        label: '并行调研',
        members: ['researcher', 'analyst'],
        depends_on: ['拆解问题'],
        prompt: '目标：{goal}\nresearcher 收集公开资料与文档证据（每条带出处）；analyst 收集/计算数据（指标口径、数字、趋势、异常）。按上一阶段的问题清单逐项回答。',
      },
      {
        label: '综合结论',
        members: ['researcher'],
        depends_on: ['并行调研'],
        prompt: '目标：{goal}\n汇总前两阶段产出，给出：核心结论（带证据）、置信度、信息缺口与后续建议。区分事实与推断。',
      },
    ],
    acceptance: ['每个结论可追溯到出处或数据', '明确区分事实/推断/未知', '给出可执行的下一步建议'],
    budget: DEFAULT_TEAM_BUDGET,
  },
  {
    id: 'content',
    title: '内容创作团队',
    domain: 'content',
    description: '文章/长文/脚本/白皮书等内容创作:素材调研 → 撰写初稿 → 视觉与打磨',
    keywords: ['文章', '博客', '白皮书', '视频脚本', '推文', '新闻稿', '教程', '选题', '写作', '长文', '脚本', 'content'],
    members: [
      { name: 'researcher', role: 'researcher' },
      { name: 'writer', role: 'copywriter' },
      { name: 'designer', role: 'visual-designer' },
    ],
    stages: [
      {
        label: '素材调研',
        members: ['researcher'],
        prompt: '目标：{goal}\n围绕主题收集素材、数据与可引用来源（带出处），列出 3-5 个差异化切入角度。',
      },
      {
        label: '撰写初稿',
        members: ['writer'],
        depends_on: ['素材调研'],
        prompt: '目标：{goal}\n按目标受众与渠道限制写主稿（含标题/结构/正文/CTA），并给 1-2 个备选标题。',
      },
      {
        label: '视觉与打磨',
        members: ['designer'],
        depends_on: ['撰写初稿'],
        prompt: '目标：{goal}\n给配图/排版视觉方案（风格关键词/尺寸/版式），并校对标题与关键表述；指出需要作者确认的事实点。',
      },
    ],
    acceptance: ['内容有素材与出处支撑', '结构完整、可直接发布或进入编辑', '视觉方案规格明确'],
    budget: DEFAULT_TEAM_BUDGET,
  },
];

// ── 自定义模板加载(团队进化 6):~/.kinetaios/teams/*.json 与 <cwd>/.kinetaios/teams/*.json ──
const MAX_PLAYBOOK_FILE_BYTES = 128 * 1024;
const MAX_PLAYBOOK_FILES_PER_DIR = 100;

export interface PlaybookLoadIssue { file: string; error: string }
let loadIssues: PlaybookLoadIssue[] = [];
let customCache: { sig: string; list: TeamPlaybook[] } | null = null;

/** 用户级模板目录:~/.kinetaios/teams */
export function userPlaybooksDir(): string {
  return path.join(os.homedir(), '.kinetaios', 'teams');
}
/** 项目级模板目录:<cwd>/.kinetaios/teams */
export function projectPlaybooksDir(cwd: string): string {
  return path.join(cwd, '.kinetaios', 'teams');
}

function strArr(v: unknown, max = 20): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, max);
}

/**
 * 校验并规范化一份自定义模板 JSON。成功返回 TeamPlaybook(去掉 source),失败返回错误说明。
 * 约束:id 小写字母数字连字符;title 必填;成员 1..12 且 name 唯一;阶段 1..7、members 必须是已声明成员、
 * prompt 非空;review.authors 非空且属于本模板成员;budget 走 normBudget 回落默认。
 */
export function parsePlaybookJson(raw: unknown): { playbook: TeamPlaybook } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '模板必须是 JSON 对象' };
  const o = raw as Record<string, unknown>;
  const id = String(o.id ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) return { error: 'id 必填,只能是小写字母/数字/连字符(≤32 字符)' };
  const title = String(o.title ?? '').trim();
  if (!title) return { error: 'title 必填' };
  const rawMembers = Array.isArray(o.members) ? o.members : [];
  if (rawMembers.length === 0) return { error: 'members 至少 1 个成员' };
  if (rawMembers.length > 12) return { error: 'members 过多(上限 12)' };
  const members: PlaybookMember[] = [];
  const names = new Set<string>();
  for (const [i, rm] of rawMembers.entries()) {
    const m = (rm && typeof rm === 'object' ? rm : {}) as Record<string, unknown>;
    const name = String(m.name ?? '').trim();
    const role = String(m.role ?? '').trim();
    if (!name || !role) return { error: `members[${i}] 需要 name 与 role(role 为角色库 id 或自定义职责文本)` };
    if (names.has(name)) return { error: `成员名重复: ${name}` };
    names.add(name);
    members.push({ name, role });
  }
  const rawStages = Array.isArray(o.stages) ? o.stages : [];
  if (rawStages.length === 0) return { error: 'stages 至少 1 个阶段' };
  if (rawStages.length > 7) return { error: 'stages 过多(上限 7)' };
  const stages: PlaybookStage[] = [];
  const labels = new Set<string>();
  for (const [i, rs] of rawStages.entries()) {
    const s = (rs && typeof rs === 'object' ? rs : {}) as Record<string, unknown>;
    const label = String(s.label ?? '').trim() || `阶段${i + 1}`;
    if (labels.has(label)) return { error: `阶段名重复: ${label}` };
    labels.add(label);
    const ms = strArr(s.members, 8);
    if (ms.length === 0) return { error: `阶段「${label}」没有成员` };
    for (const n of ms) if (!names.has(n)) return { error: `阶段「${label}」引用了未声明的成员: ${n}` };
    const prompt = String(s.prompt ?? '').trim();
    if (!prompt) return { error: `阶段「${label}」缺少 prompt` };
    const depends = strArr(s.depends_on, 7).filter((d) => d !== label);
    let review: StageReviewDef | undefined;
    if (s.review && typeof s.review === 'object') {
      const rv = s.review as Record<string, unknown>;
      const authors = strArr(rv.authors, 8).filter((n) => names.has(n));
      if (authors.length) {
        const reviewers = strArr(rv.reviewers, 8).filter((n) => names.has(n));
        const mr = rv.maxRounds === undefined ? undefined : Number(rv.maxRounds);
        review = {
          authors,
          ...(reviewers.length ? { reviewers } : {}),
          ...(mr !== undefined && Number.isFinite(mr) && mr >= 0 ? { maxRounds: Math.floor(mr) } : {}),
        };
      }
    }
    stages.push({ label, members: ms, prompt, ...(depends.length ? { depends_on: depends } : {}), ...(review ? { review } : {}) });
  }
  // depends_on 必须指向本模板已声明阶段
  for (const s of stages) {
    for (const d of s.depends_on ?? []) {
      if (!labels.has(d)) return { error: `阶段「${s.label}」依赖不存在的阶段: ${d}` };
    }
  }
  const pb: TeamPlaybook = {
    id,
    title,
    domain: String(o.domain ?? '').trim().toLowerCase() || 'custom',
    description: String(o.description ?? '').trim(),
    keywords: strArr(o.keywords, 40).map((k) => k.toLowerCase()),
    members,
    stages,
    acceptance: strArr(o.acceptance, 20),
    budget: normBudget((o.budget && typeof o.budget === 'object' ? o.budget : null) as Partial<TeamBudget> | null),
  };
  return { playbook: pb };
}

function scanPlaybookDir(dir: string, source: PlaybookSource, issues: PlaybookLoadIssue[]): TeamPlaybook[] {
  const out: TeamPlaybook[] = [];
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort().slice(0, MAX_PLAYBOOK_FILES_PER_DIR);
  } catch {
    return out; // 目录不存在/无权限 → 无自定义模板
  }
  for (const f of files) {
    const fp = path.join(dir, f);
    try {
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      if (st.size > MAX_PLAYBOOK_FILE_BYTES) { issues.push({ file: fp, error: `文件过大(${st.size} 字节,上限 128KB)` }); continue; }
      const parsed = parsePlaybookJson(JSON.parse(fs.readFileSync(fp, 'utf8')));
      if ('error' in parsed) { issues.push({ file: fp, error: parsed.error }); continue; }
      out.push({ ...parsed.playbook, source });
    } catch (e) {
      issues.push({ file: fp, error: (e as Error)?.message ?? String(e) });
    }
  }
  return out;
}

function customSig(cwd?: string): { key: string; dirs: Array<{ dir: string; source: PlaybookSource }> } {
  const home = os.homedir();
  const dirs: Array<{ dir: string; source: PlaybookSource }> = [
    { dir: userPlaybooksDir(), source: 'user' },
  ];
  const proj = String(cwd ?? '').trim();
  if (proj) dirs.push({ dir: projectPlaybooksDir(proj), source: 'project' });
  // 项目目录不同不能复用同一缓存(多会话/测试同进程切换 cwd)
  const parts = [home, proj];
  for (const { dir } of dirs) {
    try {
      const entries = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
      parts.push(entries.map((f) => {
        try { const st = fs.statSync(path.join(dir, f)); return `${f}:${st.mtimeMs}:${st.size}`; } catch { return `${f}:gone`; }
      }).join(','));
    } catch {
      parts.push('-');
    }
  }
  return { key: parts.join('|'), dirs };
}

/**
 * 加载自定义模板(user + project,project 覆盖 user 同 id;扫描顺序 user → project 保持后者在前者之后)。
 * 结果按目录内容签名缓存;解析失败的文件记入 loadIssues 不阻断其余模板。
 */
export function loadCustomPlaybooks(cwd?: string): TeamPlaybook[] {
  const { key, dirs } = customSig(cwd);
  if (customCache && customCache.sig === key) return customCache.list;
  const issues: PlaybookLoadIssue[] = [];
  const byId = new Map<string, TeamPlaybook>();
  // 先 user 再 project:同 id 后者(project)覆盖前者
  for (const { dir, source } of dirs) {
    for (const pb of scanPlaybookDir(dir, source, issues)) byId.set(pb.id, pb);
  }
  const list = [...byId.values()];
  loadIssues = issues;
  customCache = { sig: key, list };
  return list;
}

/** 最近一次加载自定义模板的问题列表(UI/测试/诊断用)。 */
export function playbookLoadReport(cwd?: string): PlaybookLoadIssue[] {
  loadCustomPlaybooks(cwd);
  return loadIssues.slice();
}

/** 仅测试用:清空自定义模板缓存与问题列表。 */
export function invalidatePlaybooks(): void {
  customCache = null;
  loadIssues = [];
}

/** 列出模板:内置 + 用户级 + 项目级自定义(同 id 按 project > user > builtin 覆盖)。 */
export function listPlaybooks(cwd?: string): TeamPlaybook[] {
  const map = new Map<string, TeamPlaybook>();
  for (const b of BUILTIN_PLAYBOOKS) map.set(b.id, { ...b, source: 'builtin' });
  for (const c of loadCustomPlaybooks(cwd)) map.set(c.id, c);
  return [...map.values()];
}

/** 按模板 id 取模板(大小写不敏感,含自定义模板);未知返回 null。 */
export function getPlaybook(id: string, cwd?: string): TeamPlaybook | null {
  const key = String(id ?? '').trim().toLowerCase();
  if (!key) return null;
  return listPlaybooks(cwd).find((p) => p.id === key) ?? null;
}

/**
 * 解析该用哪个模板:显式 template > 显式 domain(等于某模板 id) > goal 关键词打分。
 * 都未命中 → null(调用方提示可选模板)。自定义模板同样参与路由(关键词/HIT)。
 */
export function resolvePlaybook(args: { goal?: string; domain?: string; template?: string; cwd?: string }): TeamPlaybook | null {
  const all = listPlaybooks(args.cwd);
  if (args.template) {
    const p = all.find((x) => x.id === String(args.template).trim().toLowerCase());
    if (p) return p;
  }
  const domain = String(args.domain ?? '').trim().toLowerCase();
  if (domain) {
    const p = all.find((x) => x.id === domain);
    if (p) return p;
  }
  const goal = String(args.goal ?? '').toLowerCase();
  if (!goal) return null;
  let best: TeamPlaybook | null = null;
  let bestScore = 0;
  for (const p of all) {
    let score = 0;
    for (const kw of p.keywords) {
      if (kw && goal.includes(kw.toLowerCase())) score += Math.max(1, kw.length);
    }
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

/** 模板目录文本(注入 assemble_team 描述 / system prompt 路由规则;自定义模板标注 [自定义])。 */
export function playbookCatalogText(cwd?: string): string {
  return listPlaybooks(cwd).map(
    (p) => `- ${p.id}（${p.title}）${p.source && p.source !== 'builtin' ? ' [自定义]' : ''}: ${p.description || '(无描述)'}；成员 ${p.members.length} 人，阶段 ${p.stages.length} 个`,
  ).join('\n');
}

/** system prompt 里的团队路由规则:什么时候该用 assemble_team、选哪个模板。 */
export function teamPlaybookSection(cwd?: string): string {
  return (
    '\n\n# 团队组建(assemble_team)\n' +
    '任务需要多人分工协作(开发/营销/调研/长内容)时,不要用 spawn_team 随手拼成员名单 —— 先调 assemble_team({ goal, domain }) 一键组队,\n' +
    '它按领域实例化团队(成员绑定角色库角色:专业提示词/交付物/工具包)+ 生成分阶段计划 + 验收标准,返回 team_id 与 stages。\n' +
    '领域路由:\n' +
    '- 写代码/改架构/修 bug/加功能/登录/接口 → domain: "dev"\n' +
    '- 新品上市/推广/竞品/定位/文案/视觉/渠道/落地页 → domain: "marketing"\n' +
    '- 行业/技术/可行性/竞品调研报告 → domain: "research"\n' +
    '- 文章/长文/白皮书/视频脚本 → domain: "content"\n' +
    '拿到返回的 team_id 与 stages 后,用 workflow_run(team_id, title, stages) 同步执行(短流程)或 workflow_job 后台执行(长流程);\n' +
    '只需要少量成员或旧式自由协作时才用 spawn_team/team_broadcast。\n' +
    '用户消息以 /team 开头时表示已显式要求组队完成,直接走 assemble_team → workflow_run。\n' +
    '项目/用户可在 .kinetaios/teams/*.json 放自定义模板(与内置模板同结构,同 id 覆盖内置);下方目录已合并自定义模板:\n' +
    `${playbookCatalogText(cwd)}`
  );
}

export interface AssemblePlan {
  playbookId: string;
  title: string;
  domain: string;
  members: Array<{ name: string; role: string; roleTitle: string | null }>;
  /** 可直接交给 workflow_run 的 stages(goal 已替换;含 review 配置) */
  stages: Array<{ label: string; members: Array<{ name: string; prompt: string }>; depends_on?: string[]; review?: StageReviewDef }>;
  acceptance: string[];
  budget: TeamBudget;
}

function normBudget(input?: Partial<TeamBudget> | null): TeamBudget {
  const b = input ?? {};
  const num = (v: unknown, def: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };
  return {
    maxMembers: Math.max(1, Math.floor(num(b.maxMembers, DEFAULT_TEAM_BUDGET.maxMembers))),
    maxStages: Math.max(1, Math.floor(num(b.maxStages, DEFAULT_TEAM_BUDGET.maxStages))),
    maxUsd: num(b.maxUsd, DEFAULT_TEAM_BUDGET.maxUsd),
    maxConcurrency: Math.max(1, Math.floor(num(b.maxConcurrency, DEFAULT_TEAM_BUDGET.maxConcurrency)) || 1),
  };
}

/**
 * 把模板+goal 展开成可执行的团队计划(纯函数)。
 * 阶段 prompt 组装:本阶段任务 + 本阶段分工(每个成员的角色/任务) + 验收标准提示。
 * 角色说明由 runMember 的 rolePromptAddon 注入,这里只带成员名与角色 id 让成员知道彼此分工。
 */
export function planTeamAssembly(
  playbook: TeamPlaybook,
  goal: string,
  opts: { budget?: Partial<TeamBudget> | null; roleTitleOf?: (roleId: string) => string | null } = {},
): AssemblePlan {
  const g = String(goal ?? '').trim();
  const fillGoal = (s: string): string => s.replace(/\{goal\}/g, g);
  const roleTitleOf = opts.roleTitleOf ?? (() => null);
  const members = playbook.members.map((m) => ({ name: m.name, role: m.role, roleTitle: roleTitleOf(m.role) }));
  const roleOf = new Map(playbook.members.map((m) => [m.name, m.role]));
  const budget = normBudget(opts.budget);
  const memberList = members.slice(0, budget.maxMembers);
  const allowed = new Set(memberList.map((m) => m.name));
  const stages = playbook.stages
    .slice(0, budget.maxStages)
    .map((st) => {
      const ms = st.members.filter((n) => allowed.has(n));
      const duties = ms.map((n) => `- ${n}（角色: ${roleOf.get(n) ?? n}）`).join('\n');
      const prompt = [
        fillGoal(st.prompt),
        duties ? `\n本阶段分工:\n${duties}` : '',
        `\n验收标准(全团队对齐):\n${playbook.acceptance.map((a) => `- ${a}`).join('\n')}`,
      ].filter(Boolean).join('\n');
      return {
        label: st.label,
        members: ms.map((n) => ({ name: n, prompt })),
        ...(st.depends_on?.length ? { depends_on: st.depends_on.filter((d) => playbook.stages.slice(0, budget.maxStages).some((x) => x.label === d)) } : {}),
        ...(st.review ? {
          review: {
            authors: st.review.authors.filter((n) => allowed.has(n)),
            ...(st.review.reviewers?.length ? { reviewers: st.review.reviewers.filter((n) => allowed.has(n)) } : {}),
            ...(st.review.maxRounds !== undefined ? { maxRounds: st.review.maxRounds } : {}),
          },
        } : {}),
      };
    })
    .filter((st) => st.members.length > 0 && (!st.review || st.review.authors.length > 0));
  return {
    playbookId: playbook.id,
    title: `${playbook.title}: ${g.slice(0, 40) || '未命名任务'}`,
    domain: playbook.domain,
    members: memberList,
    stages,
    acceptance: [...playbook.acceptance],
    budget,
  };
}
