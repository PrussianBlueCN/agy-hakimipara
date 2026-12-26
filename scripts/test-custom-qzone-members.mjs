import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createGroupMemberAndReplyResolver } from '../src/bridge/group-member-reply-resolver.js';

const key = 'qq:group:71001';
const other = 'qq:group:71002';
const roster = (author = 2002, self = 1001) => [
  { user_id: self, role: 'member' },
  { user_id: author, role: 'owner', nickname: '同名' },
  { user_id: '3003', role: 'member', nickname: '同名' },
];

function fixture(provide = () => roster()) {
  const calls = [];
  const identity = { selfId: '1001', peerId: 'peer-1' };
  const bot = {
    isConnected: true, _connectionEpoch: 1, _httpEpoch: 1,
    getActivePeerIdentity: () => ({ ...identity }),
    async getGroupMemberList(id, options) {
      calls.push({ id, options });
      return provide(id, calls.length);
    },
  };
  const session = { bot, selfId: identity.selfId };
  const resolver = createGroupMemberAndReplyResolver({
    getBotForKey: () => session.bot, getSelfUserId: () => session.selfId,
  });
  const read = (k = key) => resolver.getQQGroupMemberIds(k);
  const refresh = (k = key) => resolver.getQQGroupMemberIds(k, { refresh: true });
  return { resolver, session, identity, calls, read, refresh };
}

test('仅显式 QQ 群可用，普通读取、同号微信和私聊不触发请求', async () => {
  const f = fixture();
  assert.equal(f.read(), undefined);
  for (const k of ['wechat:group:71001', 'group:71001', 'qq:private:71001', '71001', 'qq:group:0']) {
    assert.equal(f.refresh(k), undefined);
  }
  f.session.selfId = '';
  assert.equal(f.refresh(), undefined);
  await nextTurn();
  assert.equal(f.calls.length, 0);
});

test('复用同进程 QQ 原始全表，截断展示、名片补写和拍一拍缓存不改变成员依据', async () => {
  const f = fixture(() => ({ status: 'ok', retcode: 0, data: roster() }));
  const shown = await f.resolver.listGroupMembersPublic(key, { maxMembers: 1 });
  assert.equal(shown.length, 1);
  f.resolver.rememberGroupMemberCard(key, '4004', '同名');
  f.resolver.groupMemberIdsCache.set(key, { ids: new Set(['4004']), ts: Date.now() });
  const members = f.refresh();
  assert.deepEqual(members, new Set(['1001', '2002', '3003']));
  members.add('4004');
  assert.equal(f.read().has('4004'), false);
  assert.equal(f.read(other), undefined);
  assert.equal(f.read('wechat:group:71001'), undefined);
  assert.equal(f.calls.length, 1);
});

test('冷启动立即返回未知，同群重复请求和现有全表读取只发一次', async () => {
  const wait = Promise.withResolvers();
  const f = fixture(() => wait.promise);
  for (let n = 0; n < 20; n++) assert.equal(f.refresh(), undefined);
  const check = f.resolver.assertGroupMember(key, '3003');
  await nextTurn();
  assert.deepEqual(f.calls, [{ id: 71001, options: { noCache: true, timeoutMs: 2000 } }]);
  wait.resolve(roster());
  assert.equal(await check, null);
  assert.equal(f.read().has('3003'), true);
});

test('退群使在途全表立即作废，不影响其他群，迟到旧响应不能覆盖新名单', async () => {
  const old = Promise.withResolvers();
  const f = fixture((id, count) => count === 1 ? old.promise : roster(5005));
  f.refresh();
  f.refresh(other);
  await nextTurn();
  f.resolver.invalidateQQGroupMembers(71001);
  assert.equal(f.refresh(), undefined);
  await nextTurn();
  assert.equal(f.read().has('5005'), true);
  old.resolve(roster());
  await nextTurn();
  assert.equal(f.read().has('2002'), false);
  f.resolver.invalidateQQGroupMembers('wechat:group:71001');
  assert.equal(f.read().has('5005'), true);
  f.resolver.invalidateQQGroupMembers(key);
  assert.equal(f.read(), undefined);
  assert.equal(f.read(other).has('5005'), true);
  f.resolver.invalidateQQGroupMembers();
  assert.equal(f.read(other), undefined);
});

test('换号、连接代际、断线和 API 通道切换均使旧快照失效', async () => {
  const f = fixture(() => roster(2002, f.session.selfId));
  for (const change of [
    () => { f.session.selfId = f.identity.selfId = '6006'; },
    () => { f.session.bot._connectionEpoch++; },
    () => { f.session.bot._httpEpoch++; },
    () => { f.identity.peerId = 'peer-2'; },
    () => { f.session.bot = { ...f.session.bot }; },
    () => { f.session.bot.isConnected = false; },
  ]) {
    f.refresh();
    await nextTurn();
    assert.equal(f.read().has('2002'), true);
    change();
    assert.equal(f.read(), undefined);
  }
  f.session.bot.isConnected = true;
  f.identity.selfId = '1001';
  assert.equal(f.refresh(), undefined);
  await nextTurn();
  assert.equal(f.calls.length, 6);
});

test('旧连接仍在请求中时新连接可以独立刷新', async () => {
  const old = Promise.withResolvers();
  const f = fixture((_, n) => n === 1 ? old.promise : roster(7007));
  f.refresh();
  await nextTurn();
  f.session.bot._connectionEpoch++;
  f.refresh();
  await nextTurn();
  old.resolve(roster());
  await nextTurn();
  assert.deepEqual(f.read(), new Set(['1001', '7007', '3003']));
  assert.equal(f.calls.length, 2);
});

test('失败、空表、局部名单、错群和缺机器人身份时默认不展示，冷却内不重试', async () => {
  for (const reply of [
    null, [], [{ user_id: 2002 }], [{ user_id: 1001 }, { userId: 2002 }],
    [{ user_id: 1001 }, { user_id: [2002] }], { data: roster(), group_id: 71002 },
    [{ user_id: 1001 }, { user_id: 2002, group_id: 71002 }],
    { data: roster(), complete: false }, { data: roster(), has_more: true },
    { data: roster(), status: 'failed' }, { data: roster(), retcode: 100 },
    new Error('timeout'),
  ]) {
    const f = fixture(() => { if (reply instanceof Error) throw reply; return reply; });
    f.refresh();
    await nextTurn();
    assert.equal(f.refresh(), undefined);
    await nextTurn();
    assert.equal(f.calls.length, 1);
  }
});

test('名单过期后不沿用，失败后间隔重试，纯读取不会主动访问 OneBot', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const f = fixture((_, n) => n === 2 ? [] : roster());
  f.refresh();
  await nextTurn();
  t.mock.timers.tick(59_999);
  assert.equal(f.refresh().has('2002'), true);
  t.mock.timers.tick(1);
  assert.equal(f.read(), undefined);
  assert.equal(f.calls.length, 1);
  f.refresh();
  await nextTurn();
  t.mock.timers.tick(29_999);
  assert.equal(f.refresh(), undefined);
  await nextTurn();
  assert.equal(f.calls.length, 2);
  t.mock.timers.tick(1);
  f.refresh();
  await nextTurn();
  assert.equal(f.read().has('2002'), true);
  assert.equal(f.calls.length, 3);
});

test('多群同时冷启动限制后台并发，其他群不排队、不阻塞', async () => {
  const wait = Promise.withResolvers();
  const f = fixture(() => wait.promise);
  for (let i = 1; i <= 20; i++) assert.equal(f.refresh(`qq:group:${i}`), undefined);
  await nextTurn();
  assert.equal(f.calls.length, 2);
  wait.resolve(roster());
  await nextTurn();
  assert.equal(f.calls.length, 2);
  f.refresh('qq:group:3');
  await nextTurn();
  assert.equal(f.calls.length, 3);
});
