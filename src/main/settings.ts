// Runtime config, persisted to a JSON file in userData. Port of Swift AppSettings.
import path from 'node:path';
import fs from 'node:fs';
import { app, safeStorage } from 'electron';
import type { AppSettings, ConfigSnapshot, EmbedSnapshot, EngineKind, BalanceSnapshot } from '../shared/types';
import { detectProvider } from '../shared/providerEndpoints';

// Defaults match the macOS app: GLM 智谱 openai-compatible endpoint.
const DEFAULTS: AppSettings = {
  apiKey: '',
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  model: 'glm-5.2',
  apiProtocol: 'openai',
  reasoning: 'none',
  approval: 'always',
  sandbox: 'workspaceWrite',
  planMode: false,
  // Guardian 审查(P0-1):default shadow = 只记录不改行为;semiAuto 才自动放行低风险高置信项。
  guardianMode: 'shadow',
  guardianModel: '', // 空 = 走 summarize 路由(settings.modelRouting.summarize / KINET_MODEL_SUMMARIZE / 默认模型)
  defaultEngine: 'direct' as EngineKind,
  subAgentModel: '',  // 子 agent 默认模型(空 = 跟随主 agent)
  priceInPerMTok: 0.07, // GLM ¥0.5/1M in ≈ $0.07
  priceOutPerMTok: 0.21, // GLM ¥1.5/1M out ≈ $0.21
  presetId: 'glm',
  lang: 'zh-CN',
  theme: 'tahoe', // 默认液态玻璃( Tahoe );曾为 'dark',新装首启即呈现玻璃质感
  townStyle: 'classic', // 小镇视图风格:classic 经典等距小屋 / minecraft 我的世界方块风
  fontScale: 100, // 全局字号缩放 100/112/125/150(%),默认 100。设置在"外观"页。
  appIcon: 'k',   // 应用图标: 'default'(原版) | 'bluepurple'(纯渐变) | 'k'(渐变+K) | 'd1'(D1蓝紫渐变)
  // 模型配置档:用户在设置页保存的多套完整 LLM 配置。空数组 = 只有全局默认。
  modelProfiles: [],
  activeProfileId: null,
  // Embedding 接口默认值:留空 = 跟随主接口,model 默认 embedding-3(GLM 智谱)。
  embedBaseURL: '',
  embedApiKey: '',
  embedModel: 'embedding-3',
  budget: { enabled: false, perSessionLimit: 0, dailyLimit: 0 },
  // P1-1:OTLP 导出默认关闭;开启后每轮结束把 span 推到 endpoint,失败落盘 spool 续传。
  otlp: { enabled: false, endpoint: '', authHeader: '', sampleRate: 1 },
  maxTurns: 0,             // Direct 引擎单轮最大 ReAct 循环数(默认 0 = 无限)
  ollamaParallel: 1,       // Ollama 同模型最大在途请求数(默认 1=串行;对齐服务端 OLLAMA_NUM_PARALLEL 可放开并发)
  ollamaNumCtx: 32768,     // Ollama 每请求 num_ctx(KV cache = slot×num_ctx;调高并发时可能需调低,如 16384)
  computerUseBackground: false, // Computer Use 后台模式:鼠标/键盘走 PostMessage 后台投递,不动真实光标/焦点(仅 Windows;默认关 = 原前台方式)
  closeBehavior: 'minimize', // 窗口关闭行为:quit 退出 / minimize 最小化到任务栏 / tray 最小化到托盘
  // 多机协作:默认关闭 MCP Server;端口 18109;token 空 = 不鉴权(仅局域网内信任环境用)。
  localMcpServer: { enabled: false, port: 18109, token: '' },
  // 手机伴侣:默认关闭;端口 18110;token 空 = 启动时自动生成随机 token(UI 与 server 都强制非空)。
  webRemote: { enabled: false, port: 18110, token: '' },
  // 远程 MCP server 列表默认为空(用户在设置里添加其它机器)。
  remoteMcpServers: [],
  disabledPlugins: [], // 被禁用的插件 name 列表(空 = 全部启用)
  pluginSettings: {},  // v3.1: 插件引擎设置用户值 { pluginName: { key: value } }
  memorySync: { remote: '', branch: 'main', autoSyncMinutes: 0 }, // 记忆 Git 仓库同步:remote 空 = 未启用
  splash: { kind: 'default', showMs: 1600 }, // 启动动画:默认星云款;none=关闭
  petEnabled: false, // 桌面宠物:默认关;开 → 右下角透明置顶小窗,头/眼跟随鼠标
  voiceAutoSend: false,
  autoLoadSkills: false, // 自动加载 Skills 默认关(用户显式打开才注入目录 + 注册 load_skill 工具)
  lazyToolLoading: true, // P2-3: 按需工具检索默认开(核心常驻 + 扩展工具经 tool_search 启用;关 = 全量直接暴露)
  disabledTools: [], // 工具开关:被关闭的工具名列表(空 = 全部开启;设置页「工具」分组开关维护)
  compactMeta: false, // 紧凑模式默认关:hover 才显示 turn 元信息行(耗时/token/费用),默认常驻
  convPeekTip: false, // 频道速览 tooltip 默认关:悬停弹浮层嫌挡的可手动开
  v3DeepBackground: true, // V3 deep 任务默认转后台 Job(会话立即解锁;关 → 同步阻塞旧行为)
  notifyOnDone: false, // 任务完成通知默认关闭(开启后最小化/失焦时发系统通知+任务栏闪烁)
  hifiContextBudget: 200000, // 高保真模式上下文预算(默认 200K token,适配 GLM-5.2 的 1M 窗口)
  v2ModelWindow: 1_000_000,  // V2 引擎:模型上下文窗口大小(默认 1M = GLM-5.2;GLM-4.6 = 128000)
  v2BudgetRatio: 0.08,       // V2 引擎:预算占窗口比例(8% → 1M 窗口 = 80K trim/compact 预算)
  persona: '', // 替身画像:分析历史对话生成的用户风格描述(空 = 未生成)
  distillAutoEnabled: true, // P0-2 技能自沉淀:turn 成功后自动蒸馏 skill(默认开,可关)
  privacyGateEnabled: false, // 隐私闸:默认关。开启后 read_file/shell 出网前过敏感检测+confirm
  foldHysteresisEnabled: true, // V1 滞后折叠:开 = 一次折到目标线后冻结边界(省重读);关 = 旧「每步推一条」行为
  codemodeNudgeEnabled: true, // codemode 主动引导:开 = 提示词数量阈值 + 轮内探查 3 次后注入引导;关 = 旧行为
  skillAutoArchiveEnabled: true, // 蒸馏技能自动归档:开 = 失效技能移进 distilled/.archive/(不删,可恢复)
  // Goal 监工模式默认值:Supervisor 默认关(旧自检模式),failover 链空 = 不接力。
  goalSupervisorEnabled: false,
  goalSupervisorModel: '', // 空 = 跟随会话当前模型
  goalProfileChain: [],
  goalMaxIterations: 20,
  goalMaxHours: 0,
  goalMaxCostUSD: 0,
  goalFailover5hEnabled: true,  // 5h 窗口用满提前接力:默认开
  goalFailover5hPct: 100,       // 阈值:窗口用量百分比达到即切(100 = 用满才切)
  // 实时语音助手配置:默认关闭,AppID/Token 留空(wsUrl 预填火山引擎官方地址)。
  voiceChat: {
    appId: '',
    accessToken: '',
    wsUrl: 'wss://openspeech.bytedance.com/api/v3/realtime/dialogue',
    voiceType: 'zh_female_vv_jupiter_bigtts',
    enable: false,
  },
  minimaxApiKey: '', // MiniMax 文生视频 API Key(留空 = 未配置)
  asr: { baseURL: '', apiKey: '', model: 'whisper-1' }, // 语音转写独立配置(空 = 跟随主 provider)
  searchEngine: 'bing', // web_search 默认引擎(可切 sogou/google/duckduckgo,失败自动回退)
  jinaReaderFallback: true, // web_fetch 的 Jina Reader 第三方抓取回退,默认开;隐私敏感可关(见 types.ts 注释)
  // 企业微信智能机器人:默认关闭,botId/secret 留空。
  wecomBot: {
    enabled: false,
    botId: '',
    secret: '',
    defaultCwd: '',
    engine: 'direct' as EngineKind,
    model: '',
    subAgentModel: '',
    streamReply: true,
  },
  // 企业微信 OA 服务端 API(审批数据):corpid/secret 留空 = 未配置,工具报配置指引。
  wecomOA: {
    corpid: '',
    corpsecret: '',
  },
  // 飞书机器人:默认关闭,appId/appSecret 留空。
  feishuBot: {
    enabled: false,
    appId: '',
    appSecret: '',
    defaultCwd: '',
    engine: 'direct' as EngineKind,
    model: '',
    subAgentModel: '',
    streamReply: true,
  },
};

let cache: AppSettings | null = null;

function file(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

// ── @enc: 加密封装(P0 安全统一)──
// 此前只有主 apiKey/embedApiKey/minimax/voiceChat 加密,modelProfiles[].apiKey、
// wecomBot.secret、wecomOA.corpsecret、feishuBot.appSecret、localMcpServer.token 全明文。
// 现在所有凭据走同一对 enc/dec。safeStorage 不可用(极少数环境)时回退明文(向后兼容)。
const ENC_PREFIX = '@enc:';
export function encStr(v: string): string {
  if (!v || v.startsWith(ENC_PREFIX) || !safeStorage.isEncryptionAvailable()) return v;
  return ENC_PREFIX + safeStorage.encryptString(v).toString('base64');
}
export function decStr(v: string): string {
  if (typeof v !== 'string' || !v.startsWith(ENC_PREFIX) || !safeStorage.isEncryptionAvailable()) return v;
  try { return safeStorage.decryptString(Buffer.from(v.slice(ENC_PREFIX.length), 'base64')); } catch { return v; }
}
// 旧明文凭据按原样用(向后兼容),不入库再加密。

export function getSettings(): AppSettings {
  if (cache) return cache;
  try {
    const s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(), 'utf8')) } as AppSettings;
    // 全部凭据字段统一解密进内存(旧明文自动兼容)
    s.apiKey = decStr(s.apiKey);
    s.embedApiKey = decStr(s.embedApiKey);
    s.minimaxApiKey = decStr(s.minimaxApiKey);
    if (s.asr) s.asr = { ...s.asr, apiKey: decStr(s.asr.apiKey) };
    if (s.voiceChat) {
      s.voiceChat = { ...s.voiceChat, accessToken: decStr(s.voiceChat.accessToken) };
    }
    // 模型配置档:apiKey / balanceApiKey 逐档解密(P0:此前明文落盘)
    if (Array.isArray(s.modelProfiles)) {
      s.modelProfiles = s.modelProfiles.map((p) => ({ ...p, apiKey: decStr(p.apiKey), balanceApiKey: decStr(p.balanceApiKey ?? '') }));
    }
    // 机器人凭据 + MCP token
    if (s.wecomBot) s.wecomBot = { ...s.wecomBot, secret: decStr(s.wecomBot.secret) };
    if (s.wecomOA) s.wecomOA = { ...s.wecomOA, corpsecret: decStr(s.wecomOA.corpsecret) };
    if (s.feishuBot) s.feishuBot = { ...s.feishuBot, appSecret: decStr(s.feishuBot.appSecret) };
    if (s.localMcpServer) s.localMcpServer = { ...s.localMcpServer, token: decStr(s.localMcpServer.token) };
    if (s.webRemote) s.webRemote = { ...s.webRemote, token: decStr(s.webRemote.token) };
    // 登录门禁:自动解锁令牌解密进内存
    if (s.auth) s.auth = { ...s.auth, unlockTokenEnc: decStr(s.auth.unlockTokenEnc) };
    cache = s;
  } catch {
    cache = { ...DEFAULTS };
  }
  // 烟囱/自动化通道:环境变量覆盖 maxTurns,让离线测试能走到「用户天花板耗尽」路径。
  // 必须放 try/catch 之后:纯 node 下 electron.app.getPath throw → catch 用 DEFAULTS,
  // 覆盖写 try 里会被跳过(实测坑)。只影响显式设了该变量的进程,产品行为零影响。
  // (ponytail: 若烟囱场景增多,升级为通用 overrides map)
  const smokeMax = process.env.KINET_SMOKE_MAXTURNS;
  if (smokeMax != null && smokeMax !== '') cache.maxTurns = parseInt(smokeMax, 10) || 0;
  return cache;
}

export function saveSettings(s: AppSettings): void {
  cache = { ...s };
  // 全部凭据用系统密钥加密(mac Keychain / Win DPAPI / Linux libsecret)再落盘,不再明文。
  // safeStorage 不可用(极少数环境)时回退明文。
  const toWrite: AppSettings = { ...s };
  toWrite.apiKey = encStr(s.apiKey);
  toWrite.embedApiKey = encStr(s.embedApiKey);
  toWrite.minimaxApiKey = encStr(s.minimaxApiKey);
  if (toWrite.asr) toWrite.asr = { ...toWrite.asr, apiKey: encStr(s.asr?.apiKey ?? '') };
  if (s.voiceChat) {
    toWrite.voiceChat = { ...s.voiceChat, accessToken: encStr(s.voiceChat.accessToken) };
  }
  // 模型配置档:apiKey / balanceApiKey 逐档加密(P0:此前明文落盘)
  if (Array.isArray(s.modelProfiles)) {
    toWrite.modelProfiles = s.modelProfiles.map((p) => ({ ...p, apiKey: encStr(p.apiKey), balanceApiKey: encStr(p.balanceApiKey ?? '') }));
  }
  // 机器人凭据 + MCP token
  if (s.wecomBot) toWrite.wecomBot = { ...s.wecomBot, secret: encStr(s.wecomBot.secret) };
  if (s.wecomOA) toWrite.wecomOA = { ...s.wecomOA, corpsecret: encStr(s.wecomOA.corpsecret) };
  if (s.feishuBot) toWrite.feishuBot = { ...s.feishuBot, appSecret: encStr(s.feishuBot.appSecret) };
  if (s.localMcpServer) toWrite.localMcpServer = { ...s.localMcpServer, token: encStr(s.localMcpServer.token) };
  if (s.webRemote) toWrite.webRemote = { ...s.webRemote, token: encStr(s.webRemote.token) };
  // 登录门禁:自动解锁令牌明文加密落盘(passHash/salt 本就是散列,不需再加密)
  if (s.auth) toWrite.auth = { ...s.auth, unlockTokenEnc: encStr(s.auth.unlockTokenEnc) };
  // 0600:文件里是加密凭据,但仍不该让同机其它用户可读(实测默认 0644)。
  // Windows 忽略 mode 参数(ACL 体系),POSIX 生效。
  try { fs.chmodSync(file(), 0o600); } catch { /* 首次写前文件可能不存在,写完再试一次 */ }
  fs.writeFileSync(file(), JSON.stringify(toWrite, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file(), 0o600); } catch { /* 已存在文件 writeFileSync 不会改 mode,这里兜底 */ }
}

// Snapshot for one request — reads live settings so a settings change takes effect next task.
// If an active profile is set, use its config (lets the user switch providers per-conversation).
export function snapshot(profileId?: string | null): ConfigSnapshot {
  const s = getSettings();
  // 优先用指定 profileId(来自 conversation),其次用全局 activeProfileId,最后用全局默认。
  const pid = profileId ?? s.activeProfileId;
  const profile = pid ? s.modelProfiles.find((p) => p.id === pid) : null;
  if (profile) {
    return {
      baseURL: profile.baseURL,
      model: profile.model,
      apiKey: profile.apiKey,
      apiProtocol: profile.apiProtocol,
      reasoning: profile.reasoning,
      provider: detectProvider(profile.baseURL),
    };
  }
  return {
    baseURL: s.baseURL,
    model: s.model,
    apiKey: s.apiKey,
    apiProtocol: s.apiProtocol,
    reasoning: s.reasoning,
    provider: detectProvider(s.baseURL),
  };
}

// Embedding 接口快照:优先用 embedBaseURL/embedApiKey;空则回退主接口配置。
// model 优先 embedModel,默认 embedding-3。Ollama 走 nomic-embed-text。
export function embedSnapshot(): EmbedSnapshot {
  const s = getSettings();
  const baseURL = s.embedBaseURL || s.baseURL;
  const apiKey = s.embedApiKey || s.apiKey;
  let model = s.embedModel || 'embedding-3';
  if (baseURL.includes('localhost:11434')) model = 'nomic-embed-text';
  return { baseURL, apiKey, model };
}

// 余额查询快照:profile.balanceUrl 显式配置优先;空则按 baseURL 关键字自动推断。
// 与 snapshot(profileId) 的 profile 解析语义一致(指定 id → activeProfileId → 全局默认)。
export function balanceSnapshot(profileId?: string | null): BalanceSnapshot {
  const s = getSettings();
  const pid = profileId ?? s.activeProfileId;
  const profile = pid ? s.modelProfiles.find((p) => p.id === pid) : null;

  // 解析 baseURL 和主 apiKey(用于 profile 没配 balanceUrl 时推断 host)
  const baseURL = (profile?.baseURL || s.baseURL).replace(/\/+$/, '');
  const mainKey = profile?.apiKey || s.apiKey;

  // 1) profile 显式配了 balanceUrl → 严格按 profile 来
  if (profile && profile.balanceUrl) {
    return {
      url: profile.balanceUrl,
      apiKey: profile.balanceApiKey || mainKey,
      authScheme: profile.balanceAuthScheme || 'bearer',
      provider: 'custom',
    };
  }

  // 2) 推断模式:按 baseURL 关键字路由
  //    - 阿里百炼 Token Plan(host 含 token-plan.*.aliyuncs.com):订阅制 Credits,无 sk- key 余额 API → 返回空 url,handler 引导网页控制台
  //    - MiniMax 系列(/minimax/i):固定走 api.minimaxi.com/v1/account/balance,Auth Bearer
  //    - 智谱 Coding Plan(baseURL 含 /coding 或 /anthropic):走 open.bigmodel.cn 或 api.z.ai 的 quota 端点,Auth 裸 token
  //    - 智谱开放平台:走 baseURL/balance,Auth Bearer
  //    - 其他:返回空 url,handler 会回退到"不支持"提示
  // ⚠️ Token Plan 判定必须前置:其 base URL 以 /apps/anthropic 结尾,会误命中下方智谱 /anthropic 分支。
  //    真实 host 是 token-plan.<region>.maas.aliyuncs.com(maas 三段),中段用 [a-z0-9.-]+ 通配。
  if (/token-plan\.[a-z0-9.-]+\.aliyuncs\.com/i.test(baseURL)) {
    return { url: '', apiKey: mainKey, authScheme: 'bearer', provider: 'aliyun-token-plan' };
  }
  if (/minimax/i.test(baseURL)) {
    const host = baseURL.toLowerCase().includes('api.minimax.chat')
      ? 'https://api.minimaxi.com'
      : `https://${new URL(baseURL).host}`;
    // balanceMode='minimax-plan'(UI 显式选择)→ 订阅接口 /v1/token_plan/remains
    // 2026-11-15 实测:MiniMax 订阅 key 与按量 key 都是 sk- 形态,无法按 key 前缀区分,
    // 曾试过的 ^ey JWT 判定已废弃 —— 订阅用户必须在配置档里显式选「MiniMax Token Plan」。
    if (profile?.balanceMode === 'minimax-plan') {
      return {
        url: `${host}/v1/token_plan/remains`,
        apiKey: profile.balanceApiKey || mainKey,
        authScheme: 'bearer',
        provider: 'minimax-plan',
      };
    }
    return {
      url: `${host}/v1/account/balance`,
      apiKey: mainKey,
      authScheme: 'bearer',
      provider: 'minimax',
    };
  }
  if (baseURL.includes('/coding') || baseURL.includes('/anthropic')) {
    const host = baseURL.toLowerCase().includes('bigmodel.cn') ? 'https://open.bigmodel.cn'
      : baseURL.toLowerCase().includes('z.ai') ? 'https://api.z.ai'
      : `https://${new URL(baseURL).host}`;
    return {
      url: `${host}/api/monitor/usage/quota/limit`,
      apiKey: mainKey,
      authScheme: 'raw',
      provider: 'zhipu-coding-plan',
    };
  }
  // 智谱开放平台(默认走 baseURL/balance);非智谱端点查不到会自然 404
  return {
    url: `${baseURL}/balance`,
    apiKey: mainKey,
    authScheme: 'bearer',
    provider: 'zhipu-open',
  };
}
