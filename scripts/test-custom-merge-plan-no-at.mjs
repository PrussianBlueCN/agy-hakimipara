import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import {
  attachPlanMentionTurn, startPlanMentionTurn, endPlanMentionTurn, discardPlanMentionState,
} from '../src/bridge/qq-plan-mention.js';
import { createBurstAndV2Sender } from '../src/bridge/burst-and-v2-sender.js';
import { escapeCqText, isSendToolName } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { compactModelMessage, describeAge } from '../src/qq-model-view.js';
import { parsePlatformKey, isGroupSessionKey } from '../src/platform-key.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';

const key = 'qq:group:440001', sid = 'plan-test', ownerId = '521003', speaker = '521004';
const question = '杭州哪里好玩', answer = '小林之前也说想去杭州。';
const yes = () => true, no = () => false, noop = () => {}, identity = x => x;
const { extractContextQueryV2 } = createWakeAndRoleHelpers({});

// 路由入口加载控制台时会初始化数据目录。把它和 SQLite 一起隔离，绝不使用真实配置。
const sandbox = mkdtempSync(join(tmpdir(), 'hk-plan-router-'));
const previousDir = process.env.QQ_CAT_DATA_DIR;
process.env.QQ_CAT_DATA_DIR = sandbox;
test.after(() => {
  if (previousDir === undefined) delete process.env.QQ_CAT_DATA_DIR;
  else process.env.QQ_CAT_DATA_DIR = previousDir;
  rmSync(sandbox, { recursive: true, maxRetries: 3 });
});
const { createBridgeRouter } = await import('../src/routes/index.js');

// 实际路由、权限判断入口和 OneBot 分段。所有传输在本地结束，避免把“正文未含 @”当成“没有点名”。
function fixture(scope = key) {
  const st = { key: scope, agentToken: 'test-plan', unread: [], recentMessages: [], sendTimes: [],
    lastUnreadSeq: 0, pendingWakeTriggerSeq: 1, wakeConfig: { infinite: true, mode: 'diving' } };
  const cfg = { socialV2: { enabled: true, tools: {}, wake: {}, context: {}, memoryV2: { enabled: true },
    fastPath: { enabled: true, speculativePromptPrebuild: true }, send: { fastReturnAfterFirst: false },
    kaomoji: { enabled: false }, sticker: { enabled: false, sendProbability: 1 } } };
  const state = { sessions: { [scope]: sid } };
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  const socialV2 = { paused: false, conversations: new Map([[scope, st]]) };
  const wire = [], stickers = [], images = [], charges = [], denied = new Set();
  const ctx = {
    ROOT: sandbox, cfg, state, socialV2, social, currentMode: 'reserved2', enableFullBridgeRoutes: true,
    getCfg: () => cfg, getState: () => state, getCurrentMode: () => 'reserved2', getSocial: () => social,
    getSocialV2: () => socialV2, getSocialV2State: () => st, saveSocialV2State: noop, canonicalV2Key: identity,
    getIsAgyBackend: yes, modeAllowed: yes, isCurrentSession: yes, v2ToolEnabled: yes, v2SessionAllowed: yes,
    isOwnerChatSessionKey: no, isOwnerPrivateSessionKey: no, isOwnerQqSessionKey: no, isWechatKey: no,
    agentTokenOk: (k, v) => k === scope && v === st.agentToken,
    resolveAgentTokenIdentity: v => ({ valid: v === st.agentToken, key: scope, kind: 'qq-other' }),
    shouldBlockSilentReply: no, hasKnownTokenFragment: no, shouldAuditKey: yes, appendActivity: noop, log: noop,
    botPermissions: { resetTurnCounters: noop, evaluate({ action, commit }) {
      if (denied.has(action)) return { allowed: false, reason: '拒绝 ' + action };
      if (commit) charges.push(action);
      return { allowed: true };
    } },
    captureSendGuard: () => noop, computeGapsV2: () => [], recordSentMessagesV2: noop,
    sendToolSucceededSessions: new Set(), markReadCalledKeys: new Set(), pendingWakeKeys: new Set([scope]),
    scheduleReplyCheckV2: noop, cancelReplyCheckV2: noop, findCjkSpaceWarning: noop, findSplitBoundaryWarning: noop,
    hostLookupUsedKeys: new Set(), activeTurnReadOnlyLeases: new Map(), disarmPendingWakeLease: noop,
    stickerEnabled: yes, sendStickerV2: async (_, id, opts) => { stickers.push(opts); return { entry: { id } }; },
    sendWebImageV2: async (_, opts) => { images.push(opts); return { messageId: 'pic', usedUrl: opts.imageUrl }; },
    getBotForKey: () => ({ call: async (action, params) => {
      wire.push({ action, ...params });
      return { message_id: wire.length };
    } }),
  };
  const sender = createBurstAndV2Sender({ ...ctx, escapeCqText, sendChainFor: () => Promise.resolve(),
    sendChainKey: identity, rememberSendChain: (_, p) => p, rememberSelfSentMessageId: noop,
    runInActiveSendChain: (_, fn) => fn(), sleep: noop, trySendGroupForward: no });
  ctx.sendMessagesV2 = sender.sendMessagesV2;
  const dispatch = createBridgeRouter(ctx);
  async function post(atUserId, path = 'send-message', token = st.agentToken, extra = {}, onRead = noop) {
    const body = Object.freeze({ key: scope, messages: [answer], stickerId: path === 'send-sticker' ? 'local:test' : undefined,
      atUserId, ...extra });
    const req = { method: 'POST', headers: token ? { 'x-agent-token': token } : {} };
    let reads = 0;
    const results = [];
    const handled = await dispatch(req, {}, new URL('/api/socialV2/' + path, 'http://localhost'), {
      readBody: async () => { reads++; await onRead(); return body; },
      sendJson: (data, code = 200) => results.push({ code, ...data }),
    });
    assert.ok(handled);
    assert.equal(results.length, 1);
    assert.ok(reads <= 1);
    return results[0];
  }
  async function at(atUserId, path = 'send-message') {
    const n = wire.length;
    const result = await post(atUserId, path);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(wire.length, n + 1);
    const { action, message } = wire.at(-1);
    assert.equal(action, 'send_group_msg');
    assert.deepEqual(message.filter(x => x.type === 'text').map(x => x.data.text), [answer]);
    return message.filter(x => x.type === 'at').map(x => x.data.qq);
  }
  return { st, ctx, wire, stickers, images, charges, denied, post, at };
}

function memoryFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hk-plan-no-at-'));
  const sqliteMemory = createSqliteMemoryEngine({ stateDir: dir });
  t.after(() => { sqliteMemory.close(); rmSync(dir, { recursive: true, maxRetries: 3 }); });
  const db = new DatabaseSync(sqliteMemory.dbPath);
  try {
    db.prepare('INSERT INTO member_profiles(group_id,user_id,nickname) VALUES (?,?,?)')
      .run('440001', ownerId, '小林');
  } finally { db.close(); }
  const fact = sqliteMemory.addFact({ scope: key, ownerUid: ownerId, importance: 4,
    content: '下个月准备去杭州旅行', nowMs: Date.now() - 2 * 86_400_000 });
  assert.ok(fact.ok);
  return sqliteMemory;
}

function wake(t, f, { transform = identity, accept = true, input = question } = {}) {
  const { ctx, st } = f;
  const sqliteMemory = memoryFixture(t);
  const calls = [];
  const deps = {
    ...ctx, sqliteMemory, parsePlatformKey, isGroupSessionKey, compactModelMessage, describeAge, extractContextQueryV2,
    seenMessageIds: new Set(), rememberSeenForwardIds: (_, ids) => ids, getSelfUserId: () => '90001',
    getSelfDisplayName: () => '小猫', getSelfNickname: () => '小猫', getSelfNickCandidates: () => ['小猫'],
    isSessionAllowedInCurrentMode: yes, allowed: yes, getBot: () => null,
    getStickerEntries: () => [], getSlangEntries: () => [], wakeReasonSeq: () => 1,
    roleForWake: () => ({ full: false, text: '角色提示' }), resolveSessionRole: () => '小猫',
    selfIdentityTextV2: () => '', isCliProcessIdentityBound: yes,
    formatMemoryV2: () => '', sharedMemory: { buildPromptInjection: () => '' },
    companionState: { buildPromptLine: () => '' }, agyDailySchedule: { buildPromptInjection: () => '', getActiveStudioLinkText: () => '' },
    groupStyleManager: { buildPromptInjection: () => '' }, ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: () => '', formatInitialPromptV2: () => '', replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: () => '', findV2MessageBySeq: () => st.unread[0], selfRefShownSessions: new Set(),
    pendingFactCheckByKey: new Map(), pendingNcmEventByKey: new Map(),
  };
  const scheduler = createWakePromptAndScheduler(deps);
  const snap = createSnapshotAndNoticesRuntime(deps);
  const queue = createSendChainAndPromptQueue({ ...deps, isAgyBackend: true, getDshReady: yes, ensureSession: async () => sid,
    api: { sessions: { prompt: async p => {
      calls.push(p);
      return { result: accept ? { ok: true, value: {} } : { ok: false, error: { code: 'busy', message: 'busy' } } };
    } } },
    pendingCarryoverReasons: new Map(), buildWakeSnapshotV2: snap.buildWakeSnapshotV2,
    buildWakePromptV2: scheduler.buildWakePromptV2, withSlangContext: transform, resolveMediaList: async () => [],
    promptAudit: { record: noop }, noteModelMessagesV2: noop, buildContextBlock: () => '',
    currentRoleHint: () => '', readRoleState: () => ({ role: '小猫' }), roleCardSignature: () => 'test',
    isDirectedAtAi: yes, sessionPolicy: () => 'allow',
    KNOWN_AGENT_TOKENS: new Set(), EXTRA_PROTECTED_TOKENS: new Set(), redactSensitiveText: identity,
  });
  scheduler.appendSocialV2Message(key, '小雨', input, input, false, false, '1002', [], speaker, [], Date.now() - 100);
  return async (extra = {}) => {
    const reason = 'atMention';
    scheduler.prebuildWakePromptBundleV2(key, reason, st);
    const res = await queue.deliverPromptNow(key, '', { wakeReason: reason, triggerSeq: 1,
      scheduledAt: Date.now(), wakeAt: Date.now(), ...extra });
    assert.equal(res.ok, accept);
    return calls.at(-1);
  };
}

function lifecycle({ ctx }) {
  let clean;
  const mux = createMuxAndNoticeRuntime({
    ...ctx, getApi: () => ({}), sessionRegistry: { registerCleanupHooks: hooks => { clean = hooks; } },
    runtimeMetrics: createRuntimeMetrics(), getSlangEntries: () => [],
    reverse: new Map([[sid, key]]), collectors: new Map(), v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(), pendingSendToolCalls: new Map(), toolCallNames: new Map(), learnerSessions: new Set(),
    biliRuntime: { activeTurns: new Map() }, wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeWaits: new Map(), markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop,
    isSendToolName, appendToolLog: noop, sanitizeToolArgs: identity, readThroughSeqV2: () => 1,
    armPendingWakeLease: noop, clearAllPendingWakeLeases: noop, defaultWakeConfigV2: () => ({ infinite: true }),
    replayPendingWakeReasonsV2: noop, onOwnerProactiveTurnEndedV2: noop, isSilentMarker: no,
    isSocialEnabled: no, socialState: () => ({ phase: 'idle' }), isTimerWakeReason: no,
    resetThinkingGuardWakeConfig: noop, isInternalSummaryOutput: no, reportTurnFailure: noop, lastSendSucceeded: yes,
    isSleepingConfigV2: yes, preSleepWaitBlockedV2: no, ensureWakeableV2: noop, acknowledgeMessagesV2: noop,
  });
  const emit = (type, turn, data) => mux.processMuxEnvelope({ payload: { type: 'session/event', sessionId: sid,
    event: { type, time: Date.now(), data: { turn, turnId: 'test-' + turn, ...data } } } });
  return {
    start: (timing, n = 1) => emit('turn/start', n, { wakeTiming: { ...timing } }),
    end: (n = 1) => emit('turn/end', n, { reason: { kind: 'completed' } }),
    clean: () => clean.onCleanupSessionId(sid),
  };
}

test('同群回访标识限于完整的群友提示，不进入模型文本或持久化对象', t => {
  const memory = memoryFixture(t);
  const delivery = {};
  const text = memory.buildPromptInjection({ scope: key, speakerId: speaker, roleBondSpeakerId: speaker,
    claimTurn: { text: question, userId: speaker }, query: question, delivery });
  assert.match(text, /主动回忆提示/);
  assert.ok(text.includes('小林'));
  assert.ok(!text.includes(ownerId));
  assert.equal(JSON.stringify(delivery), '{}');
  assert.equal(delivery.confirmMemory.peerForPrompt('前文\n' + text + '\n后文'), ownerId);
  for (const p of ['', text.slice(0, -1), text.split('\n').at(-1), text.replace('小林', '陌生人')]) {
    assert.equal(delivery.confirmMemory.peerForPrompt(p), '');
  }
});

test('预热到实际发送，只保留昵称文字和合法的其他 @，轮次结束后可正常点名', async t => {
  const f = fixture(), events = lifecycle(f);
  const call = await wake(t, f)();
  assert.match(JSON.stringify(call.content), /主动回忆提示/);
  assert.ok(!JSON.stringify(call).includes(ownerId));
  await events.start(call.wakeTiming);
  assert.deepEqual(await f.at(ownerId), []);
  assert.deepEqual(await f.at(Number(ownerId)), []);
  assert.deepEqual(await f.at(speaker), [speaker]);
  assert.equal(f.charges.filter(x => x === 'atMention').length, 1);
  await events.end();
  assert.deepEqual(await f.at(ownerId), [ownerId]);
});

test('普通消息可正常点名，工具调用保持鉴权', async () => {
  const f = fixture();
  assert.deepEqual(await f.at(ownerId), [ownerId]);
  assert.equal((await f.post(ownerId, 'send-message', 'bad')).code, 403);
  assert.equal((await f.post(ownerId, 'send-message', '')).code, 403);
  assert.equal(f.wire.length, 1);
});

function timing(st, scope = key) {
  const wakeTiming = {};
  attachPlanMentionTurn(wakeTiming, { key: scope, sessionId: sid, st, ownerId });
  assert.equal(JSON.stringify(wakeTiming), '{}');
  return wakeTiming;
}

function bind(st, turnId = 'turn-1') {
  const turn = startPlanMentionTurn({ turnId, wakeTiming: timing(st) }, key, sid, st);
  assert.ok(turn);
  return turn;
}

for (const [label, opts, extra] of [
  ['裁掉提示', { transform: p => p.replace(/- \[主动回忆提示\][^\n]*/g, '') }],
  ['消息要求 @ 其他人', { input: '@小林 杭州哪里好玩' }],
  ['财务同名词', { input: '杭州银行营业吗' }],
  ['静默', {}, { silent: true }],
  ['重试', {}, { retry: { triggerSeq: 1 } }],
]) {
  test(label + '不限制正常工具的点名参数', async t => {
    const f = fixture();
    const call = await wake(t, f, opts)(extra);
    assert.doesNotMatch(JSON.stringify(call.content), /主动回忆提示/);
    await lifecycle(f).start(call.wakeTiming);
    assert.deepEqual(await f.at(ownerId), [ownerId]);
  });
}

test('队列拒绝该提示，即使迟到的启动事件带上了原票据也不再限制点名', async t => {
  const f = fixture();
  const call = await wake(t, f, { accept: false })();
  assert.match(JSON.stringify(call.content), /主动回忆提示/);
  await lifecycle(f).start(call.wakeTiming);
  assert.deepEqual(await f.at(ownerId), [ownerId]);
});

test('回访发送贴图和图片时也去掉目标点名，保留正文、其他用户和其他群的正常投递', async () => {
  const f = fixture();
  bind(f.st);
  for (const [path, sent, extra] of [
    ['send-sticker', f.stickers, {}],
    ['send-web-image', f.images, { imageUrl: 'https://example.invalid/image.png', caption: '西湖' }],
  ]) {
    const result = await f.post(ownerId, path, undefined, extra);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].atUserId == null, true);
    if (extra.caption) assert.equal(sent[0].caption, extra.caption);
    assert.equal((await f.post(speaker, path, undefined, extra)).ok, true);
    assert.equal(sent.at(-1).atUserId, speaker);
  }
  assert.deepEqual(await fixture('qq:group:440002').at(ownerId), [ownerId]);
});

test('回访不覆盖拒绝规则、无效令牌、无效会话和原本无效的 @ 目标', async () => {
  const f = fixture();
  bind(f.st);
  for (const name of ['sendText', 'atMention']) {
    f.denied.add(name);
    assert.equal((await f.post(ownerId)).code, 403, name);
    f.denied.clear();
  }
  assert.equal((await f.post(ownerId, 'send-message', 'bad')).code, 403);
  assert.equal((await f.post(ownerId, 'send-message', undefined, { key: 'qq:group:440002' })).code, 403);
  for (const id of ['0' + ownerId, [ownerId]]) assert.equal((await f.post(id)).code, 400);
  assert.equal(f.wire.length, 0);
  assert.ok(!f.charges.includes('atMention'));
  assert.deepEqual(await f.at(ownerId), []);
});

test('票据限定原群、会话对象、令牌和唯一一次开始事件，不能以 JSON 重放', async () => {
  for (const reason of ['key', 'session', 'state', 'token', 'json', 'missing']) {
    const f = fixture();
    const queued = timing(f.st);
    if (reason === 'token') f.st.agentToken = 'new';
    const data = { turnId: reason === 'missing' ? '' : 't1',
      wakeTiming: reason === 'json' ? JSON.parse(JSON.stringify(queued)) : queued };
    const turn = startPlanMentionTurn(data, reason === 'key' ? 'qq:group:440002' : key,
      reason === 'session' ? 'new-session' : sid, reason === 'state' ? { ...f.st } : f.st);
    assert.equal(turn, undefined, reason);
    assert.deepEqual(await f.at(ownerId), [ownerId], reason);
  }
  const f = fixture();
  const data = { turnId: 'first', wakeTiming: timing(f.st) };
  assert.ok(startPlanMentionTurn(data, key, sid, f.st));
  assert.equal(startPlanMentionTurn({ ...data, turnId: 'again' }, key, sid, f.st), undefined);
  assert.deepEqual(await f.at(ownerId), [ownerId]);
});

test('前一轮迟到的结束事件不能取消新轮限制，清理、切换会话和换令牌都不继承', async () => {
  for (const reason of ['discard', 'cleanup', 'token', 'state', 'other-turn']) {
    const f = fixture();
    const oldTurn = bind(f.st);
    const events = lifecycle(f);
    await events.start(timing(f.st), 2);
    endPlanMentionTurn(oldTurn, 'turn-1');
    assert.deepEqual(await f.at(ownerId), [], reason);
    if (reason === 'discard') discardPlanMentionState(f.st);
    if (reason === 'cleanup') events.clean();
    if (reason === 'token') f.st.agentToken = 'replacement';
    if (reason === 'state') f.ctx.socialV2.conversations.set(key, { ...f.st });
    if (reason === 'other-turn') await events.start({}, 3);
    assert.deepEqual(await f.at(ownerId), [ownerId], reason);
  }
});

test('等待请求正文时切换轮次，旧回访与新一轮的点名策略各自独立', async () => {
  const f = fixture();
  const turn = bind(f.st);
  const old = await f.post(ownerId, 'send-message', undefined, {}, () => endPlanMentionTurn(turn, turn.turnId));
  assert.equal(old.ok, true);
  assert.deepEqual(f.wire[0].message, [{ type: 'text', data: { text: answer } }]);
  const normal = await f.post(ownerId, 'send-message', undefined, {}, () => bind(f.st, 'turn-2'));
  assert.equal(normal.ok, true);
  assert.deepEqual(f.wire[1].message.filter(m => m.type === 'at').map(m => m.data.qq), [ownerId]);
  assert.deepEqual(await f.at(ownerId), []);
});

test('原对象重置也撤销尚未开始的回访，过期的撤销操作不能清空新轮', async () => {
  const f = fixture();
  const queued = timing(f.st);
  discardPlanMentionState(f.st);
  assert.equal(startPlanMentionTurn({ turnId: 'old', wakeTiming: queued }, key, sid, f.st), undefined);
  const wakeTiming = {};
  const cancel = attachPlanMentionTurn(wakeTiming, { key, sessionId: sid, st: f.st, ownerId });
  assert.ok(startPlanMentionTurn({ turnId: 'turn-2', wakeTiming }, key, sid, f.st));
  bind(f.st, 'turn-3');
  cancel();
  assert.deepEqual(await f.at(ownerId), []);
});

test('私聊、微信和无效目标不产生群回访点名限制', () => {
  const { st } = fixture();
  for (const scope of ['qq:private:440001', 'wechat:group:440001', 'unknown', '']) {
    assert.equal(startPlanMentionTurn({ turnId: 'test', wakeTiming: timing(st, scope) }, scope, sid, st), undefined);
  }
  for (const bad of ['all', 'not-a-user', '', null, '0']) {
    const wakeTiming = {};
    attachPlanMentionTurn(wakeTiming, { key, sessionId: sid, st, ownerId: bad });
    assert.equal(startPlanMentionTurn({ turnId: 'test', wakeTiming }, key, sid, st), undefined);
  }
});
