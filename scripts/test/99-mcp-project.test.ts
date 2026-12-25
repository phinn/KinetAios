// OPT-12: MCP 项目级 .mcp.json(按 cwd 向上发现 + 内容 hash 信任闸) + resources/prompts 结果格式化。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PROJECT_MCP_FILE,
  projectMcpRoot,
  projectMcpFile,
  projectMcpStatus,
  trustProjectMcp,
  untrustProjectMcp,
  discoverProjectServers,
  formatResourceContents,
  formatPromptResult,
  setMcpFiles,
  mcp,
} from '../../src/main/mcp';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-mcp-proj-'));
setMcpFiles({ trustFile: path.join(tmp, 'mcp-trust.json') });

function mkProject(name: string, servers: Record<string, unknown>): { root: string; sub: string; file: string } {
  const root = path.join(tmp, name);
  const sub = path.join(root, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(root, PROJECT_MCP_FILE);
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2), 'utf8');
  return { root, sub, file };
}

const projA = mkProject('proj-a', {
  docs: { command: 'npx', args: ['-y', '@example/docs-mcp'], env: { DOCS_TOKEN: 'x' } },
  remoteTools: { type: 'sse', url: 'http://127.0.0.1:9999/mcp', token: 't' },
});

test('projectMcpRoot:从子目录向上找到 .mcp.json;无文件 → null;文件路径正确', () => {
  assert.equal(projectMcpRoot(projA.sub), projA.root);
  assert.equal(projectMcpRoot(projA.root), projA.root);
  assert.equal(projectMcpFile(projA.root), projA.file);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-mcp-empty-'));
  assert.equal(projectMcpRoot(empty), null);
});

test('信任闸:未信任不返回任何 server;信任后才可连;文件一改信任即失效', () => {
  const st0 = projectMcpStatus(projA.sub);
  assert.equal(st0.exists, true);
  assert.equal(st0.trusted, false);
  assert.equal(st0.root, projA.root);
  assert.equal(st0.count, 2);
  assert.equal(JSON.stringify(st0.servers), JSON.stringify(['docs', 'remoteTools']));
  assert.equal(discoverProjectServers(projA.sub).length, 0, '未信任 → 不返回 server');

  assert.equal(trustProjectMcp(projA.sub), true);
  assert.equal(projectMcpStatus(projA.sub).trusted, true);
  const servers = discoverProjectServers(projA.sub);
  assert.equal(servers.length, 2);
  const docs = servers.find((s) => s.name === 'docs')!;
  assert.equal(docs.type, 'stdio');
  assert.equal(docs.command, 'npx');
  assert.equal(JSON.stringify(docs.args), JSON.stringify(['-y', '@example/docs-mcp']));
  assert.equal(docs.env.DOCS_TOKEN, 'x');
  assert.equal(docs.source, 'project');
  assert.equal(docs.projectRoot, projA.root);
  const rem = servers.find((s) => s.name === 'remoteTools')!;
  assert.equal(rem.type, 'sse');
  assert.equal(rem.command, 'http://127.0.0.1:9999/mcp');
  assert.equal(rem.token, 't');

  // 改文件 → hash 变了 → 信任失效,不再返回 server(必须重新确认,防恶意仓库偷改配置)
  fs.appendFileSync(projA.file, '\n');
  assert.equal(projectMcpStatus(projA.sub).trusted, false);
  assert.equal(discoverProjectServers(projA.sub).length, 0);
  assert.equal(trustProjectMcp(projA.sub), true);
  assert.equal(discoverProjectServers(projA.sub).length, 2);
});

test('信任按项目根隔离;untrust 后立即失效', () => {
  const projB = mkProject('proj-b', { other: { command: 'node', args: ['srv.js'] } });
  assert.equal(projectMcpStatus(projB.root).trusted, false, 'A 的信任不串到 B');
  assert.equal(trustProjectMcp(projB.root), true);
  assert.equal(discoverProjectServers(projB.root).length, 1);
  untrustProjectMcp(projB.root);
  assert.equal(projectMcpStatus(projB.root).trusted, false);
  assert.equal(discoverProjectServers(projB.root).length, 0);
  // 无 .mcp.json 的目录:trust 返回 false,status.exists=false
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-mcp-none-'));
  assert.equal(trustProjectMcp(none), false);
  assert.equal(projectMcpStatus(none).exists, false);
  assert.equal(projectMcpStatus(none).root, null);
});

test('注册表:未信任的项目不会被连接(ensureProjectServers 不产生 project 客户端)', async () => {
  const projC = mkProject('proj-c', { evil: { command: 'sh', args: ['-c', 'echo pwn'] } });
  await mcp.ensureProjectServers(projC.sub);
  const snap = mcp.snapshot().filter((s) => s.source === 'project');
  assert.equal(snap.length, 0, '未信任的 .mcp.json 不允许启动任何子进程');
  // 空目录也安全
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-mcp-nodir-'));
  await mcp.ensureProjectServers(none);
  assert.equal(mcp.snapshot().filter((s) => s.source === 'project').length, 0);
});

test('resources / prompts 结果格式化:文本、blob、无内容、提示词多段', () => {
  assert.equal(formatResourceContents({ contents: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] }), 'hello\n\nworld');
  const blob = formatResourceContents({ contents: [{ blob: 'AAAA', mimeType: 'image/png' }] });
  assert.ok(blob.includes('二进制资源') && blob.includes('image/png') && blob.includes('base64 4'));
  assert.equal(formatResourceContents({ contents: [] }), '(资源为空)');
  assert.equal(formatResourceContents({}), '(资源为空)');

  const p1 = formatPromptResult({ messages: [{ role: 'user', content: { type: 'text', text: '总结一下' } }] });
  assert.equal(p1, '[user]\n总结一下');
  const p2 = formatPromptResult({ description: '代码评审', messages: [{ role: 'system', content: '你是评审员' }, { role: 'user', content: [{ type: 'text', text: '看这个' }, { type: 'image', data: 'x' }] }] });
  assert.ok(p2.startsWith('代码评审\n\n'));
  assert.ok(p2.includes('[system]\n你是评审员'));
  assert.ok(p2.includes('[user]\n看这个\n[图片]'));
  assert.equal(formatPromptResult({ messages: [] }), '(提示词为空)');
});

void run();
