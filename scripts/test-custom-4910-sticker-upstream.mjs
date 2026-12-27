import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createStickerCollectAndNotesRuntime } from '../src/bridge/sticker-collect-and-notes.js';
import { createStickerLibraryRuntime } from '../src/bridge/sticker-library-runtime.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { canonicalPlatformSessionKey, isGroupSessionKey, parsePlatformKey } from '../src/platform-key.js';
import { compactModelMessage, describeAge } from '../src/qq-model-view.js';
import {
  applyStickerNote, findSticker, getStickerPrivacyScope, normalizeNoteScope,
  normalizeStickerEntry, noteScopeVisible, stickerForScope,
} from '../src/sticker-lib.js';
import { tryDecodePngTo9x8Gray } from '../src/image-dhash-decoder.js';
import { compressImageForSticker } from '../src/media-normalize.js';
import { image } from './flow-test-fixture.mjs';

const dm = 'qq:private:31001', peer = 'qq:private:31002';
const group = 'qq:group:31001', otherGroup = 'qq:group:31002';
const wx = 'wechat:private:31001', wxGroup = 'wechat:group:31001';
const noop = () => {}, yes = () => true, no = () => false, empty = () => '';
const inbound = (seq, props = {}) => ({
  seq, messageId: 'img-' + seq, senderId: '31001', nickname: '小友', ts: Date.now(),
  text: '看这个', plain: '看这个', media: [{ kind: 'image' }], isSelf: false, ...props,
});

function fixture(t, { sticker = {}, rows = [inbound(1)], allowTool = yes, allowSession = yes } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hakimi-offline-stickers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = { socialV2: { enabled: true, sticker, wake: {}, voice: { ffmpegPath: join(dir, 'unused') } } };
  const conversations = new Map();
  function getSocialV2State(key) {
    if (!conversations.has(key)) {
      conversations.set(key, {
        unread: [...rows], recentMessages: [...rows], lastUnreadSeq: rows.at(-1)?.seq || 0,
        agentToken: 'test-' + key, pendingWakeTriggerSeq: 1, wakeConfig: { infinite: true }, sendTimes: [],
      });
    }
    return conversations.get(key);
  }

  // Simulate only OneBot storage and inbound bytes. The real collector, sync, scopes,
  // duplicate handling and tool routes operate on the same in-memory library.
  const uploaded = [];
  const png = Buffer.from(image, 'base64');
  assert.ok(tryDecodePngTo9x8Gray(png), 'fixture must decode in JS without FFmpeg');
  const bot = {
    isConnected: true,
    async request(action, params) {
      assert.equal(action, 'add_custom_face');
      assert.equal(params.file, 'base64://' + image);
      const id = 'face-' + (uploaded.length + 1);
      uploaded.push({ id, resId: id });
      return { status: 'ok', retcode: 0, data: { emoji_id: id } };
    },
    async call(action) {
      assert.equal(action, 'fetch_custom_face_detail');
      return uploaded.map(entry => ({ ...entry }));
    },
  };
  let entries = [];
  const common = {
    cfg, getCfg: () => cfg, getBot: () => bot, getSocialV2State, log: noop,
    canonicalV2Key: canonicalPlatformSessionKey, v2SessionAllowed: allowSession, v2ToolEnabled: allowTool,
    getStickerEntries: () => entries, setStickerEntries: next => { entries = next; },
    saveSocialV2State: noop, appendActivity: noop,
  };
  const library = createStickerLibraryRuntime({
    ...common, userStickersDir: join(dir, 'user'), builtinStickersDir: join(dir, 'builtin'),
    isStickerStoreWritable: no,
  });
  const collector = createStickerCollectAndNotesRuntime({
    ...common, ...library, applyStickerNote, findSticker, getStickerPrivacyScope, normalizeNoteScope,
    normalizeStickerEntry, noteScopeVisible, stickerForScope, captureSendGuard: () => noop,
    fetchOneBotImage: async () => ({ buffer: png }), compressImageForSticker,
  });
  const route = createSocialV2MediaRoutes({
    ...common, ...library, ...collector,
    agentTokenOk: (key, token) => token === getSocialV2State(key).agentToken,
  });
  async function post(path, key, body = {}, token = getSocialV2State(key).agentToken) {
    let response;
    const request = { method: 'POST', headers: { 'x-agent-token': token } };
    const handled = await route(request, {}, { pathname: '/api/socialV2/' + path }, {
      readBody: async () => ({ key, ...body }),
      sendJson: (data, status = 200) => { response = { data, status }; },
    });
    assert.equal(handled, true);
    assert.ok(response, path);
    return response;
  }
  const collect = (key, remark = '小鸟摇头', opts = {}) =>
    post('collect-sticker', key, { messageId: 'img-1', remark, tags: ['摇头'], ...opts });
  async function list(key) {
    const { data, status } = await post('sticker-list', key);
    assert.equal(status, 200, data.error);
    return data.stickers.map(entry => entry.id);
  }
  const socialV2 = { paused: false, conversations };
  const scheduler = createWakePromptAndScheduler({
    ...common, ...library, socialV2, getSocialV2: () => socialV2, getCurrentMode: () => 'reserved2',
    getSelfUserId: () => '99001', getSelfDisplayName: () => '小猫', getSelfNickname: () => '小猫',
    getSelfNickCandidates: () => ['小猫'], parsePlatformKey, isGroupSessionKey, compactModelMessage,
    describeAge, isSessionAllowedInCurrentMode: yes, allowed: yes, isOwnerQqSessionKey: no,
    isOwnerChatSessionKey: no, isOwnerPrivateSessionKey: no, isWechatKey: key => key.startsWith('wechat:'),
    getSlangEntries: () => [], wakeReasonSeq: () => 1, roleForWake: () => ({ full: false, text: '小猫' }),
    resolveSessionRole: () => '小猫', selfIdentityTextV2: empty, isCliProcessIdentityBound: yes,
    extractContextQueryV2: () => rows.at(-1)?.text || '', formatMemoryV2: empty,
    sqliteMemory: { buildPromptInjection: empty }, sharedMemory: { buildPromptInjection: empty },
    companionState: { buildPromptLine: empty },
    agyDailySchedule: { buildPromptInjection: empty, getActiveStudioLinkText: empty },
    groupStyleManager: { buildPromptInjection: empty }, ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: empty, formatInitialPromptV2: empty, replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: empty, findV2MessageBySeq: () => rows[0], selfRefShownSessions: new Set(),
    activeTurnReadOnlyLeases: new Map(), pendingWakeKeys: new Set(),
    hostLookupUsedKeys: new Set(), pendingFactCheckByKey: new Map(), pendingNcmEventByKey: new Map(),
  });
  const wake = key => scheduler.buildWakePromptV2(key, isGroupSessionKey(key) ? 'atMention' : 'private');
  return { wake, getSocialV2State, uploaded, post, collect, list, library, collector };
}

const hint = /【偷图小提醒】[^\n]*/;
test('非主人私聊默认鼓励挑有趣的图收藏，只提示本轮未读且非自己的最近两条，不自动上传', t => {
  const rows = [
    inbound(1), inbound(2), inbound(3), inbound(3),
    inbound(4, { isSelf: true }), inbound(5, { media: [] }), inbound(6, { messageId: '' }),
  ];
  const { wake, getSocialV2State, uploaded } = fixture(t, { rows });
  const line = wake(dm).match(hint)?.[0] || '';
  assert.match(line, /messageId=img-2, img-3[）)]/);
  assert.match(line, /qq_get_message_images.*鼓励.*qq_collect_sticker/);
  assert.match(line, /截图.*二维码.*广告.*不偷.*最多偷\s*1/);
  getSocialV2State(dm).unread = rows.slice(-3);
  assert.doesNotMatch(wake(dm), hint);
  assert.equal(uploaded.length, 0);
});

test('仅有图片或表情文字占位符时也能触发提示，普通文字和已读图片不触发', t => {
  const { wake, getSocialV2State } = fixture(t, { sticker: { privateStealHint: true } });
  const state = getSocialV2State(dm);
  for (const text of ['[图片]', '[动画表情]', '[表情]']) {
    state.unread = [inbound(2, { media: [], text, plain: text })];
    assert.match(wake(dm).match(hint)?.[0] || '', /messageId=img-2/, text);
  }
  state.unread = [inbound(3, { media: [], text: '图片很有趣' })];
  assert.doesNotMatch(wake(dm), hint);
  state.unread = [];
  assert.doesNotMatch(wake(dm), hint);
});

test('privateStealHint:false 仅关闭私聊提示，群聊提示和私聊显式收藏仍可用', async t => {
  const { wake, collect } = fixture(t, { sticker: { privateStealHint: false } });
  assert.doesNotMatch(wake(dm), hint);
  assert.match(wake(group), hint);
  const { status, data } = await collect(dm);
  assert.equal(status, 200, data.error);
});

test('私聊原会话可查可取，其他账号、群聊和同号跨平台都不能查取或改备注', async t => {
  const { collect, list, library, collector, uploaded } = fixture(t);
  const { data, status } = await collect(dm);
  assert.equal(status, 200, data.error);
  assert.equal(data.via, 'qq_official');
  assert.equal(getStickerPrivacyScope(data.sticker), 'private:31001');
  const id = data.emojiId;
  assert.deepEqual(await list(dm), [id]);
  for (const key of [group, otherGroup, peer, wx, wxGroup]) {
    assert.deepEqual(await list(key), [], key);
    await assert.rejects(library.getStickerImageData(id, key), /找不到表情/);
    assert.equal(collector.applyStickerNoteV2(id, '别人的备注', [], '', key), null);
  }
  assert.equal((await library.getStickerImageData(id, dm)).localNote, '小鸟摇头');
  assert.equal(uploaded.length, 1);
});

test('开启群间共享也不会把私聊图带进其他会话，同图在不同私聊分别收藏和去重', async t => {
  const { collect, list, uploaded, wake, getSocialV2State } = fixture(t, {
    sticker: { collect: { shareAcrossGroups: true } },
  });
  const first = await collect(dm, '私聊甲的小鸟');
  assert.equal(first.status, 200, first.data.error);
  assert.match(wake(dm), /私聊甲的小鸟/);
  for (const other of [peer, group, wx, wxGroup]) {
    assert.deepEqual(await list(other), []);
    assert.doesNotMatch(wake(other), /私聊甲的小鸟|face-1/);
  }
  const second = await collect(peer, '私聊乙的小鸟');
  assert.equal(second.status, 200, second.data.error);
  assert.equal(second.data.deduplicated, false);
  assert.notEqual(second.data.emojiId, first.data.emojiId);
  const repeat = await collect(peer, '私聊乙的小鸟');
  assert.equal(repeat.status, 200, repeat.data.error);
  assert.equal(repeat.data.deduplicated, true);
  assert.equal(repeat.data.emojiId, second.data.emojiId);
  assert.equal(getSocialV2State(peer).stickerCollectTimes.length, 1);
  assert.equal(uploaded.length, 2);
  assert.deepEqual(await list(dm), [first.data.emojiId]);
  assert.deepEqual(await list(peer), [second.data.emojiId]);
  assert.doesNotMatch(wake(dm), /私聊乙的小鸟/);
});

test('群聊保留原有提示和本群可见性，显式共享只扩展到同平台其他群', async t => {
  const sticker = { collect: {} };
  const { collect, list, wake, library } = fixture(t, { sticker });
  assert.match(wake(group), hint);
  const { status, data } = await collect(group, '群里的小鸟');
  assert.equal(status, 200, data.error);
  assert.equal(getStickerPrivacyScope(data.sticker), 'group:31001');
  assert.deepEqual(await list(group), [data.emojiId]);
  for (const key of [otherGroup, dm, wxGroup]) assert.deepEqual(await list(key), []);
  sticker.collect.shareAcrossGroups = true;
  assert.deepEqual(await list(otherGroup), [data.emojiId]);
  assert.equal((await library.getStickerImageData(data.emojiId, otherGroup)).id, data.emojiId);
  for (const key of [dm, wx, wxGroup]) assert.deepEqual(await list(key), []);
});

test('私聊提示不会扩大工具权限，表情总开关和工具权限都管提示和收藏', async t => {
  for (const options of [{ sticker: { enabled: false } }, { allowTool: name => name !== 'collectSticker' }]) {
    const { wake, collect, uploaded } = fixture(t, options);
    for (const key of [dm, group]) {
      assert.doesNotMatch(wake(key), hint);
      assert.equal((await collect(key)).status, 403);
    }
    assert.equal(uploaded.length, 0);
  }
});

test('收藏独立开关、会话权限、错误令牌及平台不匹配均在入库及计次前拒绝', async t => {
  const sticker = { collect: { enabled: false } };
  const { collect, post, uploaded, getSocialV2State } = fixture(t, { sticker, allowSession: key => key !== peer });
  assert.equal((await collect(dm)).status, 403);
  sticker.collect.enabled = true;
  assert.equal((await collect(peer)).status, 403);
  const foreignToken = getSocialV2State(peer).agentToken;
  assert.equal((await post('collect-sticker', dm, { messageId: 'img-1' }, foreignToken)).status, 403);
  assert.equal((await collect(dm, '小鸟', { platform: 'wechat' })).status, 403);
  assert.equal(uploaded.length, 0);
  for (const key of [dm, peer]) assert.equal(getSocialV2State(key).stickerCollectTimes?.length ?? 0, 0);
});

test('禁止收藏自己或其他会话的消息，失败退还次数，达到频控后不再上传', async t => {
  const { getSocialV2State, collect, uploaded } = fixture(t, {
    sticker: { collect: { maxPerMinute: 1 } }, rows: [inbound(1), inbound(2, { isSelf: true })],
  });
  getSocialV2State(peer).recentMessages.push(inbound(3));
  for (const messageId of ['img-2', 'img-3']) {
    const result = await collect(dm, '小鸟', { messageId });
    assert.equal(result.data.ok, false);
    assert.match(result.data.error, /自己|找不到这条消息/);
  }
  assert.equal(uploaded.length, 0);
  assert.deepEqual(getSocialV2State(dm).stickerCollectTimes, []);
  assert.equal((await collect(dm)).status, 200);
  assert.equal((await collect(dm)).status, 429);
  assert.equal(uploaded.length, 1);
});
