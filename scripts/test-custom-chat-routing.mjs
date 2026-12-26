// Offline integration cases for the joint AGY/CLI and HTTP routing layers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';

const model = 'gemini-demo-low';
const apiKey = 'fixture-a';
const ext = {
  autoFallbackOnQuota: true,
  fallbackProvider: 'openai-compat',
  openaiBaseUrl: 'http://127.0.0.1:19998/v1',
  openaiModel: 'http-chat',
  quotaThresholdPercent: 20,
};

function client({ config = {}, envKey = apiKey, ...opts } = {}) {
  return new AgyApiClient({
    backendMode: 'agy-cli', defaultModel: model,
    quotaRouting: new QuotaRouting({ config, envKey }),
    spawnImpl() { throw new Error('unexpected CLI turn'); },
    execFileImpl(_bin, args, { env }, done) {
      const api = args.includes('--settings');
      assert.equal(env.GEMINI_API_KEY, api ? envKey : undefined);
      const models = api ? [model, 'gemini-quick-low'] : [model, 'gemini-demo-high', 'claude-demo'];
      done(null, models.map(id => id + '\t' + id).join('\n'));
    },
    fetchImpl() { throw new Error('unexpected HTTP request'); },
    ...opts,
  });
}

function setPct(api, remainingPercent) {
  api._quotaSnapshot = { ok: true, remainingPercent, checkedAt: Date.now(), model, family: 'gemini' };
}

test('API-first previews do not reserve turns or activate a low AGY threshold', async () => {
  const api = client({ externalApi: ext, config: { dailyLimit: 1 } });
  setPct(api, 5);
  await api.refreshChatCatalogs();
  const snap = api.getLiveStatus();
  assert.equal(snap.quotaRouting.next, 'api');
  assert.equal(snap.quotaRouting.resolvedModel, model);
  assert.deepEqual(snap.quotaRouting.channels, ['api', 'account']);
  assert.equal(snap.quotaFallbackActive, false);
  assert.equal(snap.backend, 'agy-cli');
  assert.equal(snap.quotaPercent, 5);
  assert.equal(api.prewarmSessionForUpcomingTurn('new').reason, 'quota_routing');
  assert.equal(api.routing.status().api, 0);
  assert.equal(api.routing.status().account, 0);
  assert.ok(!JSON.stringify(snap).includes(apiKey));
  // An account-only effort on this session must use the account's own threshold.
  assert.equal(api.getChatRoutingStatus('gemini-demo', 'high').next, 'external');
  assert.equal(api.getChatRoutingStatus('gemini-demo', 'low').next, 'api');
  api.routing.begin('api');
  assert.equal(api.getChatRoutingStatus().next, 'external');
  assert.equal(api.getLiveStatus().quotaFallbackReason, 'threshold');
  assert.equal(api.getLiveStatus().defaultModel, 'http-chat');
  setPct(api, 23);
  assert.equal(api.getChatRoutingStatus().next, 'account');
  assert.equal(api.getLiveStatus().quotaFallbackActive, false);
});

test('an idle fixed session only accelerates a matching subscription turn and exposes routing errors', () => {
  const api = client({ config: { dailyLimit: 1 } });
  const session = api._ensureSessionRecord('idle');
  session.lastBackend = 'agy-cli';
  assert.equal(api.isIdleFixedBackendSession('idle'), false);
  api.routing.begin('api');
  assert.equal(api.isIdleFixedBackendSession('idle'), true);
  api.routing.status = () => { throw new Error('subscription policy failure'); };
  assert.throws(() => api.isIdleFixedBackendSession('idle'), /subscription policy failure/);
});

test('subscription gate follows the model, API cap, circuit and current policy', async () => {
  const api = client({ config: { dailyLimit: 1 } });
  await api.refreshChatCatalogs();
  assert.equal(api.getChatRoutingStatus('claude-demo').next, 'account');
  assert.equal(api.getChatRoutingStatus('gemini-demo', 'high').next, 'account');
  assert.equal(api.getChatRoutingStatus('gemini-demo', 'low').next, 'api');
  const blocked = api.getChatRoutingStatus('gemini-missing');
  assert.equal(blocked.modelBlocked, true);
  assert.equal(blocked.resolvedModel, '');
  api.routing.begin('api');
  assert.equal(api.getChatRoutingStatus().next, 'account');
  assert.equal(api.getChatRoutingStatus('gemini-quick-low').next, '');
  api._circuitKind = 'rate_limit';
  api._circuitUntil = Date.now() + 60000;
  assert.equal(api.getChatRoutingStatus().next, '');
  api.routing.configure({ policy: 'api-first', dailyLimit: 0 });
  assert.equal(api.getChatRoutingStatus().next, 'api');
  const account = client({ externalApi: ext, config: { policy: 'account-only' } });
  setPct(account, 3);
  assert.equal(account.getChatRoutingStatus().next, 'account');
  assert.equal(account.getLiveStatus().quotaFallbackActive, false);
});

test('API cooldown keeps AGY account fallback distinct from the circuit-triggered HTTP fallback', () => {
  const api = client({ externalApi: ext });
  api._circuitUntil = Date.now() + 60000;
  api._circuitKind = 'rate_limit';
  assert.equal(api.getChatRoutingStatus().next, 'api');
  assert.equal(api.getLiveStatus().quotaFallbackActive, false);
  api.routing.begin('api').fail('429 Too Many Requests');
  const snap = api.getLiveStatus();
  assert.equal(snap.quotaRouting.next, 'external');
  assert.equal(snap.quotaFallbackReason, 'rate_limit');
  assert.equal(snap.quotaFallbackBackend, 'openai-compat');
  api._circuitKind = 'fatal_auth';
  assert.equal(api.getChatRoutingStatus().next, '');
});

test('an explicit API outage persists through restart, then returns to API-first', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-outage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-20T20:00:00Z');
  t.mock.method(Date, 'now', () => now); // Keep the simulated restart in one Pacific quota day.
  const boot = () => new QuotaRouting({ dir, envKey: apiKey });
  const routing = boot();
  routing.begin('api', now).fail('503 UNAVAILABLE', now, false, true);
  const restored = boot();
  const status = restored.status(false, now + 1);
  assert.equal(status.reason, 'unavailable');
  assert.equal(status.next, 'account');
  assert.equal(status.until, now + 60_000);
  assert.equal(restored.status(false, now + 60_000).next, 'api');
  assert.ok(!fs.readFileSync(path.join(dir, 'quota-usage.json'), 'utf8').includes(apiKey));
});

test('live snapshot separates current execution from the next request and clears completed state', () => {
  const api = client({ config: { model: 'gemini-override', dailyLimit: 1 } });
  assert.equal(api.getChatRoutingStatus().resolvedModel, 'gemini-override');
  const s = api._ensureSessionRecord('active');
  s.running = true;
  s.lastBackend = 'client-ls';
  s.activeTurn = { activeBackend: 'gemini-cli', activeModel: 'gemini-override', activeEffort: 'low' };
  api.routing.begin('api');
  const snap = api.getLiveStatus();
  assert.equal(snap.quotaRouting.next, 'account');
  assert.equal(snap.sessions[0].activeBackend, 'gemini-cli');
  assert.equal(snap.sessions[0].activeModel, 'gemini-override');
  assert.equal(snap.sessions[0].activeEffort, 'low');
  s.activeTurn.finished = true;
  assert.equal(api.getLiveStatus().sessions[0].activeBackend, '');
});

test('late HTTP model lists cannot replace the subscription cache after a mode change', async () => {
  let release;
  const api = client({
    backendMode: 'openai-compat', externalApi: ext,
    fetchImpl() { return new Promise(resolve => { release = resolve; }); },
  });
  assert.equal(api.getChatRoutingStatus().next, 'external');
  const pending = api.fetchChatModels({ force: true });
  assert.equal(typeof release, 'function');
  api.setBackendMode('agy-cli');
  const account = await api.fetchAvailableModels({ subscriptionOnly: true });
  assert.ok(account.models.some(m => m.id === 'claude-demo'));
  release(Response.json({ data: [{ id: 'http-only' }] }));
  assert.ok((await pending).models.some(m => m.id === 'http-only'));
  assert.deepEqual(await api.fetchAvailableModels({ subscriptionOnly: true }), account);
  assert.equal(api.getChatRoutingStatus().next, 'api');
});

test('a model probe that predates a routing change cannot publish its obsolete API catalog', async () => {
  let finishOld;
  const api = client({
    execFileImpl(_bin, args, _options, done) {
      if (!args.includes('--settings')) return done(null, 'claude-demo\tClaude Demo');
      if (!finishOld) {
        finishOld = () => done(null, 'gemini-old\tGemini Old');
        return;
      }
      done(null, 'gemini-new\tGemini New');
    },
  });
  const pending = api.refreshChatCatalogs();
  api.routing.configure({ policy: 'api-first', model: 'gemini-new' });
  finishOld();
  await pending;
  assert.equal(api.getChatRoutingStatus().next, 'api');
  assert.equal(api.getChatRoutingStatus().resolvedModel, 'gemini-new');
  const fresh = await api.fetchChatModels();
  assert.deepEqual(fresh.models.map(m => m.id), ['claude-demo', 'gemini-new']);
});

test('RPC chat models include both catalogs but remote tasks see only the subscription', async () => {
  const api = client();
  const catalog = await api.callUnary('session.modelCatalog', {});
  const models = catalog.result.value.groups[0].models;
  assert.deepEqual(models.find(m => m.id === 'gemini-quick-low').channels, ['api']);
  assert.deepEqual(models.find(m => m.id === 'claude-demo').channels, ['account']);
  assert.ok(!(await api.fetchAvailableModels({ subscriptionOnly: true })).models.some(m => m.id === 'gemini-quick-low'));
  const session = api._ensureSessionRecord('paused');
  session.running = true;
  await api.sessions.prompt({ sessionId: 'paused', text: 'look', hasWakeImages: true, rawEnvelope: true });
  assert.equal(session.queue[0].hasWakeImages, true);
  assert.equal(session.queue[0].rawEnvelope, true);
});
