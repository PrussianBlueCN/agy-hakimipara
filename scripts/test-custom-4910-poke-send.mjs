import test from 'node:test';
import assert from 'node:assert/strict';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { QQ_POKE_TURN, clearQqPokeTurn, getQqPokeTurn, setQqPokeTurn } from '../src/bridge/qq-poke-turn.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { captureImageCaptionTurn, startImageCaptionTurn } from '../src/image-caption-policy.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { isSendToolName } from '../src/bridge/bootstrap-fs-and-lock.js';

const group = 'qq:group:20001', dm = 'qq:private:123456', wx = 'wechat:group:20001';
const yes = () => true, no = () => false, noop = () => {};
const peer = '123456';
const reply = '<cat-reply seq="1" poke="auto">在呢||怎么了</cat-reply>';

// Exercise the actual turn collector, XML parser, delivery decision and tool
// route. All transports and group lookups terminate in these local arrays.
function fixture(key = group) {
  const sid = 'test-session';
  const pokes = [], texts = [], effects = [], continuations = [];
  const st = {
    key, agentToken: 'test', unread: [{ seq: 1, messageId: '42', isSelf: false, userId: peer, text: '在吗' }],
    recentMessages: [], lastUnreadSeq: 1, sendTimes: [], wakeConfig: { infinite: true, mode: 'diving' },
  };
  const cfg = { socialV2: { enabled: true, fastPath: { enabled: true, streamFirstBubble: true },
    send: { burstEnabled: true, maxMessageChars: 500, fastReturnAfterFirst: false },
    sticker: { enabled: false }, kaomoji: { enabled: false }, wake: {} } };
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const shared = {
    canonicalV2Key: k => k, getSocialV2State: () => st, saveSocialV2State: noop,
    v2SessionAllowed: yes, v2ToolEnabled: yes, shouldBlockSilentReply: no, isOwnerChatSessionKey: no,
    botPermissions: { resetTurnCounters: noop, evaluate: ({ action }) => { effects.push(action); return { allowed: true }; } },
    sendToolSucceededSessions: new Set(), markReadCalledKeys: new Set(), ensureWakeableV2: noop,
    cancelReplyCheckV2: noop, scheduleReplyCheckV2: noop, isSleepingConfigV2: yes, preSleepWaitBlockedV2: no,
    requestedReadThroughSeqV2: () => 1, acknowledgeMessagesV2: () => { effects.push('read'); return 1; },
    log: noop, appendActivity: noop,
  };
  const state = { sessions: { [key]: sid } };
  const ctx = {
    ...shared, cfg, state, socialV2, currentMode: 'reserved2', agentTokenOk: (k, t) => k === key && t === 'test',
    modeAllowed: yes, captureSendGuard: () => noop,
    assertGroupMember: async () => { effects.push('member'); return ''; },
    computeGapsV2: () => [], recordSentMessagesV2: noop, findCjkSpaceWarning: noop, findSplitBoundaryWarning: noop,
    sendMessagesV2: async (_, messages) => { texts.push(...messages); return [...messages]; },
    sendStickerV2: async () => { effects.push('sticker'); return { ok: true }; },
    speakVoiceV2: async () => { effects.push('voice'); return { ok: true }; },
    getBotForKey: () => ({ peerId: key === wx ? 'whale-wechat-4x' : 'test',
      raw: async action => { pokes.push(action); return {}; }, request: async () => ({ data: [] }) }),
    whaleWechatAdapter: { enqueuePatAction: () => { pokes.push('wechat-pat'); return {}; } },
  };
  const route = createSocialV2WakeAndWaitRoutes(ctx);
  const core = createSocialV2CoreRoutes(ctx);
  const textTool = async (name, messages, fields = {}) => {
    const responses = [];
    await core({ method: 'POST', headers: { 'x-agent-token': 'test' } }, {}, { pathname: '/api/socialV2/' + name }, {
      readBody: async () => ({ key, messages, ...fields }),
      sendJson: (payload, status = 200) => responses.push({ ...payload, status }),
    });
    assert.equal(responses.length, 1);
    return responses[0];
  };
  const tool = async (fields = {}, token = 'test') => {
    const responses = [];
    await route({ method: 'POST', headers: { 'x-agent-token': token } }, {},
      { pathname: '/api/socialV2/send-poke' }, {
        readBody: async () => ({ key, targetUserId: peer, ...fields }),
        sendJson: (payload, status = 200) => responses.push({ ...payload, status }),
      });
    assert.equal(responses.length, 1);
    return responses[0];
  };
  let cleanup;
  const mux = createMuxAndNoticeRuntime({
    ...shared, getCfg: () => cfg, getSocial: () => social, getSocialV2: () => socialV2,
    getState: () => state, getApi: () => ({}), getIsAgyBackend: yes, getCurrentMode: () => 'reserved2',
    sessionRegistry: { registerCleanupHooks: hooks => { cleanup = hooks; } },
    isOwnerQqSessionKey: no, runtimeMetrics: createRuntimeMetrics(),
    pendingWakeKeys: new Set([key]), getSlangEntries: () => [], isCurrentSession: yes,
    hasKnownTokenFragment: no, disarmPendingWakeLease: noop, recordSentMessagesV2: noop, computeGapsV2: () => [],
    sendFastPokeV2: async (_, target) => { pokes.push(target); return { ok: true }; },
    webLookupFn: async () => { throw new Error('unexpected online request'); },
    deliverPrompt: async (_, __, options) => { continuations.push(options); return { ok: true }; },
    sendStickerV2: async () => { effects.push('sticker'); return { ok: true }; },
    speakVoiceV2: async () => { effects.push('voice'); return { ok: true }; }, autoVoiceRng: () => 0,
    sendMessagesV2: async (_, messages) => { texts.push(...messages); return [...messages]; },
    sendToQQ: async (_, msg) => { texts.push(msg); }, lastSendSucceeded: yes, onOwnerRawSleepTagV2: noop,
    reverse: new Map([[sid, key]]), collectors: new Map(), v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(), pendingSendToolCalls: new Map(), toolCallNames: new Map(), learnerSessions: new Set(),
    biliRuntime: { activeTurns: new Map() }, wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeTurnReadOnlyLeases: new Map(), hostLookupUsedKeys: new Set(), activeWaits: new Map(),
    markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop, isSendToolName,
    appendToolLog: noop, sanitizeToolArgs: x => x, shouldAuditKey: yes, readThroughSeqV2: () => 1,
    armPendingWakeLease: noop, clearAllPendingWakeLeases: noop, defaultWakeConfigV2: () => ({ infinite: true }),
    replayPendingWakeReasonsV2: noop, onOwnerProactiveTurnEndedV2: noop, isSilentMarker: no,
    isSocialEnabled: no, socialState: () => ({ phase: 'idle' }), isTimerWakeReason: no,
    resetThinkingGuardWakeConfig: noop, isInternalSummaryOutput: no, reportTurnFailure: noop,
  });
  const emit = (type, data, turn = 1) => mux.processMuxEnvelope({ payload: { type: 'session/event',
    sessionId: sid, event: { type, time: Date.now(), data: { turn, turnId: 't' + turn, ...data } } } });
  const bind = (kind, multi = false) => {
    setQqPokeTurn(st, { kind, multi, contexts: [{ userId: peer }] });
    return getQqPokeTurn(st);
  };
  const start = (marker, turn = 1) => emit('turn/start', { wakeTiming: { enqueuedAt: Date.now(), [QQ_POKE_TURN]: marker } }, turn);
  const finish = async (text, turn = 1) => {
    await emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } }, turn);
    await emit('turn/end', { reason: { kind: 'completed' } }, turn);
  };
  return { st, ctx, pokes, texts, effects, continuations, tool, textTool, emit, bind, start, finish,
    cleanup: () => cleanup.onCleanupSessionId(sid) };
}

for (const kind of ['reply', 'addressed']) {
  test('群拍禁止模型工具回拍，不查群员、不扣额度、不提前标已读，后续文字仍可发 · ' + kind, async () => {
    const f = fixture();
    await f.start(f.bind(kind, true));
    for (const targetUserId of ['auto', peer, '@群友']) {
      const blocked = await f.tool({ targetUserId, throughSeq: 1 });
      assert.equal(blocked.sent, false);
      assert.equal(blocked.retryable, false);
      assert.equal(blocked.turnCompleted, undefined);
    }
    assert.equal((await f.tool({}, 'wrong')).status, 403);
    assert.deepEqual(f.pokes, []);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.st.sendTimes, []);
    assert.equal(f.ctx.sendToolSucceededSessions.size, 0);
    await f.finish(reply);
    assert.deepEqual(f.pokes, []);
    assert.deepEqual(f.texts, kind === 'reply' ? ['在呢 怎么了'] : ['在呢', '怎么了']);
    assert.ok(!getQqPokeTurn(f.st));
    assert.equal((await f.tool()).ok, true);
    assert.equal(f.pokes.length, 1);
  });

  test('静默与独立拍一拍标签都不能触发回拍，照常结算已读 · ' + kind, async () => {
    for (const text of ['<cat-silent seq="1" poke="auto"/>', '<cat-poke seq="1" target="123456"/>',
      '<cat-silent seq="1" poke-user="123456"/>']) {
      const f = fixture();
      await f.start(f.bind(kind));
      await f.finish(text);
      assert.deepEqual(f.pokes, [], text);
      assert.deepEqual(f.texts, [], text);
      assert.equal(f.st.wakeConfig.confirmedBy, 'fast_tag_silent');
      assert.equal(f.effects.filter(x => x === 'read').length, 1);
    }
  });
}

test('纯拍回复先等完整正文再合成一个气泡，含回拍属性也保留文字', async () => {
  const f = fixture();
  await f.start(f.bind('reply'));
  await f.emit('assistant/text_delta', { fullText: '<cat-reply seq="1">在呢||' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.texts, []);
  await f.finish('<cat-reply seq="1" pokeUserId="123456">在呢||怎么啦？</cat-reply>');
  assert.deepEqual(f.texts, ['在呢 怎么啦？']);
  assert.deepEqual(f.pokes, []);
});

test('正常群聊、QQ 私聊及其他平台沿用自己的动作和文字路径', async () => {
  for (const key of [group, dm, wx]) {
    const f = fixture(key);
    await f.start(key === group ? null : f.bind('reply'));
    await f.finish(reply);
    assert.deepEqual(f.pokes, ['auto'], key);
    assert.deepEqual(f.texts, ['在呢', '怎么了'], key);
    assert.equal((await f.tool()).ok, true);
    assert.equal(f.pokes.length, 2);
    if (key === wx) assert.equal(f.pokes[1], 'wechat-pat');
  }
});

test('旧群拍回执不清除后到的上下文，取消或清理会话解除对应限制', async () => {
  const f = fixture();
  await f.start(f.bind('reply'));
  const newer = f.bind('addressed');
  await f.finish(reply);
  assert.equal(getQqPokeTurn(f.st), newer);
  assert.deepEqual(f.pokes, []);
  await f.start(newer, 2);
  assert.equal((await f.tool()).sent, false);
  f.cleanup();
  assert.ok(!getQqPokeTurn(f.st));
  assert.equal((await f.tool()).ok, true);
  clearQqPokeTurn(f.st, newer);
});

test('群员查询途中进入纯拍回合，也不能扣额度或回拍', async () => {
  const f = fixture();
  f.ctx.assertGroupMember = async () => { f.bind('reply'); return ''; };
  const reply = await f.tool();
  assert.equal(reply.sent, false);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.pokes, []);
  assert.deepEqual(f.st.sendTimes, []);
});

test('普通回合替代了旧群拍，晚到的旧回执不能触发回拍或吞掉新回合正文', async () => {
  const f = fixture();
  await f.start(f.bind('reply'));
  await f.start(null, 2);
  await f.finish('<cat-poke target="123456" seq="1"/>');
  assert.deepEqual(f.pokes, []);
  await f.finish('<cat-reply seq="1" poke="auto">新回合</cat-reply>', 2);
  assert.deepEqual(f.texts, ['新回合']);
  assert.deepEqual(f.pokes, ['auto']);
});

test('异步旧结束事件不解除当前群拍的工具限制，取消后不再生效', async () => {
  const f = fixture();
  await f.start(null, 1);
  const marker = f.bind('addressed');
  await f.start(marker, 2);
  await f.emit('turn/end', { reason: { kind: 'cancelled' } }, 1);
  assert.equal(getQqPokeTurn(f.st), marker);
  assert.equal((await f.tool()).sent, false);
  await f.emit('turn/end', { reason: { kind: 'cancelled' } }, 2);
  assert.ok(!getQqPokeTurn(f.st));
  assert.equal((await f.tool()).ok, true);
});

test('点名后的本地查历史续写保留群拍标记，不把拍者信息写到普通计时数据里', async () => {
  const f = fixture();
  const marker = f.bind('addressed');
  const timing = { [QQ_POKE_TURN]: marker };
  await f.emit('turn/start', { priority: 'direct', wakeTiming: { ...timing, enqueuedAt: Date.now() } });
  await f.finish('<lookup type="history" query="昨天"/>');
  assert.equal(f.continuations.length, 1);
  const continued = f.continuations[0].lookupContinuation.timing;
  assert.equal(continued[QQ_POKE_TURN], marker);
  assert.doesNotMatch(JSON.stringify(continued), /qqPokeTurn|contexts|123456/);
  await f.emit('turn/start', { priority: 'direct', wakeTiming: { ...continued } }, 2);
  assert.equal((await f.tool()).sent, false);
  await f.finish(reply, 2);
  assert.deepEqual(f.pokes, []);
  assert.deepEqual(f.texts, ['在呢', '怎么了']);
  assert.ok(!getQqPokeTurn(f.st));
});

test('纯拍仅一条文字，工具跳过不会标成发送成功；不自动转语音或追加表情', async () => {
  const f = fixture();
  f.ctx.cfg.socialV2.smartChime = { groupAutoVoiceProb: 1 };
  f.ctx.cfg.socialV2.voice = { tts: { enabled: true } };
  f.ctx.cfg.socialV2.sticker = { enabled: true, sendProbability: 1 };
  await f.start(f.bind('reply'));
  const name = 'mcp__onebot-safe__qq_send_poke';
  await f.emit('tool/call', { name, callId: 'one', arguments: { key: group } });
  const blocked = await f.tool();
  await f.emit('tool/result', { message: { role: 'tool', source: { callId: 'one' },
    content: [{ type: 'text', text: JSON.stringify(blocked) }] } });
  await f.finish('<cat-reply seq="1" sticker="cat" poke="back">收到</cat-reply>');
  assert.deepEqual(f.texts, ['收到']);
  assert.deepEqual(f.pokes, []);
  assert.ok(!f.effects.some(x => x === 'voice' || x === 'sticker'));
});

for (const name of ['send-message', 'send-burst']) {
  test('纯拍两种文字工具共用一个发送机会，末尾标签不再补一句 · ' + name, async () => {
    const f = fixture();
    f.ctx.cfg.socialV2.smartChime = { groupAutoVoiceProb: 1 };
    f.ctx.cfg.socialV2.voice = { tts: { enabled: true } };
    f.ctx.cfg.socialV2.sticker = { enabled: true, sendProbability: 1 };
    await f.start(f.bind('reply'));
    const first = await f.textTool(name, ['让我猜猜', '你在找我？'], { stickerId: 'cat' });
    assert.equal(first.sent, 1, JSON.stringify(first));
    const second = await f.textTool(name === 'send-message' ? 'send-burst' : 'send-message', ['再说一句']);
    assert.equal(second.sent, 0);
    assert.equal(second.skippedByPokeTurn, true);
    assert.equal(f.st.sendTimes.length, 1);
    await f.finish(reply);
    assert.deepEqual(f.texts, ['让我猜猜 你在找我？']);
    assert.deepEqual(f.pokes, []);
    assert.ok(!f.effects.some(x => x === 'voice' || x === 'sticker'));
    assert.equal((await f.textTool(name, ['下一轮恢复正常'])).sent, 1);
  });

  test('点名、私聊和微信的文字工具仍可分段和再发 · ' + name, async () => {
    for (const key of [group, dm, wx]) {
      const f = fixture(key);
      f.bind(key === group ? 'addressed' : 'reply');
      assert.equal((await f.textTool(name, ['先说', '再说'])).sent, 2);
      assert.equal((await f.textTool(name, ['补充'])).sent, 1);
      assert.deepEqual(f.texts, ['先说', '再说', '补充']);
    }
  });

  test('原有图片配文限制和普通敏感审核优先，拒绝不消耗纯拍发送机会 · ' + name, async () => {
    const f = fixture();
    f.bind('reply');
    assert.equal((await f.textTool(name, ['token=fakeCredential'])).status, 403);
    assert.equal((await f.textTool(name, ['你好', 'Wait! previous tool call'])).status, 403);
    assert.equal((await f.textTool(name, ['好的'])).sent, 1);
    startImageCaptionTurn(f.st, 1);
    assert.equal(captureImageCaptionTurn(f.st, 'test')(), true);
    assert.equal((await f.textTool(name, ['这句话不发'])).skippedByImageCaption, true);
    assert.deepEqual(f.texts, ['好的']);
  });

  test('确认未发送时退还额度并允许本轮改发 · ' + name, async () => {
    const f = fixture();
    f.bind('reply');
    const send = f.ctx.sendMessagesV2;
    f.ctx.sendMessagesV2 = async () => { throw Object.assign(new Error('mock'), { _notSentOverWs: true, sent: [] }); };
    assert.equal((await f.textTool(name, ['没发出去'])).ok, false);
    assert.equal(f.st.sendTimes.length, 0);
    f.ctx.sendMessagesV2 = send;
    assert.equal((await f.textTool(name, ['在的'])).sent, 1);
    assert.equal(f.st.sendTimes.length, 1);
    assert.deepEqual(f.texts, ['在的']);
  });

  test('保留禁连发和原条数限制，超长组合保留原有分段 · ' + name, async () => {
    const f = fixture();
    f.bind('reply');
    const send = f.ctx.cfg.socialV2.send;
    send.burstEnabled = false;
    assert.equal((await f.textTool(name, ['你好', '在吗'])).status, 403);
    send.burstEnabled = true;
    send.burstMaxMessages = 2;
    assert.equal((await f.textTool(name, ['你好', '在吗', '在的'])).status, 400);
    send.maxMessageChars = 3;
    assert.equal((await f.textTool(name, ['你好', '在吗'])).sent, 2);
    assert.deepEqual(f.texts, ['你好', '在吗']);
  });

  test('超时空回执或部分成功，纯拍本轮不重复发 · ' + name, async () => {
    for (const receipt of [{ sent: [] }, { sent: ['在的'], _notSentOverWs: true }]) {
      const f = fixture();
      await f.start(f.bind('reply'));
      const send = f.ctx.sendMessagesV2;
      f.ctx.sendMessagesV2 = async () => { throw Object.assign(new Error('mock'), receipt); };
      assert.equal((await f.textTool(name, ['在的'])).ok, false);
      f.ctx.sendMessagesV2 = send;
      assert.equal((await f.textTool(name, ['不要补发'])).skippedByPokeTurn, true);
      await f.finish(reply);
      assert.deepEqual(f.texts, []);
      assert.equal((await f.textTool(name, ['新回合'])).sent, 1);
    }
  });
}

test('纯拍两个文字工具并发时，仅先占用本轮的工具可发', async () => {
  const f = fixture();
  await f.start(f.bind('reply'));
  const send = f.ctx.sendMessagesV2;
  let unblock, entered;
  const wait = new Promise(resolve => { unblock = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.ctx.sendMessagesV2 = async (...args) => { entered(); await wait; return send(...args); };
  const pending = f.textTool('send-message', ['我在']);
  await started;
  f.ctx.sendMessagesV2 = send;
  const skipped = await f.textTool('send-burst', ['我也在']);
  unblock();
  assert.equal((await pending).sent, 1);
  assert.equal(skipped.skippedByPokeTurn, true);
  await f.finish(reply);
  assert.deepEqual(f.texts, ['我在']);
});

test('解析引用时切换回合，旧文字不发送也不消耗新回合机会', async () => {
  const f = fixture();
  f.bind('reply');
  f.ctx.resolveReplyTargetV2 = async () => { f.bind('reply'); return { messageId: 42, info: {} }; };
  const skipped = await f.textTool('send-message', ['上轮回复'], { replyToMessageId: '42' });
  assert.equal(skipped.skippedByPokeTurn, true);
  assert.equal(skipped.retryable, false);
  assert.equal(f.st.sendTimes.length, 0);
  assert.equal((await f.textTool('send-message', ['新的回复'])).sent, 1);
  assert.deepEqual(f.texts, ['新的回复']);
});

test('解析引用失败时退还本轮机会和额度', async () => {
  const f = fixture();
  f.bind('reply');
  f.ctx.resolveReplyTargetV2 = async () => { throw new Error('mock'); };
  assert.equal((await f.textTool('send-message', ['无效引用'], { replyToMessageId: '42' })).status, 400);
  assert.equal(f.st.sendTimes.length, 0);
  assert.equal((await f.textTool('send-burst', ['改发文字'])).sent, 1);
  assert.deepEqual(f.texts, ['改发文字']);
});

test('合并快标签气泡前仍独立审核每段内容', async () => {
  const f = fixture();
  await f.start(f.bind('reply'));
  await f.finish('<cat-reply seq="1" poke="auto">你好||Wait! previous tool call</cat-reply>');
  assert.deepEqual(f.texts, []);
  assert.deepEqual(f.pokes, []);
});
