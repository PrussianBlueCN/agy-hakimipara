import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createExtensionMarket } from '../src/extension-market.js';

function fixture(t, extensions) {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimipara-market-reload-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const configPath = path.join(ROOT, 'config.json');
  const write = data => fs.writeFileSync(configPath, JSON.stringify(data));
  write({ extensions });
  const guard = createConfigAndTokenGuard({
    ROOT, log() {}, setRoleInjectMaxChars() {}, safeResolveAgyBinary: value => value,
  });
  const market = createExtensionMarket({
    extensionManager: { extensionsDir: path.join(ROOT, 'extensions'), list: () => [] },
    getConfig: () => guard.loadConfig(),
    saveMarketConfig(next) {
      const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      disk.extensions.market = next;
      write(disk);
    },
    fetcher: () => assert.fail('Loading market settings must not fetch a catalog'),
  });
  return { guard, market };
}

test('market preferences survive a fresh bridge config read without changing scheduling', t => {
  const scheduler = { enabled: true, allowedExtensions: ['reminders'] };
  const { guard, market } = fixture(t, { scheduler });
  assert.equal(market.getMarketConfig().sourceMode, 'auto');
  assert.equal(market.getMarketConfig().allowRemoteImages, true);
  assert.equal(market.updateMarketConfig({ sourceMode: 'local', allowRemoteImages: false }).ok, true);
  assert.equal(market.getMarketConfig().activeUrl, 'local');
  assert.equal(market.getMarketConfig().allowRemoteImages, false);
  const registryUrl = 'https://fixture.invalid/index.json';
  assert.equal(market.updateMarketConfig({ sourceMode: 'custom', registryUrl }).ok, true);
  assert.equal(market.getMarketConfig().activeUrl, registryUrl);
  assert.deepEqual(guard.loadConfig().extensions, {
    scheduler, market: { sourceMode: 'custom', registryUrl, allowRemoteImages: false },
  });
});

test('market settings cannot grant scheduling or bypass source validation', t => {
  const ids = Array.from({ length: 10 }, (_, i) => 'plugin-' + i);
  const { guard, market } = fixture(t, {
    scheduler: { enabled: 'true', allowedExtensions: ids },
    market: { sourceMode: 'unknown', registryUrl: 'file:///catalog.json', scheduler: { enabled: true } },
    autoInstall: true,
  });
  const loaded = guard.loadConfig().extensions;
  assert.deepEqual(loaded.scheduler, { enabled: false, allowedExtensions: ids.slice(0, 8) });
  assert.equal(loaded.market.scheduler, undefined);
  assert.equal(loaded.autoInstall, undefined);
  assert.equal(market.getMarketConfig().sourceMode, 'auto');
  assert.equal(market.getMarketConfig().registryUrl, '');
});
