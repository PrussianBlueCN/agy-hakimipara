import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { convKey } from '../src/bridge/bootstrap-fs-and-lock.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';

const group = 'qq:group:732031', other = 'qq:group:732032', wx = 'wechat:group:732031';
const dm = 'qq:private:732031', member = '715901', self = '827052';
const minute = 60_000, day = 1440 * minute;
const noon = Date.parse('2026-12-21T12:00:00+08:00');
const noop = () => {}, yes = () => true;
const markers = /纸船编号|纸鹤暗号|紫色松鼠|黄铜台灯|73203[12]|715901|827052|qq:|wechat:|https?:|@|\[CQ:/i;

// Real message intake, group growth and SQLite. Only time, delivery and the
// optional standalone semantic judge are simulated. No live account is used.
function fixture(t, { model = false, now = noon, activate = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const dir = mkdtempSync(join(tmpdir(), 'hk-ice-delivery-'));
  const memory = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '732031' });
  t.after(() => {
    memory.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const cfg = {
    ownerQQ: '732031', allow: { groups: ['732031', '732032'], private: ['732031'] },
    proactiveGroupIds: ['732031'], heartIcebreakerGroupIds: [group],
    semanticAux: { enabled: model },
    socialV2: {
      enabled: true, memoryV2: { enabled: true }, wake: {}, context: {},
      proactive: { enabled: true, checkIntervalMinMs: minute, checkIntervalMaxMs: minute, probability: 1 },
    },
  };
  const switches = { allowed: true, muted: false, provider: false, mode: 'reserved2', blocked: false,
    decide: () => ({ choice: 'send' }), delivery: true };
  const sent = [], recorded = [], decisions = [], unexpected = [], queued = [];
  const socialV2 = { paused: false, conversations: new Map() };
  function state(k) {
    if (!socialV2.conversations.has(k)) socialV2.conversations.set(k, {
      unread: [], recentMessages: [], lastUnreadSeq: 0, lastReadSeq: 0,
      wakeConfig: { infinite: true }, wakeTimes: [], sendTimes: [], ownerProactive: {},
    });
    return socialV2.conversations.get(k);
  }
  const unexpectedCall = kind => () => { unexpected.push(kind); throw new Error('unexpected ' + kind); };
  t.mock.method(globalThis, 'fetch', unexpectedCall('network'));
  t.after(() => assert.deepEqual(unexpected, [], '不走旧随机冒泡、联网、插件或整包聊天上下文'));
  const owner = key => key === dm;
  const deps = {
    cfg, getCfg: () => cfg, socialV2, getSocialV2: () => socialV2, sqliteMemory: memory,
    getState: () => ({ sessions: {} }), getSocialV2State: state, getCurrentMode: () => switches.mode,
    isSessionAllowedInCurrentMode: () => switches.allowed, allowed: yes, isGroupMutedNow: () => switches.muted,
    resolveSessionWakeOverrideV2: () => switches.blocked ? { proactiveDisabled: true } : null,
    isOwnerChatSessionKey: owner, isOwnerQqSessionKey: owner, isOwnerPrivateSessionKey: owner,
    ownerContext: { isTargetKey: () => switches.provider }, getSelfUserId: () => self,
    semanticAux: { getConfig: () => cfg.semanticAux, isChatReady: async () => cfg.semanticAux.enabled,
      async chatJson(payload) { decisions.push(payload); return switches.decide(); } },
    api: { prompt: unexpectedCall('api') }, deliverPrompt: unexpectedCall('wake'),
    sharedMemory: { buildPromptInjection: unexpectedCall('shared') },
    extensionManager: { runHook: unexpectedCall('hook') },
    sendToQQ: async (key, text, options) => {
      queued.push({ key, text, options });
      switches.beforeSend?.();
      if (!options.checkCurrentTarget() || !switches.delivery) return false;
      const id = String(sent.length + 600);
      sent.push({ key, text, id, at: Date.now() });
      options.onSentMessageId?.(id);
      return true;
    },
    captureSendGuard: () => noop,
    recordSentMessagesV2(key, list, options) {
      recorded.push({ key, messages: [...list] });
      state(key).recentMessages.push({
        isSelf: true, plain: list[0], messageId: list.messageIds?.[0], time: Date.now(),
        groupIcebreaker: options?.groupIcebreaker,
      });
    },
    convKey, canonicalV2Key: key => key, parsePlatformKey, isGroupSessionKey,
    getBotForKey: () => ({ _connectionEpoch: 1 }), sessionPolicy: () => 'allow',
    rememberSeenForwardIds: (_, ids) => ids, ensureWakeableV2: noop, saveSocialV2State: noop,
    onOwnerPrivateIncomingV2: noop, scheduleOwnerProactiveV2: noop, clearOwnerAlarmTimers: noop, log: noop,
    getSelfNickCandidates: () => [], resolveSessionRole: () => '小猫', hasKnownTokenFragment: () => false,
    clearAllPendingWakeLeases: noop, MAX_SEEN_MESSAGE_IDS: 1000, TURN_BUSY_LEASE_MS: minute,
    seenMessageIds: new Set(), pendingWakeKeys: new Set(), turnLeaseNoted: new Set(),
    wakeConfigUpdatedKeys: new Set(), markReadCalledKeys: new Set(), wakeConfigMissCount: new Map(),
    activeWaits: new Map(), promptQueues: new Map(), collectors: new Map(), v2TurnStartAt: new Map(),
    replyInfoCache: new Map(), messageMediaStore: new Map(), seenForwardIds: new Map(),
  };
  const scheduler = createWakePromptAndScheduler(deps);
  const { handleRecallNotice } = createMuxPendingAndNoticeHelpers(deps);
  if (activate) memory.growth.command(group, '本群开启');
  let seq = 1000;
  function say(key = group, line = '这张夜景拍得很好呀', opts = {}) {
    const id = opts.id ?? String(++seq);
    return scheduler.appendSocialV2Message(key, '紫色松鼠', line, line, !!opts.reply, owner(key), id, opts.media,
      owner(key) ? '732031' : member, opts.forward, opts.receivedAt ?? Date.now(), opts.direct ?? !opts.reply,
      opts.reply, { iceHumanReply: !!opts.reply });
  }
  function recall(msg) {
    assert.equal(handleRecallNotice({ notice_type: 'group_recall', group_id: '732031', message_id: msg.messageId }), true);
  }
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await flush();
  }
  return { cfg, deps, socialV2, switches, state, memory, scheduler, say, recall, advance, queued, sent, recorded, decisions };
}

test('真正入站后只发一条，去重并按成功回执限频，次日仍需有人接话', async t => {
  const f = fixture(t);
  f.scheduler.syncProactiveTimersV2();
  await f.advance(40 * minute);
  assert.deepEqual(f.sent, []);
  const incoming = f.say();
  await f.advance(30 * minute - 1);
  assert.equal(f.say(group, undefined, { id: incoming.messageId }), undefined);
  assert.equal(f.queued.length, 0);
  await f.advance(5 * minute + 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].key, group);
  assert.ok(f.sent[0].text.length > 0 && f.sent[0].text.length <= 80);
  assert.doesNotMatch(f.sent[0].text, markers);
  assert.equal(f.queued[0].options.ai, true);
  assert.equal(f.memory.growth.ice.snapshot(group).history[0].source, 'offline');
  assert.deepEqual(f.recorded, [{ key: group, messages: [f.sent[0].text] }]);
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 1);
  f.scheduler.syncProactiveTimersV2();
  await f.advance(day);
  assert.equal(f.queued.length, 1);
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[1].text, f.sent[0].text);
  assert.deepEqual(f.decisions, []);
  await f.advance(day);
  assert.equal(f.sent.length, 2);
});

test('最后一条有效发言重新计时，撤回后取消待发', async t => {
  const f = fixture(t);
  f.say();
  await f.advance(27 * minute);
  f.say();
  await f.advance(9 * minute);
  assert.equal(f.queued.length, 0);
  await f.advance(26 * minute);
  assert.equal(f.sent.length, 1);
  await f.advance(day);
  const msg = f.say();
  f.recall(msg);
  await f.advance(35 * minute);
  assert.equal(f.queued.length, 1);
});

test('主人私聊、同号微信和其他群都不能以已选 QQ 群名义破冰', async t => {
  const f = fixture(t);
  for (const key of [wx, other]) f.memory.growth.command(key, '本群开启');
  f.memory.growth.command(dm, '开启');
  f.say(dm, '纸鹤暗号');
  f.say(wx);
  f.say(other);
  f.say(group, '转发消息', { direct: false });
  await f.advance(35 * minute);
  assert.equal(f.queued.length, 0);
  f.say();
  await f.advance(35 * minute);
  assert.deepEqual(f.sent.map(v => v.key), [group]);
});

test('未开启的群档案不会自动建立，也不退回旧随机冒泡', async t => {
  const f = fixture(t, { activate: false });
  f.scheduler.syncProactiveTimersV2();
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.memory.growth.snapshot(group), null);
  assert.equal(f.queued.length, 0);
});

test('两群同时冷场，各取本群跨日积累的兴趣，各自限额和记录反馈', async t => {
  const f = fixture(t, { now: Date.parse('2026-12-21T22:30:00+08:00') });
  f.cfg.heartIcebreakerGroupIds.push(other);
  f.cfg.proactiveGroupIds.push('732032');
  f.memory.growth.command(other, '本群开启');
  for (let n = 0; n < 2; n++) {
    f.say(group, '这游戏的捏脸挺好玩呀');
    f.say(other, '这部动画的分镜真好看');
    await f.advance(n ? 35 * minute : day / 2);
  }
  assert.deepEqual(f.sent.map(m => m.key).sort(), [group, other]);
  for (const [key, expected] of [[group, '游戏'], [other, '动画']]) {
    const { history, waiting } = f.memory.growth.ice.snapshot(key);
    assert.deepEqual(history.map(m => [m.source, m.topic]), [['group', expected]]);
    assert.equal(waiting, true);
  }
  const latest = key => f.sent.find(m => m.key === key).id;
  await f.advance(minute);
  f.say(group, '确实呀', { reply: latest(other) });
  assert.equal(f.memory.growth.ice.snapshot(group).history[0].engaged, null);
  f.say(group, '有意思', { reply: latest(group) });
  assert.equal(f.memory.growth.ice.snapshot(group).history[0].engaged, true);
  assert.equal(f.memory.growth.ice.snapshot(other).history[0].engaged, null);
  await f.advance(35 * minute);
  assert.equal(f.queued.length, 2);
});

test('命令、转发、媒体、已过时消息和刚有人要求安静的场景都不打扰', async t => {
  const f = fixture(t, { model: true });
  for (const [line, opts] of [
    ['/agy resume'], ['看一下', { forward: ['1'] }], ['分享', { media: [{ kind: 'face', faceId: '23' }] }],
    ['只是重放', { receivedAt: noon - 10 * minute }],
  ]) {
    f.say(group, line, opts);
    await f.advance(35 * minute);
    assert.deepEqual([f.queued, f.decisions], [[], []], line);
  }
  f.say(group, '先别聊了，安静点');
  await f.advance(minute);
  f.say();
  await f.advance(35 * minute);
  f.say();
  await f.advance(85 * minute); // 两小时人格静默结束，仍不能补发
  assert.deepEqual([f.queued, f.decisions], [[], []]);
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 1);
});

test('按北京时间限制发言窗口，晚上到点不补发', async t => {
  const f = fixture(t, { now: Date.parse('2026-12-21T21:50:00+08:00') });
  f.say();
  await f.advance(35 * minute);
  await f.advance(12 * 60 * minute);
  assert.equal(f.queued.length, 0);
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 1);
});

for (const [reason, stop] of [
  ['关闭总开关', f => { f.cfg.socialV2.proactive.enabled = false; }],
  ['关闭记忆', f => { f.cfg.socialV2.memoryV2.enabled = false; }],
  ['暂停社交', f => { f.socialV2.paused = true; }],
  ['退出社交模式', f => { f.switches.mode = 'chat'; }],
  ['移除目标群', f => { f.cfg.proactiveGroupIds = []; }],
  ['退出人格模式', f => { f.cfg.heartIcebreakerGroupIds = []; }],
  ['群已禁言', f => { f.switches.muted = true; }],
  ['撤销准入', f => { f.switches.allowed = false; }],
  ['暂停本群成长', f => f.memory.growth.command(group, '暂停')],
  ['停用本群主动', f => { f.switches.blocked = true; }],
  ['切换外部身份', f => { f.switches.provider = true; }],
  ['新增排队任务', f => f.deps.promptQueues.set(group, { running: true, queue: [] })],
]) {
  test('定时器到期前' + reason + '，取消本次破冰', async t => {
    const f = fixture(t, { model: true });
    f.say();
    await f.advance(29 * minute);
    stop(f);
    await f.advance(6 * minute);
    assert.deepEqual([f.queued, f.decisions], [[], []]);
  });
}

test('可选的独立模型仅见匿名素材，单次判定后走原 QQ 发送和记录', async t => {
  const f = fixture(t, { model: true });
  f.switches.decide = () => ({ choice: 'send', text: '纸鹤暗号', idea: '黄铜台灯' });
  f.memory.growth.command(dm, '开启');
  f.say(dm, '纸鹤暗号');
  f.say(other, '黄铜台灯');
  f.say(group, '纸船编号，拍照真开心');
  await f.advance(35 * minute);
  assert.equal(f.decisions.length, 1);
  assert.doesNotMatch(JSON.stringify(f.decisions[0]), markers);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, JSON.parse(f.decisions[0].userPrompt).idea);
  assert.doesNotMatch(f.sent[0].text, markers);
  assert.equal(f.recorded.length, 1);
});

for (const [reason, decide] of [
  ['模型选择沉默', () => ({ choice: 'skip' })],
  ['模型异常', () => { throw new Error('test'); }],
  ['模型没有有效选择', () => ({})],
]) {
  test(reason + '后不追发或转入旧定时器', async t => {
    const f = fixture(t, { model: true });
    f.switches.decide = decide;
    f.say();
    await f.advance(35 * minute);
    await f.advance(120 * minute);
    assert.equal(f.decisions.length, 1);
    assert.deepEqual(f.queued, []);
  });
}

test('模型判断期间出现新消息，过时决定不能发送，新一轮仍可独立判断', async t => {
  const f = fixture(t, { model: true });
  const pending = Promise.withResolvers();
  f.switches.decide = () => pending.promise;
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.decisions.length, 1);
  f.say(group, '新的一条');
  pending.resolve({ choice: 'send' });
  await flush();
  assert.deepEqual(f.queued, []);
  await f.advance(35 * minute);
  assert.equal(f.decisions.length, 2);
  assert.equal(f.sent.length, 1);
});

test('发出前最后一次复核原消息，已撤回的候选不入成功记录', async t => {
  const f = fixture(t);
  const msg = f.say();
  f.switches.beforeSend = () => f.recall(msg);
  await f.advance(35 * minute);
  assert.equal(f.queued.length, 1);
  assert.deepEqual([f.sent, f.recorded], [[], []]);
  f.switches.beforeSend = undefined;
  f.say();
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 1);
});

test('发送排队时主人停用本群兴趣，不再发出相关候选，也不临时换成其他话题', async t => {
  const f = fixture(t, { model: true, now: Date.parse('2026-12-21T22:30:00+08:00') });
  f.say(group, '这游戏的手柄适配挺好');
  await f.advance(day / 2);
  f.say(group, '联机通关啦');
  f.switches.beforeSend = () => f.memory.growth.command(group, '停用', '游戏');
  await f.advance(35 * minute);
  assert.equal(JSON.parse(f.decisions[0].userPrompt).topic, '游戏');
  assert.equal(f.queued.length, 1);
  assert.deepEqual([f.sent, f.recorded, f.memory.growth.ice.snapshot(group).history], [[], [], []]);
  f.switches.beforeSend = undefined;
  await f.advance(minute);
  f.say(group, '今天游戏开黑挺好玩');
  await f.advance(35 * minute);
  assert.equal(f.sent.length, 1);
  assert.equal(f.memory.growth.ice.snapshot(group).history[0].source, 'offline');
});

test('QQ 投递失败不占成功名额，也不会在同一段冷场内重试', async t => {
  const f = fixture(t);
  f.switches.delivery = false;
  f.say();
  await f.advance(35 * minute);
  await f.advance(65 * minute);
  assert.equal(f.queued.length, 1);
  assert.deepEqual(f.recorded, []);
  f.switches.delivery = true;
  f.say();
  await f.advance(35 * minute);
  assert.deepEqual([f.sent.length, f.recorded.length], [1, 1]);
});
