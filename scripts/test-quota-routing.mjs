import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';
import { createSessionsAndLiveRoutes } from '../src/routes/sessions-and-live.js';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting, nextPacificMidnight } from '../src/quota-routing.js';

const key = 'offline-fake-gemini-key';
const daily = { error: { message: 'RESOURCE_EXHAUSTED', code: 429, details: ['RequestsPerDayPerProject'] } };
const ok = { response: 'ok' };

function harness(results, config = {}, envKey = key, options = {}) {
  const calls = [], events = [];
  const routing = new QuotaRouting({ config, envKey });
  const client = new AgyApiClient({
    ...options, quotaRouting: routing, maxConcurrentTurns: 1, resolveKey: () => 'group:1',
    routeContext: k => ' history for ' + k,
    spawnImpl(bin, args, { env }) {
      calls.push({ args, env });
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const result = results.shift();
      assert.ok(result, 'unexpected extra attempt');
      const warm = args.includes('--input-format');
      child.exitCode = child.signalCode = null;
      child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
      queueMicrotask(() => {
        const send = data => child.stdout.write(JSON.stringify(data) + '\n');
        send({ event: 'init', conversation_id: 'conv-' + calls.length });
        if (result.step) send({ event: 'step_update', step_update: result.step });
        send({ event: 'result', result: { status: result.error ? 'ERROR' : 'SUCCESS', ...result } });
        if (!warm) child.emit('close', result.error ? 1 : 0);
      });
      return child;
    },
  });
  client._muxConsumers.add({ push: envelope => events.push(envelope.payload.event) });
  const run = (id = 'session') => client._runTurn(client._ensureSessionRecord(id), { promptText: 'hello' });
  return { run, calls, events, client, routing };
}

{
  // 自动模式下，API 额度不足切回订阅仍使用 CLI，不能把桌面端限制带入任一轮。
  const { calls, client } = harness([daily, ok, ok]);
  const session = client._ensureSessionRecord('vision');
  const snapshot = '\n\n【本次消息快照】\n{"preCachedImages":[{"messageId":"106","filePath":"img_example.jpg"}]}';
  await client.sessions.prompt({ sessionId: 'vision', hasWakeImages: true, text: '背景'.repeat(13000) + snapshot });
  await session.activeTurn.donePromise;
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const prompt = call.args.find(a => a.startsWith('--print=')).slice('--print='.length);
    assert.ok(prompt.length <= 24000);
    assert.ok(prompt.includes(snapshot));
    assert.match(prompt, /read_file\(Path=filePath\)/);
    assert.match(prompt, /Resource offloaded to file/);
    assert.doesNotMatch(prompt, /禁调 read_file/);
  }
  await client.sessions.prompt({ sessionId: 'vision', text: '普通文本' });
  await session.activeTurn.donePromise;
  assert.ok(calls[2].args.includes('--print=普通文本'));
}

{
  const { calls, client, run, routing, events } = harness([daily, ok, ok], { model: 'gemini-test' });
  await run();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].env.GEMINI_API_KEY, key);
  assert.ok(calls[0].args.includes('{"modelProvider":"gemini"}'));
  assert.ok(calls[0].args.includes('gemini-test'));
  assert.ok(!calls[0].args.join(' ').includes(key));
  assert.ok(!calls[1].args.includes('--settings'));
  assert.equal(calls[1].env.GEMINI_API_KEY, undefined);
  assert.ok(!calls[1].args.includes('--conversation'));
  assert.ok(calls[1].args.some(a => a.includes('history for group:1')));
  assert.equal(events.filter(e => e.type === 'turn/start').length, 1);
  assert.equal(events.at(-1).data.reason.kind, 'completed');
  assert.equal(events.at(-1).data.turnId, events.find(e => e.type === 'turn/start').data.turnId);
  assert.equal(client.getCircuitStatus().open, false);
  const status = routing.status();
  assert.equal(status.reason, 'daily');
  assert.equal(status.next, 'account');
  await run();
  assert.equal(calls[2].env.GEMINI_API_KEY, undefined);
  assert.ok(calls[2].args.includes('conv-2'));
  assert.equal(routing.status(false, status.until).next, 'api');
  assert.equal(routing.status(false, status.until).api, 0);
}
{
  const h = harness([daily, ok, ok]);
  h.client.warmPoolEnabled = true;
  await h.run();
  assert.ok(!h.calls[0].args.includes('--input-format'));
  assert.ok(h.calls[1].args.includes('--input-format'));
  assert.equal(h.calls[1].env.GEMINI_API_KEY, undefined);
  assert.equal(h.client._warmPool.size, 1);
  h.routing.configure({ model: 'gemini-test' });
  await h.run();
  assert.equal(h.calls[2].env.GEMINI_API_KEY, key);
  assert.equal(h.client._warmPool.size, 0);
  assert.equal(h.events.at(-1).data.backend, 'gemini-api');
  assert.ok(!h.calls[2].args.includes('--conversation'));
  h.client.closeAllWarmProcesses();
}
{
  const h = harness([daily]);
  h.client.setBackendMode('client-ls');
  let usedLs = false;
  h.client._runTurnViaClientLs = async (session, job) => {
    usedLs = true;
    assert.equal(session.conversationId, null);
    assert.equal(job.route.channel, 'account');
    assert.ok(job.switched);
  };
  await h.run();
  assert.ok(usedLs);
}
{
  const h = harness([{ error: 'DNS lookup failed' }]);
  await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.routing.status().next, 'api');
}
for (const step of [{ step_type: 'tool', state: 'ACTIVE', tool_name: 'qq_send_message' },
  { step_type: 'assistant', text_delta: 'partial' }]) {
  const h = harness([{ ...daily, step }]);
  await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.at(-1).data.reason.kind, 'error');
  assert.equal(h.routing.status().next, 'account');
}
{
  const h = harness([{ error: '429 retry in 70s' }, ok], { policy: 'account-first' });
  await h.run();
  assert.equal(h.calls[1].env.GEMINI_API_KEY, key);
  assert.equal(h.client.getCircuitStatus().open, true);
  assert.equal(h.client.getLiveStatus().quotaRouting.next, 'api');
}
{
  const h = harness([daily, daily]);
  await h.run();
  await h.run();
  assert.equal(h.calls.length, 2);
  assert.equal(h.client.getLiveStatus().quotaRouting.next, '');
}
{
  const h = harness([ok, ok], { dailyLimit: 1 });
  await Promise.all([h.run('a'), h.run('b')]);
  assert.deepEqual(h.calls.map(c => c.env.GEMINI_API_KEY), [key, undefined]);
  assert.equal(h.routing.status().reason, 'limit');
}
{
  const h = harness([{ error: 'API_KEY_INVALID ' + key }]);
  await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.routing.status().reason, 'auth');
  assert.ok(!JSON.stringify([h.events, h.client.getLiveStatus()]).includes(key));
}
{
  const h = harness([{ error: '429 retry in 90s' }], { policy: 'api-only' });
  await h.run();
  await h.run();
  assert.equal(h.calls.length, 1);
  const q = h.routing.status();
  assert.equal(q.reason, 'rate');
  assert.ok(q.until - Date.now() > 80000);
  assert.equal(h.routing.status(false, q.until).next, 'api');
}
for (const [policy, envKey] of [['account-only', key], ['api-first', '']]) {
  const h = harness([ok], { policy }, envKey);
  await h.run();
  assert.equal(h.calls[0].env.GEMINI_API_KEY, undefined);
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-routing-'));
  try {
    const router = new QuotaRouting({ dir });
    assert.throws(() => router.configure({ policy: 'api-only' }));
    assert.throws(() => router.configure({ model: '--invalid' }));
    assert.throws(() => router.configure({ dailyLimit: -1 }));
    router.configure({}, key);
    router.begin('api').fail('429 requests per day');
    const keyFile = path.join(dir, 'gemini-api.key');
    assert.equal(fs.readFileSync(keyFile, 'utf8'), key);
    // Windows reports synthesized mode bits, not the file's NTFS ACL.
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const restored = new QuotaRouting({ dir });
    assert.equal(restored.status().api, 1);
    assert.equal(restored.status().next, 'account');
    assert.equal(restored.status().hasKey, true);
    assert.ok(!JSON.stringify(restored).includes(key));
    restored.configure({}, '', true);
    assert.equal(new QuotaRouting({ dir }).status().hasKey, false);
  } finally { fs.rmSync(dir, { recursive: true }); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-admin-'));
  try {
    const api = new AgyApiClient({ quotaRouting: new QuotaRouting({ dir }) });
    api.refreshClientLsStatus = async () => ({ connected: false });
    let saved = {}, reply, code;
    const handler = createConsoleAdminRoutes({
      ROOT: dir, STATE_DIR: dir, api, cfg: { agy: {} }, log: () => {},
      safeResolveAgyBinary: () => 'agy', checkDsh: async () => {},
      onebotHealthSnapshot: () => ({}),
      readConfigObject: () => structuredClone(saved),
      atomicWriteJson: (_, value) => { saved = value; },
    });
    async function request(body, headers = {}) {
      reply = null;
      await handler({ method: body ? 'POST' : 'GET', headers }, null,
        { pathname: body ? '/api/agy/config' : '/api/onebot/config' },
        { readBody: async () => body, sendJson: (r, c = 200) => { reply = r; code = c; } });
      assert.ok(reply);
      assert.ok(!JSON.stringify([saved, reply]).includes(key));
    }
    const quotaRouting = { policy: 'api-first', model: 'gemini-test', dailyLimit: 10 };
    await request({ quotaRouting, geminiApiKey: key }, { 'x-agent-token': 'no' });
    assert.equal(code, 403);
    await request({ quotaRouting, geminiApiKey: key });
    assert.equal(code, 200, reply.error);
    assert.deepEqual(saved.agy.quotaRouting, quotaRouting);
    await request({ quotaRouting, geminiApiKey: '' });
    await request();
    assert.equal(reply.agy.quotaRouting.hasKey, true);
    assert.equal(reply.agy.quotaRouting.next, 'api');
    await request({ quotaRouting, clearGeminiApiKey: true });
    await request();
    assert.equal(reply.agy.quotaRouting.hasKey, false);
    assert.equal(reply.agy.quotaRouting.next, 'account');
  } finally { fs.rmSync(dir, { recursive: true }); }
}
for (const [today, tomorrow] of [
  ['2026-03-08T08:00Z', '2026-03-09T07:00Z'],
  ['2026-11-01T07:00Z', '2026-11-02T08:00Z'],
]) assert.equal(nextPacificMidnight(Date.parse(today)), Date.parse(tomorrow));
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-session-upgrade-'));
  try {
    const stateFile = path.join(dir, 'sessions.json');
    fs.writeFileSync(stateFile, JSON.stringify({ sessions: {
      old: { lastBackend: 'gemini-api', conversationId: 'prior-cli-conv', lastPromptTokens: 200 },
      http: { lastBackend: 'gemini-api', conversationId: 'ext-temporary' },
    }}));
    const client = new AgyApiClient({ stateFile });
    assert.equal(client._sessions.get('old').lastBackend, 'gemini-cli');
    assert.equal(client._sessions.get('old').conversationId, 'prior-cli-conv');
    assert.equal(client._sessions.get('http').lastBackend, 'gemini-api');
    assert.equal(client._sessions.get('http').conversationId, null);
  } finally { fs.rmSync(dir, { recursive: true }); }
}

// The v4 direct Gemini backend and the Gemini-via-CLI route need distinct conversations.
{
  const h = harness([ok, ok]);
  await h.run();
  const session = h.client._ensureSessionRecord('session');
  assert.equal(session.lastBackend, 'gemini-cli');
  h.client.setBackendMode('gemini-api');
  let direct = 0;
  h.client._runTurnViaExternalApi = async (s, job, provider) => {
    assert.equal(provider, 'gemini-api');
    assert.equal(s.conversationId, null);
    s.conversationId = 'ext-test';
    direct++;
  };
  await h.run();
  assert.equal(direct, 1);
  assert.equal(h.routing.status().api, 1);
  assert.equal(h.routing.status().account, 0);
  assert.equal(h.client.getLiveStatus().quotaRouting.next, 'external');
  h.client.setBackendMode('agy-cli');
  await h.run();
  assert.equal(h.calls.length, 2);
  assert.ok(!h.calls[1].args.includes('--conversation'));
}

// Separate provider catalogs. No real CLI, credentials or outgoing messages.
function dual(results, policy = 'api-first', model = 'gemini-helium-low') {
  const probes = [];
  const h = harness(results, { policy }, key, {
    defaultModel: model, defaultEffort: 'low',
    execFileImpl(bin, args, opts, cb) {
      const api = args.includes('--settings');
      assert.equal(args.at(-1), 'models');
      assert.equal(opts.env.GEMINI_API_KEY, api ? key : undefined);
      assert.ok(!args.join(' ').includes(key));
      if (api) assert.ok(args.includes('{"modelProvider":"gemini"}'));
      probes.push(api ? 'api' : 'account');
      const models = api
        ? ['gemini-4-neon-low', 'gemini-4-argon-low', 'gemini-test']
        : ['gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-helium-low', 'gemini-test-high'];
      cb(null, models.map(id => id + '\t' + id).join('\n'));
    },
  });
  return { ...h, probes };
}
function arg(call, flag) {
  const i = call.args.indexOf(flag);
  return i < 0 ? undefined : call.args[i + 1];
}
{
  const h = dual([ok, ok]);
  const [catalog] = await Promise.all([h.client.fetchChatModels(), h.client.fetchChatModels()]);
  assert.equal(h.probes.length, 2);
  assert.equal(h.routing.status().api + h.routing.status().account, 0);
  assert.deepEqual(catalog.models.find(m => m.id === 'gemini-4-neon-low').channels, ['api', 'account']);
  assert.equal(catalog.models.find(m => m.id === 'gemini-4-neon-xhigh').next, 'account');
  assert.equal(catalog.models.find(m => m.id === 'gemini-4-argon-low').next, 'api');
  const remote = await h.client.fetchAvailableModels({ subscriptionOnly: true });
  assert.ok(!remote.models.some(m => m.id.includes('argon')));
  assert.equal(h.client.getLiveStatus().quotaRouting.next, 'account');
  await h.run();
  assert.equal(arg(h.calls[0], '--model'), 'gemini-helium-low');
  assert.equal(h.calls[0].env.GEMINI_API_KEY, undefined);
  assert.equal(h.routing.status().api, 0);
  h.client._ensureSessionRecord('other').model = 'gemini-4-neon-low';
  await h.run('other');
  assert.equal(h.calls[1].env.GEMINI_API_KEY, key);
  assert.equal(h.probes.length, 2);
  assert.equal(h.client.defaultModel, 'gemini-helium-low');
}
{
  const h = dual([daily, ok], 'api-first', 'gemini-test-high');
  await h.run();
  assert.equal(arg(h.calls[0], '--model'), 'gemini-test');
  assert.equal(arg(h.calls[0], '--effort'), 'high');
  assert.equal(arg(h.calls[1], '--model'), 'gemini-test-high');
  assert.equal(arg(h.calls[1], '--effort'), undefined);
}
for (const [policy, model] of [['api-only', 'gemini-helium-low'], ['account-only', 'gemini-4-argon-low'], ['api-first', 'gemini-unknown-low']]) {
  const h = dual([], policy, model);
  await h.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.routing.status().api + h.routing.status().account, 0);
  assert.equal(h.events.at(-1).data.reason.kind, 'error');
  assert.equal(h.client.getLiveStatus().quotaRouting.modelBlocked, true);
}
{
  const h = dual([daily], 'api-first', 'gemini-4-argon-low');
  await h.run();
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.at(-1).data.reason.kind, 'error');
}
for (const policy of ['api-first', 'account-first']) {
  const h = dual([{ error: 'invalid model selection: unknown model' }, ok, ok], policy, 'gemini-4-neon-low');
  await h.run();
  await h.run();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[1].env.GEMINI_API_KEY, policy === 'api-first' ? undefined : key);
  assert.equal(h.calls[2].env.GEMINI_API_KEY, h.calls[1].env.GEMINI_API_KEY);
  assert.equal(h.routing.status().until, 0);
  assert.equal(h.client.getCircuitStatus().open, false);
  assert.equal(h.events.filter(e => e.type === 'turn/start').length, 2);
  await h.client.fetchChatModels({ force: true });
  assert.equal(h.client.getLiveStatus().quotaRouting.next, policy.split('-')[0]);
}
{
  const h = dual([{ error: 'invalid model selection', step: { step_type: 'tool', state: 'ACTIVE', tool_name: 'qq_send_message' } }], 'api-first', 'gemini-4-neon-low');
  await h.run();
  assert.equal(h.calls.length, 1);
}
{
  const h = dual([]);
  const cfg = { backend: 'agy-cli', agy: { model: 'gemini-4-argon-low', effort: 'low' } };
  let writes = 0, file = structuredClone(cfg);
  const handler = createSessionsAndLiveRoutes({
    cfg, api: h.client, state: {}, ROOT: os.tmpdir(), isAgyBackend: true, log() {},
    agyEffortOptions: () => ['low', 'high', 'xhigh'], normalizeReasoningEffort: value => value,
    readConfigObject: () => structuredClone(file), atomicWriteJson: (_, value) => { writes++; file = value; },
  });
  async function request(body, path = 'model') {
    let reply;
    await handler({ method: body ? 'POST' : 'GET', headers: {} }, null, new URL('http://localhost/api/engine/' + path),
      { readBody: async () => body, sendJson: value => { reply = value; } });
    return reply;
  }
  const snapshot = await request();
  assert.equal(snapshot.model, 'gemini-4-argon-low');
  assert.equal(writes, 0);
  await request({ model: 'gemini-4-neon', reasoningEffort: 'xhigh' });
  assert.equal(file.agy.model, 'gemini-4-neon-xhigh');
  assert.equal(h.client.getLiveStatus().quotaRouting.next, 'account');
  await request({ reasoningEffort: 'low' }, 'effort');
  assert.equal(file.agy.model, 'gemini-4-neon-low');
  assert.equal(h.client.getLiveStatus().quotaRouting.next, 'api');
  await request({ key: 'qq:group:101', model: 'gemini-helium', reasoningEffort: 'low' }, 'session-model');
  assert.equal(file.agy.sessionModelOverrides['qq:group:101'].model, 'gemini-helium-low');
  assert.equal(file.agy.model, 'gemini-4-neon-low');
}
console.log('PASS quota routing, model discovery, provider variants, overrides, fallback, isolation, guards, caps, recovery and key storage');
