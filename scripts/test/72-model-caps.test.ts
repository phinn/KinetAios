// 模型能力目录(P0-3):匹配、由窗口推导预算、resolveEnginePolicy / priceUSD / maxTokensFor 接线。
import { assert, test, run } from './harness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BUILTIN_MODEL_CAPS, matchModelCaps, deriveBudgetFromCaps, normalizeModelName, type ModelCaps } from '../../src/shared/model-caps';
import { resolveModelCaps, listModelCaps, setModelCapsFile } from '../../src/main/model-caps';
import { resolveEnginePolicy } from '../../src/shared/types';
import { priceUSD, pricePerMTok, maxTokensFor } from '../../src/main/glm';

const CAPS_1M: ModelCaps = { id: 'x-1m', keys: ['x-1m'], contextWindow: 1_000_000, maxOutput: 16384, priceIn: 0.07, priceOut: 0.21, supportsVision: false, reasoning: true };
const CAPS_128K: ModelCaps = { id: 'x-128k', keys: ['x-128k'], contextWindow: 128_000, maxOutput: 8192, priceIn: 1, priceOut: 2, supportsVision: false, reasoning: true };

test('匹配:精确 / 带 provider 前缀 / 最长键优先 / 未命中返回 null', () => {
  assert.equal(normalizeModelName('OpenAI/GPT-4o'), 'gpt-4o');
  assert.equal(matchModelCaps('glm-5.2')?.id, 'glm-5.2');
  assert.equal(matchModelCaps('openai/gpt-4o')?.id, 'gpt-4o');
  assert.equal(matchModelCaps('glm-4.6v')?.id, 'glm-4.6v', 'glm-4.6v 必须命中视觉型号而不是 glm-4.6(最长键优先)');
  assert.equal(matchModelCaps('glm-4.6')?.id, 'glm-4.6');
  assert.equal(matchModelCaps('claude-sonnet-4-20250514')?.id, 'claude-sonnet-4');
  assert.equal(matchModelCaps('totally-unknown-model'), null);
  assert.equal(matchModelCaps(''), null);
});

test('预算推导:1M 窗口与历史默认值一致;128K 收紧;hifi 翻倍但不超过窗口', () => {
  const d1m = deriveBudgetFromCaps(CAPS_1M);
  assert.deepEqual(d1m, { foldTriggerTokens: 80_000, foldTargetTokens: 40_000, proactiveCompactTrigger: 160_000, interStepCompactBudget: 30_000, trimBudget: 15_000 });
  const d128 = deriveBudgetFromCaps(CAPS_128K);
  assert.deepEqual(d128, { foldTriggerTokens: 24_000, foldTargetTokens: 12_000, proactiveCompactTrigger: 48_000, interStepCompactBudget: 12_000, trimBudget: 10_000 });
  const dh = deriveBudgetFromCaps(CAPS_1M, { hifi: true });
  assert.equal(dh.foldTriggerTokens, 160_000);
  assert.equal(dh.foldTargetTokens, 80_000);
  assert.ok(dh.proactiveCompactTrigger > 160_000 && dh.proactiveCompactTrigger <= 1_000_000 * 0.8);
  const small = deriveBudgetFromCaps({ contextWindow: 32_000 });
  assert.ok(small.proactiveCompactTrigger <= 32_000 * 0.6, '小窗口的主动压缩线不能超过窗口 60%');
});

test('resolveEnginePolicy:带目录时按窗口推导;不带目录时保持旧行为', () => {
  const p1m = resolveEnginePolicy('direct', 'standard', undefined, undefined, undefined, CAPS_1M);
  assert.equal(p1m.trimBudget, 15_000);
  assert.equal(p1m.interStepCompactBudget, 30_000);
  assert.equal(p1m.truncateThreshold, 4000);
  assert.equal(p1m.foldTriggerTokens, 80_000);
  assert.equal(p1m.foldTargetTokens, 40_000);
  assert.equal(p1m.proactiveCompactTrigger, 160_000);

  const p128 = resolveEnginePolicy('direct', 'standard', undefined, undefined, undefined, CAPS_128K);
  assert.equal(p128.trimBudget, 10_000);
  assert.equal(p128.interStepCompactBudget, 12_000);
  assert.equal(p128.foldTriggerTokens, 24_000);
  assert.equal(p128.proactiveCompactTrigger, 48_000);

  const v2 = resolveEnginePolicy('directV2', 'standard', 1_000_000, 0.08, undefined, CAPS_128K);
  assert.equal(v2.trimBudget, Math.floor(128_000 * 0.08));
  assert.equal(v2.interStepCompactBudget, Math.floor(128_000 * 0.08));
  assert.equal(v2.truncateThreshold, Math.floor(128_000 * 0.08 * 0.15));
  assert.equal(v2.foldTriggerTokens, 24_000);
  assert.equal(v2.proactiveCompactTrigger, 48_000);

  // 不带 caps:旧行为
  const legacy = resolveEnginePolicy('directV2', 'standard', 1_000_000, 0.08, undefined);
  assert.equal(legacy.trimBudget, 80_000);
  assert.equal(legacy.foldTriggerTokens, undefined, '旧路径不注入折叠线(AgentLoop 用 80K 常量兜底)');

  // 步间预算为 0 的引擎保持 0
  assert.equal(resolveEnginePolicy('claudeCode', 'standard', undefined, undefined, undefined, CAPS_1M).interStepCompactBudget, 0);
});

test('resolveModelCaps:内置命中 / 未知兜底 / 用户覆盖优先', () => {
  const glm = resolveModelCaps('glm-5.2');
  assert.equal(glm.matched, true);
  assert.equal(glm.source, 'builtin');
  assert.equal(glm.contextWindow, 1_000_000);
  const unknown = resolveModelCaps('mystery-model-x');
  assert.equal(unknown.matched, false);
  assert.equal(unknown.source, 'fallback');
  assert.equal(unknown.contextWindow, 1_000_000, '兜底窗口来自设置 v2ModelWindow(默认 1M)');
  assert.equal(unknown.maxOutput, 8192);
  assert.ok(listModelCaps().length >= BUILTIN_MODEL_CAPS.length);

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kinet-caps-')), 'model-caps.json');
  fs.writeFileSync(file, JSON.stringify({
    models: [
      { id: 'my-custom', keys: ['my-custom'], contextWindow: 64_000, maxOutput: 4_096, priceIn: 1.5, priceOut: 3, supportsVision: true, reasoning: false },
      { id: 'glm-5.2', keys: ['glm-5'], contextWindow: 500_000, maxOutput: 16_384, priceIn: 0.05, priceOut: 0.2 },
    ],
  }));
  setModelCapsFile(file);
  try {
    const mine = resolveModelCaps('my-custom');
    assert.equal(mine.source, 'user');
    assert.equal(mine.contextWindow, 64_000);
    const overridden = resolveModelCaps('glm-5.3');
    assert.equal(overridden.contextWindow, 500_000, '用户覆盖了 glm-5* 键');
    assert.equal(overridden.source, 'user');
  } finally {
    setModelCapsFile(null);
  }
});

test('价格与最大输出:命中目录按模型走(Claude 不再按 GLM 价),未知模型保持旧兜底', () => {
  const claude = pricePerMTok('claude-sonnet-4');
  assert.equal(claude.inPerM, 3);
  assert.equal(claude.outPerM, 15);
  assert.equal(pricePerMTok('glm-5.2').inPerM, 0.07);
  assert.ok(Math.abs(priceUSD('claude-sonnet-4', 1_000_000, 0) - 3) < 1e-9);
  assert.ok(Math.abs(priceUSD('glm-5.2', 0, 1_000_000) - 0.21) < 1e-9);
  // 缓存计价:cacheRead 按 10%、cacheCreation 按 125%
  assert.ok(Math.abs(priceUSD('claude-sonnet-4', 1_000_000, 0, 1_000_000, 0) - 0.3) < 1e-9);
  assert.equal(maxTokensFor('claude-sonnet-4'), 64_000);
  assert.equal(maxTokensFor('glm-5.2'), 16_384);
  assert.equal(maxTokensFor('totally-unknown'), 8_192);
  const unk = pricePerMTok('totally-unknown');
  assert.equal(unk.source, 'default');
});

run();
