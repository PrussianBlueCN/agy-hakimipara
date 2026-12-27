import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRE_MANIFEST_SYNC_ITEMS, REQUIRED_RUNTIME_FILES } from '../src/install-manifest.js';
import { createBuiltinHakimiHeart } from '../src/memory/hakimi-heart-core.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const engine = 'src/memory/hakimi-heart-engine.js';
const compat = 'src/memory/hakimi-heart-engine.mjs';
const core = 'src/memory/hakimi-heart-core.js';
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replaceAll('\r\n', '\n');
function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-install-heart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('内置引擎保留独立 MOD 的版权许可和完整函数源码', () => {
  const text = read(engine);
  const license = read('mods/hakimi-heart/LICENSE').trimEnd();
  const source = read('mods/hakimi-heart/heart.mjs');
  const headerEnd = text.indexOf('*/\n');
  assert.ok(text.startsWith('/*') && headerEnd > 0);
  assert.ok(text.slice(0, headerEnd).includes(license));
  assert.equal(text.slice(headerEnd + 3), source);
});

test('仅安装运行清单中的核心文件即可加载，完全不需要用户 MOD 目录', async t => {
  const dir = temporaryDir(t);
  for (const rel of ['package.json', core, engine, compat]) {
    if (rel !== 'package.json') {
      assert.ok(PRE_MANIFEST_SYNC_ITEMS.includes(rel.split('/')[0]));
      assert.ok(REQUIRED_RUNTIME_FILES.some(parts => parts.join('/') === rel), rel);
    }
    const out = path.join(dir, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(root, rel), out);
  }
  assert.equal(fs.existsSync(path.join(dir, 'mods')), false);
  const main = await import(pathToFileURL(path.join(dir, engine)));
  const old = await import(pathToFileURL(path.join(dir, compat)));
  assert.deepEqual(Object.keys(main), Object.keys(old));
  for (const key of Object.keys(main)) assert.equal(main[key], old[key], key);
  const { createBuiltinHakimiHeart: createInstalled } = await import(pathToFileURL(path.join(dir, core)));
  const heart = createInstalled({ stateDir: path.join(dir, 'state') });
  assert.equal(heart.getUiSnapshot().activeCount, 0);
  assert.equal(heart.getUiSnapshot().config.share, false);
  assert.equal(fs.existsSync(heart.dataFile), false);
});

test('损坏的内置存档不能被旧 MOD、控制台保存或主人指令覆盖', t => {
  const dir = temporaryDir(t);
  const file = path.join(dir, 'hakimi-heart.json');
  const legacyModDataFile = path.join(dir, 'heart-v1.json');
  const sessionKey = 'qq:private:13001';
  fs.writeFileSync(legacyModDataFile, JSON.stringify({ old: { enabled: true } }));
  for (const bad of ['{bad', '', '[]', '{}', '{"sessions":[]}', '{"sessions":{"bad":null}}', '{"sessions":{"bad":{}}}']) {
    fs.writeFileSync(file, bad);
    const h = createBuiltinHakimiHeart({ stateDir: dir, legacyModDataFile });
    assert.equal(h.getUiSnapshot().ok, false);
    assert.equal(h.isSessionEnabled(sessionKey), false);
    assert.equal(h.observeMessage({ sessionKey, text: '下次去摄影' }), false);
    assert.equal(h.onBeforeWake({ sessionKey, isOwnerSession: true }).active, false);
    const calls = [];
    const result = h.handleCommand({
      sessionKey, isOwner: true, args: '开启', growth: { command: (...args) => calls.push(args) },
    });
    assert.match(result.reply, /存档/);
    assert.deepEqual(calls, []);
    assert.equal(h.performUiAction({ id: 'old', action: '暂停' }).ok, false);
    assert.throws(() => h.updateConfig({ hints: false }), /存档/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('正常建档可以重启后继续读取，手动暂停也能保留', t => {
  const stateDir = temporaryDir(t);
  const sessionKey = 'qq:private:13001';
  const active = createBuiltinHakimiHeart({ stateDir });
  active.handleCommand({ sessionKey, isOwner: true, args: '开启' });
  const saved = createBuiltinHakimiHeart({ stateDir });
  assert.ok(saved.isSessionEnabled(sessionKey));
  saved.handleCommand({ sessionKey, isOwner: true, args: '暂停' });
  const restored = createBuiltinHakimiHeart({ stateDir }).getUiSnapshot();
  assert.equal(restored.ok, true);
  assert.equal(restored.state.enabled, false);
});
