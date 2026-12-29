import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { buildWakeImagePrompt } from '../src/bridge/wake-image-prompt.js';

test('QQ 连发保护通过控制台独立保存，原有等待、追问和其他平台设置不丢失', async t => {
  const ROOT = mkdtempSync(path.join(tmpdir(), 'hakimi-qq-merge-'));
  t.after(() => rmSync(ROOT, { recursive: true, force: true }));
  const file = path.join(ROOT, 'config.json');
  const write = (name, data) => writeFileSync(name, JSON.stringify(data));
  const read = name => JSON.parse(readFileSync(name, 'utf8'));
  const { loadConfig } = createConfigAndTokenGuard({
    ROOT, log() {}, setRoleInjectMaxChars() {}, safeResolveAgyBinary: value => value,
  });
  const old = {
    messageMergeEnabled: true, directBatchWindowMs: 500, messageMergeWaitMs: 800,
    privateMessageMergeWaitMs: 500, messageMergeMaxWaitMs: 10000,
  };
  for (const flag of [undefined, false, true, 1, 'true', null]) {
    write(file, { socialV2: { wake: { ...old, qqConversationMerge: flag } } });
    assert.equal(loadConfig().socialV2.wake.qqConversationMerge, flag === true);
  }
  const cfg = loadConfig();
  const route = createSocialV2WakeAndWaitRoutes({
    ROOT, cfg, log() {}, atomicWriteJson: write, readConfigObject: read,
  });
  for (const [patch, expected] of [
    [{ qqConversationMerge: true }, true], [{ recommendedQuestion: false }, true],
    [{ qqConversationMerge: 'true' }, false], [{ qqConversationMerge: true }, true],
    [{ qqConversationMerge: false }, false],
  ]) {
    let response;
    await route({ method: 'POST' }, {}, { pathname: '/api/socialV2/config' }, {
      readBody: async () => ({ wake: patch, activePreset: '' }), sendJson: value => { response = value; },
    });
    assert.equal(response.ok, true);
    for (const result of [cfg, read(file), loadConfig()]) {
      const w = result.socialV2.wake;
      assert.equal(w.qqConversationMerge, expected);
      for (const [k, v] of Object.entries(old)) assert.equal(w[k], v, k);
    }
  }
});

test('工作室改图提示区分同条附图与分开发出的指令', () => {
  const { imageGenLine } = buildWakeImagePrompt({
    studioCfg: { provider: 'flow' }, hasStudioTool: true, effectiveNeedsImageGen: true,
    effectiveDeliveryOnly: false, providerActive: true, contextQuery: '帮我把这张图变成水彩画',
  });
  assert.match(imageGenLine, /同条消息附图.*明确要求改图.*referenceMessageIds 可用同一 ID/);
  assert.match(imageGenLine, /分开发时勿用参考图或引用的 ID 代替指令 ID/);
});
