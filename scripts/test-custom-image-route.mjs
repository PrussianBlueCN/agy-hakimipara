import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { cancelRecalledMessage } from '../src/bridge/message-intake.js';
import { prepareImageReferences } from '../src/routes/qq-inline-image.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { ImageRateLimitError } from '../src/image-send-limits.js';
import { generateAgyFirst, generateFlowFirst } from '../src/studio-image.js';
import { generateImageWithAgy } from '../src/agy-imagegen.js';
import { image } from './flow-test-fixture.mjs';

// No HTTP servers, real CLI runs, account access or QQ delivery.
const key = 'qq:group:20001';
const req = { method: 'POST', headers: { 'x-agent-token': 'test' } };
const endpoint = { pathname: '/api/socialV2/codex-generate-image' };
const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

function temporaryHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const root = temporaryHome(t);
  const events = [], callers = [], inputs = [], deliveries = [], traces = [], matchTexts = [];
  const state = {
    unread: [{ userId: '101', messageId: '1', plain: '画一只山雀' }],
    recentMessages: [{ userId: '202', messageId: '2', plain: '画个自拍 NB2 Lite 1K' }],
  };
  const config = { provider: 'flow' };
  const ctx = {
    ROOT: root,
    cfg: { ownerQQ: '202', socialV2: { tools: {} } },
    currentMode: 'reserved2',
    agentTokenOk: (k, token) => k === key && token === 'test',
    v2SessionAllowed: () => true, v2ToolEnabled: (flag) => ctx.cfg.socialV2.tools[flag] !== false,
    modeAllowed: () => true, shouldBlockSilentReply: () => false,
    socialV2: { conversations: new Map([[key, state]]) },
    getSocialV2State: () => state, decisionTrace: { record: x => traces.push(x.stage) },
    refImageStore: {
      getStudioConfig: () => config,
      imagegenGuard: {
        reserve: caller => {
          events.push('reserve'); callers.push(caller);
          return { allowed: true, reservation: { id: 'studio' } };
        },
        rollback: r => events.push('release:' + r.id),
      },
      matchByText: text => { matchTexts.push(text); return []; },
    },
    botPermissions: {
      evaluate: ({ action, commit }) => {
        assert.equal(action, 'sendImage');
        assert.equal(commit, true);
        events.push('group');
        return { allowed: true, reservation: { id: 'group' } };
      },
      releaseImageQuota: ({ reservation }) => events.push('release:' + reservation.id),
    },
    checkImageBudget: () => events.push('precheck'),
    findMessageMedia: (k, id) => { assert.equal(k, key); return [{ id }]; },
    fetchMediaData: async () => [{ data: image, mimeType: 'image/png' }],
    sendGeneratedImageV2: async (k, file, options) => {
      events.push('send');
      deliveries.push({ k, file, options });
      return { messageId: 'sent' };
    },
    log: () => {}, appendActivity: () => {},
  };
  const generate = async (cfg, input) => {
    events.push('generate'); inputs.push(input);
    if (ctx.generator) return ctx.generator(cfg, input);
    const file = path.join(root, 'picture.png');
    fs.writeFileSync(file, image, 'base64');
    return { outputPath: file, imageProvider: cfg.provider, model: input.model, resolution: input.resolution };
  };
  const route = createSocialV2MediaRoutes(ctx, generate);
  const call = async (overrides = {}) => {
    const replies = [];
    const body = { key, prompt: 'a kingfisher', requestMessageId: '1', ...overrides };
    assert.equal(await route(req, {}, endpoint, {
      readBody: async () => body,
      sendJson: (payload, status = 200) => replies.push({ ...payload, status }),
    }), true);
    assert.equal(replies.length, 1);
    return replies[0];
  };
  return { ctx, state, config, call, events, callers, inputs, deliveries, traces, matchTexts };
}

test('QQ image request uses the author, parameters and text of the instruction, not the referenced owner photo', async t => {
  const f = fixture(t);
  f.state.unread[0].plain = '用 NB3 2K，画一只山雀 4:3';
  const result = await f.call({
    replyToMessageId: '2', referenceMessageIds: ['2'], model: 'nb2.1', resolution: '1K', fallback: true,
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.events, ['reserve', 'group', 'precheck', 'generate', 'send']);
  assert.deepEqual(f.callers, [{ sessionKey: key, callerUserId: '101', isOwner: false }]);
  const [input] = f.inputs;
  assert.deepEqual([input.model, input.resolution, input.shape, input.fallback], ['nb3', '2K', '4:3 landscape', false]);
  assert.equal(input.referenceImages[0].buffer.toString('base64'), image);
  assert.doesNotMatch(f.matchTexts[0], /自拍|NB2 Lite/);
  assert.deepEqual(f.deliveries[0].options.requesterUserIds, ['101']);
  assert.equal(f.deliveries[0].options.replyToMessageId, '2');
  assert.equal(fs.existsSync(f.deliveries[0].file), false);
});

test('Manual studio references still work when automatic matching is off', async t => {
  const f = fixture(t);
  const matches = [];
  f.ctx.refImageStore.matchByText = (text, options) => {
    matches.push({ text, ids: options.explicitIds });
    return [{ id: 'bird', name: 'kingfisher' }];
  };
  f.ctx.refImageStore.readFileBuffer = id => {
    assert.equal(id, 'bird');
    return { buffer: Buffer.from(image, 'base64'), mimeType: 'image/png' };
  };
  const result = await f.call({ prompt: '画你自己', disableAutoRef: true, referenceTagIds: ['bird'] });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(matches, [{ text: '', ids: ['bird'] }]);
  assert.equal(f.inputs[0].referenceImages.length, 1);
  assert.equal(f.inputs[0].referenceImages[0].label, 'kingfisher');
});

test('Inline QQ edits read the exact attachment even when a different message has a matching sequence', async t => {
  const f = fixture(t);
  const media = { kind: 'image', file: 'mine.jpg' };
  Object.assign(f.state.unread[0], { plain: '再来一次，帮我高清化这张图片，细节增强一些，保持原来构图不变 [图片]', media: [media], seq: 19 });
  Object.assign(f.state.recentMessages[0], { seq: 1, media: [{ kind: 'image', file: 'wrong.jpg' }] });
  f.ctx.findMessageMedia = () => assert.fail('must use the exact inbound QQ attachment');
  f.ctx.fetchMediaData = async items => {
    assert.deepEqual(items, [media]);
    return [{ data: image, mimeType: 'image/png' }];
  };
  const result = await f.call({ referenceMessageIds: [1] });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.referenceCount, 1);
  assert.deepEqual(f.events, ['reserve', 'group', 'precheck', 'generate', 'send']);
  assert.equal(f.inputs[0].referenceImages[0].buffer.toString('base64'), image);
  assert.deepEqual(f.deliveries[0].options.requesterUserIds, ['101']);
});

test('Inline edit fetch failure or recall stops before generation or delivery and releases both reservations', async t => {
  for (const step of ['missing', 'corrupt', 'fetch-recall', 'generation-recall', 'queued-recall']) {
    const f = fixture(t);
    const msg = f.state.unread[0];
    Object.assign(msg, { plain: '[图片]帮我把这张图变成水彩风格', media: [{ kind: 'image', file: 'mine.jpg' }] });
    f.ctx.fetchMediaData = async () => {
      if (step === 'fetch-recall') msg.recalled = true;
      if (step === 'corrupt') return [{ data: Buffer.from('bad image').toString('base64'), mimeType: 'image/png' }];
      return step === 'missing' ? [{ text: 'failed to load' }] : [{ data: image, mimeType: 'image/png' }];
    };
    f.ctx.generator = async () => {
      if (step === 'generation-recall') msg.recalled = true;
      return { outputPath: path.join(f.ctx.ROOT, 'generated.png') };
    };
    if (step === 'queued-recall') f.ctx.sendGeneratedImageV2 = async (_key, _file, options) => {
      cancelRecalledMessage(msg);
      options.beforeImageSend();
      assert.fail('the recalled edit must not reach the transport');
    };
    const result = await f.call({ referenceMessageIds: ['1'] });
    assert.equal(result.code, step.endsWith('recall') ? 'image_request_recalled' : 'image_reference_unavailable');
    assert.equal(result.retryable, false);
    assert.equal(f.inputs.length, ['generation-recall', 'queued-recall'].includes(step) ? 1 : 0);
    assert.equal(f.deliveries.length, 0);
    assert.deepEqual(f.events.slice(-2), ['release:studio', 'release:group']);
  }
});

test('A separate studio recall check remains active for inline and ordinary reference images', async t => {
  const f = fixture(t);
  Object.assign(f.state.unread[0], { plain: '请高清化这张图片', media: [{ kind: 'image', file: 'mine.jpg' }] });
  for (const source of ['1', '2']) {
    const referenceMessageIds = [source];
    let recalled = false;
    const input = {
      key, canonicalKey: key, platform: 'qq', agentToken: 'test', request: { referenceMessageIds },
      imageBody: { requestMessageId: '1', referenceMessageIds },
      checkRequest: () => { if (recalled) throw new Error('recalled by studio'); },
    };
    const refs = await prepareImageReferences(f.ctx, input);
    assert.equal(refs.refBuffers.length, 1);
    recalled = true;
    assert.throws(refs.assertCurrent, /recalled by studio/);
    assert.throws(refs.beforeImageSend, /recalled by studio/);
    await assert.rejects(prepareImageReferences(f.ctx, input), /recalled by studio/);
  }
});

test('Disabling auto references without explicit IDs does not attach a portrait', async t => {
  const f = fixture(t);
  const result = await f.call({ prompt: '画你自己', disableAutoRef: true });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.matchTexts, []);
  assert.equal(f.inputs[0].referenceImages.length, 0);
});

test('Concurrent requests keep independent members, models, references and output files when completion order reverses', async t => {
  const f = fixture(t);
  f.state.unread.push({ userId: '303', messageId: '3', plain: '请用 NB3 2K 画一张帆船' });
  let resume;
  const firstPending = new Promise(resolve => { resume = resolve; });
  f.ctx.generator = async (_, input) => {
    if (input.model === 'nb2.1') await firstPending;
    const outputPath = path.join(f.ctx.ROOT, input.model + '.png');
    fs.writeFileSync(outputPath, image, 'base64');
    return { outputPath, model: input.model, resolution: input.resolution };
  };
  const a = f.call({ replyToMessageId: '1' });
  const b = await f.call({ requestMessageId: '3', replyToMessageId: '3', referenceMessageIds: ['2'] });
  resume();
  const first = await a;
  assert.deepEqual([first.model, first.referenceCount, b.model, b.referenceCount], ['nb2.1', 0, 'nb3', 1]);
  assert.deepEqual(f.callers.map(x => x.callerUserId), ['101', '303']);
  assert.deepEqual(f.deliveries.map(({ file, options }) =>
    [path.basename(file), options.replyToMessageId, options.requesterUserIds]), [
    ['nb3.png', '3', ['303']], ['nb2.1.png', '1', ['101']],
  ]);
  assert.ok(f.deliveries.every(({ file }) => !fs.existsSync(file)));
});

test('Malformed or stale image options and disabled tools cannot reserve quotas or start work', async t => {
  const f = fixture(t);
  for (const input of [
    { requestMessageId: 'missing' }, { resolution: '2K', model: 'nb2.1' },
    { atUserId: 'all' }, { replyToMessageId: '0' }, { fallback: 'yes' },
  ]) {
    assert.equal((await f.call(input)).status, 400);
  }
  f.config.provider = 'agy-cli';
  assert.equal((await f.call({ model: 'nb3' })).code, 'invalid_image_options');
  f.ctx.cfg.socialV2.tools.codexGenerateImage = false;
  assert.equal((await f.call()).status, 403);
  assert.deepEqual(f.events, []);
});

test('Limits reject requests before generation and release only acquired counters', async t => {
  const a = fixture(t);
  a.ctx.refImageStore.imagegenGuard.reserve = () => ({ allowed: false, code: 'whitelist_denied', status: 403 });
  assert.equal((await a.call()).status, 403);
  assert.deepEqual(a.events, []);
  assert.deepEqual(a.traces, ['imagegen_guard']);

  const b = fixture(t);
  b.ctx.botPermissions.evaluate = () => ({ allowed: false, reason: 'group quota' });
  assert.equal((await b.call()).status, 403);
  assert.deepEqual(b.events, ['reserve', 'release:studio']);
  assert.deepEqual(b.traces, ['group_image_quota']);

  const c = fixture(t);
  c.ctx.checkImageBudget = () => { throw new ImageRateLimitError('分钟', 2, 55); };
  const limited = await c.call();
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfterSeconds, 55);
  assert.deepEqual(c.events, ['reserve', 'group', 'release:studio', 'release:group']);
  assert.deepEqual(c.traces, ['image_rate_limit_precheck']);
});

test('Unavailable Flow goes directly to Codex with one reservation and a single final delivery', async t => {
  const f = fixture(t);
  const engines = [];
  f.ctx.generator = (_, input) => generateFlowFirst(input,
    async () => { engines.push('flow'); throw failure('flow_unavailable'); },
    async () => { engines.push('agy'); throw failure('agy_unavailable'); },
    async () => { engines.push('codex'); return { outputPath: path.join(f.ctx.ROOT, 'fake.png') }; });
  const result = await f.call();
  assert.deepEqual([result.ok, result.provider, result.fallbackUsed], [true, 'codex', true]);
  assert.deepEqual(engines, ['flow', 'codex']);
  assert.equal(result.model, undefined);
  assert.equal(result.resolution, undefined);
  assert.deepEqual(f.events, ['reserve', 'group', 'precheck', 'generate', 'send']);
});

test('Moderation and ambiguous generation failures stop all attempts and release local reservations', async t => {
  for (const code of ['moderation_blocked', 'outcome_unknown', 'generation_refused']) {
    const f = fixture(t);
    f.ctx.generator = (_, input) => generateFlowFirst(input,
      async () => { throw failure(code, { retryable: false }); },
      () => assert.fail('unexpected AGY attempt'), () => assert.fail('unexpected Codex attempt'));
    const result = await f.call();
    assert.deepEqual([result.status, result.code, result.retryable], [400, code, false]);
    assert.deepEqual(f.events, ['reserve', 'group', 'precheck', 'generate', 'release:studio', 'release:group']);
  }
  const code = 'outcome_unknown';
  await assert.rejects(generateAgyFirst({},
    async () => { throw failure('agy_unavailable'); },
    async () => { throw failure(code, { retryable: false }); }), { code, retryable: false });
});

test('A lost QQ receipt is not retried or credited back. A pre-send rate limit is credited back', async t => {
  for (const sent of [true, false]) {
    const f = fixture(t);
    f.ctx.sendGeneratedImageV2 = async () => {
      f.events.push('send');
      throw sent ? failure('ETIMEDOUT') : new ImageRateLimitError('分钟', 2, 30);
    };
    const result = await f.call();
    assert.equal(result.retryable, false);
    assert.equal(result.code, sent ? 'outcome_unknown' : 'image_rate_limit');
    assert.deepEqual(f.events, ['reserve', 'group', 'precheck', 'generate', 'send',
      ...(sent ? [] : ['release:studio', 'release:group'])]);
  }
});

test('AGY timeout, lost connection or refusal does not start Codex; preflight rejection still can', async t => {
  const root = temporaryHome(t);
  let response;
  const mock = t.mock.method(childProcess, 'execFile', (_bin, _args, _options, done) => {
    const { error = null, stderr = '' } = response;
    done(error, '', stderr);
    return {};
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const input = {
    prompt: 'a kingfisher', outputDir: root, dataDir: root,
    agyConfig: { binaryPath: path.join(root, 'mock-agy'), botAgyHome: root },
  };
  let attempts = 0;
  const codex = async () => { attempts++; return { ok: true }; };
  for (const [scenario, code] of [
    [{ error: failure('ETIMEDOUT', { killed: true, signal: 'SIGKILL' }) }, 'outcome_unknown'],
    [{ stderr: 'UNAVAILABLE ECONNRESET' }, 'outcome_unknown'],
    [{ stderr: 'HTTP 504 Gateway Timeout' }, 'outcome_unknown'],
    [{ stderr: 'cannot assist, HTTP 429' }, 'generation_refused'],
    [{ stderr: 'moderation_blocked quota exceeded' }, 'moderation_blocked'],
  ]) {
    response = scenario;
    await assert.rejects(generateAgyFirst(input, generateImageWithAgy, codex), { code, retryable: false });
  }
  assert.equal(attempts, 0);
  response = { stderr: 'RESOURCE_EXHAUSTED HTTP 429' };
  assert.equal((await generateAgyFirst(input, generateImageWithAgy, codex)).ok, true);
  assert.equal(attempts, 1);
});

test('Prompt advertises configured image providers with upstream video and voice tools, respecting session and tool restrictions', async t => {
  const { ctx, config } = fixture(t);
  Object.assign(ctx, {
    readRoleState: () => ({}), currentRoleHintV2: () => '', formatMemoryV2: () => '',
    formatParticipationV2: () => '', selfIdentityTextV2: () => '', stickerEnabled: () => false,
    replyTimingV2: () => ({}), computeWakeSafetyV2: () => ({}),
  });
  const route = createSocialV2CoreRoutes(ctx);
  const tools = async () => {
    let data;
    await route({ method: 'GET', headers: req.headers }, {},
      new URL('http://localhost/api/socialV2/prompt?section=config&key=' + key),
      { sendJson: payload => { data = payload; } });
    assert.equal(data.ok, true);
    assert.ok(data.enabledTools.includes('qq_extract_and_send_video'));
    assert.ok(data.enabledTools.some(tool => tool.includes('qq_speak')));
    assert.ok(!JSON.stringify(data).includes('fake-key'));
    return data.enabledTools;
  };
  for (const provider of ['flow', 'agy-cli', 'openai-compat', 'comfyui']) {
    Object.assign(config, { provider, apiBaseUrl: 'https://example.invalid', apiKey: 'fake-key', comfyuiBaseUrl: 'http://127.0.0.1' });
    assert.ok((await tools()).includes('qq_codex_generate_image'));
  }
  config.provider = 'agy-native';
  assert.ok(!(await tools()).includes('qq_codex_generate_image'));
  assert.ok((await tools()).includes('qq_send_generated_image'));
  config.provider = 'flow';
  ctx.cfg.socialV2.tools.sendGeneratedImage = false;
  assert.ok(!(await tools()).includes('qq_codex_generate_image'));
  ctx.cfg.socialV2.tools.sendGeneratedImage = true;
  ctx.refImageStore.imagegenGuard.isSessionWhitelisted = () => ({ allowed: false });
  assert.ok(!(await tools()).includes('qq_codex_generate_image'));
  assert.ok(!(await tools()).includes('qq_send_generated_image'));
});
