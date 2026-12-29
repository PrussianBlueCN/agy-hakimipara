import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { image } from './flow-test-fixture.mjs';
import { generateCodexFirst } from '../src/studio-image.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { resolveStudioRequest } from '../src/flow-options.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { bindGeneratedArtifactToTask, clearGeneratedImageTasksForTest, verifyGeneratedImageResend } from '../src/generated-preview.js';
import { sniffWakePromptIntents, syncWakeImageTaskLease } from '../src/v2-hybrid-speedup.js';
import { ImageRateLimitError } from '../src/image-send-limits.js';

// No actual CLI, network, model or QQ sender. Exercise the real wake, task,
// request, member quota, binding, reservation rollback and delivery checks.
const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const requester = '10001';
const group = 'qq:group:20001';
const privateKey = 'qq:private:10001';

function receive(plain, display = plain) {
  const st = { unread: [], recentMessages: [] };
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    cfg: { socialV2: { memoryV2: { enabled: false } } }, seenMessageIds: new Set(),
    isOwnerQqSessionKey: () => false, getSocialV2State: () => st, saveSocialV2State() {},
    rememberSeenForwardIds: (_key, ids) => ids,
  });
  return appendSocialV2Message(privateKey, '用户', display, plain, false, false, '41', [], requester);
}

function select(msg) {
  return resolveStudioRequest({ requestMessageId: '41', fallback: true }, {
    provider: 'flow', kind: 'private', promptText: 'a cat', conversation: { unread: [msg] },
  });
}

test('长 QQ 描述里的限定词不会被截掉，否定词也不会和 GPT 分开识别', () => {
  for (const middle of ['只用 Flow', '不要用 GPT', '不要用 GPT' + '，'.repeat(196)]) {
    const plain = '画只猫，' + '雪'.repeat(210) + '，' + middle + (middle.length > 20 ? '' : '，' + '花'.repeat(230));
    const msg = receive(plain);
    assert.ok(msg.plain.length <= 200 && msg.tail.length <= 200);
    assert.equal(Object.keys(msg).includes('imageRequestPlain'), false);
    const r = select(msg);
    assert.equal(r.instruction, plain);
    assert.equal(r.directCodex, false);
    assert.equal(r.options.fallback, false);
    assert.throws(() => select(JSON.parse(JSON.stringify(msg))), { code: 'invalid_image_options' });
  }
});

test('完整指令可在正文中点名 GPT，长引用和超长消息不能改变引擎', () => {
  const body = '雪'.repeat(240) + '，用 GPT 画只猫，' + '花'.repeat(240);
  const msg = receive(body);
  assert.equal(select(msg).directCodex, true);
  assert.deepEqual(sniffWakePromptIntents({ unreadMessages: [msg] }).imageRequestIds, ['41']);
  const reply = select(receive('画只猫', body + ' 画只猫'));
  assert.equal(reply.instruction, '画只猫');
  assert.equal(reply.directCodex, false);
  assert.throws(() => select(receive('用 GPT 画猫，' + '雪'.repeat(3100) + '，不要 GPT')), { code: 'invalid_image_options' });
});

test('短句也能激活工作室，补发指令只授权交付', () => {
  for (const plain of ['画只猫', '只用 Flow 画只猫', '只用 Google Flow 给我画一只猫', '用 GPT 画只猫，不行就用 NB3',
    '只用 Flow，画只猫', '不用 GPT，画只猫', '只用Google Flow出图', '用 GPT 帮我把那张图改一下']) {
    const s = sniffWakePromptIntents({ unreadMessages: [{ plain, userId: requester, messageId: 41 }] });
    assert.equal(s.needsImageGen, true, plain);
    assert.deepEqual(s.imageRequestIds, ['41']);
    assert.deepEqual(s.imageGenUserIds, [requester]);
  }
  for (const plain of ['用Codex写脚本', '用GPT画的图怎么样', '帮我用 Codex 查下日志']) {
    const s = sniffWakePromptIntents({ unreadMessages: [{ plain, userId: requester, messageId: 41 }] });
    assert.equal(s.needsImageGen, false, plain);
  }
  for (const plain of ['补发图片', '补发刚才的图', '请补发刚才那张图', '帮我补发一下图片']) {
    const s = sniffWakePromptIntents({ unreadMessages: [{ plain, userId: requester, messageId: 42 }] });
    assert.equal(s.needsImageGen, false, plain);
    assert.equal(s.needsImageDelivery, true, plain);
    assert.deepEqual(s.imageDeliveryUserIds, [requester]);
  }
});

function mockBridge(t, {
  key = group, error = new ImageRateLimitError('分钟', 2, 30), ownerQQ = requester,
  provider = 'flow', plain = provider === 'flow' ? '只用 Flow 画只猫' : '画只猫',
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-delivery-')));
  const out = path.join(root, 'cat-workspace', 'codex-out');
  fs.mkdirSync(out, { recursive: true });
  t.after(() => { clearGeneratedImageTasksForTest(); fs.rmSync(root, { force: true, recursive: true }); });
  const request = { userId: requester, plain, messageId: '41', seq: 41, time: Date.now() };
  const st = { unread: [request], recentMessages: [request], lastUnreadSeq: 41 };
  const intentSniff = sniffWakePromptIntents({ unreadMessages: st.unread });
  const task = syncWakeImageTaskLease({ key, intentSniff });
  st._activeImageTask = { taskId: task.id, requesterUserIds: [...task.requesterSet],
    requestMessageIds: intentSniff.imageRequestIds, expiresAt: task.expiresAt };
  const calls = { generated: 0, attempts: 0, delivered: 0, studio: 0, group: 0 };
  let sentTaskId;
  const guard = {
    reserve() { calls.studio++; return { allowed: true, reservation: {} }; },
    rollback() { calls.studio--; },
  };
  const ctx = {
    ROOT: root, currentMode: 'reserved2', cfg: { ownerQQ, socialV2: { tools: {} } },
    modeAllowed: () => true, v2SessionAllowed: () => true, v2ToolEnabled: () => true,
    agentTokenOk: (k, token) => k === key && token === 'local-test',
    shouldBlockSilentReply: () => false, socialV2: { conversations: new Map([[key, st]]) },
    refImageStore: { imagegenGuard: guard, getStudioConfig: () => ({ provider }) },
    botPermissions: {
      evaluate({ action }) {
        assert.equal(action, 'sendImage');
        calls.group++;
        return { allowed: true, reservation: {} };
      },
      releaseImageQuota() { calls.group--; },
    },
    checkImageBudget() {}, log() {}, appendActivity() {},
    sendMessagesV2: () => assert.fail('补发不得配文'),
    async sendGeneratedImageV2(k, file, opts) {
      assert.equal(k, key);
      assert.equal(fs.readFileSync(file, 'base64'), image);
      calls.attempts++;
      if (!opts.resendAuth) {
        sentTaskId = opts.imageTaskId;
        bindGeneratedArtifactToTask(file, key, { taskId: opts.imageTaskId, requesterUserIds: opts.requesterUserIds });
        throw error;
      }
      assert.equal(opts.resendAuth.isOwner, false);
      assert.deepEqual(opts.resendAuth.requesterUserIds, [requester]);
      assert.equal(verifyGeneratedImageResend({ ...opts.resendAuth, key, file }).allowed, true);
      if (ctx.lostReceipt) throw failure('ETIMEDOUT');
      calls.delivered++;
      return { messageId: 'delivered' };
    },
  };
  const route = createSocialV2MediaRoutes(ctx, async (cfg, input) => {
    calls.generated++;
    assert.equal(cfg.provider, provider);
    if (provider === 'flow') assert.equal(input.fallback, false);
    assert.equal(input.flowFallback, undefined);
    const file = path.join(out, provider + '_gen_test.png');
    fs.writeFileSync(file, image, 'base64');
    return { outputPath: file, imageProvider: provider, engineLabel: provider };
  });
  async function call(action, body) {
    const results = [];
    await route({ method: 'POST', headers: { 'x-agent-token': 'local-test' } }, {}, {
      pathname: '/api/socialV2/' + action,
    }, { readBody: async () => ({ key, ...body }), sendJson: data => results.push(data) });
    assert.deepEqual(fs.readdirSync(out), [], '未清理临时文件');
    assert.equal(results.length, 1);
    return results[0];
  }
  const draw = () => call('codex-generate-image', { prompt: 'a cat', requestMessageId: '41', disableAutoRef: true });
  const resend = (msg = {}, fields = {}) => {
    st._activeImageTask = null;
    st.unread = [{ messageId: '42', userId: requester, plain: '补发图片', time: Date.now(), seq: 42, ...msg }];
    return call('send-generated-image', { imagePath: 'last-unsent', requestMessageId: '42', ...fields });
  };
  return { ctx, calls, draw, resend, st, get sentTaskId() { return sentTaskId; } };
}

for (const provider of ['flow', 'codex']) for (const key of [group, privateKey]) {
  test('明确未发出时只补发一次原图，同一聊天、不重画、不配文 · ' + provider + ' · ' + key, async t => {
    const f = mockBridge(t, { key, provider });
    const first = await f.draw();
    assert.equal(first.code, 'image_rate_limit');
    assert.match(first.error, /补发图片/);
    assert.equal(f.sentTaskId, f.st._activeImageTask.taskId);
    assert.equal(first.retryable, false);
    assert.deepEqual(f.calls, { generated: 1, attempts: 1, delivered: 0, group: 0, studio: 0 });
    const success = await f.resend({}, { caption: '不要发这句' });
    assert.equal(success.messageId, 'delivered', JSON.stringify(success));
    assert.equal((await f.resend()).ok, false);
    assert.deepEqual(f.calls, { generated: 1, attempts: 2, delivered: 1, group: key === group ? 1 : 0, studio: 1 });
  });
}

test('Codex 群聊补发只认原请求者和原会话，权限恢复后并发领取也只发一次', async t => {
  const f = mockBridge(t, { provider: 'codex', plain: '用 GPT 画只猫', ownerQQ: '10002',
    error: failure('offline', { _notSentOverWs: true }) });
  assert.equal((await f.draw()).code, 'delivery_not_sent');
  assert.equal((await f.resend({ userId: '10002' })).code, 'resend_requester_mismatch');
  const other = 'qq:group:20002';
  f.ctx.socialV2.conversations.set(other, f.st);
  f.ctx.agentTokenOk = (_, token) => token === 'local-test';
  assert.equal((await f.resend({}, { key: other })).code, 'resend_no_matching_task');
  f.ctx.shouldBlockSilentReply = () => true;
  assert.equal((await f.resend()).ok, false);
  f.ctx.shouldBlockSilentReply = () => false;
  const evaluate = f.ctx.botPermissions.evaluate;
  f.ctx.botPermissions.evaluate = () => ({ allowed: false, reason: '禁止图片' });
  assert.equal((await f.resend()).error, '禁止图片');
  f.ctx.botPermissions.evaluate = evaluate;
  const results = await Promise.all([f.resend(), f.resend()]);
  assert.equal(results.filter(r => r.messageId === 'delivered').length, 1);
  assert.equal(results.filter(r => r.code === 'resend_no_matching_image').length, 1);
  assert.deepEqual(f.calls, { generated: 1, attempts: 2, delivered: 1, group: 1, studio: 1 });
});

test('Codex 原请求撤回或从任务开始已过十分钟，补发不可取回原图', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const key of [group, privateKey]) {
    const f = mockBridge(t, { key, provider: 'codex' });
    assert.match((await f.draw()).error, /补发图片/);
    if (key === group) f.st.recentMessages[0].recalled = true;
    else now += 10 * 60_000;
    assert.equal((await f.resend({}, { _nowMs: now - 60_000 })).ok, false);
    assert.deepEqual(f.calls, { generated: 1, attempts: 1, delivered: 0, group: 0, studio: 0 });
  }
});

for (const code of ['moderation_blocked', 'account_flagged', 'generation_refused', 'verification_required', 'outcome_unknown', 'ETIMEDOUT', 'forbidden']) {
  test('Codex 不为审核、风控、权限或发送不明保留补发副本 · ' + code, async t => {
    const error = failure(code, code === 'ETIMEDOUT' ? {} : {
      retryable: false, _notSentOverWs: true, ...(code === 'forbidden' ? { status: 403 } : {}),
    });
    const f = mockBridge(t, { provider: 'codex', error });
    const first = await f.draw();
    assert.equal(first.code, code === 'ETIMEDOUT' ? 'outcome_unknown' : code);
    assert.equal(first.retryable, false);
    assert.doesNotMatch(first.error, /补发图片/);
    assert.equal((await f.resend()).code, 'resend_no_matching_image');
    assert.equal(f.calls.generated, 1);
    assert.equal(f.calls.attempts, 1);
  });
}

for (const [key, provider] of [['wechat:group:20001', 'codex'], [group, 'agy-cli']]) {
  test('补发范围未扩大至其他平台或其他引擎 · ' + provider + ' · ' + key, async t => {
    const f = mockBridge(t, { key, provider });
    const first = await f.draw();
    assert.equal(first.code, 'image_rate_limit');
    assert.doesNotMatch(first.error, /补发图片/);
    assert.equal(f.sentTaskId, undefined);
    assert.equal((await f.resend()).ok, false);
    assert.equal(f.calls.attempts, 1);
  });
}

test('不能越过原话、请求者和真实消息编号。群主也不能取走朋友的图', async t => {
  const f = mockBridge(t, { error: failure('offline', { _notSentOverWs: true }), ownerQQ: '10002' });
  assert.equal((await f.draw()).code, 'delivery_not_sent');
  for (const patch of [{ userId: '10002' }, { messageId: '43' }, { recalled: true }, { isSelf: true },
    { plain: '他刚才说过补发图片' }, { plain: '不要补发图片' }, { plain: '', text: '补发图片' }]) {
    assert.equal((await f.resend(patch, { resendOnly: true })).ok, false);
  }
  assert.equal((await f.resend({}, { atUserId: '10002' })).ok, false);
  assert.equal((await f.resend({}, { replyToMessageId: '41' })).ok, false);
  assert.equal((await f.resend({ plain: '请补发刚才那张图' })).messageId, 'delivered');
  assert.equal(f.calls.delivered, 1);
  assert.equal(f.calls.generated, 1);
});

test('较早的指令、补发租约中的其他人和已取消的要求不能领取原图', async t => {
  const f = mockBridge(t);
  await f.draw();
  assert.equal((await f.resend({ seq: 40 })).ok, false);
  assert.equal((await f.resend({ receivedAt: Date.now() - 60000 })).ok, false);
  f.ctx.activeTurnReadOnlyLeases = new Map([[group, { expiresAt: Date.now() + 5000,
    deliveryOnly: true, imageDeliveryUserIds: ['10002'] }]]);
  assert.equal((await f.resend()).code, 'resend_requester_mismatch');
  f.ctx.activeTurnReadOnlyLeases.clear();
  const late = f.resend();
  f.st.unread.push({ messageId: '43', userId: requester, seq: 43, plain: '不用补发了' });
  assert.equal((await late).ok, false);
  assert.equal((await f.resend({ messageId: '44', seq: 44 }, { requestMessageId: '44' })).messageId, 'delivered');
  assert.equal(f.calls.generated, 1);
});

test('原请求在发送失败之后撤回，不能再补发', async t => {
  const f = mockBridge(t);
  await f.draw();
  f.st.recentMessages = [{ ...f.st.recentMessages[0], recalled: true, plain: '[已撤回]' }];
  assert.equal((await f.resend()).ok, false);
  assert.equal(f.calls.attempts, 1);
  assert.equal(f.calls.generated, 1);
});

test('在 QQ 发送队列中撤回，真正投递前停止，不保留待补发副本', async t => {
  const f = mockBridge(t);
  f.ctx.sendGeneratedImageV2 = async (_k, _file, opts) => {
    f.st.recentMessages[0].recalled = true;
    opts.beforeImageSend();
    assert.fail('撤回后不应发送');
  };
  assert.equal((await f.draw()).code, 'image_request_recalled');
  assert.equal((await f.resend()).ok, false);
  assert.equal(f.calls.generated, 1);
  assert.equal(f.calls.studio, 0);
});

test('原图回执丢失时没有可供重发的副本', async t => {
  const f = mockBridge(t, { error: failure('ETIMEDOUT') });
  assert.equal((await f.draw()).code, 'outcome_unknown');
  assert.equal((await f.resend()).ok, false);
  assert.deepEqual(f.calls, { generated: 1, attempts: 1, delivered: 0, group: 1, studio: 1 });
});

test('补发回执丢失时不再保留或再次投递', async t => {
  const f = mockBridge(t);
  await f.draw();
  f.ctx.lostReceipt = true;
  assert.equal((await f.resend()).code, 'outcome_unknown');
  assert.equal((await f.resend({ messageId: '43' }, { requestMessageId: '43' })).ok, false);
  assert.deepEqual(f.calls, { generated: 1, attempts: 2, delivered: 0, group: 1, studio: 1 });
});

test('Codex 备用方案共享 135 秒预算，选项与认证相互隔离', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const target = { model: 'nb3', resolution: '2K', shape: '3:4 portrait', fallback: false };
  const input = { prompt: 'bird', shape: '1:1 square', flowFallback: target, referenceImages: [],
    outputDir: 'unused', agyConfig: {}, codexBin: 'example', fallback: false };
  const cli = async args => {
    assert.equal(args.shape, '1:1 square');
    for (const key of ['model', 'resolution', 'flowFallback', 'agyConfig']) assert.ok(!(key in args));
    now += 119000;
    throw failure('codex_unavailable');
  };
  const result = await generateCodexFirst(input, cli, async args => {
    assert.deepEqual([args.model, args.resolution, args.shape, args.timeoutMs], ['nb3', '2K', '3:4 portrait', 16000]);
    assert.equal(args.referenceImages, input.referenceImages);
    for (const key of ['codexBin', 'agyConfig', 'fallback', 'flowFallback']) assert.ok(!(key in args));
    return { model: args.model, resolution: args.resolution };
  });
  assert.deepEqual([result.imageProvider, result.fallbackUsed, result.elapsedMs], ['flow', true, 119000]);
  const never = () => assert.fail('不应调用 Flow');
  await assert.rejects(generateCodexFirst(input, async () => {
    now += 134001;
    throw failure('codex_unavailable');
  }, never), { code: 'codex_unavailable' });
  await assert.rejects(generateCodexFirst({ ...input, transparent: true }, cli, never), { code: 'codex_unavailable' });
  for (const code of ['account_flagged', 'generation_refused', 'codex_rate_limit', 'outcome_unknown', 'ETIMEDOUT']) {
    await assert.rejects(generateCodexFirst(input, async () => { throw failure(code); }, never), { code });
  }
});
