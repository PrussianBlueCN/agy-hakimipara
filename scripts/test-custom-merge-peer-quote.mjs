import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePlatformKey, isPrivateSessionKey } from '../src/platform-key.js';
import { createSilenceJudge } from '../src/silence-judge.js';
import { segmentsToText } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createGroupMemberAndReplyResolver } from '../src/bridge/group-member-reply-resolver.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createWakeTriggerAndDigestHelpers, isDirectedWakeReason } from '../src/bridge/wake-scheduler-runtime.js';

const me = '88888', asker = '11111', friend = '22222';
const reply = id => ({ type: 'reply', data: { id: String(id) } });
const at = { type: 'at', data: { qq: me } };

function fixture(t, { atOnly = false, anyMessage = false, brake = false } = {}) {
  let now = Date.UTC(2026, 11, 26, 4);
  t.mock.method(Date, 'now', () => now);
  const cfg = { socialV2: { silenceJudge: { mode: 'active', threshold: 0.35, judgeDriver: 'rule-only' } } };
  const judge = createSilenceJudge(cfg.socialV2.silenceJudge);
  const inputs = [], lookups = [], wakes = [];
  const bot = {
    async getMessage(id) {
      lookups.push(id);
      const userId = { 301: friend, 302: me, 303: asker, 304: friend }[id];
      if (id === 301) await new Promise(resolve => setImmediate(resolve));
      return userId ? {
        message_id: id, user_id: Number(userId), group_id: id === 304 ? 12346 : 12345,
        message: [{ type: 'text', data: { text: id === 304 ? '外群内容' : '先前的消息' } }],
      } : null;
    },
  };
  const { resolveReplyInfo } = createGroupMemberAndReplyResolver({
    getBotForKey: () => bot, getSelfUserId: () => me, segmentsToText, extractMediaFromSegments: () => [],
  });
  const st = {
    recentMessages: [], unread: [], bootstrapSent: true,
    wakeConfig: { triggers: { anyMessage, atMention: true, nameMention: true, keywords: ['预算'], probability: 0 } },
  };
  const shared = {
    cfg, getCfg: () => cfg, getSocialV2: () => ({ paused: false }), getSocialV2State: () => st,
    getCurrentMode: () => 'reserved2', getSelfUserId: () => me, getSelfDisplayName: () => '小猫',
    getSelfNickCandidates: () => ['小猫'], getBot: () => bot, saveSocialV2State() {}, log() {},
    convKey: (kind, id, channel) => [channel, kind, id].join(':'), messageMediaStore: new Map(),
    resolveSessionWakeOverrideV2: () => atOnly ? { preset: 'at_only' } : null,
    isGroupMutedNow: () => false, hasAtAllWithoutExplicitSelf: () => false,
  };
  const { evaluateWakeTriggerV2 } = createWakeTriggerAndDigestHelpers({
    ...shared, isPrivateSessionKey, parsePlatformKey, api: {
      getChatRoutingStatus: () => ({ next: brake ? 'account' : 'api', resolvedModel: 'gemini-neon' }),
      getSubscriptionQuota: () => ({ source: 'agy-cli', fiveHourPct: 2, weeklyPct: 80, fetchedAt: now }),
    },
  });
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    ...shared, seenMessageIds: new Set(), isOwnerQqSessionKey: () => false,
    rememberSeenForwardIds: (_key, ids) => ids, sqliteMemory: { recordEvent() {} },
  });
  const { handleIncoming } = createIncomingCommandAndChatHandler({
    ...shared, appendSocialV2Message, evaluateWakeTriggerV2, isDirectedWakeReason,
    sessionTransportMap: new Map(), qqEntityIds: { groups: new Set(), friends: new Set() },
    pending: new Map(), factCheckAutoCooldown: new Map(), extractMediaFromSegments: () => [],
    modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    readRoleState: () => ({}), feedSlangWindow() {}, sanitizeDisplayName: v => String(v ?? '').trim(),
    repeatChain: { observe: () => ({ shouldRepeat: false }) }, extendPendingMessageMergeV2: () => false,
    silenceJudge: { evaluateAsync(args) { inputs.push(args); return judge.evaluateAsync(args); } },
    scheduleWakeV2: (_key, reason) => wakes.push(reason), appendActivity() {},
    resolveReplyInfo,
  });
  let messageId = 0;
  async function send(text, segments = [], kind = 'group') {
    const before = wakes.length;
    const id = kind === 'group' ? 12345 : Number(asker);
    await handleIncoming(kind, id, {
      post_type: 'message', message_type: kind, sub_type: kind === 'group' ? 'normal' : 'friend',
      ...(kind === 'group' && { group_id: id }), self_id: Number(me), user_id: Number(asker),
      message_id: ++messageId, message: [...segments, { type: 'text', data: { text } }],
    }, cfg, { liveOneBot: true });
    assert.equal(st.unread.at(-1)?.messageId, String(messageId));
    return wakes.length > before ? wakes.at(-1) : null;
  }
  return { send, inputs, lookups, st, advance: ms => { now += ms; } };
}

test('判官只看本条之前的上下文，单次「对」不算连续收尾，同文两条仍然分开', async t => {
  const { send, inputs, st } = fixture(t, { anyMessage: true });
  const lastReply = { isSelf: true, time: Date.now() - 1000, text: '要说的是这件事吗？' };
  st.recentMessages.push(lastReply);
  assert.equal(await send('对'), 'anyMessage');
  assert.deepEqual(inputs.at(-1).recentMessages, [lastReply]);
  const first = st.unread.at(-1);
  assert.equal(await send('对'), null);
  assert.deepEqual(inputs.at(-1).recentMessages, [lastReply, first]);
  assert.equal(st.recentMessages.length, 3);
  assert.equal(st.unread.length, 2);
});

test('点名后引用群友不占追问轮次，引用自己补充时仍能追问', async t => {
  const { send, inputs, lookups } = fixture(t);
  assert.equal(await send('看看', [at]), 'atMention');
  assert.equal(await send('预算呢？', [reply(301)]), null);
  assert.equal(inputs.at(-1).replyToUserId, friend);
  assert.equal(inputs.at(-1).isDirect, false);
  assert.equal(inputs.at(-1).reason, 'keyword:预算');
  assert.equal(await send('接着讲', [reply(1)]), 'direct:followup');
  assert.deepEqual(lookups, [301]);
  for (let i = 0; i < 4; i++) assert.equal(await send('然后呢'), 'direct:followup');
  assert.equal(await send('再讲讲'), null);
});

test('不凭引用解析完成顺序或未核实的作者推断追问，也不延长有效期', async t => {
  const { send, inputs, advance } = fixture(t);
  assert.equal(await send('小猫'), 'nameMention');
  advance(179_999);
  await send('预算呢？', [reply(301), reply(303)]);
  assert.equal(inputs.at(-1).replyToUserId, friend);
  assert.equal(inputs.at(-1).isDirect, false);
  await send('预算呢？', [reply(999), reply(303)]);
  assert.equal(inputs.at(-1).replyToUserId, '');
  assert.equal(inputs.at(-1).isDirect, false);
  advance(2);
  assert.equal(await send('再讲讲'), null);
});

test('跨群引用不带入作者、内容或定向追问身份', async t => {
  const { send, inputs, st, lookups } = fixture(t);
  assert.equal(await send('小猫'), 'nameMention');
  await send('预算呢？', [reply(304)]);
  assert.equal(inputs.at(-1).replyToUserId, '');
  assert.equal(inputs.at(-1).isDirect, false);
  assert.doesNotMatch(st.unread.at(-1).text, /外群内容/);
  assert.deepEqual(lookups, [304]);
});

test('引用群友并点名、引用机器人及私聊保持各自的规则', async t => {
  const { send } = fixture(t);
  assert.equal(await send('看下', [reply(301), at]), 'atMention');
  assert.equal(await send('小猫看看', [reply(301)]), 'nameMention');
  assert.equal(await send('再看看', [reply(302)]), 'atMention');
  assert.equal(await send('继续', [reply(303)], 'private'), 'private');
});

test('仅 @ 群不接受引用群友，仍接受明确 @ 和引用机器人', async t => {
  const { send } = fixture(t, { atOnly: true });
  assert.equal(await send('预算呢？', [reply(301)]), null);
  assert.equal(await send('看看', [reply(301), at]), 'atMention');
  assert.equal(await send('继续', [reply(302)]), 'atMention');
  assert.equal(await send('还有呢'), null);
});

test('全消息模式触发订阅限额保护时，引用群友及未知目标均不冒充定向追问', async t => {
  const { send } = fixture(t, { anyMessage: true, brake: true });
  assert.equal(await send('小猫'), 'nameMention');
  assert.equal(await send('看下', [reply(301)]), null);
  assert.equal(await send('再看看', [reply(999)]), null);
  for (let i = 0; i < 5; i++) assert.equal(await send('还有呢'), 'direct:followup');
  assert.equal(await send('还有呢'), null);
});
