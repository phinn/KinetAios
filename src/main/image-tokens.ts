// OPT-5: 图片 token 估算按宽高尺寸核算(对标 codex #69975 用 prepared image dimensions 估 token)。
//
// 旧行为:estMsgChars 对每张图一律按 2700 chars(≈2025 tokens)折算 —— 小图(图标/缩略图)高估
// 导致过早触发折叠/压缩,大截图(2560×1440)又低估,fold 触发判断失准。
// 现改为:从 dataURL 头部只解码前 ~1.5KB 字节读 PNG/JPEG/GIF/WebP 宽高(不解码像素),
// 按协议公式估算 token:
//   - Anthropic:先按长边 1568 等比缩小,再 (w×h)/750;
//   - OpenAI detail=low:固定 85;auto/high:长边 ≤2048、短边 ≤768 后按 512 tile 计 85 + 170×tiles;
//   - 读不到尺寸/非 dataURL:回退旧的 ~2025 tokens(与 2700 chars × 0.75 一致)。
// 返回仍以「字符」为单位(÷coef),与 estMsgChars 现有口径兼容、不牵动下游成本分摊逻辑。
import { tokensForChars } from './tool-budget';

export interface ImageDims {
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'gif' | 'webp';
}

/** 旧的固定折算:2700 chars × 0.75 = 2025 tokens */
export const FALLBACK_IMAGE_TOKENS = 2025;
export const IMAGE_MIN_TOKENS = 85;
export const IMAGE_MAX_TOKENS = 8000;

/** 只解码 dataURL 头部这么多 base64 字符(≈1.5KB 原始字节),够覆盖四类格式的头部/JPEG SOF */
const HEADER_B64_CHARS = 2048;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** 解析图片二进制头部得到宽高。不支持的格式/截断数据返回 null。 */
export function parseImageDims(buf: Uint8Array): ImageDims | null {
  if (!buf || buf.length < 10) return null;
  // PNG: 89 50 4E 47 ... IHDR width @16 BE, height @20 BE
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const w = dv.getUint32(16);
    const h = dv.getUint32(20);
    if (w > 0 && h > 0) return { width: w, height: h, format: 'png' };
    return null;
  }
  // GIF: "GIF87a"/"GIF89a",width @6 LE16,height @8 LE16
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf.length >= 10) {
    const w = buf[6] | (buf[7] << 8);
    const h = buf[8] | (buf[9] << 8);
    if (w > 0 && h > 0) return { width: w, height: h, format: 'gif' };
    return null;
  }
  // WebP: "RIFF"...."WEBP" + VP8X/VP8 /VP8L
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    const fourcc = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
    if (fourcc === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
    } else if (fourcc === 'VP8 ') {
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const w = (buf[26] | (buf[27] << 8)) & 0x3fff;
        const h = (buf[28] | (buf[29] << 8)) & 0x3fff;
        if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
      }
    } else if (fourcc === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
    }
    return null;
  }
  // JPEG: 逐个 marker 走到 SOFn(0xC0-0xC3, 0xC5-0xC7, 0xC9-0xCB, 0xCD-0xCF)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) break; // 到扫描数据/结束仍未遇 SOF
      const len = (buf[i + 2] << 8) | buf[i + 3];
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        const h = (buf[i + 5] << 8) | buf[i + 6];
        const w = (buf[i + 7] << 8) | buf[i + 8];
        if (w > 0 && h > 0) return { width: w, height: h, format: 'jpeg' };
        break;
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

/** 从 dataURL(base64)只取头部解码并读宽高;非 base64 dataURL/远程 URL 返回 null */
export function parseDataUrlDims(url: string): ImageDims | null {
  if (!url || !url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  if (!/;base64/i.test(url.slice(0, comma))) return null;
  const head = url.slice(comma + 1, comma + 1 + HEADER_B64_CHARS);
  try {
    return parseImageDims(new Uint8Array(Buffer.from(head, 'base64')));
  } catch {
    return null;
  }
}

export interface ImageTokenOpts {
  detail?: string; // 'low' | 'high' | 'auto'(缺省 auto)
  protocol?: string; // 如 'anthropic' / 'openai' / 'openai-responses'
}

const tokensCache = new Map<string, number>();
const TOKENS_CACHE_MAX = 256;

/** 按尺寸与协议公式估算单张图片 token 数;未知尺寸回退 FALLBACK_IMAGE_TOKENS */
export function estimateImageTokens(dims: ImageDims | null, opts: ImageTokenOpts = {}): number {
  if (!dims || dims.width <= 0 || dims.height <= 0) return FALLBACK_IMAGE_TOKENS;
  const detail = opts.detail === 'low' || opts.detail === 'high' ? opts.detail : 'auto';
  const protoKind = /anthropic/i.test(opts.protocol ?? '') ? 'anthropic' : 'openai';
  const key = `${dims.width}x${dims.height}|${protoKind}|${detail}`;
  const cached = tokensCache.get(key);
  if (cached !== undefined) return cached;

  let t: number;
  if (protoKind === 'anthropic') {
    // Anthropic:长边先缩到 ≤1568,再按 (w×h)/750
    const scale = Math.min(1, 1568 / Math.max(dims.width, dims.height));
    const w = dims.width * scale;
    const h = dims.height * scale;
    t = Math.ceil((w * h) / 750);
    t = clamp(t, IMAGE_MIN_TOKENS, 4000);
  } else if (detail === 'low') {
    t = IMAGE_MIN_TOKENS;
  } else {
    // OpenAI auto/high:长边 ≤2048、短边 ≤768 → 512×512 分块计费
    let w = dims.width;
    let h = dims.height;
    const maxSide = Math.max(w, h);
    if (maxSide > 2048) { const s = 2048 / maxSide; w *= s; h *= s; }
    const shortSide = Math.min(w, h);
    if (shortSide > 768) { const s = 768 / shortSide; w *= s; h *= s; }
    const tiles = Math.max(1, Math.ceil(w / 512)) * Math.max(1, Math.ceil(h / 512));
    t = clamp(85 + 170 * tiles, IMAGE_MIN_TOKENS, IMAGE_MAX_TOKENS);
  }
  if (tokensCache.size >= TOKENS_CACHE_MAX) tokensCache.clear();
  tokensCache.set(key, t);
  return t;
}

/**
 * 给 estMsgChars 用的「字符折算」:返回 tokens / coef(默认 0.75),
 * 使下游 `estMsgChars(m) × coefFor(proto)` 还原回估算 token 数。
 */
export function imageCharsEstimate(url: string, opts: ImageTokenOpts & { coef?: number } = {}): number {
  const coef = Number.isFinite(opts.coef) && (opts.coef as number) > 0 ? (opts.coef as number) : 0.75;
  const tokens = estimateImageTokens(parseDataUrlDims(url), { detail: opts.detail, protocol: opts.protocol });
  // 保证 chars × coef ≥ tokens(向上取整后的 chars 经 floor 后也尽量不跌破)
  return Math.max(Math.ceil(tokens / coef), tokensForChars(1, coef));
}
