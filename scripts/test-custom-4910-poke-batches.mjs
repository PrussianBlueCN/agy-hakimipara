import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import { cancelQqPokes, enqueueQqPoke } from '../src/bridge/qq-poke-batches.js';
import { markPokeText } from '../src/bridge/qq-poke-context.js';

const self = '90001', alice = '11111', bob = '22222';
const start = Date.UTC(2026, 11, 27, 4);
const question = '这个怎么修', long = '我把两块显示器都接到桌面电脑上了，切换输入后总有一块没信号';
const clock = t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  return ms => t.mock.timers.tick(ms);
};

let group = 12345;
function fixture(key = 'qq:group:' + ++group, selfId = self) {
  const calls = [];
  const st = { key, recentMessages: [], unread: [] };
  const flush = event => calls.push(event);
  let seq = 0;
  function append(row) {
    const m = { ...row, time: Date.now(), seq: ++seq };
    st.recentMessages.push(m);
    st.unread.push(m);
    return m;
  }
  function text(plain = question, userId = alice) {
    const msg = append({ messageId: String(seq + 100), userId, plain, isSelf: false });
    assert.equal(markPokeText({ key, msg, selfId, receivedAt: msg.time, text: plain }), true);
    return msg;
  }
  function poke(userId = alice) {
    return append({ kind: 'poke', userId, poke: { targetIsSelf: true, groupId: key.split(':')[2], targetId: selfId } });
  }
  const enqueue = (m, options = {}) => enqueueQqPoke({ key, st, poke: m, receivedAt: Date.now(), flush, ...options });
  function tap(userId, options) {
    const msg = poke(userId);
    assert.equal(enqueue(msg, options), true);
    return msg;
  }
  return { key, st, calls, text, poke, enqueue, tap };
}

test('4 秒固定窗口按首拍接收时刻计算，去重复、保留原对象且不更改未读', t => {
  const tick = clock(t);
  const f = fixture();
  tick(450);
  const first = f.tap(alice, { receivedAt: start });
  assert.equal(f.enqueue(first), false);
  assert.equal(f.enqueue({ ...first }), false);
  tick(3549);
  const second = f.tap();
  const before = structuredClone(f.st);
  assert.deepEqual(f.calls, []);
  tick(1);
  assert.equal(f.calls.length, 1);
  const result = f.calls[0];
  assert.deepEqual(result, { key: f.key, st: f.st, pokes: [first, second], contexts: [], multi: false, suppressed: false });
  assert.equal(result.pokes[0], first);
  assert.equal(result.pokes[1], second);
  assert.equal(result.st, f.st);
  assert.deepEqual(f.st, before);
  assert.equal(f.enqueue(second), false);
  tick(30000);
  assert.equal(f.calls.length, 1);
});

test('姓名解析先后颠倒时窗口只能提前；同群多人只排一次，另群独立', t => {
  const tick = clock(t);
  const a = fixture(), b = fixture();
  tick(100);
  a.tap();
  tick(300);
  a.tap(bob, { receivedAt: start });
  b.tap(bob);
  tick(3599);
  assert.equal(a.calls.length, 0);
  tick(1);
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].multi, true);
  assert.equal(a.calls[0].pokes.length, 2);
  assert.equal(b.calls.length, 0);
  tick(400);
  assert.equal(b.calls[0].multi, false);
  assert.equal(b.calls[0].st, b.st);
  assert.equal(b.calls[0].pokes.length, 1);
});

test('纯拍静默也启动 30 秒冷却，冷却期内各拍只消化且不会延长', t => {
  const tick = clock(t);
  const f = fixture();
  f.tap();
  tick(4000);
  const p1 = f.tap(bob);
  tick(25999);
  const p2 = f.tap();
  assert.deepEqual(f.calls.map(e => e.suppressed), [false, true, true]);
  assert.deepEqual(f.calls.slice(1).map(e => e.pokes), [[p1], [p2]]);
  tick(1);
  f.tap();
  tick(3999);
  assert.equal(f.calls.length, 3);
  tick(1);
  assert.equal(f.calls.at(-1).suppressed, false);
  assert.equal(f.calls.length, 4);
});

test('定时器阻塞时第 4 秒先封旧窗，边界上的纯拍归入冷却', t => {
  const tick = clock(t);
  const f = fixture();
  const first = f.tap();
  t.mock.timers.setTime(start + 4000);
  const second = f.tap();
  assert.deepEqual(f.calls.map(e => e.pokes), [[first], [second]]);
  assert.deepEqual(f.calls.map(e => e.suppressed), [false, true]);
  tick(31000);
  assert.equal(f.calls.length, 2);
});

test('冷却期间带新正文的拍可开独立一窗，连续拍同段只提供一次；其他人可合并', t => {
  const tick = clock(t);
  const f = fixture();
  f.tap();
  tick(5000);
  const msg = f.text();
  const p1 = f.tap();
  tick(200);
  const p2 = f.tap();
  tick(200);
  const p3 = f.tap(bob);
  assert.equal(f.calls.length, 1);
  tick(3600);
  assert.equal(f.calls.length, 2);
  const { contexts, pokes, multi, suppressed } = f.calls[1];
  assert.equal(multi, true);
  assert.equal(suppressed, false);
  assert.deepEqual(pokes, [p1, p2, p3]);
  assert.deepEqual(contexts, [{ kind: 'question', senderId: alice, seqs: [msg.seq], texts: [question] }]);
});

test('普通唤醒只读未答不算叫醒，同一段跨窗再拍只消化，新的同文对象仍能重开', t => {
  const tick = clock(t);
  const f = fixture();
  const old = f.text();
  f.st.lastReadThroughSeq = old.seq;
  f.tap();
  tick(4000);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].contexts[0].seqs, [old.seq]);
  const repeated = f.tap();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].pokes, [repeated]);
  assert.equal(f.calls[1].suppressed, true);
  assert.deepEqual(f.calls[1].contexts, []);
  const fresh = f.text();
  f.tap();
  tick(4000);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].suppressed, false);
  assert.deepEqual(f.calls[2].contexts[0].seqs, [fresh.seq]);
});

test('精确清理窗口和冷却，旧状态清理不影响同号新会话', t => {
  const tick = clock(t);
  const f = fixture(), next = fixture(f.key);
  f.tap();
  tick(3000);
  assert.equal(cancelQqPokes('qq:group:1', f.st), false);
  assert.equal(cancelQqPokes(f.key, f.st), true);
  assert.equal(cancelQqPokes(f.key, f.st), false);
  tick(1500);
  assert.equal(f.calls.length, 0);
  f.tap();
  tick(4000);
  assert.equal(f.calls.length, 1);
  assert.equal(cancelQqPokes(f.key, f.st), true);
  f.tap();
  assert.equal(f.calls.length, 1);
  tick(4000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].suppressed, false);
  next.tap();
  assert.equal(cancelQqPokes(f.key, f.st), true);
  tick(4000);
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0].suppressed, false);
});

test('同批不同成员和同人追加正文各自保留，只有仍有效的上下文参与', t => {
  const tick = clock(t);
  const f = fixture();
  const old = f.text();
  f.tap();
  const next = f.text(long);
  f.tap();
  const other = f.text('这个应该怎么设置', bob);
  f.tap(bob);
  old.recalled = true;
  tick(4000);
  assert.equal(f.calls.length, 1);
  const result = f.calls[0];
  assert.equal(result.suppressed, false);
  assert.equal(result.multi, true);
  assert.equal(result.pokes.length, 3);
  assert.deepEqual(result.contexts, [
    { kind: 'long', senderId: alice, seqs: [next.seq], texts: [long] },
    { kind: 'question', senderId: bob, seqs: [other.seq], texts: [other.plain] },
  ]);
});

test('8 秒按拍下时算，查昵称和合并不占用时限，超时和晚到正文不追认', t => {
  const tick = clock(t);
  const a = fixture(), b = fixture(), c = fixture();
  a.text();
  b.text();
  tick(8450);
  a.tap(alice, { receivedAt: start + 8000 });
  b.tap(alice, { receivedAt: start + 8001 });
  c.tap();
  c.text();
  tick(4000);
  assert.equal(a.calls[0].contexts.length, 1);
  assert.equal(b.calls[0].contexts.length, 0);
  assert.equal(c.calls[0].contexts.length, 0);
});

for (const [name, change] of [
  ['撤回', (_f, msg) => { msg.recalled = true; }],
  ['改写', (_f, msg) => { msg.plain = '这个应该怎么设置'; }],
  ['机器人已答', f => { f.st.lastAiReplyAt = Date.now(); }],
  ['新增实际回复', f => f.st.recentMessages.push({ isSelf: true })],
  ['替换成同序号同文', (f, msg) => {
    const replacement = { ...msg };
    assert.ok(markPokeText({ key: f.key, msg: replacement, selfId: self, receivedAt: msg.time, text: msg.plain }));
    f.st.recentMessages[0] = replacement;
  }],
]) {
  test('原文' + name + '时只消化原拍，不降级为娱乐', t => {
    const tick = clock(t);
    const f = fixture();
    const msg = f.text();
    const p = f.tap();
    tick(2000);
    change(f, msg);
    tick(2000);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].contexts, []);
    assert.deepEqual(f.calls[0].pokes, [p]);
    assert.equal(f.calls[0].suppressed, true);
  });
}

test('连续正文只要缺一段，即使剩余正文独立成立也不换题', t => {
  const tick = clock(t);
  const f = fixture();
  const original = f.text('上次开机时就这样');
  f.text();
  f.tap();
  original.recalled = true;
  tick(4000);
  assert.equal(f.calls[0].suppressed, true);
  assert.deepEqual(f.calls[0].contexts, []);
});

test('换状态或换账号后旧计时器不触发，群号相同也不能串批', t => {
  const tick = clock(t);
  const old = fixture(), next = fixture(old.key);
  old.tap();
  tick(10);
  next.tap();
  tick(4000);
  assert.equal(old.calls.length, 0);
  assert.equal(next.calls.length, 1);
  const account = fixture();
  account.tap();
  tick(10);
  const changed = account.poke();
  changed.poke.targetId = '90002';
  assert.ok(account.enqueue(changed));
  tick(4000);
  assert.equal(account.calls.length, 1);
  assert.deepEqual(account.calls[0].pokes, [changed]);
});

test('私聊、微信、裸群号、非本人目标、非群拍、账号不符、重复或非法事件不建窗', t => {
  const tick = clock(t);
  for (const key of ['qq:private:12345', 'wechat:group:12345', 'group:12345', 'qq:group:012345', 'qq:group:0']) {
    const f = fixture(key);
    assert.equal(f.enqueue(f.poke()), false);
  }
  const f = fixture();
  const raw = f.poke();
  for (const override of [
    { userId: '' }, { userId: self }, { kind: 'poke-text' }, { seq: 0 }, { isSelf: true }, { recalled: true },
    { poke: { ...raw.poke, groupId: '2345' } }, { poke: { ...raw.poke, targetIsSelf: false } },
  ]) assert.equal(f.enqueue({ ...raw, ...override }), false);
  assert.equal(f.enqueue(raw, { st: { key: 'qq:group:42' } }), false);
  assert.equal(f.enqueue(raw, { receivedAt: start + 1 }), false);
  assert.equal(f.enqueue(raw, { flush: null }), false);
  tick(4000);
  assert.equal(f.calls.length, 0);
});

test('回调同步或异步失败均不重试、不泄露未处理拒绝，也不阻塞后续有效窗口', async t => {
  const tick = clock(t);
  const f = fixture();
  f.tap(alice, { flush: async () => { throw Error('test reject'); } });
  tick(4000);
  f.tap(bob, { flush: () => { throw Error('test throw'); } });
  await nextTick();
  tick(26000);
  f.tap();
  tick(4000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].suppressed, false);
});
