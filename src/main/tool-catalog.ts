// P2-3: 按需工具检索 / 工具目录预算(借鉴 Codex world_state/tools_budget.rs + MCP deferred loading)。
// 现状:每次请求把 allTools()(60+ 内置)+ 插件 + 自定义 + MCP 工具全量 schema 交给模型,
// 工具描述本身就占可观 prompt(实测本仓库内置工具 schema 约 1.5 万 token,浏览器/桌面/团队类
// 低频工具占大头),且这些低频工具大部分任务根本用不到。
// 方案:
//   - 核心工具常驻(CORE_TOOL_NAMES:读写/搜索/shell/技能/codemode 等高频必需);
//   - 其余(浏览器/桌面/团队/记忆/IM/自动化/MCP/插件/自定义)收进目录,按组给出「组名 + 工具名」
//     摘要(tool_search 描述内,成本 ~几百 token 而不是上万);
//   - 新增 tool_search(关键词/分组 → 返回命中工具完整 schema 并临时启用)与 tool_help(单个工具完整
//     schema,扩展工具同时启用);
//   - 启用后的工具由 AgentLoop 在下一轮并入 curTools(defs 与 execute 都可见);
//   - 阈值:扩展工具 ≥ 6 个且估算 schema ≥ 2500 token 才启用懒加载(小工具集保持原样,行为不变);
//   - 提供 estimateToolTokens / planToolset().stats 便于量化「工具表 token 占比」。
//   - OPT-6(对标 codex #70114/#68728):tool_search 的结果 schema 也走 token 预算 —— 按排名装填,
//     装不下的命中「跳过但不占结果位」,继续尝试后面的候选;只有真正展开的工具才激活(按激活顺序追加,
//     不改变已有工具顺序,减少 prompt 前缀抖动)。
// 纯函数 + 纯 Node(无 electron),便于单测。

import type { Tool } from './tools';
import type { ToolCatalogPayload } from '../shared/types';

export type ToolGroup = 'search' | 'memory' | 'agents' | 'computer' | 'im' | 'automation' | 'media' | 'ext';

/** 核心工具:常驻暴露给模型(系统提示里点名要调用的工具必须在此,否则会出现"未知工具") */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'shell', 'wait_for', 'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'repo_map',
  'diagnostics', 'grep_tool_output', 'web_fetch', 'web_search', 'ask_user',
  'todo_write', 'intent', 'intent_done', 'load_skill', 'codemode',
]);

export const TOOL_GROUP_LABELS: Record<ToolGroup, string> = {
  search: '检索',
  memory: '记忆',
  agents: '多代理/工作流',
  computer: '桌面/浏览器自动化',
  im: 'IM 发送/审批',
  automation: '自动化/技能/账本',
  media: '媒体生成',
  ext: '扩展(MCP/插件/自定义)',
};

export function toolGroupOf(name: string): ToolGroup {
  const n = String(name ?? '');
  if (/^(browser_|mouse_|keyboard_|ax_|screenshot|verify_visual)/.test(n)) return 'computer';
  if (/^(team_|spawn_team|assemble_team|dispatch_agent|workflow_|remote_agent|job_|job_result)/.test(n)) return 'agents';
  if (/^(memory_|remember_|recall_|lesson_manage)/.test(n)) return 'memory';
  if (/^(wecom_|feishu_)/.test(n)) return 'im';
  if (/^(video_gen)/.test(n)) return 'media';
  if (/^(cron_|skill_check|trust_report|usage_stats|git_diff)/.test(n)) return 'automation';
  return 'ext';
}

// ── 设置页「工具」分组 + codemode 索引分组:比检索分组更细(把 ext 里的文档/硬件/调研拆出来)──
export type UiToolGroup =
  | 'core' | 'agents' | 'computer' | 'memory' | 'docs' | 'hardware'
  | 'research' | 'automation' | 'im' | 'media' | 'mcp' | 'ext';

export const UI_TOOL_GROUP_ORDER: readonly UiToolGroup[] = [
  'core', 'agents', 'computer', 'memory', 'docs', 'hardware',
  'research', 'automation', 'im', 'media', 'mcp', 'ext',
];

export const UI_TOOL_GROUP_LABELS: Record<UiToolGroup, string> = {
  core: '核心',
  agents: '多代理 / 团队 / 工作流',
  computer: '桌面 / 浏览器自动化',
  memory: '记忆',
  docs: '文档 / 表格 / 办公',
  hardware: '硬件 / 物联网 / 嵌入式',
  research: '调研 / 营销',
  automation: '自动化 / 技能 / 账本',
  im: 'IM 发送 / 审批',
  media: '媒体生成',
  mcp: 'MCP 工具',
  ext: '其它扩展(插件 / 自定义)',
};

/** 设置页/目录索引用的细分组(纯函数,按工具名前缀归类;核心集与 codemode 归 core)。 */
export function uiToolGroupOf(name: string): UiToolGroup {
  const n = String(name ?? '');
  if (n.startsWith('mcp__')) return 'mcp';
  if (CORE_TOOL_NAMES.has(n) || n === 'codemode') return 'core';
  if (/^(browser_|mouse_|keyboard_|ax_|screenshot|verify_visual)/.test(n)) return 'computer';
  if (/^(team_|spawn_team|assemble_team|dispatch_agent|workflow_|remote_agent|job_|job_result|board_list)/.test(n)) return 'agents';
  if (/^(memory_|remember_|recall_|lesson_manage)/.test(n)) return 'memory';
  if (/^(wecom_|feishu_)/.test(n)) return 'im';
  if (/^(video_gen)/.test(n)) return 'media';
  if (/^(cron_|skill_check|trust_report|usage_stats|git_diff)/.test(n)) return 'automation';
  if (/^(arduino_|serial_|modbus_|mqtt_|ble_|i2c_scan|gpio_|power_check|scope_diag|sigrok_|ota_|pio_|sensor_|lib_|nest_|vnc_)/.test(n)) return 'hardware';
  if (/^(weather_brief|airspace_check|flight_plan|compliance_check|market_search|hn_search|reddit_hot|seo_audit|funnel_calc|keyword_expand|appstore_lookup)/.test(n)) return 'research';
  if (/^(create_doc|read_doc|excel_|pdf_|create_pdf|ocr_image|word_com|markdown_to_html|convert_format|csv_|batch_text|batch_rename|outlook_)/.test(n)) return 'docs';
  return 'ext';
}

export interface ToolCatalogEntry {
  tool: Tool;
  group: ToolGroup;
}

export interface ToolCatalog {
  core: Tool[];
  extended: ToolCatalogEntry[];
  /** 组名 → 工具名列表(按原始顺序) */
  groups: Record<string, string[]>;
}

export function buildToolCatalog(tools: Tool[]): ToolCatalog {
  const core: Tool[] = [];
  const extended: ToolCatalogEntry[] = [];
  const groups: Record<string, string[]> = {};
  for (const t of tools) {
    if (CORE_TOOL_NAMES.has(t.name)) {
      core.push(t);
      continue;
    }
    const group = toolGroupOf(t.name);
    extended.push({ tool: t, group });
    (groups[group] ??= []).push(t.name);
  }
  return { core, extended, groups };
}

/** 估算一批工具的 schema token(与 AgentLoop 默认 token/char 系数 0.75 同口径)。 */
export function estimateToolTokens(tools: Tool[]): number {
  let chars = 0;
  for (const t of tools) {
    chars += JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length + 20;
  }
  return Math.floor(chars * 0.75);
}

/** 工具完整说明 + 参数 JSON Schema(供 tool_search / tool_help 返回)。 */
export function formatToolSchema(tool: Tool): string {
  const schema = JSON.stringify(tool.parameters ?? { type: 'object', properties: {} });
  return `### ${tool.name}\n${tool.description}\n参数(JSON Schema): ${schema}`;
}

export interface ToolSearchHit {
  tool: Tool;
  group: ToolGroup;
  score: number;
}

function fuzzyNameScore(query: string, name: string): number {
  // 子序列模糊:字符按序出现(如 "bshot" → "browser_screenshot")
  let pos = 0;
  let consecutive = 0;
  let score = 30;
  for (const ch of query) {
    let found = -1;
    for (let i = pos; i < name.length; i++) if (name[i] === ch) { found = i; break; }
    if (found < 0) return 0;
    if (found === pos) { consecutive++; score += 2; } else consecutive = 0;
    pos = found + 1;
  }
  return score;
}

/**
 * 设置页「工具」面板数据:按细分组列出全部工具(名称/描述/只读/token 估算/是否核心)。
 * 纯函数,main 侧 tool-list IPC 与单测共用。
 */
export function buildToolListPayload(tools: readonly Tool[]): ToolCatalogPayload {
  const seen = new Set<string>();
  const byGroup = new Map<string, ToolCatalogPayload['groups'][number]['tools']>();
  let totalTokens = 0;
  const unique: Tool[] = [];
  for (const t of tools) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    unique.push(t);
    const gid = uiToolGroupOf(t.name);
    const tokens = estimateToolTokens([t]);
    totalTokens += tokens;
    const item: ToolCatalogPayload['groups'][number]['tools'][number] = {
      name: t.name,
      description: String(t.description ?? ''),
      readOnly: t.readOnly === true,
      tokens,
      core: CORE_TOOL_NAMES.has(t.name) || t.name === 'codemode',
    };
    const arr = byGroup.get(gid);
    if (arr) arr.push(item); else byGroup.set(gid, [item]);
  }
  const groups = UI_TOOL_GROUP_ORDER
    .map((gid) => {
      const list = byGroup.get(gid) ?? [];
      return {
        id: gid,
        label: UI_TOOL_GROUP_LABELS[gid],
        count: list.length,
        tokens: list.reduce((n, t) => n + t.tokens, 0),
        tools: list,
      };
    })
    .filter((g) => g.tools.length > 0);
  return { total: unique.length, totalTokens, groups };
}

/**
 * 检索扩展工具:query 按空白拆 token,每个 token 都需命中(name / group / description / 组中文名,
 * 或 name 子序列);排序 = 名称精准 > 名称前缀 > 组名 > 名称包含 > 描述包含 > 模糊。
 * 支持直接传分组名(如 "browser" / "computer" / "记忆")列出整组。
 */
export function searchTools(query: string, catalog: ToolCatalog, opts?: { limit?: number }): ToolSearchHit[] {
  const limit = opts?.limit && opts.limit > 0 ? Math.min(20, Math.floor(opts.limit)) : 6;
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const hits: ToolSearchHit[] = [];
  for (const entry of catalog.extended) {
    const name = entry.tool.name.toLowerCase();
    const desc = entry.tool.description.toLowerCase();
    const group = entry.group;
    const groupLabel = (TOOL_GROUP_LABELS[group] ?? '').toLowerCase();
    let total = 0;
    let ok = true;
    for (const tk of tokens) {
      let s = 0;
      if (name === tk) s = 1000;
      else if (name.startsWith(tk)) s = 400;
      else if (name.includes(tk)) s = 220;
      else if (group === tk || groupLabel.includes(tk)) s = 160;
      else if (desc.includes(tk)) s = 80;
      else s = fuzzyNameScore(tk, name);
      if (!s) { ok = false; break; }
      total += s;
    }
    if (!ok) continue;
    // 同分时短描述/短名略优先,保证输出稳定
    total -= Math.min(20, Math.floor(name.length / 10));
    hits.push({ tool: entry.tool, group: entry.group, score: total });
  }
  hits.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return hits.slice(0, limit);
}

/** 组摘要行:供 tool_search 描述内嵌(catalog 预算:只给组名+工具名,成本几百 token)。 */
export function catalogSummaryLine(catalog: ToolCatalog): string {
  if (!catalog.extended.length) return '当前没有可检索的扩展工具。';
  const parts: string[] = [];
  for (const [group, names] of Object.entries(catalog.groups)) {
    if (!names.length) continue;
    parts.push(`${group}[${TOOL_GROUP_LABELS[group as ToolGroup] ?? group}](${names.length}): ${names.join(', ')}`);
  }
  return `可检索的扩展工具共 ${catalog.extended.length} 个(按组):\n- ${parts.join('\n- ')}`;
}

/** OPT-6: tool_search 单次返回的 schema token 总预算(按排名装填) */
export const TOOL_SEARCH_SCHEMA_BUDGET_TOKENS = 3000;

export interface PackedSearchResult {
  hits: ToolSearchHit[];
  /** 因 schema 预算装不下而跳过的命中数(不占结果位,不算激活) */
  skipped: number;
}

/**
 * OPT-6: 按排名装填 tool_search 结果 —— 逐个估算完整 schema 的 token,累加不超过预算;
 * 装不下的候选直接跳过且不占结果位(继续看后面的候选);排名第一的候选无论多大都保留
 * (总得能查到东西),只是它会独占预算。
 */
export function packSearchHits(
  hits: ToolSearchHit[],
  limit: number,
  budgetTokens = TOOL_SEARCH_SCHEMA_BUDGET_TOKENS,
): PackedSearchResult {
  const cap = Math.max(1, Math.floor(limit));
  const budget = Math.max(1, Math.floor(budgetTokens));
  const picked: ToolSearchHit[] = [];
  let used = 0;
  let skipped = 0;
  for (const h of hits) {
    if (picked.length >= cap) break;
    const cost = estimateToolTokens([h.tool]);
    if (picked.length > 0 && used + cost > budget) {
      skipped++;
      continue;
    }
    picked.push(h);
    used += cost;
  }
  return { hits: picked, skipped };
}

/** 构造 tool_search / tool_help 两个检索工具(闭包持有 catalog 与激活回调)。 */
export function createToolRetrievalTools(catalog: ToolCatalog, activate: (name: string) => void): Tool[] {
  const toolSearch: Tool = {
    name: 'tool_search',
    readOnly: true,
    description:
      '按关键词或分组检索扩展工具(MCP/插件/低频内置),返回命中工具的完整参数 schema 并临时启用 —— 下一步即可直接调用。'
      + '需要浏览器/桌面操作、团队协作、记忆管理、定时任务、截图、视频生成、扩展 MCP 等能力,而当前工具列表里没有对应工具时,先来这里搜。\n'
      + catalogSummaryLine(catalog),
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词、工具名或分组名(如 browser / screenshot / 记忆 / ext)' },
        limit: { type: 'number', description: '最多返回几个工具,默认 6' },
      },
      required: ['query'],
    },
    async run(args: Record<string, unknown>) {
      const q = String(args.query ?? '').trim();
      if (!q) return `请提供检索关键词。\n${catalogSummaryLine(catalog)}`;
      const limit = Number(args.limit) > 0 ? Math.min(20, Math.floor(Number(args.limit))) : 6;
      // OPT-6: 先多取候选(最多 20),再按排名 + schema token 预算装填 —— 防止排前面的巨型 schema
      // 把后面的好结果挤掉或一次灌爆上下文。
      const candidates = searchTools(q, catalog, { limit: Math.min(20, Math.max(limit * 3, limit)) });
      if (!candidates.length) {
        return `未找到与「${q}」匹配的扩展工具。\n${catalogSummaryLine(catalog)}`;
      }
      const { hits, skipped } = packSearchHits(candidates, limit);
      for (const h of hits) activate(h.tool.name);
      const usedTokens = estimateToolTokens(hits.map((h) => h.tool));
      let out = `已启用 ${hits.length} 个工具(下一步可直接调用;schema 约 ${usedTokens} tokens,预算 ${TOOL_SEARCH_SCHEMA_BUDGET_TOKENS}):\n\n${hits.map((h) => formatToolSchema(h.tool)).join('\n\n')}`;
      if (skipped > 0) {
        out += `\n\n另有 ${skipped} 个命中因 schema 预算未展开:可缩小关键词再搜,或用 tool_help(name) 单独查看。`;
      }
      return out;
    },
  };

  const toolHelp: Tool = {
    name: 'tool_help',
    readOnly: true,
    description: '查看指定工具的完整说明与参数 schema;若为扩展工具会同时启用它,下一步可直接调用。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '工具名(如 browser_navigate / wecom_send_file)' } },
      required: ['name'],
    },
    async run(args: Record<string, unknown>) {
      const n = String(args.name ?? '').trim();
      if (!n) return '请提供工具名(tool_help(name))。';
      const core = catalog.core.find((t) => t.name === n);
      if (core) return formatToolSchema(core);
      const ext = catalog.extended.find((e) => e.tool.name === n);
      if (ext) {
        activate(ext.tool.name);
        return `${formatToolSchema(ext.tool)}\n\n已启用,下一步可直接调用。`;
      }
      const all = [...catalog.core.map((t) => t.name), ...catalog.extended.map((e) => e.tool.name)];
      const lower = n.toLowerCase();
      const sugg = all
        .filter((x) => x.toLowerCase().includes(lower) || lower.includes(x.toLowerCase()) || fuzzyNameScore(lower, x.toLowerCase()) > 0)
        .slice(0, 6);
      return `未找到工具「${n}」。${sugg.length ? ` 相近: ${sugg.join(', ')}` : ` 可用: ${all.join(', ')}`}\n提示:用 tool_search(关键词) 检索扩展工具。`;
    },
  };
  return [toolSearch, toolHelp];
}

// ── 懒加载计划(AgentLoop 每 turn 构建一次)──
// 阈值:扩展工具 ≥ 6 个且其 schema 估算 ≥ 2500 token 才启用(小工具集,如子 agent 只读集,保持原样)。
export const LAZY_TOOL_MIN_EXTENDED = 6;
export const LAZY_TOOL_MIN_EXTENDED_TOKENS = 2500;

export interface ToolsetStats {
  coreCount: number;
  extendedCount: number;
  coreTokens: number;
  extendedTokens: number;
  totalTokens: number;
  exposedTokens: number; // 实际暴露给模型的工具 schema 估算(懒加载时 ≈ core + tool_search/help + 已激活)
}

export interface ToolsetPlan {
  lazy: boolean;
  /** 初始暴露给模型的工具(懒加载 = core + tool_search + tool_help;否则 = 原全量) */
  tools: Tool[];
  /** 被 tool_search / tool_help 激活的扩展工具(每轮并入 curTools) */
  dynamicTools: () => Tool[];
  catalog: ToolCatalog;
  stats: ToolsetStats;
}

export function planToolset(tools: Tool[], opts?: { lazy?: boolean }): ToolsetPlan {
  const catalog = buildToolCatalog(tools);
  const extendedTools = catalog.extended.map((e) => e.tool);
  const coreTokens = estimateToolTokens(catalog.core);
  const extendedTokens = estimateToolTokens(extendedTools);
  const totalTokens = estimateToolTokens(tools);
  const baseStats = {
    coreCount: catalog.core.length,
    extendedCount: catalog.extended.length,
    coreTokens,
    extendedTokens,
    totalTokens,
  };
  const wantLazy =
    opts?.lazy !== false &&
    catalog.extended.length >= LAZY_TOOL_MIN_EXTENDED &&
    extendedTokens >= LAZY_TOOL_MIN_EXTENDED_TOKENS;
  if (!wantLazy) {
    return {
      lazy: false,
      tools,
      dynamicTools: () => [],
      catalog,
      stats: { ...baseStats, exposedTokens: totalTokens },
    };
  }
  const activated = new Map<string, Tool>();
  const byName = new Map(catalog.extended.map((e) => [e.tool.name, e.tool]));
  const activate = (name: string): void => {
    if (activated.has(name)) return;
    const t = byName.get(name);
    if (t) activated.set(name, t);
  };
  const retrieval = createToolRetrievalTools(catalog, activate);
  const exposed = [...catalog.core, ...retrieval];
  return {
    lazy: true,
    tools: exposed,
    dynamicTools: () => Array.from(activated.values()),
    catalog,
    stats: { ...baseStats, exposedTokens: estimateToolTokens(exposed) },
  };
}

/**
 * 合并动态激活的工具(按 name 去重,保持已有顺序)。
 * OPT-6: 只追加、不重排 —— 已激活工具顺序稳定(与 #68728 一致的「顺序不变则声明可复用」),
 * 工具声明每轮只在新增激活时才变化,不会因合并而抖动。
 */
export function mergeDynamicTools(base: Tool[], extra: Tool[]): Tool[] {
  if (!extra.length) return base;
  const have = new Set(base.map((t) => t.name));
  const add = extra.filter((t) => !have.has(t.name));
  return add.length ? [...base, ...add] : base;
}
