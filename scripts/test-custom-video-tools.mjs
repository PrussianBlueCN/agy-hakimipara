// Offline contract tests for the native MCP and external OpenAI/Gemini video tools.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerExtendedMediaTools } from '../src/onebot-mcp/extended-agent-tools.js';
import { serializeModelData } from '../src/qq-model-view.js';
import { isSuppressedSendToolResult } from '../src/bridge/bootstrap-fs-and-lock.js';
import { qqVideoGuide } from '../src/bridge/qq-video-turn.js';
import {
  buildDefaultExternalChatToolset, sniffExternalToolIntents, toGeminiToolsPayload, toOpenAiToolsPayload,
} from '../src/external-chat-tools.js';

const extract = 'qq_extract_and_send_video';
const digest = 'qq_send_bili_digest_forward';
const url = 'https://v.douyin.com/mock/';
const token = 'bound-test-message-credential';
const target = 'BV1xx411c7mD';
const summary = '文字省流';
const preview = { ok: true, sent: false, cached: true, platform: 'douyin', filePath: '/tmp/mock/controlled.mp4',
  key: 'qq:group:1', token, videoKey: 'private-cache-id', rawVideo: 'private-media', title: '示例标题', durationSec: 17 };
const nativeCfg = { bilibili: { enabled: true, digestForwardEnabled: true } };

function fixture(key, reply, cfg = nativeCfg) {
  const requests = [];
  const registrations = new Map();
  function bridge(route, opts) {
    const body = opts.body ? JSON.parse(opts.body) : {};
    requests.push({ route: String(route), body, headers: opts.headers });
    if (reply) return reply;
    if (route.endsWith('/send-bili-digest-forward')) {
      return { ok: true, taskId: 'bd_test', videoIncluded: body.includeVideo === true && !body.taskId };
    }
    return { ...preview, sent: body.sendToChat === true };
  }
  registerExtendedMediaTools({
    cfg, serializeModelData, agentApiLongPoll: bridge,
    server: { tool(name, description, schema, handler) { registrations.set(name, { description, schema, handler }); } },
  });
  const external = buildDefaultExternalChatToolset({
    sessionKey: key, boundToken: token, bridgeControlUrl: 'http://127.0.0.1:3120',
    fetchImpl: async (route, opts) => Response.json(bridge(route, opts)),
  });
  return {
    external, requests, registrations,
    mcp: (name, args) => registrations.get(name).handler({ key, token, ...args }),
    api: (name, args) => external.executeToolCall({ name, args }),
  };
}

for (const adapter of ['api', 'mcp']) {
  test(adapter + ' QQ 默认只看，兼容裸会话 ID，仅布尔 true 发视频', async () => {
    for (const key of ['group:1', 'private:2', 'qq:group:3', 'qq:private:4']) {
      const f = fixture(key);
      for (const value of [undefined, false, 'false', 'true', 1, null, true]) {
        const sent = value === true;
        const reply = await f[adapter](extract, { url, sendToChat: value, caption: '配文', throughSeq: 10, atUserId: '2', replyToMessageId: 3 });
        const { body, headers, route } = f.requests.at(-1);
        assert.ok(route.endsWith('/api/socialV2/extract-and-send-video'));
        assert.equal(headers['x-agent-token'], token);
        assert.equal(body.sendToChat, sent);
        assert.equal(body.caption, sent ? '配文' : undefined);
        if (!sent) assert.deepEqual(body, { key, url, sendToChat: false });
        if (adapter === 'mcp') {
          const text = reply.content[0].text;
          assert.equal(isSuppressedSendToolResult(text, 'mcp__onebot__' + extract), !sent);
          assert.equal(text.includes('read_file'), !sent);
          assert.equal(text.includes(preview.filePath), !sent);
          assert.doesNotMatch(text, /private-cache-id|private-media|bound-test-message/);
        } else {
          assert.equal(reply.sent, sent);
          assert.equal(reply.visual, 'none');
          assert.equal(reply.title, preview.title);
          assert.equal(reply.cached, true);
          assert.match(reply.note, /未读取/);
          assert.doesNotMatch(JSON.stringify(reply), /controlled\.mp4|private-cache-id|private-media|bound-test-message|read_file/);
        }
      }
    }
  });

  test(adapter + ' 微信默认仍发送，可显式要求只看', async () => {
    for (const key of ['wechat:group:101', 'wechat:private:102']) {
      const f = fixture(key);
      await f[adapter](extract, { url });
      assert.equal(f.requests.at(-1).body.sendToChat, true);
      await f[adapter](extract, { url, sendToChat: false });
      assert.equal(f.requests.at(-1).body.sendToChat, false);
      await f[adapter](digest, { target, summary });
      assert.equal(f.requests.at(-1).body.includeVideo, undefined);
      await f[adapter](digest, { target, summary, includeVideo: false });
      assert.equal(f.requests.at(-1).body.includeVideo, false);
    }
  });

  test(adapter + ' QQ 省流默认无视频，补发参数一致，查询不重发', async () => {
    const f = fixture('qq:group:42');
    for (const flag of [undefined, false, 'true', 'false', null, 1, true]) {
      await f[adapter](digest, { target, summary, includeVideo: flag, videoOnly: 'true' });
      const { body, route } = f.requests.at(-1);
      assert.ok(route.endsWith('/api/socialV2/send-bili-digest-forward'));
      assert.equal(body.includeVideo, flag === true);
      assert.equal(body.videoOnly, undefined);
    }
    await f[adapter](digest, { target, videoOnly: true });
    assert.equal(f.requests.at(-1).body.videoOnly, true);
    assert.equal(f.requests.at(-1).body.includeVideo, true);
    const count = f.requests.length;
    await f[adapter](digest, { target, videoOnly: true, includeVideo: false });
    await f[adapter](digest, { target, videoOnly: 'true' });
    assert.equal(f.requests.length, count);
    await f[adapter](digest, { taskId: 'bd_test', videoOnly: true, includeVideo: true });
    const query = f.requests.at(-1).body;
    assert.equal(query.taskId, 'bd_test');
    assert.equal(query.includeVideo, false);
    assert.equal(query.videoOnly, undefined);
  });
}

test('外部聊天的 B 站资料仅携带文字，过滤嵌套缓存、凭据、媒体和错误', async () => {
  const f = fixture('qq:private:1', {
    ...preview, bvid: target, url: 'https://www.bilibili.com/video/' + target, title: '示例', watchNote: '已有笔记',
    subtitle: { lines: ['[00:01] 开场', token], filePath: preview.filePath },
    video: { filePath: preview.filePath }, visual: { base64: 'private-media' }, owner: { name: 'UP', token },
    comments: [{ message: '热评', pictures: [preview] }, { message: preview.filePath }, { message: 'Bearer private-media' }],
    items: [{ bvid: target, title: '示例', token, filePath: preview.filePath }],
  });
  const data = await f.api('bili_read_video', { bvid: target, visual: 'native' });
  assert.equal(new URL(f.requests[0].route).searchParams.get('visual'), 'none');
  assert.equal(data.title, '示例');
  assert.equal(data.subtitle.lines[0], '[00:01] 开场');
  assert.equal(data.watchNote, '已有笔记');
  assert.equal(data.comments[0].message, '热评');
  assert.equal(data.visual, 'none');
  const items = await f.api('bili_search_videos', { keyword: '示例' });
  assert.equal(items.items[0].bvid, target);
  const err = await fixture('qq:private:1', { ok: false, error: token + ' ' + preview.filePath }).api(extract, { url });
  assert.equal(err.ok, false);
  assert.doesNotMatch(JSON.stringify({ data, items, err }), /controlled\.mp4|private-cache-id|private-media|bound-test-message/);
});

test('OpenAI、Gemini 和原生 MCP 都声明布尔参数，工具开关生效', () => {
  const f = fixture('qq:group:1');
  const openAi = toOpenAiToolsPayload(f.external.tools).map(x => x.function);
  const gemini = toGeminiToolsPayload(f.external.tools)[0].functionDeclarations;
  for (const [name, flag] of [[extract, 'sendToChat'], [digest, 'includeVideo'], [digest, 'videoOnly']]) {
    assert.equal(openAi.find(x => x.name === name).parameters.properties[flag].type, 'boolean');
    assert.equal(gemini.find(x => x.name === name).parameters.properties[flag].type, 'BOOLEAN');
    const schema = f.registrations.get(name).schema[flag];
    assert.equal(schema.safeParse('true').success, false);
    assert.equal(schema.safeParse(true).success, true);
  }
  const off = fixture('qq:group:2', null, { socialV2: { tools: { sendExtractedVideo: false } } });
  assert.equal(off.registrations.has(extract), false);
  assert.equal(off.registrations.has(digest), false);
  const { matchedTools } = sniffExternalToolIntents('请回传这个 B站视频 ' + target, { hasBridgeSessionAuth: true });
  assert.ok(matchedTools.has(extract));
});

test('查询待投递的省流任务保留进度，原始视频缓存和投递错误不出现在模型回执中', async () => {
  const f = fixture('qq:group:23', {
    ...preview, taskId: 'bd_test', status: 'in_progress', pendingDelivery: true, videoQueued: true,
    videoError: preview.filePath, videoSkippedReason: token,
  });
  for (const api of ['mcp', 'api']) {
    const result = await f[api](digest, { taskId: 'bd_test' });
    const receipt = api === 'mcp' ? JSON.parse(result.content[0].text) : result;
    assert.equal(receipt.pendingDelivery, true);
    assert.equal(receipt.videoQueued, true);
    assert.equal(receipt.taskId, 'bd_test');
    assert.doesNotMatch(JSON.stringify(receipt), /controlled\.mp4|private-media|bound-test-message|private-cache-id/);
  }
});

test('外部 auto 菜单覆盖 B 站原片回传、受支持的社交分享与 MP4 直链', () => {
  const menu = (plain, hasBridgeSessionAuth = true, guide = '') => {
    const snapshot = JSON.stringify({ messages: [{ plain, isSelf: false, atSelf: true }] });
    const { matchedTools } = sniffExternalToolIntents(guide + '【本次消息快照】\n' + snapshot, { hasBridgeSessionAuth });
    return buildDefaultExternalChatToolset({
      sessionKey: 'qq:group:42', boundToken: token, bridgeControlUrl: 'http://127.0.0.1:3120',
      intentFilter: matchedTools, fetchImpl: () => assert.fail('选择菜单不应请求网络'),
    }).tools.map(t => t.name);
  };
  const bili = 'https://www.bilibili.com/video/BV1xx411c7mu';
  const guided = (send, digest) => qqVideoGuide({ bili: true, send, watch: true }, 'qq:group:42', '', true, digest);
  assert.ok(menu('猫猫，把上一条发群里', true, guided(true, false)).includes(extract));
  assert.ok(!menu('猫猫，把上一条发群里', false, guided(true, false)).includes(extract));
  assert.ok(!menu('把视频发群里 ' + bili, true, guided(true, true)).includes(extract));
  assert.ok(!menu('把视频发群里 ' + bili, true, guided(false, false)).includes(extract));
  for (const href of [bili, 'https://b23.tv/xyz', 'https://bili2233.cn/xyz']) {
    for (const request of ['请把原视频发给我', '发群里', '把视频提取发来', '请发一下视频文件']) {
      assert.ok(menu(request + ' ' + href).includes(extract), request + ' ' + href);
    }
    const watch = menu('帮我看看 ' + href);
    assert.ok(watch.includes('bili_read_video'));
    assert.ok(!watch.includes(extract));
    assert.ok(!menu('看看视频，别把原片发给我 ' + href).includes(extract));
    assert.ok(!menu('把视频总结发给我 ' + href).includes(extract));
  }
  for (const href of ['https://media.example.org/file.mp4?size=1', 'https://media.example.org/file.MP4',
    'https://fxtwitter.com/mock/status/1', 'https://vxtwitter.com/mock/status/2', url]) {
    assert.ok(menu('请看 ' + href).includes(extract), href);
    assert.ok(!menu('请看 ' + href, false).includes(extract));
  }
  for (const href of ['https://media.example.org/page?name=clip.mp4', 'https://media.example.org/pic.png',
    'https://fxtwitter.com.example.org/user/status/1', 'https://media.example.org/file.mp4.html',
    'https://media.example.org:8443/file.mp4', '帮我找 B 站最近的热评']) {
    assert.ok(!menu('请看 ' + href).includes(extract), href);
  }
});
