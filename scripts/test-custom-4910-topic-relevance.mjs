import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTopicRelevanceScore, evaluateGroupSmartChime } from '../src/group-enhancements.js';
import { createSilenceJudge } from '../src/silence-judge.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';

const me = '88888', asker = '11111', friend = '22222';
const key = 'qq:group:12345';
const noon = Date.UTC(2026, 11, 26, 4);
const row = (seq, plain, userId = friend) => ({ seq, plain, userId, messageId: String(-seq), time: noon });
const score = (plainContent, recentMessages = [], topicContext = {}) => computeTopicRelevanceScore({
  plainContent, recentMessages, topicContext: { key, selfUserId: me, senderId: asker, ...topicContext },
});

// 真实入站解析、入队、触发和静默判定，切断外部 I/O 与定时器。
function fixture(t, { roll = 0, threshold = .35, config = {}, afterAppend } = {}) {
  t.mock.method(Date, 'now', () => noon);
  t.mock.method(Math, 'random', () => roll);
  const cfg = { socialV2: { smartChime: config, silenceJudge: { mode: 'active', threshold, judgeDriver: 'rule-only' } } };
  const judge = createSilenceJudge(cfg.socialV2.silenceJudge);
  const inputs = [], wakes = [], bot = {};
  const st = {
    recentMessages: [], unread: [], bootstrapSent: true,
    wakeConfig: { triggers: { atMention: true, nameMention: true, keywords: ['预算'], probability: .2 } },
  };
  const shared = {
    cfg, getCfg: () => cfg, getSocialV2: () => ({ paused: false }), getSocialV2State: () => st,
    getCurrentMode: () => 'reserved2', getSelfUserId: () => me, getSelfDisplayName: () => '小猫',
    getSelfNickCandidates: () => ['小猫'], getBot: () => bot, saveSocialV2State() {}, log() {},
    resolveGroupMemberName: async () => '群友',
    convKey: (kind, id, channel) => [channel, kind, id].join(':'), messageMediaStore: new Map(),
    resolveSessionWakeOverrideV2: () => null, isGroupMutedNow: () => false, hasAtAllWithoutExplicitSelf: () => false,
  };
  const { appendSocialV2Message, evaluateWakeTriggerV2, isDirectedWakeReason } = createWakePromptAndScheduler({
    ...shared, seenMessageIds: new Set(), isOwnerQqSessionKey: () => false,
    rememberSeenForwardIds: (_key, ids) => ids, sqliteMemory: { recordEvent() {} },
    confirmedSlangListV2: () => [{ content: '铜锣烧' }],
  });
  const { handleIncoming } = createIncomingCommandAndChatHandler({
    ...shared, evaluateWakeTriggerV2, isDirectedWakeReason,
    appendSocialV2Message(...args) {
      const msg = appendSocialV2Message(...args);
      afterAppend?.(st, msg);
      return msg;
    },
    sessionTransportMap: new Map(), qqEntityIds: { groups: new Set(), friends: new Set() },
    pending: new Map(), factCheckAutoCooldown: new Map(), extractMediaFromSegments: () => [],
    modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    readRoleState: () => ({}), feedSlangWindow() {}, sanitizeDisplayName: v => String(v ?? '').trim(),
    repeatChain: { observe: () => ({ shouldRepeat: false }) }, extendPendingMessageMergeV2: () => false,
    silenceJudge: { evaluateAsync(args) { inputs.push(args); return judge.evaluateAsync(args); } },
    scheduleWakeV2: (_key, reason) => wakes.push(reason), appendActivity() {},
    resolveReplyInfo: async (_kind, _id, mid) => String(mid) === '301' ? { text: '看看', userId: friend } : null,
  });
  let messageId = 0;
  async function send(text, { userId = asker, segments = [], kind = 'group' } = {}) {
    const before = wakes.length;
    const id = kind === 'group' ? 12345 : Number(userId);
    await handleIncoming(kind, id, {
      post_type: 'message', message_type: kind, sub_type: kind === 'group' ? 'normal' : 'friend',
      ...(kind === 'group' && { group_id: id }), self_id: Number(me), user_id: Number(userId),
      message_id: ++messageId, message: [...segments, { type: 'text', data: { text } }],
    }, cfg, { liveOneBot: true });
    assert.equal(st.unread.at(-1)?.messageId, String(messageId));
    return wakes.length > before ? wakes.at(-1) : null;
  }
  return { send, inputs, st, setRoll: r => { roll = r; } };
}

test('只取本条之前的历史，对象、序号、副本、负 ID 均能定位，同文不同 ID 不丢', () => {
  const text = '炒饭加个蛋';
  const self = row(2, text, asker), next = row(3, text), prior = row(1, text);
  const base = score(text);
  const withPrior = score(text, [prior]);
  assert.ok(base < .25 && withPrior > .25);
  const noId = { plain: text, userId: asker };
  assert.equal(score(text, [noId, next], { incoming: noId }), base);
  for (const anchor of [{ incoming: self }, { incoming: { seq: 2 } }, { currentMessageId: -2 }]) {
    assert.equal(score(text, [self, next], anchor), base);
    assert.equal(score(text, [prior, self, next], anchor), withPrior);
    assert.equal(score(text, [prior, next, self], anchor), withPrior);
  }
  assert.equal(score(text, [prior], { currentMessageId: 'missing' }), withPrior);
  assert.equal(score(text, [prior], { incoming: { ...noId } }), withPrior);
  assert.equal(score(text, [prior], { incoming: { seq: 2 } }), withPrior);
  assert.equal(score(text, null, { incoming: self }), base);
});

test('只数最近十条有效历史，乱序的较晚消息、其他群、撤回、机器人和系统记录均不占位', () => {
  const text = '路由器坏了';
  const incoming = { ...row(60, text, asker), receivedAt: noon - 2 };
  const ctx = { incoming };
  const old = row(1, text);
  const valid = Array.from({ length: 10 }, (_, i) => row(i + 2, '地铁到站'));
  const ignored = [
    { sender: '我' }, { sender: '系统' }, { isSelf: true }, { userId: me }, { isBot: true },
    { role: 'system' }, { role: 'assistant' }, { kind: 'poke' }, { recalled: true }, { isSystem: true },
    { groupId: '23456' }, { sessionKey: 'wechat:group:12345' }, { receivedAt: noon - 1 },
    { time: noon + 1 }, { seq: 61 }, { plain: '[图片]' }, { plain: '' },
  ].map((props, i) => ({ ...row(i + 20, text), ...props }));
  const history = [old, ...valid, ...ignored, incoming];
  const snapshot = structuredClone(history);
  assert.equal(score(text, history, ctx), score(text));
  assert.equal(score(text, [old, ...valid.slice(1), row(18, '这个可以'), incoming], ctx), score(text));
  assert.deepEqual(history, snapshot);
  assert.equal(score(text, history.filter(m => m !== valid[0]), ctx), score(text, [old], ctx));
});

test('短句只对其他成员明确说过的具体词补分，增量至多 .03，封顶 .25', () => {
  const history = [row(1, '晚饭吃啥', asker), row(2, '炒饭')];
  assert.equal(score('炒饭加个蛋', history), .25);
  assert.equal(score('炒饭加个蛋', history, { senderId: friend }), .245);
  assert.equal(score('炒饭加个蛋', history, { senderId: '' }), .245);
  assert.equal(score('炒饭加个蛋', history, { mentionedUserIds: [friend] }), .245);
  assert.equal(score('炒饭加个蛋', history, { replyToUserId: friend }), .245);
  assert.equal(score('炒饭加个蛋', history, { hasReply: true }), .245);
  for (const text of ['炒饭不加蛋', '炒饭别加蛋', '炒饭没加蛋', '他问炒饭吗']) assert.equal(score(text, history), .245, text);
  for (const text of ['这个加个蛋', '这个也行吧', '这个不错', '这个那个']) {
    assert.equal(score(text, [row(1, '这个还行', asker), row(2, '那个真好')]), score(text), text);
  }
  const one = history.slice(1);
  assert.equal(score('炒饭加个蛋', one), .205);
  assert.equal(score('炒饭加个蛋', one, { senderId: friend }), .175);
  assert.equal(score('炒饭加个蛋', [history[0], { ...history[1], recalled: true }]), .08);
});

test('公开邀请、求助和征求意见可独立参与抽选，转述、否定和普通陈述不获此加分', () => {
  for (const text of [
    '今晚打不打游戏', '今晚开黑吗', '有没有人知道这个怎么修', '大家觉得这个显示器怎么样',
    '谁来一把', '有人来一把吗', '有谁知道咋修', '有人推荐吗', '今晚打不打刀塔', '群里有懂路由器的吗',
    '有人看电影吗', '今晚有人看电影吗', '有人开黑吗', '周末大家要不要聚聚', '大家周末要不要聚聚',
    '大家，周末去不去爬山', '今晚打不打DOTA2', '要不要一起看电影', '大家怎么看', '求推荐个耳机',
  ]) assert.ok(score(text) >= .25, text);
  for (const text of [
    '他问今晚开黑吗？', '有人说今晚打不打刀塔', '小明问有没有人知道这个怎么修', '刚刚问了一句今晚开黑吗',
    '没有人知道这个怎么修', '今晚不打游戏？', '有人不想开黑吗', '今晚开黑吗？我不参加',
    '听说今晚开黑', '“今晚打不打游戏”', '别问有没有人知道这个怎么修', '我不知道有没有人知道怎么修',
    '今晚打不打游戏还没决定', '今晚不开黑', '我不想开黑', '今晚打不打游戏都行', '大家觉得不行',
    '我觉得这个很好玩', '谁知道', '大家觉得', '收到', '嗯嗯', '已经弄好', '今天吃炒饭', '没啥',
    '谁知道呢', '我想看看有没有人愿意一起玩', '大家觉得这个显示器怎么样我不关心', '有没有人知道都无所谓',
  ]) assert.ok(score(text) < .25, text);
  for (const ctx of [{ mentionedUserIds: [friend] }, { replyToUserId: friend }, { hasReply: true }]) {
    assert.ok(score('大家觉得这个显示器怎么样', [], ctx) < .25);
  }
});

test('补分不跨过自定义高门槛、不绕过概率和冷却，原有黑话兴趣仍能命中', () => {
  const check = extra => evaluateGroupSmartChime({
    st: {}, config: {}, now: noon, plainContent: '今晚开黑吗', rng: () => 0, ...extra,
  });
  assert.equal(check({}).allowed, true);
  assert.equal(check({ config: { topicRelevanceThreshold: .251 } }).blockedReason, 'low_topic_relevance');
  assert.equal(check({ config: { chimeProbability: 0 } }).blockedReason, 'zero_probability');
  assert.equal(check({ st: { smartChimeLastAt: noon - 29999 } }).blockedReason, 'chime_cooldown');
  assert.equal(check({ rng: () => .2 }).blockedReason, 'probability_miss');
  assert.equal(check({ plainContent: '铜锣烧' }).blockedReason, 'low_topic_relevance');
  assert.equal(check({ plainContent: '铜锣烧', slangTerms: ['铜锣烧'] }).allowed, true);
});

test('入站已追加本条和晚到同文消息，且有疑似机器人历史，普通无关短句仍不能自我命中', async t => {
  const { send, inputs, st } = fixture(t, {
    afterAppend(state, msg) {
      state.recentMessages.push(row(msg.seq + 1, msg.plain));
    },
  });
  st.recentMessages.push({ ...row(0, '明天坐地铁'), sender: '助手' });
  assert.equal(await send('明天坐地铁'), null);
  assert.equal(inputs.length, 0);
  assert.equal(st.smartChimeLastAt, 0);
  assert.equal(st.recentMessages.length, 3);
});

test('入站相同正文不同消息 ID 仍是两次发言，第二条能引用第一条的主题', async t => {
  const { send, inputs } = fixture(t);
  assert.equal(await send('我刚下班'), null);
  assert.equal(inputs.length, 0);
  await send('我刚下班', { userId: friend });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].recentMessages[0].messageId, '1');
  assert.equal(inputs[0].reason, 'probability');
});

test('真实入站中跨成员接话通过初筛，后续静默判官仍然可以拒绝短句', async t => {
  const { send, inputs } = fixture(t);
  await send('晚饭吃啥');
  await send('炒饭', { userId: friend });
  assert.equal(inputs.length, 0);
  assert.equal(await send('炒饭加个蛋'), null);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].isDirect, false);
  assert.deepEqual(inputs[0].recentMessages.map(m => m.plain), ['晚饭吃啥', '炒饭']);
});

test('真实入站的开放邀请参加抽选，触发后维持冷却，私聊、点名、同人续接和关键词照旧', async t => {
  const { send, inputs, setRoll } = fixture(t, { roll: .25 });
  assert.equal(await send('今晚打不打游戏'), null);
  assert.equal(inputs.length, 0);
  setRoll(.249);
  assert.equal(await send('今晚开黑吗'), 'probability');
  assert.equal(inputs[0].isDirect, false);
  assert.equal(await send('谁来一把'), null);
  assert.equal(inputs.length, 1);
  assert.equal(await send('预算'), 'keyword:预算');
  assert.equal(await send('在吗', { segments: [{ type: 'at', data: { qq: me } }] }), 'atMention');
  assert.equal(await send('继续'), 'direct:followup');
  assert.equal(await send('嗯', { kind: 'private' }), 'private');
});

test('公开邀请不改变五分钟消息计数，第六条仍按正常档 20% 抽选', async t => {
  const { send, inputs, st } = fixture(t, { roll: .21 });
  for (let i = 0; i < 5; i++) st.recentMessages.push({ time: noon, plain: '天气晴朗', userId: friend });
  assert.equal(await send('今晚开黑吗'), null);
  assert.equal(inputs.length, 0);
  assert.equal(st.recentMessages.length, 6);
});

for (const [label, segment] of [
  ['点名群友', { type: 'at', data: { qq: friend } }],
  ['引用群友', { type: 'reply', data: { id: '301' } }],
  ['引用未解析', { type: 'reply', data: { id: '302' } }],
]) {
  test('真实入站对' + label + '的消息不按公开求助补分', async t => {
    const { send, inputs } = fixture(t);
    assert.equal(await send('有没有人知道这个怎么修', { segments: [segment] }), null);
    assert.equal(inputs.length, 0);
  });
}
