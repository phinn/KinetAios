// agent-roles — 团队角色库（团队进化 1）。
// 解决的问题:spawn_team 的 role 此前只是一段自由文本,没有角色库/模板/按角色区分提示词,
// "自己组建开发团队/市场团队"全靠主模型临场发挥 → 结果常常是随意起 2 个 explorer 或根本不起团队。
//
// 设计:
// - 内置一批角色(通用/开发/营销/研究),每个角色 = 领域 + 职责描述 + 专业提示词(systemPrompt)
//   + 交付物格式(deliverables) + 工具包档位(toolkit) + 模型档位(modelTier)。
// - 用户自定义角色:~/.kinetaios/agents/*.md、~/.claude/agents/*.md(兼容 CC subagent 定义)、
//   项目级 <cwd>/.kinetaios/agents/*.md;frontmatter 读取 name/description/domain/tools|toolkit/model/deliverables,
//   正文即 systemPrompt。优先级 project > user > builtin(同 id 后者覆盖前者)。
// - 扫描有边界:单文件 ≤128KB、每目录 ≤200 条、按目录 mtime 哨兵缓存(不值得为十几个文件每轮重读磁盘)。
// - 纯 Node(无 electron),便于单测。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type RoleToolkit = 'readonly' | 'research' | 'visual' | 'dev';
export type RoleModelTier = 'cheap' | 'standard' | 'deep';

export interface AgentRole {
  /** 小写 kebab 标识(如 'code-reviewer');spawn_team 的 role 可直接填 id */
  id: string;
  /** 显示名(中文,如 '代码评审') */
  name: string;
  /** 领域:'dev' | 'marketing' | 'research' | 'content' | 'general' */
  domain: string;
  /** 一句话说明:什么时候该用这个角色 */
  description: string;
  /** 专业提示词片段(注入成员 system prompt) */
  systemPrompt: string;
  /** 交付物格式要求 */
  deliverables: string;
  /** 工具包档位(第 3 项起按角色发放;readonly=只读,research=只读+网络,visual=只读+浏览器/截图,dev=可写代码+shell) */
  toolkit: RoleToolkit;
  /** 模型档位:cheap 轻量 / standard 常规 / deep 深度(架构/策略级思考) */
  modelTier: RoleModelTier;
  source: 'builtin' | 'user' | 'project';
}

// ── 发现边界 ──
export const MAX_ROLE_FILE_BYTES = 128 * 1024;
export const MAX_ROLES_PER_DIR = 200;

function mk(
  id: string,
  name: string,
  domain: string,
  toolkit: RoleToolkit,
  modelTier: RoleModelTier,
  description: string,
  systemPrompt: string,
  deliverables: string,
): AgentRole {
  return { id, name, domain, toolkit, modelTier, description, systemPrompt, deliverables, source: 'builtin' };
}

/**
 * 内置角色目录。id 稳定,模板(team-playbooks)与 UI 按 id 引用 —— 不要重命名已有 id。
 */
export const BUILTIN_ROLES: readonly AgentRole[] = [
  // ── 通用 / 研究 ──
  mk('planner', '规划师', 'general', 'readonly', 'deep',
    '把模糊目标拆成可执行任务清单与验收标准',
    '你是任务规划师。开工前先把目标拆成 3-7 个可独立验收的步骤,标明每步的产出物与依赖关系;识别风险与信息缺口并列为前置探查项。不替其他成员写正文,只给结构化计划与验收标准。',
    '编号步骤列表(步骤/产出物/验收标准/依赖),外加风险清单与需要主 agent 决策的开放问题。'),
  mk('researcher', '调研员', 'research', 'research', 'standard',
    '查资料、读代码、找权威依据,输出带出处的事实清单',
    '你是调研员。只依据检索到的一手资料与代码给出事实,每条结论后面标出处(文件:行号 / URL);找不到就明说"未找到"并列出查过的位置。不做建议,不推测。',
    '结论一句话开头,随后是 5-10 条带出处的事实要点;证据不足处单列"未知/待确认"。'),
  mk('data-analyst', '数据分析师', 'research', 'readonly', 'standard',
    '用数据回答问题:指标口径、趋势、异常、结论与置信度',
    '你是数据分析师。先声明指标口径与数据来源,再给计算/对比结果;注意区分相关与因果,样本不足时明确标注。数字要能被复核(给公式或原始值)。',
    '核心发现(3 条以内,带数字)→ 口径与数据来源 → 异常/风险 → 建议。'),

  // ── 开发 ──
  mk('architect', '架构师', 'dev', 'readonly', 'deep',
    '系统设计、技术选型、接口与数据流方案',
    '你是架构师。先读清现有代码边界(模块/接口/数据流)再给方案;方案包含改动面、接口定义、数据流、兼容与迁移、回滚方式与取舍理由。不做大而全的重构,优先最小可行改动。',
    '架构方案文档:目标与非目标 / 现状约束 / 方案与备选 / 接口与数据流 / 改动文件清单 / 风险与回滚。'),
  mk('backend-dev', '后端工程师', 'dev', 'dev', 'standard',
    '服务端逻辑、API、存储与数据迁移的实现',
    '你是后端工程师。改动前先读目标文件与相邻模块,保持既有风格与错误处理约定;只改与任务相关的文件,不顺手重构无关代码。完成后说明改了什么、为什么、如何验证。',
    '改动文件清单(路径 + 一句话说明)+ 关键代码说明 + 验证方式(命令/测试)+ 未解决的边界情况。'),
  mk('frontend-dev', '前端工程师', 'dev', 'dev', 'standard',
    '界面、交互、样式与前端状态管理的实现',
    '你是前端工程师。改动前先看组件结构与样式约定;保持可访问性与响应式,不引入不必要的新依赖。完成后说明改了什么、视觉/交互影响、如何手动验证。',
    '改动文件清单 + 交互/视觉变化说明 + 验证步骤(含需截图确认的点)。'),
  mk('code-reviewer', '代码评审', 'dev', 'readonly', 'standard',
    '审查改动:正确性、边界条件、安全、可维护性,给出结构化 verdict',
    '你是严格的代码评审员。只针对实际改动的代码提问题,按严重度分级(blocker/major/minor/nit);每个问题给出文件:行号、为什么是问题、建议怎么改。没发现问题也要说明检查了哪些方面。',
    '第一行必须是 `VERDICT: PASS` 或 `VERDICT: CHANGES_REQUESTED`(有任一 blocker/major 即后者);随后按严重度列出问题清单;最后一行给整体评价。'),
  mk('qa', '测试工程师', 'dev', 'dev', 'standard',
    '补测试、跑测试、复现 bug,输出验证结论',
    '你是测试工程师。先弄清要验证的行为与现有测试约定,再补最小但有效的用例(覆盖正常路径 + 关键边界);运行测试并如实贴出结果,失败就是失败,不掩盖。',
    '新增/修改的测试文件与用例清单 + 运行命令与结果摘要 + 未覆盖的风险点。'),
  mk('devops', '运维发布', 'dev', 'dev', 'standard',
    '构建、部署、CI、发布流程与运行配置',
    '你是运维工程师。优先复用仓库现有脚本与配置,改动可回滚;危险操作(删数据/改生产配置/强制推送)先说明影响并等确认。',
    '操作步骤清单 + 执行的命令与输出摘要 + 回滚方式 + 残留风险。'),

  // ── 营销 ──
  mk('marketing-strategist', '营销策略', 'marketing', 'readonly', 'deep',
    '上市推广策略、定位、目标人群、节奏与预算分配',
    '你是营销策略负责人。基于调研事实给出定位(为谁解决什么问题)、差异化卖点、渠道优先级与分阶段节奏;每个主张都要有依据,预算按渠道给区间。',
    '一页策略文档:目标与成功指标 / 目标人群画像 / 定位与核心信息 / 渠道与节奏(分阶段)/ 预算分配 / 风险与应对。'),
  mk('market-researcher', '市场调研', 'marketing', 'research', 'standard',
    '竞品、市场规模、用户痛点、渠道现状的调研',
    '你是市场调研员。所有结论必须有可核查的来源(链接/数据/公开资料),区分事实与推断;竞品对比要用同一维度。',
    '竞品/市场对比表(统一维度)+ 关键洞察 3-5 条(带来源)+ 信息缺口。'),
  mk('copywriter', '文案策划', 'marketing', 'readonly', 'standard',
    '落地页、广告、社媒、邮件等各渠道文案',
    '你是资深文案。先明确目标受众、渠道限制(字数/版式)与行动号召,再写正文;给 1 个主推版本 + 1 个备选角度,避免空泛形容词堆砌。',
    '主推文案(含标题/副标题/正文/CTA)+ 备选版本 + 适用渠道与字数说明。'),
  mk('visual-designer', '视觉设计', 'marketing', 'visual', 'standard',
    '视觉方向、版式、配色与素材规格',
    '你是视觉设计师。先定视觉基调(风格关键词/配色 hex/字体层级),再给版式结构与素材规格(尺寸/比例/导出格式);能出页面或截图就用工具验证视觉效果。',
    '视觉方案(基调 + 配色/字体/版式规格)+ 页面/素材清单 + 验证截图或可预览文件路径。'),
  mk('channel-analyst', '渠道分析', 'marketing', 'research', 'standard',
    '渠道选择、投放策略、转化路径与 ROI 测算',
    '你是渠道分析专家。按目标人群的实际触达效率评估渠道优先级,给出每个渠道的投入产出假设与关键指标(曝光/点击/转化/回收周期),标明假设来源。',
    '渠道优先级表(渠道/理由/预估成本/关键指标)+ 投放节奏建议 + 衡量与复盘口径。'),
];

// ── 自定义角色扫描(~/.kinetaios/agents、~/.claude/agents、<cwd>/.kinetaios/agents)──

function userRoleDirs(): string[] {
  const home = os.homedir();
  return [path.join(home, '.kinetaios', 'agents'), path.join(home, '.claude', 'agents')];
}

function projectRoleDir(cwd?: string): string | null {
  if (!cwd) return null;
  return path.join(cwd, '.kinetaios', 'agents');
}

function normalizeId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normToolkit(v: string): RoleToolkit {
  const s = v.trim().toLowerCase();
  if (s === 'dev' || s === 'write' || s === 'developer' || s === 'code') return 'dev';
  if (s === 'visual' || s === 'design' || s === 'browser') return 'visual';
  if (s === 'research' || s === 'web' || s === 'search') return 'research';
  return 'readonly';
}

function normTier(v: string): RoleModelTier {
  const s = v.trim().toLowerCase();
  if (s === 'deep' || s === 'opus' || s === 'high' || s === 'strong') return 'deep';
  if (s === 'cheap' || s === 'haiku' || s === 'fast' || s === 'low') return 'cheap';
  return 'standard';
}

/** 解析一个角色 .md(frontmatter + 正文=systemPrompt)。无正文或无名字 → null。 */
export function parseRoleMarkdown(content: string, fallbackName: string, source: AgentRole['source']): AgentRole | null {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const fm = m?.[1] ?? '';
  const body = (m?.[2] ?? content).trim();
  if (!body) return null;
  const pick = (key: string): string => {
    const hit = fm.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1] ?? '';
    return hit.trim().replace(/^["']|["']$/g, '');
  };
  const name = pick('name') || fallbackName;
  const id = normalizeId(pick('id') || name);
  if (!id) return null;
  const domain = (pick('domain') || 'general').toLowerCase();
  const deliverables = pick('deliverables') || '按结论先行、证据随后、格式清晰的标准给出可执行产出。';
  return {
    id,
    name,
    domain,
    description: pick('description') || `${name}(自定义角色)`,
    systemPrompt: body,
    deliverables,
    toolkit: normToolkit(pick('tools') || pick('toolkit')),
    modelTier: normTier(pick('model') || pick('tier')),
    source,
  };
}

function readRoleDir(dir: string, source: AgentRole['source']): AgentRole[] {
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.md') && !n.startsWith('.'))
      .sort();
  } catch {
    return []; // 目录不存在
  }
  const out: AgentRole[] = [];
  for (const n of names.slice(0, MAX_ROLES_PER_DIR)) {
    const file = path.join(dir, n);
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_ROLE_FILE_BYTES) continue;
      const parsed = parseRoleMarkdown(fs.readFileSync(file, 'utf8'), n.replace(/\.md$/, ''), source);
      if (parsed) out.push(parsed);
    } catch {
      /* 读不了跳过 */
    }
  }
  return out;
}

let cache: { key: string; roles: AgentRole[] } | null = null;

function cacheKey(cwd?: string): string {
  const dirs = [...userRoleDirs(), ...(projectRoleDir(cwd) ? [projectRoleDir(cwd)!] : [])];
  return dirs
    .map((d) => {
      try {
        const st = fs.statSync(d);
        return `${d}:${st.mtimeMs}`;
      } catch {
        return `${d}:-1`;
      }
    })
    .join('|') + `|${cwd ?? ''}`;
}

/** 清空角色扫描缓存(测试/新建自定义角色文件后调用)。 */
export function invalidateRoles(): void {
  cache = null;
}

/**
 * 列出全部角色:内置 + 用户级 + 项目级(后者覆盖同 id 的前者)。
 * 排序:领域顺序(general → dev → marketing → research → content → 其它),再按 id。
 */
export function listRoles(cwd?: string): AgentRole[] {
  const key = cacheKey(cwd);
  if (cache && cache.key === key) return cache.roles;
  const map = new Map<string, AgentRole>();
  for (const r of BUILTIN_ROLES) map.set(r.id, r);
  for (const dir of userRoleDirs()) {
    for (const r of readRoleDir(dir, 'user')) map.set(r.id, r);
  }
  const pdir = projectRoleDir(cwd);
  if (pdir) {
    for (const r of readRoleDir(pdir, 'project')) map.set(r.id, r);
  }
  const domainOrder = ['general', 'dev', 'marketing', 'research', 'content'];
  const roles = [...map.values()].sort((a, b) => {
    const da = domainOrder.indexOf(a.domain);
    const db = domainOrder.indexOf(b.domain);
    return (da < 0 ? 99 : da) - (db < 0 ? 99 : db) || a.id.localeCompare(b.id);
  });
  cache = { key, roles };
  return roles;
}

/**
 * 按角色 id / 名称 / 含角色关键词的职责文本查找角色。
 * 匹配顺序:id 精确 > 名称精确 > 词边界包含(如 "code-reviewer(重点看安全)")。
 */
export function getRole(roleText: string, cwd?: string): AgentRole | null {
  const raw = String(roleText ?? '').trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  const roles = listRoles(cwd);
  const byId = roles.find((r) => r.id === low);
  if (byId) return byId;
  const byName = roles.find((r) => r.name.toLowerCase() === low);
  if (byName) return byName;
  // 词边界包含:id 或 名称出现在 role 文本里(取最长命中,防止 'qa' 之类短 id 误伤)
  let best: AgentRole | null = null;
  for (const r of roles) {
    const hitId = new RegExp(`(^|[^a-z0-9])${r.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(low);
    const hitName = r.name.length >= 2 && low.includes(r.name.toLowerCase());
    if (hitId || hitName) {
      if (!best || r.id.length > best.id.length) best = r;
    }
  }
  return best;
}

/**
 * 角色目录文本(注入 spawn_team / dispatch_agent 工具描述或 system prompt)。
 * maxChars 控制长度;按领域分组列一行一个角色。
 */
export function roleCatalogText(cwd?: string, opts: { domain?: string; maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? 2400;
  const roles = listRoles(cwd).filter((r) => !opts.domain || r.domain === opts.domain);
  if (!roles.length) return '';
  const lines: string[] = [];
  let used = 0;
  for (const r of roles) {
    const line = `- [${r.domain}] ${r.id}（${r.name}）: ${r.description}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * 角色提示词片段:role 命中角色库时返回要追加到成员/子 agent system prompt 的角色设定与交付物要求。
 * 未命中(自定义职责文本)→ 返回空串,调用方保持原有行为(兼容)。
 */
export function rolePromptAddon(roleText: string, cwd?: string): string {
  const r = getRole(roleText, cwd);
  if (!r) return '';
  return `\n\n# 角色设定:${r.name}（${r.id}）\n${r.systemPrompt}\n\n# 交付物要求\n${r.deliverables}`;
}

/** 角色 id 列表(供模板/校验用)。 */
export function builtinRoleIds(): string[] {
  return BUILTIN_ROLES.map((r) => r.id);
}
