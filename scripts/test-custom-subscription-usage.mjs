import assert from 'node:assert/strict';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { parseSubscriptionUsage, readSubscriptionQuota } from '../src/agy/cli-subscription-quota.js';
import { evaluateChatQuotaBrake } from '../src/bridge/quota-brake.js';

const bucket = (window, remaining_fraction, rest) => ({ window, remaining_fraction, ...rest });
const group = (name, ...buckets) => ({ name, buckets });
const usage = (...groups) => JSON.stringify({
  status: 'SUCCESS', command: { name: 'usage', data: { groups } },
});
const mixed = usage(
  group('Gemini Models', bucket('weekly', 0.47), bucket('5h', 0.99)),
  group('Claude and GPT models', bucket('weekly', 0), bucket('5h', 1, { disabled: true })),
);

test('CLI quota | independent groups, disabled windows, and real zeroes', () => {
  const samples = parseSubscriptionUsage(mixed, 12000);
  assert.deepEqual(samples.get('gemini').row, {
    fiveHourPct: 99, weeklyPct: 47, fetchedAt: 12000, source: 'agy-cli',
  });
  assert.deepEqual(samples.get('claude_third').row, {
    fiveHourPct: null, weeklyPct: 0, fetchedAt: 12000, source: 'agy-cli',
  });
  for (const invalid of [null, false, '0', -0.5, 1.001, undefined]) {
    const data = usage(group('Gemini Models', bucket('weekly', invalid)));
    assert.equal(parseSubscriptionUsage(data).size, 0);
  }
  assert.equal(parseSubscriptionUsage(usage(group('Unknown', bucket('5h', 0)))).size, 0);
  assert.equal(parseSubscriptionUsage(mixed.replace('SUCCESS', 'FAILED')).size, 0);
  assert.equal(parseSubscriptionUsage(usage(group('Gemini', bucket('5h', 1), bucket('5h', 0)))).size, 0);
  assert.equal(parseSubscriptionUsage(usage(group('Gemini', bucket('5h', 0)), group('Gemini Models', bucket('weekly', 0)))).size, 0);
});

test('CLI quota | receive path does not wait, cached probe is isolated and coalesced', () => {
  const probes = [];
  const api = new AgyApiClient({
    binaryPath: process.execPath, backendMode: 'agy-cli', warmPoolEnabled: false,
    defaultModel: 'gemini-neon', execFileImpl: (...args) => probes.push(args),
  });
  const check = (next, resolvedModel) => evaluateChatQuotaBrake({ api, route: { next, resolvedModel } });
  assert.equal(check('api', 'gemini-neon').status, 'not_applicable');
  assert.equal(probes.length, 0);
  assert.equal(check('account', 'gemini-neon').status, 'unknown');
  assert.equal(check('account', 'claude-opus').status, 'unknown');
  assert.equal(probes.length, 1);
  const [bin, args, opts, finish] = probes[0];
  assert.equal(bin, process.execPath);
  assert.deepEqual(args, ['usage', '--json']);
  assert.equal(opts.windowsHide, true);
  assert.ok(opts.timeout > 0 && opts.timeout <= 15000);
  for (const name of ['GOOGLE_API_KEY','GEMINI_API_KEY','QQ_BRIDGE_AGENT_TOKEN','QQ_BRIDGE_SELF_KEY']) {
    assert.equal(opts.env[name], undefined);
  }
  finish(null, mixed);
  assert.equal(check('account', 'gemini-neon').status, 'healthy');
  assert.equal(check('account', 'claude-opus').status, 'low');
  assert.equal(check('account', 'gpt-5').weeklyPct, 0);
  assert.equal(check('account', 'totally-unknown').status, 'unknown');
  assert.equal(probes.length, 1);
  const a = api.getSubscriptionQuota('gemini-neon');
  a.weeklyPct = 0;
  assert.equal(api.getSubscriptionQuota('gemini-neon').weeklyPct, 47);
  api.botAgyHome = { enabled: true, effectiveHome: process.cwd() };
  assert.equal(api.getSubscriptionQuota('gemini-neon'), null);
  assert.equal(probes.length, 2);
  probes[1][3](new Error('cli not supported'));
  assert.equal(api.getSubscriptionQuota('gemini-neon'), null);
  assert.equal(probes.length, 2);
});

test('CLI quota | reset, stale or malformed values cannot masquerade as low', () => {
  let now = Date.UTC(2026, 11, 26, 0);
  const calls = [];
  const client = { binaryPath: 'fixture', _execFile: (...args) => calls.push(args[3]) };
  const read = () => readSubscriptionQuota(client, 'gemini-neon', () => now);
  assert.equal(read(), null);
  const reset = new Date(now + 4000).toISOString();
  calls.shift()(null, usage(group('Gemini', bucket('5h', 0.01, { reset_time: reset }), bucket('weekly', 0.65))));
  const first = read();
  assert.equal(first.fiveHourPct, 1);
  now += 4000;
  assert.equal(read().fiveHourPct, null);
  assert.equal(read().weeklyPct, 65);
  assert.equal(calls.length, 1);
  calls.shift()(null, 'not-json');
  assert.equal(read().fetchedAt, first.fetchedAt);
  assert.equal(calls.length, 0);
  now += 61000;
  read();
  calls.shift()(null, mixed);
  assert.equal(read().fetchedAt, now);
  const stamp = now;
  now += 16 * 60_000;
  const res = evaluateChatQuotaBrake({
    api: { getSubscriptionQuota: read }, nowMs: now,
    route: { next: 'account', resolvedModel: 'gemini-neon' },
  });
  assert.equal(res.status, 'unknown');
  assert.equal(res.active, false);
  calls.shift()(new Error('not signed in'));
  assert.equal(read().fetchedAt, stamp);
});
