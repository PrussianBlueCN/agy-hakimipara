import test from 'node:test';
import assert from 'node:assert/strict';
import { OneBotClient } from '../src/onebot-client.js';
import { classifyGroupSendError, matchRecoveredGroupHistory } from '../src/onebot/group-send-recovery.js';

const ok = data => ({ status: 'ok', retcode: 0, data });
const failed = (retcode = 241) => ({ status: 'failed', retcode, wording: 'delivery was not confirmed' });
const msg = (id, uid = 11, message = 'hello') => ({
  user_id: uid, group_id: 77, message_id: id, message, time: Math.floor(Date.now() / 1000),
});

// Exercise the actual call/send paths with only the transport stubbed.
function fixture(t) {
  const bot = new OneBotClient({ mode: 'ws-reverse', reconnect: false });
  t.after(() => bot.close());
  const f = { bot, actions: [], login: () => ok({ user_id: 11 }), send: () => failed(), history: () => [msg(88)] };
  bot.groupSendRecovery = { delaysMs: [50] };
  bot.request = async (action, params) => {
    f.actions.push(action);
    if (action === 'get_login_info') return f.login();
    if (action === 'send_group_msg' || action === 'send_private_msg') return f.send();
    if (action === 'get_group_msg_history') {
      assert.equal(params.group_id, 77);
      return ok({ messages: await f.history() });
    }
    assert.fail(action);
  };
  return f;
}

for (const timeout of ['OneBot WS 请求 send_group_msg 超时 (10000ms)', 'OneBot HTTP 请求超时 (10000ms)']) {
  test(timeout + ' runs a history check without resending', async t => {
    const f = fixture(t);
    f.send = () => { throw new Error(timeout); };
    assert.equal(classifyGroupSendError(new Error(timeout)), 'ambiguous');
    assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 88, recovered: true });
    assert.deepEqual(f.actions, ['send_group_msg', 'get_login_info', 'get_group_msg_history']);
  });
}

for (const loginFirst of [true, false]) {
  test('same text cannot consume an already confirmed ID, loginFirst=' + loginFirst, async t => {
    const f = fixture(t);
    if (loginFirst) await f.bot.getLoginInfo();
    f.send = () => ok({ message_id: 88 });
    await f.bot.sendGroupMessage(77, 'hello');
    f.send = () => failed();
    await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
    f.history = () => [msg(88), msg(89)];
    assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 89, recovered: true });
    await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
    assert.equal(f.actions.filter(a => a === 'get_login_info').length, 1);
    assert.equal(f.actions.filter(a => a === 'send_group_msg').length, 4);
  });
}

test('private, permanent, disabled and explicitly skipped sends never probe', async t => {
  const f = fixture(t);
  await assert.rejects(f.bot.sendPrivateMessage(12, 'hello'), { retcode: 241 });
  await assert.rejects(f.bot.sendGroupMessage(77, 'hello', { groupSendRecovery: { enabled: false } }), { retcode: 241 });
  await assert.rejects(f.bot.sendGroupMessage(77, 'hello', { skipRecovery: true }), { retcode: 241 });
  for (const code of [110, 120]) {
    f.send = () => failed(code);
    await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: code });
  }
  assert.deepEqual(f.actions, ['send_private_msg', ...Array(4).fill('send_group_msg')]);
});

test('reject unrelated groups, replies and different media even with the same text', () => {
  const target = '[CQ:reply,id=12]hello[CQ:image,file=one]';
  const match = (entry, sentMessage = target) => matchRecoveredGroupHistory({
    historyMessages: [entry], selfId: '11', groupId: '77', sentMessage,
  });
  assert.equal(match({ ...msg(1, 11, target), group_id: 78 }), null);
  assert.equal(match(msg(1, 12, target)), null);
  for (const text of ['hello', 'hello[CQ:image]', '[CQ:reply,id=12]hello',
    '[CQ:reply,id=78]hello[CQ:image]', '[CQ:reply,id=12]hello[CQ:video]', target + '[CQ:image]']) {
    assert.equal(match(msg(1, 11, text)), null);
  }
  assert.equal(match(msg(1, 11, target), 'hello'), null);
  const segments = [{ type: 'reply', data: { id: 12 } }, { type: 'text', data: { text: 'hello' } },
    { type: 'image', data: { file: 'server-renamed' } }];
  assert.deepEqual(match({ ...msg(2, 11, segments), group_id: undefined }), { message_id: 2, recovered: true });
});

test('changing accounts during history lookup cannot recover or consume a stale receipt', async t => {
  const f = fixture(t);
  await f.bot.getLoginInfo();
  f.history = async () => {
    f.login = () => ok({ user_id: 22 });
    await f.bot.getLoginInfo();
    return [msg(88)];
  };
  await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
  f.history = () => [msg(88, 22), msg(99, 11)];
  assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 88, recovered: true });
});

test('same epoch peer switch rejects a late login, uses verified active peer only', async t => {
  const f = fixture(t);
  let peer = { peerId: 'a', selfId: '11', verifiedSelfId: '' };
  f.bot._getActiveActionPeer = () => peer;
  f.login = () => {
    peer = { peerId: 'b', selfId: '22', verifiedSelfId: '22' };
    return ok({ user_id: 11 });
  };
  await f.bot.getLoginInfo();
  f.history = () => [msg(88, 22), msg(99, 11)];
  assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 88, recovered: true });
  assert.deepEqual(f.actions, ['get_login_info', 'send_group_msg', 'get_group_msg_history']);
});

test('failed or contradictory login cannot reuse the previous identity', async t => {
  const f = fixture(t);
  f.bot._getActiveActionPeer = () => ({ peerId: 'a', selfId: '11', verifiedSelfId: '11' });
  await f.bot.getLoginInfo();
  f.login = () => failed(403);
  await assert.rejects(f.bot.getLoginInfo(), { retcode: 403 });
  await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
  f.login = () => ok({ user_id: 22 });
  await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
  assert.equal(f.actions.includes('get_group_msg_history'), false);
});

test('an older concurrent login on the same connection cannot replace the newer account', async t => {
  const f = fixture(t);
  let finish;
  f.login = () => new Promise(resolve => { finish = resolve; });
  const first = f.bot.getLoginInfo();
  f.login = () => ok({ user_id: 22 });
  await f.bot.getLoginInfo();
  finish(ok({ user_id: 11 }));
  await first;
  f.history = () => [msg(88, 22), msg(99, 11)];
  assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 88, recovered: true });
});

for (const loginFirst of [true, false]) {
  test('temporary login failure preserves confirmed and pending IDs, loginFirst=' + loginFirst, async t => {
    const f = fixture(t);
    if (loginFirst) await f.bot.getLoginInfo();
    f.send = () => ok({ message_id: 88 });
    await f.bot.sendGroupMessage(77, 'hello');
    f.login = () => failed(403);
    await assert.rejects(f.bot.getLoginInfo(), { retcode: 403 });
    f.login = () => ok({ user_id: 11 });
    f.send = () => failed();
    await assert.rejects(f.bot.sendGroupMessage(77, 'hello'), { retcode: 241 });
    assert.deepEqual(f.actions.slice(-3), ['send_group_msg', 'get_login_info', 'get_group_msg_history']);
    f.login = () => ok({ user_id: 22 });
    await f.bot.getLoginInfo();
    f.history = () => [msg(88, 22)];
    assert.deepEqual(await f.bot.sendGroupMessage(77, 'hello'), { message_id: 88, recovered: true });
  });
}
