import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildWakeImagePrompt } from '../src/bridge/wake-image-prompt.js';

const generate = 'qq_codex_generate_image';
const deliver = 'qq_send_generated_image';

// Exercise the actual MCP declaration, validation and handler, with no listening socket or QQ connection.
async function imageMcp(t, profile) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-image-tools-'));
  const env = {
    QQ_CAT_DATA_DIR: root, QQ_BRIDGE_SELF_KEY: '', QQ_BRIDGE_AGENT_TOKEN: '',
    QQ_MCP_PROFILE: profile, QQ_MCP_HOST: 'client-ls', QQ_MCP_CATEGORIES: '',
  };
  const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(path.join(root, 'config.json'), { force: true });
    fs.rmdirSync(root);
  });
  fs.writeFileSync(path.join(root, 'config.json'), '{}');
  Object.assign(process.env, env);
  const specs = new Map();
  const register = McpServer.prototype.registerTool;
  t.mock.method(McpServer.prototype, 'registerTool', function (name, spec, handler) {
    if (name === generate || name === deliver) specs.set(name, spec);
    return register.call(this, name, spec, handler);
  });
  const calls = [];
  t.mock.method(http, 'request', (options, respond) => Object.assign(new EventEmitter(), {
    end(payload) {
      const body = JSON.parse(payload.toString());
      calls.push({ path: options.path, token: options.headers['x-agent-token'], body });
      const receipt = body.previewOnly
        ? { ok: true, previewOnly: true, data: 'AA==', mimeType: 'image/png' }
        : { ok: true, messageId: 'image-receipt' };
      respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(receipt))]), { statusCode: 200, complete: true }));
    },
  }));
  const { registeredTools } = await import('../src/mcp-onebot-safe.js?image-instructions=' + profile);
  const invoke = async (name, request) => {
    const parsed = specs.get(name).inputSchema.parse({ key: 'group:123', token: 'test-token', ...request });
    const result = await registeredTools.get(name)(parsed);
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(calls.length, 1, '一次工具调用只能产生一次请求');
    const call = calls.shift();
    assert.equal(call.token, 'test-token');
    assert.equal(call.path, '/api/socialV2/' + (name === generate ? 'codex-generate-image' : 'send-generated-image'));
    return { body: call.body, result };
  };
  return { specs, invoke, calls };
}

for (const profile of ['full', 'client_ls_slim']) {
  test(profile + ' 实际注册的生图工具保留点名、参考和配文约束', async t => {
    const { specs, invoke, calls } = await imageMcp(t, profile);
    const gen = specs.get(generate);
    assert.match(gen.description, /requestMessageId.*Codex.*GPT-Image.*model=codex.*文字.*风格.*审核拦截或结果不明/);
    assert.match(gen.inputSchema.shape.resolution.description, /2K.*nb3.*Codex 不支持/);
    assert.match(specs.get(deliver).description, /requestMessageId.*只图或补发不传 caption.*不另发消息/);
    for (const spec of specs.values()) {
      assert.match(spec.inputSchema.shape.caption.description, /私聊.*群聊.*实用图.*只图或补发.*只传一次/);
    }
    for (const model of ['codex', 'gpt', 'gpt-image', 'auto', 'nb2.1', 'nb2-lite', 'nb3']) {
      const { body } = await invoke(generate, {
        prompt: '一只雨中的猫', requestMessageId: -99, replyToMessageId: 11, model,
        referenceMessageIds: [12], referenceTagIds: ['  cat  ', ''], disableAutoRef: true,
        fallback: false, caption: '  雨还在下。  ',
      });
      assert.deepEqual(body, {
        key: 'group:123', prompt: '一只雨中的猫', requestMessageId: '-99', replyToMessageId: '11', model,
        referenceMessageIds: ['12'], referenceTagIds: ['cat'], disableAutoRef: true,
        shape: '1:1 square', fallback: false, caption: '雨还在下。',
      });
    }
    const { body } = await invoke(generate, {
      prompt: '招牌写 GPT，Codex 风格字样', requestMessageId: ' 123 ', caption: ' ',
      resolution: '2K', aspect: '4:3', fallback: true,
    });
    assert.deepEqual(body, {
      key: 'group:123', prompt: '招牌写 GPT，Codex 风格字样', requestMessageId: '123',
      resolution: '2K', aspect: '4:3', shape: '4:3 landscape', fallback: true, referenceMessageIds: [],
    });
    for (const invalid of [{ model: 'gpt-image-5' }, { resolution: '8K' }, { caption: '字'.repeat(501) }]) {
      await assert.rejects(invoke(generate, { prompt: '夕阳', ...invalid }), { name: 'ZodError' });
    }
    assert.equal(calls.length, 0);
    const imagePath = '/example/output.png';
    const preview = await invoke(deliver, { imagePath, previewOnly: true, requestMessageId: 0, caption: '预览不发' });
    assert.deepEqual(preview.body, { key: 'group:123', previewPath: imagePath, previewOnly: true, requestMessageId: '0' });
    assert.equal(preview.result.content[0].type, 'image');
    assert.deepEqual((await invoke(deliver, { imagePath, requestMessageId: ' 44 ', replyToMessageId: 57, caption: ' 样稿 ' })).body,
      { key: 'group:123', imagePath, requestMessageId: '44', replyToMessageId: '57', caption: '样稿' });
    assert.deepEqual((await invoke(deliver, { imagePath, requestMessageId: '  ', caption: '  ' })).body,
      { key: 'group:123', imagePath });
  });
}

test('生图提示区分指定引擎与画面文字，配文和评价不重复投递', () => {
  const hints = (provider, contextQuery = '') => buildWakeImagePrompt({
    studioCfg: { provider }, hasStudioTool: true, effectiveNeedsImageGen: true,
    effectiveDeliveryOnly: false, providerActive: true, contextQuery,
  });
  const flow = hints('flow');
  assert.equal(hints('flow', '他说用 GPT 画，海报上写着 Codex').imageGenLine, flow.imageGenLine);
  assert.match(flow.imageGenLine, /仅当用户明确.*GPT-Image.*model=codex.*不降级.*文字.*风格.*否定.*不支持指定原生 1K\/2K.*版本/);
  assert.match(flow.compactStudioHint, /仅点名.*model=codex.*指定不降级/);
  assert.ok(flow.compactStudioHint.length <= 140);
  for (const provider of ['flow', 'agy-native', 'agy-cli', 'codex']) {
    const { imageGenLine, compactStudioHint } = hints(provider);
    assert.match(imageGenLine, /私聊.*群聊.*实用图.*caption 一次.*不套话.*只发图或补发.*不另调消息工具.*先实际看.*不重复发图/);
    assert.match(compactStudioHint, /requestMessageId.*只图禁发文字.*caption.*限一次/);
    assert.doesNotMatch(imageGenLine, /另调 qq_send_message|可先调 .*qq_send_message/);
  }
  for (const provider of ['agy-cli', 'codex']) {
    assert.match(hints(provider).imageGenLine, /明确.*GPT-Image.*model=codex.*不降级/);
  }
  for (const provider of ['agy-native', 'openai-compat', 'comfyui']) {
    assert.doesNotMatch(hints(provider).imageGenLine, /model=codex/);
  }
  assert.match(hints('agy-native').imageGenLine, /previewOnly=true.*仅预览.*实际发出一次/);
});
