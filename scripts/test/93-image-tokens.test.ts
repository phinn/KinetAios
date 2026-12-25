// OPT-5: 图片 token 按尺寸估算(对标 codex #69975)。
// 覆盖:PNG/JPEG/GIF/WebP 头部宽高解析 / 截断或非 base64 回退 / OpenAI tile 与 Anthropic 公式 /
// estMsgChars 接入后与协议系数口径一致(小图不再按 2025 固定 token 高估)。
import { assert, test, run } from './harness';
import {
  parseImageDims,
  parseDataUrlDims,
  estimateImageTokens,
  imageCharsEstimate,
  FALLBACK_IMAGE_TOKENS,
  IMAGE_MIN_TOKENS,
} from '../../src/main/image-tokens';
import { estMsgChars } from '../../src/main/AgentLoop';

function png(w: number, h: number, pad = 0): Buffer {
  const b = Buffer.alloc(24 + pad);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function jpeg(w: number, h: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 0x03, 0x01, 0x11, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}
function gif(w: number, h: number): Buffer {
  return Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0, 0]);
}
function webpVp8x(w: number, h: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8, 'ascii');
  b.write('VP8X', 12, 'ascii');
  b.writeUInt32LE(10, 16);
  const wm = w - 1; const hm = h - 1;
  b[24] = wm & 255; b[25] = (wm >> 8) & 255; b[26] = (wm >> 16) & 255;
  b[27] = hm & 255; b[28] = (hm >> 8) & 255; b[29] = (hm >> 16) & 255;
  return b;
}
const dataUrl = (mime: string, buf: Buffer): string => `data:${mime};base64,${buf.toString('base64')}`;

test('parseImageDims:PNG / JPEG / GIF / WebP(VP8X)头部宽高解析正确', () => {
  assert.deepEqual(parseImageDims(png(1600, 900)), { width: 1600, height: 900, format: 'png' });
  assert.deepEqual(parseImageDims(jpeg(1280, 720)), { width: 1280, height: 720, format: 'jpeg' });
  assert.deepEqual(parseImageDims(gif(320, 240)), { width: 320, height: 240, format: 'gif' });
  assert.deepEqual(parseImageDims(webpVp8x(1024, 768)), { width: 1024, height: 768, format: 'webp' });
  assert.equal(parseImageDims(Buffer.from([1, 2, 3])), null, '太短返回 null');
  assert.equal(parseImageDims(Buffer.alloc(30)), null, '未知格式返回 null');
  assert.equal(parseImageDims(png(0, 100)), null, '零宽非法');
});

test('parseDataUrlDims:合法 base64 dataURL 解析;非 base64/远程 URL 返回 null;大图只读头部', () => {
  const d = parseDataUrlDims(dataUrl('image/png', png(2560, 1440)));
  assert.deepEqual(d, { width: 2560, height: 1440, format: 'png' });
  // 大图:头部 + 100KB 零填充 → 仍能解析(不整段解码)
  const big = parseDataUrlDims(dataUrl('image/png', png(800, 600, 100_000)));
  assert.deepEqual(big, { width: 800, height: 600, format: 'png' });
  assert.equal(parseDataUrlDims('https://example.com/a.png'), null, '远程 URL 不解析');
  assert.equal(parseDataUrlDims('data:image/svg+xml,<svg/>'), null, '非 base64 dataURL 不解析');
  assert.equal(parseDataUrlDims(''), null);
});

test('estimateImageTokens:OpenAI tile 公式(detail auto/high 同价,low 固定 85)', () => {
  // 1024×1024 → 短边 1024>768 → 768×768 → 2×2=4 tile → 85+170*4=765
  assert.equal(estimateImageTokens({ width: 1024, height: 1024, format: 'png' }, { protocol: 'openai' }), 765);
  assert.equal(estimateImageTokens({ width: 1024, height: 1024, format: 'png' }, { protocol: 'openai', detail: 'high' }), 765);
  // 1600×900 → 1365.3×768 → ceil(1365.3/512)=3 × ceil(768/512)=2 → 6 tile → 1105
  assert.equal(estimateImageTokens({ width: 1600, height: 900, format: 'png' }, { protocol: 'openai', detail: 'auto' }), 1105);
  // 4096×4096 → 长边缩到 2048,短边再缩到 768 → 768×768 → 4 tile → 765
  assert.equal(estimateImageTokens({ width: 4096, height: 4096, format: 'jpeg' }, { protocol: 'openai' }), 765);
  // 64×64 小图 → 1 tile → 255(旧固定 2025 严重高估)
  assert.equal(estimateImageTokens({ width: 64, height: 64, format: 'png' }, { protocol: 'openai' }), 255);
  assert.equal(estimateImageTokens({ width: 1600, height: 900, format: 'png' }, { protocol: 'openai', detail: 'low' }), IMAGE_MIN_TOKENS);
});

test('estimateImageTokens:Anthropic 公式(长边先缩到 1568,再 w*h/750);未知尺寸回退 2025', () => {
  // 1600×900 → 1568×882 → ceil(1382976/750)=1844
  assert.equal(estimateImageTokens({ width: 1600, height: 900, format: 'png' }, { protocol: 'anthropic' }), 1844);
  // 800×600 → 480000/750=640
  assert.equal(estimateImageTokens({ width: 800, height: 600, format: 'jpeg' }, { protocol: 'anthropic' }), 640);
  // 极小图保底 85
  assert.equal(estimateImageTokens({ width: 10, height: 10, format: 'png' }, { protocol: 'anthropic' }), IMAGE_MIN_TOKENS);
  // 未知 / 非法尺寸回退旧值
  assert.equal(estimateImageTokens(null), FALLBACK_IMAGE_TOKENS);
  assert.equal(FALLBACK_IMAGE_TOKENS, 2025);
});

test('imageCharsEstimate + estMsgChars:小图不再按 2700 chars 高估;读不到尺寸时回退旧常量', () => {
  const small = dataUrl('image/png', png(64, 64));
  const msg = { role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: small, detail: 'auto' } }] };
  // OpenAI 路径:255 tokens ÷ 0.75 → 340 chars
  assert.equal(imageCharsEstimate(small, { protocol: 'openai', coef: 0.75 }), 340);
  assert.equal(estMsgChars(msg as never), 340, '缺省按 OpenAI 口径,不再 2700');
  // 乘回系数后 ≈ 255 tokens
  assert.ok(Math.abs(Math.floor(estMsgChars(msg as never) * 0.75) - 255) <= 1);
  // Anthropic 路径:64×64 → 4096/750≈6 → 保底 85 tokens → ceil(85/0.75)=114 chars
  const anMsg = { role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: dataUrl('image/png', png(800, 600)), detail: 'auto' } }] };
  assert.equal(imageCharsEstimate(dataUrl('image/png', png(800, 600)), { protocol: 'anthropic', coef: 0.75 }), Math.ceil(640 / 0.75));
  assert.equal(estMsgChars(anMsg as never, 'anthropic'), Math.ceil(640 / 0.75));
  // 非法 dataURL(读不到尺寸) → 回退 2025 tokens → chars≈2700(与旧行为一致)
  const broken = { role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } }] };
  assert.equal(estMsgChars(broken as never), 2700);
  // 文本 + 图片混合:文本按字符计,图按尺寸计
  const mixed = { role: 'user' as const, content: [{ type: 'text' as const, text: '看图' }, { type: 'image_url' as const, image_url: { url: small } }] };
  assert.equal(estMsgChars(mixed as never), 2 + 340);
});

void run();
