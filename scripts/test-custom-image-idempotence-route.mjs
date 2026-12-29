import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { bindGeneratedArtifactToTask, clearGeneratedImageTasksForTest } from '../src/generated-preview.js';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { serializeModelData } from '../src/qq-model-view.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createRuntimeDb } from '../src/runtime-db.js';
import { sniffWakePromptIntents, syncWakeImageTaskLease } from '../src/v2-hybrid-speedup.js';
import { image } from './flow-test-fixture.mjs';

const group = 'qq:group:22001', privateChat = 'qq:private:11001';
const firstUser = '11001', otherUser = '11002', original = '-514';
const failure = (code, more = {}) => Object.assign(new Error(code), { code, ...more });

// No HTTP listener, model, credentials or QQ connection. Use real incoming QQ
// records, wake leases, command selection, SQLite, route and resend handling.
function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'qq-replay-')));
  const out = path.join(root, 'cat-workspace', 'codex-out');
  fs.mkdirSync(out, { recursive: true });
  const calls = { generate: 0, attempt: 0, delivered: 0, studio: 0, group: 0 };
  const options = { provider: 'codex' };
  const cfg = { socialV2: { tools: {}, memoryV2: { enabled: false } } };
  const conversations = new Map();
  const reservations = [], seenMessageIds = new Set();
  const ctx = {
    ROOT: root, currentMode: 'reserved2', cfg, socialV2: { conversations },
    modeAllowed: () => true, v2SessionAllowed: () => true, v2ToolEnabled: () => true,
    agentTokenOk: (_, token) => token === 'test-only',
    resolveSessionPlatform: bare => ({ ok: true, platform: 'qq', key: 'qq:' + bare }),
    shouldBlockSilentReply: () => false,
    refImageStore: {
      getStudioConfig: () => ({ provider: options.provider }),
      imagegenGuard: {
        reserve({ callerUserId }) {
          reservations.push(callerUserId);
          calls.studio++;
          return { allowed: true, reservation: {} };
        },
        rollback() { calls.studio--; },
      },
    },
    botPermissions: {
      evaluate() {
        if (options.forbidden) return { allowed: false, reason: '禁止发图' };
        calls.group++;
        return { allowed: true, reservation: {} };
      },
      releaseImageQuota() { calls.group--; },
    },
    checkImageBudget() {}, log() {}, appendActivity() {},
    async fetchMediaData() {
      options.downloads = (options.downloads || 0) + 1;
      return options.noReference ? [] : [{ data: image, mimeType: 'image/png' }];
    },
    async sendGeneratedImageV2(key, file, opts) {
      opts.beforeImageSend?.();
      assert.equal(fs.readFileSync(file, 'base64'), image);
      calls.attempt++;
      if (opts.resendAuth) {
        await options.beforeResend?.();
      } else {
        bindGeneratedArtifactToTask(file, key, { taskId: opts.imageTaskId, requesterUserIds: opts.requesterUserIds });
      }
      if (options.sendError) throw options.sendError;
      return { messageId: 'receipt-' + (++calls.delivered) };
    },
  };

  async function generate({ provider }) {
    const n = ++calls.generate;
    if (n === 1) await options.beforeResult?.();
    if (options.generationError) throw options.generationError;
    const file = path.join(out, provider + '_gen_test_' + n + '.png');
    fs.writeFileSync(file, image, 'base64');
    return { outputPath: file, imageProvider: provider, engineLabel: provider, elapsedMs: 10, bytes: 68 };
  }

  let route;
  function restart() {
    ctx.runtimeDb?.close();
    clearGeneratedImageTasksForTest();
    seenMessageIds.clear();
    conversations.clear();
    ctx.runtimeDb = createRuntimeDb({ stateDir: root });
    route = createSocialV2MediaRoutes(ctx, generate);
  }
  restart();
  t.after(() => {
    ctx.runtimeDb.close();
    clearGeneratedImageTasksForTest();
    assert.equal(path.dirname(root), tmp);
    assert.match(path.basename(root), /^qq-replay-[a-zA-Z0-9]+$/);
    fs.rmSync(root, { force: true, recursive: true });
  });

  function wake(key, st) {
    const intentSniff = sniffWakePromptIntents({ unreadMessages: st.unread });
    const task = syncWakeImageTaskLease({ key, intentSniff });
    st._activeImageTask = task && { taskId: task.id, requesterUserIds: [...task.requesterSet],
      requestMessageIds: intentSniff.imageRequestIds, expiresAt: task.expiresAt };
    return st;
  }
  function receive(key = group, messageId = original, userId = firstUser, plain = '画一只小猫',
    { media = [], append = false } = {}) {
    const st = conversations.get(key) || { unread: [], recentMessages: [] };
    conversations.set(key, st);
    if (!append) st.unread = [];
    const { appendSocialV2Message } = createWakePromptAndScheduler({
      cfg, seenMessageIds, isOwnerQqSessionKey: () => false,
      getSocialV2State: () => st, saveSocialV2State() {}, rememberSeenForwardIds: (_, ids) => ids,
    });
    assert.ok(appendSocialV2Message(key, '测试', plain, plain, false, false, messageId, media, userId));
    return wake(key, st);
  }
  async function call(action, body, token) {
    const responses = [];
    const handled = await route({ method: 'POST', headers: { 'x-agent-token': token } }, {},
      { pathname: '/api/socialV2/' + action }, { readBody: async () => body, sendJson: data => responses.push(data) });
    assert.equal(handled, true);
    assert.equal(responses.length, 1);
    return responses[0];
  }
  const draw = (body = {}, token = 'test-only') => call('codex-generate-image',
    { key: group, prompt: 'watercolour cat', requestMessageId: original, disableAutoRef: true, ...body }, token);
  const resend = id => call('send-generated-image',
    { key: group, imagePath: 'last-unsent', requestMessageId: id }, 'test-only');
  return { calls, options, receive, wake, draw, resend, restart, reservations, call, close: () => ctx.runtimeDb.close() };
}

function duplicate(result, expected) {
  assert.equal(result.duplicate, true, JSON.stringify(result));
  assert.equal(result.requestStatus ?? result.status, expected);
  assert.equal(result.retryable, false);
  assert.equal(result.ok, expected === 'delivered');
}

for (const provider of ['codex', 'flow']) {
  test(provider + ' 同一原消息重复调用、换提示词、换引擎或换租约都只收一次配额', async t => {
    const f = fixture(t);
    f.options.provider = provider;
    const st = f.receive();
    assert.deepEqual(st._activeImageTask.requestMessageIds, [original]);
    assert.equal((await f.draw()).messageId, 'receipt-1');
    const replay = await f.draw({ key: 'group:22001', requestMessageId: Number(original),
      prompt: 'changed by tool', userId: otherUser, taskId: 'untrusted', _nowMs: 1 });
    assert.equal(f.calls.generate, 1);
    duplicate(replay, 'delivered');
    duplicate(await f.draw({ requestMessageId: undefined }), 'delivered');
    f.options.provider = provider === 'flow' ? 'codex' : 'flow';
    const oldTask = st._activeImageTask.taskId;
    const expiry = st._activeImageTask.expiresAt;
    f.wake(group, st);
    assert.equal(st._activeImageTask.taskId, oldTask);
    assert.equal(st._activeImageTask.expiresAt, expiry);
    duplicate(await f.draw(), 'delivered');
    t.mock.method(Date, 'now', () => expiry + 1);
    f.wake(group, st);
    assert.notEqual(st._activeImageTask.taskId, oldTask);
    duplicate(await f.draw(), 'delivered');
    assert.deepEqual(f.reservations, [firstUser]);
    assert.deepEqual(f.calls, { generate: 1, attempt: 1, delivered: 1, studio: 1, group: 1 });
  });

  test(provider + ' 同人补充画幅的消息即使被识别为候选请求，也不能单独再画一次', async t => {
    const f = fixture(t);
    f.options.provider = provider;
    f.receive();
    const st = f.receive(group, '529', firstUser, '画幅 16:9', { append: true });
    assert.deepEqual(st._activeImageTask.requestMessageIds, [original, '529']);
    assert.equal((await f.draw()).messageId, 'receipt-1');
    const note = await f.draw({ requestMessageId: '529' });
    assert.ok(note.duplicate || note.ok === false);
    assert.deepEqual(f.calls, { generate: 1, attempt: 1, delivered: 1, studio: 1, group: 1 });
  });
}

async function whilePending(options, hook, begin, inspect) {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  options[hook] = () => { started.resolve(); return pending.promise; };
  const first = begin();
  await Promise.race([started.promise, first.then(r => assert.fail(JSON.stringify(r)))]);
  try {
    await inspect();
  } finally {
    pending.resolve();
    await first;
  }
}

test('并发调用只启动一个引擎，生成期间返回进度，结束后只查结果', async t => {
  const f = fixture(t);
  f.receive();
  await whilePending(f.options, 'beforeResult', f.draw, async () => {
    const replies = await Promise.all([f.draw(), f.draw({ requestMessageId: undefined })]);
    for (const r of replies) duplicate(r, 'processing');
    assert.deepEqual(f.calls, { generate: 1, attempt: 0, delivered: 0, studio: 1, group: 1 });
  });
  duplicate(await f.draw(), 'delivered');
  assert.deepEqual(f.calls, { generate: 1, attempt: 1, delivered: 1, studio: 1, group: 1 });
});

test('引擎尚未返回时重启，未完成的记录视为结果不明，不会再次排队', async t => {
  const f = fixture(t);
  f.receive();
  await whilePending(f.options, 'beforeResult', f.draw, async () => {
    f.restart();
    f.receive();
    duplicate(await f.draw(), 'outcome_unknown');
    f.options.generationError = failure('outcome_unknown', { retryable: false });
  });
  duplicate(await f.draw(), 'outcome_unknown');
  assert.equal(f.calls.generate, 1);
  assert.equal(f.calls.attempt, 0);
});

test('工具使用数字 ID 或省略唯一请求 ID 时都能看到原任务状态，不再生成', async t => {
  const f = fixture(t);
  f.receive();
  let invoke;
  registerExtendedMediaTools({
    cfg: { socialV2: { tools: {} } }, serializeModelData,
    async agentApiLongPoll(url, init) {
      assert.equal(url, '/api/socialV2/codex-generate-image');
      const response = await f.call('codex-generate-image', JSON.parse(init.body), init.headers['x-agent-token']);
      if (response.ok === false) throw new Error(response.error);
      return response;
    },
    server: { tool(name, _, schema, handler) {
      if (name !== 'qq_codex_generate_image') return;
      invoke = id => handler(z.object(schema).parse({ key: group, token: 'test-only',
        prompt: 'watercolour cat', disableAutoRef: true, requestMessageId: id }));
    } },
  });
  const first = await invoke(Number(original));
  assert.ok(!first.isError, first.content[0].text);
  const repeated = await invoke();
  assert.ok(!repeated.isError, repeated.content[0].text);
  duplicate(JSON.parse(repeated.content[0].text), 'delivered');
  assert.equal(f.calls.generate, 1);
  assert.equal(f.calls.delivered, 1);
});

test('运行库不可用时保守停止，不回退到另一个空账本', async t => {
  const f = fixture(t);
  f.receive();
  f.close();
  const r = await f.draw();
  assert.equal(r.code, 'image_ledger_unavailable');
  assert.equal(r.retryable, false);
  assert.deepEqual(f.calls, { generate: 0, attempt: 0, delivered: 0, studio: 0, group: 0 });
});

test('同一人另发同样内容可以重画，同号跨群、私聊和不同发起人相互独立', async t => {
  const f = fixture(t);
  for (const [key, requestMessageId, sender] of [
    [group, original, firstUser], [group, '515', firstUser],
    ['qq:group:22002', original, firstUser], [privateChat, original, firstUser],
    [group, original, otherUser],
  ]) {
    if (sender === otherUser) f.restart(); // reset the raw OneBot transport's separate seen-ID set
    f.receive(key, requestMessageId, sender);
    const r = await f.draw({ key, requestMessageId });
    assert.ok(r.messageId, JSON.stringify(r));
    duplicate(await f.draw({ key, requestMessageId }), 'delivered');
  }
  assert.deepEqual(f.reservations, [firstUser, firstUser, firstUser, firstUser, otherUser]);
  assert.deepEqual(f.calls, { generate: 5, attempt: 5, delivered: 5, studio: 5, group: 4 });
});

test('同条图文请求在提交前读图失败不占用原请求，成功后重复调用不重新读图', async t => {
  const f = fixture(t);
  f.receive(group, original, firstUser, '把这张图改成水彩风格', { media: [{ kind: 'image', file: 'ref.png' }] });
  f.options.noReference = true;
  const body = { referenceMessageIds: [original] };
  assert.equal((await f.draw(body)).code, 'image_reference_unavailable');
  assert.equal(f.calls.generate, 0);
  f.options.noReference = false;
  assert.equal((await f.draw(body)).referenceCount, 1);
  duplicate(await f.draw(body), 'delivered');
  assert.equal(f.options.downloads, 2);
  assert.deepEqual(f.calls, { generate: 1, attempt: 1, delivered: 1, studio: 1, group: 1 });
});

test('同一轮同人两条相同指令按原消息分别画，缺少 ID 时不能猜', async t => {
  const f = fixture(t);
  f.receive();
  const st = f.receive(group, '522', firstUser, '画一只小猫', { append: true });
  assert.deepEqual(st._activeImageTask.requestMessageIds, [original, '522']);
  assert.equal((await f.draw({ requestMessageId: undefined })).ok, false);
  assert.equal(f.calls.generate, 0);
  assert.equal((await f.draw()).messageId, 'receipt-1');
  assert.equal((await f.draw({ requestMessageId: '522' })).messageId, 'receipt-2');
  duplicate(await f.draw(), 'delivered');
  duplicate(await f.draw({ requestMessageId: '522' }), 'delivered');
  assert.deepEqual(f.calls, { generate: 2, attempt: 2, delivered: 2, studio: 2, group: 2 });
});

test('新消息只补充画幅不能再画，明确要求重画时即使引用原指令也能画', async t => {
  const f = fixture(t);
  f.receive();
  assert.equal((await f.draw()).messageId, 'receipt-1');
  f.receive(group, '524', firstUser, '画幅 16:9');
  const note = await f.draw({ requestMessageId: '524' });
  assert.ok(note.duplicate || note.ok === false);
  f.receive(group, '525', firstUser, '重画一次，画幅16:9');
  const drawAgain = { requestMessageId: '525', replyToMessageId: original };
  assert.equal((await f.draw(drawAgain)).messageId, 'receipt-2');
  duplicate(await f.draw(drawAgain), 'delivered');
  assert.deepEqual(f.calls, { generate: 2, attempt: 2, delivered: 2, studio: 2, group: 2 });
});

for (const sameBatch of [true, false]) {
  test('原图未送达后重唤醒仍能补发一次 · ' + (sameBatch ? '原请求连同画幅' : '仅余画幅'), async t => {
    const f = fixture(t);
    f.receive();
    const st = f.receive(group, '529', firstUser, '画幅 16:9', { append: true });
    f.options.sendError = failure('offline', { _notSentOverWs: true });
    assert.equal((await f.draw()).code, 'delivery_not_sent');
    f.options.sendError = null;
    if (!sameBatch) st.unread = st.unread.slice(-1);
    f.wake(group, st);
    const note = await f.draw({ requestMessageId: sameBatch ? original : '529' });
    assert.ok(note.duplicate || note.ok === false);
    f.receive(group, '530', firstUser, '补发图片');
    const sent = await f.resend('530');
    assert.equal(sent.messageId, 'receipt-1', JSON.stringify(sent));
    assert.deepEqual(f.calls, { generate: 1, attempt: 2, delivered: 1, studio: 1, group: 1 });
  });
}

for (const [name, kind, error, status, attempts] of [
  ['生成结果不明', 'generationError', failure('outcome_unknown', { retryable: false }), 'outcome_unknown', 0],
  ['投递回执丢失', 'sendError', failure('ETIMEDOUT'), 'outcome_unknown', 1],
  ['明确审核拦截', 'generationError', failure('moderation_blocked', { retryable: false }), 'stopped', 0],
]) {
  test(name + '时同一原消息重启后仍然不得重投', async t => {
    const f = fixture(t);
    f.receive();
    f.options[kind] = error;
    const first = await f.draw();
    assert.equal(first.ok, false);
    assert.equal(first.retryable, false);
    f.options[kind] = null;
    f.restart();
    f.receive();
    const r = await f.draw();
    assert.equal(f.calls.generate, 1);
    duplicate(r, status);
    assert.equal(f.calls.attempt, attempts);
    assert.equal(f.calls.delivered, 0);
    f.receive(group, '516', firstUser, '补发图片');
    assert.equal((await f.resend('516')).ok, false);
    assert.equal(f.calls.attempt, attempts);
  });
}

test('未送达的原图在重复请求后仍能由本人补发一次，且不会重新生成', async t => {
  const f = fixture(t);
  const st = f.receive();
  f.options.sendError = failure('offline', { _notSentOverWs: true });
  assert.equal((await f.draw()).code, 'delivery_not_sent');
  f.options.sendError = null;
  duplicate(await f.draw(), 'not_sent');
  f.wake(group, st);
  duplicate(await f.draw(), 'not_sent');
  f.receive(group, '517', otherUser, '补发图片');
  assert.equal((await f.resend('517')).ok, false);
  f.receive(group, '518', firstUser, '补发图片');
  assert.equal((await f.draw({ requestMessageId: '518' })).ok, false);
  assert.equal(f.calls.generate, 1);
  const sent = await f.resend('518');
  assert.equal(sent.messageId, 'receipt-1', JSON.stringify(sent));
  assert.equal((await f.resend('518')).ok, false);
  f.restart();
  f.receive();
  duplicate(await f.draw(), 'delivered');
  assert.deepEqual(f.calls, { generate: 1, attempt: 2, delivered: 1, studio: 1, group: 1 });
});

for (const interrupted of [true, false]) {
  test('补发后不再建议补发或重新生成 · ' + (interrupted ? '等待回执时重启' : '回执丢失后重启'), async t => {
    const f = fixture(t);
    f.receive();
    f.options.sendError = failure('offline', { _notSentOverWs: true });
    assert.equal((await f.draw()).code, 'delivery_not_sent');
    f.receive(group, '523', firstUser, '补发图片');
    f.options.sendError = failure('ETIMEDOUT');
    if (interrupted) {
      await whilePending(f.options, 'beforeResend', () => f.resend('523'), async () => {
        f.restart();
        f.receive();
        duplicate(await f.draw(), 'outcome_unknown');
      });
    } else {
      assert.equal((await f.resend('523')).code, 'outcome_unknown');
      f.restart();
      f.receive();
    }
    f.options.sendError = null;
    duplicate(await f.draw(), 'outcome_unknown');
    assert.equal(f.calls.generate, 1);
    assert.equal(f.calls.attempt, 2);
  });
}

test('同一请求人另发了新的生图指令，不得把旧的未发送副本当作本次作品', async t => {
  const f = fixture(t);
  f.receive();
  f.options.sendError = failure('offline', { _notSentOverWs: true });
  assert.equal((await f.draw()).code, 'delivery_not_sent');
  f.options.sendError = null;
  f.receive(group, '519');
  assert.equal((await f.draw({ requestMessageId: '519' })).messageId, 'receipt-1');
  f.receive(group, '520', firstUser, '补发图片');
  assert.equal((await f.resend('520')).ok, false);
  assert.deepEqual(f.calls, { generate: 2, attempt: 2, delivered: 1, studio: 1, group: 1 });
});

test('同轮两位群友各画一张，再次唤醒时保留各自的送达状态，只有本人能取回未发出的图', async t => {
  const f = fixture(t);
  f.receive();
  const st = f.receive(group, '533', otherUser, '请画只小猫', { append: true });
  f.options.sendError = failure('offline', { _notSentOverWs: true });
  assert.equal((await f.draw()).code, 'delivery_not_sent');
  f.options.sendError = null;
  assert.equal((await f.draw({ requestMessageId: '533' })).messageId, 'receipt-1');
  f.wake(group, st);
  duplicate(await f.draw(), 'not_sent');
  duplicate(await f.draw({ requestMessageId: '533' }), 'delivered');
  f.receive(group, '534', otherUser, '补发图片');
  assert.equal((await f.resend('534')).ok, false);
  f.receive(group, '535', firstUser, '补发图片');
  const sent = await f.resend('535');
  assert.equal(sent.messageId, 'receipt-2', JSON.stringify(sent));
  assert.deepEqual(f.calls, { generate: 2, attempt: 3, delivered: 2, studio: 2, group: 2 });
});

test('伪造 ID、无效令牌或配额拒绝不占用原请求，撤回后不泄露已送达状态', async t => {
  const f = fixture(t);
  const st = f.receive();
  assert.equal((await f.draw({ requestMessageId: '999' })).ok, false);
  assert.equal((await f.draw({}, 'invalid')).ok, false);
  f.options.forbidden = true;
  assert.equal((await f.draw()).ok, false);
  f.options.forbidden = false;
  assert.equal(f.calls.generate, 0);
  assert.equal((await f.draw()).messageId, 'receipt-1');
  assert.equal((await f.draw({}, 'invalid')).duplicate, undefined);
  st.unread[0].recalled = true;
  const rejected = await f.draw();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.duplicate, undefined);
  assert.deepEqual(f.calls, { generate: 1, attempt: 1, delivered: 1, studio: 1, group: 1 });
});

test('私聊消息发送人和会话对象矛盾时，即使已无租约也拒绝生成', async t => {
  const f = fixture(t);
  const st = f.receive(privateChat, original, otherUser);
  st._activeImageTask = null;
  assert.equal((await f.draw({ key: privateChat })).ok, false);
  assert.equal(f.calls.generate, 0);
});

test('没有活动任务和未读消息时，不能拿较早的普通画图记录新建 Flow 任务', async t => {
  const f = fixture(t);
  f.options.provider = 'flow';
  f.receive();
  const st = f.receive(group, '531', firstUser, '今天是周几啊');
  st.unread = [];
  st._activeImageTask = null;
  assert.equal((await f.draw()).ok, false);
  assert.equal(f.calls.generate, 0);
});

test('同一原消息在待处理和历史中的身份或序号冲突，不能选取任一份生成', async t => {
  const f = fixture(t);
  const st = f.receive();
  for (const conflict of [{ userId: otherUser }, { seq: 902 }]) {
    st.recentMessages = [{ ...st.unread[0], ...conflict }];
    assert.equal((await f.draw()).ok, false);
  }
  assert.deepEqual(f.calls, { generate: 0, attempt: 0, delivered: 0, studio: 0, group: 0 });
});
