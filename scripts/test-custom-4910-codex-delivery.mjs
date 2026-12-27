import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { createBotPermissionsManager } from '../src/bot-permissions.js';
import { createImagegenGuard } from '../src/imagegen-guard.js';
import { startImageCaptionTurn, endImageCaptionTurn } from '../src/image-caption-policy.js';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { serializeModelData } from '../src/qq-model-view.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { image } from './flow-test-fixture.mjs';

const group = 'qq:group:20001';
const dm = 'qq:private:10001';
const prompt = '重绘一只湖边的小鸟';
const caption = '这只山雀正准备起飞。';
const token = 'fixture-session';

// Exercise the real studio and Codex adapter, including stdin, -i and PNG discovery.
// The placeholder binary has no code. No provider command or socket may run.
function fakeCli(t, root, failure) {
  const bin = path.join(root, 'mock-codex');
  fs.writeFileSync(bin, '');
  const calls = [], forbidden = [];
  const oldEnv = {};
  for (const [key, value] of Object.entries({
    CODEX_BIN: bin, CODEX_HOME: root, HAKIMI_FLOW_SOCKET: path.join(root, 'absent.sock'),
  })) {
    oldEnv[key] = process.env[key];
    process.env[key] = value;
  }
  const deny = name => () => {
    forbidden.push(name);
    throw new Error('Unexpected backend: ' + name);
  };
  const mocks = [
    t.mock.method(http, 'request', deny('Flow')),
    t.mock.method(globalThis, 'fetch', deny('fetch')),
    t.mock.method(childProcess, 'execFile', deny('AGY')),
    t.mock.method(childProcess, 'execFileSync', deny('external command')),
    t.mock.method(childProcess, 'spawn', (file, args, options) => {
      if (file !== bin) return deny('unexpected spawn')();
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      const refs = args.flatMap((arg, i) => arg === '-i' ? [fs.readFileSync(args[i + 1], 'base64')] : []);
      const call = { args, refs, cwd: options.cwd, text: '' };
      calls.push(call);
      child.stdin.on('data', chunk => { call.text += chunk.toString(); });
      child.stdin.once('end', () => {
        if (failure === 'launch') child.emit('error', new Error('mock-stderr'));
        else if (failure === 'moderation') child.stderr.end('content_policy_violation');
        else if (failure === 'quota') child.stderr.end('HTTP 429 mock-stderr');
        else if (failure === 'auth') child.stderr.end('not logged in mock-stderr');
        else if (failure === 'reference') child.stderr.end('please provide an image mock-stderr');
        else if (failure !== 'unknown') {
          const session = 'abcdef12-3456-7890';
          const dir = path.join(root, 'generated_images', session);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'result.png'), image, 'base64');
          child.stdout.end('session id: ' + session);
        }
        child.emit('close', failure === 'quota' ? 1 : 0);
      });
      return child;
    }),
  ];
  syncBuiltinESMExports();
  t.after(() => {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.deepEqual(forbidden, [], 'An explicit Codex request must never switch providers');
  });
  return calls;
}

function setup(t, { key = group, original = '请用 Codex 画只小鸟', failure = '' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-codex-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = fakeCli(t, root, failure);
  const studio = Object.freeze({ provider: 'flow' });
  const images = [], texts = [], fetches = [];
  const instruction = { userId: '10001', messageId: '42', plain: original };
  const other = { userId: '20002', messageId: '41', plain: '用 NB3 2K 画 16:9' };
  const state = key === group
    ? { unread: [instruction, { ...other, messageId: '43' }], recentMessages: [other] }
    : { unread: [], recentMessages: [instruction] };
  state.agentToken = token;
  const turn = startImageCaptionTurn(state, 'mock-turn');
  t.after(() => endImageCaptionTurn(turn));
  const cfg = { ownerQQ: '20002', socialV2: { tools: {} } };
  const guard = createImagegenGuard({
    getConfig: () => ({ groupMemberDailyLimit: 1, globalDailyLimit: 1 }),
    getRootCfg: () => cfg, nowFn: () => Date.UTC(2026, 8, 3),
  });
  const permissions = createBotPermissionsManager();
  permissions.updateConfig({ limits: { maxImagesPerTurn: 1 },
    groups: { '20001': { sendImage: failure !== 'imageDenied', sendText: failure !== 'textDenied' } } });
  const ctx = {
    ROOT: root, cfg, currentMode: 'reserved2', log() {}, appendActivity() {},
    socialV2: { conversations: new Map([[key, state]]) }, getSocialV2State: () => state,
    agentTokenOk: (k, auth) => k === key && auth === token,
    v2SessionAllowed: k => k === key, v2ToolEnabled: () => true, modeAllowed: () => true,
    shouldBlockSilentReply: () => false, botPermissions: permissions,
    refImageStore: { getStudioConfig: () => studio, imagegenGuard: guard },
    checkImageBudget() { if (failure === 'budget') throw new Error('发送过于频繁'); },
    findMessageMedia(k, id) { fetches.push([k, id]); return [{ id }]; },
    fetchMediaData: async () => [{ data: image, mimeType: 'image/png' }],
    async sendGeneratedImageV2(k, file, opts) {
      images.push({ k, file, opts, content: fs.readFileSync(file, 'base64') });
      if (failure === 'receipt') throw new Error('timeout');
      return { messageId: 'picture-receipt' };
    },
    async sendMessagesV2(k, lines) {
      texts.push({ k, lines });
      return lines;
    },
  };
  const route = createSocialV2MediaRoutes(ctx);
  async function agentApiLongPoll(pathname, options) {
    assert.equal(pathname, '/api/socialV2/codex-generate-image');
    const results = [];
    await route(options, {}, { pathname }, {
      readBody: async () => JSON.parse(options.body),
      sendJson: (payload, status = 200) => results.push({ ...payload, status }),
    });
    assert.equal(results.length, 1);
    return results[0];
  }
  let invoke;
  registerExtendedMediaTools({
    cfg, agentApiLongPoll, serializeModelData,
    server: { tool(name, description, schema, handler) {
      if (name !== 'qq_codex_generate_image') return;
      invoke = async (patch = {}) => {
        const args = z.object(schema).parse({
          key, token, prompt, caption, requestMessageId: 42, replyToMessageId: 42,
          disableAutoRef: true, fallback: true, ...patch,
        });
        const result = await handler(args);
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
    } },
  });
  const used = () => guard.getStats().globalUsedToday;
  const groupFull = () => !permissions.evaluate({ action: 'sendImage', sessionKey: group, groupId: '20001' }).allowed;
  return { state, calls, images, texts, fetches, invoke, used, groupFull };
}

function checkReceipt(result) {
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([result.status, result.provider, result.fallbackUsed, result.messageId],
    [200, 'codex', false, 'picture-receipt']);
  for (const field of ['model', 'resolution']) assert.equal(Object.hasOwn(result, field), false, field);
}

for (const [key, original, shape] of [
  [group, '请用 Codex 把参考图重绘成水彩，4:3', '4:3 landscape'],
  [dm, '请用 GPT 生图，一只山雀，9:16', '9:16 vertical'],
]) {
  test('Flow 工作室按原消息直用 Codex，保留画幅、参考图、配文和调用人 · ' + key, async t => {
    const f = setup(t, { key, original });
    const result = await f.invoke({ model: 'nb3', aspect: '1:1', referenceMessageIds: [41] });
    checkReceipt(result);
    assert.deepEqual([result.key, result.captionSent, result.referenceCount], [key, true, 1]);
    assert.deepEqual(f.fetches, [[key, '41']]);
    assert.equal(f.calls.length, 1);
    const [call] = f.calls;
    assert.equal(call.args[call.args.indexOf('-s') + 1], 'read-only');
    assert.deepEqual(call.refs, [image]);
    assert.ok(call.text.includes('Format/aspect: ' + shape));
    assert.ok(call.text.includes(prompt));
    assert.ok(!call.text.includes(caption));
    assert.equal(fs.existsSync(call.cwd), false);
    assert.equal(f.images.length, 1);
    const [sent] = f.images;
    assert.deepEqual([sent.k, sent.content, sent.opts.requesterUserIds, sent.opts.replyToMessageId],
      [key, image, ['10001'], '42']);
    assert.equal(fs.existsSync(sent.file), false);
    assert.deepEqual(f.texts, [{ k: key, lines: [caption] }]);
    assert.equal(f.used(), 1);
    assert.equal(f.groupFull(), key === group);
    const blocked = await f.invoke();
    assert.deepEqual([blocked.ok, blocked.status, f.calls.length], [false, 429, 1]);
    if (key === group) assert.equal(blocked.code, 'group_member_daily_limit');
  });
}

for (const model of ['codex', 'gpt', 'gpt-image']) {
  test('MCP 别名直达 Codex，不产生虚假的 Flow 回执 · ' + model, async t => {
    const f = setup(t, { original: '请用 ' + model + ' 画一只山雀' });
    checkReceipt(await f.invoke({ model, caption: '' }));
    assert.deepEqual([f.calls.length, f.images.length, f.texts.length], [1, 1, 0]);
  });
}

test('原消息没有点名 Codex，工具不能代替用户改用 Codex 或消耗配额', async t => {
  const f = setup(t, { original: '请画一只山雀' });
  const out = await f.invoke({ model: 'codex', referenceMessageIds: [41] });
  assert.deepEqual([out.ok, out.status, out.code, out.retryable], [false, 400, 'invalid_image_options', false]);
  assert.deepEqual([f.fetches.length, f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()],
    [0, 0, 0, 0, 0, false]);
});

test('群成员引用了其他人早先点名 Codex 的消息，不得据此切换引擎或消耗本轮额度', async t => {
  const f = setup(t, { original: '请画一只山雀' });
  f.state.unread = f.state.unread.slice(0, 1);
  f.state.recentMessages[0].plain = '用 Codex 画集体照';
  const result = await f.invoke({ requestMessageId: undefined, replyToMessageId: 41, model: 'codex' });
  assert.deepEqual([result.ok, result.status, result.retryable], [false, 400, false]);
  assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()], [0, 0, 0, 0, false]);
});

test('私聊有新请求，旧的 Codex 画图记录不能替当前请求选引擎', async t => {
  const f = setup(t, { key: dm, original: '请用 Codex 画一只山雀' });
  f.state.unread.push({ userId: '10001', messageId: '43', plain: '画一只小兔子' });
  const result = await f.invoke({ requestMessageId: 42, replyToMessageId: 43, model: 'codex' });
  assert.deepEqual([result.ok, result.status, result.retryable], [false, 400, false]);
  assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()], [0, 0, 0, 0, false]);
});

for (const expired of [false, true]) {
  test('群内新请求到达后，原请求仅在活动任务有效时保留 Codex 选择 · ' + (expired ? '已过期' : '有效'), async t => {
    const f = setup(t);
    const { state } = f;
    state.recentMessages.push(state.unread.shift());
    state._activeImageTask = {
      requesterUserIds: ['10001'], requestMessageIds: ['42'], expiresAt: Date.now() + (expired ? -1 : 60_000),
    };
    const result = await f.invoke({ model: 'codex', referenceMessageIds: [41] });
    if (expired) {
      assert.deepEqual([result.ok, result.status, result.retryable], [false, 400, false]);
      assert.deepEqual([f.fetches.length, f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()],
        [0, 0, 0, 0, 0, false]);
    } else {
      checkReceipt(result);
      assert.deepEqual(f.images[0].opts.requesterUserIds, ['10001']);
      assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()], [1, 1, 1, 1, true]);
    }
  });
}

for (const [failure, code, message] of [
  ['moderation', 'moderation_blocked', /审核/],
  ['quota', 'codex_rate_limit', /限流|额度|429/],
  ['unknown', 'outcome_unknown', /结果未确认/],
  ['auth', 'codex_auth_required', /登录/],
  ['reference', 'codex_reference', /参考图/],
  ['launch', 'codex_unavailable', /启动失败/],
]) {
  test('指定 Codex 生成失败不换引擎，释放原有两级额度 · ' + failure, async t => {
    const f = setup(t, { failure });
    const result = await f.invoke();
    assert.deepEqual([result.ok, result.code, result.retryable], [false, code, false]);
    assert.match(result.error, message);
    assert.doesNotMatch(result.error, /mock-stderr/);
    assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()], [1, 0, 0, 0, false]);
  });
}

test('指定 Codex 也受会话令牌、原消息、群图片权限和发送频率约束', async t => {
  for (const [failure, patch, status] of [
    ['token', { token: 'bad' }, 403], ['request', { requestMessageId: 91 }, 400],
    ['imageDenied', {}, 403], ['budget', {}, 429],
  ]) {
    await t.test(failure, async sub => {
      const f = setup(sub, { failure });
      const result = await f.invoke({ ...patch, referenceMessageIds: [41] });
      assert.deepEqual([result.ok, result.status], [false, status]);
      assert.deepEqual([f.fetches.length, f.calls.length, f.images.length, f.texts.length, f.used()], [0, 0, 0, 0, 0]);
      if (failure === 'budget') assert.equal(f.groupFull(), false);
    });
  }
});

for (const failure of ['receipt', 'textDenied']) {
  test('投递结果未知或无群文字权限时不补发配文，不退还额度 · ' + failure, async t => {
    const f = setup(t, { failure });
    const result = await f.invoke();
    if (failure === 'receipt') assert.deepEqual([result.ok, result.code, result.retryable], [false, 'outcome_unknown', false]);
    else checkReceipt(result);
    assert.ok(!result.captionSent);
    assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.used(), f.groupFull()], [1, 1, 0, 1, true]);
  });
}
