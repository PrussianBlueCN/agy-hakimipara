import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyApiClient, buildAgyCliEnv } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';

test('Windows AGY children strip case-insensitive Gemini credentials and disable background updates', () => {
  const baseEnv = Object.freeze({
    GEMINI_API_KEY: 'unused', Gemini_Api_Key: 'unused', Google_Gemini_Base_Url: 'unused',
    agy_cli_disable_auto_update: 'false', KEEP: 'yes',
  });
  const env = buildAgyCliEnv({ platform: 'win32', baseEnv, injectSystemProxy: false });
  assert.equal(env.KEEP, 'yes');
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(env.agy_cli_disable_auto_update, undefined);
  assert.equal(Object.keys(env).some(k => /^(?:gemini_api_key|google_gemini_base_url)$/i.test(k)), false);
  assert.equal(baseEnv.Gemini_Api_Key, 'unused');
});

// In-memory CLI and HTTP responses. No external calls, model probes or live sessions.
function fixture(results = [], policy = 'api-first') {
  const cli = [], http = [], events = [], selected = [];
  const routing = new QuotaRouting({ config: { policy }, envKey: 'offline-test-value' });
  const api = new AgyApiClient({
    backendMode: 'agy-cli', warmPoolEnabled: false, quotaRouting: routing,
    defaultModel: 'gemini-test-low',
    externalApi: {
      openaiBaseUrl: 'https://api.example.com', openaiModel: 'fallback-test',
      openaiApiKey: 'fixture-b', autoFallbackOnQuota: true, fallbackProvider: 'openai-compat',
    },
    spawnImpl(_bin, args, { env }) {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      cli.push({ args, api: Boolean(env.GEMINI_API_KEY), backend: session.activeTurn.activeBackend });
      const result = results.shift();
      assert.ok(result, 'unexpected CLI retry');
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'fixture-' + cli.length }) + '\n');
        child.stdout.write(JSON.stringify({ event: 'result', result }) + '\n');
        child.emit('close', result.error ? 1 : 0);
      });
      return child;
    },
    async fetchImpl(_url, opts) {
      const { model } = JSON.parse(opts.body);
      const { activeBackend, activeModel } = session.activeTurn;
      http.push({ model, activeBackend, activeModel });
      return Response.json({ model, choices: [{ message: { content: 'mock reply' } }] });
    },
  });
  api._muxConsumers.add({ push: envelope => events.push(envelope.payload.event) });
  const session = api._ensureSessionRecord('isolated-test');
  api._selectTurnBackend = async model => {
    selected.push(model);
    return 'openai-compat';
  };
  return { cli, http, events, selected, routing, api, session,
    run: () => api._runTurn(session, { promptText: 'offline' }) };
}

test('HTTP threshold fallback checks the selected model without charging a subscription turn', async () => {
  const h = fixture([], 'account-only');
  await h.run();
  assert.deepEqual(h.selected, ['gemini-test-low']);
  assert.equal(h.cli.length, 0);
  assert.deepEqual(h.http, [{ model: 'fallback-test', activeBackend: 'openai-compat', activeModel: 'fallback-test' }]);
  assert.equal(h.routing.status().account, 0);
  assert.equal(h.routing.status().api, 0);
  assert.equal(h.events.at(-1).data.reason.kind, 'completed');
});

test('API exhaustion followed by HTTP fallback stays in a single turn without duplicate reservations', async () => {
  const h = fixture([{ status: 'ERROR', error: '429 RESOURCE_EXHAUSTED' }]);
  await h.run();
  assert.equal(h.cli.length, 1);
  assert.equal(h.cli[0].backend, 'gemini-cli');
  assert.equal(h.cli[0].api, true);
  assert.deepEqual(h.selected, ['gemini-test-low']);
  assert.equal(h.http.length, 1);
  assert.equal(h.routing.status().api, 1);
  assert.equal(h.routing.status().account, 0);
  const starts = h.events.filter(e => e.type === 'turn/start');
  const ends = h.events.filter(e => e.type === 'turn/end');
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].data.reason.kind, 'completed');
  assert.equal(ends[0].data.turnId, starts[0].data.turnId);
  assert.equal(h.session.turnSeq, 1);
});

test('an explicit 503 before output pauses Gemini and switches to the subscription exactly once', async () => {
  const h = fixture([
    { status: 'ERROR', error: { code: 503, status: 'UNAVAILABLE', message: 'service busy' } },
    { status: 'SUCCESS', response: 'ok' },
  ]);
  h.api._selectTurnBackend = async () => 'agy-cli';
  await h.run();
  assert.deepEqual(h.cli.map(c => c.api), [true, false]);
  assert.equal(h.cli[1].args.includes('--conversation'), false);
  assert.equal(h.routing.status().reason, 'unavailable');
  assert.equal(h.routing.status().api, 1);
  assert.equal(h.routing.status().account, 1);
  assert.equal(h.events.filter(e => e.type === 'turn/start').length, 1);
  assert.equal(h.events.at(-1).data.reason.kind, 'completed');
});

test('partial 503 responses and unconfirmed failures never replay on another provider', async () => {
  for (const failure of [
    { error: 'HTTP 503 Service Unavailable', response: 'partial' },
    { error: 'network unavailable' },
    { error: 'connection reset after submitting the request' },
  ]) {
    const h = fixture([{ status: 'ERROR', ...failure }]);
    await h.run();
    assert.equal(h.cli.length, 1);
    assert.equal(h.selected.length + h.http.length, 0);
    assert.equal(h.events.at(-1).data.reason.kind, 'error');
  }
});

test('cancellation while selecting a subscription backend consumes no quota', async () => {
  const h = fixture([], 'account-only');
  h.api._selectTurnBackend = async () => {
    h.session.activeTurn.aborted = true;
    return 'agy-cli';
  };
  await h.run();
  assert.equal(h.routing.status().account, 0);
  assert.equal(h.cli.length + h.http.length, 0);
});

test('a missing CLI conversation retries without its stale id or a second reservation', async () => {
  const h = fixture([{ status: 'ERROR', error: 'conversation not found' }, { status: 'SUCCESS', response: 'ok' }]);
  h.session.lastBackend = 'gemini-cli';
  h.session.conversationId = 'missing';
  await h.run();
  assert.equal(h.cli.length, 2);
  assert.ok(h.cli[0].args.includes('missing'));
  assert.ok(!h.cli[1].args.includes('--conversation'));
  assert.equal(h.routing.status().api, 1);
  assert.equal(h.selected.length + h.http.length, 0);
  assert.equal(h.events.at(-1).data.reason.kind, 'completed');
});
