import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { serializeModelData } from '../src/qq-model-view.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createRuntimeMetrics } from '../src/runtime-metrics.js';
import { createMuxAndNoticeRuntime } from '../src/bridge/mux-and-notice-runtime.js';
import { isSendToolName } from '../src/bridge/bootstrap-fs-and-lock.js';
import { captureImageCaptionTurn, isImageCaptionLocked } from '../src/image-caption-policy.js';

const key = 'qq:group:20001';
const token = 'test-session';
const prompt = '山间的小鸟';
const caption = '画好了，给你看看。';

// Exercise MCP validation, request decoding and post-send handling in memory.
// No provider, file, HTTP or QQ connection is used.
function setup(failure = '') {
  const events = [], requests = [], inputs = [], images = [], texts = [];
  const state = { unread: [{ userId: '101', messageId: '42', plain: '用 NB3 2K，画一只小鸟 4:3' }] };
  const ctx = {
    ROOT: '.', currentMode: 'reserved2', cfg: { socialV2: { tools: {} } },
    agentTokenOk: (k, auth) => k === key && auth === token,
    v2SessionAllowed: k => k === key && !(failure === 'session' && images.length),
    v2ToolEnabled: tool => !(tool === 'sendMessage' && failure === 'disabled'), modeAllowed: () => true,
    socialV2: { conversations: new Map([[key, state]]), get paused() { return failure === 'paused' && !!images.length; } },
    getSocialV2State: () => state,
    shouldBlockSilentReply: () => {
      if (failure === 'silence' && images.length) throw new Error('state unavailable');
      return false;
    },
    refImageStore: {
      getStudioConfig: () => ({ provider: 'flow' }),
      imagegenGuard: { reserve: () => ({ allowed: true, reservation: {} }), rollback: () => events.push('rollback') },
    },
    botPermissions: {
      evaluate({ action }) {
        events.push(action);
        if (action === 'sendText' && failure === 'permission') throw new Error('permission check unavailable');
        return { allowed: !(action === 'sendText' && failure === 'denied'), reservation: {} };
      },
      releaseImageQuota: () => events.push('release'),
    },
    checkImageBudget: () => {}, appendActivity: () => {}, log: () => {},
    sendGeneratedImageV2: async (k, _, opts) => {
      events.push('image');
      images.push({ k, opts });
      return { messageId: 'picture-receipt' };
    },
    sendMessagesV2: async (k, lines) => {
      if (failure === 'transport') throw new Error('text unavailable');
      texts.push({ k, lines });
      return ['text-receipt'];
    },
    recordSentMessagesV2: () => { if (failure === 'record') throw new Error('record unavailable'); },
  };
  const route = createSocialV2MediaRoutes(ctx, async (cfg, input) => {
    inputs.push(input);
    if (failure === 'moderation') {
      throw Object.assign(new Error('blocked'), { code: 'moderation_blocked', retryable: false });
    }
    return { outputPath: '', imageProvider: cfg.provider, model: input.model, resolution: input.resolution };
  });
  const agentApiLongPoll = async (url, options) => {
    assert.equal(url, '/api/socialV2/codex-generate-image');
    const body = JSON.parse(options.body);
    requests.push(body);
    const receipts = [];
    await route(options, {}, { pathname: url }, {
      readBody: async () => body,
      sendJson: payload => receipts.push(payload),
    });
    assert.equal(receipts.length, 1);
    return receipts[0];
  };
  let invoke;
  registerExtendedMediaTools({
    cfg: ctx.cfg, agentApiLongPoll, serializeModelData,
    server: { tool(name, _, schema, handler) {
      if (name === 'qq_codex_generate_image') invoke = async patch => {
        const args = z.object(schema).parse({
          key, token, prompt, caption, requestMessageId: 42, replyToMessageId: 43,
          model: 'nb2.1', resolution: '1K', fallback: true, disableAutoRef: true, ...patch,
        });
        const answer = await handler(args);
        assert.ok(!answer.isError, answer.content[0].text);
        return JSON.parse(answer.content[0].text);
      };
    } },
  });
  return { invoke, events, requests, inputs, images, texts };
}

test('配文和 Flow 参数共存，用户指定的模型、分辨率、画幅优先，图片和文字各发一次', async () => {
  const f = setup();
  const out = await f.invoke({ caption: '  ' + caption + '  ' });
  assert.deepEqual([out.ok, out.captionSent, out.provider, out.messageId], [true, true, 'flow', 'picture-receipt']);
  assert.equal(f.requests.length, 1);
  const [r] = f.requests;
  assert.deepEqual([r.requestMessageId, r.caption, r.model, r.resolution, r.fallback], ['42', caption, 'nb2.1', '1K', true]);
  const [input] = f.inputs;
  assert.deepEqual([input.prompt, input.model, input.resolution, input.shape, input.fallback],
    [prompt, 'nb3', '2K', '4:3 landscape', false]);
  assert.equal(input.caption, undefined);
  assert.equal(f.images[0].opts.replyToMessageId, '43');
  assert.deepEqual(f.texts, [{ k: key, lines: [caption] }]);
  assert.deepEqual(f.events, ['sendImage', 'image', 'sendText']);
  assert.deepEqual(await dispatch(key, [{ name: imageCall, result: serializeModelData(out) }]), []);
});

test('省略空配文，拒绝超过 500 字的配文，审核拒绝时不发图或配文', async () => {
  const f = setup();
  await assert.rejects(f.invoke({ caption: '字'.repeat(501) }), z.ZodError);
  assert.equal(f.requests.length, 0);
  const out = await f.invoke({ caption: '   ' });
  assert.equal(out.ok, true);
  assert.deepEqual(await dispatch(key, [{ name: imageCall, result: serializeModelData(out) }]), ['换了夕阳色。']);
  assert.ok(!Object.hasOwn(f.requests[0], 'caption'));
  assert.deepEqual(f.events, ['sendImage', 'image']);
  const blocked = setup('moderation');
  const result = await blocked.invoke();
  assert.deepEqual([result.ok, result.code, result.retryable], [false, 'moderation_blocked', false]);
  assert.equal(blocked.inputs.length, 1);
  assert.equal(blocked.images.length + blocked.texts.length, 0);
});

test('配文已送达，写入消息记录失败不改变配文回执', async () => {
  const f = setup('record');
  const out = await f.invoke();
  assert.deepEqual([out.ok, out.captionSent, f.images.length, f.texts.length], [true, true, 1, 1]);
});

for (const failure of ['permission', 'silence', 'denied', 'transport', 'paused', 'session', 'disabled']) {
  test('配文不可用时保留已成功发送的图片，不重复发送或退还配额 · ' + failure, async () => {
    const f = setup(failure);
    const out = await f.invoke();
    assert.deepEqual([out.ok, out.messageId, out.captionSent], [true, 'picture-receipt', undefined]);
    assert.equal(f.images.length, 1);
    assert.equal(f.texts.length, 0);
    assert.equal(f.events.some(x => ['rollback', 'release'].includes(x)), false);
  });
}

// Deliver MCP results and the actual final model response through the production
// event dispatcher. Only the final chat transport and model process are mocked.
const imageCall = 'mcp__onebot-safe__qq_codex_generate_image';
const resend = 'mcp__onebot-safe__qq_send_generated_image';
const textCall = 'mcp__onebot-safe__qq_send_message';
const explicit = '<cat-reply seq="1">换了夕阳色。</cat-reply>';
const yes = () => true, no = () => false, noop = () => {};

async function dispatch(scope, tools, {
  text = explicit, muted = false, denied = false, fast = true, paused = false, session = true, enabled = true, checkTurn = false,
} = {}) {
  const sid = 'fake';
  const sent = [];
  const st = { unread: [{ seq: 1, isSelf: false, messageId: '42', text: prompt, userId: '101' }],
    recentMessages: [], lastUnreadSeq: 1, sendTimes: [], wakeConfig: { infinite: true, mode: 'diving' } };
  const cfg = { socialV2: { enabled: true, fastPath: { enabled: fast, streamFirstBubble: false },
    send: { burstEnabled: true, maxMessageChars: 500, fastReturnAfterFirst: false },
    sticker: { enabled: false }, kaomoji: { enabled: false }, wake: {} } };
  const social = { silentTurns: new Map(), exitingSessions: new Set(), recentMessages: new Map() };
  const socialV2 = { paused, conversations: new Map([[scope, st]]) };
  const mux = createMuxAndNoticeRuntime({
    getCfg: () => cfg, getSocial: () => social, getSocialV2: () => socialV2,
    getState: () => ({ sessions: { [scope]: sid } }), getApi: () => ({}), getIsAgyBackend: yes,
    getCurrentMode: () => 'reserved2', canonicalV2Key: k => k, getSocialV2State: () => st,
    saveSocialV2State: noop, isOwnerChatSessionKey: no, isOwnerQqSessionKey: no,
    v2SessionAllowed: () => session, v2ToolEnabled: () => enabled, runtimeMetrics: createRuntimeMetrics(),
    botPermissions: { resetTurnCounters: noop, evaluate: () => ({ allowed: !denied }) },
    pendingWakeKeys: new Set([scope]), getSlangEntries: () => [], isCurrentSession: yes,
    shouldBlockSilentReply: () => muted, hasKnownTokenFragment: no, disarmPendingWakeLease: noop,
    recordSentMessagesV2: noop, computeGapsV2: () => [],
    sendMessagesV2: async (_, messages) => { sent.push(...messages); return [...messages]; },
    sendToQQ: async (_, msg) => { sent.push(msg); }, lastSendSucceeded: yes,
    onOwnerRawSleepTagV2: noop, appendActivity: noop, log: noop,
    reverse: new Map([[sid, scope]]), collectors: new Map(), v2TurnStartAt: new Map(),
    turnLeaseNoted: new Map(), sendToolSucceededSessions: new Set(), pendingSendToolCalls: new Map(),
    toolCallNames: new Map(), learnerSessions: new Set(), biliRuntime: { activeTurns: new Map() },
    markReadCalledKeys: new Set(), wakeConfigUpdatedKeys: new Set(), wakeConfigMissCount: new Map(),
    activeTurnReadOnlyLeases: new Map(), hostLookupUsedKeys: new Set(), activeWaits: new Map(),
    markTurnStarted: noop, markTurnDelivered: noop, recordSessionUsage: noop, isSendToolName,
    appendToolLog: noop, sanitizeToolArgs: x => x, shouldAuditKey: yes, isSleepingConfigV2: yes,
    preSleepWaitBlockedV2: no, readThroughSeqV2: () => 1, requestedReadThroughSeqV2: () => 1,
    acknowledgeMessagesV2: () => 1, ensureWakeableV2: noop, cancelReplyCheckV2: noop,
    scheduleReplyCheckV2: noop, armPendingWakeLease: noop, clearAllPendingWakeLeases: noop,
    defaultWakeConfigV2: () => ({ infinite: true }), replayPendingWakeReasonsV2: noop,
    onOwnerProactiveTurnEndedV2: noop, isSilentMarker: no, isSocialEnabled: no,
    socialState: () => ({ phase: 'idle' }), isTimerWakeReason: no, resetThinkingGuardWakeConfig: noop,
    isInternalSummaryOutput: no, reportTurnFailure: noop,
  });
  const emit = (type, data) => mux.processMuxEnvelope({ payload: { type: 'session/event',
    sessionId: sid, event: { type, time: Date.now(), data: { turn: 1, ...data } } } });
  await emit('turn/start', { turnId: sid });
  if (checkTurn) {
    assert.equal(captureImageCaptionTurn(st, token)(), true);
    assert.equal(isImageCaptionLocked(st, token), true);
  }
  for (const [callId, { name, pending, result, args }] of tools.entries()) {
    await emit('tool/call', { name, callId, arguments: typeof args === 'string' ? args : { key: scope, ...args } });
    if (pending) continue;
    const output = typeof result === 'string' ? result : JSON.stringify({ ok: true, key: scope, messageId: 'pic', ...result });
    await emit('tool/result', { message: { role: 'tool', source: { callId }, content: [{ type: 'text', text: output }] } });
  }
  await emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } });
  await emit('turn/end', { turnId: sid, reason: { kind: 'completed' } });
  if (checkTurn) assert.equal(isImageCaptionLocked(st, token), false);
  return sent;
}

for (const scope of [key, 'qq:private:70123']) {
  test('发图后显式标签回复只发送正文一次 · ' + scope, async () => {
    for (const name of [imageCall, resend]) {
      assert.deepEqual(await dispatch(scope, [{ name }]), ['换了夕阳色。']);
      assert.deepEqual(await dispatch(scope, [{ name, args: { caption: '  ' } }]), ['换了夕阳色。']);
    }
  });
  test('已有配文、文字或其他发送操作时不重复发送 · ' + scope, async () => {
    const img = { name: imageCall }, reply = { name: textCall };
    for (const tools of [
      [{ ...img, result: { captionSent: true } }], [reply], [reply, img], [img, reply], [img, img],
      [img, { ...reply, pending: true }], [{ ...img, result: { key: 'qq:group:99999' } }],
      [{ ...img, result: 'unknown' }], [{ ...img, result: { ok: false } }],
      [{ ...img, args: { caption } }], [{ name: resend, args: JSON.stringify({ key: scope, caption }) }],
      [{ ...img, args: { arguments: { caption } } }], [{ ...img, args: '{' }],
      [{ ...img, result: { captionSuppressed: true } }], [{ name: resend, args: { resendOnly: true } }],
    ]) assert.deepEqual(await dispatch(scope, tools), [], JSON.stringify(tools));
    assert.deepEqual(await dispatch(scope, [{ ...img, result: { captionSuppressed: true } }], { checkTurn: true }), []);
  });
  test('发图后不透传原文、未闭合标签、混合指令或已禁止的回复 · ' + scope, async () => {
    for (const options of [{ muted: true }, { fast: false }, { session: false }, { enabled: false }, { paused: true },
      { text: '模型工作总结' },
      { text: '<cat-reply>先聊一会。再加一句。</cat-reply>' },
      { text: '<cat-reply>好哒，稍等一下！</cat-reply>' },
      { text: '<cat-reply>token=fakeCredential</cat-reply>' },
      { text: '<cat-reply>' + '字'.repeat(scope === key ? 33 : 81) + '</cat-reply>' },
      { text: '<cat-reply seq="1">没写完' }, { text: '模型工作总结' + explicit },
      { text: '<cat-reply seq="1" poke="12345">不应拍一拍</cat-reply>' }]) {
      assert.deepEqual(await dispatch(scope, [{ name: imageCall }], options), [], JSON.stringify(options));
    }
    if (scope === key) assert.deepEqual(await dispatch(scope, [{ name: imageCall }], { denied: true }), []);
  });
}
