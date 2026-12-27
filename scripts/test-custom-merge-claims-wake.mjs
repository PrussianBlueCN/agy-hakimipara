import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { parsePlatformKey, isGroupSessionKey } from '../src/platform-key.js';
import { compactModelMessage, describeAge } from '../src/qq-model-view.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createSendChainAndPromptQueue } from '../src/bridge/qq-send-chain-and-prompt-queue.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { resolvePendingClaimTurn } from '../src/bridge/wake-scheduler-runtime.js';

const group = 'qq:group:210001', uid = '310001', peer = '310002';
const oldFact = '本人常在周末品尝烘焙乌龙茶';
const rumour = '听说他把乌龙茶换成了蓝山咖啡';
const question = '周末去茶馆品尝乌龙茶怎么样？';
const yes = () => true, no = () => false, noop = () => {};
function row(seq, userId = uid, plain = question) {
  return { seq, messageId: String(800 + seq), userId, sender: '群友', isSelf: false,
    text: plain, plain, time: Date.now() - 100, receivedAt: Date.now() - 100 };
}

// Only the transport, character and peripheral services are stubs. The snapshot,
// delivery queue, prebuild, SQLite recall, visibility checks and prompts are real.
function fixture(t, { key = group, rows = [row(1)] } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-claim-wake-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  t.after(() => { memory.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const injected = [], posted = [], recalls = [];
  const sqliteMemory = { ...memory,
    recall(opts) { recalls.push(opts); return memory.recall(opts); },
    buildPromptInjection(opts) { injected.push(opts); return memory.buildPromptInjection(opts); },
  };
  const st = { unread: [...rows], recentMessages: [...rows], lastUnreadSeq: rows.length,
    agentToken: 'fake', pendingWakeTriggerSeq: 1, wakeConfig: { infinite: true }, sendTimes: [] };
  const cfg = { socialV2: { enabled: true, fastPath: { enabled: true, speculativePromptPrebuild: true },
    memoryV2: { enabled: true }, context: { privateReadGroupMemory: false }, sticker: { enabled: false }, wake: {} } };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const sessionId = 'offline-claim-queue';
  const control = {
    cfg, socialV2, sqliteMemory, getCfg: () => cfg, getSocialV2: () => socialV2,
    currentMode: 'reserved2', getCurrentMode: () => 'reserved2', getSocialV2State: () => st,
    getState: () => ({ sessions: { [key]: sessionId } }), getSelfUserId: () => '990001',
    getSelfDisplayName: () => '小猫', getSelfNickname: () => '小猫', getSelfNickCandidates: () => ['小猫'],
    parsePlatformKey, isGroupSessionKey, compactModelMessage, describeAge, canonicalV2Key: k => k,
    v2ToolEnabled: yes, isSessionAllowedInCurrentMode: yes, allowed: yes, v2SessionAllowed: yes,
    isOwnerQqSessionKey: no, isOwnerChatSessionKey: no, isOwnerPrivateSessionKey: no, isWechatKey: no,
    isCurrentSession: yes, getBot: () => null, getBotForKey: () => null, saveSocialV2State: noop, log: noop,
    getStickerEntries: () => [], getSlangEntries: () => [], wakeReasonSeq: () => 1,
    roleForWake: () => ({ full: false, text: '角色提示' }), resolveSessionRole: () => '小猫',
    selfIdentityTextV2: () => '', isCliProcessIdentityBound: yes, extractContextQueryV2: () => question,
    formatMemoryV2: () => '', sharedMemory: { buildPromptInjection: () => '' },
    companionState: { buildPromptLine: () => '' }, agyDailySchedule: { buildPromptInjection: () => '', getActiveStudioLinkText: () => '' },
    groupStyleManager: { buildPromptInjection: () => '' }, ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: () => '', formatInitialPromptV2: () => '', replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: () => '', findV2MessageBySeq: () => rows[0], selfRefShownSessions: new Set(),
    pendingWakeKeys: new Set([key]), hostLookupUsedKeys: new Set(), activeTurnReadOnlyLeases: new Map(),
    pendingFactCheckByKey: new Map(), pendingNcmEventByKey: new Map(), disarmPendingWakeLease: noop,
  };
  const snap = createSnapshotAndNoticesRuntime(control);
  const scheduler = createWakePromptAndScheduler(control);
  const queue = createSendChainAndPromptQueue({
    ...control, isAgyBackend: true, getDshReady: yes, ensureSession: async () => sessionId,
    api: { sessions: { prompt: async p => { posted.push(JSON.stringify(p.content)); return { result: { ok: true, value: {} } }; } } },
    social: { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() },
    pendingCarryoverReasons: new Map(), buildWakeSnapshotV2: snap.buildWakeSnapshotV2,
    buildWakePromptV2: scheduler.buildWakePromptV2, withSlangContext: x => x, resolveMediaList: async () => [],
    promptAudit: { record: noop }, noteModelMessagesV2: noop, buildContextBlock: () => '',
    currentRoleHint: () => '', readRoleState: () => ({ role: '小猫' }), roleCardSignature: () => 'test',
    isDirectedAtAi: yes, sessionPolicy: () => 'allow', appendActivity: noop, shouldBlockSilentReply: no,
    botPermissions: { resetTurnCounters: noop, evaluate: () => ({ allowed: true }) },
  });
  const reason = isGroupSessionKey(key) ? 'atMention' : 'private';
  const prebuild = () => scheduler.prebuildWakePromptBundleV2(key, reason, st);
  async function fire(extra = {}) {
    const before = posted.length;
    await queue.deliverPromptNow(key, '', { wakeReason: reason, triggerSeq: 1,
      scheduledAt: Date.now(), wakeAt: Date.now(), ...extra });
    assert.equal(posted.length, before + 1);
    return posted.at(-1);
  }
  const common = { scope: key, ownerUid: uid, factKey: 'beverage', source: 'agent', importance: 5 };
  const fact = memory.addFact({ ...common, content: oldFact });
  assert.ok(fact.id);
  assert.equal(memory.addFact({ ...common, content: rumour }).pending, true);
  return { st, prebuild, fire, injected, recalls, memory, sqliteMemory, fact, cfg };
}

for (const key of [group, 'qq:private:' + uid]) {
  test('预热不消费待核实提示，发送只根据当前发言核实，之后冷却 ' + key.split(':')[1], async t => {
    const f = fixture(t, { key });
    const bundle = f.prebuild();
    assert.deepEqual(bundle.precomputedFacts, [{ id: f.fact.id }]);
    assert.equal(bundle.sqliteMemText, null);
    assert.equal(f.injected.length, 0);
    assert.equal(f.recalls.length, 1);
    const prompt = await f.fire();
    assert.deepEqual(f.injected[0].claimTurn, { userId: uid, text: question });
    assert.deepEqual(f.injected[0].precomputedFacts, [{ id: f.fact.id }]);
    assert.match(prompt, /待核实提示/);
    assert.ok(prompt.includes(oldFact));
    assert.doesNotMatch(prompt, /蓝山咖啡/);
    assert.doesNotMatch(await f.fire(), /待核实提示|蓝山咖啡/);
  });
}

for (const change of ['delete', 'noInject', 'archive']) {
  test('预热后变更可见性立即生效 ' + change, async t => {
    const f = fixture(t);
    assert.deepEqual(f.prebuild().precomputedFacts, [{ id: f.fact.id }]);
    if (change === 'delete') f.memory.deleteFact(f.fact.id);
    if (change === 'noInject') f.memory.updateFact({ id: f.fact.id, noInject: true });
    if (change === 'archive') f.memory.archiveFact(f.fact.id);
    const prompt = await f.fire();
    assert.equal(f.injected[0].precomputedFacts[0].id, f.fact.id);
    assert.doesNotMatch(prompt, /蓝山咖啡|烘焙乌龙茶|待核实提示/);
  });
}

test('多人混合唤醒保留公开事实及手账归属，不能为甲乙甲三条消息核实传闻', async t => {
  const f = fixture(t, { rows: [row(1), row(2, peer), row(3)] });
  const prompt = await f.fire();
  assert.equal(f.injected[0].claimTurn, null);
  assert.equal(f.injected[0].roleBondSpeakerId, uid);
  assert.ok(prompt.includes(oldFact));
  assert.doesNotMatch(prompt, /蓝山咖啡|待核实提示/);
});

test('同一个人连续补充只看最后的实际发言，不沿用历史话题', async t => {
  const plain = '明天会下大雨吗？';
  const f = fixture(t, { rows: [row(1), row(2, uid, plain)] });
  const text = await f.fire();
  assert.deepEqual(f.injected[0].claimTurn, { userId: uid, text: plain });
  assert.doesNotMatch(text, /蓝山咖啡|待核实提示/);
});

test('异步召回与正式投递之间删除的事实不会被缓存恢复', async t => {
  const f = fixture(t);
  f.cfg.semanticAux = { enabled: true, embeddingEnabled: true, wakeEmbedTimeoutMs: 2500 };
  f.sqliteMemory.recallAsync = async opts => {
    const facts = await f.memory.recallAsync({ ...opts, skipRemoteEmbed: true });
    f.memory.deleteFact(f.fact.id);
    return facts;
  };
  assert.equal(f.prebuild().sqliteMemText, null);
  const text = await f.fire();
  assert.equal(f.recalls.length, 0);
  assert.equal(f.injected[0].precomputedFacts[0].id, f.fact.id);
  assert.doesNotMatch(text, /蓝山咖啡|烘焙乌龙茶|待核实提示/);
});

test('静默投递与重试不引导核实，仍保留普通公开事实', async t => {
  const f = fixture(t);
  for (const opts of [{ silent: true }, { retry: { count: 1, triggerSeq: 1, firstWakeAt: Date.now() } }]) {
    const text = await f.fire(opts);
    assert.equal(f.injected.at(-1).claimTurn, null);
    assert.ok(text.includes(oldFact));
    assert.doesNotMatch(text, /蓝山咖啡|待核实提示/);
  }
});

test('定时、历史、引用、转发、撤回、身份不明或快照不一致时都不问', () => {
  function check(patch = {}, reason = 'atMention', display = {}, snap = {}, triggerSeq = 1) {
    const m = { ...row(1), ...patch };
    const snapshot = { messages: [{ ...compactModelMessage(m), ...display }], partial: false, ...snap };
    return resolvePendingClaimTurn(group, { unread: [m] }, reason, { snapshot, triggerSeq }, uid);
  }
  assert.deepEqual(check(), { userId: uid, text: question });
  for (const patch of [{ quotedMessageId: '888' }, { quoteTargetIsSelf: true }, { replyTo: 11 }, { forwarded: true, hasForward: true },
    { media: [{ kind: 'image' }] }, { recalled: true }, { receivedAt: undefined }, { userId: peer }, { userId: [uid] }, { isSelf: true },
    { kind: 'notice' }, { plain: '' }]) assert.equal(check(patch), null);
  for (const reason of ['bootstrap', 'replyCheck', 'ownerMorningAlarm', 'proactiveCheck', 'timeout']) assert.equal(check({}, reason), null);
  for (const display of [{ userId: peer }, { seq: 2 }, { messageId: '900' }, { text: '另一个话题' }, { folded: true }]) {
    assert.equal(check({}, 'atMention', display), null);
  }
  assert.equal(check({}, 'atMention', {}, { partial: true }), null);
  assert.equal(check({}, 'atMention', {}, {}, 2), null);
});
