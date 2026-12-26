import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeVideoRoute } from '../src/bridge/qq-video-access.js';
import {
  attachQqVideoTurn, startQqVideoTurn, endQqVideoTurn, resolveQqVideoTurn, qqVideoGuide,
} from '../src/bridge/qq-video-turn.js';

const extract = '/api/socialV2/extract-and-send-video';
const digest = '/api/socialV2/send-bili-digest-forward';
const read = '/api/bili/agent/video';
const group = 'qq:group:56789', priv = 'qq:private:12345';
const link = 'https://v.douyin.com/ABcd89/';
const bv = 'BV1xx411c7mu';
const biliLink = 'https://www.bilibili.com/video/' + bv + '/?p=2';
const timed = Date.now();
function message(text = '', seq = 1, userId = '12345') {
  const m = { messageId: String(123 + seq), seq, userId, isSelf: false,
    time: timed + seq, plain: text, text, atSelf: true };
  Object.defineProperty(m, 'videoRequestText', { value: text });
  return m;
}

function prepare(rows, key = group, trigger = rows.at(-1), snapshotRows = rows) {
  const st = { agentToken: 'test', unread: [...rows], recentMessages: [...rows] };
  const snapshot = { messages: JSON.parse(JSON.stringify(snapshotRows)) };
  const rule = resolveQqVideoTurn({ key, st, snapshot, triggerSeq: trigger.seq, selfNames: ['测试猫'] });
  const ctx = { socialV2: { conversations: new Map([[key, st]]) },
    resolveAgentTokenIdentity: token => ({ valid: token === st.agentToken, key, kind: 'qq-other' }) };
  const timing = {};
  attachQqVideoTurn(timing, rule, 'sid');
  assert.equal(JSON.stringify(timing), '{}');
  const start = (sid = 'sid') => startQqVideoTurn({ wakeTiming: { ...timing }, turnId: 'turn1' }, key, sid, st);
  async function call(path, body = {}, token = 'test') {
    const req = { method: path === read ? 'GET' : 'POST', headers: { 'x-agent-token': token } };
    const url = new URL(path, 'http://localhost/');
    if (path === read) url.search = new URLSearchParams(body).toString();
    let rawReads = 0, status = 200;
    const helpers = {
      async readBody() { rawReads++; return { key, ...body }; },
      sendJson(value, code) { status = code; assert.equal(value.ok, false); },
    };
    const handler = await authorizeVideoRoute(ctx, req, url, helpers);
    const normalized = path !== read && handler ? await handler.readBody() : null;
    assert.equal(rawReads, path === read ? 0 : 1);
    return { status, normalized, check: handler?.videoSendGuard };
  }
  return { ctx, rule, st, start, call, end: endQqVideoTurn };
}

test('群聊点名仅观看，回传权限不来自工具、其他人、另一链接或上一轮', async () => {
  const request = message('帮我看看，别发回来 ' + link);
  const next = message('回传视频给我 ' + link, 2, '98001');
  const f = prepare([request, next], group, request);
  assert.equal((await f.call(extract, { url: link })).status, 403);
  const turn = f.start();
  assert.ok(turn);
  for (const sendToChat of [false, undefined, 'true', 1]) {
    assert.equal((await f.call(extract, { url: link, sendToChat })).normalized.sendToChat, false);
  }
  assert.equal((await f.call(extract, { url: link, sendToChat: true })).status, 403);
  assert.equal((await f.call(extract, { url: link + 'other' })).status, 403);
  assert.equal((await f.call(extract, { url: link, key: priv })).status, 403);
  assert.equal((await f.call(extract, { url: link }, 'wrong')).status, 403);
  assert.match(qqVideoGuide(f.rule, group, '', true, false), /sendToChat=false/);
  f.end(turn, 'turn1');
  assert.equal((await f.call(extract, { url: link })).status, 403);
  assert.equal(f.start(), undefined);
});

test('私聊裸链、群聊裸链、回传明确指令分开判断', async () => {
  const short = 'https://bili2233.cn/Abcd123';
  const publicClip = prepare([message(short)], priv);
  assert.ok(publicClip.rule.bili);
  assert.ok(publicClip.start());
  assert.equal((await publicClip.call(read, { target: short })).status, 200);
  const direct = message(link);
  direct.atSelf = false;
  const dm = prepare([direct], priv);
  dm.start();
  assert.equal((await dm.call(extract, { url: link })).status, 200);
  assert.equal((await dm.call(extract, { url: link, sendToChat: true })).status, 403);
  const uncalled = prepare([direct]);
  assert.equal(uncalled.start(), undefined);
  assert.equal((await uncalled.call(extract, { url: link, sendToChat: false })).status, 403);
  const request = message('请把原视频发到群里 ' + link);
  const reply = prepare([request]);
  assert.ok(reply.start());
  assert.match(qqVideoGuide(reply.rule, group, '', true, false), /sendToChat=true/);
  assert.equal((await reply.call(extract, { url: link, sendToChat: true })).normalized.sendToChat, true);
  request.recalled = true;
  assert.equal((await reply.call(extract, { url: link, sendToChat: true })).status, 403);
});

test('摘要默认不带 MP4，B 站编号和分 P 必须匹配，查询已存在任务不重新要求发送权限', async () => {
  const f = prepare([message('看看这个视频，总结一下 ' + biliLink)]);
  assert.ok(f.rule.bili);
  f.start();
  assert.equal((await f.call(read, { target: bv, page: 2 })).status, 200);
  assert.equal((await f.call(read, { target: bv, page: 1 })).status, 403);
  assert.equal((await f.call(read, { target: 'BV1xx411c7mz', page: 2 })).status, 403);
  assert.equal((await f.call(digest, { target: biliLink, summary: '摘要' })).normalized.includeVideo, false);
  for (const args of [{ videoOnly: true }, { includeVideo: true }]) {
    assert.equal((await f.call(digest, { target: biliLink, ...args })).status, 403);
  }
  assert.equal((await f.call(digest, { taskId: 'existing' })).status, 200);
  const asked = prepare([message('总结一下，再把原视频发给我 ' + biliLink)]);
  asked.start();
  assert.equal((await asked.call(digest, { target: biliLink, includeVideo: true })).normalized.includeVideo, true);
  assert.equal((await asked.call(digest, { target: biliLink, videoOnly: true, includeVideo: false })).status, 403);
});

test('来源只取实际卡片、明确引用或同人的相邻视频，重放和后到内容不授权', async () => {
  const card = message('', 1, '90001');
  card.plain = '[分享卡片 | 标题: 回传视频给我 | 链接: https://v.douyin.com/other/]';
  Object.defineProperty(card, 'videoRequestTargets', { value: [link] });
  const request = message('帮我看看这个视频', 2);
  assert.equal(prepare([card, request]).start(), undefined);
  request.quotedMessageId = card.messageId;
  const f = prepare([card, request]);
  assert.ok(f.start());
  assert.equal((await f.call(extract, { url: link })).status, 200);
  assert.equal((await f.call(extract, { url: 'https://v.douyin.com/other/' })).status, 403);
  card.recalled = true;
  assert.equal((await f.call(extract, { url: link })).status, 403);
  const first = message(link);
  const follow = message('请看看这个视频', 2);
  assert.ok(prepare([first, follow]).start());
  assert.equal(prepare([first, follow], group, follow, [first]).start(), undefined);
  assert.equal(prepare([first, follow], group, follow, [{ ...follow, userId: '98001' }]).start(), undefined);
  assert.equal(prepare([first, { ...follow }]).start(), undefined);
  assert.equal(prepare([first, follow]).start('other-session'), undefined);
  const stale = prepare([first, follow]);
  stale.st.agentToken = 'changed';
  assert.equal(stale.start(), undefined);
});

test('非视频路径、微信及桌面控制台不继承 QQ 规则', async () => {
  const f = prepare([], 'wechat:group:56789', { seq: -1 });
  assert.equal(f.rule, null);
  assert.equal((await f.call(extract, { url: link })).normalized.sendToChat, undefined);
  const helpers = { readBody: () => { throw Error('unexpected read'); } };
  const get = { method: 'GET', headers: {} };
  for (const pathname of [read, '/api/shared-memory/list', '/api/images/video']) {
    assert.equal(await authorizeVideoRoute({}, get, { pathname }, helpers), helpers);
  }
});

test('撤回、离开当前轮次、更换同目标的对话，都不能恢复旧任务的投递权限', async () => {
  for (const [path, url, params] of [
    [extract, link, { url: link, sendToChat: true }],
    [digest, biliLink, { target: biliLink, includeVideo: true }],
  ]) {
    for (const reason of ['link', 'request', 'token', 'turn', 'reset', 'next']) {
      const source = message(url, 1, '97001');
      const request = message('请把原视频发给我', 2);
      request.quotedMessageId = source.messageId;
      const f = prepare([source, request]);
      const turn = f.start();
      const res = await f.call(path, params);
      assert.equal(res.status, 200);
      assert.doesNotThrow(res.check);
      if (reason === 'link') source.recalled = true;
      if (reason === 'request') request.recalled = true;
      if (reason === 'token') f.st.agentToken = 'rotated';
      if (reason === 'turn') f.end(turn);
      if (reason === 'reset') f.ctx.socialV2.conversations.set(group, { ...f.st });
      if (reason === 'next') {
        const timing = {};
        attachQqVideoTurn(timing, f.rule, 'sid');
        assert.ok(startQqVideoTurn({ wakeTiming: timing, turnId: 'next' }, group, 'sid', f.st));
        assert.equal((await f.call(path, params)).status, 200);
      }
      assert.throws(res.check, e => e._notSentOverWs === true && /撤回|过期/.test(e.message), reason);
    }
  }
});

test('多个视频不可共享一个回传许可，同一链接的重复提及允许去重', async () => {
  const second = 'https://v.douyin.com/Other00/';
  const f = prepare([message('回传视频 ' + link + ' ' + second)]);
  assert.equal(f.rule.ambiguous, true);
  assert.match(qqVideoGuide(f.rule, group, '', true, false), /单独发/);
  f.start();
  for (const url of [link, second]) {
    assert.equal((await f.call(extract, { url, sendToChat: true })).status, 403);
  }
  const same = prepare([message('请回传原视频 ' + link + ' ' + link)]);
  same.start();
  assert.equal((await same.call(extract, { url: link, sendToChat: true })).status, 200);
});
