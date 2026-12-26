import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateGroupSmartChime, normalizeSmartChimeConfig } from '../src/group-enhancements.js';
import { parsePlatformKey, isPrivateSessionKey } from '../src/platform-key.js';
import { createSilenceJudge } from '../src/silence-judge.js';
import { evaluateSilence } from '../src/bridge/wake-policy.js';
import { createWakeTriggerAndDigestHelpers, isDirectedWakeReason } from '../src/bridge/wake-scheduler-runtime.js';

const noon = Date.UTC(2026, 11, 26, 4);
const group = 'qq:group:100';
const self = '900';
const follow = 'direct:followup';

function fixture(t) {
  let now = noon;
  t.mock.method(Date, 'now', () => now);
  const roll = t.mock.method(Math, 'random', () => 0.99);
  const cfg = { socialV2: {
    smartChime: { chimeProbability: 0.2, topicRelevanceThreshold: 0.25, chimeCooldownSec: 30 },
    wake: { maxWakePerMinute: 1, maxWakePerHour: 12 },
    silenceJudge: { mode: 'active', threshold: 0.35 },
  } };
  const sessions = new Map();
  const atOnly = new Set();
  const api = {
    next: 'api',
    getChatRoutingStatus() { return { next: this.next, resolvedModel: 'gemini-neon' }; },
    getSubscriptionQuota: () => ({ source: 'agy-cli', fiveHourPct: 2, weeklyPct: 80, fetchedAt: now }),
  };
  const { evaluateWakeTriggerV2, wakeRateLimitV2 } = createWakeTriggerAndDigestHelpers({
    cfg, api, parsePlatformKey, isPrivateSessionKey, getSelfUserId: () => self,
    isGroupMutedNow: () => false, hasAtAllWithoutExplicitSelf: () => false,
    getSelfNickCandidates: () => ['小猫'], saveSocialV2State() {},
    resolveSessionWakeOverrideV2: key => atOnly.has(key) ? { preset: 'at_only' } : null,
  });
  function send(text, { key = group, uid = '1', at, quote = false } = {}) {
    if (!sessions.has(key)) sessions.set(key, {
      wakeConfig: { mode: 'diving', triggers: {
        atMention: true, nameMention: true, keywords: ['茶话会'], probability: 0.03,
      } },
      recentMessages: [],
    });
    const message = [{ type: 'text', data: { text } }];
    if (at) message.unshift({ type: 'at', data: { qq: at } });
    return evaluateWakeTriggerV2(key, sessions.get(key), { user_id: uid, message }, 'group', text, text, quote);
  }
  return { cfg, atOnly, api, send, sessions, wakeRateLimitV2, advance: ms => { now += ms; }, roll };
}

test('同群同一人点名后允许五轮免 @ 追问，再次点名可恢复', t => {
  const { send } = fixture(t);
  assert.equal(send('帮我挑显示器', { at: self }), 'atMention');
  for (let i = 0; i < 5; i++) assert.equal(send('预算两千呢'), follow);
  assert.equal(send('还有吗'), null);
  assert.equal(send('茶话会'), 'keyword:茶话会');
  assert.equal(send('小猫，再推荐一个'), 'nameMention');
  assert.equal(send('继续'), follow);
});

test('追问窗口从最近一次有效接续起算，含 180 秒，超时后可重新点名', t => {
  const { send, advance } = fixture(t);
  assert.equal(send('小猫'), 'nameMention');
  advance(180_000);
  assert.equal(send('有吗'), follow);
  advance(180_000);
  assert.equal(send('好的'), follow);
  advance(180_001);
  assert.equal(send('等等'), null);
  assert.equal(send('换个话题', { quote: true }), 'atMention');
  assert.equal(send('后来呢'), follow);
});

test('跨群、换人和明确 @ 别人不串话，跳过的句子不扣原提问者的轮次', t => {
  const { send } = fixture(t);
  assert.equal(send('小猫'), 'nameMention');
  assert.equal(send('继续', { key: 'qq:group:101' }), null);
  assert.equal(send('继续', { key: 'wechat:group:100' }), null);
  assert.equal(send('继续', { uid: '2' }), null);
  assert.equal(send('你的呢', { at: '2' }), null);
  assert.equal(send('小猫', { uid: '2' }), 'nameMention');
  for (let i = 0; i < 5; i++) {
    assert.equal(send('然后呢'), follow);
    assert.equal(send('接着讲', { uid: '2' }), follow);
  }
  assert.equal(send('继续'), null);
  assert.equal(send('接着讲', { uid: '2' }), null);
});

test('五条旁人插话仍可续接，第六条后停止自动续接', t => {
  const { send } = fixture(t);
  send('小猫');
  for (let i = 0; i < 5; i++) assert.equal(send('路过', { uid: '2' }), null);
  assert.equal(send('还有吗'), follow);
  for (let i = 0; i < 6; i++) assert.equal(send('路过', { uid: '2' }), null);
  assert.equal(send('还有吗'), null);
});

test('仅 @ 群继续只接受明确 @ 和引用，既有追问和关键词均不能放行', t => {
  const { atOnly, send } = fixture(t);
  send('小猫');
  atOnly.add(group);
  assert.equal(send('小猫'), null);
  assert.equal(send('茶话会'), null);
  assert.equal(send('再讲讲'), null);
  assert.equal(send('问题', { at: self }), 'atMention');
  assert.equal(send('追问'), null);
  assert.equal(send('引用', { quote: true }), 'atMention');
  assert.equal(send('继续'), null);
});

test('订阅低额度只抑制随机插话，追问跳过沉默过滤但保留定向唤醒限频', async t => {
  const { cfg, api, send, roll, sessions, wakeRateLimitV2 } = fixture(t);
  roll.mock.mockImplementation(() => 0);
  api.next = 'account';
  const topic = '大家觉得哪台显示器适合接笔记本，有推荐吗？';
  assert.equal(send(topic), null);
  assert.equal(send('小猫'), 'nameMention');
  const reason = send('嗯');
  assert.equal(reason, follow);
  const silenceJudge = createSilenceJudge(cfg.socialV2.silenceJudge);
  const judge = reason => evaluateSilence({
    cfg, silenceJudge, key: group, plainContent: '嗯', recentMessages: [],
    reason, isDirect: isDirectedWakeReason(reason),
  });
  assert.equal((await judge(reason)).bypassed, true);
  assert.equal((await judge('probability')).blocked, true);
  const st = sessions.get(group);
  st.wakeTimes = [noon - 1000];
  assert.equal(wakeRateLimitV2(group, reason, st, noon).waitMs, 0);
  assert.ok(wakeRateLimitV2(group, 'probability', st, noon).waitMs > 0);
  st.wakeTimes = Array(5).fill(noon - 1000);
  assert.ok(wakeRateLimitV2(group, reason, st, noon).waitMs > 0);
  api.next = 'api';
  assert.equal(send(topic, { uid: '2' }), 'probability');
});

test('保留普通群随机插话的频率、冷却及相关度阈值，全群余温加成须显式开启', () => {
  const settings = { chimeProbability: 0.2, topicRelevanceThreshold: 0.25, chimeCooldownSec: 30 };
  const config = normalizeSmartChimeConfig(settings);
  const opts = {
    config, now: noon, rng: () => 0.5,
    plainContent: '怎么挑选一台比较适合打游戏和写代码的显示器？',
    recentMessages: [{ isSelf: true, time: noon - 10_000 }],
  };
  const st = { smartChimeLastAt: noon - 10_000 };
  assert.equal(evaluateGroupSmartChime({ ...opts, st }).blockedReason, 'chime_cooldown');
  const regular = evaluateGroupSmartChime({ ...opts, st: {} });
  assert.equal(regular.probability, 0.2);
  assert.equal(regular.blockedReason, 'probability_miss');
  assert.equal(evaluateGroupSmartChime({ ...opts, st: {}, plainContent: '好的' }).threshold, 0.25);
  const optIn = normalizeSmartChimeConfig({ followUpWindowSec: 180 }, config);
  assert.equal(evaluateGroupSmartChime({ ...opts, st, config: optIn }).reason, 'follow_up_boost');
});
