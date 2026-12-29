import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createWakeSchedulerRuntime } from '../src/bridge/wake-scheduler-runtime.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { compactModelMessage } from '../src/qq-model-view.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { isSendToolName } from '../src/bridge/bootstrap-fs-and-lock.js';
import { cancelRecalledMessage } from '../src/bridge/message-intake.js';

const yes = () => true, no = () => false, noop = () => {};
const a = '10101', b = '20202';
const picture = { hasMedia: true, media: [{ kind: 'image', file: 'fixture.png' }] };
const reply = (n, text) => '<cat-reply seq="' + n + '">' + text + '</cat-reply>';

// Real snapshot, input queue, AGY event dispatcher and busy-wake scheduler.
// The model and all outgoing transports are in-memory fakes.
function fixture(t, key = 'qq:group:77777', options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1760000000000 });
  const sid = 'session', dm = key.includes(':private:');
  const st = { unread: [], recentMessages: [], lastUnreadSeq: 0, lastReadThroughSeq: 0,
    agentToken: 'test', pendingWakeReasons: [], sendTimes: [], wakeConfig: { infinite: true } };
  const cfg = { socialV2: { enabled: true, wake: { qqConversationMerge: true, messageMergeEnabled: true, ...options },
    fastPath: { enabled: true, streamFirstBubble: true, debouncePrewarm: false },
    send: { burstEnabled: true, fastReturnAfterFirst: false, typingStatus: false },
    context: { wakeRecentLimit: 0 }, sticker: { enabled: false }, kaomoji: { enabled: false } } };
  const socialV2 = { conversations: new Map([[key, st]]), paused: false };
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  const prompts = [], sent = [], replays = [], viewed = [], logs = [];
  const control = {};
  const api = { sessions: { prompt: async p => { prompts.push(p); return { result: { ok: true, value: {} } }; } } };
  const deps = {
    cfg, api, isAgyBackend: true, social, socialV2, TURN_BUSY_LEASE_MS: 60000,
    getSocial: () => social, getSocialV2: () => socialV2, getCfg: () => cfg,
    getState: () => ({ sessions: { [key]: sid } }), getApi: () => api, getIsAgyBackend: yes,
    getCurrentMode: () => 'reserved2', canonicalV2Key: k => k, getSocialV2State: () => st,
    getDshReady: yes, ensureSession: async () => sid, isSessionAllowedInCurrentMode: yes,
    isGroupMutedNow: no, checkOwnerChat: no, isOwnerChatSessionKey: no, isOwnerQqSessionKey: no,
    promptAudit: { record: noop }, promptQueues: new Map(), pendingCarryoverReasons: new Map(),
    withSlangContext: text => text, buildWakePromptV2: () => 'fixture',
    extractContextQueryV2: () => st.unread.map(m => m.plain).join(' '),
    compactModelMessage, describeAge: () => '刚才', getSelfUserId: () => '45678',
    saveSocialV2State: noop, v2SessionAllowed: yes, v2ToolEnabled: yes, runtimeMetrics: createRuntimeMetrics(),
    botPermissions: { resetTurnCounters: noop, evaluate: () => ({ allowed: true }) },
    pendingWakeKeys: new Set(), getSlangEntries: () => [], isCurrentSession: yes,
    shouldBlockSilentReply: no, hasKnownTokenFragment: no, disarmPendingWakeLease: noop,
    recordSentMessagesV2: noop, computeGapsV2: () => [],
    sendMessagesV2: async (_, messages) => { sent.push(...messages); return [...messages]; },
    sendToQQ: async (_, msg) => { sent.push(msg); }, lastSendSucceeded: yes,
    onOwnerRawSleepTagV2: noop, appendActivity: noop, log: text => logs.push(text),
    reverse: new Map([[sid, key]]), collectors: new Map(), v2TurnStartAt: new Map(),
    turnLeaseNoted: new Set(), sendToolSucceededSessions: new Set(), pendingSendToolCalls: new Map(),
    toolCallNames: new Map(), learnerSessions: new Set(), biliRuntime: { activeTurns: new Map() },
    markReadCalledKeys: new Set(), wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeTurnReadOnlyLeases: new Map(), hostLookupUsedKeys: new Set(), activeWaits: new Map(),
    markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop, isSendToolName,
    appendToolLog: noop, sanitizeToolArgs: x => x, shouldAuditKey: yes, isSleepingConfigV2: yes,
    preSleepWaitBlockedV2: no, ensureWakeableV2: noop, cancelReplyCheckV2: noop,
    scheduleReplyCheckV2: noop, armPendingWakeLease: noop, clearAllPendingWakeLeases: noop,
    defaultWakeConfigV2: () => ({ infinite: true }), onOwnerProactiveTurnEndedV2: noop,
    isSilentMarker: no, isSocialEnabled: no, socialState: () => ({ phase: 'idle' }),
    isTimerWakeReason: no, resetThinkingGuardWakeConfig: noop, isInternalSummaryOutput: no,
    reportTurnFailure: noop, sendWakePromptV2: async (...args) => { replays.push(args); },
  };
  const snapshot = createSnapshotAndNoticesRuntime(deps);
  Object.assign(deps, snapshot, {
    recordSentMessagesV2: noop, isGroupMutedNow: no,
    preCacheWakeSnapshotImages: async (_, packet) => {
      viewed.push(packet.messages.map(m => m.seq));
      control.onCache?.();
      return [];
    },
  });
  const queue = createSendChainAndPromptQueue(deps);
  const scheduler = createWakeSchedulerRuntime(deps);
  const mux = createMuxAndNoticeRuntime({ ...deps, replayPendingWakeReasonsV2: scheduler.replayPendingWakeReasonsV2 });
  const add = (text, extra = {}, queue = true) => {
    const seq = ++st.lastUnreadSeq;
    const row = { seq, messageId: String(100 + seq), userId: a, isSelf: false, text, plain: text,
      receivedAt: Date.now(), time: Date.now(), ...extra };
    st.unread.push(row);
    st.recentMessages.push(row);
    if (queue) scheduler.queueBusyWakeV2(key, st, dm ? 'private' : 'direct:followup');
    return row;
  };
  const emit = (type, data) => mux.processMuxEnvelope({ payload: { type: 'session/event',
    sessionId: sid, event: { type, time: Date.now(), data: { turn: prompts.length, turnId: 't' + prompts.length, ...data } } } });
  const start = async (source, reason = dm ? 'private' : 'atMention') => {
    deps.pendingWakeKeys.add(key);
    st.lastWakeReason = reason;
    const result = await queue.deliverPromptNow(key, '', {
      scheduledAt: source.receivedAt, wakeAt: Date.now(), triggerSeq: source.seq, wakeReason: reason,
    });
    assert.equal(result.ok, true);
    if (!result.skipped) await emit('turn/start', { wakeTiming: { ...prompts.at(-1).wakeTiming }, guidedWake: true });
    return result;
  };
  const stream = async text => { await emit('assistant/text_delta', { fullText: text, delta: text }); await flush(); };
  const finish = async text => {
    await emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } });
    await emit('turn/end', { reason: { kind: 'completed' } });
  };
  const tick = ms => t.mock.timers.tick(ms);
  return { key, sent, prompts, logs, st, add, start, emit, stream, finish, tick, cfg, viewed, replays, control };
}

test('预处理等图时收到同一人的新文字，重新核对图片与快照，只投递一次', async t => {
  const f = fixture(t);
  const m = f.add('[图片]', picture, false);
  f.tick(7010);
  f.control.onCache = () => {
    if (f.viewed.length === 1) f.add('这是什么花？');
  };
  await f.start(m);
  assert.deepEqual(f.viewed, [[1], [1, 2]]);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0].content[0].text, /这是什么花/);
  await f.finish(reply(2, '海棠花'));
  assert.deepEqual(f.sent, ['海棠花']);
  assert.equal(f.st.lastReadThroughSeq, 2);
  assert.equal(f.st.pendingWakeReasons.length, 0);
  f.tick(13000);
  assert.equal(f.replays.length, 0);
});

test('等图时同一人转向其他群友，不把给别人的话拼进问题', async t => {
  const f = fixture(t);
  const m = f.add('[图片]', picture, false);
  f.tick(7010);
  f.control.onCache = () => {
    if (f.viewed.length === 1) f.add('@群友 今天吃什么？', { atOther: true }, false);
  };
  await f.start(m);
  assert.deepEqual(f.viewed, [[1]]);
  assert.doesNotMatch(f.prompts[0].content[0].text, /今天吃什么/);
  await f.finish(reply(1, '海棠花'));
  assert.deepEqual(f.sent, ['海棠花']);
  assert.deepEqual(f.st.unread.map(row => row.seq), [2]);
});

test('第二次预处理时追加内容被撤回，原图仍然交给模型，不携带撤回的文字', async t => {
  const f = fixture(t);
  const m = f.add('[图片]', picture, false);
  f.tick(7010);
  f.control.onCache = () => {
    if (f.viewed.length === 1) f.add('先别说话');
    else {
      f.st.unread.at(-1).recalled = true;
      cancelRecalledMessage(f.st.unread.at(-1));
    }
  };
  await f.start(m);
  assert.deepEqual(f.viewed, [[1], [1, 2]]);
  assert.equal(f.prompts.length, 1);
  assert.doesNotMatch(f.prompts[0].content[0].text, /先别说话/);
  assert.equal(f.st.lastReadThroughSeq, 0);
  await f.finish(reply(1, '看到啦'));
  assert.deepEqual(f.sent, ['看到啦']);
});

test('原消息在重新准备时被撤回，两份快照都作废', async t => {
  const f = fixture(t);
  const m = f.add('[图片]', picture, false);
  f.tick(7010);
  f.control.onCache = () => {
    if (f.viewed.length === 1) f.add('附加文字');
    else cancelRecalledMessage(m);
  };
  assert.equal((await f.start(m)).skipped, true);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.st.lastReadThroughSeq, 0);
});

for (const key of ['qq:group:77777', 'qq:private:10101']) {
  test('只保留尚未发出的同人连续输入，使用原队列一次合并，防连环重跑 · ' + key, async t => {
    const f = fixture(t, key);
    const m = f.add('上周买的书', {}, false);
    f.tick(5000);
    await f.start(m);
    f.tick(1100);
    f.add('这本适合入门吗？');
    const draft = reply(1, '第一条||第二条');
    await f.stream(draft);
    assert.deepEqual(f.sent, []);
    await f.finish(draft);
    assert.deepEqual(f.sent, []);
    assert.equal(f.st.lastReadThroughSeq, 0);
    assert.deepEqual(f.st.unread.map(m => m.seq), [1, 2]);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.st.pendingWakeFirstAt, m.receivedAt);
    f.tick(5500);
    assert.equal(f.replays.length, 1);
    await f.start(m, f.replays[0][1]);
    assert.match(f.prompts[1].content[0].text, /上周买的书.*适合入门吗/);
    assert.match(f.prompts[1].content[0].text, /草稿未发送/);
    f.add('我想知道');
    await f.finish(reply(2, '适合作为入门读物'));
    assert.deepEqual(f.sent, ['适合作为入门读物']);
    assert.equal(f.st.lastReadThroughSeq, 2);
    assert.deepEqual(f.st.unread.map(m => m.seq), [3]);
  });
}

test('同一人单独 @ 其他群友，即使新消息入队也不撤销自己的未发回复', async t => {
  const f = fixture(t);
  const m = f.add('推荐一本书？', {}, false);
  f.tick(5000);
  await f.start(m);
  f.tick(500);
  f.add('@群友 今天吃什么？', { atOther: true });
  await f.finish(reply(1, '试试《小王子》'));
  assert.deepEqual(f.sent, ['试试《小王子》']);
  assert.equal(f.st.lastReadThroughSeq, 1);
  assert.deepEqual(f.st.unread.map(row => row.seq), [2]);
});

test('同一人同时 @ 机器人和群友，补充仍能与原问题一起处理', async t => {
  const f = fixture(t);
  const m = f.add('推荐一本书？', {}, false);
  f.tick(5000);
  await f.start(m);
  f.tick(500);
  f.add('@小猫 @群友 有没有适合一起读的？', { atOther: true, atSelf: true });
  await f.finish(reply(1, '试试《小王子》'));
  assert.deepEqual(f.sent, []);
  assert.equal(f.st.lastReadThroughSeq, 0);
  assert.deepEqual(f.st.unread.map(row => row.seq), [1, 2]);
  f.tick(6000);
  assert.equal(f.replays.length, 1);
});

test('已抢发第一个气泡时不丢弃尾句，新来的文字仍留在待处理队列', async t => {
  const f = fixture(t);
  const m = f.add('你好', {}, false);
  f.tick(5000);
  await f.start(m);
  const draft = reply(1, '你好呀||今天有空吗');
  await f.stream('<cat-reply seq="1">你好呀||');
  assert.deepEqual(f.sent, ['你好呀']);
  f.add('新来的文字');
  await f.finish(draft);
  assert.deepEqual(f.sent, ['你好呀', '今天有空吗']);
  assert.equal(f.st.lastReadThroughSeq, 1);
  assert.equal(f.st.unread.at(-1).seq, 2);
});

test('首条文字已经提交，群里补发图片与说明，只回一轮且重新走看图准备', async t => {
  const f = fixture(t);
  const m = f.add('想问个问题', {}, false);
  f.tick(5100);
  await f.start(m);
  f.tick(2100);
  f.add('[图片]', picture);
  f.tick(700);
  f.add('照片里是樱花吗');
  await f.finish(reply(1, '什么问题？'));
  assert.deepEqual(f.sent, []);
  assert.equal(f.st.lastReadThroughSeq, 0);
  assert.equal(f.st.pendingWakeFirstAt, m.receivedAt);
  f.tick(4100);
  assert.equal(f.replays.length, 1);
  assert.equal(f.replays[0][1], 'atMention');
  await f.start(m);
  assert.deepEqual(f.viewed.at(-1), [1, 2, 3]);
  await f.finish(reply(3, '看着像海棠花'));
  assert.deepEqual(f.sent, ['看着像海棠花']);
  assert.equal(f.st.lastReadThroughSeq, 3);
  assert.equal(f.st.unread.length, 0);
});

for (const why of ['开关关闭', '合并关闭', '其他群友', '跨平台', '无补发队列', '工具', '撤回', '部分快照', '相隔太久', '命令', '生图任务', '身份切换', '多发言人', '引用', '不明确的序号']) {
  test('不撤销已完成的回复或吞掉新增消息 · ' + why, async t => {
    const f = fixture(t, why === '跨平台' ? 'wechat:group:77777' : 'qq:group:77777', {
      qqConversationMerge: why !== '开关关闭', messageMergeEnabled: why !== '合并关闭',
    });
    const m = f.add('你好', {}, false);
    f.tick(5000);
    if (why === '部分快照') f.cfg.socialV2.context.wakeMessageLimit = 1;
    if (why === '生图任务') f.st._activeImageTask = { requesterUserIds: [a] };
    await f.start(m);
    if (why === '工具') await f.emit('tool/call', { name: 'qq_get_message_images', callId: '1' });
    if (why === '相隔太久') f.tick(8000);
    if (why === '身份切换') f.st.agentToken = 'new-session';
    if (why === '多发言人') f.add('另一人', { userId: b });
    const n = f.add(why === '命令' ? '/help' : '在吗', { userId: why === '其他群友' ? b : a }, why !== '无补发队列');
    if (why === '引用') n.quotedMessageId = '813';
    const draft = why === '不明确的序号' ? '<cat-reply>你好呀</cat-reply>' : reply(1, '你好呀');
    await f.stream(draft);
    if (why === '撤回') {
      n.recalled = true;
      cancelRecalledMessage(n);
    }
    await f.finish(draft);
    assert.deepEqual(f.sent, ['你好呀']);
    assert.equal(f.st.lastReadThroughSeq, 1);
    assert.deepEqual(f.st.unread.map(m => m.seq), why === '多发言人' ? [2, 3] : [2]);
  });
}
