import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createWakeTriggerAndDigestHelpers } from '../src/bridge/wake-scheduler-runtime.js';
import { parsePlatformKey } from '../src/platform-key.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';

const noon = Date.UTC(2026, 11, 26, 4);

function makeTrigger(t) {
  let roll = 0;
  t.mock.method(Math, 'random', () => roll);
  t.mock.method(Date, 'now', () => noon);
  const cfg = { socialV2: {} };
  const { evaluateWakeTriggerV2 } = createWakeTriggerAndDigestHelpers({
    cfg, parsePlatformKey, isGroupMutedNow: () => false, hasAtAllWithoutExplicitSelf: () => false,
    getSelfNickCandidates: () => ['小猫'], saveSocialV2State() {}, resolveSessionWakeOverrideV2: () => null,
  });
  return (n, random, { smart = {}, probability = 0.03, activePreset = '', elapsed,
    text = '大家周末想去哪儿玩？', state = {}, at = false } = {}) => {
    roll = random;
    cfg.socialV2 = { smartChime: smart, activePreset };
    state.wakeConfig = { triggers: { probability, atMention: true, nameMention: true, keywords: ['茶话会'] } };
    state.recentMessages = [
      { time: noon, isSelf: true }, { time: noon - 300001, isSelf: false },
      ...Array.from({ length: n }, (_, i) => ({ time: noon - 300000 + i, userId: '2' })),
    ];
    if (elapsed != null) state.smartChimeLastAt = noon - elapsed;
    const message = at ? [{ type: 'at', data: { qq: '900' } }] : [];
    return evaluateWakeTriggerV2('qq:group:123', state, { user_id: '2', self_id: '900', message },
      'group', text, text, false);
  };
}

test('按最近五分钟内非自身消息计数，旧配置默认 20%，四档边界不漂移', t => {
  const check = makeTrigger(t);
  for (const [n, threshold] of [[0, .25], [5, .25], [6, .20], [24, .20], [25, .15], [59, .15], [60, .09]]) {
    assert.equal(check(n, threshold - .0001), 'probability', String(n));
    assert.equal(check(n, threshold), null, String(n));
  }
});

test('基础概率可调，动态开关可关闭，不联动 wake 概率或放开经济模式', t => {
  const check = makeTrigger(t);
  const smart = { chimeProbability: .4 };
  assert.equal(check(60, .179, { smart, probability: 0 }), 'probability');
  assert.equal(check(60, .18, { smart, probability: 1 }), null);
  assert.equal(check(2, .49, { smart }), 'probability');
  assert.equal(smart.chimeProbability, .4);
  for (const n of [1, 60]) {
    const fixed = { smart: { ...smart, dynamicCadence: false } };
    assert.equal(check(n, .399, fixed), 'probability');
    assert.equal(check(n, .4, fixed), null);
    assert.equal(check(n, 0, { smart: { chimeProbability: 0 } }), null);
    assert.equal(check(n, 0, { activePreset: 'eco', probability: 0 }), null);
  }
  assert.equal(check(60, .044, { smart: null, probability: .1 }), 'probability');
  assert.equal(check(60, .046, { smart: null, probability: .1 }), null);
});

test('调频保留固定可调冷却、话题过滤、点名、关键词和同一人追问', t => {
  const check = makeTrigger(t);
  for (const n of [1, 60]) {
    for (const [smart, ms] of [[{}, 30000], [{ chimeCooldownSec: 12 }, 12000]]) {
      assert.equal(check(n, 0, { smart, elapsed: ms - 1 }), null);
      assert.equal(check(n, 0, { smart, elapsed: ms }), 'probability');
    }
    assert.equal(check(n, 0, { text: '嗯' }), null);
    const opts = { state: {}, elapsed: 1000 };
    assert.equal(check(n, .99, { ...opts, text: '茶话会' }), 'keyword:茶话会');
    assert.equal(check(n, .99, { ...opts, at: true }), 'atMention');
    assert.equal(check(n, .99, opts), 'direct:followup');
  }
});

test('控制台更新与旧配置重载保留开关，单独保存其他字段不重置', async t => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-cadence-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const write = (name, data) => fs.writeFileSync(name, JSON.stringify(data));
  const { loadConfig } = createConfigAndTokenGuard({
    ROOT, log() {}, setRoleInjectMaxChars() {}, safeResolveAgyBinary: value => value,
  });
  write(path.join(ROOT, 'config.json'), { socialV2: { smartChime: { chimeProbability: .2 } } });
  const cfg = loadConfig();
  assert.equal(cfg.socialV2.smartChime.dynamicCadence, true);
  const route = createSocialV2WakeAndWaitRoutes({
    ROOT, cfg, log() {}, atomicWriteJson: write,
    readConfigObject: name => JSON.parse(fs.readFileSync(name, 'utf8')),
  });
  async function post(body, expected) {
    let response;
    await route({ method: 'POST' }, {}, { pathname: '/api/socialV2/config' }, {
      readBody: async () => body, sendJson: data => { response = data; },
    });
    assert.equal(response.ok, true);
    assert.equal(response.config.smartChime.dynamicCadence, expected);
    assert.equal(cfg.socialV2.smartChime.dynamicCadence, expected);
    assert.equal(loadConfig().socialV2.smartChime.dynamicCadence, expected);
  }
  await post({ smartChime: { dynamicCadence: false } }, false);
  await post({ smartChime: { chimeProbability: .35, chimeCooldownSec: 17 }, activePreset: '' }, false);
  await post({ wake: { recommendedProbability: .03 } }, false);
  await post({ smartChime: { dynamicCadence: 'true' } }, false);
  await post({ smartChime: { dynamicCadence: true } }, true);
  assert.equal(cfg.socialV2.smartChime.chimeProbability, .35);
  assert.equal(cfg.socialV2.smartChime.chimeCooldownSec, 17);
  assert.equal(cfg.socialV2.wake.recommendedProbability, .03);
});
