import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePlatformKey, isPrivateSessionKey } from '../src/platform-key.js';
import { createWakeSchedulerRuntime, createWakeTriggerAndDigestHelpers } from '../src/bridge/wake-scheduler-runtime.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';

const group = 'qq:group:6611', a = '1001', b = '1002', bot = '5555';
const start = Date.UTC(2026, 11, 29, 4);
const noop = () => {};

// Only the clock, inbox and final model boundary are simulated. Trigger
// selection, merging, busy replay and the platform recall notice are real.
function fixture(t, { atOnly = false, qqConversationMerge = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const cfg = { socialV2: {
    wake: { messageMergeEnabled: true, messageMergeWaitMs: 800, directBatchWindowMs: 500,
      privateMessageMergeWaitMs: 500, messageMergeMaxWaitMs: 10_000, qqConversationMerge },
    fastPath: { enabled: true, adaptiveMerge: true, smartMergeCadence: true, punctFastDebounce: true },
    send: { typingStatus: false },
  } };
  const socialV2 = { paused: false, conversations: new Map() };
  const sent = [], busy = new Set(), warmed = [], prepared = [], tickets = new WeakMap();
  function state(key = group) {
    if (!socialV2.conversations.has(key)) socialV2.conversations.set(key, {
      unread: [], recentMessages: [], lastUnreadSeq: 0, bootstrapSent: true,
      wakeConfig: { directBatchWindowMs: 500, triggers: {
        atMention: true, nameMention: true, probability: 0, keywords: ['博物馆'],
      } },
    });
    return socialV2.conversations.get(key);
  }
  const deps = {
    cfg, getCfg: () => cfg, socialV2, getSocialV2: () => socialV2, getSocialV2State: state,
    getSelfUserId: () => bot, getSelfNickCandidates: () => ['小猫'],
    pendingWakeKeys: busy, promptQueues: new Map(), isSessionAllowedInCurrentMode: () => true,
    getCurrentMode: () => 'reserved2', isGroupMutedNow: () => false, isIdleAgyGroup: () => true,
    isPrivateSessionKey, parsePlatformKey, hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => atOnly ? { preset: 'at_only' } : null,
    wakeRateLimitV2: () => ({ waitMs: 0 }), getState: () => ({ sessions: {} }),
    clearOwnerAlarmTimers: noop, saveSocialV2State: noop, log: noop,
    convKey: (kind, id, channel) => [channel, kind, id].join(':'), canonicalV2Key: key => key,
    replyInfoCache: new Map(), seenForwardIds: new Map(), messageMediaStore: new Map(),
    prewarmWakeInputs(key, reason, st, ticket) {
      const mark = { key, reason, trigger: st.pendingWakeTriggerSeq, time: Date.now() - start };
      tickets.set(ticket, mark);
      warmed.push(mark);
    },
    async sendWakePromptV2(key, reason, at, retry, prep, trigger) {
      prepared.push(tickets.get(prep));
      sent.push({ key, reason, trigger, time: Date.now() - start });
    },
  };
  const runtime = createWakeSchedulerRuntime(deps);
  const { evaluateWakeTriggerV2 } = createWakeTriggerAndDigestHelpers(deps);
  const { handleRecallNotice } = createMuxPendingAndNoticeHelpers({ ...deps, ...runtime });
  function add(uid, type = 'at', key = group, plain = type === 'name' ? '小猫，今天几号？' : '今天一起看展。') {
    const st = state(key), seq = ++st.lastUnreadSeq;
    const messageId = String(8000 + seq);
    const text = { type: 'text', data: { text: plain } };
    const message = type === 'at' ? [{ type: 'at', data: { qq: bot } }, text]
      : type === 'quote' ? [{ type: 'reply', data: { id: '7000' } }, text] : [text];
    const event = { message, user_id: uid, self_id: bot, message_id: messageId };
    const msg = { seq, receivedAt: Date.now(), time: Date.now(), userId: uid, messageId,
      plain, text: plain, tail: plain, media: [], hasMedia: false, atSelf: type === 'at', quoteTargetIsSelf: type === 'quote' };
    st.unread.push(msg);
    st.recentMessages.push(msg);
    const reason = evaluateWakeTriggerV2(key, st, event, parsePlatformKey(key).kind,
      plain, plain, type === 'quote', type === 'quote' ? bot : '', { incoming: msg });
    if (reason) runtime.scheduleWakeV2(key, reason);
    else runtime.extendPendingMessageMergeV2(key, st);
    return { seq, key, uid, messageId, reason };
  }
  function notify({ key, uid, messageId }) {
    const { platform, kind, id } = parsePlatformKey(key);
    const notice = { _channel: platform, user_id: uid, message_id: messageId,
      ...(kind === 'group' ? { notice_type: 'group_recall', group_id: id } : { notice_type: 'friend_recall' }) };
    return handleRecallNotice(notice);
  }
  function recall({ key, uid, messageId }) {
    assert.equal(notify({ key, uid, messageId }), true);
    assert.ok(state(key).recentMessages.some(row => row.messageId === messageId && row.recalled));
  }
  function until(ms) {
    const dt = start + ms - Date.now();
    assert.ok(dt >= 0);
    t.mock.timers.tick(dt);
  }
  function only(row, due) {
    until(due - 1);
    assert.deepEqual(sent, [], '不得借用已撤回消息的等待时间');
    until(due);
    assert.deepEqual(sent, [{ key: row.key, reason: row.reason, trigger: row.seq, time: due }]);
    state(row.key).unread = [];
    runtime.replayPendingWakeReasonsV2(row.key);
    until(due + 15_000);
    assert.equal(sent.length, 1, '回合处理完毕后不得由旧定时器或忙时队列重复触发');
  }
  return { state, add, recall, notify, sent, busy, runtime, until, only, warmed, prepared, deps };
}

// Here the timer has already released its trigger. Exercise the actual
// extension/limiter/dispatch path up to the (offline) model delivery boundary.
function dispatchFixture(t, hook) {
  const f = fixture(t), st = f.state(), posted = [], errors = [];
  const { deps } = f;
  deps.cfg.socialV2.wake.maxWakePerMinute = 5;
  st.wakeTimes = [];
  st.wakeConfig.infinite = true;
  const sender = createWakePromptAndScheduler({
    ...deps, extensionManager: hook && { runHook: hook },
    isOwnerPrivateSessionKey: () => false, isOwnerQqSessionKey: () => false,
    isOwnerChatSessionKey: () => false, ownerContext: { isTargetKey: () => false },
    activeWaits: new Map(), collectors: new Map(), v2TurnStartAt: new Map(),
    clearPendingFactCheckCooldown: noop, rollbackFactCheckAutoCooldown: noop,
    armPendingWakeLease: noop, disarmPendingWakeLease: noop, wakeReasonSeq: () => 0,
    log(line, detail) { if (/异常|失败/.test(line)) errors.push([line, detail]); },
    deliverPrompt(k, _, opts) { posted.push([k, opts.wakeReason, opts.triggerSeq]); return { ok: true }; },
  });
  const add = (uid, atSelf = true) => {
    const seq = ++st.lastUnreadSeq, messageId = String(8800 + seq);
    const msg = { seq, userId: uid, messageId, atSelf, plain: '看展吗', text: '看展吗',
      receivedAt: Date.now(), time: Date.now(), media: [] };
    st.unread.push(msg);
    st.recentMessages.push(msg);
    return { key: group, uid, seq, messageId };
  };
  t.after(() => assert.deepEqual(errors, []));
  return { ...f, st, sender, posted, add, send: row => sender.sendWakePromptV2(group, 'atMention', start, null, null, row.seq) };
}

test('发起唤醒前或等待插件时撤回，普通消息不可继承点名', async t => {
  let called = 0;
  const f = dispatchFixture(t, async () => { called++; f.recall(second); return {}; });
  const first = f.add(a), second = f.add(b);
  f.add(a, false);
  f.recall(first);
  await f.send(first);
  assert.equal(called, 0);
  await f.send(second);
  assert.equal(called, 1);
  assert.deepEqual(f.posted, []);
  assert.deepEqual(f.st.wakeTimes, []);
});

test('投递瞬间转忙时按原号排队，不能误认最后一条水话', async t => {
  const f = dispatchFixture(t), first = f.add(a);
  f.add(b, false);
  f.busy.add(group);
  await f.send(first);
  assert.deepEqual(f.st.pendingWakeReasons.map(r => r.seq), [first.seq]);
  f.recall(first);
  f.busy.clear();
  f.sender.replayPendingWakeReasonsV2(group);
  f.until(15_000);
  assert.deepEqual(f.posted, []);
  assert.deepEqual(f.st.pendingWakeReasons, []);
});

for (const withdrawn of [false, true]) {
  test('限频器重试保留原点名编号 · ' + (withdrawn ? '已撤回' : '仍有效'), async t => {
    const f = dispatchFixture(t), first = f.add(a);
    f.add(b, false);
    f.st.wakeTimes = Array(5).fill(start - 59_000);
    await f.send(first);
    assert.ok(f.st.rateLimitRetryTimer);
    if (withdrawn) f.recall(first);
    f.until(1499);
    assert.deepEqual(f.posted, []);
    f.until(1500);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.posted, withdrawn ? [] : [[group, 'atMention', first.seq]]);
  });
}

for (const who of ['甲', '乙']) {
  test('两次点名同时限频，撤回' + who + '后保留另一人的点名', async t => {
    const f = dispatchFixture(t);
    f.st.wakeTimes = Array(5).fill(start - 59_000);
    const first = f.add(a);
    await f.send(first);
    f.until(300);
    const second = f.add(b);
    await f.send(second);
    f.until(600);
    f.recall(who === '甲' ? first : second);
    f.until(1500);
    await new Promise(resolve => setImmediate(resolve));
    f.until(5300);
    await new Promise(resolve => setImmediate(resolve));
    f.until(15000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.posted, [[group, 'atMention', who === '甲' ? second.seq : first.seq]]);
  });
}

for (const type of ['at', 'name', 'quote']) {
  test('QQ 群撤回唯一点名，旧计时器不能再发起回复 · ' + type, t => {
    const f = fixture(t);
    const first = f.add(a, type);
    assert.equal(first.reason, type === 'name' ? 'nameMention' : 'atMention');
    f.until(700);
    f.recall(first);
    f.until(15_000);
    assert.deepEqual(f.sent, []);
  });

  test('撤回点名后同一人的普通话必须重新经过本群判断 · ' + type, t => {
    const f = fixture(t);
    const first = f.add(a, type);
    f.until(700);
    f.recall(first);
    f.until(900);
    assert.equal(f.add(a, 'ordinary').reason, null);
    f.until(15_000);
    assert.deepEqual(f.sent, []);
  });
}

for (const order of ['撤回再点名', '点名再撤回']) {
  test('甲撤回不抢占乙的点名，等待期从乙收到时计算 · ' + order, t => {
    const f = fixture(t);
    const first = f.add(a);
    f.until(500);
    if (order === '撤回再点名') f.recall(first);
    f.until(1_000);
    const second = f.add(b);
    assert.equal(second.reason, 'atMention');
    f.until(1_600);
    if (order === '点名再撤回') f.recall(first);
    f.only(second, 6_000);
  });
}

test('甲撤回后隔过原等待期再提问，不能先空转一轮', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(1_200);
  f.recall(first);
  f.until(5_400);
  assert.deepEqual(f.sent, []);
  f.only(f.add(a), 10_400);
});

test('甲乙都点名，只撤回乙的点名不影响甲', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(500);
  const second = f.add(b);
  f.until(1_300);
  f.recall(second);
  f.only(first, 5_000);
});

for (const firstRecalled of [true, false]) {
  test('两人的点名都撤回后，不得由定时器或重放唤醒 · ' + (firstRecalled ? '甲先撤' : '乙先撤'), t => {
    const f = fixture(t);
    const first = f.add(a);
    f.until(600);
    const second = f.add(b);
    f.until(900);
    f.recall(firstRecalled ? first : second);
    f.until(1_200);
    f.recall(firstRecalled ? second : first);
    f.until(8_000);
    f.runtime.replayPendingWakeReasonsV2(group);
    f.until(20_000);
    assert.deepEqual(f.sent, []);
  });
}

test('撤回前还有同一人的另一条有效点名，不能把两条都判作无效', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(500);
  const second = f.add(a);
  f.until(1_100);
  f.recall(second);
  f.until(4_999);
  assert.deepEqual(f.sent, []);
  f.until(5_000);
  assert.deepEqual(f.sent, [{ key: group, reason: first.reason, trigger: first.seq, time: 5_000 }]);
  f.until(7_000);
  assert.deepEqual(f.sent.map(r => r.trigger), [first.seq]);
  f.state().unread = [];
  f.until(8_000);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
});

test('同人先后点名，只撤回旧的一条，后一次点名和追问资格仍有效', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(500);
  const second = f.add(a);
  f.until(1_100);
  f.recall(first);
  f.only(second, 5_500);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
});

test('撤回前一轮已读的旧点名不影响新一轮的同人点名', t => {
  const f = fixture(t);
  const old = f.add(a);
  f.until(5_000);
  f.state().unread = [];
  const second = f.add(a);
  f.until(5_900);
  f.recall(old);
  f.until(10_000);
  assert.deepEqual(f.sent.map(r => r.trigger), [old.seq, second.seq]);
});

test('撤回旁人的非触发消息，不取消、不延迟有效点名', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(700);
  const extra = f.add(b, 'ordinary');
  assert.equal(extra.reason, null);
  f.until(1_000);
  f.recall(extra);
  f.only(first, 5_000);
});

test('普通群中撤回点名后仍允许原有关键词独立唤醒', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(800);
  f.recall(first);
  f.until(1_000);
  const keyword = f.add(a, 'ordinary', group, '今天逛博物馆。');
  assert.equal(keyword.reason, 'keyword:博物馆');
  f.only(keyword, 4_000);
});

test('仅 @ 群撤回点名后不会靠关键词唤醒，新的引用仍可正常触发', t => {
  const f = fixture(t, { atOnly: true });
  const first = f.add(a);
  f.until(800);
  f.recall(first);
  f.until(1_000);
  assert.equal(f.add(a, 'ordinary', group, '今天逛博物馆。').reason, null);
  f.until(1_500);
  f.only(f.add(b, 'quote'), 6_500);
});

test('忙时重放跳过已撤回的点名，保留其他人及其原本的安静窗口', t => {
  const f = fixture(t);
  f.busy.add(group);
  const first = f.add(a);
  f.until(1_000);
  const second = f.add(b);
  f.until(1_500);
  f.recall(first);
  f.until(2_000);
  f.busy.clear();
  f.runtime.replayPendingWakeReasonsV2(group);
  f.only(second, 6_000);
});

test('只撤回唯一点名时，依靠该点名才成立的补充话不能独立唤醒', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(600);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
  f.until(900);
  f.recall(first);
  f.until(8_000);
  assert.deepEqual(f.sent, []);
  assert.equal(f.add(a, 'ordinary').reason, null);
});

test('只撤回同一人的补充话，独立点名及其后续追问资格继续有效', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(600);
  const follow = f.add(a, 'ordinary');
  assert.equal(follow.reason, 'direct:followup');
  f.until(900);
  f.recall(follow);
  f.until(7_000);
  assert.deepEqual(f.sent.map(r => r.trigger), [first.seq]);
  f.state().unread = [];
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
});

test('甲撤回不清除乙独立建立的追问资格，且甲不能借乙的点名继续', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(500);
  f.add(b);
  f.until(1_100);
  f.recall(first);
  f.until(7_000);
  f.state().unread = [];
  assert.equal(f.add(b, 'ordinary').reason, 'direct:followup');
  assert.equal(f.add(a, 'ordinary').reason, null);
});

test('同人连续点名后撤回最新一条，仅恢复前次剩余的追问次数', t => {
  const f = fixture(t);
  f.add(a);
  for (const time of [100, 200, 300]) {
    f.until(time);
    assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
  }
  f.until(400);
  const next = f.add(a);
  f.until(500);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
  f.until(600);
  f.recall(next);
  f.until(700);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
  f.until(800);
  assert.equal(f.add(a, 'ordinary').reason, null, '撤回不能额外送五次续聊');
});

test('同人连续点名，已撤回的旧点名不会在撤回新点名后复活', t => {
  const f = fixture(t);
  const old = f.add(a);
  f.until(500);
  const next = f.add(a);
  f.until(800);
  f.recall(old);
  f.until(900);
  f.recall(next);
  f.until(1_000);
  assert.equal(f.add(a, 'ordinary').reason, null);
  f.until(10_000);
  assert.deepEqual(f.sent, []);
});

for (const live of [true, false]) {
  test('新点名撤回时只恢复仍然有效的上一轮已读点名 · ' + (live ? '有效' : '已超三分钟'), t => {
    const f = fixture(t);
    const old = f.add(a);
    f.until(5_000);
    f.state().unread = [];
    f.until(179_000);
    const next = f.add(a);
    f.until(live ? 179_500 : 180_001);
    f.recall(next);
    assert.equal(f.add(a, 'ordinary').reason, live ? 'direct:followup' : null);
    f.until(190_000);
    assert.deepEqual(f.sent.map(r => r.trigger), live ? [old.seq, 3] : [old.seq]);
  });
}

test('旧版点名记录没有可用的历史窗口时仍可正常撤回', t => {
  const f = fixture(t);
  for (const prior of [undefined, null, {}]) {
    const old = f.add(a);
    const entry = f.state()._catchReplyMap.get(a);
    if (prior === undefined) delete entry.prior;
    else entry.prior = prior;
    f.recall(old);
    assert.equal(f.add(a, 'ordinary').reason, null);
  }
  f.until(10_000);
  assert.deepEqual(f.sent, []);
});

test('撤回发生在预热之前，旧预热与旧发送都不执行', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(500);
  f.recall(first);
  f.until(4_500);
  f.until(5_000);
  assert.deepEqual(f.warmed, []);
  assert.deepEqual(f.sent, []);
});

test('撤回发生在预热之后，新触发只能使用自己的预热结果', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(4_500);
  assert.deepEqual(f.warmed.map(r => r.trigger), [first.seq]);
  f.until(4_600);
  const next = f.add(b);
  f.until(4_700);
  f.recall(first);
  f.until(5_000);
  f.until(9_100);
  assert.deepEqual(f.warmed.map(r => r.trigger), [first.seq, next.seq]);
  f.only(next, 9_600);
  assert.strictEqual(f.prepared[0], f.warmed[1]);
});

for (const order of [[0, 1], [1, 0]]) {
  test('三人先后点名，前两人撤回，丙仍按自己原本的到达时间等待 · ' + order.join('→'), t => {
    const f = fixture(t);
    const first = f.add(a);
    f.until(700);
    const second = f.add(b);
    f.until(1_700);
    const third = f.add('1003');
    const rows = [first, second];
    f.until(2_400);
    f.recall(rows[order[0]]);
    f.until(2_900);
    f.recall(rows[order[1]]);
    f.recall(rows[order[0]]);
    f.until(4_500);
    f.until(5_200);
    f.until(6_200);
    assert.deepEqual(f.warmed.map(r => r.trigger), [third.seq]);
    f.only(third, 6_700);
  });
}

test('忙时已撤回点名和依附它的后续普通话不能再从队列唤醒', t => {
  const f = fixture(t);
  f.busy.add(group);
  const first = f.add(a);
  f.until(700);
  assert.equal(f.add(a, 'ordinary').reason, 'direct:followup');
  f.until(800);
  f.recall(first);
  f.busy.clear();
  f.until(1_000);
  assert.equal(f.runtime.replayPendingWakeReasonsV2(group), null);
  f.until(6_000);
  assert.equal(f.runtime.replayPendingWakeReasonsV2(group), null);
  f.until(16_000);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.warmed, []);
});

test('三人忙时排队，重放前后分别撤回甲乙，多次重放仍只回答丙一次', t => {
  const f = fixture(t);
  f.busy.add(group);
  const first = f.add(a);
  f.until(600);
  const second = f.add(b);
  f.until(1_100);
  const third = f.add('1003');
  f.until(1_400);
  f.recall(first);
  f.busy.clear();
  f.until(1_600);
  f.runtime.replayPendingWakeReasonsV2(group);
  f.until(1_900);
  f.recall(second);
  f.until(2_100);
  f.runtime.replayPendingWakeReasonsV2(group);
  f.runtime.replayPendingWakeReasonsV2(group);
  f.until(5_600);
  assert.deepEqual(f.warmed.map(r => r.trigger), [third.seq]);
  f.only(third, 6_100);
});

for (const [earlyReplayCount, timer] of [[1], [3], [1, 'replyCheck'], [1, 'timeout']]) {
  const detail = earlyReplayCount + ' 次' + (timer ? '，混合 ' + timer : '');
  test('仍忙时提前重放不会丢掉未撤回的下一人 · ' + detail, t => {
    const f = fixture(t);
    f.busy.add(group);
    const first = f.add(a);
    f.until(600);
    const second = f.add(b);
    if (timer) {
      f.until(750);
      f.runtime.queueBusyWakeV2(group, f.state(), timer);
    }
    f.until(1_100);
    for (let i = 0; i < earlyReplayCount; i++) f.runtime.replayPendingWakeReasonsV2(group);
    f.until(1_200);
    f.recall(first);
    f.until(1_500);
    f.busy.clear();
    f.runtime.replayPendingWakeReasonsV2(group);
    f.only(second, 5_600);
  });
}

test('关闭 QQ 连续消息合并时，忙中重放，后撤乙仍应答甲', t => {
  const f = fixture(t, { qqConversationMerge: false });
  f.busy.add(group);
  const first = f.add(a);
  f.until(300);
  const second = f.add(b);
  f.until(900);
  f.runtime.replayPendingWakeReasonsV2(group);
  f.until(1_200);
  f.recall(second);
  f.until(1_500);
  f.busy.clear();
  f.runtime.replayPendingWakeReasonsV2(group);
  f.until(3_000);
  f.until(14_000);
  assert.deepEqual(f.sent.map(r => r.trigger), [first.seq]);
});

for (const evicted of [false, true]) {
  test('甲点名已从未读移出后再撤回，乙仍按自己的起点触发 · ' + (evicted ? '近期列表已滚出' : '近期列表仍在'), t => {
    const f = fixture(t);
    const first = f.add(a);
    f.until(600);
    const second = f.add(b);
    f.until(1_000);
    const st = f.state();
    st.unread = st.unread.filter(row => row.messageId !== first.messageId);
    if (evicted) st.recentMessages = st.recentMessages.filter(row => row.messageId !== first.messageId);
    assert.equal(f.notify(first), true, '仍在等待的触发即使原文已滚出，也有可靠消息号可供取消');
    f.until(4_500);
    f.until(5_100);
    assert.deepEqual(f.warmed.map(r => r.trigger), [second.seq]);
    f.only(second, 5_600);
  });
}

test('无关撤回不能按序号猜测消息号而取消另一人的点名', t => {
  const f = fixture(t);
  const first = f.add(a);
  f.until(700);
  assert.equal(f.notify({ ...first, uid: b, messageId: String(first.seq) }), false);
  assert.equal(f.notify({ ...first, messageId: '' }), false);
  assert.equal(f.notify({ ...first, messageId: undefined }), false);
  assert.equal(f.notify({ ...first, key: 'qq:group:6612' }), false);
  assert.equal(f.notify({ ...first, key: 'wechat:group:6611' }), false);
  f.only(first, 5_000);
});

test('两个群同时滚出相同的消息号，撤回仅取消事件所属群的计时器', t => {
  const f = fixture(t);
  const first = f.add(a);
  const other = f.add(a, 'at', 'qq:group:6612');
  assert.equal(first.messageId, other.messageId);
  f.until(700);
  for (const key of [first.key, other.key]) {
    f.state(key).unread = [];
    f.state(key).recentMessages = [];
  }
  assert.equal(f.notify(first), true);
  // Reintroduction after a context refresh simulates the other group's
  // original live message coming back into view, without scheduling it twice.
  const row = { userId: a, messageId: other.messageId, seq: other.seq, receivedAt: start, plain: '今天一起看展。' };
  f.state(other.key).unread = [row];
  f.state(other.key).recentMessages = [row];
  f.only(other, 5_000);
});

test('QQ 群撤回不能取消同号微信群、其他 QQ 群或该发言人的私聊', t => {
  const f = fixture(t);
  const first = f.add(a);
  const wx = f.add(a, 'at', 'wechat:group:6611');
  const other = f.add(a, 'at', 'qq:group:6612');
  const dm = f.add(a, 'ordinary', 'qq:private:1001');
  f.until(1);
  f.recall(first);
  f.until(500);
  f.until(5_000);
  f.until(15_000);
  assert.deepEqual(f.sent.map(r => r.key).sort(), [wx.key, other.key, dm.key].sort());
  assert.ok(f.sent.every(r => r.trigger === 1));
});
