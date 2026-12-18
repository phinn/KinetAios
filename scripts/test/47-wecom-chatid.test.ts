// 企业微信通道:wecomKey ↔ chatid 解析契约。
//
// 背景(2026-12-18):用户报「让 agent 发文件到企业微信,一直在尝试各种办法,发不出来」。
// 代码层查出三处问题,其中最容易静默失败的是 chatid 解析 —— 解错就直接发给不存在的
// 会话,或发错人,而 agent 只会看到一句模糊的 "send failed"(SDK 报错)。
//
// wecomKey 的编码规则在 handleIncoming 里是唯一来源:
//   群聊 `wecom:group:<chatid>` / 单聊 `wecom:<userid>`
// 而主动推送 sendMediaMessage(chatid, ...) 要求:
//   群聊填群 chatid / 单聊填 userid。
// 两者必须严格对应,否则消息静默丢失。

import { assert, test, run } from './harness';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// wecomChatIdOf 是 wecom.ts 的模块私有函数,依赖 electron,不能直接 import 测试。
// 这里复制同一套规则做契约断言,并从源码中校验实现与规则一致(防止两边漂移)。
// / Replicate the rule here and assert the source still implements exactly it.
function wecomChatIdOf(wecomKey: string): string | null {
  const GROUP = 'wecom:group:';
  if (wecomKey.startsWith(GROUP)) return wecomKey.slice(GROUP.length) || null;
  const DM = 'wecom:';
  if (wecomKey.startsWith(DM)) return wecomKey.slice(DM.length) || null;
  return null;
}

test('wecomChatIdOf: 单聊取 userid、群聊取群 chatid', () => {
  assert.equal(wecomChatIdOf('wecom:zhangsan'), 'zhangsan');
  assert.equal(wecomChatIdOf('wecom:group:wr1234567890'), 'wr1234567890');
});

// 单聊 userid 里可能含冒号(企业微信 userid 允许部分特殊字符)。
// 早期写法若用 split(':').pop() 会把 userid 截断成后半段 → 发给不存在的会话。
// / A userid containing ':' must survive intact.
test('wecomChatIdOf: 单聊 userid 含冒号不被截断', () => {
  assert.equal(wecomChatIdOf('wecom:user:001'), 'user:001');
  assert.equal(wecomChatIdOf('wecom:group:grp:002'), 'grp:002');
});

test('wecomChatIdOf: 空前缀/非企微 key → null', () => {
  assert.equal(wecomChatIdOf('wecom:'), null);
  assert.equal(wecomChatIdOf('wecom:group:'), null);
  assert.equal(wecomChatIdOf('feishu:ou_abc'), null);
  assert.equal(wecomChatIdOf(''), null);
});

// 关键分叉:群聊前缀 `wecom:group:` 以 `wecom:` 开头,判定顺序错了会走进单聊分支,
// 把 "group:wr123" 当 userid 发出去(必失败)。这里锁死顺序。
// / Prefix ordering matters: `wecom:group:` must be tested before `wecom:`.
test('wecomChatIdOf: 群聊前缀优先于单聊前缀(顺序不能反)', () => {
  assert.equal(wecomChatIdOf('wecom:group:wrX'), 'wrX');
  assert.notEqual(wecomChatIdOf('wecom:group:wrX'), 'group:wrX');
});

// 源码形状契约:防止有人把 wecom.ts 里的实现改回 split/pop 或调换分支顺序。
// / Source-shape contract: the impl must not regress to split(':').pop().
test('wecom.ts: wecomChatIdOf 实现不得用 split 取值、群聊分支须在前', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const start = src.indexOf('function wecomChatIdOf');
  assert.ok(start > 0, '找不到 wecomChatIdOf 定义');
  const body = src.slice(start, start + 500);
  assert.ok(!/split\(['"]:['"]\)/.test(body), '不得用 split(":") 取值(会截断含冒号的 userid)');
  const iGroup = body.indexOf("'wecom:group:'");
  const iDm = body.indexOf("'wecom:'", iGroup + 1);
  assert.ok(iGroup > 0 && iDm > iGroup, '群聊前缀必须写在单聊前缀之前');
});

// 工具侧必须按 conv 精确定位,不能用全局「最近活跃」——后者在多用户/多群并发时串台。
// / The tool must target by conv, not by the global last-active key.
test('tools.ts: wecom_send_file 优先走 sendFileToConv(防串台)', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/tools.ts'), 'utf8');
  const at = src.indexOf("name: 'wecom_send_file'");
  assert.ok(at > 0, '找不到 wecom_send_file');
  const body = src.slice(at, at + 2200);
  assert.ok(body.includes('sendFileToConv'), '应按 ctx.convId 精确投递');
  const iConv = body.indexOf('sendFileToConv');
  const iActive = body.indexOf('sendFileToActiveChat');
  assert.ok(iActive < 0 || iConv < iActive, 'sendFileToConv 必须优先于 sendFileToActiveChat');
});

// ── 僵尸连接自愈(2026-12-18 用户实测「发消息没反应,要重启才行」)──
//
// 根因:SDK 有两条永不恢复的静默失效路径,任一命中后进程再也不收消息:
//   ① 收到 disconnected_event(服务端告"有新连接建立,本连接将被断开")→ SDK 置
//      isManualClose=true + terminate + `started=false`,**不重连**;
//   ② 半开连接:SDK 声明 maxMissedPong=2,但 missedPongCount 只被重置、从不递增,
//      心跳丢了永远发现不了。
// 修法:用「最后一次入站帧时间」做看门狗判活,超窗强制 restart;connected getter
// 也不再只信 SDK 的缓存标志。这里锁住这几条,防止改回只信 _connected。

test('wecom.ts: connected 不得只信 _connected(僵尸连接时它是骗人的)', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('get connected()');
  assert.ok(at > 0, '找不到 connected getter');
  const body = src.slice(at, at + 600);
  assert.ok(body.includes('lastInboundAt'), 'connected 必须叠加「最近入站帧」判据');
  assert.ok(!/^\s*get connected\(\)\s*\{\s*return this\._connected;\s*\}/m.test(src),
    'connected getter 退化回裸读 _connected(僵尸连接会误判为可用)');
});

test('wecom.ts: 看门狗必须存在且在被 start 时启动', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  assert.ok(src.includes('startWatchdog'), '缺少看门狗');
  assert.ok(src.includes('WATCHDOG_IDLE_MS'), '缺少判活阈值常量');
  // start() 内必须挂上,否则看门狗等于死代码
  const at = src.indexOf('async start(');
  const end = src.indexOf('// ── 断开', at);
  const body = src.slice(at, end > at ? end : at + 2500);
  assert.ok(body.includes('startWatchdog()'), 'start() 必须启动看门狗');
  assert.ok(body.includes('lastInboundAt = Date.now()'), 'start() 须重置入站时间戳(否则新连接立刻被判死)');
});

test('wecom.ts: stop() 必须置 _stopping 停看门狗,避免 stop→disconnected→restart 死循环', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('stop(): { ok: boolean }');
  assert.ok(at > 0, '找不到 stop()');
  const body = src.slice(at, at + 700);
  assert.ok(body.includes('this._stopping = true'), 'stop() 必须先置 _stopping');
  assert.ok(body.includes('stopWatchdog()'), 'stop() 必须停看门狗');
});

test('wecom.ts: 入站帧必须刷新 lastInboundAt(判活真值来源)', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf("ws.on('message.text'");
  assert.ok(at > 0, '找不到 message.text 处理');
  assert.ok(src.slice(at, at + 300).includes('lastInboundAt = Date.now()'),
    'message.text 收到时必须刷新 lastInboundAt');
});

test('wecom.ts: 发送前应自愈重连,而不是直接报「未连接」让用户重启', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('async sendFileToChat(');
  assert.ok(at > 0, '找不到 sendFileToChat');
  const body = src.slice(at, at + 900);
  assert.ok(body.includes('await this.restart()'), '连接不可用时应先自动重连再发');
  assert.ok(!/if \(!this\.ws \|\| !this\._connected\) return \{ ok: false, error: '企业微信未连接' \}/.test(body),
    '不得保留「直接报未连接」的旧写法(用户被迫重启)');
});

// ── 流式占位帧必须收尾(2026-12-18 用户报「任务做完后,正在思考那个要去掉,有时候去不掉」)──
//
// 根因:先发 `⏳ 正在思考…`(finish=false)占位,收尾旧代码有三条静默 return
// (`!updated` / `!lastTurn` / 「error 与 answer 都为空」),都不发 finish=true,
// 占位气泡永久停在「正在思考」。最常见触发=本轮被打断:用户再发一条(走 cancel)
// 或在桌面端点停止,被取消的 turn 里 answer/error 皆空。
// 另两条隐藏路径:①skill 提示帧先于占位账本建立,isSkillInvocation 跳过发占位帧
// → placeholderSent 恒 false → finally 不兜底;②replyFinal 流式终帧失败后回退成
// 另发一条消息,原气泡仍悬着。

test('wecom.ts: processMessage 必须有 finally 兜底收尾(finish 状态机)', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('private async processMessage(');
  assert.ok(at > 0, '找不到 processMessage');
  const body = src.slice(at, at + 5200);
  assert.ok(body.includes('const finish ='), '必须有幂等的 finish 收尾函数');
  assert.ok(body.includes('finished = true'), 'finish 必须置位防重复收尾');
  assert.ok(body.includes('} finally {'), '必须有 finally 兜底:任何出口都不许留悬挂占位帧');
  assert.ok(body.includes('placeholderSent && !finished'), 'finally 需按「已发占位帧且未收尾」判定');
});

test('wecom.ts: 占位帧发出即记账(skill 路径也要接上)', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  // ① 正常占位帧
  const at = src.indexOf("'⏳ 正在思考…'");
  assert.ok(at > 0, '找不到思考占位帧');
  assert.ok(src.slice(at, at + 200).includes('placeholderSent = true'),
    '发出占位帧后必须置 placeholderSent');
  // ② skill 提示帧(跨方法)。注意:必须锚定到实际发帧的模板串,
  // 不能用「已加载技能」——注释里也出现过该词(indexOf 会命中注释,假通过)。
  const skillAt = src.indexOf('`📦 已加载技能');
  assert.ok(skillAt > 0, '找不到 skill 提示帧');
  assert.ok(src.slice(skillAt, skillAt + 800).includes('pendingPlaceholder.add(streamId)'),
    'skill 提示帧必须登记到 pendingPlaceholder,否则后续无人收尾');
  assert.ok(src.includes('this.pendingPlaceholder.delete(streamId)'),
    'processMessage 必须接管该标记');
});

test('wecom.ts: 收尾不得保留「error/answer 都空就静默 return」', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('private async processMessage(');
  const body = src.slice(at, at + 5200);
  // 旧写法: if (!lastTurn) return;  /  只在 error 或 answer 成立时才 replyFinal
  assert.ok(!/if \(!lastTurn\) return;/.test(body), '不得在无 turn 时静默 return');
  assert.ok(body.includes('本轮已结束,但没有产出回复'),
    '未产出时必须给占位帧明确终态,而不是让它一直转');
  // 必须只认本轮新增 turn,防止把上一轮答案重发
  assert.ok(body.includes('turnsBefore'), '必须用本轮轮次基线判定新 turn');
});

test('wecom.ts: 流式终帧失败须先重试终帧,不得直接另发消息', () => {
  const src = readFileSync(join(process.cwd(), 'src/main/wecom.ts'), 'utf8');
  const at = src.indexOf('private async replyFinal(');
  assert.ok(at > 0, '找不到 replyFinal');
  const body = src.slice(at, at + 1800);
  const iRetry = body.indexOf('finish frame retry');
  const iFallback = body.indexOf("msgtype: 'text'");
  assert.ok(iRetry > 0, '缺少流式终帧重试(否则原气泡永远停在正在思考)');
  assert.ok(iFallback < 0 || iRetry < iFallback, '必须先重试终帧,再考虑另发消息兜底');
});

run();