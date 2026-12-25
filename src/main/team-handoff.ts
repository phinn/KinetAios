// team-handoff — 跨阶段结构化交接(团队进化 5)。
// 此前阶段间只是把上一阶段回答原文拼接注入下一阶段(一大坨文本,成员分不清状态/交付物/黑板序号)。
// 现在统一输出结构化交接块:
//   ## 成员产出(角色 / 状态 done|failed / 正文截断)
//   ## 黑板交付物(带序号,下一阶段可直接 kinet_bb_read read [N] 取全文)
//   ## 交接约定(引用成员名/序号、不重复已完成工作、dev 改动由主 agent 合回)
// 同步 workflow_run(tools.ts)与后台 workflow-job 两个编排器共用,保证口径一致。

import { getBoard } from './blackboard';

export interface HandoffMember {
  name: string;
  role: string;
  status: 'done' | 'failed';
  answer?: string;
}

export interface StageHandoffArgs {
  teamId?: string;
  /** 刚完成的阶段名 */
  stageLabel: string;
  members: HandoffMember[];
  /** 下一阶段将接手的成员名(只用于提示语) */
  nextMembers?: string[];
  /** 单个成员回答最多保留字符数(默认 3000;超出截断并给出 kinet_bb_read 提示) */
  maxAnswerChars?: number;
}

const DEFAULT_MAX_ANSWER_CHARS = 3000;

/**
 * 构造「上一阶段结构化交接」块(markdown)。无成员时返回空串。
 */
export function buildStageHandoff(args: StageHandoffArgs): string {
  if (!args.members.length) return '';
  const maxChars = Math.max(200, Math.floor(args.maxAnswerChars ?? DEFAULT_MAX_ANSWER_CHARS));
  const lines: string[] = [];
  lines.push('---');
  lines.push(`# 上一阶段结构化交接: ${args.stageLabel}`);
  lines.push('');
  lines.push('## 成员产出');
  for (const m of args.members) {
    const roleText = m.role ? ` · 角色: ${m.role}` : '';
    const statusText = m.status === 'done' ? 'done' : 'failed(未产出)';
    lines.push(`### ${m.name}${roleText} · 状态: ${statusText}`);
    const body = (m.answer ?? '').trim();
    if (!body) {
      lines.push('(无回答:该成员本阶段未产出,必要时由你接手补齐或指出缺口)');
    } else if (body.length > maxChars) {
      lines.push(body.slice(0, maxChars));
      lines.push(`…(已截断,共 ${body.length} 字符;完整内容见共享黑板同作者条目,用 kinet_bb_read list 查序号后 read)`);
    } else {
      lines.push(body);
    }
    lines.push('');
  }

  // 黑板交付物清单(带真实序号,kinet_bb_read read [N] 直接用)
  const board = args.teamId ? getBoard(args.teamId) : undefined;
  if (board) {
    const notes = board.listNotes();
    const arts = notes.map((n, i) => ({ n, i })).filter((x) => x.n.kind === 'artifact');
    if (arts.length) {
      lines.push('## 黑板交付物(kinet_bb_read read [序号] 可取全文)');
      for (const { n, i } of arts.slice(-20)) {
        lines.push(`- [${i}] 📦 ${n.title} (by ${n.from})`);
      }
      lines.push('');
    }
  }

  lines.push('## 交接约定');
  if (args.nextMembers?.length) {
    lines.push(`- 接手成员: ${args.nextMembers.join(', ')}`);
  }
  lines.push('- 以上产出为只读参考;引用时请写明成员名 / 黑板序号 / 文件路径,不要重复已完成的工作');
  lines.push('- 发现缺口或矛盾:直接在汇报中明确指出,并给出你能补上的部分');
  return lines.join('\n');
}
