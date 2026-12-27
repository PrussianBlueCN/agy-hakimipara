import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createAdminLegacyAndPokeHandlers } from '../src/bridge/admin-legacy-and-poke.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { markPokeText } from '../src/bridge/qq-poke-context.js';
import { clearQqPokeTurn, getQqPokeTurn } from '../src/bridge/qq-poke-turn.js';
import { convKey } from '../src/bridge/bootstrap-fs-and-lock.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';

const noop = () => {}, yes = () => true, no = () => false, empty = () => '';
const { extractContextQueryV2 } = createWakeAndRoleHelpers({});
const self = '88033', a = '81001', b = '81002', c = '81003';
const question = '电脑蓝屏怎么修？';
const statement = '出门拍星空时我发现镜头边上总会出现一圈绿色的光斑';
let nextGroup = 763000;

// Exercise real notice intake, unread rows, batching, wake hooks, prompt
// construction and the guarded group_poke action. No account or model.
function fixture(t, { rng = 0, first = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-21T12:00:00+08:00') });
  const gid = String(++nextGroup), key = convKey('group', gid, 'qq');
  const control = { rng, mode: 'reserved2', muted: false, allowed: true, blocked: false, hook: () => ({}), tool: true };
  const calls = { draws: [], hooks: [], pokes: [], prompts: [], schedules: [], errors: [] };
  const cfg = { ownerQQ: '930001', allow: { groups: [gid], private: [a] }, socialV2: {
    enabled: true, memoryV2: { enabled: true }, context: {}, send: { typingStatus: false },
    wake: { messageMergeEnabled: false, directBatchWindowMs: 500 }, sticker: { enabled: false },
  } };
  const socialV2 = { paused: false, conversations: new Map() };
  function state(k = key) {
    if (!socialV2.conversations.has(k)) socialV2.conversations.set(k, {
      unread: [], recentMessages: [], lastUnreadSeq: 0, lastReadThroughSeq: 0, agentToken: 'offline',
      wakeConfig: { infinite: true, triggers: { poke: true, atMention: true } },
      bootstrapSent: !first, wakeTimes: [], sendTimes: [], ownerProactive: {},
    });
    return socialV2.conversations.get(k);
  }
  const bot = { _connectionEpoch: 1, async raw(action, params) {
    calls.pokes.push({ action, ...params });
    return { ok: true };
  } };
  t.mock.method(globalThis, 'fetch', () => { calls.errors.push('unexpected fetch'); throw new Error('offline'); });
  t.after(() => assert.deepEqual(calls.errors, [], '不允许联网或吞掉唤醒异常'));
  const deps = {
    cfg, getCfg: () => cfg, socialV2, getSocialV2: () => socialV2, getSocialV2State: state,
    getCurrentMode: () => control.mode, getState: () => ({ sessions: {} }), getSelfUserId: () => self,
    allowed: yes, modeAllowed: () => control.allowed, isSessionAllowedInCurrentMode: () => control.allowed,
    isGroupMutedNow: () => control.muted, isPokeBlockedByOverride: () => control.blocked,
    resolveSessionWakeOverrideV2: () => control.blocked ? { preset: 'at_only' } : null,
    ignoredSender: no, isOwnerUser: no, isOwnerChatSessionKey: no, isOwnerQqSessionKey: no, isOwnerPrivateSessionKey: no,
    ownerContext: { isTargetKey: no }, appendActivity: noop, onOwnerPrivateIncomingV2: noop,
    qqPokeRng() { calls.draws.push(Date.now()); return control.rng; },
    resolveGroupMemberName: async (_, uid) => control.resolveName?.(uid) ?? '同名成员',
    convKey, canonicalV2Key: k => k, parsePlatformKey, isGroupSessionKey, getBotForKey: () => bot,
    captureSendGuard: () => () => control.guard?.(), v2ToolEnabled: tool => tool !== 'sendPoke' || control.tool,
    sqliteMemory: { growth: { unified: true }, recordEvent: noop, buildPromptInjection: empty },
    extensionManager: { hasHook: yes, async runHook(name, ctx) {
      if (name !== 'onBeforeWake') return {};
      calls.hooks.push({ key: ctx.sessionKey, reason: ctx.reason });
      return control.hook(ctx);
    } },
    MAX_SEEN_MESSAGE_IDS: 1000, TURN_BUSY_LEASE_MS: 60_000,
    rollbackFactCheckAutoCooldown: noop, clearPendingFactCheckCooldown: noop, saveSocialV2State: noop,
    armPendingWakeLease: noop, disarmPendingWakeLease: noop, clearAllPendingWakeLeases: noop,
    scheduleOwnerProactiveV2: noop, clearOwnerAlarmTimers: noop, ensureWakeableV2: noop,
    getSelfNickCandidates: () => ['小猫'], isCliProcessIdentityBound: yes,
    rememberSeenForwardIds: (_, ids) => ids, getStickerEntries: () => [],
    ensureOwnerProactiveState: st => st.ownerProactive, wakeReasonSeq: () => 0,
    findV2MessageBySeq: (st, n) => st.unread.find(m => m.seq === n),
    roleForWake: () => ({ full: false, text: '角色' }), resolveSessionRole: () => '小猫',
    selfIdentityTextV2: empty, extractContextQueryV2, formatMemoryV2: empty, sharedMemory: { buildPromptInjection: empty },
    companionState: { buildPromptLine: empty }, agyDailySchedule: { buildPromptInjection: empty, getActiveStudioLinkText: empty },
    groupStyleManager: { buildPromptInjection: empty }, ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: empty, formatInitialPromptV2: empty, replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: empty, selfRefShownSessions: new Set(), pendingWakeKeys: new Set(), promptQueues: new Map(),
    hostLookupUsedKeys: new Set(), activeTurnReadOnlyLeases: new Map(), pendingFactCheckByKey: new Map(),
    pendingNcmEventByKey: new Map(), seenMessageIds: new Set(), turnLeaseNoted: new Set(),
    wakeConfigUpdatedKeys: new Set(), markReadCalledKeys: new Set(), wakeConfigMissCount: new Map(),
    activeWaits: new Map(), collectors: new Map(), v2TurnStartAt: new Map(), replyInfoCache: new Map(),
    messageMediaStore: new Map(), seenForwardIds: new Map(),
    log(...args) { if (/计划唤醒异常|投递失败|合并群拍处理失败/.test(args[0])) calls.errors.push(args.join(' ')); },
    deliverPrompt(k, _text, { wakeReason, qqPokeTurn, beforeDispatch }) {
      const turn = getQqPokeTurn(state(k));
      if (turn && (turn !== qqPokeTurn || typeof beforeDispatch !== 'function')) {
        calls.errors.push('群拍未绑定投递时复核');
      }
      control.beforeDispatch?.();
      if (beforeDispatch?.() === false) return { ok: true, skipped: true };
      const prompt = scheduler.buildWakePromptV2(k, wakeReason);
      calls.prompts.push({ key: k, reason: wakeReason, turn, prompt });
      return { ok: true };
    },
  };
  deps.appendSocialV2PokeImpl = createSnapshotAndNoticesRuntime(deps).appendSocialV2PokeImpl;
  const scheduler = createWakePromptAndScheduler(deps);
  const { handlePokeNoticeImpl } = createAdminLegacyAndPokeHandlers({
    ...deps, appendSocialV2Poke: scheduler.appendSocialV2Poke,
    scheduleWakeV2(...args) { calls.schedules.push(args); return scheduler.scheduleWakeV2(...args); },
  });
  const { handleRecallNotice } = createMuxPendingAndNoticeHelpers(deps);
  const poke = (userId = a, opts = {}) => handlePokeNoticeImpl({
    notice_type: 'notify', sub_type: 'poke', self_id: self, group_id: gid, user_id: userId, target_id: self, ...opts,
  }, cfg);
  let id = 100;
  function say(text = question, userId = a, k = key) {
    const receivedAt = Date.now();
    const msg = scheduler.appendSocialV2Message(k, '同名成员', text, text, false, false, String(++id), [], userId, [], receivedAt, true);
    assert.ok(markPokeText({ key: k, msg, selfId: self, receivedAt, text }));
    return msg;
  }
  function recall(msg) {
    assert.ok(handleRecallNotice({ notice_type: 'group_recall', group_id: gid, message_id: msg.messageId }));
  }
  function read(k = key) {
    const st = state(k);
    st.lastReadThroughSeq = st.lastUnreadSeq;
    st.unread = [];
  }
  function end(k = key) {
    const st = state(k);
    clearQqPokeTurn(st, getQqPokeTurn(st));
    deps.pendingWakeKeys.delete(k);
    read(k);
  }
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await flush();
  }
  async function settle() {
    await advance(4_000);
    await advance(1_000);
  }
  return { key, gid, state, calls, cfg, deps, control, socialV2, scheduler, poke, say, recall, read, end, advance, settle };
}

const outcome = f => [f.calls.pokes.length, f.calls.prompts.length];
const backTo = (f, uid) => ({ action: 'group_poke', group_id: Number(f.gid), user_id: Number(uid) });

for (const [label, rng, expected] of [['静默', 0, [0, 0]], ['仅回拍', 0.7, [1, 0]], ['仅文字', 0.99, [0, 1]]]) {
  test('首次群拍等满四秒后只做一次选择，' + label, async t => {
    const f = fixture(t, { first: true, rng });
    const at = Date.now();
    await f.poke();
    assert.equal(f.calls.schedules.length, 1);
    const [k, , replay, direct] = f.calls.schedules[0];
    assert.equal(k, f.key);
    assert.equal(replay, null);
    assert.equal(direct.qqPoke, f.state().unread[0]);
    assert.equal(direct.receivedAt, at);
    await f.advance(3_999);
    assert.deepEqual(outcome(f), [0, 0]);
    assert.equal(f.calls.draws.length, 0);
    await f.advance(1);
    await f.advance(1_000);
    assert.deepEqual(f.calls.draws, [at + 4_000]);
    assert.deepEqual(outcome(f), expected);
    assert.equal(f.state()._catchReplyMap?.has(a) ?? false, false);
    if (expected[0]) assert.deepEqual(f.calls.pokes, [backTo(f, a)]);
    if (expected[1]) {
      const m = f.calls.prompts[0];
      assert.equal(m.reason, 'poke');
      assert.equal(m.turn.kind, 'reply');
      assert.equal(m.turn.multi, false);
    }
  });
}

test('微信与普通 QQ 私聊原样唤醒，不走 QQ 群抽签或回拍分支', async t => {
  const f = fixture(t, { rng: 0.7 });
  await f.poke(a, { _channel: 'wechat' });
  await f.poke(a, { group_id: null });
  await f.advance(1_000);
  const keys = [convKey('group', f.gid, 'wechat'), convKey('private', a, 'qq')];
  assert.deepEqual(f.calls.prompts.map(p => p.key).sort(), keys.sort());
  assert.ok(f.calls.prompts.every(p => p.reason === 'poke' && !p.turn));
  assert.deepEqual([f.calls.pokes, f.calls.draws], [[], []]);
});

test('同一人连拍不延长首拍计时，只回一次且不误清其他普通消息', async t => {
  const f = fixture(t, { rng: 0.7 });
  const unrelated = f.say('路过', b);
  const at = Date.now();
  await f.poke();
  await f.advance(1_000);
  await f.poke();
  await f.advance(2_999);
  await f.poke();
  assert.deepEqual(outcome(f), [0, 0]);
  await f.advance(1);
  await f.advance(5_000);
  assert.deepEqual(f.calls.draws, [at + 4_000]);
  assert.deepEqual(f.calls.pokes, [backTo(f, a)]);
  assert.equal(f.calls.prompts.length, 0);
  assert.deepEqual(f.state().unread, [unrelated]);
});

test('冷却从首拍开始，未满 30 秒不再回应，满 30 秒后可重新参与', async t => {
  const f = fixture(t, { rng: 0.7 });
  await f.poke();
  await f.settle();
  await f.advance(24_999);
  await f.poke(b);
  await f.advance(1);
  await f.poke(c);
  await f.settle();
  assert.deepEqual(f.calls.pokes, [backTo(f, a), backTo(f, c)]);
  assert.equal(f.calls.draws.length, 2);
  assert.equal(f.calls.prompts.length, 0);
});

for (const rng of [0.7, 0.99]) {
  test('多人纯拍只合并一次，不挑个人回拍，抽值 ' + rng, async t => {
    const f = fixture(t, { rng });
    await f.poke();
    await f.advance(500);
    await f.poke(b);
    await f.poke(a);
    await f.advance(3_500);
    await f.advance(1_000);
    assert.deepEqual(outcome(f), [0, rng > 0.8 ? 1 : 0]);
    assert.equal(f.calls.draws.length, 1);
    if (rng > 0.8) {
      const m = f.calls.prompts[0];
      assert.equal(m.reason, 'poke');
      assert.equal(m.turn.kind, 'reply');
      assert.equal(m.turn.multi, true);
      assert.match(m.prompt, /多人合并回应一次/);
    }
  });
}

test('同一时间不同群各自合并、各自发送，使用真实 QQ 号而非相同的群名片', async t => {
  const f = fixture(t, { rng: 0.7 });
  const other = '911789';
  f.cfg.allow.groups.push(other);
  await f.poke();
  await f.poke(b, { group_id: other });
  await f.settle();
  assert.deepEqual(f.calls.pokes, [backTo(f, a), { ...backTo(f, b), group_id: Number(other) }]);
  assert.equal(f.calls.prompts.length, 0);
});

test('拍别人、自己发出或会话关闭的群拍不会触发，普通群拍仍可唤醒', async t => {
  const f = fixture(t, { rng: 0.99 });
  await f.poke(a, { target_id: b });
  await f.poke(self);
  f.control.blocked = true;
  await f.poke(a);
  f.control.blocked = false;
  f.state().wakeConfig.triggers.poke = false;
  await f.poke(a);
  await f.settle();
  assert.deepEqual(f.calls.schedules, []);
  assert.deepEqual(outcome(f), [0, 0]);
  f.state().wakeConfig.triggers.poke = true;
  await f.poke(c);
  await f.settle();
  assert.deepEqual(outcome(f), [0, 1]);
});

for (const [reason, stop] of [
  ['忙碌', f => f.deps.promptQueues.set(f.key, { running: true, queue: [] })],
  ['禁言', f => { f.control.muted = true; }],
  ['暂停', f => { f.socialV2.paused = true; }],
  ['改为仅点名', f => { f.control.blocked = true; }],
  ['禁用拍一拍', f => { f.state().wakeConfig.triggers.poke = false; }],
  ['撤销准入', f => { f.control.allowed = false; }],
  ['退出二代社交模式', f => { f.control.mode = 'chat'; }],
  ['替换会话', f => { f.socialV2.conversations.delete(f.key); f.state(); }],
  ['清理定时器', f => f.scheduler.clearSocialV2Timers(f.key)],
]) {
  test('四秒内' + reason + '，本批纯拍不回拍、不唤醒也不排队', async t => {
    const f = fixture(t, { rng: 0.7 });
    const st = f.state();
    await f.poke();
    await f.advance(2_000);
    stop(f);
    await f.settle();
    assert.deepEqual(outcome(f), [0, 0]);
    assert.deepEqual(st.pendingWakeReasons ?? [], []);
    assert.equal(getQqPokeTurn(st), null);
  });
}

test('单人纯拍的插件可跳过唤醒并回拍一次，不能叠加内置动作或模型', async t => {
  const f = fixture(t, { rng: 0.99 });
  f.control.hook = () => ({ skip: true, pokeBack: true });
  await f.poke(b);
  await f.settle();
  assert.deepEqual(f.calls.hooks, [{ key: f.key, reason: 'poke' }]);
  assert.deepEqual(f.calls.pokes, [backTo(f, b)]);
  assert.equal(f.calls.prompts.length, 0);
  assert.equal(getQqPokeTurn(f.state()), null);
});

test('多人纯拍时扩展也不能任意回戳其中一个群友', async t => {
  const f = fixture(t, { rng: 0.99 });
  f.control.hook = () => ({ skip: true, pokeBack: true });
  await f.poke();
  await f.poke(b);
  await f.settle();
  assert.deepEqual(f.calls.pokes, []);
});

test('异步插件处理期间原拍已读，不能把回戳目标换成后来的人', async t => {
  const f = fixture(t, { rng: 0.99 });
  const wait = Promise.withResolvers();
  f.control.hook = () => wait.promise;
  await f.poke();
  await f.settle();
  assert.equal(f.calls.hooks.length, 1);
  f.read();
  await f.poke(b);
  wait.resolve({ skip: true, pokeBack: true });
  await flush();
  await f.settle();
  assert.deepEqual(outcome(f), [0, 0]);
});

function checkAddressed(f, expected) {
  assert.deepEqual(outcome(f), [0, 1]);
  const m = f.calls.prompts[0];
  assert.equal(m.reason, 'atMention');
  assert.equal(m.turn.kind, 'addressed');
  assert.deepEqual(m.turn.contexts.map(ctx => [ctx.senderId, ctx.seqs, ctx.texts]), expected);
  assert.deepEqual([...f.state()._catchReplyMap.keys()].sort(), [...new Set(expected.map(row => row[0]))].sort());
  assert.match(m.prompt, /按被点名直接回答/);
  for (const [, , texts] of expected) {
    for (const line of texts) assert.ok(m.prompt.includes(line));
  }
}

for (const [label, line] of [['已读未答的明确短问', question], ['同一人较长正文', statement]]) {
  test(label + '后正好 8 秒拍，四秒合并不会使正文超时', async t => {
    const f = fixture(t);
    const m = f.say(line);
    f.read();
    await f.advance(8_000);
    await f.poke();
    await f.settle();
    checkAddressed(f, [[a, [m.seq], [line]]]);
    assert.deepEqual(f.calls.draws, []);
    f.end();
    assert.doesNotMatch(f.scheduler.buildWakePromptV2(f.key, 'atMention'), /【本轮 QQ 群拍】/);
  });
}

test('纯拍进入冷却后，自己的问题仍能点名，旁人插一句不改变正文归属', async t => {
  const f = fixture(t, { rng: 0.7 });
  await f.poke(c);
  await f.settle();
  assert.deepEqual(f.calls.pokes, [backTo(f, c)]);
  await f.advance(300);
  const m = f.say(question);
  await f.advance(200);
  f.say('围观', b);
  await f.poke();
  await f.settle();
  assert.deepEqual(f.calls.pokes, [backTo(f, c)]);
  assert.equal(f.calls.prompts.length, 1);
  const p = f.calls.prompts[0];
  assert.equal(p.reason, 'atMention');
  assert.deepEqual(p.turn.contexts.map(ctx => [ctx.senderId, ctx.seqs, ctx.texts]), [[a, [m.seq], [question]]]);
});

test('同批两位同名群友各自拍自己的正文，只唤醒一次，分别保留来源', async t => {
  const f = fixture(t);
  const x = f.say(question);
  await f.poke();
  await f.advance(300);
  const y = f.say(statement, b);
  await f.poke(b);
  await f.settle();
  checkAddressed(f, [[a, [x.seq], [question]], [b, [y.seq], [statement]]]);
  assert.equal(f.calls.prompts[0].turn.multi, true);
});

test('批次里只有一个人的正文被撤回，只把剩下的正文交给模型', async t => {
  const f = fixture(t);
  const removed = f.say(question);
  await f.poke();
  await f.advance(300);
  const remaining = f.say(statement, b);
  await f.poke(b);
  f.recall(removed);
  await f.settle();
  checkAddressed(f, [[b, [remaining.seq], [statement]]]);
  assert.ok(!f.calls.prompts[0].prompt.includes(question));
});

test('计时中唯一的提问撤回，不引用旧句，也不退回纯拍抽签', async t => {
  const f = fixture(t, { rng: 0.99 });
  const m = f.say(question);
  await f.poke();
  f.recall(m);
  await f.settle();
  assert.deepEqual(outcome(f), [0, 0]);
  assert.deepEqual(f.calls.draws, []);
});

for (const [label, prepare] of [
  ['正文已过八秒', async f => { f.say(); await f.advance(8_001); }],
  ['问题是同名的另一人发的', f => f.say(question, b)],
  ['正文已答复', f => { f.say(); f.state().lastAiReplyAt = Date.now(); }],
  ['命令文本', f => f.say('/agy 怎么修电脑')],
  ['转述内容', f => f.say('朋友说电脑蓝屏怎么修？')],
  ['随口问候', f => f.say('在吗')],
]) {
  test(label + '时不升级为点名，走普通群拍', async t => {
    const f = fixture(t);
    await prepare(f);
    await f.poke();
    await f.settle();
    assert.deepEqual(outcome(f), [0, 0]);
    assert.equal(f.calls.draws.length, 1);
  });
}

test('当前回合已经收到问题时，拍一拍不再排一次相同的回答', async t => {
  const f = fixture(t, { rng: 0.99 });
  const m = f.say();
  f.deps.promptQueues.set(f.key, { running: true, queue: [] });
  f.state().modelSeenSeqs = new Set([m.seq]);
  await f.poke();
  await f.settle();
  f.deps.promptQueues.clear();
  f.scheduler.replayPendingWakeReasonsV2(f.key);
  await f.settle();
  assert.deepEqual(outcome(f), [0, 0]);
  assert.deepEqual(f.state().unread, [m]);
});

test('正在答别的问题时，点名先排队，结束后只答该拍者的问题', async t => {
  const f = fixture(t);
  f.deps.promptQueues.set(f.key, { running: true, queue: [] });
  const m = f.say();
  await f.poke();
  await f.settle();
  assert.deepEqual(outcome(f), [0, 0]);
  assert.deepEqual(f.state().pendingWakeReasons.map(p => p.reason), ['atMention']);
  f.deps.promptQueues.clear();
  f.scheduler.replayPendingWakeReasonsV2(f.key);
  await f.settle();
  checkAddressed(f, [[a, [m.seq], [question]]]);
});

test('投递前最后一步收到撤回，放弃本轮并解除群拍标记', async t => {
  const f = fixture(t);
  const m = f.say();
  let attempted = 0;
  f.control.beforeDispatch = () => { attempted++; f.recall(m); };
  await f.poke();
  await f.settle();
  assert.equal(attempted, 1);
  assert.deepEqual(outcome(f), [0, 0]);
  assert.equal(getQqPokeTurn(f.state()), null);
  assert.equal(f.deps.pendingWakeKeys.has(f.key), false);
});

test('点名时即便插件要求跳过并回拍，也不能对问题额外执行回戳', async t => {
  const f = fixture(t, { rng: 0.7 });
  f.control.hook = () => ({ skip: true, pokeBack: true });
  f.say();
  await f.poke();
  await f.settle();
  assert.deepEqual(f.calls.hooks, [{ key: f.key, reason: 'atMention' }]);
  assert.deepEqual(outcome(f), [0, 0]);
});

test('回拍权限关闭时保持沉默，不改发文字也不重抽', async t => {
  const f = fixture(t, { rng: 0.7 });
  f.control.tool = false;
  await f.poke();
  await f.settle();
  f.control.tool = true;
  await f.advance(40_000);
  assert.deepEqual(outcome(f), [0, 0]);
  assert.equal(f.calls.draws.length, 1);
});

test('昵称查询花费 400 毫秒，8 秒判断仍以真实收到拍一拍的时间为准', async t => {
  const f = fixture(t);
  const m = f.say();
  await f.advance(7_900);
  const lookup = Promise.withResolvers();
  f.control.resolveName = () => lookup.promise;
  const receipt = f.poke();
  await f.advance(400);
  lookup.resolve('同名成员');
  await receipt;
  await f.settle();
  checkAddressed(f, [[a, [m.seq], [question]]]);
});

test('同一人对同一问题连拍只引用一遍，动作不变成正文', async t => {
  const f = fixture(t, { rng: 0.7 });
  const original = f.say();
  await f.poke();
  await f.advance(1_000);
  await f.poke();
  await f.settle();
  checkAddressed(f, [[a, [original.seq], [question]]]);
  assert.deepEqual(f.calls.draws, []);
});

test('两人的问题都已排队，甲撤回后仍只回乙的问题', async t => {
  const f = fixture(t);
  f.deps.promptQueues.set(f.key, { running: true, queue: [] });
  const removed = f.say(question);
  await f.poke();
  await f.settle();
  const remaining = f.say(statement, b);
  await f.poke(b);
  await f.settle();
  assert.equal(f.state().pendingWakeReasons.length, 2);
  f.recall(removed);
  f.deps.promptQueues.clear();
  f.scheduler.replayPendingWakeReasonsV2(f.key);
  await f.settle();
  checkAddressed(f, [[b, [remaining.seq], [statement]]]);
  assert.ok(!f.calls.prompts[0].prompt.includes(question));
});

test('四秒合并已结束，插件等待期间重置会话仍会撤销回拍', async t => {
  const f = fixture(t, { rng: 0.7 });
  const wait = Promise.withResolvers();
  f.control.hook = () => wait.promise;
  await f.poke();
  await f.settle();
  assert.equal(f.calls.hooks.length, 1);
  f.scheduler.clearSocialV2Timers(f.key);
  wait.resolve({ skip: true, pokeBack: true });
  await flush();
  assert.deepEqual(outcome(f), [0, 0]);
});
