import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { resolveQqVideoTurn } from '../src/bridge/qq-video-turn.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { parseCqCodeToSegments } from '../src/onebot-client.js';

const link = 'https://clip.example.test/one.mp4';
const command = '.提取视频 ' + link;
const text = value => ({ type: 'text', data: { text: value } });
const mention = qq => ({ type: 'at', data: { qq } });
const reply = id => ({ type: 'reply', data: { id } });
const card = {
  type: 'json',
  data: { data: JSON.stringify({ meta: { news: { title: command, jumpUrl: link } } }) },
};

function setup(t, onFetch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-video-command-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = { ownerQQ: '11111', socialV2: {
    tools: { sendExtractedVideo: true }, factCheck: { enabled: false },
    idiomAnalyzer: { enabled: false }, memoryV2: { enabled: false },
  } };
  const st = { recentMessages: [], unread: [], bootstrapSent: true };
  const sent = [], videos = [], requests = [], wakes = [];
  const shared = {
    getSocialV2State: () => st, getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ paused: false, conversations: new Map([['qq:group:12345', st], ['qq:private:22222', st]]) }),
    convKey: (kind, id, channel) => [channel, kind, id].join(':'),
    getSelfUserId: () => '88888', saveSocialV2State: () => {},
  };
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    ...shared, cfg, seenMessageIds: new Set(), isOwnerQqSessionKey: () => false,
    rememberSeenForwardIds: (_key, ids) => ids,
  });
  const { handleRecallNotice } = createMuxPendingAndNoticeHelpers({
    ...shared, canonicalV2Key: key => key, replyInfoCache: new Map(), messageMediaStore: new Map(),
    seenForwardIds: new Map(), log: () => {},
  });
  const { handleIncoming, recallIncoming } = createIncomingCommandAndChatHandler({
    ...shared, appendSocialV2Message, ROOT: root, STATE_DIR: root,
    MAX_MEDIA_COUNT: 4, MAX_MEDIA_STORE_PER_KEY: 50,
    getCfg: () => cfg,
    getSelfDisplayName: () => '助手', getBot: () => null, getWechatBot: () => null,
    wechatHealth: {}, sessionTransportMap: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() },
    messageMediaStore: new Map(), pending: new Map(), factCheckAutoCooldown: new Map(),
    modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    resolveGroupMemberName: async () => '群友 ' + command,
    resolveReplyInfo: async (_kind, _id, msgId) => ({
      userId: msgId === 'bot' ? '88888' : '99999', text: command, sender: '原作者',
    }),
    extractMediaFromSegments: () => [], readRoleState: () => ({}),
    sendToQQ: async (_key, value) => { sent.push(value); return true; },
    socialVideoLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    socialVideoFetchFn: async url => {
      requests.push(url);
      await onFetch?.();
      return { statusCode: 200, buffer: Buffer.concat([
        Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'), Buffer.alloc(400),
      ]) };
    },
    sendExtractedVideoV2: async (key, file, options) => {
      assert.ok(fs.statSync(file).size > 256);
      videos.push({ key, options });
    },
    lastSendSucceeded: () => true, recordSentMessagesV2: () => {},
    readThroughSeqV2: state => state.lastUnreadSeq,
    acknowledgeMessagesV2: (state, seq) => { state.unread = state.unread.filter(m => m.seq > seq); },
    resolveSessionWakeOverrideV2: () => null, feedSlangWindow: () => {}, isGroupMutedNow: () => false,
    repeatChain: { observe: () => ({ shouldRepeat: false }) }, hasAtAllWithoutExplicitSelf: () => false,
    evaluateWakeTriggerV2: key => { wakes.push(key); return null; },
    scheduleWakeV2: key => wakes.push(key), extendPendingMessageMergeV2: () => false,
    sanitizeDisplayName: v => String(v ?? '').trim(), appendActivity: () => {}, log: () => {},
  });
  let messageId = 1000;
  async function receive(message, extra = {}) {
    const kind = extra.message_type ?? 'group';
    const event = {
      post_type: 'message', message_type: kind, group_id: 12345, self_id: 88888, user_id: 22222,
      message_id: ++messageId, sender: { nickname: '普通用户' }, message, ...extra,
    };
    await handleIncoming(kind, kind === 'group' ? event.group_id : event.user_id, event, cfg,
      { liveOneBot: event._channel !== 'wechat' && event.post_type === 'message' });
    return st.recentMessages.find(m => m.messageId === String(event.message_id));
  }
  function recall(id, extra = {}) {
    const notice = { notice_type: 'group_recall', group_id: 12345, message_id: id, ...extra };
    recallIncoming(notice);
    return handleRecallNotice(notice);
  }
  return { cfg, st, receive, recall, handleRecallNotice, sent, videos, requests, wakes };
}

test('QQ retains only top-level typed text as non-persistent video request evidence', async t => {
  const { receive, st, videos, sent, requests } = setup(t);
  const msg = await receive([reply('other'), mention(33333), text(' 帮我'), card, text('看看 ')]);
  assert.equal(msg.videoRequestText, ' 帮我看看 ');
  assert.equal(msg.atOther, true);
  assert.equal(msg.videoAtQuotedAuthorOnly, undefined);
  assert.equal(msg.atSelf, undefined);
  assert.equal(msg.quotedMessageId, 'other');
  assert.match(msg.text, /引用 原作者/);
  assert.match(msg.plain, /@群友/);
  assert.match(msg.plain, /提取视频/);
  assert.equal(st.unread.at(-1), msg);
  assert.deepEqual(msg.videoRequestTargets, [link]);
  assert.doesNotMatch(JSON.stringify(st), /"videoRequestText"|"videoRequestTargets"|"atOther"/);
  assert.deepEqual([requests, videos, sent], [[], [], []]);
});

test('QQ marks only automatic mentions of the quoted author, without persisting that evidence', async t => {
  const { receive, st } = setup(t);
  const source = await receive([card], { user_id: 33333 });
  const msg = await receive([reply(source.messageId), mention(33333), text('助手，帮我看看')]);
  assert.equal(msg.atOther, true);
  assert.equal(msg.videoAtQuotedAuthorOnly, true);
  assert.equal(Object.getOwnPropertyDescriptor(msg, 'videoAtQuotedAuthorOnly').enumerable, false);
  const decide = message => resolveQqVideoTurn({
    key: 'qq:group:12345', st, triggerSeq: message.seq, selfNames: ['助手'],
    snapshot: { messages: JSON.parse(JSON.stringify(st.unread)) },
  });
  assert.equal(decide(msg).watch, true);
  const send = await receive([reply(source.messageId), mention(33333), text('助手，请回传原视频')]);
  assert.equal(decide(send).send, false);
  for (const segments of [
    [mention(33333)], [reply(source.messageId), mention(44444)],
    [reply(source.messageId), mention(33333), mention(44444)],
    [reply(source.messageId), mention(33333), mention(88888)],
  ]) {
    const other = await receive([...segments, text('助手，帮我看看')]);
    assert.equal(Object.hasOwn(other, 'videoAtQuotedAuthorOnly'), false);
  }
  assert.doesNotMatch(JSON.stringify(st), /"videoAtQuotedAuthorOnly"/);
});

test('QQ stops an in-flight direct command when the requester recalls it, even on download error', async t => {
  for (const fail of [false, true]) {
    const { receive, recall, requests, videos, sent, st } = setup(t, () => {
      recall(2000, { notice_type: 'friend_recall', group_id: undefined, user_id: 22222 });
      if (fail) throw new Error('download failed after recall');
    });
    const msg = await receive([text(command)], { message_type: 'private', message_id: 2000 });
    assert.equal(msg.recalled, true);
    assert.deepEqual(st.unread.at(-1), msg);
    assert.deepEqual(requests, [link]);
    assert.deepEqual([videos, sent], [[], []]);
  }
});

test('QQ rechecks the stored quoted row when a recall replaces it during a download', async t => {
  const { receive, handleRecallNotice, requests, videos, sent, st } = setup(t, () => {
    handleRecallNotice({ notice_type: 'group_recall', group_id: 12345, message_id: source.messageId });
  });
  const source = await receive([card], { user_id: 33333 });
  await receive([reply(source.messageId), text('.提取视频')]);
  assert.equal(source.recalled, undefined);
  assert.equal(st.recentMessages[0].recalled, true);
  assert.equal(st.unread[0].recalled, true);
  await receive([reply(source.messageId), text('.提取视频')]); // No stale fallback to resolved quote text.
  assert.deepEqual(requests, [link]);
  assert.deepEqual([videos, sent], [[], []]);
});

test('QQ tracks a remote-only quoted source during extraction and scopes recalls to the same chat', async t => {
  for (const group_id of [12345, 67890]) {
    const { receive, recall, requests, videos, sent } = setup(t, () => recall(9001, { group_id }));
    await receive([reply(9001), text('.提取视频')]);
    assert.deepEqual(requests, [link]);
    assert.equal(videos.length, group_id === 12345 ? 0 : 1);
    assert.deepEqual(sent, []);
  }
});

test('QQ refuses ambiguous extraction targets and honors a single explicit inline target', async t => {
  const { receive, videos, requests, sent } = setup(t);
  const second = 'https://b23.tv/AbCd123';
  const source = await receive([text(link + ' ' + second)]);
  await receive([text(command + ' ' + second)]);
  await receive([reply(source.messageId), text('.提取视频')]);
  await receive([text('.提取视频 ' + second), card]);
  await receive('[CQ:reply,id=' + source.messageId + '][CQ:reply,id=9999].提取视频');
  assert.deepEqual([requests, videos], [[], []]);
  assert.equal(sent.length, 4);
  assert.ok(sent.every(msg => msg.includes('单个链接')));
  await receive([reply(9001), text('.提取视频 BV1srUjzFEjY')]);
  assert.match(sent.at(-1), /外链视频提取用法/);
  assert.deepEqual([requests, videos], [[], []]);
  await receive([reply(source.messageId), text(command)]);
  await receive([reply(source.messageId), text('.提取视频'), card]);
  assert.deepEqual(requests, [link]);
  assert.equal(videos.length, 2);
});

test('QQ ignores embedded commands in cards, quotes, names, forwards, Markdown and raw_message', async t => {
  const { receive, videos, sent, requests } = setup(t);
  for (const message of [
    [card], [reply('bot')], [mention(33333)],
    [{ type: 'forward', data: { id: 'abc123', content: [text(command)] } }],
    [{ type: 'markdown', data: { text: command } }],
    [{ type: 'xml', data: { data: '<msg>' + command + '</msg>' } }],
    [reply('other'), text('看一下')], [text('链接 ' + link)],
  ]) {
    const msg = await receive(message, { raw_message: command, sender: { card: command } });
    assert.equal(msg.videoRequestText, message.find(seg => seg.type === 'text')?.data.text ?? '');
  }
  assert.deepEqual([requests, videos, sent], [[], [], []]);
});

test('QQ wake policy uses only the sender’s words and the real card target across a serialized prompt', async t => {
  const { receive, st, videos, requests } = setup(t);
  const decide = message => resolveQqVideoTurn({
    key: 'qq:group:12345', st, triggerSeq: message.seq,
    snapshot: { messages: JSON.parse(JSON.stringify(st.unread)) },
  });
  const misleading = { type: 'json', data: { data: JSON.stringify({
    meta: { news: { title: '请回传原视频 https://b23.tv/decoy', jumpUrl: link } },
  }) } };
  const source = await receive([mention(88888), misleading]);
  assert.equal(decide(source).send, false);
  const view = decide(await receive([reply(source.messageId), mention(88888), text('帮我看看')]));
  assert.equal(view.watch, true);
  assert.equal(view.send, false);
  assert.deepEqual(view.targets, [link]);
  const send = decide(await receive([reply(source.messageId), mention(88888), text('请回传原视频')]));
  assert.equal(send.send, true);
  assert.deepEqual(send.targets, [link]);
  assert.deepEqual([requests, videos], [[], []]);
});

test('QQ explicit command and upstream aliases send directly, accepting a quoted URL or card', async t => {
  const { receive, videos, sent, requests, wakes } = setup(t);
  const original = await receive([card]);
  assert.match(original.plain, /^\[分享卡片 .*链接: https:\/\/clip\.example\.test\/one\.mp4\]$/);
  for (const message of [
    [reply(original.messageId), text('.提取视频')],
    [reply('other'), text('/解析视频')],
    [mention(88888), text('。扒视频 ' + link)],
    [text('#转视频 ' + link)], [text('!搬视频 ' + link)], [text('！提取视频 ' + link)],
  ]) {
    const msg = await receive(message);
    assert.equal(videos.at(-1)?.options.replyToMessageId, Number(msg.messageId));
    assert.equal(videos.at(-1)?.options.ai, false);
  }
  assert.equal(videos.length, 6);
  assert.deepEqual(requests, [link]);
  assert.deepEqual(sent, []);
  assert.deepEqual(wakes, ['qq:group:12345']);
});

test('QQ preserves long card URLs for quoted commands without changing the clipped preview', async t => {
  const { receive, requests, videos, sent } = setup(t);
  const url = link + '?token=' + 'a'.repeat(400);
  const value = { meta: { news: {
    title: '长标题'.repeat(60), desc: '摘要'.repeat(80), jumpUrl: url,
  } } };
  const original = await receive([{ type: 'json', data: { data: JSON.stringify(value) } }]);
  assert.equal(original.videoRequestText, '');
  assert.deepEqual(original.videoRequestTargets, [url]);
  assert.ok(!original.plain.includes('clip.example.test'));
  const cmd = await receive([reply(original.messageId), mention(22222), text('.提取视频')]);
  assert.deepEqual(cmd.videoRequestTargets, []);
  assert.equal(cmd.atOther, true);
  assert.equal(cmd.videoAtQuotedAuthorOnly, true);
  assert.deepEqual(requests, [url]);
  assert.equal(videos.length, 1);
  assert.deepEqual(sent, []);
});

test('QQ trusts structured card links, never a Bili ID or URL inside a title, preview or nested quote', async t => {
  const { receive, requests, videos, sent } = setup(t);
  const decoy = 'https://www.bilibili.com/video/BV1srUjzFEjY';
  const json = obj => ({ type: 'json', data: { data: JSON.stringify(obj) } });
  const xml = data => ({ type: 'xml', data: { data } });
  for (const seg of [
    json({ meta: { news: { title: decoy, desc: command } } }),
    json({ app: 'com.tencent.multimsg', meta: { detail: { resid: 'aa', news: [{ text: link }] } } }),
    xml('<msg><title>' + decoy + '</title><summary>' + link + '</summary></msg>'),
    xml('<msg brief="引用 url=\'' + link + '\'"><title>标题</title></msg>'),
    xml('<msg action="viewMultiMsg" url="' + link + '"></msg>'),
  ]) {
    const original = await receive([seg]);
    assert.deepEqual(original.videoRequestTargets, []);
    await receive([reply(original.messageId), text('.提取视频')]);
  }
  assert.deepEqual([requests, videos], [[], []]);
  assert.ok(sent.every(v => /外链视频提取用法/.test(v)));
  const correct = await receive([
    json({ meta: { news: { title: decoy, jumpUrl: link } } }),
    xml('<msg url="' + link + '"><title>' + decoy + '</title></msg>'),
    xml('<msg url="https://b23.tv/AbCd123"><title>标题</title></msg>'),
  ]);
  assert.deepEqual(correct.videoRequestTargets, [link, 'https://b23.tv/AbCd123']);
  const mini = await receive([json({ meta: { detail_1: {
    qqdocurl: 'https://b23.tv/AbCd123', pagepath: 'pages/video/video.html?bvid=BV1srUjzFEjY&p=2',
  } } })]);
  assert.deepEqual(mini.videoRequestTargets, [decoy + '?p=2']);
});

test('QQ skips echoes, conflicting senders and duplicate delivery of an explicit command', async t => {
  const { receive, requests, videos } = setup(t);
  for (const extra of [{ post_type: 'message_sent' }, { user_id: 88888 }, { sender: { user_id: 33333 } }]) {
    const msg = await receive([text(command)], extra);
    assert.equal(Object.hasOwn(msg, 'videoRequestText'), false);
    assert.equal(Object.hasOwn(msg, 'videoRequestTargets'), false);
  }
  assert.deepEqual([requests, videos], [[], []]);
  await receive([text(command)], { message_id: 2020 });
  await receive([text(command)], { message_id: 2020 });
  assert.equal(videos.length, 1);
});

test('QQ command boundaries and missing links preserve ordinary chat and usage help', async t => {
  const { cfg, receive, videos, sent, requests } = setup(t);
  for (const phrase of ['提取视频 ', '示例 .提取视频 ', '.提取视频吗 ', '「.提取视频」 ', '只看，不要回传 ']) {
    await receive([text(phrase + link)]);
  }
  await receive([text('/提取视频')]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /外链视频提取用法/);
  cfg.socialV2.tools.sendExtractedVideo = false;
  await receive([text(command)]);
  assert.deepEqual([requests, videos], [[], []]);
});

test('QQ at-other suppresses direct transfer unless the bot is also addressed', async t => {
  const { receive, videos, requests } = setup(t);
  await receive([mention(33333), text(command)]);
  await receive([mention('all'), text(command)]);
  assert.deepEqual([requests, videos], [[], []]);
  const both = await receive([mention(33333), mention('88888'), text(command)]);
  assert.equal(both.atSelf, true);
  assert.equal(both.atOther, true);
  const quoted = await receive([reply('bot'), mention(33333), text('.提取视频')]);
  assert.equal(quoted.quoteTargetIsSelf, true);
  assert.equal(videos.length, 2);
});

test('QQ 8000-character boundary is checked before trimming or truncating a split request', async t => {
  const { receive, videos, requests } = setup(t);
  const full = command.padEnd(8000);
  const tooLong = await receive([text(full), text('别发')]);
  assert.equal(tooLong.videoRequestText, '');
  assert.match(tooLong.plain, /提取视频/);
  assert.deepEqual([requests, videos], [[], []]);
  const valid = await receive([text(full.slice(0, 2)), text(full.slice(2))]);
  assert.equal(valid.videoRequestText, full);
  assert.equal(videos.length, 1);
});

test('QQ string format handles normal text, CQ segments and the transport-normalized equivalent', async t => {
  const { receive, videos, requests } = setup(t);
  for (const raw of ['[CQ:markdown,text=' + command + ']', '[CQ:at,qq=33333]' + command]) {
    for (const message of [raw, parseCqCodeToSegments(raw)]) {
      const msg = await receive(message);
      assert.equal(msg.videoRequestText, raw.includes(':at,') ? command : '');
      assert.equal(Boolean(msg.atOther), raw.includes(':at,'));
    }
  }
  assert.deepEqual([requests, videos], [[], []]);
  const msg = await receive(command, { message_type: 'private' });
  assert.equal(msg.videoRequestText, command);
  assert.equal(videos[0]?.key, 'qq:private:22222');
  await receive(parseCqCodeToSegments('[CQ:reply,id=other].提取视频'));
  const original = await receive([card]);
  await receive('[CQ:reply,id=' + original.messageId + '].提取视频');
  assert.equal(videos.length, 3);
});

test('WeChat retains its existing command path and receives no QQ-only metadata', async t => {
  const { receive, videos } = setup(t);
  const msg = await receive([text(command)], { _channel: 'wechat' });
  assert.equal(Object.hasOwn(msg, 'videoRequestText'), false);
  assert.equal(Object.hasOwn(msg, 'videoRequestTargets'), false);
  assert.equal(Object.hasOwn(msg, 'atOther'), false);
  assert.equal(Object.hasOwn(msg, 'videoAtQuotedAuthorOnly'), false);
  assert.equal(videos[0]?.key, 'wechat:group:12345');
});
