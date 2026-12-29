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
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { parseIncomingMessageSegments } from '../src/bridge/bootstrap-fs-and-lock.js';

const group = 'qq:group:220001', uid = '310001', peer = '310002';
const plan = '下个月准备去杭州旅行', question = '杭州旅行怎么玩', weather = '明天会下大雨吗？';
const dm = 'qq:private:' + uid, hint = /主动回忆提示/;
const { extractContextQueryV2 } = createWakeAndRoleHelpers({});
const yes = () => true, no = () => false, noop = () => {};
function row(seq, userId = uid, plain = question) {
  return { seq, messageId: String(800 + seq), userId, sender: '群友', isSelf: false, text: plain, plain };
}

// 只模拟外围服务和模型接收端。真实上下文包含历史和昵称，回访必须只依据本轮原话。
function fixture(t, { key = group, rows = [row(1)], history = [], origin = key, content = plan, ownerUid = uid } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-plan-wake-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  t.after(() => { memory.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const injected = [], posted = [];
  const sqliteMemory = { ...memory,
    buildPromptInjection(opts) { injected.push(opts); return memory.buildPromptInjection(opts); },
  };
  const st = { unread: [], recentMessages: [...history], lastUnreadSeq: 0,
    agentToken: 'fake', pendingWakeTriggerSeq: 1, wakeConfig: { infinite: true }, sendTimes: [] };
  const cfg = { socialV2: { enabled: true, fastPath: { enabled: true, speculativePromptPrebuild: true },
    memoryV2: { enabled: true }, context: { privateReadGroupMemory: false }, sticker: { enabled: false }, wake: {} } };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const sessionId = 'offline-plan-queue';
  const control = {
    cfg, socialV2, sqliteMemory, getCfg: () => cfg, getSocialV2: () => socialV2,
    seenMessageIds: new Set(), rememberSeenForwardIds: (_, ids) => ids,
    currentMode: 'reserved2', getCurrentMode: () => 'reserved2', getSocialV2State: () => st,
    getState: () => ({ sessions: { [key]: sessionId } }), getSelfUserId: () => '990001',
    getSelfDisplayName: () => '小猫', getSelfNickname: () => '小猫', getSelfNickCandidates: () => ['小猫'],
    parsePlatformKey, isGroupSessionKey, compactModelMessage, describeAge, canonicalV2Key: k => k,
    v2ToolEnabled: yes, isSessionAllowedInCurrentMode: yes, allowed: yes, v2SessionAllowed: yes,
    isOwnerQqSessionKey: no, isOwnerChatSessionKey: no, isOwnerPrivateSessionKey: no, isWechatKey: no,
    isCurrentSession: yes, getBot: () => null, getBotForKey: () => null, saveSocialV2State: noop, log: noop,
    getStickerEntries: () => [], getSlangEntries: () => [], wakeReasonSeq: () => 1,
    roleForWake: () => ({ full: false, text: '角色提示' }), resolveSessionRole: () => '小猫',
    selfIdentityTextV2: () => '', isCliProcessIdentityBound: yes, extractContextQueryV2,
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
  async function deliver(extra = {}) {
    await queue.deliverPromptNow(key, '', { wakeReason: reason, triggerSeq: 1,
      scheduledAt: Date.now(), wakeAt: Date.now(), ...extra });
  }
  async function fire(extra = {}) {
    const before = posted.length;
    await deliver(extra);
    assert.equal(posted.length, before + 1);
    return posted.at(-1);
  }
  const fact = memory.addFact({ scope: origin, ownerUid, content, source: 'agent',
    importance: 4, nowMs: Date.now() - 8 * 86400000 });
  assert.ok(fact.id);
  for (const r of rows) {
    const incoming = scheduler.appendSocialV2Message(key, r.sender, r.text, r.plain, false, false,
      r.messageId, [], r.userId, r.forwardIds, Date.now() - 100, false, r.quotedMessageId, r.atSelf ? { atSelf: true } : null);
    // QQ 入站处理器只在实时、单独 @ 自身后紧跟纯文字时保留这个非持久字段。
    if (r.mergeBody !== undefined) Object.defineProperty(incoming, 'mergeBody', { value: r.mergeBody });
  }
  return { st, prebuild, fire, deliver, posted, injected, memory, sqliteMemory, fact, cfg };
}

for (const [name, prefix, body, allowed] of [
  ['@ 群友的名字含计划', { type: 'at', data: { qq: peer } }, weather, false],
  ['文件名含计划', { type: 'file', data: { name: question + '.mov' } }, weather, false],
  ['引用缺少消息 ID', { type: 'reply', data: {} }, question, false],
  ['前半段提到计划、截断后才说取消', null, question + '嗯'.repeat(202) + '已经取消了', false],
  ['@ 机器人名含计划，实际正文只聊天气', { type: 'at', data: { qq: '990001' } }, weather, false],
  ['直接 @ 机器人并提及计划', { type: 'at', data: { qq: '990001' } }, question, true],
]) {
  test(name, async t => {
    const segments = [prefix, { type: 'text', data: { text: body } }].filter(Boolean);
    const parsed = await parseIncomingMessageSegments(segments, { resolveAtName: () => question });
    const atSelf = prefix?.data.qq === '990001';
    const f = fixture(t, { rows: [{ ...row(1, uid, parsed.plainContent), text: parsed.textContent,
      atSelf, mergeBody: atSelf ? body : undefined }] });
    const prompt = await f.fire();
    assert.equal(hint.test(prompt), allowed);
    if (atSelf) assert.deepEqual(f.injected[0].claimTurn, { userId: uid, text: body });
    else assert.equal(f.injected[0].claimTurn, null);
  });
}

for (const [label, mergeBody] of [['没有正文来源', undefined], ['正文与展示不符', weather]]) {
  test('单独 @ 机器人但' + label + '时不猜正文', async t => {
    const f = fixture(t, { rows: [{ ...row(1, uid, '@小猫' + question), atSelf: true, mergeBody }] });
    const prompt = await f.fire();
    assert.equal(f.injected[0].claimTurn, null);
    assert.doesNotMatch(prompt, hint);
  });
}

for (const [where, key] of [['群聊', group], ['私聊', dm]]) {
  for (const warm of [false, true]) {
    test(where + (warm ? '预热' : '普通') + '本人重提，实际投递后才进入回访冷却', async t => {
      const f = fixture(t, { key });
      if (warm) {
        const bundle = f.prebuild();
        assert.deepEqual(bundle.precomputedFacts, [{ id: f.fact.id }]);
        assert.equal(bundle.sqliteMemText, null);
        assert.equal(f.injected.length, 0);
      }
      const prompt = await f.fire();
      assert.deepEqual(f.injected[0].claimTurn, { userId: uid, text: question });
      if (warm) assert.deepEqual(f.injected[0].precomputedFacts, [{ id: f.fact.id }]);
      assert.ok(prompt.includes(plan));
      assert.match(prompt, hint);
      assert.doesNotMatch(await f.fire(), hint);
    });
  }
}

test('同群他人本轮只聊天气，杭州出现在前文时不能补成回访', async t => {
  const f = fixture(t, { rows: [row(1, peer, weather)], history: [row(0)] });
  const prompt = await f.fire();
  assert.ok(f.injected[0].query.includes(question));
  assert.deepEqual(f.injected[0].claimTurn, { userId: peer, text: weather });
  assert.doesNotMatch(prompt, hint);
});

for (const [label, spec, last] of [
  ['同群他人只聊杭州银行，历史里有杭州旅行',
    { rows: [row(1, peer, '杭州银行股票涨了')], history: [row(0)] }, { userId: peer, text: '杭州银行股票涨了' }],
  ['同批混合甲乙甲发言', { rows: [row(1), row(2, peer), row(3)] }, null],
  ['本人连续两条但已换话题', { rows: [row(1), row(2, uid, weather)] }, { userId: uid, text: weather }],
  ['历史中的目的地', { rows: [row(1, uid, weather)], history: [row(0, peer)] }, { userId: uid, text: weather }],
  ['群昵称中的目的地', { rows: [{ ...row(1, uid, weather), sender: question }] }, { userId: uid, text: weather }],
  ['引用了其他群友', { rows: [{ ...row(1), quotedMessageId: '731' }] }, null],
  ['转发来的话题', { rows: [{ ...row(1), forwardIds: ['751'] }] }, null],
]) {
  test(label + '可以召回群内公开事实，但不能发出回访提示', async t => {
    const f = fixture(t, spec);
    const prompt = await f.fire();
    assert.deepEqual(f.injected[0].claimTurn, last);
    assert.ok(f.injected[0].query.includes(question));
    assert.ok(prompt.includes(plan), '原有公开事实仍允许普通召回');
    assert.doesNotMatch(prompt, hint);
  });
}

const askingAboutPeer = '小林的杭州旅行定了吗';
function namedPeerFixture(t, rows) {
  const f = fixture(t, { rows });
  f.memory.recordEvent({ scope: group, groupId: '220001', userId: uid, nickname: '小林',
    text: '早上好', ts: Date.now() - 60_000 });
  return f;
}

test('同群发言人问起另一位群友的具体行程，回复提示区分双方，预热不会重复追问', async t => {
  const f = namedPeerFixture(t, [row(1, peer, askingAboutPeer)]);
  assert.deepEqual(f.prebuild().precomputedFacts, [{ id: f.fact.id }]);
  const prompt = await f.fire();
  assert.deepEqual(f.injected[0].claimTurn, { userId: peer, text: askingAboutPeer });
  assert.match(prompt, /群友 小林/);
  assert.match(prompt, hint);
  assert.doesNotMatch(prompt, /本轮发言人曾提过/);
  assert.doesNotMatch(await f.fire(), hint);
});

for (const [text, warm] of [
  [question, false], ['杭州旅行定下来了吗', true], ['杭州天气怎么样', true],
  ['杭州最近下雨了', false], ['杭州哪里好玩', true], ['我也想去杭州', false],
]) {
  test('同群提起话题可自然提到不在场的计划本人，正常投递一次后才进入冷却 ' + text, async t => {
    const f = namedPeerFixture(t, [row(1, peer, text)]);
    if (warm) assert.deepEqual(f.prebuild().precomputedFacts, [{ id: f.fact.id }]);
    const prompt = await f.fire();
    assert.deepEqual(f.injected[0].claimTurn, { userId: peer, text });
    assert.ok(prompt.includes(plan), '本群普通公开记忆仍可召回');
    assert.match(prompt, hint);
    assert.match(prompt, /群友 小林/);
    assert.match(prompt, /主动回忆提示[^\\\n]*可[^。，]{0,12}昵称/);
    assert.match(prompt, /主动回忆提示[^\\\n]*不要主动\s*[@＠]/);
    assert.match(prompt, /主动回忆提示[^\\\n]*(?:可不提|不必追问)/);
    assert.doesNotMatch(prompt, /本轮发言人曾提过|@小林|\[CQ:at/);
    assert.doesNotMatch(await f.fire(), hint);
  });
}

test('同群引用、转发或多人合并时，无论是否点名都不触发他人回访', async t => {
  for (const text of [askingAboutPeer, question, '杭州最近下雨了']) {
    const ask = row(1, peer, text);
    for (const rows of [
      [{ ...ask, quotedMessageId: '913' }], [{ ...ask, forwardIds: ['914'] }],
      [ask, row(2, uid, weather), row(3, peer, text)],
    ]) {
      const f = namedPeerFixture(t, rows);
      f.prebuild();
      const prompt = await f.fire();
      assert.equal(f.injected[0].claimTurn, null);
      assert.doesNotMatch(prompt, hint);
    }
  }
});

const otherGroup = 'qq:group:220002';
const publicTrip = plan + '，住在松岚旅馆';
const originDetails = /220002|松岚旅馆|下个月准备去杭州/;

for (const warm of [false, true]) {
  test('另一群公开计划在' + (warm ? '预热' : '实时') + '投递中只提示可问进展，不搬运原文和群号', async t => {
    const f = fixture(t, { origin: otherGroup, content: publicTrip });
    if (warm) {
      const bundle = f.prebuild();
      assert.deepEqual(bundle.precomputedFacts, [], '普通召回仍然只查本群');
      assert.equal(f.injected.length, 0);
    }
    const prompt = await f.fire();
    assert.deepEqual(f.injected[0].claimTurn, { userId: uid, text: question });
    assert.match(prompt, hint);
    assert.doesNotMatch(prompt, originDetails);
    assert.doesNotMatch(await f.fire(), hint);
  });
}

for (const [label, rows] of [
  ['别人提到同一计划', [row(1, peer)]],
  ['别人提到同一地点天气', [row(1, peer, '杭州天气怎么样')]],
  ['本人只提到地点', [row(1, uid, '杭州最近下雨了')]],
  ['多人合并', [row(1), row(2, peer), row(3)]],
  ['引用', [{ ...row(1), quotedMessageId: '791' }]],
  ['转发', [{ ...row(1), forwardIds: ['792'] }]],
  ['本人上一句问行程但最后只谈天气', [row(1), row(2, uid, weather)]],
]) {
  test('跨群跳过' + label + '，也不透露来源群的普通记忆', async t => {
    const f = fixture(t, { origin: otherGroup, rows, content: publicTrip });
    f.prebuild();
    const prompt = await f.fire();
    assert.doesNotMatch(prompt, hint);
    assert.doesNotMatch(prompt, originDetails);
  });
}

test('本群预热后原群撤销注入资格，发送时不能沿用旧的公开计划', async t => {
  const f = fixture(t, { origin: otherGroup, content: publicTrip });
  f.prebuild();
  f.memory.updateFact({ id: f.fact.id, noInject: true });
  const prompt = await f.fire();
  assert.doesNotMatch(prompt, hint);
  assert.doesNotMatch(prompt, originDetails);
});

test('本人私聊原有的群公开记忆召回，不会授权从群聊带入回访', async t => {
  const f = fixture(t, { key: dm, origin: group });
  f.prebuild();
  const prompt = await f.fire();
  assert.ok(prompt.includes(plan), '在普通记忆可见的情况下仍须单独隔离回访');
  assert.doesNotMatch(prompt, hint);
});

for (const [name, key, origin] of [
  ['从私聊进入群聊', group, dm],
  ['从微信同号群进入 QQ 群', group, 'wechat:group:220001'],
  ['从他人私聊进入本人私聊', dm, 'qq:private:' + peer],
]) {
  test('计划不能' + name, async t => {
    const f = fixture(t, { key, origin, ownerUid: origin.endsWith(peer) ? peer : uid });
    f.prebuild();
    const prompt = await f.fire();
    assert.doesNotMatch(prompt, hint);
    assert.ok(!prompt.includes(plan));
  });
}

for (const change of ['delete', 'noInject', 'archive']) {
  test('计划预热后更改可见性立即生效 ' + change, async t => {
    const f = fixture(t);
    assert.deepEqual(f.prebuild().precomputedFacts, [{ id: f.fact.id }]);
    if (change === 'delete') f.memory.deleteFact(f.fact.id);
    if (change === 'noInject') f.memory.updateFact({ id: f.fact.id, noInject: true });
    if (change === 'archive') f.memory.archiveFact(f.fact.id);
    const prompt = await f.fire();
    assert.deepEqual(f.injected[0].precomputedFacts, [{ id: f.fact.id }]);
    assert.doesNotMatch(prompt, hint);
    assert.ok(!prompt.includes(plan));
  });
}

test('预热后群点名撤回，取消整次投递，不能回访', async t => {
  const f = fixture(t);
  assert.deepEqual(f.prebuild().precomputedFacts, [{ id: f.fact.id }]);
  f.st.unread[0].recalled = true;
  await f.deliver();
  assert.equal(f.posted.length, 0);
  assert.equal(f.injected.length, 0);
});

test('群点名撤回后其他有效点名仍然投递，不从已撤回原文中取回访话题', async t => {
  const f = fixture(t, { rows: [row(1), row(2, peer, weather)] });
  for (const row of [...f.st.unread, ...f.st.recentMessages]) {
    if (row.seq === 1) Object.assign(row, { recalled: true, text: '[该消息已被撤回]', plain: '[该消息已被撤回]', tail: '' });
  }
  const prompt = await f.fire({ triggerSeq: 2 });
  assert.equal(f.injected[0].claimTurn, null);
  assert.doesNotMatch(prompt, hint);
  assert.ok(!prompt.includes(question));
  assert.ok(prompt.includes(weather));
});

test('异步召回后计划归档，过期结果不能恢复计划或回访', async t => {
  const f = fixture(t);
  f.cfg.semanticAux = { enabled: true, embeddingEnabled: true, wakeEmbedTimeoutMs: 2500 };
  f.sqliteMemory.recallAsync = async opts => {
    const facts = await f.memory.recallAsync({ ...opts, skipRemoteEmbed: true });
    f.memory.archiveFact(f.fact.id);
    return facts;
  };
  const prompt = await f.fire();
  assert.equal(f.injected[0].precomputedFacts[0].id, f.fact.id);
  assert.doesNotMatch(prompt, hint);
  assert.ok(!prompt.includes(plan));
});

for (const [label, opts] of [
  ['静默', { silent: true }],
  ['重试', { retry: { count: 1, triggerSeq: 1, firstWakeAt: Date.now() } }],
]) {
  test(label + '投递不回访且不消耗后续正常回访机会', async t => {
    const f = fixture(t);
    const prompt = await f.fire(opts);
    assert.equal(f.injected.at(-1).claimTurn, null);
    assert.doesNotMatch(prompt, hint);
    assert.match(await f.fire(), hint);
  });
}
