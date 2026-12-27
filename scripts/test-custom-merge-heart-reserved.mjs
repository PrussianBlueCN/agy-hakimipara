import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createExtensionManager } from '../src/extensions-loader.js';
import { createExtensionMarket, MARKET_SCHEMA_VERSION, SOURCE_FILE } from '../src/extension-market.js';

const heart = 'hakimi-heart';
const ordinary = 'other-plugin';
const command = "export default { id:'other-plugin', commands:{ '/ok': () => ({reply: 'ok'}) } };";
const originalConfig = { hints: false, dreams: true, share: false, oldSetting: 'retained' };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

async function fixture(t, sandbox, previouslyDisabled = false) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-heart-reserved-'));
  const extensionsDir = path.join(stateDir, 'extensions');
  const pluginDir = path.join(extensionsDir, heart);
  const configFile = path.join(stateDir, 'extensions-config.json');
  const preferenceFile = path.join(stateDir, 'extensions-state.json');
  const legacyFile = path.join(pluginDir, '.hakimi-cache', 'heart-v1.json');
  const entry = path.join(pluginDir, 'index.mjs');
  let manager;
  t.after(async () => {
    await manager?.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  write(legacyFile, { old: 'untouched' });
  write(configFile, { configs: { [heart]: originalConfig } });
  if (previouslyDisabled) write(preferenceFile, { disabled: [heart] });
  write(path.join(pluginDir, 'extension.json'), { id: heart, version: '1.0.0' });
  write(path.join(pluginDir, SOURCE_FILE), { id: heart, version: '1.0.0' });
  // An imported MOD would fail even before the first hook. The reservation
  // has to reach the worker and the in-process loader before module import.
  fs.writeFileSync(entry, "throw Error('old heart was imported');");
  fs.writeFileSync(path.join(extensionsDir, ordinary + '.mjs'), command);
  const restart = async (reservedIds = [heart]) => {
    await manager?.close();
    manager = createExtensionManager({ extensionsDir, stateDir, sandbox, reservedIds });
    await manager.init();
    return manager;
  };
  const verifyFiles = () => {
    assert.deepEqual(read(configFile).configs[heart], originalConfig);
    assert.deepEqual(read(legacyFile), { old: 'untouched' });
    assert.equal(fs.existsSync(path.join(extensionsDir, '.trash')), false);
  };
  return { stateDir, entry, preferenceFile, verifyFiles, restart, manager: await restart() };
}

async function checkIsolation(manager) {
  const record = manager.list().find(x => x.id === heart);
  assert.equal(record.reserved, true);
  assert.equal(record.enabled, false);
  assert.equal(record.loadFailed, false);
  assert.deepEqual(record.config, {});
  assert.equal(manager.canRunTick(heart), false);
  assert.equal((await manager.runCommand('/心 开启')).handled, false);
  assert.equal((await manager.runCommand('/heart', {}, { extensionId: heart })).handled, false);
  assert.equal((await manager.testCommand(heart, '/heart')).ok, false);
  assert.equal((await manager.runAction(heart, 'panel')).ok, false);
  assert.equal((await manager.getSetupGuide(heart)).ok, false);
  const ctx = { isOwnerSession: true, sessionKey: 'private:10001' };
  const wake = await manager.runHook('onBeforeWake', ctx, { heartOnly: true, heartSnapshot: { enabled: true, linked: true } });
  assert.deepEqual(wake.extraPrompts, []);
  assert.deepEqual((await manager.runHook('onTick', {}, { tickAllowlist: [heart] })).deliveries, []);
  assert.equal(await manager.hasHook('onAfterReply'), false);
  assert.equal((await manager.runCommand('/ok')).reply, 'ok');
}

for (const sandbox of [false, true]) for (const disabled of [false, true]) {
  test('heart reload, restart and rollback, sandbox=' + sandbox + ', disabled=' + disabled, async t => {
    const { manager, entry, restart, preferenceFile, verifyFiles } = await fixture(t, sandbox, disabled);
    await checkIsolation(manager);
    assert.equal(manager.setEnabled(heart, true).status, 409);
    assert.equal(manager.setEnabled(heart, false).status, 409);
    assert.equal((await manager.updateConfig(heart, { hints: true })).status, 409);
    assert.equal(manager.purgeState(heart), false);
    assert.equal(manager.setEnabled(ordinary, false).ok, true);
    assert.deepEqual(read(preferenceFile).disabled, disabled ? [heart, ordinary] : [ordinary]);
    assert.equal(manager.setEnabled(ordinary, true).ok, true);
    assert.deepEqual(read(preferenceFile).disabled, disabled ? [heart] : []);
    assert.equal((await manager.updateConfig(ordinary, { custom: 1 })).ok, true);
    fs.writeFileSync(entry, `export default {
      id: 'hakimi-heart',
      commands: { '/heart': () => ({ reply: 'legacy' }) },
      hooks: {
        onBeforeWake: () => ({ extraPrompt: 'legacy' }),
        onAfterReply: () => ({}),
        onTick: () => ({ deliveries: [] }),
      },
    };`);
    await manager.reload({ changedEntry: heart, warm: true });
    await checkIsolation(manager);
    await checkIsolation(await restart());
    const rolledBack = await restart([]);
    assert.equal(rolledBack.list().find(x => x.id === heart).enabled, !disabled);
    assert.deepEqual(rolledBack.getConfig(heart), originalConfig);
    assert.equal((await rolledBack.runCommand('/heart')).handled, !disabled);
    verifyFiles();
  });
}

test('market cannot install, upgrade, move or purge the reserved legacy archive', async t => {
  const { manager, stateDir, verifyFiles } = await fixture(t, false);
  write(path.join(stateDir, 'index.json'), {
    schema: MARKET_SCHEMA_VERSION, modules: [{ id: heart, version: '2.0.0', capabilities: [] }],
  });
  const market = createExtensionMarket({
    extensionManager: manager, localCatalogDir: stateDir,
    getConfig: () => ({ extensions: { market: { sourceMode: 'local' } } }),
    fetcher: () => assert.fail('test must stay offline'),
  });
  assert.equal((await manager.createScaffold({ id: heart })).status, 409);
  assert.equal((await market.install(heart)).status, 409);
  const upload = { files: [{ path: heart + '.mjs', contentBase64: Buffer.from(command.replace(ordinary, heart)).toString('base64') }] };
  assert.equal((await market.installLocal(upload, { overwrite: true, confirmCapabilities: true })).status, 409);
  const listing = await market.list();
  assert.match(listing.list.find(x => x.id === heart).blocked, /内置/);
  assert.equal(listing.updatesCount, 0);
  const batch = await market.updateAll();
  assert.deepEqual(batch.skipped.map(x => x.id), [heart]);
  assert.deepEqual(batch.updated, []);
  assert.equal((await market.remove(heart, { allowLocal: true, purge: true })).status, 409);
  verifyFiles();
});
