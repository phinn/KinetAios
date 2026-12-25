// OPT-15: 技能发现边界 —— 扫描不再无上限读盘/囤正文。
// 钉五件事:①单文件 >256KB 跳过并计数 ②单根最多 400 条(其余丢弃并计数)
// ③符号链接越界(指向根外)跳过,根内链接仍可用 ④正文按需读(缓存不囤全文,改文件即生效)
// ⑤file 模式根(commands/agents)同样受限。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-skill-bounds-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

import {
  listSkills, loadSkillBody, readSkillSource, invalidateSkills, skillScanReport,
  MAX_SKILL_FILE_BYTES, MAX_SKILLS_PER_ROOT,
} from '../../src/main/skills';

const KS = path.join(tmpHome, '.kinetaios', 'skills');
const CMD = path.join(tmpHome, '.kinetaios', 'commands');

function writeSkill(base: string, slug: string, name: string, description: string, body: string): string {
  const dir = path.join(base, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`, 'utf8');
  return dir;
}

test('单文件超过 256KB 的技能被跳过(计入报告),正常大小的照常可见且正文按需可取', () => {
  assert.equal(MAX_SKILL_FILE_BYTES, 256 * 1024);
  writeSkill(KS, 'ok-small', 'bounds-ok', '正常技能', '# 正常正文');
  const bigDir = path.join(KS, 'too-big');
  fs.mkdirSync(bigDir, { recursive: true });
  // 仅 frontmatter 很小,但正文 300KB → 超限跳过
  fs.writeFileSync(
    path.join(bigDir, 'SKILL.md'),
    `---\nname: bounds-big\ndescription: 超大技能\n---\n${'x'.repeat(MAX_SKILL_FILE_BYTES + 44 * 1024)}\n`,
    'utf8',
  );
  invalidateSkills();
  const names = listSkills().map((s) => s.name);
  assert.ok(names.includes('bounds-ok'), '正常技能应在列表');
  assert.ok(!names.includes('bounds-big'), '超大技能不应出现在列表');
  const rep = skillScanReport();
  assert.ok(!!rep, '应留下扫描报告');
  assert.ok(rep!.skippedTooLarge >= 1, `应计入 skippedTooLarge:${rep!.skippedTooLarge}`);
  assert.ok(rep!.examples.some((x) => x.startsWith('too_large:') && x.includes('too-big')), `样例应指明超限文件:${JSON.stringify(rep!.examples)}`);
  // 正文按需读:列表只留元数据,loadSkillBody 现读磁盘
  assert.ok((loadSkillBody('bounds-ok') ?? '').includes('# 正常正文'));
  assert.equal(loadSkillBody('bounds-big'), null);
  assert.equal(readSkillSource('bounds-big'), null);
});

test('file 模式根(commands/*.md)同样受大小上限约束', () => {
  fs.mkdirSync(CMD, { recursive: true });
  fs.writeFileSync(path.join(CMD, 'small-cmd.md'), `---\nname: bounds-cmd\ndescription: 小命令\n---\n命令正文\n`, 'utf8');
  fs.writeFileSync(path.join(CMD, 'huge-cmd.md'), `---\nname: bounds-huge-cmd\ndescription: 巨命令\n---\n${'y'.repeat(MAX_SKILL_FILE_BYTES + 1024)}`, 'utf8');
  invalidateSkills();
  const items = listSkills();
  assert.ok(items.some((s) => s.name === 'bounds-cmd' && s.type === 'command'), '小命令应可见');
  assert.ok(!items.some((s) => s.name === 'bounds-huge-cmd'), '超大命令应被跳过');
  const rep = skillScanReport()!;
  assert.ok(rep.skippedTooLarge >= 2, `既有 skill-dir 也有 file 模式超限:${rep.skippedTooLarge}`);
});

test('每个根最多采纳 400 个条目,超出的丢弃并计数(按名称排序后确定性地取前 400)', () => {
  assert.equal(MAX_SKILLS_PER_ROOT, 400);
  const claudeRoot = path.join(tmpHome, '.claude', 'skills');
  fs.mkdirSync(claudeRoot, { recursive: true });
  const total = MAX_SKILLS_PER_ROOT + 5;
  for (let i = 0; i < total; i++) {
    const slug = `cap-${String(i).padStart(3, '0')}`;
    const dir = path.join(claudeRoot, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${slug}\n---\nbody ${slug}\n`, 'utf8');
  }
  invalidateSkills();
  const claudeSkills = listSkills().filter((s) => s.source === 'claude');
  assert.equal(claudeSkills.length, MAX_SKILLS_PER_ROOT, `claude 根只应采纳 ${MAX_SKILLS_PER_ROOT} 个`);
  const names = new Set(claudeSkills.map((s) => s.name));
  assert.ok(names.has('cap-000'), '排序靠前的应保留');
  assert.ok(names.has('cap-399'), '第 400 个应保留');
  assert.ok(!names.has('cap-400'), '第 401 个起应被丢弃');
  assert.ok(!names.has('cap-404'));
  const rep = skillScanReport()!;
  assert.equal(rep.skippedTooMany, 5);
  assert.ok(rep.examples.some((x) => x.startsWith('too_many:')), '报告样例应标出被截断的根');
});

test('符号链接越界跳过;根内互链仍可发现', () => {
  // 根外目录放一个"技能"
  const outside = path.join(tmpHome, 'outside-secret');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), `---\nname: bounds-escape\ndescription: 根外技能\n---\nsecret\n`, 'utf8');
  const evilLink = path.join(KS, 'evil-link');
  const insideSkill = writeSkill(KS, 'link-target', 'bounds-link-real', '根内目标', 'ok');
  const insideLink = path.join(KS, 'good-link');
  let symlinkOk = true;
  try {
    fs.symlinkSync(outside, evilLink, 'dir');
    fs.symlinkSync(insideSkill, insideLink, 'dir');
  } catch {
    symlinkOk = false; // 无权限建符号链接的环境(如某些 Windows CI)跳过
  }
  if (!symlinkOk) return;
  invalidateSkills();
  const names = listSkills().map((s) => s.name);
  assert.ok(!names.includes('bounds-escape'), '指向根外的符号链接不应被发现');
  assert.ok(names.includes('bounds-link-real'), '根内目标技能可见');
  assert.ok(names.includes('bounds-link-real') && (loadSkillBody('bounds-link-real') ?? '').includes('ok'));
  const rep = skillScanReport()!;
  assert.ok(rep.skippedSymlinkEscape >= 1, `应记 skippedSymlinkEscape:${rep.skippedSymlinkEscape}`);
  assert.ok(rep.examples.some((x) => x.startsWith('symlink_escape:') && x.includes('evil-link')));
});

test('正文按需读:扫描后改写 SKILL.md(父目录 mtime 不变)也能拿到新正文;readSkillSource 同样', () => {
  const dir = writeSkill(KS, 'lazy-body', 'bounds-lazy', '懒加载', 'V1 正文');
  invalidateSkills();
  assert.ok((loadSkillBody('bounds-lazy') ?? '').includes('V1 正文'));
  // 覆盖写 SKILL.md:根目录 mtime 不变 → 走缓存,但正文是现读的
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: bounds-lazy\ndescription: 懒加载\n---\nV2 正文\n`, 'utf8');
  assert.ok((loadSkillBody('bounds-lazy') ?? '').includes('V2 正文'), '正文应为磁盘最新内容');
  const src = readSkillSource('bounds-lazy');
  assert.ok(src && src.content.includes('V2 正文'));
  // 扫描报告结构自洽
  const rep = skillScanReport()!;
  assert.ok(rep.roots > 0 && rep.scanned >= 1 && rep.at > 0);
});

void run();
