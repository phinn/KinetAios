// team-deliverables — 团队交付物统一收集(团队进化 4)。
// 交付物来源:黑板里的 artifact 条目(成员每次成功回答自动沉淀 `depositToBoard`,kind='artifact')。
// 编排结束(workflow_run / workflow-job)时统一收集并可落盘到:
//   <cwd>/.kinetaios/deliverables/team-<teamHash>/NN-<member>-<title>.md(frontmatter: from/title/ts + 正文)
// 每个文件不超过黑板单条上限(20000 字符),避免一次把整块黑板倒进仓库。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { getBoard } from './blackboard';

export interface TeamDeliverable {
  from: string;
  title: string;
  body: string;
  ts: number;
  /** 落盘后的绝对路径(仅 write=true 时填) */
  file?: string;
}

export interface CollectDeliverablesResult {
  teamId: string;
  items: TeamDeliverable[];
  /** 落盘目录(未落盘/失败 → null) */
  dir: string | null;
  written: string[];
}

/** 团队短 slug(目录名用):team-<sha1 前 8 位>。 */
export function teamDeliverableSlug(teamId: string): string {
  return `team-${crypto.createHash('sha1').update(String(teamId)).digest('hex').slice(0, 8)}`;
}

/** 交付物落盘目录:<cwd>/.kinetaios/deliverables/<slug>/。 */
export function deliverablesDir(cwd: string, teamId: string): string {
  return path.join(cwd, '.kinetaios', 'deliverables', teamDeliverableSlug(teamId));
}

function safeName(s: string): string {
  return String(s ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^\.+/, '')
    .replace(/-+/g, '-')
    .slice(0, 48);
}

function yamlStr(s: string): string {
  return JSON.stringify(String(s ?? ''));
}

/**
 * 收集团队交付物。write=true 且有 cwd → 写盘并回填 file 路径。
 * 幂等:同内容重复收集会覆盖同名文件(按序号稳定命名);无交付物 → items 空,不建目录。
 */
export function collectTeamDeliverables(teamId: string, opts: { cwd?: string; write?: boolean } = {}): CollectDeliverablesResult {
  const board = getBoard(teamId);
  const notes = board ? board.listNotes().filter((n) => n.kind === 'artifact') : [];
  const items: TeamDeliverable[] = notes.map((n) => ({ from: n.from, title: n.title, body: n.body, ts: n.ts }));
  const written: string[] = [];
  let dir: string | null = null;
  if (opts.write && opts.cwd && items.length) {
    const d = deliverablesDir(opts.cwd, teamId);
    try {
      fs.mkdirSync(d, { recursive: true });
      items.forEach((it, i) => {
        const safeFrom = safeName(it.from) || 'member';
        const safeTitle = safeName(it.title) || 'deliverable';
        const file = path.join(d, `${String(i + 1).padStart(2, '0')}-${safeFrom}-${safeTitle}.md`);
        const fm = `---\nfrom: ${yamlStr(it.from)}\ntitle: ${yamlStr(it.title)}\nts: ${new Date(it.ts).toISOString()}\n---\n\n`;
        fs.writeFileSync(file, `${fm}${it.body}\n`, 'utf8');
        it.file = file;
        written.push(file);
      });
      dir = d;
    } catch {
      dir = null;
    }
  }
  return { teamId, items, dir, written };
}

/** 交付物文本摘要(给 workflow 收尾/团队卡/team_deliverables 工具)。 */
export function formatDeliverablesSummary(res: CollectDeliverablesResult, opts: { maxItems?: number; cwd?: string } = {}): string {
  const maxItems = opts.maxItems ?? 12;
  if (!res.items.length) return '（无交付物：成员尚未产出结论类产物）';
  const lines: string[] = [];
  lines.push(`共 ${res.items.length} 件交付物` + (res.dir ? `，已落盘至 ${res.dir}（${res.written.length} 个文件）` : ''));
  res.items.slice(0, maxItems).forEach((it, i) => {
    const rel = it.file && opts.cwd ? path.relative(opts.cwd, it.file) : it.file;
    lines.push(`${String(i + 1).padStart(2, '0')}. [${it.from}] ${it.title}${rel ? ` → ${rel}` : ''}`);
  });
  if (res.items.length > maxItems) lines.push(`…另有 ${res.items.length - maxItems} 件未列出`);
  return lines.join('\n');
}
