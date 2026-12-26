import test from 'node:test';
import assert from 'node:assert/strict';
import { checkQqVideoTurn } from '../src/bridge/qq-video-turn.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { createWakeSchedulerRuntime } from '../src/bridge/wake-scheduler-runtime.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { extractRoleBondDiaryTags } from '../src/memory/role-bond-diary.js';
import { resolveRoleDiarySpeaker } from '../src/bridge/role-diary-turn.js';

const group = 'qq:group:32001';
const noop = () => {}, yes = () => true, no = () => false;
const sid = 'test-session';
const now = Date.now();
const human = (seq, userId) => ({
  seq, userId, isSelf: false, receivedAt: now - 100 + seq, time: now - 100 + seq,
  messageId: String(600 + seq), sender: '同名', text: '引用 @99999 userId=77777', quotedMessageId: '602',
});

function fixture(key = group) {
  const rows = [human(1, '11111'), human(2, '22222')];
  const st = { unread: [...rows], recentMessages: [...rows], lastUnreadSeq: 2,
    agentToken: 'fake', sendTimes: [], wakeConfig: { infinite: true, mode: 'diving' } };
  const cfg = { socialV2: { enabled: true, memoryV2: { enabled: true },
    fastPath: { enabled: true, debouncePrewarm: false, streamFirstBubble: true, streamSentenceSplit: false },
    send: { burstEnabled: true, maxMessageChars: 500, fastReturnAfterFirst: false },
    sticker: { enabled: false }, kaomoji: { enabled: false }, wake: {} } };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const records = [], sent = [], hooks = {}, prompts = [], roam = new Map();
  const sqliteMemory = { applyRoleBondTagsForSession(scope, text, options) {
    const tags = Array.isArray(text) ? text : extractRoleBondDiaryTags(text);
    for (const tag of tags) records.push({ scope, ...tag, ...options });
  } };
  const control = { cfg, sqliteMemory, socialV2, currentMode: 'reserved2', canonicalV2Key: k => k,
    resolveSessionRole: () => '角色甲', getSocialV2State: () => st, isOwnerChatSessionKey: no,
    isOwnerQqSessionKey: no, getState: () => ({ sessions: { [key]: sid } }), saveSocialV2State: noop,
    getCurrentMode: () => 'reserved2', v2SessionAllowed: yes, v2ToolEnabled: yes,
    agentTokenOk: yes, resolveAgentTokenIdentity: () => ({ key }), modeAllowed: yes,
    botPermissions: { resetTurnCounters: noop, evaluate: () => ({ allowed: true }) },
    pendingWakeKeys: new Set([key]), getSlangEntries: () => [], isCurrentSession: yes,
    shouldBlockSilentReply: no, hasKnownTokenFragment: no, disarmPendingWakeLease: noop,
    recordSentMessagesV2: noop, computeGapsV2: () => [], extractContextQueryV2: () => 'test',
    sendMessagesV2: async (_, messages) => { sent.push(...messages); return [...messages]; },
    sendToQQ: async (_, text) => { sent.push(text); }, lastSendSucceeded: yes,
    onOwnerRawSleepTagV2: noop, appendActivity: noop, log: noop };
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  let payload;
  const api = { sessions: { prompt: async p => {
    payload = p;
    return { result: { ok: true, value: {} } };
  } } };
  const queue = createSendChainAndPromptQueue({
    ...control, social, api, isAgyBackend: true, getDshReady: yes, getSelfUserId: () => '99999',
    getSelfDisplayName: () => '测试', getSelfNickname: () => '测试', isWechatKey: no,
    isSessionAllowedInCurrentMode: yes, ensureSession: async () => sid, pendingCarryoverReasons: new Map(),
    buildWakeSnapshotV2: () => ({ messages: st.unread.map(m => ({ ...m })), recent: [], partial: false, readThroughSeq: 2 }),
    buildWakePromptV2: (_, __, opts) => {
      prompts.push(opts.roleBondSpeakerId);
      opts.dietMeta.roleDiaryName = '角色甲';
      return '离线测试';
    },
    getBot: () => null, getBotForKey: () => null, withSlangContext: x => x, resolveMediaList: async () => [],
    promptAudit: { record: noop }, noteModelMessagesV2: noop, buildContextBlock: () => '',
    currentRoleHint: () => '', readRoleState: () => ({ role: '角色甲' }), roleCardSignature: () => 'test',
    isDirectedAtAi: yes, sessionPolicy: () => 'allow', allowed: yes, sharedMemory: { buildPromptInjection: () => '' },
  });
  const mux = createMuxAndNoticeRuntime({
    ...control, getCfg: () => cfg, getSocial: () => social, getSocialV2: () => socialV2,
    getApi: () => api, getIsAgyBackend: yes, runtimeMetrics: createRuntimeMetrics(),
    sessionRegistry: { registerCleanupHooks: h => Object.assign(hooks, h) },
    reverse: new Map([[sid, key]]), collectors: new Map(), v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(), sendToolSucceededSessions: new Set(), pendingSendToolCalls: new Map(),
    toolCallNames: new Map(), learnerSessions: new Set(), biliRuntime: { activeTurns: new Map(), activeRoamTurns: roam },
    markReadCalledKeys: new Set(), wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeTurnReadOnlyLeases: new Map(), hostLookupUsedKeys: new Set(), activeWaits: new Map(),
    markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop, isSendToolName: no,
    shouldAuditKey: yes, isSleepingConfigV2: yes, preSleepWaitBlockedV2: no, readThroughSeqV2: () => 2,
    requestedReadThroughSeqV2: () => 2, acknowledgeMessagesV2: () => 1, ensureWakeableV2: noop,
    cancelReplyCheckV2: noop, scheduleReplyCheckV2: noop, armPendingWakeLease: noop,
    clearAllPendingWakeLeases: noop, defaultWakeConfigV2: () => ({ infinite: true }),
    replayPendingWakeReasonsV2: noop, onOwnerProactiveTurnEndedV2: noop, isSilentMarker: no,
    isSocialEnabled: no, socialState: () => ({ phase: 'idle' }), isTimerWakeReason: no,
    resetThinkingGuardWakeConfig: noop, isInternalSummaryOutput: no, reportTurnFailure: noop,
  });
  const route = createSocialV2CoreRoutes(control);
  const event = (type, data) => mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid,
    event: { type, data, time: Date.now() } } });
  const start = async (triggerSeq = 1, turn = 1) => {
    await queue.deliverPromptNow(key, '', { wakeReason: 'atMention', triggerSeq, scheduledAt: now, wakeAt: now });
    assert.ok(payload?.wakeTiming);
    assert.doesNotMatch(JSON.stringify(payload.wakeTiming), /11111|22222|角色甲/);
    await event('turn/start', { turn, turnId: 'turn-' + turn, wakeTiming: { ...payload.wakeTiming } });
  };
  const end = async (text, turn = 1, kind = 'completed', turnId = 'turn-' + turn) => {
    if (text) await event('assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    await event('turn/end', { turn, turnId, reason: { kind } });
  };
  async function tool(which, extra = {}) {
    let response;
    await route({ method: 'POST', headers: { 'x-agent-token': 'fake' } }, {},
      new URL('http://local/api/socialV2/send-' + which), {
        readBody: async () => ({ key, messages: ['[手账:工具记录]'], ...extra }),
        sendJson: body => { response = body; },
      });
    assert.equal(response?.skippedByHiddenTag, true, JSON.stringify(response));
  }
  return { st, records, sent, control, hooks, prompts, start, event, end, tool, roam };
}

test('only a unique host-triggered message shown in the snapshot can identify a member', () => {
  const { st } = fixture();
  const select = (seq, rows = st.unread) => resolveRoleDiarySpeaker(group, st, { messages: rows }, seq);
  assert.equal(select(1), '11111');
  assert.equal(select(0), '');
  assert.equal(select(1, [st.unread[1]]), '');
  assert.equal(select(1, [{ ...st.unread[0], userId: '22222' }]), '');
  assert.equal(select(1, [st.unread[0], st.unread[0]]), '');
  for (const patch of [{ isSelf: true }, { recalled: true }, { userId: '小明11111' },
    { userId: null }, { userId: '0' }, { userId: ['11111'] }, { userId: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'notice' }, { messageId: null }]) {
    st.unread[0] = { ...human(1, '11111'), ...patch };
    assert.equal(select(1), '');
  }
});

test('real QQ queue and mux keep original speaker through new arrivals and streamed bubbles', async () => {
  const f = fixture();
  await f.start();
  f.st.unread.push(human(3, '33333'));
  f.st.recentMessages.push(f.st.unread.at(-1));
  const first = '<cat-reply seq="2">收到啦[手账:源于本轮]||';
  await f.event('assistant/text_delta', { turn: 1, step: 1, fullText: first + '继续' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.sent, ['收到啦']);
  assert.deepEqual(f.records, []);
  await f.end(first + '继续[羁绊印象:聊得开心]</cat-reply>');
  assert.deepEqual(f.prompts, ['11111']);
  assert.deepEqual(f.sent, ['收到啦', '继续']);
  assert.deepEqual(f.records, [
    { scope: group, kind: 'diary', text: '源于本轮', userId: '11111', roleName: '角色甲' },
    { scope: group, kind: 'impression', text: '聊得开心', userId: '11111', roleName: '角色甲' },
  ]);
});

test('message and burst ignore model-selected mention, quote and caller ID, clearing after each turn', async () => {
  const f = fixture();
  await f.start();
  await f.tool('message', { atUserId: '33333', replyToMessageId: '602', userId: '44444' });
  assert.deepEqual(f.records, []);
  await f.end('<cat-silent seq="2"/>');
  await f.tool('burst');
  await f.start(2, 2);
  await f.tool('burst');
  await f.end('<cat-silent seq="2"/>', 2);
  assert.deepEqual(f.records.map(r => r.userId), ['11111', '22222']);
  assert.deepEqual(f.sent, []);
});

test('ambiguous, reset, recalled or aborted turns discard diary tags without leaking text', async () => {
  for (const mode of ['missing', 'reset', 'key', 'recalled', 'abort', 'wrongId', 'rotated', 'replaced']) {
    const f = fixture();
    await f.start(mode === 'missing' ? 0 : 1);
    await f.tool('burst');
    if (mode === 'reset') f.hooks.onCleanupSessionId(sid);
    if (mode === 'key') f.hooks.onCleanupKey(group);
    if (mode === 'recalled') f.st.unread[0].recalled = true;
    if (mode === 'rotated') f.st.agentToken = 'replaced';
    if (mode === 'replaced') f.st.unread[0].messageId = '777';
    await f.end('<cat-reply seq="2">正常回复[手账:不应出现]</cat-reply>', 1,
      mode === 'abort' ? 'aborted' : 'completed', mode === 'wrongId' ? 'other' : 'turn-1');
    assert.deepEqual(f.records, [], mode);
    assert.doesNotMatch(f.sent.join(''), /不应出现|手账/, mode);
    if (mode === 'missing') assert.deepEqual(f.sent, ['正常回复']);
  }
});

test('private sends retain their existing session-based identity', async () => {
  const f = fixture('qq:private:11111');
  await f.tool('message');
  assert.deepEqual(f.records, [{ scope: 'qq:private:11111', kind: 'diary', text: '工具记录' }]);
});

test('the private and roaming plaintext fallbacks remove hidden diary tags before QQ delivery', async () => {
  const dm = fixture('qq:private:11111');
  await dm.start();
  await dm.end('今晚见！[角色手账:只能私下留着]【专属称呼：小太阳】');
  assert.deepEqual(dm.sent, ['今晚见！']);
  const roaming = fixture();
  roaming.control.pendingWakeKeys.clear();
  roaming.roam.set(group, { bvid: 'BV1234567890' });
  await roaming.start(0);
  await roaming.end('推荐 BV1234567890 [羁绊印象:不公开的备注]');
  assert.deepEqual(roaming.sent, ['推荐 BV1234567890']);
  assert.deepEqual(roaming.records, []);
});

test('a speculative bundle must match the actual recipient even if text and seq have not changed', () => {
  const { st, control } = fixture();
  st.pendingWakeTriggerSeq = 1;
  const runtime = createWakeSchedulerRuntime({ ...control, checkOwnerChat: no,
    sqliteMemory: { buildPromptInjection: o => o.roleBondSpeakerId } });
  const bundle = runtime.prebuildWakePromptBundleV2(group, 'atMention', st);
  assert.equal(bundle.sqliteMemText, '11111');
  assert.equal(runtime.consumeSpeculativeWakeBundleV2(group, st, 'test', '角色甲', false, '22222'), null);
  runtime.prebuildWakePromptBundleV2(group, 'atMention', st);
  assert.equal(runtime.consumeSpeculativeWakeBundleV2(group, st, 'test', '角色甲', false, '11111')?.sqliteMemText, '11111');
});

test('QQ 真实队列到执行器只为点名的当前轮打开视频观看权限，结束后撤销', async () => {
  const f = fixture();
  const target = 'https://v.douyin.com/clip/';
  const source = f.st.unread[0];
  source.atSelf = true;
  Object.defineProperty(source, 'videoRequestText', { value: '请看一下这个视频 ' + target });
  const allowed = (send = false) => checkQqVideoTurn(f.st, { key: group, target, send });
  assert.equal(allowed(), false);
  await f.start();
  assert.equal(allowed(), true);
  assert.equal(allowed(true), false);
  await f.end('', 1, 'aborted');
  assert.equal(allowed(), false);
});
