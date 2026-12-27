import test from 'node:test';
import assert from 'node:assert/strict';
import { markPokeText, findPokeContext } from '../src/bridge/qq-poke-context.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { convKey } from '../src/bridge/bootstrap-fs-and-lock.js';

const key = 'qq:group:73111', senderId = '73222', peer = '73333', selfId = '73444', now = 2_000_000;
const ask = '这个怎么修';
const long = '我刚刚给电脑换了一个硬盘开机以后一直蓝屏';
const pokeRow = (seq, opts = {}) => ({
  kind: 'poke', userId: senderId, seq, time: now, isSelf: false,
  poke: { targetIsSelf: true, targetId: selfId, groupId: '73111' }, ...opts,
});
function row(seq, text = ask, age = 500, opts = {}) {
  const msg = {
    seq, userId: senderId, messageId: String(100000 + seq), time: now - age, plain: text, isSelf: false, ...opts,
  };
  markPokeText({ key, msg, selfId, receivedAt: now - age, text });
  return msg;
}
function collect(rows, opts = {}) {
  const poke = opts.poke ?? pokeRow(rows.length + 1);
  const st = { recentMessages: [...rows, poke, ...(opts.after || [])], ...opts.st };
  return findPokeContext({ key, st, senderId, poke, now, ...opts.input });
}

test('8 秒含边界，以到达时间为准，拍后昵称解析期间到达的文字不能冒充原正文', () => {
  assert.deepEqual(collect([row(1, ask, 8000, { time: now + 150 })]), {
    kind: 'question', seqs: [1], texts: [ask], senderId,
  });
  assert.equal(collect([row(1, ask, 8001, { time: now - 100 })]), null);
  assert.equal(collect([row(1, ask, -1)]), null);
  assert.deepEqual(collect([row(1), row(2, long, -50)])?.seqs, [1]);
  assert.deepEqual(collect([row(1)], { after: [row(3, long), pokeRow(4)] })?.seqs, [1]);
});

test('20 个有效字含边界，最多三条直连的本人原文，空白、表情和标点不凑字', () => {
  assert.equal([...long].length, 20);
  assert.deepEqual(collect([row(1, long)]), { kind: 'long', seqs: [1], texts: [long], senderId });
  assert.equal(collect([row(1, long.slice(0, 19) + ' ！！！！！🥸♥🌵')]), null);
  const parts = [long.slice(0, 5), long.slice(5, 14), long.slice(14)];
  const rows = parts.map((p, i) => row(i + 2, p, 3000 - i * 600));
  assert.deepEqual(collect([row(1, '上一条', 4000), ...rows]), {
    kind: 'long', seqs: [2, 3, 4], texts: parts, senderId,
  });
  assert.equal(collect([row(1, long.slice(0, 8), 9300), row(2, long.slice(8), 1200)]), null);
  assert.equal(collect([row(1, long.slice(0, 10), 400), row(2, long.slice(10), 500)]), null);
  assert.equal(collect([row(1, long.slice(0, 10)), row(3, long.slice(10))], { poke: pokeRow(4) }), null);
});

test('明确的短问题、求助和选择，支持跨段；不把感叹、口癖、起哄当成求助', () => {
  for (const q of [ask, '这两个选哪个', '帮我看看报错', '这是什么原因？', '麻烦帮我分析一下这个错误', '怎么解决这个问题']) {
    assert.equal(collect([row(1, q)])?.kind, 'question', q);
  }
  assert.deepEqual(collect([row(1, '这两个'), row(2, '选哪个？')])?.seqs, [1, 2]);
  for (const q of ['啊？', '在吗', '哈哈', '你说呢', '？？？？', '吃瓜看热闹', '你在干什么呀', '天气好吗',
    '嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯', '哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈', '怎么说呢', '不用帮我看看报错了']) {
    assert.equal(collect([row(1, q)]), null, q);
  }
});

test('短问必须有对象或具体动作，否定、撤销和已解决的长文也优先退出', () => {
  for (const q of ['这个怎么修', '帮我看看报错', '这两个选哪个', '错误 403 是什么原因', 'A 和 B 哪个好',
    '这两款显示器哪个更适合打游戏', '这两款手机哪款更适合摄影',
    '我不知道这个怎么修', '这个能不能帮我看一下', '为什么打不开网页', '装了驱动为什么会蓝屏', '程序报错怎么办',
    '帮我看看这几个参数', '这个报错是什么意思', '两个版本有什么区别', '我家电脑怎么恢复系统']) {
    assert.equal(collect([row(1, q)])?.kind, 'question', q);
  }
  for (const q of ['你怎么能这样', '怎么才来啊', '怎么能这么可爱', '你为什么不理我', '你什么意思啊',
    '你怎么做出这样的事', '太离谱了你是怎么做到的', '怎么做都不对',
    '还有什么问题', '为什么会这样', '现在没什么问题了', '知道这个怎么修了', '你知道我怎么做的吗',
    '没事了这个问题我自己已经解决了不用回我了', '怎么办', '什么意思', '我知道怎么修电脑了',
    '帮帮我'.repeat(30), '帮帮我'.repeat(2200), '小明说这个怎么修', '小明问这个怎么修',
    '今天这个电脑我仔细检查了很久发现问题自己搞定了', long + ' 不用回答了']) {
    assert.equal(collect([row(1, q)]), null, q.slice(0, 80));
  }
  assert.equal(collect([row(1, long), row(2, '不用回了')]), null);
  assert.equal(collect([row(1, '小明刚才说'), row(2, ask)]), null);
});

test('只可越过末尾一次他人插话，绝不拼接旁人或跨越插话继续合并', () => {
  const other = row(2, '别人的详细问题' + long, 200, { userId: peer });
  assert.deepEqual(collect([row(1), other])?.texts, [ask]);
  assert.equal(collect([row(1, long.slice(0, 10)), other, row(3, long.slice(10))]), null);
  assert.equal(collect([row(1), other, row(3, ask, 150, { userId: peer })]), null);
  assert.equal(collect([row(1, ask, 200, { userId: peer })]), null);
  assert.equal(collect([row(1), row(2, '哈哈')]), null);
  assert.deepEqual(collect([row(1), other, row(3, '帮忙看看报错', 100)])?.seqs, [3]);
});

test('同人连拍可定位同一正文，新正文不跨拍复用旧话题；拍错人不借题', () => {
  assert.deepEqual(collect([row(1), pokeRow(2), pokeRow(3)])?.seqs, [1]);
  assert.deepEqual(collect([row(1), pokeRow(2), row(3, long)])?.seqs, [3]);
  const other = pokeRow(2, { poke: { targetIsSelf: false, targetId: peer, groupId: '73111' } });
  assert.equal(collect([row(1), other]), null);
  assert.equal(collect([row(1)], { poke: other }), null);
});

test('已读可再问，已有实际回复、答复后的新拍、群内机器人回显均不重复作答', () => {
  assert.ok(collect([row(1)], { st: { lastReadThroughSeq: 2, modelSeenSeqs: [1, 2], unread: [] } }));
  assert.ok(collect([row(1)], { st: { lastAiReplyAt: now - 501 } }));
  assert.equal(collect([row(1)], { st: { lastAiReplyAt: now - 500 } }), null);
  assert.equal(collect([row(1)], { after: [{ isSelf: true, time: now + 1 }] }), null);
  assert.equal(collect([row(1), { seq: 2, isSelf: true, time: now - 300 }]), null);
  assert.equal(collect([row(1, ask, 500, { isBot: true })]), null);
  assert.equal(collect([row(1, ask, 500, { userId: selfId })]), null);
});

test('引用、他人定向、转发、网页、命令、卡片和撤回不产生点名', () => {
  for (const raw of ['他说这个怎么修', '原话：这个怎么修', '转发：这个怎么修', '小明问：这个怎么修',
    '「这个怎么修」', '@小明 这个怎么修', '＞这个怎么修', '/agy 帮我看看报错', '／心 这个怎么修',
    'https://example.test/这个怎么修', 'b23.tv/abcd 这两个选哪个', '[CQ:reply,id=123]这个怎么修',
    '给个回应\n/agy ' + long, '.提取视频 这个怎么修']) {
    assert.equal(collect([row(1, raw)]), null, raw);
  }
  for (const fields of [{ atSelf: true }, { atOther: true }, { quotedMessageId: '98' }, { quoteTargetIsSelf: true },
    { hasMedia: true }, { media: [{}] }, { hasForward: true }, { forwardIds: ['123'] }, { kind: 'system' }, { recalled: true }]) {
    assert.equal(collect([row(1, ask, 10, fields)]), null);
  }
  const m = row(1);
  m.recalled = true;
  assert.equal(collect([m]), null);
});

test('保留内部原文，不把上一句的 @、同群人名或其他会话错认成拍者在求助', () => {
  const text = '  错误  403 是什么原因？  ';
  assert.deepEqual(collect([row(1, text)])?.texts, [text.trim()]);
  assert.equal(collect([row(1, '@小明'), row(2)]), null);
  assert.equal(collect([row(1, '', 800, { atOther: true }), row(2)]), null);
  assert.equal(collect([row(1, '好的', 700, { userId: peer, sender: '小明' }), row(2, '小明，帮我看看报错')]), null);
  assert.equal(collect([row(1)], { st: { key: 'qq:group:73112' } }), null);
});

test('只认原始群与对象、原发言人和原序号，快照重载、撤回替换和伪造均无效', () => {
  const m = row(1);
  const clone = JSON.parse(JSON.stringify(m));
  assert.equal(collect([clone]), null);
  assert.equal(collect([m], { input: { poke: pokeRow(2) } }), null);
  for (const input of [{ key: 'qq:group:73112' }, { key: 'wechat:group:73111' },
    { key: 'qq:private:73111' }, { senderId: peer }, { now: Number.NaN }]) {
    assert.equal(collect([m], { input }), null);
  }
  assert.equal(collect([m], { poke: pokeRow(2, { poke: { targetIsSelf: true, targetId: peer, groupId: '73111' } }) }), null);
  for (const change of [{ seq: 0 }, { seq: 1.5 }, { userId: peer }, { messageId: '88' }, { plain: long }]) {
    const changed = row(1);
    Object.assign(changed, change);
    assert.equal(collect([changed]), null);
  }
});

// Exercise both production boundaries. No QQ transport, persistence or model
// is attached. A paused scheduler lets us inspect the row before any wake.
async function incoming(value, patch = {}, liveOneBot = true, deps = {}) {
  const cfg = { ownerQQ: peer, socialV2: {
    memoryV2: { enabled: false }, factCheck: { enabled: false }, idiomAnalyzer: { enabled: false },
  } };
  const st = { recentMessages: [], unread: [], bootstrapSent: true };
  const shared = {
    convKey, getCfg: () => cfg, getSocialV2State: () => st, getCurrentMode: () => 'reserved2',
    getSelfUserId: () => selfId, getSelfDisplayName: () => '助手', getBot: () => null,
    getSocialV2: () => ({ paused: true, conversations: new Map([[key, st]]) }), saveSocialV2State() {},
    sanitizeDisplayName: s => String(s ?? '').trim(), appendActivity() {}, log() {},
    isOwnerUser: () => false, isGroupMutedNow: () => false,
  };
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    ...shared, cfg, seenMessageIds: new Set(), isOwnerQqSessionKey: () => false,
    rememberSeenForwardIds: (_key, ids) => ids,
  });
  const { handleIncoming } = createIncomingCommandAndChatHandler({
    ...shared, appendSocialV2Message, getState: () => ({}), getApi: () => null, getSocial: () => ({}),
    sessionTransportMap: new Map(), messageMediaStore: new Map(), pending: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() }, wechatEntityIds: { groups: new Set(), friends: new Set() },
    modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    readRoleState: () => ({}), extractMediaFromSegments: () => [], resolveReplyInfo: async () => null,
    feedSlangWindow() {}, resolveSessionWakeOverrideV2: () => null, ...deps,
  });
  await handleIncoming('group', 73111, {
    post_type: 'message', message_type: 'group', sub_type: 'normal', group_id: 73111,
    self_id: Number(selfId), user_id: Number(senderId), message_id: 101, sender: { nickname: '群友' },
    message: [{ type: 'text', data: { text: value } }], ...patch,
  }, cfg, { liveOneBot });
  const poke = pokeRow(2, { time: Date.now() });
  const [msg] = st.recentMessages;
  st.recentMessages.push(poke);
  return { msg, context: findPokeContext({ key, st, poke, senderId, now: poke.time }) };
}

test('完整入站和历史追加链路在关闭记忆时仍认本人原文，既不读取截断预览，也不持久化资格', async () => {
  const value = long.repeat(12) + '换了两个接口都一样';
  const { msg, context } = await incoming(value);
  assert.ok(msg.plain.length < value.length);
  assert.deepEqual(context, { kind: 'long', seqs: [1], texts: [value], senderId });
  assert.equal(Object.hasOwn(msg, 'directGrowthText'), false);
  assert.doesNotMatch(JSON.stringify(msg), /poke|videoRequestText|receivedAt/i);
  assert.equal((await incoming(ask)).context?.kind, 'question');
  assert.equal((await incoming(value + '字'.repeat(8000))).context, null);
});

test('回放、非本人、机器人、卡片与纯文字混排均不能通过入站校验', async () => {
  assert.equal((await incoming(ask, {}, false)).context, null);
  assert.equal((await incoming(ask, {}, true, { botLoopGuard: { isSuspectedBot: () => true } })).context, null);
  for (const patch of [
    { sender: { user_id: peer } }, { sender: { is_bot: true } }, { is_bot: true },
    { self_id: peer }, { group_id: 73112 }, { sub_type: 'anonymous' },
    ...[{ type: 'json', data: { data: '{}' } }, { type: 'at', data: { qq: peer } },
      { type: 'forward', data: { id: '123' } }, { type: 'image', data: { file: 'a.png' } }]
      .map(segment => ({ message: [segment, { type: 'text', data: { text: ask } }] })),
  ]) assert.equal((await incoming(ask, patch)).context, null, JSON.stringify(patch));
});
