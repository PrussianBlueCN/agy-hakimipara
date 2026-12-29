import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { isSendToolName } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { createSemanticAuxClient } from '../src/semantic-backend.js';
import { applyFastAffection } from '../src/affection-mood.js';
import { isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';
import { parseV2FastEnvelope } from '../src/v2-hybrid-speedup.js';
import {
  qualityEventFields, qualityGuideLine, qualityHistorySource, qualityTurnTarget, relationshipSourceId,
  RELATIONSHIP_REPLAY_MS, relationshipGuide, relationshipTactic,
} from '../src/relationship-event-inputs.js';

const key = 'qq:group:23456', uid = '123456', peer = '654321';
const noop = () => {}, yes = () => true, no = () => false;
const source = relationshipSourceId('-321');
const incoming = (n, id, sender = '阿青', messageId = String(n)) =>
  ({ seq: n, userId: id, sender, messageId, text: '模拟对话', isSelf: false });

test('只给当前可见且明确的发言人计分，消息号由平台提供', () => {
  assert.match(source, /^[0-9a-f]{64}$/);
  assert.equal(source, relationshipSourceId(-321));
  for (const invalid of [null, {}, 0, '', '0', '   ', '原话', Infinity, 2 ** 54, 'a'.repeat(200)]) {
    assert.equal(relationshipSourceId(invalid), '');
  }
  const st = { lastReadThroughSeq: 1, unread: [
    incoming(1, peer), incoming(2, uid, '阿青', '-321'), incoming(3, peer), incoming(4, uid, '阿青', '888'),
  ] };
  const by = (target, through = 3) => qualityTurnTarget(st, key, through, target);
  assert.deepEqual(by(uid), { groupId: '23456', userId: uid, nickname: '阿青', eventId: source });
  assert.equal(by('阿青', 2).eventId, source);
  for (const target of ['阿青', '阿', '主人', '888888', '', undefined]) assert.equal(by(target), null);
  assert.equal(by(peer, 2), null);
  assert.equal(by(uid, 1), null);
  assert.equal(qualityTurnTarget(st, key, 3, '', { background: true }), null);
  assert.equal(qualityTurnTarget(st, 'wechat:group:23456', 2, uid).groupId, 'wechat:23456');
  assert.equal(qualityTurnTarget(st, 'private:' + uid, 2).groupId, 'private');
  assert.equal(qualityTurnTarget(st, 'wechat:private:' + uid, 2).groupId, 'wechat:private');
  assert.equal(qualityTurnTarget(st, 'private:' + uid, 2, peer), null);
  assert.equal(qualityTurnTarget(st, 'private:' + peer, 2), null);
  for (const change of [{ messageId: null }, { isSelf: true }, { kind: 'poke' }, { recalled: true },
    { kind: 'trpg' }, { kind: 'tabletop' }, { hasForward: true }, { forwardIds: ['a'] }]) {
    st.unread = [{ ...incoming(2, uid), ...change }];
    assert.equal(by(uid), null);
  }
});

test('极速标签接收类别，不接受消息来源、模型原话或伪造类别', () => {
  const env = parseV2FastEnvelope('<cat-reply seq="2" affectionEvent="kept_promise" target="123456" trust="2" eventId="fake" reason="原话">我记得</cat-reply>');
  let got;
  applyFastAffection({ applyAffectionDelta: row => { got = row; } }, null, env, '23456', uid, '阿青', source);
  assert.equal(got.eventKind, 'kept_promise');
  assert.equal(got.trustDelta, 2);
  assert.equal(got.eventId, source);
  assert.doesNotMatch(JSON.stringify(got), /原话|fake/);
  assert.equal(qualityEventFields('suspicious', source).eventKind, '');
  assert.equal(qualityEventFields('support', 'fake').eventId, '');
  assert.match(qualityGuideLine({ fast: true, compact: true }), /affectionEvent.*target/);
  assert.match(qualityGuideLine(), /affectionEvent.*eventKind/);
  const digest = mode => createWakePromptAndScheduler({
    cfg: { socialV2: { affection: { relationshipMode: mode } } },
    socialV2: { conversations: new Map() },
  }).buildCarryoverDigestV2({ recentMessages: [{ isSelf: true, text: '刚才叫人小青' }] });
  assert.match(digest('legacy'), /完全一致的熟络口吻/);
  assert.doesNotMatch(digest('quality'), /完全一致的熟络口吻/);
});

test('普通、精简和极速提示分别保持原协议，质量模式不强制熟人回怼', () => {
  const cfg = fixture().cfg;
  const plain = { fast: false, useDiet: false, thinShellActive: false };
  const fast = { ...plain, fast: true };
  const thin = { ...fast, thinShellActive: true };
  assert.equal(relationshipGuide(cfg, '', plain), '');
  assert.match(relationshipGuide(cfg, '旧版', plain), /qq_send_message.*affectionEvent/);
  assert.match(relationshipGuide(cfg, '旧版', thin), /cat-reply affectionEvent/);
  assert.equal(relationshipGuide({}, '旧版', plain), '旧版');
  assert.equal(relationshipGuide({}, '旧版', thin), '');
  assert.match(relationshipGuide({}, '旧版', fast), /好感度姿态/);
  assert.match(relationshipGuide({}, '旧版', { ...fast, useDiet: true }), /明显暖心或冒犯/);
  for (const mode of ['banter', 'pushback']) {
    assert.doesNotMatch(relationshipTactic(cfg, { mode, line: '硬套熟人语气' }), /硬套熟人/);
    assert.match(relationshipTactic({}, { mode, line: '旧提示' }), /旧提示/);
  }
});

function fixture() {
  const unread = [incoming(1, uid, '阿青', '-321'), incoming(2, peer, '小林')];
  const st = {
    key, unread, recentMessages: [...unread], lastUnreadSeq: 2, modelSeenSeqs: new Set([1]),
    sendTimes: [], wakeConfig: { infinite: true, mode: 'diving' },
  };
  const cfg = { socialV2: {
    enabled: true, affection: { relationshipMode: 'quality' },
    send: { burstEnabled: true, maxMessageChars: 500, fastReturnAfterFirst: false },
    sticker: { enabled: false }, kaomoji: { enabled: false }, wake: {},
  } };
  const scores = [], moods = [], evals = [], sent = [];
  const ctx = {
    cfg, getCfg: () => cfg, currentMode: 'reserved2', agentTokenOk: yes, modeAllowed: yes,
    canonicalV2Key: k => k, getSocialV2State: () => st, saveSocialV2State: noop,
    v2SessionAllowed: yes, v2ToolEnabled: yes, shouldBlockSilentReply: no, isOwnerChatSessionKey: no,
    botPermissions: { evaluate: () => ({ allowed: true }), resetTurnCounters: noop }, markReadCalledKeys: new Set(), ensureWakeableV2: noop,
    cancelReplyCheckV2: noop, scheduleReplyCheckV2: noop, isSleepingConfigV2: yes, preSleepWaitBlockedV2: no,
    log: noop, appendActivity: noop, computeGapsV2: () => [], recordSentMessagesV2: noop,
    findCjkSpaceWarning: noop, findSplitBoundaryWarning: noop, parsePlatformKey, isGroupSessionKey,
    pendingFactCheckByKey: new Map(), recordSmartChimeReply: noop, redactKnownTokensOnly: s => s,
    resolveSessionRole: () => '小猫', getSelfUserId: () => '11111', getSelfDisplayName: () => '小猫',
    sendMessagesV2: async (_, messages) => { sent.push(...messages); return [...messages]; },
    companionState: { nudgeMood: d => moods.push(d) },
    sqliteMemory: {
      getMemberDetail: () => ({ profile: {} }), recordEvent: noop,
      collectMemberContextBundle: () => ({ ownEvents: [{ id: 9 }], dialogueEvents: [{ id: 9, userId: uid, text: '模拟对话', createdAt: Date.now() }] }),
      getRelationshipEventId: row => row.id === 9 && row.userId === uid && row.groupId === '23456' ? source : '',
      applyAffectionDelta: row => {
        scores.push(row);
        return { ok: true, appliedDelta: 0, reason: '不能出现在界面', quality: { kind: row.eventKind, status: 'duplicate' } };
      },
    },
    semanticAux: { evaluateAffectionWithLlm: async options => {
      evals.push(options);
      return { eventKind: 'support', delta: 3, eventId: 'fake', reason: '原话', milestone: '原话', emotionLabel: '原话' };
    } },
  };
  const snapshots = createSnapshotAndNoticesRuntime(ctx);
  for (const name of ['readThroughSeqV2', 'requestedReadThroughSeqV2', 'acknowledgeMessagesV2']) ctx[name] = snapshots[name];
  async function post(route, fields) {
    const web = route === 'eval';
    const handler = web ? createMemoryV2Routes(ctx)
      : route === 'send-message' ? createSocialV2CoreRoutes(ctx) : createSocialV2WakeAndWaitRoutes(ctx);
    let response;
    await handler({ method: 'POST', headers: web ? {} : { 'x-agent-token': 'mock' } }, {},
      { pathname: (web ? '/api/memory-v2/affection/' : '/api/socialV2/') + route }, {
        readBody: async () => ({ key, eventId: 'fake', groupId: '23456', userId: uid, ...fields }),
        sendJson: (json, status = 200) => { response = { status, ...json }; },
      });
    return response;
  }
  return { cfg, ctx, st, scores, moods, evals, sent, snapshots, post };
}

// Exercise the real turn collector. No SDK or provider transport is connected.
async function fastReply(f, xml) {
  const sid = 'mock-session';
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  const socialV2 = { paused: false, conversations: new Map([[key, f.st]]) };
  const mux = createMuxAndNoticeRuntime({
    ...f.ctx, getSocial: () => social, getSocialV2: () => socialV2,
    getState: () => ({ sessions: { [key]: sid } }), getApi: () => ({}), getIsAgyBackend: yes,
    getCurrentMode: () => 'reserved2', isOwnerQqSessionKey: no, runtimeMetrics: createRuntimeMetrics(),
    pendingWakeKeys: new Set([key]), getSlangEntries: () => [], isCurrentSession: yes,
    hasKnownTokenFragment: no, disarmPendingWakeLease: noop, sendToolSucceededSessions: new Set(),
    lastSendSucceeded: yes, onOwnerRawSleepTagV2: noop, reverse: new Map([[sid, key]]),
    collectors: new Map(), v2TurnStartAt: new Map(), turnLeaseNoted: new Map(),
    pendingSendToolCalls: new Map(), toolCallNames: new Map(), learnerSessions: new Set(),
    biliRuntime: { activeTurns: new Map() }, wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeTurnReadOnlyLeases: new Map(), hostLookupUsedKeys: new Set(), activeWaits: new Map(),
    markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop, isSendToolName,
    appendToolLog: noop, sanitizeToolArgs: x => x, shouldAuditKey: yes, armPendingWakeLease: noop,
    clearAllPendingWakeLeases: noop, defaultWakeConfigV2: () => ({ infinite: true }),
    replayPendingWakeReasonsV2: noop, onOwnerProactiveTurnEndedV2: noop, isSilentMarker: no,
    isSocialEnabled: no, socialState: () => ({ phase: 'idle' }), isTimerWakeReason: no,
    resetThinkingGuardWakeConfig: noop, isInternalSummaryOutput: no, reportTurnFailure: noop,
  });
  const emit = (type, data) => mux.processMuxEnvelope({ payload: { type: 'session/event',
    sessionId: sid, event: { type, time: Date.now(), data: { turn: 1, turnId: 'first', ...data } } } });
  await emit('turn/start', { wakeTiming: { enqueuedAt: Date.now() } });
  await emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: xml }] } });
  await emit('turn/end', { reason: { kind: 'completed' } });
}

test('极速回复照常发出，真实接收者必须是当前可见发言人，不能回退到最后插话的人', async () => {
  for (const target of [uid, peer, '']) {
    const f = fixture();
    f.cfg.socialV2.fastPath = { enabled: true, streamFirstBubble: true };
    await fastReply(f, '<cat-reply seq="1" affectionEvent="support" affection="+1" target="' + target + '" eventId="fake">谢谢啦</cat-reply>');
    assert.deepEqual(f.sent, ['谢谢啦']);
    assert.equal(f.scores.length, target === uid ? 1 : 0);
    if (target === uid) {
      assert.equal(f.scores[0].eventId, source);
      assert.equal(f.scores[0].eventKind, 'support');
      assert.equal(f.scores[0].userId, uid);
    }
  }
});

test('真实 SQLite 重启后，手动评估可认出先前快速回复的原事件，不重复计分', async t => {
  const f = fixture();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-turn-'));
  const open = () => createSqliteMemoryEngine({ stateDir, affectionConfig: f.cfg.socialV2.affection });
  const person = { userId: uid, groupId: '23456' };
  let memory = open();
  t.after(() => { memory.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  memory.recordEvent({ ...person, scope: key, nickname: '阿青', text: '我帮你拿到快递啦', sourceMessageId: '-321' });
  f.ctx.sqliteMemory = memory;
  f.cfg.socialV2.fastPath = { enabled: true, streamFirstBubble: true };
  await fastReply(f, '<cat-reply seq="1" affectionEvent="support" affection="+2" target="123456">谢谢啦</cat-reply>');
  const after = memory.getMemberDetail(person).profile.affinity;
  assert.ok(after > 0);
  memory.close();
  f.ctx.sqliteMemory = memory = open();
  const second = await f.post('eval');
  assert.equal(second.status, 200, JSON.stringify(second));
  assert.equal(second.result.skipped, true);
  assert.match(second.result.quality.reasons.join(' '), /同一条消息/);
  assert.equal(memory.getMemberDetail(person).profile.affinity, after);
  assert.doesNotMatch(JSON.stringify(second), /快递|原话|fake/);
});

test('发送、独立调整及手动重评都绑定同一条原消息，未展示的插话不截分', async () => {
  const f = fixture();
  const fields = { delta: 2, target: uid, eventKind: 'support', reason: '原话', source: 'manual' };
  for (const target of ['', peer, '其他人']) {
    const denied = await f.post('affection-adjust', { ...fields, target });
    assert.equal(denied.skipped, true);
  }
  assert.equal(f.scores.length, 0);
  assert.equal((await f.post('affection-adjust', fields)).ok, true);
  const sent = await f.post('send-message', {
    messages: '真是帮上忙了', throughSeq: 1,
    affectionEvent: 'support', affectionTarget: uid, affectionDelta: 2, affectionReason: '原话',
  });
  assert.equal(sent.sent, 1, JSON.stringify(sent));
  assert.equal(f.st.lastReadThroughSeq, 1);
  assert.equal((await f.post('affection-adjust', fields)).skipped, true);
  const manual = await f.post('eval');
  assert.equal(manual.result.quality.kind, 'support');
  assert.equal(f.evals[0].relationshipMode, 'quality');
  assert.doesNotMatch(JSON.stringify(manual), /原话|不能出现在界面|fake/);
  assert.deepEqual(f.scores.map(r => r.source), ['llm_tool', 'llm_turn', 'llm_webui']);
  for (const row of f.scores) {
    assert.equal(row.eventId, source);
    assert.equal(row.userId, uid);
    assert.equal(row.eventKind, 'support');
    assert.doesNotMatch(JSON.stringify(row), /原话|fake/);
  }
  assert.deepEqual(f.moods, []);
});

test('独立工具不能伪装成手动调整，关闭记忆、评分或模型评估后均无写入', async () => {
  for (const cfg of [
    { enabled: false },
    { memoryV2: { enabled: false } },
    { affection: { relationshipMode: 'quality', enabled: false } },
    { affection: { relationshipMode: 'quality', llmEvalEnabled: false } },
  ]) {
    const f = fixture();
    Object.assign(f.cfg.socialV2, cfg);
    const result = await f.post('affection-adjust', {
      target: uid, delta: 4, source: 'manual', eventKind: 'kindness', eventId: source, reason: '原话',
    });
    assert.equal(result.skipped, true);
    assert.deepEqual(f.scores, []);
  }
});

test('明确标记为玩笑但未请求加减分时，仍交给后端记下本轮免扣决定', async () => {
  const f = fixture();
  const result = await f.post('send-message', {
    messages: '这个梗我记得', affectionEvent: 'banter', affectionTarget: uid, affectionFriendlyBanter: true,
  });
  assert.equal(result.sent, 1);
  assert.equal(f.scores[0].delta, 0);
  assert.equal(f.scores[0].eventKind, 'banter');
  assert.equal(f.scores[0].eventId, source);
  assert.deepEqual(f.moods, []);
});

test('旧配置不要求事件类别，沿用之前的姓名归属、评分参数和手动评估响应', async () => {
  for (const mode of ['legacy', undefined]) {
    const f = fixture();
    f.cfg.socialV2.affection = mode ? { relationshipMode: mode } : {};
    await f.post('affection-adjust', { target: uid, delta: 1, reason: '保留说明', source: 'manual' });
    await f.post('send-message', { messages: '谢谢啦', affectionDelta: 2, affectionTarget: uid, affectionReason: '保留说明' });
    const manual = await f.post('eval');
    assert.equal(manual.evaluation.delta, 3);
    assert.equal(f.evals[0].relationshipMode, undefined);
    assert.deepEqual(f.scores.map(r => r.source), ['llm_tool', 'llm_turn', 'llm_webui']);
    assert.deepEqual(f.scores.map(r => r.delta), [1, 2, 3]);
    assert.equal(f.scores[0].reason, '保留说明');
    assert.equal(f.scores[1].reason, '保留说明');
    assert.ok(f.scores.every(row => !row.eventKind && !row.eventId));
  }
});

test('重评上限与去重有效期相同，计算期间来源消失也不写入', async () => {
  const f = fixture();
  const message = { id: 9, userId: uid, createdAt: 1000 };
  const read = now => qualityHistorySource(f.ctx.sqliteMemory, '23456', uid, message, now);
  assert.equal(read(999), '');
  assert.equal(read(1000 + RELATIONSHIP_REPLAY_MS - 1), source);
  assert.equal(read(1000 + RELATIONSHIP_REPLAY_MS), '');
  f.ctx.semanticAux.evaluateAffectionWithLlm = async () => {
    f.ctx.sqliteMemory.getRelationshipEventId = () => '';
    return { eventKind: 'kindness', delta: 3 };
  };
  assert.equal((await f.post('eval')).status, 409);
  assert.deepEqual(f.scores, []);
});

test('旧档、禁用、评估中切回旧模式及异常均不产生新分数或泄露原话', async () => {
  const f = fixture();
  f.cfg.socialV2.affection.llmEvalEnabled = false;
  assert.equal((await f.post('eval')).status, 409);
  f.cfg.socialV2.affection.llmEvalEnabled = true;
  assert.equal((await f.post('eval', { groupId: '98765' })).status, 400);
  assert.equal(f.evals.length, 0);
  f.ctx.semanticAux.evaluateAffectionWithLlm = async () => { throw Error('原话'); };
  const failure = await f.post('eval');
  assert.equal(failure.status, 502);
  assert.doesNotMatch(JSON.stringify(failure), /原话/);
  f.ctx.semanticAux.evaluateAffectionWithLlm = async () => {
    f.cfg.socialV2.affection.relationshipMode = 'legacy';
    return { eventKind: 'support', delta: 3 };
  };
  assert.equal((await f.post('eval')).status, 409);
  assert.deepEqual(f.scores, []);
});

test('后台评估按开关执行，不读插话，不因重复评分改变心情', async () => {
  for (const setting of ['off', 'one', 'many']) {
    const f = fixture();
    f.cfg.socialV2.affection.autoBackgroundEval = setting !== 'off';
    if (setting === 'many') f.st.modelSeenSeqs.add(2);
    f.snapshots.recordSentMessagesV2(key, ['收到啦']);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.evals.length, setting === 'one' ? 1 : 0);
    if (setting === 'one') {
      assert.deepEqual(f.evals[0].dialogueEvents.map(m => m.userId), [uid]);
      assert.equal(f.scores[0].eventId, source);
      assert.equal(f.scores[0].eventKind, 'support');
      assert.deepEqual(f.moods, []);
    }
  }
});

test('语义评估只标记本人最新发言，忽略模型额外返回的原话和编号', async () => {
  const prompts = [];
  const aux = createSemanticAuxClient({ antigravityChatFn: async ({ prompt }) => {
    prompts.push(prompt);
    return JSON.stringify({ eventKind: 'apology', delta: 1, eventId: 'fake', reason: '原话' });
  } });
  const evaluate = dialogueEvents => aux.evaluateAffectionWithLlm({ userId: uid, relationshipMode: 'quality', dialogueEvents });
  assert.equal((await evaluate([incoming(1, peer)])).delta, 0);
  const result = await evaluate([incoming(1, uid), incoming(2, uid), incoming(3, peer)]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /该成员过往发言.*\n\[★本次评估\]/);
  assert.doesNotMatch(prompts[0], /日常可微增|日常陪伴/);
  assert.equal(result.eventKind, 'apology');
  assert.doesNotMatch(JSON.stringify(result), /fake|原话/);
});

for (const profile of ['full', 'client_ls_slim']) {
  test('真实 MCP 注册和序列化只允许传类别，不能指定原事件 ID · ' + profile, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relationship-input-'));
    const env = { QQ_CAT_DATA_DIR: root, QQ_BRIDGE_SELF_KEY: '', QQ_BRIDGE_AGENT_TOKEN: '',
      QQ_MCP_PROFILE: profile, QQ_MCP_HOST: 'client-ls', QQ_MCP_CATEGORIES: '' };
    const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
    t.after(() => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(path.join(root, 'config.json'), { force: true });
      fs.rmdirSync(root);
    });
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(fixture().cfg));
    Object.assign(process.env, env);
    const schemas = new Map(), bodies = [];
    const register = McpServer.prototype.registerTool;
    t.mock.method(McpServer.prototype, 'registerTool', function (name, spec, handler) {
      schemas.set(name, spec.inputSchema);
      return register.call(this, name, spec, handler);
    });
    t.mock.method(http, 'request', (_, respond) => Object.assign(new EventEmitter(), {
      end(payload) {
        bodies.push(JSON.parse(payload.toString()));
        respond(Object.assign(Readable.from([Buffer.from('{"ok":true,"sent":1}')]), { statusCode: 200, complete: true }));
      },
    }));
    const { registeredTools } = await import('../src/mcp-onebot-safe.js?relationship=' + profile);
    for (const [name, field, values] of [
      ['qq_send_message', 'affectionEvent', { messages: '谢谢啦', affectionDelta: 2, affectionTarget: uid }],
      ['qq_adjust_affection', 'eventKind', { delta: 2, target: uid, reason: 'support' }],
    ]) {
      const schema = schemas.get(name);
      const params = { key, token: 'mock', ...values };
      const forged = schema.safeParse({ ...params, eventId: 'fake', [field]: 'support' });
      if (forged.success) {
        const denied = await registeredTools.get(name)(forged.data);
        assert.equal(denied.isError, true);
        assert.match(denied.content[0].text, /eventId/);
      }
      assert.equal(schema.safeParse({ ...params, [field]: 'unknown' }).success, false);
      assert.equal(schema.safeParse(params).success, true);
      const response = await registeredTools.get(name)(schema.parse({ ...params, [field]: 'support' }));
      assert.ok(!response.isError, response.content[0].text);
      assert.equal(bodies.at(-1)[field], 'support');
      assert.equal(bodies.at(-1).eventId, undefined);
    }
    assert.equal(bodies.length, 2);
  });
}
