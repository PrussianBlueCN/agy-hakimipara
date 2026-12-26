import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createQzoneImageResolver } from '../src/bridge/qzone-studio.js';
import { createImagegenGuard } from '../src/imagegen-guard.js';
import { DEFAULT_QZONE_CONFIG } from '../src/qzone-client.js';
import { generateFlowFirst } from '../src/studio-image.js';

function fixture(t) {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'qzone-studio-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const outputPath = path.join(ROOT, 'cat-workspace', 'codex-out', 'image.png');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, Buffer.from('89504e470d0a1a0a', 'hex'));
  const cfg = { qzone: { enabled: true }, agy: { test: true } };
  const store = {};
  const calls = [], logs = [];
  const ctx = {
    ROOT, getCfg: () => cfg, refImageStore: store, log: text => logs.push(text),
    pickGalleryQzoneImage: () => { calls.push('gallery'); return outputPath; },
    resolveSelfAvatarPath: () => { calls.push('selfie'); return outputPath; },
  };
  return { ctx, cfg, store, calls, logs, outputPath };
}

test('关闭空间优先于过期配置和强制配图，既不读图库也不调用工作室', async t => {
  const { ctx, cfg, store, calls, outputPath } = fixture(t);
  cfg.qzone = DEFAULT_QZONE_CONFIG;
  store.getStudioConfig = () => calls.push('studio');
  const resolve = createQzoneImageResolver(ctx, async () => calls.push('generate'));
  for (const postImageMode of ['dynamic', 'gallery', 'selfie']) {
    assert.deepEqual(await resolve({ qCfg: { enabled: true, postImageMode } }), []);
  }
  assert.deepEqual(await resolve({ forceDynamic: true }), []);
  cfg.qzone = { enabled: true };
  assert.deepEqual(await resolve({ qCfg: { enabled: false }, forceDynamic: true }), []);
  assert.deepEqual(await resolve({ qCfg: { linkStudioSelfie: false } }), []);
  assert.deepEqual(calls, []);
  for (const postImageMode of ['selfie', 'gallery']) {
    assert.deepEqual(await resolve({ qCfg: { postImageMode } }), [outputPath]);
  }
  assert.deepEqual(calls, ['selfie', 'gallery']);
});

test('空间使用默认 Flow 2.1 1K，自设参考图与场景保留，文案不改模型', async t => {
  const { ctx, store, cfg, outputPath, calls } = fixture(t);
  store.getSelfEntry = () => ({ id: 'self', name: '自设' });
  store.readFileBuffer = id => { calls.push(id); return { buffer: fs.readFileSync(outputPath) }; };
  let request;
  const resolve = createQzoneImageResolver(ctx, async (studio, input) => {
    request = { studio, input };
    return { outputPath };
  });
  const opts = { content: 'NB3 2K', slot: { scene: '秋雨', mood: '轻松' }, studioText: '小猫' };
  assert.deepEqual(await resolve(opts), [outputPath]);
  const { studio, input } = request;
  assert.equal(studio.provider, 'flow');
  assert.deepEqual([input.model, input.resolution, input.shape, input.fallback], ['nb2.1', '1K', '1:1 square', true]);
  assert.equal(input.agyConfig, cfg.agy);
  assert.equal(input.dataDir, ctx.ROOT);
  assert.equal(input.outputDir, path.dirname(outputPath));
  assert.match(input.prompt, /NB3 2K.*秋雨.*轻松.*小猫/);
  assert.equal(input.referenceImages[0].label, '自设');
  store.getStudioConfig = () => ({ autoSelfRefInImages: false });
  await resolve({ qCfg: { postImageMode: 'none' }, forceDynamic: true, imagePrompt: '蓝天' });
  assert.match(request.input.prompt, /^蓝天/);
  assert.deepEqual(request.input.referenceImages, []);
  assert.deepEqual(calls, ['self']);
});

test('仅明确不可用时逐级兜底，审核、未知结果和无有效文件均不换图', async t => {
  const { ctx, store, calls, logs, outputPath } = fixture(t);
  store.imagegenGuard = createImagegenGuard({ getConfig: () => ({ globalDailyLimit: 1 }) });
  const attempt = (provider, error) => async () => {
    calls.push(provider);
    if (error) throw Object.assign(new Error('private error detail'), { code: error });
    return { outputPath };
  };
  for (const [flow, agy, codex, expected] of [
    ['moderation_blocked', null, null, ['flow']],
    ['outcome_unknown', null, null, ['flow']],
    ['timeout', null, null, ['flow']],
    ['flow_unavailable', 'moderation_blocked', null, ['flow', 'agy']],
    ['flow_unavailable', 'outcome_unknown', null, ['flow', 'agy']],
    ['flow_unavailable', 'agy_unavailable', 'outcome_unknown', ['flow', 'agy', 'codex']],
    ['flow_unavailable', 'agy_unavailable', null, ['flow', 'agy', 'codex']],
  ]) {
    calls.length = 0;
    const resolve = createQzoneImageResolver(ctx, (_, input) => generateFlowFirst(input,
      attempt('flow', flow), attempt('agy', agy), attempt('codex', codex)));
    const success = expected.includes('codex') && !codex;
    assert.deepEqual(await resolve(), success ? [outputPath] : []);
    assert.deepEqual(calls, expected);
    assert.equal(store.imagegenGuard.getStats().globalUsedToday, Number(success));
  }
  calls.length = 0;
  const resolve = createQzoneImageResolver(ctx, async () => { calls.push('generate'); return {}; });
  assert.deepEqual(await resolve(), []);
  assert.deepEqual(calls, []); // Already spent the sole reservation on the successful generation.
  store.imagegenGuard.resetAll();
  assert.deepEqual(await resolve(), []);
  assert.deepEqual(calls, ['generate']);
  assert.equal(store.imagegenGuard.getStats().globalUsedToday, 0);
  assert.match(logs.join(' '), /审核拦截/);
  assert.match(logs.join(' '), /结果未确认/);
  assert.doesNotMatch(logs.join(' '), /private error detail/);
});

test('显式指定的工作室引擎只按原配置调用一次，关停后不采用返回的图片', async t => {
  const { ctx, store, cfg, calls, outputPath } = fixture(t);
  cfg.studioImage = { provider: 'flow' };
  const providers = ['agy-cli', 'codex', 'comfyui', 'openai-compat', 'agy-native'];
  const resolve = createQzoneImageResolver(ctx, async (studio, input) => {
    calls.push([studio.provider, input.model, input.resolution]);
    throw new Error('unavailable');
  });
  for (const provider of providers) {
    store.getStudioConfig = ({ maskSecret }) => ({ provider: maskSecret ? 'flow' : provider });
    assert.deepEqual(await resolve(), []);
  }
  assert.deepEqual(calls, providers.map(p => [p, undefined, undefined]));
  const disableDuringGeneration = createQzoneImageResolver(ctx, async () => {
    cfg.qzone.enabled = false;
    return { outputPath };
  });
  assert.deepEqual(await disableDuringGeneration(), []);
  assert.equal(cfg.qzone.enabled, false);
});
