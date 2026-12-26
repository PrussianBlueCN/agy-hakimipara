import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';
import { evaluateQuotaBrake, evaluateChatQuotaBrake, resolveQuotaBrakeRoute } from '../src/bridge/quota-brake.js';
import { buildQuotaSenseSnapshotFromRpc } from '../src/quota-sense-sync.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';

function snapshot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-test-brake-'));
  const subdir = path.join(dir, 'quota-sense');
  fs.mkdirSync(subdir);
  const file = path.join(subdir, 'snapshot.json');
  t.after(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(subdir);
    fs.rmdirSync(dir);
  });
  const save = (fiveHourPct, weeklyPct, updatedAt = Date.now()) =>
    fs.writeFileSync(file, JSON.stringify({ fiveHourPct, weeklyPct, updatedAt }));
  save(15, 70);
  return { dir, save };
}

test('Only a subscription turn uses fresh AGY quota, including at threshold equality', t => {
  const { dir, save } = snapshot(t);
  assert.deepEqual(evaluateQuotaBrake({ stateDir: dir }), {
    active: true, reason: '5小时额度偏低 (15% <= 15%)', fiveHourPct: 15, weeklyPct: 70,
  });
  assert.deepEqual(evaluateQuotaBrake(), { active: false, reason: '' });
  const brake = (next, config) => evaluateQuotaBrake({ stateDir: dir, next, config }).active;
  assert.equal(brake('account'), true);
  assert.equal(brake('account', { enabled: false }), false);
  assert.equal(brake('account', { fiveHourMinPct: 0 }), false);
  for (const next of ['api', 'external', '']) assert.equal(brake(next), false);
  save(95, 10);
  assert.equal(brake('account'), true);
  save(95, 11);
  assert.equal(brake('account'), false);
  save(0, 0, Date.now() - 16 * 60_000);
  assert.equal(brake('account'), false);
  save(null, 80);
  assert.equal(brake('account'), false);
  save(5, 0, 'invalid');
  assert.equal(brake('account'), false);
});

test('Route estimates respect session model and effort without leaking bare QQ overrides to WeChat', () => {
  const resolveQuotaBrakeChannel = (...args) => resolveQuotaBrakeRoute(...args).next;
  const cfg = { agy: { sessionModelOverrides: {
    'group:123': { model: 'account-model', effort: 'high' },
    'qq:group:456': { model: 'account-model', effort: 'high' },
  } } };
  const api = {
    getChatRoutingStatus(model, effort) {
      return { next: model === 'account-model' && effort === 'high' ? 'account' : 'api' };
    },
  };
  for (const key of ['group:123', 'qq:group:123', 'group:456', 'qq:group:456']) {
    assert.equal(resolveQuotaBrakeChannel(api, cfg, key), 'account');
  }
  assert.equal(resolveQuotaBrakeChannel(api, cfg, 'wechat:group:123'), 'api');
  assert.equal(resolveQuotaBrakeChannel(api, cfg, 'qq:group:999'), 'api');
  assert.equal(resolveQuotaBrakeChannel(null, cfg), 'account');
  assert.equal(resolveQuotaBrakeChannel({}, { backend: 'dsh' }), 'external');
  assert.equal(resolveQuotaBrakeChannel({}, { agy: { backendMode: 'gemini-api' } }), 'external');
  assert.equal(resolveQuotaBrakeChannel({ backendMode: 'openai-compat' }, cfg), 'external');
  assert.equal(resolveQuotaBrakeChannel({ getChatRoutingStatus() { throw new Error('offline'); } }, cfg), '');
});

function triggerFixture(t, api, triggers, cfg = { socialV2: {} }) {
  const { dir, save } = snapshot(t);
  const { evaluateWakeTriggerV2 } = createWakePromptAndScheduler({
    api, STATE_DIR: dir, cfg, lorebookManager: {},
    getSelfUserId: () => '900',
    isGroupMutedNow: () => false,
    hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => null,
    getSelfNickCandidates: () => ['猫猫'],
    isDirectedAtAi: text => text.startsWith('你觉得'),
  });
  const state = { wakeConfig: { triggers } };
  function trigger(text = '普通聊天', { uid = '123', kind = 'group', at = false, quoted = false } = {}) {
    const event = { user_id: uid, message: at ? [{ type: 'at', data: { qq: '900' } }] : [] };
    return evaluateWakeTriggerV2('qq:' + kind + ':102', state, event, kind, text, text, quoted);
  }
  return { trigger, save };
}

test('Per-group subscription model can be protected while global status stays on a healthy API', t => {
  const block = () => assert.fail('checking a route must not call any backend');
  const api = new AgyApiClient({
    quotaRouting: new QuotaRouting({ envKey: 'offline-only' }),
    defaultModel: 'gemini-chat', binaryPath: 'offline-only',
    spawnImpl: block, execFileImpl: block, fetchImpl: block,
  });
  const cfg = { agy: { sessionModelOverrides: {} }, socialV2: {} };
  const { trigger } = triggerFixture(t, api, { probability: 1 }, cfg);
  const requested = [];
  const fetchedAt = Date.now();
  api.getSubscriptionQuota = model => {
    requested.push(model);
    return { source: 'agy-cli', fiveHourPct: 3, weeklyPct: null, fetchedAt };
  };
  assert.equal(trigger(), 'probability');
  cfg.agy.sessionModelOverrides['group:102'] = { model: 'claude-sonnet' };
  assert.equal(trigger(), null);
  const status = api.getLiveStatus().quotaRouting;
  assert.equal(status.next, 'api');
  assert.equal(status.account + status.api, 0);
  cfg.agy.sessionModelOverrides['group:102'] = { model: 'gemini-chat' };
  assert.equal(trigger(), 'probability');
  assert.deepEqual(requested, ['claude-sonnet']);
});

test('Disabled protection, zero thresholds and non-account routes never query the CLI cache', () => {
  const calls = [];
  const api = { getSubscriptionQuota: model => calls.push(model) };
  for (const next of ['api', 'external', '']) {
    assert.equal(evaluateChatQuotaBrake({ api, route: { next } }).status, 'not_applicable');
  }
  for (const config of [{ enabled: false }, { fiveHourMinPct: 0, weeklyMinPct: 0 }]) {
    assert.equal(evaluateChatQuotaBrake({ api, route: { next: 'account' }, config }).status, 'disabled');
  }
  assert.deepEqual(calls, []);
});

test('Fresh CLI data wins; missing windows stay null, disabled windows cannot trip the brake', t => {
  const { dir } = snapshot(t); // valid legacy snapshot with low five-hour percentage
  const nowMs = Date.now();
  const requested = [];
  const cli = { source: 'agy-cli', fiveHourPct: null, weeklyPct: 75, fetchedAt: nowMs };
  const api = {
    getChatRoutingStatus: () => ({ next: 'account', resolvedModel: 'gemini-live-high' }),
    getSubscriptionQuota(model) { requested.push(model); return cli; },
  };
  const brake = config => evaluateChatQuotaBrake({ api, nowMs, stateDir: dir, config });
  assert.deepEqual(brake(), { ...cli, active: false, reason: '', status: 'partial' });
  assert.deepEqual(requested, ['gemini-live-high']);
  assert.equal(brake({ fiveHourMinPct: 0 }).status, 'healthy');
  cli.weeklyPct = 0;
  assert.equal(brake().active, true);
  assert.match(brake().reason, /周额度/);
  assert.equal(brake({ weeklyMinPct: 0 }).status, 'unknown');
  cli.fiveHourPct = 60;
  assert.equal(brake({ weeklyMinPct: 0 }).active, false);
  cli.weeklyPct = null;
  cli.fiveHourPct = 0;
  assert.equal(brake().active, true);
  cli.fetchedAt = nowMs - 16 * 60_000;
  assert.equal(brake().source, 'client-ls');
});

test('Unavailable or invalid account data never uses a different family’s Gemini snapshot', t => {
  const { dir } = snapshot(t);
  const nowMs = Date.now();
  const api = {};
  const check = model => evaluateChatQuotaBrake({
    api, stateDir: dir, nowMs, route: { next: 'account', resolvedModel: model },
  });
  for (const quota of [
    null,
    { source: 'agy-cli', fiveHourPct: null, weeklyPct: null, fetchedAt: nowMs },
    { source: 'agy-cli', fiveHourPct: -1, weeklyPct: false, fetchedAt: nowMs },
    { source: 'agy-cli', fiveHourPct: 0, weeklyPct: 1, fetchedAt: nowMs - 20 * 60_000 },
    { source: 'agy-cli', fiveHourPct: 1, weeklyPct: 0, fetchedAt: nowMs + 60_000 },
  ]) {
    api.getSubscriptionQuota = () => quota;
    for (const label of ['claude-sonnet', 'gpt-5', 'gemini-argon', 'unknown']) {
      assert.equal(check(label).status, 'unknown');
      assert.equal(check(label).active, false);
    }
    assert.equal(check('gemini-pro').source, 'client-ls');
  }
  api.getSubscriptionQuota = () => { throw new Error('unavailable'); };
  assert.equal(check('claude-sonnet').status, 'unknown');
});

test('Legacy quota-sense publishes only explicit and complete Gemini window pairs', () => {
  const build = (...buckets) => buildQuotaSenseSnapshotFromRpc({ groups: [{ displayName: 'Gemini Models', buckets }] });
  const five = { bucketId: 'gemini-5h', remainingFraction: 0.845 };
  const week = { bucketId: 'gemini-weekly', remainingFraction: 0.62 };
  const result = build(five, week);
  assert.equal(result.family, 'gemini');
  assert.equal(result.fiveHourText, '84.50');
  assert.equal(result.weeklyText, '62.00');
  assert.equal(build(five), null);
  assert.equal(build(week), null);
  assert.equal(build(five, { ...week, bucketId: 'claude-weekly' }), null);
  assert.equal(build(five, { ...week, bucketId: 'gemini-argon-weekly' }), null);
  assert.equal(build(five, { ...week, window: '5h' }), null);
  assert.equal(build(five, { ...week, remainingFraction: '' }), null);
  assert.equal(build(five, week, { ...week, remainingFraction: 0.3 }), null);
  assert.equal(buildQuotaSenseSnapshotFromRpc({ groups: [{ displayName: 'Claude', buckets: [five, week] }] }), null);
});

test('Scheduler immediately tracks API → account → API without consuming turns for route checks', t => {
  let now = Date.UTC(2026, 5, 3, 18);
  const routing = new QuotaRouting({ envKey: 'offline-only' });
  const api = { getChatRoutingStatus: () => routing.status(false, now) };
  const { trigger, save } = triggerFixture(t, api, { probability: 1 });
  assert.equal(trigger(), 'probability');
  assert.equal(api.getChatRoutingStatus().api, 0);
  routing.begin('api', now).fail('429 retry in 60s', now);
  assert.equal(trigger(), null);
  assert.equal(api.getChatRoutingStatus().account, 0);
  save(90, 80);
  assert.equal(trigger(), 'probability');
  save(80, 1);
  assert.equal(trigger(), null);
  now += 60_001;
  assert.equal(trigger(), 'probability');
  assert.equal(api.getChatRoutingStatus().api, 1);
});

for (const anyMessage of [true, false]) {
  test('Scheduler limits only unsolicited participation with anyMessage=' + anyMessage, t => {
    let next = 'account';
    const api = { getChatRoutingStatus: () => ({ next }) };
    const { trigger } = triggerFixture(t, api, {
      anyMessage, probability: 1, atMention: true, nameMention: true,
      keywords: ['天气'], question: true, speakerIds: ['88'],
    });
    assert.equal(trigger(), null);
    assert.equal(trigger('私聊', { kind: 'private' }), 'private');
    assert.equal(trigger('天气怎么样'), 'keyword:天气');
    assert.equal(trigger('你觉得呢'), 'question');
    assert.equal(trigger('指定用户', { uid: '88' }), 'speaker:88');
    assert.equal(trigger('回复', { quoted: true }), 'atMention');
    assert.equal(trigger('点名', { at: true }), 'atMention');
    assert.equal(trigger('猫猫'), 'nameMention');
    assert.equal(trigger('继续说呢'), 'direct:followup');
    assert.equal(trigger('无关', { uid: '42' }), null);
    next = 'api';
    assert.equal(trigger('无关', { uid: '42' }), anyMessage ? 'anyMessage' : 'probability');
  });
}
