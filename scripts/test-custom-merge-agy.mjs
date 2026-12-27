// Run with node --test scripts/test-custom-merge-agy.mjs. No live CLI, QQ or credentials.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';

function fixture({ key = 'qq:private:1', policy = 'api-first' } = {}) {
  const calls = [];
  const events = [];
  const routing = new QuotaRouting({ config: { policy }, envKey: 'offline-test-key' });
  const client = new AgyApiClient({
    quotaRouting: routing,
    backendMode: 'agy-cli',
    maxConcurrentTurns: 1,
    resolveKey: () => key,
    routeContext: k => '<old-context>' + k,
    spawnImpl(_bin, args, { env }) {
      const api = Boolean(env.GEMINI_API_KEY);
      calls.push({ api, prompt: args.find(a => a.startsWith('--print='))?.slice(8) });
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        // Simulate exhausted API quota followed by a successful subscription turn.
        const result = api
          ? { status: 'ERROR', error: { code: 429, message: 'RESOURCE_EXHAUSTED', details: ['RequestsPerDayPerProject'] } }
          : { status: 'SUCCESS', response: 'ok' };
        child.stdout.write(JSON.stringify({ event: 'init', conversation_id: api ? 'api-conv' : 'account-conv' }) + '\n');
        child.stdout.write(JSON.stringify({ event: 'result', result }) + '\n');
        child.emit('close', api ? 1 : 0);
      });
      return child;
    },
  });
  client._muxConsumers.add({ push: e => events.push(e.payload.event) });
  const session = client._ensureSessionRecord('test-session');
  function checkTurn(reason) {
    const starts = events.filter(e => e.type === 'turn/start');
    const ends = events.filter(e => e.type === 'turn/end');
    assert.equal(starts.length, 1);
    assert.equal(ends.length, 1);
    assert.ok(starts[0].data.turnId);
    assert.equal(ends[0].data.turnId, starts[0].data.turnId);
    assert.equal(ends[0].data.reason.kind, reason);
    const usage = routing.status();
    assert.equal(usage.api, calls.filter(c => c.api).length);
    assert.equal(usage.account, calls.filter(c => !c.api).length);
  }
  return { client, session, calls, checkTurn };
}

for (const [key, budget] of [['private:1', 36000], ['qq:private:1', 36000], ['qq:group:1', 24000]]) {
  test(key + ' carries a long image prompt across API fallback within its CLI budget', async () => {
    const { client, session, calls, checkTurn } = fixture({ key });
    const snapshot = '\n\n【本次消息快照】\n{"preCachedImages":[{"messageId":"872199","filePath":"img_example.jpg"}]}';
    await client.sessions.prompt({ sessionId: session.sessionId, hasWakeImages: true, text: 'x'.repeat(26400) + snapshot });
    await session.activeTurn.donePromise;
    assert.deepEqual(calls.map(c => c.api), [true, false]);
    for (const { prompt } of calls) {
      assert.ok(prompt.length <= budget);
      assert.ok(prompt.includes(snapshot));
      assert.ok(prompt.includes('read_file(Path=filePath)'));
    }
    assert.ok(!calls[0].prompt.includes('<old-context>'));
    assert.equal(calls[1].prompt.includes('<old-context>' + key), budget === 36000);
    checkTurn('completed');
  });
}

for (const [phase, policy] of [
  ['queued', 'api-only'],
  ['queued', 'account-only'],
  ['catalog refresh', 'api-first'],
  ['backend selection', 'account-only'],
  ['fallback after API 429', 'api-first'],
]) {
  test('recall during ' + phase + ' charges only dispatched attempts (' + policy + ')', async () => {
    const { client, session, calls, checkTurn } = fixture({ policy });
    const recall = new AbortController();
    if (phase === 'queued') recall.abort();
    else if (phase === 'catalog refresh') client.refreshChatCatalogs = async () => recall.abort();
    else client._selectTurnBackend = async () => { recall.abort(); return 'agy-cli'; };
    await client._runTurn(session, { promptText: 'withdrawn', recallSignal: recall.signal });
    assert.deepEqual(calls.map(c => c.api), phase === 'fallback after API 429' ? [true] : []);
    checkTurn('aborted');
  });
}
