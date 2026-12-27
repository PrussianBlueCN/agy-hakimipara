import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseOwnerShare, captureHeartSend, finishHeartShare } from '../src/bridge/owner-heart-share.js';
import { canonicalPlatformSessionKey } from '../src/platform-key.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { createSharedMemoryAndGenericRoutes } from '../src/routes/shared-memory.js';
import { createReminderRoutes } from '../src/routes/reminders.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';

const qq = 'qq:private:31001', wx = 'wechat:private:31001';
const action = '/api/socialV2/owner-proactive/action', control = '/api/socialV2/owner-proactive/agent-control';
const reminder = '/api/socialV2/reminders', shared = '/api/socialV2/shared-memory', promise = '/api/memory-v2/promise';
function harness(key = qq, source = 'self') {
  const now = Date.now();
  const op = { pendingProactiveTurn: true };
  const st = { agentToken: 'qq-test', lastIncomingAt: now - 9000000, lastWakeReason: 'proactiveCheck',
    ownerProactive: op, wakeConfig: { lastWakeAt: now }, unread: [] };
  const peer = { agentToken: 'wx-test', ownerProactive: op };
  const conversations = new Map([[key, st], [wx, peer]]);
  const growth = {
    unified: true, offerShare: () => ({ source, prompt: '想去拍月亮' }),
    validateShare: () => true, acknowledgeShare: () => true,
  };
  const choose = () => chooseOwnerShare({ category: 'life_share' }, { st, key, op, growth, now, allowed: true });
  assert.equal(choose().angleGuide, '想去拍月亮');
  const updates = [];
  const write = (name, fields = {}) => (...args) => {
    updates.push(name);
    return { ok: true, ...fields };
  };
  const canonical = raw => {
    const k = canonicalPlatformSessionKey(raw);
    return k === 'private:31001' || k === qq ? key : k;
  };
  const ctx = {
    socialV2: { conversations }, canonicalV2Key: canonical,
    agentTokenOk: (k, token) => conversations.get(canonical(k))?.agentToken === token,
    resolveAgentTokenIdentity: token => ({ key: token === 'qq-test' ? key : wx }),
    tokenEq: (a, b) => a === b, isOwnerChatSessionKey: () => true, isOwnerQqSessionKey: k => k === key,
    v2SessionAllowed: () => true, v2ToolEnabled: () => true, getCfg: () => ({}), log() {}, appendActivity() {},
    enterOwnerSleepModeV2: write('sleep'), cancelOwnerSleepModeV2: write('unsleep'),
    createOwnerEventAlarmV2: write('alarm'), cancelOwnerEventAlarmV2: write('cancel'),
    reminderStore: { list: () => [], add: write('add', { reminder: { message: '喝水' } }), remove: write('remove') },
    sharedMemory: { query: () => ({ items: [] }), upsert: write('shared', { entry: { content: '分享' } }) },
    sqliteMemory: { addPromise: write('promise') },
  };
  const routes = [createReminderRoutes, createSharedMemoryAndGenericRoutes, createSocialV2WakeAndWaitRoutes, createMemoryV2Routes]
    .map(create => create(ctx));
  async function send(path, body = {}, token = st.agentToken, method = 'POST') {
    const req = { method, headers: token ? { 'x-agent-token': token } : {} };
    const url = new URL(path, 'http://localhost');
    const payload = { key, content: '提醒我明天喝水', ...body };
    if (method === 'GET') url.searchParams.set('key', payload.key);
    let answer;
    const io = { readBody: async () => payload, sendJson: (item, status = 200) => { answer = { status, ...item }; } };
    for (const route of routes) {
      if (await route(req, null, url, io)) break;
    }
    assert.ok(answer, path);
    return answer;
  }
  return { op, st, send, updates, ctx };
}

test('分享轮次的真实路由只读，模型不能新建或取消闹钟、写共享记忆或承诺', async () => {
  const { send, updates } = harness();
  for (const name of ['create_alarm', 'cancel_alarm', 'enter_sleep', 'cancel_sleep']) {
    assert.equal((await send(control, { action: name, isHeartShare: false })).status, 403);
  }
  for (const path of [reminder + '/add', reminder + '/remove', shared + '-add', promise, action]) {
    assert.equal((await send(path, { action: 'create_alarm', heartShare: false })).status, 403);
  }
  for (const path of [reminder, shared]) assert.equal((await send(path, {}, 'qq-test', 'GET')).ok, true);
  assert.equal((await send(control, { action: 'status' })).ok, true);
  assert.deepEqual(updates, []);
});

test('共同心愿的首泡已送达后仍不能假借约定，结束后正常聊天工具恢复', async () => {
  const { st, send, updates, op } = harness(qq, 'shared');
  const line = '想去拍月亮';
  const ack = captureHeartSend(st, qq, [line], () => ({ socialV2: { proactive: { ownerPrivateEnabled: true } } }));
  ack.check();
  ack.delivered(line, line, 21);
  op.pendingProactiveTurn = false;
  assert.equal((await send(control, { action: 'create_alarm' })).status, 403);
  assert.equal((await send(shared + '-add')).status, 403);
  assert.equal((await send(reminder + '/add')).status, 403);
  assert.deepEqual(updates, []);
  finishHeartShare(st, true);
  assert.equal((await send(control, { action: 'create_alarm', heartShare: true })).ok, true);
  assert.equal((await send(shared + '-add')).ok, true);
  assert.equal((await send(reminder + '/add')).ok, true);
  assert.equal((await send(reminder + '/remove')).ok, true);
  assert.deepEqual(updates, ['alarm', 'shared', 'add', 'remove']);
});

test('后台控制台仍可手动设定提醒、建立约定，模型不能代用控制台端点', async () => {
  const { send, updates } = harness();
  for (const path of [action, '/api/reminders/add', promise]) {
    assert.equal((await send(path, { action: 'create_alarm' })).status, 403);
    assert.equal((await send(path, { action: 'create_alarm' }, null)).ok, true);
  }
  assert.deepEqual(updates, ['alarm', 'add', 'promise']);
});

test('同号微信与旧 QQ 键共用作息但不串权限，真实用户发言后恢复', async () => {
  const { send, st, updates, ctx } = harness('private:31001');
  for (const path of [control, reminder + '/add', shared + '-add']) {
    const payload = { action: 'create_alarm', key: wx };
    assert.equal((await send(path, payload)).status, 403);
    assert.equal((await send(path, payload, 'wx-test')).ok, true);
    assert.equal((await send(path, { ...payload, key: qq })).status, 403);
  }
  assert.deepEqual(updates, ['alarm', 'add', 'shared']);
  delete ctx.resolveAgentTokenIdentity;
  ctx.canonicalV2Key = canonicalPlatformSessionKey;
  assert.equal((await send(reminder + '/add', { key: qq })).status, 403);
  st.lastIncomingAt += 1000;
  assert.equal((await send(reminder + '/add', { key: qq })).ok, true);
  assert.equal((await send(control, { action: 'create_alarm' })).ok, true);
  assert.equal((await send(shared + '-add')).ok, true);
  assert.deepEqual(updates, ['alarm', 'add', 'shared', 'add', 'alarm', 'shared']);
});
