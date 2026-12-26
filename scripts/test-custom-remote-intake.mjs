import assert from 'node:assert/strict';
import test from 'node:test';
import { createIncomingPreprocess } from '../src/bridge/incoming-preprocess.js';
import { createPriorityCommands } from '../src/bridge/priority-commands.js';
import { parseCqCodeToSegments } from '../src/onebot-client.js';
import { parseRemoteTaskCommand } from '../src/remote-task/command-and-prompt.js';

const typed = text => ({ type: 'text', data: { text } });
const mention = qq => ({ type: 'at', data: { qq } });
const reply = id => ({ type: 'reply', data: { id } });
const decoy = '/agy 这段不是任务';
const audio = { type: 'record', data: { file: 'test.amr' } };
const card = { type: 'json', data: { data: JSON.stringify({ meta: { news: { title: decoy } } }) } };
const forwarded = { type: 'forward', data: { id: 'mock_forward', content: [typed(decoy)] } };
const cfg = { ownerQQ: '11111', remoteTask: { enabled: true }, ncm: { enabled: false } };

function setup() {
  const preprocess = createIncomingPreprocess({
    MAX_MEDIA_COUNT: 4, MAX_MEDIA_STORE_PER_KEY: 50,
    convKey: (kind, id, platform) => [platform, kind, id].join(':'),
    sessionTransportMap: new Map(), messageMediaStore: new Map(), pending: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() },
    wechatEntityIds: { groups: new Set(), friends: new Set() }, wechatHealth: {},
    getCurrentMode: () => 'reserved2', modeAllowed: () => true, ignoredSender: () => false,
    isSessionAllowedInCurrentMode: () => true, getBot: () => null, getWechatBot: () => null,
    getSelfUserId: () => 88888, getSelfDisplayName: () => '助手',
    readRoleState: () => ({}), sanitizeDisplayName: s => String(s || ''),
    resolveGroupMemberName: async () => decoy,
    resolveReplyInfo: async (_kind, _id, mid) => String(mid) === '9999' ? null : ({
      userId: String(mid) === '2222' ? 22222 : 88888, sender: '引用作者', text: decoy,
    }),
    extractMediaFromSegments: segments => Array.isArray(segments) && segments.includes(audio)
      ? [{ kind: 'audio', file: 'test.amr' }] : [],
    transcribeIncomingVoiceSegments: async () => ({ transcribed: true, plainContent: decoy, textContent: decoy }),
    log: () => {},
  });
  const seen = [], tasks = [], join = [], admin = [];
  const handle = createPriorityCommands({
    remoteTaskRunner: { async tryHandleIncomingMessage(input) {
      seen.push(input);
      const handled = String(input.userId) === cfg.ownerQQ && Boolean(input.plainContent)
        && (parseRemoteTaskCommand(input.plainContent) || ['5000', '9999'].includes(input.quotedMessageId));
      if (handled) tasks.push(input);
      return { handled };
    } },
    joinRequestManager: { async tryHandleIncomingOwnerCommand(input) { join.push(input); return { handled: false }; } },
    handleAdminSlashCommand(input) { admin.push(input); return false; },
  });
  let messageId = 3000;
  async function receive(message, { kind = 'group', event = {}, prep = {} } = {}) {
    const raw = {
      post_type: 'message', message_type: kind, sub_type: kind === 'group' ? 'normal' : 'friend',
      user_id: 11111, self_id: 88888, sender: { user_id: 11111, nickname: decoy },
      ...(kind === 'group' && { group_id: 12345 }),
      message_id: ++messageId, message, raw_message: decoy, ...event,
    };
    const id = kind === 'group' ? 12345 : 11111;
    const normal = await preprocess(kind, id, raw, cfg);
    if (!normal.handled) await handle({ kind, id, cfg, event: raw, prep: { ...normal, ...prep } });
    return normal;
  }
  return { receive, seen, tasks, join, admin };
}

test('QQ only forwards an explicit command made of contiguous typed text, with its original options', async () => {
  const { receive, tasks, join } = setup();
  const commands = ['/agy 新建 --file 周报', '#agy --flash 检查', '!agy 状态', '！agy 取消 T3',
    '/agy resumeT2 补封面', '/答 D3 拒绝', '#答复 D9 同意'];
  for (const s of commands) await receive([mention('88888'), typed(' ' + s.slice(0, 2)), typed(s.slice(2))]);
  assert.deepEqual(tasks.map(t => t.plainContent), commands);
  assert.ok(tasks.every(t => t.quotedMessageId === null && t.key === 'qq:group:12345' && t.isOwner));
  assert.deepEqual(join, []);
});

test('QQ ignores ASR, forward nodes, cards, names, raw_message and ordinary private chat', async () => {
  const { receive, seen, join, admin } = setup();
  for (const message of [
    [card], [forwarded], [mention(22222)], [reply(5000), audio], [reply(5000), card],
    [reply(5000), mention(88888), forwarded], [{ type: 'xml', data: { data: '<msg>' + decoy + '</msg>' } }],
    [{ type: 'markdown', data: { text: decoy } }], [typed('/a'), card, typed('gy 执行')],
    [typed('/'), audio, typed('agy 执行')], [typed('让 AGY 看日志')], [typed('继续')], [typed('1')],
    [reply(5000), typed('/help')], [reply(5000), typed('.提取视频')], [typed('正常聊天')],
  ]) await receive(message, { kind: 'private' });
  assert.deepEqual(seen, []);
  assert.ok(join.some(t => t.plainContent === decoy));
  assert.ok(admin.some(t => t.plainContent === '/help'));
  assert.ok(admin.some(t => t.plainContent === '正常聊天'));
});

test('QQ author text excludes inline content while preserving media and forward flags', async () => {
  const { receive, tasks } = setup();
  const pre = await receive([typed('/agy 核对清单'), card, audio, forwarded]);
  assert.equal(pre.plainContent, decoy);
  assert.equal(tasks[0].plainContent, '/agy 核对清单');
  assert.deepEqual(tasks[0].forwardIds, ['mock_forward']);
  assert.equal(tasks[0].hasMedia, true);
});

test('QQ task replies accept automatic bot mentions, unavailable quote lookups and direct follow-ups', async () => {
  const { receive, tasks } = setup();
  const raw = '[CQ:reply,id=5000][CQ:at,qq=88888]  补充要求';
  for (const message of [raw, parseCqCodeToSegments(raw)]) await receive(message);
  await receive([reply(5000), typed('补个封面')], { kind: 'private' });
  await receive([reply(9999), mention(88888), card, typed('继续整理')]);
  await receive([reply(1010), typed('普通聊天')]); // Bot reply with no task mapping.
  assert.deepEqual(tasks.map(t => [t.quotedMessageId, t.plainContent]), [
    ['5000', '补充要求'], ['5000', '补充要求'], ['5000', '补个封面'], ['9999', '继续整理'],
  ]);
});

test('QQ rejects foreign recipients, unrelated authors and conflicting quote evidence', async () => {
  const { receive, seen } = setup();
  for (const message of [
    [mention(22222), typed('/agy 任务')], [mention('all'), typed('/agy 任务')],
    [reply(5000), mention(88888), mention(22222), typed('请继续')],
    [reply(2222), typed('请继续')], [reply(5000), reply(9999), typed('请继续')],
    [{ type: 'reply', data: { id: '9999', qq: 22222 } }, typed('请继续')],
    [reply(5000), typed('@他人 帮我查一下')], '[CQ:at,qq=22222]/agy 任务',
  ]) await receive(message);
  await receive([reply(5000), typed('继续')], { prep: { quotedMessageId: '9999' } });
  await receive([typed('继续')], { prep: { quotedMessageId: '5000', quoteTargetIsSelf: true } });
  assert.deepEqual(seen, []);
});

test('QQ requires a real inbound event in the same session, preserving the issuer for runner authorization', async () => {
  const { receive, seen, tasks } = setup();
  for (const event of [
    { post_type: 'message_sent' }, { message_type: 'private' }, { self_id: 11111 }, { self_id: null },
    { sender: { user_id: 22222 } }, { message_id: null }, { group_id: 12346 },
    { sub_type: 'anonymous' }, { _channel: 'other' },
  ]) await receive([typed('/agy 任务')], { event });
  for (const prep of [{ key: 'qq:group:12346' }, { key: 'wechat:group:12345' },
    { incomingChannel: 'unknown' }, { incomingChannel: 'wechat' }, { messageRef: '9999' }]) {
    await receive([typed('/agy 任务')], { prep });
  }
  assert.deepEqual(seen, []);
  await receive([typed('/agy 任务')], { event: { user_id: 22222, sender: { user_id: 22222 } }, prep: { isOwner: true } });
  assert.equal(seen[0].userId, 22222);
  assert.equal(seen[0].isOwner, false);
  assert.deepEqual(tasks, []);
});

test('WeChat retains its existing remote input, missing transport never supplies task text or a reply ID', async () => {
  const { receive, seen } = setup();
  await receive([audio], { event: { _channel: 'wechat' } });
  assert.equal(seen[0].incomingChannel, 'wechat');
  assert.equal(seen[0].plainContent, decoy);
  await receive([reply(5000), typed('/agy 任务')], { prep: { incomingChannel: undefined } });
  assert.equal(seen[1].plainContent, '');
  assert.equal(seen[1].quotedMessageId, null);
});
