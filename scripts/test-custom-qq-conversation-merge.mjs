import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePlatformKey, isPrivateSessionKey } from '../src/platform-key.js';
import { qqConversationMergeEnabled, qqConversationWaitMs } from '../src/message-merge.js';
import { createWakeSchedulerRuntime, createWakeTriggerAndDigestHelpers, isDirectedWakeReason } from '../src/bridge/wake-scheduler-runtime.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';

const group = 'qq:group:6611', dm = 'qq:private:1001', bot = '5555', a = '1001', b = '1002';
const picture = { kind: 'image', file: 'local' };
const face = { type: 'face', data: { id: '14' } };
const at = { type: 'at', data: { qq: bot } };
const start = Date.UTC(2026, 11, 29, 4);
const noop = () => {};

// Real scheduler with a virtual clock, an in-memory inbox and no model or bot.
function fixture(t, wake = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const cfg = { socialV2: {
    wake: { messageMergeEnabled: true, messageMergeWaitMs: 800, directBatchWindowMs: 500,
      privateMessageMergeWaitMs: 500, messageMergeMaxWaitMs: 10000, qqConversationMerge: true, ...wake },
    fastPath: { enabled: true, adaptiveMerge: true, smartMergeCadence: true, directAtTurbo: true,
      punctFastDebounce: true, adaptiveQuestions: true },
    send: { typingStatus: false },
  } };
  const socialV2 = { paused: false, conversations: new Map() };
  const sent = [], busy = new Set();
  function state(key) {
    if (!socialV2.conversations.has(key)) socialV2.conversations.set(key, {
      unread: [], recentMessages: [], lastUnreadSeq: 0,
      wakeConfig: { directBatchWindowMs: 500, triggers: { atMention: true, nameMention: true, probability: 0 } },
    });
    return socialV2.conversations.get(key);
  }
  const deps = {
    cfg, socialV2, getSocialV2State: state, getSelfUserId: () => bot, getSelfNickCandidates: () => ['小猫'],
    pendingWakeKeys: busy, promptQueues: new Map(), isSessionAllowedInCurrentMode: () => true,
    getCurrentMode: () => 'reserved2', isGroupMutedNow: () => false, isIdleAgyGroup: () => true,
    isPrivateSessionKey, parsePlatformKey, hasAtAllWithoutExplicitSelf: () => false,
    resolveSessionWakeOverrideV2: () => null, wakeRateLimitV2: () => ({ waitMs: 0 }),
    getState: () => ({ sessions: {} }), clearOwnerAlarmTimers: noop, saveSocialV2State: noop, log: noop,
    async sendWakePromptV2(key, reason, at, retry, prep, trigger) {
      sent.push({ key, reason, trigger, time: Date.now() - start });
    },
  };
  const runtime = createWakeSchedulerRuntime(deps);
  const { evaluateWakeTriggerV2 } = createWakeTriggerAndDigestHelpers(deps);
  function add(key, plain, { uid = a, media = [], reason, segments, quote = false, delay = 0, turbo = false } = {}) {
    const st = state(key), seq = ++st.lastUnreadSeq;
    const msg = { seq, receivedAt: Date.now() - delay, time: Date.now(), userId: uid, messageId: String(seq),
      plain, text: plain, tail: plain.slice(-200), media, hasMedia: media.length > 0, quoteTargetIsSelf: quote };
    st.unread.push(msg);
    st.recentMessages.push(msg);
    const event = { user_id: uid, self_id: bot, message: segments || [{ type: 'text', data: { text: plain } }] };
    if (reason === undefined) {
      reason = evaluateWakeTriggerV2(key, st, event, isPrivateSessionKey(key) ? 'private' : 'group',
        plain, plain, quote, '', { incoming: msg });
    }
    if (reason) runtime.scheduleWakeV2(key, reason, null, turbo ? { msg, text: plain, intakeClear: () => true } : null);
    else runtime.extendPendingMessageMergeV2(key, st);
    return reason;
  }
  return { cfg, state, add, sent, busy, runtime, deps, evaluateWakeTriggerV2, tick: ms => t.mock.timers.tick(ms) };
}

test('显式启用且限定规范 QQ 会话，旧配置、同号微信和系统事件保留原路径', t => {
  const f = fixture(t);
  const wake = f.cfg.socialV2.wake;
  for (const key of ['private:1001', 'wechat:private:1001', 'qq:group:0', 'qq:private:001', 'qq:private:999999999999999999', 'qq:group:x']) {
    assert.equal(qqConversationMergeEnabled(wake, key), false, key);
  }
  assert.equal(qqConversationMergeEnabled({ qqConversationMerge: 'true' }, dm), false);
  assert.equal(qqConversationMergeEnabled({ ...wake, messageMergeEnabled: false }, dm), false);
  f.add('wechat:private:1001', '在吗');
  delete wake.qqConversationMerge;
  f.add(dm, '在吗');
  f.tick(50);
  assert.deepEqual(f.sent.map(r => r.time), [50, 50]);
  wake.qqConversationMerge = true;
  f.runtime.scheduleWakeV2(group, 'admin');
  f.tick(500);
  assert.equal(f.sent.at(-1).reason, 'admin');
});

test('短问、点名、普通群聊、长句、未完成句及图片在旧等待参数下仍按新时长触发', t => {
  const f = fixture(t);
  const rows = [
    [dm, '在吗', {}, 5000], [group, '怎么了？', { segments: [at], turbo: true }, 5000],
    ['qq:group:11', '小猫', {}, 5000], ['qq:group:12', '收到', { quote: true }, 5000],
    ['qq:group:13', '周五出去玩。', { reason: 'keyword:出去' }, 3000],
    ['qq:private:14', '刚才那件事，我想说，', {}, 6000],
    ['qq:private:15', '给你看个东西', {}, 6000],
    ['qq:group:16', '这个问题可以从两方面看。'.repeat(4), { reason: 'atMention' }, 6000],
    ['qq:private:17', '[图片]', { media: [picture] }, 7000],
    ['qq:group:18', '@小猫[图片]', { media: [picture], reason: 'atMention' }, 7000],
    ['qq:private:19', '在吗', { reason: 'bootstrap' }, 5000],
  ];
  for (const [key, text, opts, wait] of rows) {
    f.add(key, text, opts);
    assert.equal(f.state(key).pendingWakeDeadlineAt, start + wait, key);
  }
  for (const wait of [3000, 5000, 6000, 7000]) {
    f.tick(start + wait - Date.now() - 1);
    assert.equal(f.sent.length, rows.filter(r => r[3] < wait).length);
    f.tick(1);
    assert.equal(f.sent.length, rows.filter(r => r[3] <= wait).length);
  }
});

test('补图、表情和短句滚动延后，不能把未完句提前收口，第一条后最多等 12 秒', t => {
  const f = fixture(t);
  f.add(group, '我的意思是，', { segments: [at] });
  f.tick(700);
  f.add(group, '[图片]', { media: [picture] });
  assert.equal(f.state(group).pendingWakeDeadlineAt, start + 6000);
  f.tick(4000);
  f.add(group, '[表情]', { segments: [face] });
  assert.equal(f.state(group).pendingWakeDeadlineAt, start + 9700);
  f.tick(4000);
  f.add(group, '这样呢？');
  assert.equal(f.state(group).pendingWakeDeadlineAt, start + 12000);
  f.tick(3299);
  assert.deepEqual(f.sent, []);
  f.tick(1);
  assert.deepEqual(f.sent, [{ key: group, reason: 'atMention', trigger: 1, time: 12000 }]);
});

test('同会话旁人不会拖延、提前或抢走触发者，另一私聊独立收口', t => {
  const f = fixture(t);
  f.add(group, '天气', { reason: 'keyword:天气' });
  f.tick(1000);
  f.add(group, '续上句，', { uid: b, reason: null });
  f.add(group, '打个招呼', { uid: b, segments: [at] });
  f.add(dm, '有空吗');
  f.tick(2000);
  assert.deepEqual(f.sent, [{ key: group, reason: 'keyword:天气', trigger: 1, time: 3000 }]);
  assert.equal(f.state(group).pendingWakeReasons[0].seq, 3);
  f.state(group).unread = [];
  assert.equal(f.runtime.replayPendingWakeReasonsV2(group), null, '已被该轮处理时不重复唤醒');
  f.tick(3000);
  assert.equal(f.sent.at(-1).key, dm);
});

test('重放按同人的首条计时，第二条入队前的处理时间也计入安静窗口', t => {
  const f = fixture(t);
  f.busy.add(dm);
  f.add(dm, '给你看个东西');
  f.tick(5200);
  f.add(dm, '[图片]', { media: [picture], delay: 200 });
  f.tick(3000);
  f.busy.clear();
  f.runtime.replayPendingWakeReasonsV2(dm);
  f.tick(1799);
  assert.equal(f.sent.length, 0);
  f.tick(1);
  assert.deepEqual(f.sent, [{ key: dm, reason: 'private', trigger: 1, time: 10000 }]);
  assert.equal(f.state(dm).unread.length, 2);
});

test('忙时同一人升级为显式 @ 仍沿用原首条 12 秒，不借用另一人的更早时间', t => {
  const f = fixture(t);
  f.busy.add(group);
  f.add(group, '我也有个问题', { uid: b, reason: 'question' });
  f.tick(2200);
  f.add(group, '小猫', { reason: 'nameMention' });
  f.tick(8200);
  f.add(group, '你看看？', { segments: [at] });
  f.busy.clear();
  f.runtime.replayPendingWakeReasonsV2(group);
  assert.equal(f.state(group).pendingWakeDeadlineAt, start + 14200);
  f.tick(3800);
  assert.deepEqual(f.sent, [{ key: group, reason: 'atMention', trigger: 3, time: 14200 }]);
});

test('旧序号已读或者撤回时不抢占另一条待回复消息的唤醒机会', t => {
  const f = fixture(t);
  f.busy.add(group);
  f.add(group, '先看这个', { segments: [at] });
  f.add(group, '他说了什么', { uid: b, reason: 'question' });
  f.state(group).unread[0].recalled = true;
  f.busy.clear();
  f.runtime.replayPendingWakeReasonsV2(group);
  f.tick(3000);
  assert.deepEqual(f.sent, [{ key: group, reason: 'question', trigger: 2, time: 3000 }]);
});

test('群里刚回复后，纯表情不消耗追问次数，静图、带正文、点名或明确求图不被吞', t => {
  const f = fixture(t), st = f.state(group);
  f.add(group, '看看这个', { segments: [at] });
  f.tick(5500);
  st.unread = [];
  st.recentMessages.push({ isSelf: true, time: Date.now(), plain: '好呀' });
  f.tick(1000);
  for (const seg of [face, { type: 'mface', data: { summary: '小猫' } },
    { type: 'image', data: { sub_type: 1 } }, { type: 'image', data: { emoji_id: '43' } }]) {
    assert.equal(f.add(group, '[表情:小猫]', { segments: [seg] }), null);
    assert.equal(st.pendingWakeTimer, null);
  }
  assert.equal(st._catchReplyMap.get(a).rounds, 0);
  assert.equal(f.add(group, '[图片]', { media: [picture], segments: [{ type: 'image', data: { summary: '表情' } }] }), 'direct:followup');
  assert.equal(st.pendingWakeDeadlineAt, Date.now() + 7000);
  assert.equal(f.add(group, '这张像吗？', { segments: [face, { type: 'text', data: { text: '这张像吗？' } }] }), 'direct:followup');
  assert.equal(f.add(group, '[表情]', { segments: [at, face] }), 'atMention');
  assert.equal(f.add(group, '[表情]', { segments: [face], quote: true }), 'atMention');
  st.recentMessages.push({ isSelf: true, time: Date.now(), plain: '把表情包发给我看看' });
  f.tick(100);
  assert.equal(f.add(group, '[表情]', { segments: [face] }), 'direct:followup');
  assert.equal(f.add(dm, '[表情]', { segments: [face] }), 'private');
});

test('命令无需额外等待，控制台关闭后沿用旧的合并策略', t => {
  const f = fixture(t);
  for (const plain of ['/help', '/agy resume', '.提取视频']) {
    assert.equal(qqConversationWaitMs({ key: dm, reason: 'private', message: { plain } }), 0);
  }
  f.add(dm, '/help');
  f.tick(0);
  assert.equal(f.sent[0].time, 0);
  f.cfg.socialV2.wake.qqConversationMerge = false;
  f.add(group, '问个问题', { reason: 'direct:followup' });
  assert.equal(f.state(group).pendingWakeDeadlineAt, Date.now() + 800);
});

test('QQ 真实入站解析和调度一起运行，点名再补图只唤醒一轮，发送以后才过滤纯表情', async t => {
  const f = fixture(t), st = f.state(group);
  st.bootstrapSent = true;
  const { extractMediaFromSegments } = createConfigAndTokenGuard({});
  const shared = { ...f.deps, getCfg: () => f.cfg, getSocialV2: () => f.deps.socialV2,
    getSelfDisplayName: () => '小猫', isOwnerQqSessionKey: () => false,
    convKey: (kind, id, channel) => [channel, kind, id].join(':'), messageMediaStore: new Map(),
    seenMessageIds: new Set(), rememberSeenForwardIds: (_key, ids) => ids, sqliteMemory: { recordEvent: noop } };
  const { appendSocialV2Message } = createWakePromptAndScheduler(shared);
  const { handleIncoming } = createIncomingCommandAndChatHandler({
    ...shared, appendSocialV2Message, evaluateWakeTriggerV2: f.evaluateWakeTriggerV2, isDirectedWakeReason,
    scheduleWakeV2: f.runtime.scheduleWakeV2, extendPendingMessageMergeV2: f.runtime.extendPendingMessageMergeV2,
    sessionTransportMap: new Map(), qqEntityIds: { groups: new Set(), friends: new Set() },
    pending: new Map(), factCheckAutoCooldown: new Map(), extractMediaFromSegments,
    modeAllowed: () => true, ignoredSender: () => false, readRoleState: () => ({}),
    feedSlangWindow: noop, sanitizeDisplayName: v => String(v ?? '').trim(),
    repeatChain: { observe: () => ({ shouldRepeat: false }) }, appendActivity: noop,
    silenceJudge: { evaluateAsync: async () => ({ blocked: false }) },
  });
  let id = 0;
  const receive = (...message) => handleIncoming('group', 6611, {
    post_type: 'message', message_type: 'group', sub_type: 'normal', group_id: 6611, self_id: Number(bot),
    time: Math.floor(Date.now() / 1000), user_id: Number(a), message_id: ++id, message,
  }, f.cfg, { liveOneBot: true });
  await receive(at, { type: 'text', data: { text: '能帮我看看吗？' } });
  f.tick(750);
  await receive({ type: 'image', data: { file: 'photo.jpg' } });
  assert.equal(st.unread.at(-1).hasMedia, true);
  assert.equal(st.pendingWakeDeadlineAt, Date.now() + 5000);
  f.tick(5000);
  assert.equal(f.sent.length, 1);
  assert.equal(st.unread.length, 2);
  st.unread = [];
  st.recentMessages.push({ isSelf: true, time: Date.now(), plain: '看起来是过曝了' });
  f.tick(800);
  await receive({ type: 'image', data: { file: 'meme.gif', sub_type: 1 } });
  assert.equal(st.pendingWakeTimer, null);
  await receive({ type: 'image', data: { file: 'another.jpg', sub_type: 0 } });
  assert.equal(st.pendingWakeReason, 'direct:followup');
  assert.equal(st.pendingWakeDeadlineAt, Date.now() + 7000);
});
