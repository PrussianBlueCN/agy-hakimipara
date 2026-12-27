// Run with node --test scripts/test-custom-merge-helium.mjs. All discovery and
// turn processes are simulated. No provider request or settings file is needed.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { GEMINI_SETTINGS, HELIUM_LOW_SETTINGS } from '../src/agy/chat-model-routing.js';
import { QuotaRouting } from '../src/quota-routing.js';

const low = 'gemini-helium-low';
const other = 'gemini-4-neon-low';
const fakeKey = 'offline-only-gemini-test-key';
const ok = { response: 'ok' };
const invalid = { error: 'invalid model selection: unknown model gemini-helium-low' };
const daily = { error: { code: 429, message: 'RESOURCE_EXHAUSTED', details: ['RequestsPerDayPerProject'] } };

function fixture({
  api = [other], account = [other, low, 'gemini-helium-high'], overlay = [low],
  model = low, effort = 'low', policy = 'api-first', key = fakeKey, results = [ok],
} = {}) {
  const lists = { api, account, overlay };
  const probes = [], calls = [], events = [], logs = [];
  const routing = new QuotaRouting({ config: { policy }, envKey: key });
  const client = new AgyApiClient({
    backendMode: 'agy-cli', quotaRouting: routing, defaultModel: model, defaultEffort: effort,
    resolveKey: sid => 'qq:private:' + sid, log: m => logs.push(m),
    execFileImpl(_bin, args, { env }, done) {
      const kind = !args.includes('--settings') ? 'account' : args.includes(HELIUM_LOW_SETTINGS) ? 'overlay' : 'api';
      probes.push({ kind, args, key: env.GEMINI_API_KEY });
      const list = lists[kind];
      if (list instanceof Error) return done(list);
      done(null, list.map(id => id + '\t' + id).join('\n'));
    },
    spawnImpl(_bin, args, { env }) {
      const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
      calls.push({ args, key: env.GEMINI_API_KEY, model: arg('--model'), settings: arg('--settings'),
        effort: arg('--effort'), conversation: arg('--conversation') });
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const result = results.shift() ?? { error: 'unexpected extra attempt' };
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-' + calls.length }) + '\n');
        if (result.step) child.stdout.write(JSON.stringify({ event: 'step_update', step_update: result.step }) + '\n');
        child.stdout.write(JSON.stringify({ event: 'result', result: { status: result.error ? 'ERROR' : 'SUCCESS', ...result } }) + '\n');
        child.emit('close', result.error ? 1 : 0);
      });
      return child;
    },
  });
  client._muxConsumers.add({ push: e => events.push(e.payload.event) });
  const run = (sid = '1') => client._runTurn(client._ensureSessionRecord(sid), { promptText: 'hello' });
  const overlayCount = () => probes.filter(p => p.kind === 'overlay').length;
  const checkIsolation = () => {
    for (const probe of probes) {
      assert.equal(probe.key, probe.kind === 'account' ? undefined : fakeKey);
      assert.equal(probe.args.at(-1), 'models');
    }
    for (const call of calls) assert.equal(call.key, call.settings ? fakeKey : undefined);
    const args = [...probes, ...calls].map(item => item.args);
    assert.ok(!JSON.stringify({ args, events, logs, status: client.getChatRoutingStatus() }).includes(fakeKey));
  };
  return { client, routing, probes, calls, events, lists, overlayCount, run, checkIsolation };
}

test('verified low alias is discovered once, delivered on API and excluded from subscription-only discovery', async () => {
  assert.deepEqual(JSON.parse(HELIUM_LOW_SETTINGS), {
    modelProvider: 'gemini',
    customModelsConfig: { customModels: { [low]: {
      modelName: 'gemini-helium', label: low, apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', thinkingLevel: 'low',
    } } },
  });
  const h = fixture({ account: [other], overlay: [low, 'unrelated-custom-model'] });
  const [a, b] = await Promise.all([h.client.fetchChatModels(), h.client.fetchChatModels()]);
  assert.deepEqual(a.models, b.models);
  assert.deepEqual(a.models.find(m => m.id === low).channels, ['api']);
  assert.ok(!a.models.some(m => m.id === 'unrelated-custom-model'));
  assert.equal(h.client.getChatRoutingStatus().next, 'api');
  assert.equal(h.routing.status().api, 0);
  assert.equal(h.probes.length, 3);
  const remote = await h.client.fetchAvailableModels({ subscriptionOnly: true });
  assert.deepEqual(remote.models.map(m => m.id), [other]);
  await h.run();
  assert.equal(h.overlayCount(), 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].model, low);
  assert.equal(h.calls[0].settings, HELIUM_LOW_SETTINGS);
  assert.equal(h.calls[0].effort, undefined);
  assert.equal(h.routing.status().api, 1);
  h.checkIsolation();
});

test('a private model override can opt in after warmup without changing the default or other efforts', async () => {
  const h = fixture({ model: other, results: [ok, ok, ok] });
  await h.client.fetchChatModels();
  assert.equal(h.overlayCount(), 0);
  await h.client.sessions.selectModel({ sessionId: '2', model: 'gemini-helium', reasoningEffort: 'low' });
  await h.run('2');
  await h.run('1');
  await h.client.sessions.selectModel({ sessionId: '3', model: 'gemini-helium-high', reasoningEffort: 'high' });
  await h.run('3');
  assert.deepEqual(h.calls.map(c => [c.model, c.settings]), [
    [low, HELIUM_LOW_SETTINGS], [other, GEMINI_SETTINGS], ['gemini-helium-high', undefined],
  ]);
  assert.equal(h.overlayCount(), 1);
  assert.equal(h.client.defaultModel, other);
  h.checkIsolation();
});

for (const native of [low, 'gemini-helium']) {
  test('refresh replaces the overlay when the native API lists ' + native, async () => {
    const h = fixture({ results: [ok, ok] });
    await h.run();
    h.lists.api = [other, native];
    await h.client.fetchChatModels({ force: true });
    await h.run();
    assert.equal(h.overlayCount(), 1);
    assert.equal(h.calls[1].model, native);
    assert.equal(h.calls[1].settings, GEMINI_SETTINGS);
    assert.equal(h.calls[1].effort, native === low ? undefined : 'low');
    h.checkIsolation();
  });
}

for (const [why, overrides] of [
  ['account-only', { policy: 'account-only' }],
  ['no key', { key: '' }],
  ['failed native probe', { api: new Error('native unavailable') }],
  ['failed overlay probe', { overlay: new Error('overlay unavailable') }],
  ['unexpected alias', { overlay: ['gemini-helium-high'] }],
]) {
  test(why + ' preserves the known subscription path', async () => {
    const h = fixture(overrides);
    await h.run();
    assert.equal(h.overlayCount(), overrides.overlay ? 1 : 0);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].settings, undefined);
    assert.equal(h.calls[0].model, low);
    assert.equal(h.routing.status().api, 0);
    h.checkIsolation();
  });
}

test('an invalid conversation retries with the same alias and one API reservation', async () => {
  const h = fixture({ results: [ok, { error: 'invalid conversation' }, ok] });
  await h.run();
  await h.run();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[1].conversation, 'conv-1');
  assert.equal(h.calls[2].conversation, undefined);
  assert.ok(h.calls.every(call => call.settings === HELIUM_LOW_SETTINGS && call.model === low));
  assert.equal(h.routing.status().api, 2);
  assert.equal(h.events.filter(e => e.type === 'turn/start').length, 2);
  h.checkIsolation();
});

for (const failure of [invalid, daily]) {
  test('API refusal switches cleanly to subscription and avoids repeat attempts: ' + JSON.stringify(failure.error), async () => {
    const h = fixture({ results: [failure, ok, ok] });
    await h.run();
    await h.run();
    assert.deepEqual(h.calls.map(c => c.settings), [HELIUM_LOW_SETTINGS, undefined, undefined]);
    assert.equal(h.calls[1].conversation, undefined);
    assert.equal(h.calls[2].conversation, 'conv-2');
    assert.equal(h.routing.status().api, 1);
    assert.equal(h.routing.status().account, 2);
    assert.equal(h.events.filter(e => e.type === 'turn/start').length, 2);
    assert.equal(h.events.filter(e => e.type === 'turn/end').length, 2);
    h.checkIsolation();
  });
}

test('API-only does not fall back to subscription when the overlay is unavailable', async () => {
  const h = fixture({ policy: 'api-only', overlay: [] });
  await h.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.client.getChatRoutingStatus().modelBlocked, true);
  h.checkIsolation();
});

for (const step of [
  { step_type: 'assistant', text_delta: 'already streaming' },
  { step_type: 'tool', state: 'ACTIVE', tool_name: 'qq_send_message' },
]) {
  test('no subscription replay after ' + step.step_type + ' output on the API route', async () => {
    const h = fixture({ results: [{ ...daily, step }, ok] });
    await h.run();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].settings, HELIUM_LOW_SETTINGS);
    assert.equal(h.events.at(-1).data.reason.kind, 'error');
    h.checkIsolation();
  });
}

test('a stale overlay probe cannot overwrite a refreshed native catalog', async () => {
  const h = fixture();
  const probe = h.client._probeCliModels.bind(h.client);
  let release, ready;
  const probing = new Promise(resolve => { ready = resolve; });
  h.client._probeCliModels = (api, settings) => settings === HELIUM_LOW_SETTINGS
    ? new Promise(resolve => { release = resolve; ready(); })
    : probe(api, settings);
  const stale = h.client.fetchChatModels();
  await probing;
  h.lists.api = [low];
  await h.client.fetchChatModels({ force: true });
  release([{ id: low, name: low }]);
  await stale;
  await h.run();
  assert.equal(h.calls[0].model, low);
  assert.equal(h.calls[0].settings, GEMINI_SETTINGS);
  h.checkIsolation();
});
