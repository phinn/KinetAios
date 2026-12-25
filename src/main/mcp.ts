// MCP (Model Context Protocol) 客户端:扫描配置 → stdio / SSE 连接 → 工具发现 → 接入 Direct 引擎。
// 让 Direct 引擎能用上系统里配置的 MCP 服务(Claude Code / Codex Desktop / Codex TOML),像内置工具一样调用。
// 支持 stdio(本地子进程)和 SSE/HTTP(远程 MCP server,包括另一台机器上的 KinetAios)两种 transport。
// OPT-12: 补齐两块原 TODO —— ① 项目级 .mcp.json(按 cwd 发现、内容 hash 信任后才连,换 cwd/重扫按需重连)
// ② MCP resources/prompts(能力声明后才暴露 mcp_resources / mcp_prompts 工具,模型可列出并读取)。
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { app } from 'electron';
import type { Tool } from './tools';
import { getBrand } from './brand';

type McpSource = 'app' | 'claude' | 'codex' | 'desktop' | 'remote' | 'project';
type McpServerConfig = {
  name: string;
  source: McpSource;
  command: string;       // stdio: 可执行文件路径;SSE: 远程 URL(http://host:port/mcp)
  args: string[];
  env: Record<string, string>;
  // SSE transport 专用:
  type?: 'stdio' | 'sse';     // 'sse' = 远程 HTTP/SSE server;省略 = stdio
  token?: string;             // SSE: Authorization Bearer token
  projectRoot?: string;       // 项目级(.mcp.json)来源根目录
};

// MARK: 配置扫描

function readJson(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null; // 缺失 / 损坏 → 跳过该来源
  }
}

// 从一个 mcpServers map({ name: {type?, command/url, args, env?, token?} })提取 server。
// 支持两种 transport:type='sse' → SSE(远程);省略或 'stdio' → stdio(本地子进程)。
function fromMap(map: Record<string, any> | undefined, source: McpSource): McpServerConfig[] {
  const out: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(map || {})) {
    const type = raw?.type === 'sse' ? 'sse' : 'stdio';
    if (type === 'sse') {
      // SSE: command 字段存 URL(http://host:port/mcp);token 存鉴权 Bearer。
      const url = raw?.url || raw?.command;
      if (!url) continue;
      out.push({ name, source, type: 'sse', command: url, args: [], env: {}, token: raw?.token || '' });
    } else {
      if (!raw?.command) continue;
      out.push({ name, source, type: 'stdio', command: raw.command, args: Array.isArray(raw.args) ? raw.args.map(String) : [], env: raw.env || {} });
    }
  }
  return out;
}

// ~/.codex/config.toml 的最小 TOML 解析(只取 [mcp_servers.*])。无 TOML 库 —— 只解析需要的形状:
// [mcp_servers.NAME] / command= / args=[] / [mcp_servers.NAME.env] 下的 key="val"。
function fromCodexToml(file: string): McpServerConfig[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const servers: McpServerConfig[] = [];
  let cur: { name: string; command: string; args: string[]; env: Record<string, string> } | null = null;
  let mode: 'root' | 'env' = 'root';
  const flush = (): void => {
    if (cur && cur.command) servers.push({ name: cur.name, source: 'codex', command: cur.command, args: cur.args, env: cur.env });
    cur = null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let m = line.match(/^\[mcp_servers\.([^\].]+)\.env\]$/);
    if (m) {
      mode = 'env';
      continue;
    }
    m = line.match(/^\[mcp_servers\.([^\].]+)\]$/);
    if (m) {
      flush();
      cur = { name: m[1], command: '', args: [], env: {} };
      mode = 'root';
      continue;
    }
    if (line.startsWith('[')) {
      flush();
      mode = 'root';
      continue;
    } // 其它表头 → 退出当前 server
    const kv = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kv || !cur) continue;
    const [, k, v] = kv;
    if (mode === 'env') cur.env[k] = parseTomlStr(v);
    else if (k === 'command') cur.command = parseTomlStr(v);
    else if (k === 'args') {
      try {
        cur.args = (JSON.parse(v.replace(/'/g, '"')) as unknown[]).map(String);
      } catch {
        /* 留空数组 */
      }
    }
  }
  flush();
  return servers;
}

function parseTomlStr(v: string): string {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

// 扫描所有 MCP 配置来源,合并 + 同名去重(claude > desktop > codex)。
export function discoverServers(): McpServerConfig[] {
  const home = os.homedir();
  const out: McpServerConfig[] = [];
  const cj = readJson(path.join(home, '.claude.json'));
  if (cj?.mcpServers) out.push(...fromMap(cj.mcpServers, 'claude'));
  const desk =
    process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
      : path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  out.push(...fromMap(readJson(desk)?.mcpServers, 'desktop'));
  out.push(...fromCodexToml(path.join(home, '.codex', 'config.toml')));
  const seen = new Set<string>();
  return out.filter((s) => s.command && !seen.has(s.name) && seen.add(s.name));
}

// MARK: 项目级 .mcp.json(OPT-12)

export const PROJECT_MCP_FILE = '.mcp.json';

// 从 cwd 向上找 .mcp.json(最多 6 层;找到第一个即项目根)。找不到返回 null。
export function projectMcpRoot(cwd: string): string | null {
  let dir: string;
  try {
    dir = path.resolve(String(cwd || ''));
  } catch {
    return null;
  }
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.statSync(path.join(dir, PROJECT_MCP_FILE)).isFile()) return dir;
    } catch {
      /* 本层没有,继续往上 */
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

export function projectMcpFile(root: string): string {
  return path.join(root, PROJECT_MCP_FILE);
}

// 信任记录:与 hooks 项目信任同款(file 内容 sha256 记在 userData/mcp-trust.json,
// 文件一改即失效;项目自带的 .mcp.json 可拉起任意子进程 → 未信任绝不连接)。
let mcpTrustFileOverride: string | null = null;
export function setMcpFiles(opts: { trustFile?: string | null }): void {
  if (opts.trustFile !== undefined) mcpTrustFileOverride = opts.trustFile;
}
function mcpTrustFile(): string {
  return mcpTrustFileOverride ?? path.join(app.getPath('userData'), 'mcp-trust.json');
}
function mcpTrustMap(): Record<string, string> {
  try {
    const o = JSON.parse(fs.readFileSync(mcpTrustFile(), 'utf8')) as unknown;
    return o && typeof o === 'object' ? (o as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function mcpContentHash(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}
function mcpRootKey(root: string): string {
  try {
    return fs.realpathSync(path.resolve(root));
  } catch {
    return path.resolve(root);
  }
}

export interface ProjectMcpStatus {
  exists: boolean;
  trusted: boolean;
  count: number;
  file: string;
  root: string | null;
  servers: string[];
}

function parseProjectServers(root: string): McpServerConfig[] {
  const j = readJson(projectMcpFile(root));
  if (!j || typeof j !== 'object') return [];
  return fromMap((j as Record<string, unknown>).mcpServers as Record<string, unknown> | undefined, 'project').map((c) => ({ ...c, projectRoot: root }));
}

/** 项目级 .mcp.json 状态(按 cwd 向上找;hash 与信任记录一致才算已信任) */
export function projectMcpStatus(cwd: string): ProjectMcpStatus {
  const root = projectMcpRoot(cwd);
  if (!root) return { exists: false, trusted: false, count: 0, file: '', root: null, servers: [] };
  const file = projectMcpFile(root);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { exists: false, trusted: false, count: 0, file, root, servers: [] };
  }
  const servers = parseProjectServers(root);
  return {
    exists: true,
    trusted: mcpTrustMap()[mcpRootKey(root)] === mcpContentHash(raw),
    count: servers.length,
    file,
    root,
    servers: servers.map((c) => c.name),
  };
}

/** 用户确认信任当前项目 .mcp.json 内容(文件一改即失效,需重新确认) */
export function trustProjectMcp(cwd: string): boolean {
  const root = projectMcpRoot(cwd);
  if (!root) return false;
  let raw: string;
  try {
    raw = fs.readFileSync(projectMcpFile(root), 'utf8');
  } catch {
    return false;
  }
  try {
    const map = mcpTrustMap();
    map[mcpRootKey(root)] = mcpContentHash(raw);
    fs.mkdirSync(path.dirname(mcpTrustFile()), { recursive: true });
    fs.writeFileSync(mcpTrustFile(), JSON.stringify(map, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function untrustProjectMcp(cwd: string): void {
  const root = projectMcpRoot(cwd);
  if (!root) return;
  try {
    const map = mcpTrustMap();
    delete map[mcpRootKey(root)];
    fs.mkdirSync(path.dirname(mcpTrustFile()), { recursive: true });
    fs.writeFileSync(mcpTrustFile(), JSON.stringify(map, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

/** 某 cwd 下已信任的项目级 server(未信任/不存在 → 空数组) */
export function discoverProjectServers(cwd: string): McpServerConfig[] {
  const st = projectMcpStatus(cwd);
  if (!st.exists || !st.trusted || !st.root) return [];
  return parseProjectServers(st.root);
}

// MARK: resources / prompts 结果格式化(纯函数,便于单测)

export function formatResourceContents(res: any): string {
  const items = Array.isArray(res?.contents) ? res.contents : [];
  if (!items.length) return '(资源为空)';
  return items
    .map((c: any) => {
      if (typeof c?.text === 'string') return c.text;
      if (typeof c?.blob === 'string') return `[二进制资源 ${c?.mimeType ?? 'application/octet-stream'} · base64 ${c.blob.length} 字符]`;
      return JSON.stringify(c);
    })
    .join('\n\n');
}

export function formatPromptResult(res: any): string {
  const msgs = Array.isArray(res?.messages) ? res.messages : [];
  const body = msgs
    .map((m: any) => {
      const role = String(m?.role ?? 'user');
      const c = m?.content;
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.map((p: any) => (p?.type === 'text' ? p.text : p?.type === 'image' ? '[图片]' : JSON.stringify(p))).join('\n')
          : c && typeof c === 'object'
            ? (c.type === 'text' ? c.text : JSON.stringify(c))
            : '';
      return `[${role}]\n${text}`;
    })
    .join('\n\n');
  const desc = typeof res?.description === 'string' && res.description.trim() ? `${res.description.trim()}\n\n` : '';
  return desc + (body || '(提示词为空)');
}

// MARK: SSE/HTTP 客户端(连接远程 MCP server —— 如另一台机器上的 KinetAios MCP Server)
// MCP Streamable HTTP transport:POST JSON-RPC 到 server endpoint,响应是单条 JSON 或 SSE 流。

type McpTool = { name: string; description?: string; inputSchema?: any };

class SseClient {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  alive = true;
  readonly tools: McpTool[] = [];
  // OPT-12: initialize 握手返回的 capabilities → 只有声明了 resources/prompts 才暴露对应元工具
  readonly caps = { resources: false, prompts: false };
  readonly ready: Promise<void>;
  private initialized = false;

  constructor(readonly cfg: McpServerConfig) {
    this.ready = this.connect();
  }

  private get url(): URL {
    return new URL(this.cfg.command); // command 字段存完整 URL
  }

  private getHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.cfg.token) h.Authorization = `Bearer ${this.cfg.token}`;
    return h;
  }

  // 发一条 JSON-RPC 请求,解析响应(支持纯 JSON 和 SSE 两种返回格式)。
  private request(method: string, params: unknown, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const opts = {
        method: 'POST',
        hostname: this.url.hostname,
        port: this.url.port || (this.url.protocol === 'https:' ? '443' : '80'),
        path: this.url.pathname + this.url.search,
        headers: { ...this.getHeaders(), 'Content-Length': Buffer.byteLength(body) },
      };
      const lib = this.url.protocol === 'https:' ? https : http;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`SSE MCP ${method} 超时(${timeoutMs}ms)`));
      }, timeoutMs);

      const req = lib.request(opts, (resp) => {
        if (resp.statusCode && resp.statusCode >= 400) {
          clearTimeout(timer);
          let errBody = '';
          resp.on('data', (d) => (errBody += d));
          resp.on('end', () => reject(new Error(`HTTP ${resp.statusCode}: ${errBody.slice(0, 500)}`)));
          return;
        }
        const ct = resp.headers['content-type'] ?? '';
        let raw = '';
        resp.on('data', (d) => (raw += d));
        resp.on('end', () => {
          clearTimeout(timer);
          try {
            if (ct.includes('text/event-stream')) {
              // SSE: 从 data: 行提取 JSON
              for (const line of raw.split('\n')) {
                const m = line.match(/^data:\s*(.+)/);
                if (m) {
                  const obj = JSON.parse(m[1]);
                  if (obj.error) reject(new Error(obj.error.message ?? 'MCP error'));
                  else resolve(obj.result);
                  return;
                }
              }
              reject(new Error('SSE 响应无 data 行'));
            } else {
              // 纯 JSON
              const obj = JSON.parse(raw);
              if (obj.error) reject(new Error(obj.error.message ?? 'MCP error'));
              else resolve(obj.result);
            }
          } catch (e) {
            reject(new Error(`SSE MCP 响应解析失败: ${(e as Error).message}`));
          }
        });
      });
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`SSE MCP 连接失败: ${e.message}`));
      });
      req.write(body);
      req.end();
    });
  }

  private async connect(): Promise<void> {
    try {
      const init = await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: getBrand().productName, version: '0.1.0' },
      }, 15_000);
      this.caps.resources = !!init?.capabilities?.resources;
      this.caps.prompts = !!init?.capabilities?.prompts;
      // notifications/initialized 是 notification(无 id),用 fire-and-forget POST。
      this.initialized = true;
      const res = await this.request('tools/list', {}, 15_000);
      this.tools.length = 0;
      this.tools.push(...(res?.tools ?? []));
    } catch (e) {
      console.error(`[mcp/${this.cfg.name}] SSE 连接失败:`, (e as Error)?.message);
      this.alive = false;
      // 启动自动重连定时器 —— 否则远程节点启动时离线就永久死亡,只在 call() 时才尝试恢复。
      this.scheduleAutoReconnect();
    }
  }

  /** 自动重连:远程节点离线时每 30s 尝试恢复(同 StdioClient 的 handleExit 重连逻辑)。 */
  private reconnectTimer: NodeJS.Timeout | null = null;
  private scheduleAutoReconnect(): void {
    if (this.reconnectTimer) return; // 已在重连中
    this.reconnectTimer = setInterval(async () => {
      if (this.alive) {
        if (this.reconnectTimer) { clearInterval(this.reconnectTimer); this.reconnectTimer = null; }
        return;
      }
      if (!this.reconnecting) {
        await this.reconnect();
      }
    }, 30_000);
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    // 如果已标记失效,先尝试重连(不重连就直接放弃会导致永久死亡)。
    if (!this.alive) {
      if (!this.reconnecting) await this.reconnect();
      if (!this.alive) return `MCP server 不可用(重连失败): ${this.cfg.name}`;
    }
    try {
      // run_agent 可能跑数分钟 → 超时放到 10 分钟。
      const timeout = name === 'run_agent' ? 10 * 60 * 1000 : 120_000;
      const res = await this.request('tools/call', { name, arguments: args }, timeout);
      const text = (res?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : JSON.stringify(c))).join('\n').trim();
      return res?.isError ? `MCP 工具报错: ${text}` : text || '(无输出)';
    } catch (e) {
      // 不永久死亡 —— 尝试重连一次,如果连上了就还能用。
      const msg = (e as Error).message;
      console.warn(`[mcp/${this.cfg.name}] call ${name} 失败,尝试重连: ${msg}`);
      this.alive = false;
      // 后台重连(不阻塞当前调用返回错误文本)。
      void this.reconnect();
      return `MCP 远程调用失败: ${msg}`;
    }
  }

  // OPT-12: resources / prompts(能力由 initialize 握手声明,未声明时 registry 不会暴露调用入口)
  async listResources(): Promise<any[]> {
    const res = await this.request('resources/list', {}, 15_000);
    return Array.isArray(res?.resources) ? res.resources : [];
  }
  async readResource(uri: string): Promise<string> {
    return formatResourceContents(await this.request('resources/read', { uri }, 60_000));
  }
  async listPrompts(): Promise<any[]> {
    const res = await this.request('prompts/list', {}, 15_000);
    return Array.isArray(res?.prompts) ? res.prompts : [];
  }
  async getPrompt(name: string, args: Record<string, string>): Promise<string> {
    return formatPromptResult(await this.request('prompts/get', { name, arguments: args }, 60_000));
  }

  /** 后台重连:重新 initialize + tools/list,成功后恢复 alive。 */
  private reconnecting = false;
  private async reconnect(): Promise<void> {
    if (this.reconnecting) return;
    this.reconnecting = true;
    try {
      const init = await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: getBrand().productName, version: '0.1.0' },
      }, 10_000);
      this.caps.resources = !!init?.capabilities?.resources;
      this.caps.prompts = !!init?.capabilities?.prompts;
      const res = await this.request('tools/list', {}, 10_000);
      this.tools.length = 0;
      this.tools.push(...(res?.tools ?? []));
      this.alive = true;
      // 重连成功 → 停掉自动重连定时器
      if (this.reconnectTimer) { clearInterval(this.reconnectTimer); this.reconnectTimer = null; }
      console.log(`[mcp/${this.cfg.name}] 重连成功,${this.tools.length} 个工具可用`);
    } catch {
      console.warn(`[mcp/${this.cfg.name}] 重连失败,将在下次调用时重试`);
      // 保持 alive=false,下次 call 直接返回错误,但 reconnect 会在 dispose 前持续尝试。
    } finally {
      this.reconnecting = false;
    }
  }

  dispose(): void {
    this.alive = false;
    if (this.reconnectTimer) { clearInterval(this.reconnectTimer); this.reconnectTimer = null; }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP 连接关闭'));
    }
    this.pending.clear();
  }
}

// MARK: stdio JSON-RPC 客户端(MCP 消息以换行分隔的一条条 JSON)

class StdioClient {
  private child: ChildProcess | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private buf = '';
  private everConnected = false; // initialize 成功过(exit 才值得重连)
  private reconnectCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  readonly tools: McpTool[] = [];
  readonly caps = { resources: false, prompts: false }; // OPT-12: 来自 initialize 握手
  readonly ready: Promise<void>;
  alive = true; // false = 进程已死且放弃重连(directTools / snapshot 跳过)

  constructor(readonly cfg: McpServerConfig) {
    this.ready = this.start();
  }

  private start(): Promise<void> {
    return new Promise<void>((resolveReady) => {
      const opts: SpawnOptions = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...this.cfg.env } };
      try {
        this.child = spawn(this.cfg.command, this.cfg.args, opts);
      } catch {
        this.alive = false; // spawn 同步抛 → 连不上,不重连
        resolveReady();
        return;
      }
      this.child.stdout?.on('data', (d) => this.onData(d));
      this.child.stderr?.on('data', (d) => console.error(`[mcp/${this.cfg.name}]`, d.toString().trimEnd()));
      this.child.on('error', () => this.handleExit());
      this.child.on('exit', () => this.handleExit());
      this.initialize().then(
        () => {
          this.everConnected = true; // 连上过 → 之后意外退出值得重连
          this.reconnectCount = 0;
          this.alive = true; // 重连成功,恢复工具暴露
          resolveReady();
        },
        (e) => {
          console.error(`[mcp/${this.cfg.name}] 连接失败:`, (e as Error)?.message);
          this.alive = false; // initialize 失败 → 配置/握手问题,不重连
          this.dispose();
          resolveReady();
        },
      );
    });
  }

  // 进程退出:曾连上过就延迟重连(最多 5 次),否则放弃。
  private handleExit(): void {
    this.failAll();
    this.child = null;
    if (this.everConnected && this.alive && this.reconnectCount < 5) {
      this.reconnectCount++;
      this.alive = false; // 重连期间不暴露失效工具(start 成功后会设回 true)
      console.log(`[mcp/${this.cfg.name}] 进程退出,3s 后重连(${this.reconnectCount}/5)…`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        void this.start();
      }, 3000);
    } else {
      this.alive = false;
    }
  }

  private onData(d: Buffer | string): void {
    this.buf += d.toString();
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '').trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let obj: Record<string, any>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // 半行 / 非 JSON → 丢
      }
      if (obj.id != null && this.pending.has(obj.id)) {
        const p = this.pending.get(obj.id)!;
        this.pending.delete(obj.id);
        if (obj.error) p.reject(new Error(obj.error?.message ?? 'MCP error'));
        else p.resolve(obj.result);
      }
      // 无 id 的 notification / server→client 请求一律忽略(Direct 不需要)
    }
  }

  private send(method: string, params: unknown, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin?.writable) return reject(new Error('MCP stdin 不可写'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private async initialize(): Promise<void> {
    const init = await this.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: getBrand().productName, version: '0.1.0' } }, 15_000);
    this.caps.resources = !!init?.capabilities?.resources;
    this.caps.prompts = !!init?.capabilities?.prompts;
    this.notify('notifications/initialized', {});
    const res = await this.send('tools/list', {}, 15_000);
    this.tools.length = 0; // 重连时先清,避免旧工具残留/重复
    this.tools.push(...(res?.tools ?? []));
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.send('tools/call', { name, arguments: args }, 60_000);
    const text = (res?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : JSON.stringify(c))).join('\n').trim();
    return res?.isError ? `MCP 工具报错: ${text}` : text || '(无输出)';
  }

  // OPT-12: resources / prompts
  async listResources(): Promise<any[]> {
    const res = await this.send('resources/list', {}, 15_000);
    return Array.isArray(res?.resources) ? res.resources : [];
  }
  async readResource(uri: string): Promise<string> {
    return formatResourceContents(await this.send('resources/read', { uri }, 60_000));
  }
  async listPrompts(): Promise<any[]> {
    const res = await this.send('prompts/list', {}, 15_000);
    return Array.isArray(res?.prompts) ? res.prompts : [];
  }
  async getPrompt(name: string, args: Record<string, string>): Promise<string> {
    return formatPromptResult(await this.send('prompts/get', { name, arguments: args }, 60_000));
  }

  private failAll(): void {
    for (const p of this.pending.values()) p.reject(new Error('MCP 连接断开'));
    this.pending.clear();
  }

  dispose(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.alive = false;
    this.failAll();
    try {
      this.child?.kill();
    } catch {
      /* 已退出 */
    }
    this.child = null;
  }
}

// MARK: 统一客户端接口(stdio + SSE 都实现这套)

interface McpClient {
  readonly cfg: McpServerConfig;
  readonly tools: McpTool[];
  readonly caps: { resources: boolean; prompts: boolean };
  readonly ready: Promise<void>;
  alive: boolean;
  call(name: string, args: Record<string, unknown>): Promise<string>;
  listResources(): Promise<any[]>;
  readResource(uri: string): Promise<string>;
  listPrompts(): Promise<any[]>;
  getPrompt(name: string, args: Record<string, string>): Promise<string>;
  dispose(): void;
}

// MARK: 注册表 —— 发现 + 渐进连接 + 聚合工具 + 生命周期

class McpRegistry {
  private clients: McpClient[] = [];
  private connecting: Promise<void> | null = null;
  // 额外的远程 server 配置(来自 settings.remoteMcpServers,运行时可动态增减)。
  private extraConfigs: McpServerConfig[] = [];
  // 用户禁用的 server 名(settings.disabledMcpServers):连接保留,仅在工具收集/快照时过滤,
  // 重新启用零成本(不用重连)。Enabled-state set: servers stay connected, filtered at collection.
  private disabled = new Set<string>();
  // 应用自有 server 配置(settings.mcpServers,面板内增删)—— 一等公民,同名优先于外部扫描。
  private appConfigs: McpServerConfig[] = [];
  // 是否扫描外部配置(claude/desktop/codex,settings.mcpExternalScan,默认开)。
  private externalScan = true;
  // OPT-12: 项目级 .mcp.json 连接(按当前会话 cwd 懒连接;与全局 clients 分开存,换项目即断开重连)
  private projectClients: McpClient[] = [];
  private projectRoot: string | null = null;
  private projectConnecting: Promise<void> | null = null;

  private allClients(): McpClient[] {
    return [...this.clients, ...this.projectClients];
  }

  private disposeProjectClients(): void {
    for (const c of this.projectClients) {
      try { c.dispose(); } catch { /* ignore */ }
    }
    this.projectClients = [];
    this.projectConnecting = null;
    this.projectRoot = null;
  }

  /**
   * OPT-12: 按 cwd 连接项目级 .mcp.json(向上找项目根;未信任/不存在 → 不连任何东西)。
   * 项目根变化时断开旧项目连接(不泄漏子进程);同名 server 以全局配置优先,冲突则改名 `<name>-proj`。
   */
  ensureProjectServers(cwd: string): Promise<void> {
    const root = cwd ? projectMcpRoot(cwd) : null;
    if (root !== this.projectRoot) {
      this.disposeProjectClients();
      this.projectRoot = root;
    }
    if (!root) return Promise.resolve();
    if (this.projectConnecting) return this.projectConnecting;
    this.projectConnecting = (async () => {
      const cfgs = discoverProjectServers(root);
      if (!cfgs.length) return;
      const used = new Set(this.clients.map((c) => c.cfg.name));
      const named = cfgs
        .filter((c) => c.command)
        .map((c) => {
          let n = c.name;
          if (used.has(n)) n = `${n}-proj`;
          used.add(n);
          return { ...c, name: n };
        });
      await Promise.allSettled(
        named.map(async (cfg) => {
          const c: McpClient = cfg.type === 'sse' ? new SseClient(cfg) : new StdioClient(cfg);
          await c.ready;
          if (c.alive) {
            this.projectClients.push(c);
            console.log(`[mcp] 已连 project/${cfg.name}: ${c.tools.length} 个工具`);
          } else {
            try { c.dispose(); } catch { /* ignore */ }
          }
        }),
      );
    })();
    return this.projectConnecting;
  }

  setDisabled(names: string[]): void {
    this.disabled = new Set(names);
  }

  // 应用自有 server 列表(设置面板增删的),同名时优先级高于外部扫描结果。
  setAppServers(list: Array<{ name: string; type?: string; command: string; args?: string[]; env?: Record<string, string>; token?: string }>): void {
    this.appConfigs = (list ?? [])
      .filter((s) => s?.name?.trim() && s?.command?.trim())
      .map((s) => ({
        name: s.name.trim(),
        source: 'app' as McpSource,
        type: s.type === 'sse' ? ('sse' as const) : ('stdio' as const),
        command: s.command.trim(),
        args: Array.isArray(s.args) ? s.args.map(String) : [],
        env: s.env ?? {},
        token: s.token ?? '',
      }));
  }

  setExternalScan(on: boolean): void {
    this.externalScan = on;
  }

  // 用户配置变化(mcpServers / mcpExternalScan)→ 重建发现型连接(remote 节点不动)。
  async applyUserConfig(list: Parameters<McpRegistry['setAppServers']>[0], extScan: boolean): Promise<void> {
    this.setAppServers(list);
    this.setExternalScan(extScan);
    await this.rescan();
  }

  // 设置/更新远程 SSE server 列表(从 settings.remoteMcpServers 加载)。每次调用会重建连接。
  setRemoteServers(servers: Array<{ name: string; url: string; token?: string }>): void {
    // 先 dispose 旧的 remote client
    this.clients = this.clients.filter((c) => {
      if (c.cfg.source === 'remote') {
        c.dispose();
        return false;
      }
      return true;
    });
    this.extraConfigs = servers
      .filter((s) => s.url)
      .map((s) => ({ name: s.name, source: 'remote' as McpSource, type: 'sse' as const, command: s.url, args: [], env: {}, token: s.token || '' }));
    // 触发重连
    this.connecting = null;
    void this.connectAll(true);
  }

  // 后台连接所有 server,每连好一个就加入(失败静默跳过)。幂等;forceRemote=true 跳过 stdio 只连 remote。
  connectAll(forceRemote = false): Promise<void> {
    if (this.connecting && !forceRemote) return this.connecting;
    this.connecting = (async () => {
      const configs = forceRemote ? this.extraConfigs : this.mergeDiscovered();
      const made: McpClient[] = configs.map((cfg) => {
        if (cfg.type === 'sse') return new SseClient(cfg);
        return new StdioClient(cfg);
      });
      await Promise.allSettled(
        made.map(async (c) => {
          await c.ready;
          // 连上就加入(alive=true 且完成握手);即使工具列表为空也保留,UI 展示为"在线、0 工具"。
          if (c.alive) {
            this.clients.push(c);
            console.log(`[mcp] 已连 ${c.cfg.source}/${c.cfg.name}: ${c.tools.length} 个工具`);
          }
        }),
      );
    })();
    return this.connecting;
  }

  // 所有已连 server 的工具,转成 Direct 的 Tool[](带 mcp__server__tool 前缀防撞名)。
  // waitMs > 0 时最多等这么久让连接完成,再返回当前已就绪的(首轮能尽快用上)。
  async directTools(waitMs = 0, cwd?: string): Promise<Tool[]> {
    // OPT-12: 有 cwd 时按需连接项目级 .mcp.json(未信任不连;换项目自动断旧连新)
    if (cwd) {
      const p = this.ensureProjectServers(cwd);
      if (waitMs > 0) await Promise.race([p, new Promise((r) => setTimeout(r, waitMs))]).catch(() => {});
    }
    if (waitMs > 0 && this.connecting) {
      await Promise.race([this.connecting, new Promise((r) => setTimeout(r, waitMs))]).catch(() => {});
    }
    const out: Tool[] = [];
    const clients = this.allClients();
    for (const c of clients) {
      if (!c.alive) continue; // 失效(进程死且放弃重连)→ 不暴露工具
      if (this.disabled.has(c.cfg.name)) continue; // 用户禁用 → 不进模型工具集(连接保留,随时可开)
      for (const t of c.tools) {
        out.push({
          name: `mcp__${c.cfg.name}__${t.name}`,
          description: `[MCP:${c.cfg.source}/${c.cfg.name}] ${t.description ?? ''}`,
          parameters: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
          run: (args) => c.call(t.name, args),
        });
      }
    }
    // OPT-12: resources / prompts 能力工具 —— 只要有存活且声明了能力的 server 才暴露
    const usable = clients.filter((c) => c.alive && !this.disabled.has(c.cfg.name));
    if (usable.some((c) => c.caps.resources)) out.push(mcpResourcesTool);
    if (usable.some((c) => c.caps.prompts)) out.push(mcpPromptsTool);
    return out;
  }

  // OPT-12: 列出/读取 MCP resources(跨 server;可限定 server)
  async listResources(server = ''): Promise<string> {
    let cs = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name) && c.caps.resources);
    if (server) {
      cs = cs.filter((c) => c.cfg.name === server);
      if (!cs.length) {
        const known = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name)).map((c) => c.cfg.name);
        return `没有名为「${server}」且支持 resources 的 MCP server。已连:${known.join(', ') || '(无)'}`;
      }
    }
    if (!cs.length) return '当前已连接的 MCP server 都没有声明 resources 能力。';
    const out: string[] = [];
    for (const c of cs) {
      try {
        const list = await c.listResources();
        const lines = list.slice(0, 100).map((r: any) => {
          const nm = r?.name ? ` — ${r.name}` : '';
          const desc = r?.description ? `: ${String(r.description).slice(0, 160)}` : '';
          const mt = r?.mimeType ? ` [${r.mimeType}]` : '';
          return `- ${String(r?.uri ?? '(无 uri)')}${nm}${desc}${mt}`;
        });
        out.push(`## ${c.cfg.name}\n${lines.length ? lines.join('\n') : '(无资源)'}`);
      } catch (e) {
        out.push(`## ${c.cfg.name}\n列出失败: ${(e as Error).message}`);
      }
    }
    return out.join('\n\n');
  }

  async readResource(uri: string, server = ''): Promise<string> {
    let cs = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name) && c.caps.resources);
    if (server) cs = cs.filter((c) => c.cfg.name === server);
    if (!cs.length) return server ? `没有名为「${server}」且支持 resources 的 MCP server。` : '当前已连接的 MCP server 都没有声明 resources 能力。';
    let lastErr = '';
    for (const c of cs) {
      try {
        const text = await c.readResource(uri);
        return `[资源 ${uri} · ${c.cfg.name}]\n${text}`;
      } catch (e) {
        lastErr = (e as Error).message;
      }
    }
    return `读取资源失败: ${lastErr || '无 server 可读该资源'}`;
  }

  // OPT-12: 列出/取用 MCP prompts(提示模板;可限定 server)
  async listPrompts(server = ''): Promise<string> {
    let cs = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name) && c.caps.prompts);
    if (server) {
      cs = cs.filter((c) => c.cfg.name === server);
      if (!cs.length) {
        const known = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name)).map((c) => c.cfg.name);
        return `没有名为「${server}」且支持 prompts 的 MCP server。已连:${known.join(', ') || '(无)'}`;
      }
    }
    if (!cs.length) return '当前已连接的 MCP server 都没有声明 prompts 能力。';
    const out: string[] = [];
    for (const c of cs) {
      try {
        const list = await c.listPrompts();
        const lines = list.slice(0, 100).map((p: any) => {
          const args = Array.isArray(p?.arguments)
            ? ` (参数: ${p.arguments.map((a: any) => `${a?.name}${a?.required === false ? '?' : ''}`).join(', ')})`
            : '';
          const desc = p?.description ? ` — ${String(p.description).slice(0, 160)}` : '';
          return `- ${String(p?.name ?? '')}${args}${desc}`;
        });
        out.push(`## ${c.cfg.name}\n${lines.length ? lines.join('\n') : '(无提示模板)'}`);
      } catch (e) {
        out.push(`## ${c.cfg.name}\n列出失败: ${(e as Error).message}`);
      }
    }
    return out.join('\n\n');
  }

  async getPrompt(name: string, args: Record<string, string>, server = ''): Promise<string> {
    let cs = this.allClients().filter((c) => c.alive && !this.disabled.has(c.cfg.name) && c.caps.prompts);
    if (server) cs = cs.filter((c) => c.cfg.name === server);
    if (!cs.length) return server ? `没有名为「${server}」且支持 prompts 的 MCP server。` : '当前已连接的 MCP server 都没有声明 prompts 能力。';
    let lastErr = '';
    for (const c of cs) {
      try {
        const text = await c.getPrompt(name, args);
        return `[提示模板 ${name} · ${c.cfg.name}]\n${text}`;
      } catch (e) {
        lastErr = (e as Error).message;
      }
    }
    return `获取提示模板失败: ${lastErr || '无 server 提供该模板'}`;
  }

  // 给 UI 列出已连服务 + 工具名(mcp 按钮弹菜单用 —— 可见性+启停管理)。source 保留 'remote'/'project' 标识来源。
  snapshot(): Array<{ source: string; name: string; tools: string[]; enabled: boolean }> {
    return this.allClients()
      .filter((c) => c.alive)
      .map((c) => ({ source: c.cfg.source, name: c.cfg.name, tools: c.tools.map((t) => t.name), enabled: !this.disabled.has(c.cfg.name) }));
  }

  // 重新扫描:断开所有「发现型」server(claude/desktop/codex)并重连,remote 节点不动。
  // 用于 MCP 管理面板「重新扫描」按钮(改了 ~/.claude.json 后不用重启应用)。
  async rescan(): Promise<void> {
    // OPT-12: 项目级连接一并重建(信任状态/`.mcp.json` 改动后重新扫描即生效)
    this.disposeProjectClients();
    this.clients = this.clients.filter((c) => {
      if (c.cfg.source !== 'remote') {
        c.dispose();
        return false;
      }
      return true;
    });
    this.connecting = null;
    await this.connectAll();
  }

  // 合并发现结果:应用自有(settings.mcpServers)优先 → 外部扫描(claude/desktop/codex,可关)同名让位。
  private mergeDiscovered(): McpServerConfig[] {
    const external = this.externalScan ? discoverServers() : [];
    const seen = new Set<string>();
    return [...this.appConfigs, ...external]
      .filter((s) => !seen.has(s.name) && seen.add(s.name))
      .concat(this.extraConfigs); // remote 节点独立命名空间,保持追加
  }

  // 给 Town UI 用的远程节点信息(等连接完成后返回最新状态) / Remote node info for Town UI
  async remoteSnapshot(waitMs = 3000): Promise<Array<{ name: string; online: boolean; toolCount: number }>> {
    // 等连接完成(最多 waitMs 毫秒) / Wait for connection to finish (max waitMs)
    if (this.connecting) {
      await Promise.race([this.connecting, new Promise((r) => setTimeout(r, waitMs))]).catch(() => {});
    }
    return this.clients
      .filter((c) => c.cfg.source === 'remote')
      .map((c) => ({ name: c.cfg.name, online: c.alive, toolCount: c.tools.length }));
  }

  // 在指定远程节点上调用 run_agent / Call run_agent on a named remote node
  async callRemote(serverName: string, tool: string, args: Record<string, unknown>): Promise<string> {
    const client = this.clients.find((c) => c.cfg.source === 'remote' && c.cfg.name === serverName);
    if (!client) throw new Error(`远程节点「${serverName}」未连接`);
    if (!client.alive) throw new Error(`远程节点「${serverName}」已断开`);
    return client.call(tool, args);
  }

  dispose(): void {
    this.clients.forEach((c) => c.dispose());
    this.clients = [];
    this.disposeProjectClients();
  }
}

export const mcp = new McpRegistry();

// MARK: OPT-12 resources / prompts 元工具(仅在对应能力被某个存活 server 声明时由 directTools 暴露)

const mcpResourcesTool: Tool = {
  name: 'mcp_resources',
  description:
    'MCP 资源(resources):不带 uri → 列出已连 MCP server 暴露的资源(uri / 名称 / 描述 / mime);带 uri(可加 server)→ 读取该资源文本内容。只读。',
  parameters: {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'MCP server 名(工具名前缀 mcp__<server>__ 里的 server;省略 = 所有支持 resources 的 server)' },
      uri: { type: 'string', description: '资源 URI(留空 = 只列出)' },
    },
  },
  readOnly: true,
  async run(args) {
    const server = typeof args.server === 'string' ? args.server.trim() : '';
    const uri = typeof args.uri === 'string' ? args.uri.trim() : '';
    if (uri) return mcp.readResource(uri, server);
    return mcp.listResources(server);
  },
};

const mcpPromptsTool: Tool = {
  name: 'mcp_prompts',
  description:
    'MCP 提示模板(prompts):不带 name → 列出已连 MCP server 暴露的提示模板及参数;带 name(可加 server + arguments)→ 渲染该模板的完整提示文本。只读。',
  parameters: {
    type: 'object',
    properties: {
      server: { type: 'string', description: 'MCP server 名(省略 = 所有支持 prompts 的 server)' },
      name: { type: 'string', description: '提示模板名(留空 = 只列出)' },
      arguments: { type: 'object', description: '模板参数键值(均为字符串);仅取用模板时有效' },
    },
  },
  readOnly: true,
  async run(args) {
    const server = typeof args.server === 'string' ? args.server.trim() : '';
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (name) {
      const raw = args.arguments && typeof args.arguments === 'object' ? (args.arguments as Record<string, unknown>) : {};
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) clean[k] = String(v ?? '');
      return mcp.getPrompt(name, clean, server);
    }
    return mcp.listPrompts(server);
  },
};
