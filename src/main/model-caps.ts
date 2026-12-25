// 模型能力目录的主进程层(2026-12 P0-3):内置表 + <userData>/model-caps.json 用户覆盖 + 设置兜底。
// 纯匹配/推导在 src/shared/model-caps.ts;这里负责读文件与按当前设置兜底。
//
// 用户覆盖文件 schema(userData/model-caps.json,可热改,按 mtime 失效):
//   { "models": [ { "id": "glm-5.2", "keys": ["glm-5"], "contextWindow": 1000000,
//                   "maxOutput": 16384, "priceIn": 0.07, "priceOut": 0.21,
//                   "supportsVision": false, "reasoning": true } ] }
// 或直接给一个数组。用户条目排在合并表最前 → 同名/同键时用户优先。
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings } from '../shared/types';
import { BUILTIN_MODEL_CAPS, matchModelCaps, type ModelCaps } from '../shared/model-caps';
import { getSettings } from './settings';

export interface ResolvedModelCaps extends ModelCaps {
  /** 是否命中目录(内置或用户覆盖);false = 兜底值(来自设置/按模型名猜) */
  matched: boolean;
  source: 'builtin' | 'user' | 'fallback';
  /** 匹配到的模型 id(命中时);未命中 = 原模型名 */
  resolvedFrom?: string;
}

let capsFileOverride: string | null = null;
let userCache: { key: string; list: ModelCaps[] } | null = null;

/** 测试/多 profile:显式指定 model-caps.json 路径(不传 = 默认 userData 下)。 */
export function setModelCapsFile(file: string | null): void {
  capsFileOverride = file;
  userCache = null;
}

function capsFile(): string | null {
  if (capsFileOverride) return capsFileOverride;
  try {
    const { app } = require('electron') as typeof import('electron');
    return path.join(app.getPath('userData'), 'model-caps.json');
  } catch {
    return null;
  }
}

function sanitizeCaps(raw: unknown): ModelCaps | null {
  if (!raw || typeof raw !== 'object') return null;
  const x = raw as Record<string, unknown>;
  const id = String(x.id ?? '').trim();
  if (!id) return null;
  const num = (v: unknown, d: number): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const keys = Array.isArray(x.keys) ? x.keys.map((k) => String(k).toLowerCase()).filter(Boolean) : [id.toLowerCase()];
  return {
    id,
    label: x.label ? String(x.label) : undefined,
    keys,
    contextWindow: num(x.contextWindow, 128_000),
    maxOutput: num(x.maxOutput, 8_192),
    priceIn: Number.isFinite(Number(x.priceIn)) && Number(x.priceIn) >= 0 ? Number(x.priceIn) : 0,
    priceOut: Number.isFinite(Number(x.priceOut)) && Number(x.priceOut) >= 0 ? Number(x.priceOut) : 0,
    supportsVision: x.supportsVision === true,
    reasoning: x.reasoning !== false,
  };
}

/** 读用户覆盖表(缺失/损坏 → 空表;永不抛)。 */
export function loadUserModelCaps(): ModelCaps[] {
  const file = capsFile();
  if (!file) return [];
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { userCache = { key: `${file}:0`, list: [] }; return []; }
  const key = `${file}:${mtime}`;
  if (userCache?.key === key) return userCache.list;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as { models?: unknown[] }).models) ? (raw as { models: unknown[] }).models : []);
    const list = arr.map(sanitizeCaps).filter((x): x is ModelCaps => !!x);
    userCache = { key, list };
    return list;
  } catch (e) {
    console.warn(`[model-caps] ${file} 解析失败,忽略用户覆盖: ${(e as Error).message}`);
    userCache = { key, list: [] };
    return [];
  }
}

/** 合并目录(用户覆盖在前,内置在后 —— 长度相同取先出现者)。 */
export function mergedCatalog(): Array<ModelCaps & { source: 'builtin' | 'user' }> {
  return [
    ...loadUserModelCaps().map((c) => ({ ...c, source: 'user' as const })),
    ...BUILTIN_MODEL_CAPS.map((c) => ({ ...c, source: 'builtin' as const })),
  ];
}

/** 目录表(给设置页模型能力卡展示用;用户覆盖优先,同 id 去重)。 */
export function listModelCaps(): ModelCaps[] {
  const seen = new Set<string>();
  const out: ModelCaps[] = [];
  for (const c of mergedCatalog()) {
    const k = c.id.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const { source: _s, ...caps } = c;
    out.push(caps);
  }
  return out;
}

/**
 * 解析模型能力。命中顺序:用户覆盖 → 内置目录 → 兜底。
 * 兜底值来自设置(v2ModelWindow / priceIn / priceOut)与模型名惯例(GLM 输出 16K,其余 8K),与旧行为一致。
 */
export function resolveModelCaps(model: string, settings: AppSettings = getSettings()): ResolvedModelCaps {
  const name = String(model ?? '').trim();
  const cat = mergedCatalog();
  const hit = matchModelCaps(name, cat);
  if (hit) {
    const src = (hit as ModelCaps & { source?: 'builtin' | 'user' }).source ?? 'builtin';
    const { source: _s, ...caps } = hit as ModelCaps & { source?: 'builtin' | 'user' };
    return { ...caps, matched: true, source: src, resolvedFrom: hit.id };
  }
  const isGLM = /^glm/i.test(name);
  return {
    id: name || 'unknown',
    label: name || 'unknown',
    keys: [],
    // 兜底窗口:设置里的 v2ModelWindow(默认 1M,适配 GLM-5.2 的旧默认)
    contextWindow: settings && settings.v2ModelWindow > 0 ? settings.v2ModelWindow : 1_000_000,
    maxOutput: isGLM ? 16_384 : 8_192,
    priceIn: settings ? settings.priceInPerMTok : 0.07,
    priceOut: settings ? settings.priceOutPerMTok : 0.21,
    supportsVision: false,
    reasoning: true,
    matched: false,
    source: 'fallback',
    resolvedFrom: name || 'unknown',
  };
}

/** 当前模型(按会话/profile 解析后的模型名)的有效窗口,给上下文进度条/统计用。 */
export function contextWindowFor(model: string): number {
  return resolveModelCaps(model).contextWindow;
}
