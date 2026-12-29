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

// Drive both real adapters without a provider process, actual socket or QQ connection.
function fakeBackends(t, root, failure, flowResponse, trace, beforeResult) {
  const bin = path.join(root, 'mock-codex');
  fs.writeFileSync(bin, '');
  const calls = [], flowCalls = [], forbidden = [];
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
  const mockFlow = (options, respond) => {
    if (!flowResponse || options.socketPath !== process.env.HAKIMI_FLOW_SOCKET ||
        options.method !== 'POST' || options.path !== '/image/v2') return deny('Flow')();
    const req = new EventEmitter();
    req.end = body => {
      trace.push('flow');
      flowCalls.push(JSON.parse(body));
      beforeResult('flow');
      if (flowResponse === 'offline') {
        req.emit('error', Object.assign(new Error('missing socket'), { code: 'ENOENT' }));
        return;
      }
      const socket = new EventEmitter();
      req.emit('socket', socket);
      socket.emit('connect');
      const response = Object.assign(new PassThrough(), { headers: {}, statusCode: flowResponse.ok ? 200 : 409 });
      respond(response);
      response.end(JSON.stringify(flowResponse));
    };
    return req;
  };
  const mocks = [
    t.mock.method(http, 'request', mockFlow),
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
      trace.push('codex');
      calls.push(call);
      child.stdin.on('data', chunk => { call.text += chunk.toString(); });
      child.stdin.once('end', () => {
        beforeResult('codex');
        if (failure !== 'launch') child.emit('spawn');
        if (failure === 'launch' || failure === 'after-spawn') child.emit('error', new Error('mock-stderr'));
        else if (failure === 'moderation') child.stderr.end('content_policy_violation');
        else if (failure === 'quota') child.stderr.end('HTTP 429 mock-stderr');
        else if (failure === 'auth') child.stderr.end('not logged in mock-stderr');
        else if (failure === 'quota-preflight') child.stderr.end('ERROR: insufficient_quota\n');
        else if (failure.startsWith('login-')) {
          if (failure === 'login-session') child.stdout.end('session id: abcdef12-3456-7890\n');
          if (failure === 'login-mixed') child.stderr.write('processing image\n');
          const channel = failure === 'login-stdout' ? child.stdout : child.stderr;
          channel.end('ERROR: Not logged in\n');
        }
        else if (failure === 'reference') child.stderr.end('please provide an image mock-stderr');
        else if (failure !== 'unknown') {
          const session = 'abcdef12-3456-7890';
          const dir = path.join(root, 'generated_images', session);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'result.png'), image, 'base64');
          child.stdout.end('session id: ' + session);
        }
        const failed = failure.startsWith('quota') || (failure.startsWith('login-') && failure !== 'login-exit0');
        child.emit('close', failed ? 1 : 0);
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
    assert.deepEqual(forbidden, [], 'Unexpected provider or transport');
  });
  return { calls, flowCalls };
}

function setup(t, {
  key = group, original = '请用 Codex 画只小鸟', failure = '', flowResponse, rawFields, recallAt, recallId = '42',
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-codex-delivery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = [];
  const studio = Object.freeze({ provider: 'flow' });
  const images = [], texts = [], fetches = [];
  const instruction = { userId: '10001', messageId: '42', plain: original };
  const other = { userId: '20002', messageId: '41', plain: '用 NB3 2K 画 16:9' };
  const state = key === group
    ? { unread: [instruction, { ...other, messageId: '43' }], recentMessages: [other] }
    : { unread: [], recentMessages: [instruction] };
  function beforeResult(step) {
    if (step !== recallAt) return;
    trace.push('recall');
    // A QQ recall replaces both rows. The original captured object stays unchanged.
    for (const field of ['unread', 'recentMessages']) {
      state[field] = state[field].map(m => m.messageId === recallId
        ? { ...m, plain: '[该消息已被撤回]', text: '[该消息已被撤回]', recalled: true } : m);
    }
  }
  const { calls, flowCalls } = fakeBackends(t, root, failure, flowResponse, trace, beforeResult);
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
    fetchMediaData: async () => {
      beforeResult('references');
      return [{ data: image, mimeType: 'image/png' }];
    },
    async sendGeneratedImageV2(k, file, opts) {
      beforeResult('queue');
      opts.beforeImageSend?.();
      trace.push('image');
      images.push({ k, file, opts, content: fs.readFileSync(file, 'base64') });
      if (failure === 'receipt') throw new Error('timeout');
      return { messageId: 'picture-receipt' };
    },
    async sendMessagesV2(k, lines) {
      trace.push('caption');
      texts.push({ k, lines });
      return lines;
    },
  };
  const route = createSocialV2MediaRoutes(ctx);
  async function agentApiLongPoll(pathname, options) {
    assert.equal(pathname, '/api/socialV2/codex-generate-image');
    const results = [];
    await route(options, {}, { pathname }, {
      // Also exercise unexpected fields sent directly to the API, beyond the MCP schema.
      readBody: async () => ({ ...JSON.parse(options.body), ...rawFields }),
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
  return { state, calls, flowCalls, trace, images, texts, fetches, invoke, used, groupFull };
}

function checkReceipt(result) {
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([result.status, result.provider, result.fallbackUsed, result.messageId],
    [200, 'codex', false, 'picture-receipt']);
  for (const field of ['model', 'resolution']) assert.equal(Object.hasOwn(result, field), false, field);
}

async function requestAnotherDrawing(f) {
  const before = [f.calls.length, f.flowCalls.length, f.images.length, f.texts.length, f.used()];
  assert.equal((await f.invoke()).requestStatus, 'delivered');
  assert.deepEqual([f.calls.length, f.flowCalls.length, f.images.length, f.texts.length, f.used()], before);
  const first = f.state.unread[0] || f.state.recentMessages[0];
  f.state.unread = [{ ...first, messageId: '45' }];
  return f.invoke({ requestMessageId: 45, replyToMessageId: 45 });
}

const reverseRequest = '用 GPT 画只猫，不行就用 NB3，4:3';
const flowImage = { ok: true, image, model: 'nb3', resolution: '1K', width: 1152, height: 864 };

for (const [stage, setupOptions, expected] of [
  ['获取参考图', { original: '画一只猫', recallAt: 'references', flowResponse: 'offline' }, []],
  ['引用的参考图被撤回', { original: '画一只猫', recallAt: 'references', recallId: '41', flowResponse: 'offline' }, []],
  ['从 Flow 切到 Codex 前', { original: '先用 Flow 画只猫，失败再用 GPT', recallAt: 'flow', flowResponse: 'offline' }, ['flow']],
  ['从 Codex 切到 Flow 前', { original: reverseRequest, recallAt: 'codex', failure: 'launch', flowResponse: flowImage }, ['codex']],
  ['Flow 成图返回前', { key: dm, original: '只用 NB3 画只猫，4:3', recallAt: 'flow', flowResponse: flowImage }, ['flow']],
  ['Codex 成图返回前', { original: '用 GPT 画只猫', recallAt: 'codex' }, ['codex']],
  ['备用引擎已经开始生成', { original: reverseRequest, recallAt: 'flow', failure: 'launch', flowResponse: flowImage }, ['codex', 'flow']],
  ['成图进入 QQ 发送队列', { original: '只用 NB3 画只猫，4:3', recallAt: 'queue', flowResponse: flowImage }, ['flow']],
]) {
  test('原画图请求中途撤回后停止，不重试、不投递、不配文 · ' + stage, async t => {
    const f = setup(t, setupOptions);
    const result = await f.invoke({ referenceMessageIds: [41] });
    assert.deepEqual([result.ok, result.code, result.retryable], [false, 'image_request_recalled', false]);
    assert.deepEqual(f.trace, [...expected, 'recall']);
    assert.deepEqual([f.images.length, f.texts.length, f.used(), f.groupFull()], [0, 0, 0, false]);
  });
}

for (const replyToMessageId of [undefined, 42]) {
  test('工具漏传请求号时，唯一活跃的普通画图请求被撤回也要停止 · ' + (replyToMessageId || '无引用'), async t => {
    const f = setup(t, { original: '画只猫', recallAt: 'flow', flowResponse: 'offline' });
    f.state.unread = f.state.unread.slice(0, 1);
    f.state._activeImageTask = {
      taskId: 'fixture-active', requesterUserIds: ['10001'], requestMessageIds: ['42'], expiresAt: Date.now() + 60_000,
    };
    const result = await f.invoke({ requestMessageId: undefined, replyToMessageId });
    assert.deepEqual([result.ok, result.code, result.retryable], [false, 'image_request_recalled', false]);
    assert.deepEqual(f.trace, ['flow', 'recall']);
    assert.deepEqual([f.used(), f.groupFull()], [0, false]);
  });
}

test('同群其他成员撤回无关消息，仍按原请求正常交付', async t => {
  const f = setup(t, { original: '只用 NB3 画只猫，4:3', recallAt: 'flow', recallId: '43', flowResponse: flowImage });
  const result = await f.invoke();
  assert.deepEqual([result.ok, result.provider, result.fallbackUsed], [true, 'flow', false]);
  assert.deepEqual(f.trace, ['flow', 'recall', 'image', 'caption']);
});

test('GPT 优先且成功时无需请求 NB3，回执不附加 Flow 模型和分辨率', async t => {
  const f = setup(t, { key: dm, original: reverseRequest });
  checkReceipt(await f.invoke({ model: 'gpt-image' }));
  assert.deepEqual(f.trace, ['codex', 'image', 'caption']);
});

test('明确指定 GPT 优先、NB3 兜底，启动失败后带原图和画幅切换一次，按实际引擎回执', async t => {
  const f = setup(t, { original: reverseRequest, failure: 'launch', flowResponse: flowImage });
  const result = await f.invoke({ model: 'codex', aspect: '1:1', referenceMessageIds: [41] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([result.status, result.provider, result.fallbackUsed, result.model, result.resolution],
    [200, 'flow', true, 'nb3', '1K']);
  assert.deepEqual([result.width, result.height, result.messageId, result.referenceCount, result.captionSent],
    [flowImage.width, flowImage.height, 'picture-receipt', 1, true]);
  assert.deepEqual(f.trace, ['codex', 'flow', 'image', 'caption']);
  assert.deepEqual(f.fetches, [[group, '41']]);
  assert.deepEqual(f.calls[0].refs, [image]);
  assert.ok(f.calls[0].text.includes('Format/aspect: 4:3 landscape'));
  assert.deepEqual(f.flowCalls, [{
    prompt, model: 'nb3', resolution: '1K', aspect: '4:3', references: [{ data: image, label: '', note: '' }],
  }]);
  const [sent] = f.images;
  assert.deepEqual([sent.k, sent.content, sent.opts.requesterUserIds, sent.opts.replyToMessageId],
    [group, image, ['10001'], '42']);
  assert.equal(fs.existsSync(sent.file), false);
  assert.deepEqual(f.texts, [{ k: group, lines: [caption] }]);
  assert.deepEqual([f.used(), f.groupFull()], [1, true]);
  const blocked = await requestAnotherDrawing(f);
  assert.equal(blocked.code, 'group_member_daily_limit');
  assert.deepEqual(f.trace, ['codex', 'flow', 'image', 'caption']);
});

for (const [original, expected] of [
  [reverseRequest, ['codex', 'flow']],
  ['先用 Flow，不行再用 GPT 画只猫', ['flow', 'codex']],
]) {
  test('两个引擎都明确不可用，停止往返并释放本轮配额 · ' + expected.join(' → '), async t => {
    const f = setup(t, { original, failure: 'launch', flowResponse: 'offline' });
    const result = await f.invoke();
    assert.deepEqual([result.ok, result.retryable], [false, false]);
    assert.deepEqual(f.trace, expected);
    assert.deepEqual([f.used(), f.groupFull()], [0, false]);
  });
}

test('只点名 Codex，工具 fallback=true 和请求体伪造的 flowFallback 都不能代替原话授权', async t => {
  const f = setup(t, {
    original: '用 GPT 画只猫', failure: 'launch',
    rawFields: { flowFallback: { model: 'nb3', resolution: '1K', shape: '1:1 square', fallback: false } },
  });
  const result = await f.invoke({ model: 'codex', fallback: true });
  assert.deepEqual([result.ok, result.code, result.retryable], [false, 'codex_unavailable', false]);
  assert.deepEqual(f.trace, ['codex']);
  assert.deepEqual([f.used(), f.groupFull()], [0, false]);
});

for (const failure of ['login-preflight', 'quota-preflight']) {
  test('明确授权后，CLI 在会话开始前仅报告未登录或额度用尽并以失败退出，允许转 Flow · ' + failure, async t => {
    const f = setup(t, { original: reverseRequest, failure, flowResponse: flowImage });
    const result = await f.invoke({ model: 'codex' });
    assert.deepEqual([result.ok, result.provider, result.fallbackUsed, result.model], [true, 'flow', true, 'nb3']);
    assert.deepEqual(f.trace, ['codex', 'flow', 'image', 'caption']);
  });
}

for (const [failure, code] of [
  ['moderation', 'moderation_blocked'], ['unknown', 'outcome_unknown'],
  ['quota', 'codex_rate_limit'], // An unstructured HTTP 429 in stderr is not proof of non-submission.
  ['after-spawn', 'outcome_unknown'], ['login-stdout', 'codex_auth_required'],
  ['login-session', 'codex_auth_required'], ['login-mixed', 'codex_auth_required'], ['login-exit0', 'codex_auth_required'],
]) {
  test('指定 NB3 兜底仍要求确认 Codex 不可用且未生成，审核拒绝时直接停止 · ' + failure, async t => {
    const f = setup(t, { original: reverseRequest, failure });
    const result = await f.invoke({ model: 'gpt' });
    assert.deepEqual([result.ok, result.code, result.retryable], [false, code, false]);
    assert.deepEqual(f.trace, ['codex']);
  });
}

test('Flow 优先时原请求只提交一次，客户端确认无法连接才转 Codex，保留画幅和参考图', async t => {
  const f = setup(t, { original: '用 Flow 画只猫，如果画不了就用 Codex，4:3', flowResponse: 'offline' });
  const result = await f.invoke({ referenceMessageIds: [41] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([result.provider, result.fallbackUsed, result.messageId, result.captionSent],
    ['codex', true, 'picture-receipt', true]);
  assert.deepEqual(f.trace, ['flow', 'codex', 'image', 'caption']);
  assert.deepEqual(f.flowCalls[0].references.map(r => r.data), [image]);
  assert.deepEqual(f.calls[0].refs, [image]);
  assert.ok(f.calls[0].text.includes('Format/aspect: 4:3 landscape'));
  assert.deepEqual([f.used(), f.groupFull()], [1, true]);
});

for (const artifact of [false, true]) {
  test('未点名引擎时，Flow 的额度拒绝必须与产物状态一致才可自动转 Codex · ' + (artifact ? '有图' : '无图'), async t => {
    const f = setup(t, { original: '画只小猫', flowResponse: {
      ok: false, code: 'flow_unavailable', reason: 'quota', ...(artifact ? { image } : {}),
    } });
    const result = await f.invoke({ fallback: undefined });
    assert.deepEqual([f.flowCalls[0].model, f.flowCalls[0].resolution], ['nb2.1', '1K']);
    if (artifact) {
      assert.deepEqual([result.ok, result.code, result.retryable], [false, 'outcome_unknown', false]);
      assert.deepEqual(f.trace, ['flow']);
    } else {
      assert.deepEqual([result.ok, result.provider, result.fallbackUsed], [true, 'codex', true]);
      assert.deepEqual(f.trace, ['flow', 'codex', 'image', 'caption']);
      assert.equal(f.used(), 1);
    }
  });
}

for (const failure of ['', 'receipt']) {
  test('首选 Flow 已经出图，不因允许兜底或 QQ 回执丢失重画 · ' + (failure || '成功'), async t => {
    const f = setup(t, {
      original: '用 NB3 画一只猫，失败就用 GPT，4:3', failure, flowResponse: flowImage,
    });
    const result = await f.invoke({ model: 'nb2-lite' });
    if (failure) {
      assert.deepEqual([result.ok, result.code, result.retryable], [false, 'outcome_unknown', false]);
      assert.deepEqual(f.trace, ['flow', 'image']);
    } else {
      assert.deepEqual([result.ok, result.provider, result.model, result.fallbackUsed], [true, 'flow', 'nb3', false]);
      assert.deepEqual(f.trace, ['flow', 'image', 'caption']);
    }
    assert.deepEqual([f.used(), f.groupFull()], [1, true]);
  });
}

for (const [original, code] of [
  ['只用 Flow 画只猫', 'flow_unavailable'],
  ['先用 Flow，不行再用 GPT 画只猫', 'moderation_blocked'],
  ['先用 Flow，不行再用 GPT 画只猫', 'outcome_unknown'],
]) {
  test('Flow 硬指定或审核、结果不明时只提交一次 · ' + code, async t => {
    const f = setup(t, { original, flowResponse: { ok: false, code } });
    const result = await f.invoke({ fallback: true });
    assert.deepEqual([result.ok, result.code, result.retryable], [false, code, false]);
    assert.deepEqual(f.trace, ['flow']);
  });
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
    const blocked = await requestAnotherDrawing(f);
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
