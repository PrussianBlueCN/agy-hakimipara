import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalPlatformSessionKey, parsePlatformKey, resolveLegacyBareKey } from '../src/platform-key.js';
import { SESSION_WAKE_PRESETS } from '../src/bridge/lifecycle-and-whale-wiring.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';

const bare = 'group:88001';
const qq = `qq:${bare}`;
const wx = `wechat:${bare}`;

function fixture({ active = [], groups = [], overrides = {}, known = {} } = {}) {
  const cfg = {
    allow: { groups },
    socialV2: { wake: { recommendedProbability: 0.08, sessionWakeOverrides: overrides } },
  };
  let disk = structuredClone(cfg);
  let writes = 0;
  const socialV2 = { conversations: new Map() };
  const noop = () => {};
  const shared = {
    canonicalV2Key: canonicalPlatformSessionKey,
    resolveSessionPlatform: (key) => resolveLegacyBareKey(key, known),
    cancelReplyCheckV2: noop, cancelProactiveCheckV2: noop, scheduleProactiveCheckV2: noop,
    setupSleepTimerV2: noop, saveSocialV2State: noop,
  };
  const wake = createWakeAndRoleHelpers({
    ...shared, SESSION_WAKE_PRESETS, parsePlatformKey,
    getCfg: () => cfg, getSocialV2: () => socialV2,
    normalizeOwnerProactiveState: () => ({}), rememberAgentToken: noop,
  });
  for (const key of active) wake.getSocialV2State(key);
  const route = createSocialV2WakeAndWaitRoutes({
    ...shared, ...wake, cfg, socialV2, ROOT: '.', log: noop,
    readConfigObject: () => structuredClone(disk),
    atomicWriteJson: (_, file) => { disk = structuredClone(file); writes++; },
    requestedReadThroughSeqV2: () => null, readThroughSeqV2: () => 0,
    agentTokenOk: (key) => key === qq,
    preSleepWaitBlockedV2: () => false,
    wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
  });
  async function request(endpoint, body, status = 200, headers = {}) {
    let json;
    await route({ method: body ? 'POST' : 'GET', headers }, {}, { pathname: '/api/socialV2/' + endpoint }, {
      readBody: async () => body,
      sendJson: (value, code = 200) => { assert.equal(code, status); json = value; },
    });
    assert.equal(json.ok, status === 200);
    assert.deepEqual(disk, cfg);
    return json;
  }
  return {
    request, states: async () => (await request('states')).conversations,
    overrides: () => disk.socialV2.wake.sessionWakeOverrides,
    writes: () => writes, conversations: socialV2.conversations,
  };
}

test('旧裸键只作为待清理配置保留，不生成重复卡片，也不接管已活跃的 QQ 群', async () => {
  const old = { preset: 'at_only' };
  const f = fixture({ active: [qq], overrides: { [bare]: old } });
  const initial = await f.request('states');
  assert.deepEqual(initial.conversations.map(c => c.key), [qq]);
  assert.equal(initial.conversations[0].sessionWakePreset, '');
  assert.equal(initial.conversations[0].wakeConfig.triggers.probability, 0.08);
  assert.deepEqual(initial.sessionWakeOverrides[bare], old);
  assert.equal(f.writes(), 0);

  const saved = await f.request('session-wake', { key: bare, preset: 'balanced' });
  assert.equal(saved.key, qq);
  assert.deepEqual(f.overrides(), { [bare]: old, [qq]: { preset: 'balanced' } });
  assert.equal(f.conversations.get(qq).wakeConfig.presetLocked, 'balanced');
  const cleared = await f.request('session-wake', { key: bare, preset: 'inherit' });
  assert.equal(cleared.key, bare);
  assert.deepEqual(f.overrides(), { [qq]: { preset: 'balanced' } });
  assert.equal((await f.states())[0].sessionWakePreset, 'balanced');
});

test('管理员概率和限频写入同一显式会话，不继承旧裸键的仅 @ 或小时上限', async () => {
  const old = { preset: 'at_only', maxWakePerHour: 2 };
  const f = fixture({ active: [qq], overrides: { [bare]: old } });
  const saved = await f.request('wake-config', {
    key: bare, config: { maxWakePerHour: 17, triggers: { probability: 0.13 } },
  });
  assert.equal(saved.key, qq);
  assert.deepEqual(f.overrides(), { [bare]: old, [qq]: { maxWakePerHour: 17, probability: 0.13 } });
  assert.equal(f.conversations.size, 1);
  assert.equal(f.conversations.get(qq).wakeConfig.triggers.probability, 0.13);
});

test('QQ 和微信同号时拒绝歧义写入，显式群和原键清理互不影响', async () => {
  const f = fixture({ active: [qq, wx], overrides: { [bare]: 'at_only' } });
  await f.request('session-wake', { key: bare, preset: 'eco' }, 409);
  await f.request('wake-config', { key: bare, config: { maxWakePerHour: 17 } }, 409);
  assert.equal(f.writes(), 0);
  await f.request('session-wake', { key: wx, preset: 'lively' });
  await f.request('session-wake', { key: qq, preset: 'at_only' });
  await f.request('session-wake', { key: bare, preset: 'inherit' });
  assert.deepEqual((await f.states()).map(c => [c.key, c.sessionWakePreset]), [[qq, 'at_only'], [wx, 'lively']]);
  await f.request('session-wake', { key: qq, preset: 'inherit' });
  assert.deepEqual(f.overrides(), { [wx]: { preset: 'lively' } });
});

test('仅有旧会话或旧配置时保留原有入口和读写语义', async () => {
  for (const active of [[], [bare]]) {
    const f = fixture({ active, overrides: { [bare]: 'eco' } });
    assert.deepEqual((await f.states()).map(c => [c.key, c.sessionWakePreset]), [[bare, 'eco']]);
    await f.request('session-wake', { key: bare, preset: 'lively' });
    assert.deepEqual(f.overrides(), { [bare]: { preset: 'lively' } });
  }
});

test('空闲显式群按平台独立展示，旧占位去重不依赖配置顺序', async () => {
  const f = fixture({ groups: [qq], overrides: { [bare]: 'at_only', [wx]: 'eco' } });
  assert.deepEqual((await f.states()).map(c => [c.key, c.sessionWakePreset, c.idle]), [
    [qq, '', true], [wx, 'eco', true],
  ]);
  assert.equal(f.writes(), 0);
  await f.request('session-wake', { key: bare, preset: 'eco' }, 409);
  const idle = fixture({ groups: ['qq:88001'] });
  await idle.request('session-wake', { key: bare, preset: 'balanced' });
  assert.deepEqual(idle.overrides(), { [qq]: { preset: 'balanced' } });
});

test('已知平台可用于新写入，有冲突时不按单一活跃会话猜测', async () => {
  const known = { wechatGroups: new Set(['88001']) };
  const f = fixture({ known });
  assert.equal((await f.request('session-wake', { key: bare, preset: 'eco' })).key, wx);
  const conflict = fixture({ active: [qq], known });
  await conflict.request('session-wake', { key: bare, preset: 'eco' }, 409);
  assert.equal(conflict.writes(), 0);
});

test('代理令牌仍按原始会话验证，不使用管理员保存时的映射', async () => {
  const f = fixture({ active: [qq] });
  await f.request('wake-config', { key: bare, config: { maxWakePerHour: 8 } }, 403, { 'x-agent-token': 'fixture' });
  assert.equal(f.writes(), 0);
  assert.equal(f.conversations.size, 1);
});
