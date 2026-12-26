import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { generateImageWithCodex } from '../src/codex-imagegen.js';
import { createRefImageStore, generateImageViaOpenAiCompat } from '../src/ref-image-lib.js';

test('工作室切换引擎时保留限额，单独修改限额时保留 Flow 和已保存密钥', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'studio-settings-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createRefImageStore({ rootDir });
  store.updateStudioConfig({
    apiKey: 'mock-only', cooldownSec: 5, maxPerHourPerSession: 7,
    imagegenGuard: { whitelistEnabled: true, ownerExempt: false, allowGroups: ['123456'] },
  });

  // 执行整个视图脚本，通过实际表单事件读写临时工作室配置。
  const controls = new Map();
  function control(id) {
    if (!/^(?:studio|agyStudio|refOutfit)/.test(id)) return null;
    if (!controls.has(id)) controls.set(id, {
      value: '', checked: false,
      addEventListener(event, handler) { this[event] = handler; },
    });
    return controls.get(id);
  }
  let failed = false;
  const ui = vm.createContext({
    document: { getElementById: control, querySelectorAll: () => [] },
    window: {}, showConsoleToast() {},
    async api(url, method, body) {
      assert.equal(url, '/api/ref-images/studio-config');
      if (failed) return { ok: false };
      const config = method === 'POST'
        ? store.updateStudioConfig(body)
        : store.getStudioConfig({ maskSecret: true });
      return { ok: true, config };
    },
  });
  const view = new URL('../public/views/studio-and-shared-ops.js', import.meta.url);
  vm.runInContext(await readFile(view, 'utf8'), ui, { filename: view.pathname });
  await ui.loadAgyStudioConfig();
  assert.equal(control('studioProvider').value, 'flow');
  assert.equal(control('studioApiKey').value, '');
  assert.equal(control('studioIgCooldownSec').value, '5');
  assert.equal(control('studioIgHourlyLimit').value, '7');

  control('studioIgCooldownSec').value = '0';
  control('agyStudioSettingsDetails').input();
  assert.equal(control('studioPreviewBtn').disabled, true);
  await ui.loadAgyStudioConfig();
  assert.equal(control('studioIgCooldownSec').value, '0');
  await control('studioSaveCfgBtn').click();
  const { provider, apiKey, imagegenGuard } = store.getStudioConfig();
  assert.equal(provider, 'flow');
  assert.equal(apiKey, 'mock-only');
  assert.equal(imagegenGuard.sessionCooldownSec, 0);
  assert.equal(imagegenGuard.sessionHourlyLimit, 7);
  assert.equal(imagegenGuard.whitelistEnabled, true);
  assert.equal(imagegenGuard.ownerExempt, false);
  assert.deepEqual(imagegenGuard.allowGroups, ['123456']);

  control('studioProvider').value = 'agy-cli';
  control('agyStudioSettingsDetails').input();
  await control('studioSaveCfgBtn').click();
  assert.equal(store.getStudioConfig().provider, 'agy-cli');
  assert.deepEqual(store.getStudioConfig().imagegenGuard, imagegenGuard);
  failed = true;
  await ui.loadAgyStudioConfig();
  assert.equal(control('studioSaveCfgBtn').disabled, true);
  assert.equal(control('studioPreviewBtn').disabled, true);
});

test('兼容接口的审核错误优先于参考图字段或编辑接口降级', async () => {
  const ref = { buffer: Buffer.from('mock-ref') };
  for (const status of [400, 404, 405, 422, 501]) {
    let calls = 0;
    await assert.rejects(generateImageViaOpenAiCompat({
      baseUrl: 'https://image.example.test', authToken: 'mock-only',
      prompt: 'moon', referenceImages: [ref, ref],
      fetchImpl: async () => {
        calls++;
        return Response.json({ error: { code: 'moderation_blocked', message: 'missing image[]' } }, { status });
      },
    }), { code: 'moderation_blocked', retryable: false });
    assert.equal(calls, 1, 'HTTP ' + status);
  }
});

test('Codex 出图超时不能判作可重试的服务不可用', async t => {
  const spawn = t.mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  }));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(generateImageWithCodex({
    codexBin: process.execPath, prompt: 'moon', timeoutMs: 10, outputDir: os.tmpdir(),
  }), { code: 'outcome_unknown', retryable: false });
  assert.equal(spawn.mock.calls.length, 1);
});
