import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convKey } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const owner = '10001', other = '10002', admin = '10003';
const dm = 'qq:private:10001', group = 'qq:group:20001', second = 'qq:group:20002';
const text = value => ({ type: 'text', data: { text: value } });

function chat(overrides = {}) {
  const calls = [], replies = [], history = [], extensions = [];
  const cfg = { ownerQQ: owner, adminQQs: [admin], socialV2: { memoryV2: { enabled: true } } };
  const state = { recentMessages: [], unread: [] };
  const legacy = { id: 'hakimi-heart', name: '哈基米之心', enabled: true, commands: ['/心', '/heart'], menuAliases: ['旧心'] };
  const { handleIncoming } = createIncomingCommandAndChatHandler({
    convKey, getCfg: () => cfg, getState: () => ({}), getApi: () => null,
    getCurrentMode: () => 'reserved2', getSelfUserId: () => '99999', getSelfDisplayName: () => '机器人',
    getBot: () => null, getSocial: () => ({}), getSocialV2: () => ({ paused: true }),
    getSocialV2State: () => state, sessionTransportMap: new Map(), messageMediaStore: new Map(),
    qqEntityIds: { groups: new Set(), friends: new Set() }, wechatEntityIds: { groups: new Set(), friends: new Set() },
    pending: new Map(), modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    isOwnerUser: (id, channel) => channel === 'qq' && [owner, admin].includes(String(id)),
    readRoleState: () => ({}), extractMediaFromSegments: () => [], resolveReplyInfo: async () => null,
    sanitizeDisplayName: s => String(s ?? '').trim(), appendActivity() {}, log() {},
    isGroupMutedNow: () => false, feedSlangWindow() {}, resolveSessionWakeOverrideV2: () => null,
    appendSocialV2Message(...args) { history.push(args); return {}; },
    sendToQQ(key, message) { replies.push([key, message]); },
    extensionManager: {
      list: () => [legacy, { id: 'other', enabled: true, commands: ['/心'] }],
      getMenuCatalog: () => [legacy],
      runCommand(cmd) { extensions.push(cmd); return { handled: true }; },
      runHook(hook) { extensions.push(hook); return {}; },
    },
    sqliteMemory: { growth: { command(...args) { calls.push(args); return '本次回执'; } } },
    ...overrides,
  });
  let counter = 0;
  async function send(value, key = dm, patch = {}) {
    const [channel, kind, id] = key.split(':');
    await handleIncoming(kind, id, {
      post_type: 'message', message_type: kind, _channel: channel,
      ...(kind === 'group' && { group_id: id, sub_type: 'normal' }),
      user_id: owner, self_id: '99999', message_id: ++counter, message: [text(value)], ...patch,
    }, cfg, { liveOneBot: channel === 'qq' });
  }
  return { calls, replies, history, extensions, send, cfg };
}

test('三种命令与旧 MOD 定向命令只调用一次统一服务，回执留在原会话', async () => {
  const { send, calls, replies, extensions, history } = chat();
  for (const [input, key, action, item = ''] of [
    ['/心', dm, '状态'], ['/HEART 日记', dm, '日记'], ['/成长 撤销 摄影', dm, '撤销', '摄影'],
    ['/心 免打扰 23-7', dm, '免打扰', '23-7'], ['/成长 开启主动', dm, '开启主动'],
    ['/heart 关闭主动', dm, '关闭主动'], ['/心 完成 阅读', dm, '完成', '阅读'],
    ['/hakimi-heart 心 梦境', dm, '梦境'], ['/哈基米之心 /HEART 心愿', dm, '心愿'], ['/旧心 心 平复', dm, '平复'],
    ['/心 本群开启', group, '本群开启'], ['/成长 本群开启', second, '本群开启'],
    ['/heart   恢复   音乐', group, '恢复', '音乐'], ['/心 清空 确认', second, '清空', '确认'],
  ]) {
    const before = Date.now();
    await send(input, key);
    assert.equal(calls.length, 1, input);
    const [scope, op, topic, at] = calls.pop();
    assert.deepEqual([scope, op, topic], [key, action, item]);
    assert.ok(Number.isSafeInteger(at) && at >= before && at <= Date.now());
    assert.deepEqual(replies.splice(0), [[key, '本次回执']]);
  }
  assert.deepEqual(extensions, []);
  assert.deepEqual(history, []);
  const reserved = chat({ extensionManager: { list: () => [{ id: 'hakimi-heart', enabled: false, reserved: true }] } });
  await reserved.send('/hakimi-heart 心 日记');
  await reserved.send('/哈基米之心 /heart 开启');
  assert.deepEqual(reserved.calls.map(c => c[1]), ['日记', '开启']);
  await reserved.send('/help 管理');
  assert.doesNotMatch(reserved.replies.at(-1)[1], /hakimi-heart/);
});

test('非主人、额外管理员、外部角色、非原始文字及身份冲突均不能操作或回退给旧 MOD', async () => {
  const command = '/心 本群开启';
  const { send, calls, replies, extensions } = chat({ ownerContext: { isTargetKey: k => k === second } });
  for (const patch of [
    { user_id: other }, { user_id: admin }, { user_id: [owner] }, { sender: { user_id: other } },
    { self_id: owner }, { self_id: null }, { group_id: ['20001'] },
    { post_type: 'message_sent' }, { message_type: 'private' }, { anonymous: {} }, { sub_type: 'notice' },
    { group_id: '20002' }, { _channel: 'unknown' }, { message: command },
    { message: [{ type: 'reply', data: { id: '70' } }, text(command)] },
  ]) await send(command, group, patch);
  await send(command, second);
  await send('/成长 开启', 'wechat:private:10001');
  await send('/心 日记', 'qq:private:10002');
  await send('/hakimi-heart 心 日记', 'qq:private:10003', { user_id: admin });
  await send('/heart 清空 确认', dm, { post_type: 'message_sent' });
  await send('', dm, { message: '/心 清空 确认[CQ:face,id=1]' });
  assert.deepEqual([calls, replies, extensions], [[], [], []]);

  const rendered = chat({ segmentsToText: async () => '/心 清空 确认' });
  await rendered.send('原文里没有口令');
  await rendered.send('', dm, { message: [{ type: 'record', data: {} }] });
  assert.deepEqual([rendered.calls, rendered.replies, rendered.extensions], [[], [], []]);
});

test('纯文字兼容私聊 CQ 字符串及分段输入，拒绝跨端会话和未准入消息', async () => {
  const { send, calls } = chat();
  await send('', dm, { message: '/心 日记' });
  await send('', group, { user_id: Number(owner), message: [text(' /he'), text('art 本群开启 ')] });
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [[dm, '日记'], [group, '本群开启']]);
  for (const guards of [
    { ownerContext: { isTargetKey: () => true } }, { modeAllowed: () => false },
    { ignoredSender: () => true }, { isSessionAllowedInCurrentMode: () => false },
    { convKey: () => 'wechat:private:10001' }, { convKey: () => 'qq:group:10001' },
  ]) {
    const guarded = chat(guards);
    await guarded.send('/心 开启');
    assert.deepEqual([guarded.calls, guarded.replies, guarded.extensions], [[], [], []]);
  }
});

test('群里不调用私聊功能、联动或全局设置，额外参数和未确认清空不改变档案', async () => {
  const { send, calls, replies, extensions } = chat();
  for (const item of ['日记', '梦境', '成长', '心愿', '完成 摄影', '平复', '联动', '断开',
    '免打扰 开', '关闭主动', '开启主动']) {
    await send('/心 ' + item, group);
    assert.match(replies.pop()[1], /本群/);
  }
  await send('/哈基米之心 heart 日记', group);
  await send('/成长 开启 qq:private:10001', group);
  await send('/心 清空', group);
  await send('/心 本群开启', dm);
  await send('/heart 清空 确认 先别清空', dm);
  assert.equal(replies.length, 5);
  assert.deepEqual([calls, extensions], [[], []]);
});

test('关闭长期记忆后仍可暂停、断开或确认清空，缺少服务时不回退旧引擎', async () => {
  const { send, cfg, calls, replies } = chat();
  cfg.socialV2.memoryV2.enabled = false;
  for (const input of ['/心 开启', '/heart', '/成长 联动', '/心 开启主动']) {
    await send(input);
    assert.match(replies.pop()[1], /请先开启长期记忆/);
  }
  await send('/成长 暂停', group);
  await send('/心 断开');
  await send('/心 关闭主动');
  await send('/heart 清空 确认');
  assert.deepEqual(calls.map(c => c.slice(0, 3)), [
    [group, '暂停', ''], [dm, '断开', ''], [dm, '关闭主动', ''], [dm, '清空', '确认'],
  ]);
  const offline = chat({ sqliteMemory: null });
  await offline.send('/心 日记');
  assert.match(offline.replies[0][1], /暂不可用/);
  assert.deepEqual(offline.extensions, []);
});

function memoryFixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-qq-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => owner });
  t.after(() => {
    memory.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return memory;
}

test('原有已授权群沿用档案，其他群只能本群开启，暂停或清空互不影响', async t => {
  const memory = memoryFixture(t);
  memory.growth.command(group, '本群开启');
  const { send } = chat({ sqliteMemory: memory });
  await send('/心 开启');
  await send('/heart 开启', second);
  assert.equal(memory.growth.snapshot(second), null);
  await send('/成长 本群开启', second);
  await send('/心 暂停', group);
  assert.equal(memory.growth.snapshot(group).enabled, false);
  assert.equal(memory.growth.snapshot(second).enabled, true);
  await send('/heart 开启', group);
  await send('/成长 清空 确认', second);
  assert.equal(memory.growth.snapshot(second), null);
  assert.equal(memory.growth.snapshot(group).enabled, true);
  assert.equal(memory.growth.snapshot(dm).enabled, true);
});

test('QQ 入站到 SQLite 与控制台读数一致，重投只采集一次，群无法改私聊设置', async t => {
  const sqliteMemory = memoryFixture(t);
  const rows = new Map([dm, group].map(k => [k, { recentMessages: [], unread: [], bootstrapSent: true }]));
  const getSocialV2State = key => rows.get(key);
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    cfg: { ownerQQ: owner }, sqliteMemory, getSocialV2State, getCurrentMode: () => 'reserved2',
    seenMessageIds: new Set(), isOwnerQqSessionKey: k => k === dm, onOwnerPrivateIncomingV2() {},
    rememberSeenForwardIds: (_key, ids) => ids, saveSocialV2State() {}, sanitizeDisplayName: s => String(s).trim(),
  });
  const { send, replies } = chat({ sqliteMemory, getSocialV2State, appendSocialV2Message });
  await send('/心 开启');
  await send('/成长 本群开启', group);
  await send('下次一起拍照', dm, { message_id: 101 });
  await send('下次一起拍照', dm, { message_id: 101 });
  await send('想弹吉他', group, { message_id: 101, user_id: other });
  await send('/heart 免打扰 22-6');
  await send('/成长 免打扰 10-14', group);
  await send('/成长 状态');
  assert.match(replies.at(-1)[1], /哈基米之心已开启/);
  await send('/心', group);
  assert.match(replies.at(-1)[1], /本群/);
  assert.doesNotMatch(replies.at(-1)[1], /摄影|心愿|心情/);
  const { state, config } = sqliteMemory.growth.getUiSnapshot();
  assert.deepEqual([config.dndStartHour, config.dndEndHour], [22, 6]);
  assert.equal(state.count, 1);
  for (const [scope, topic] of [[dm, '摄影'], [group, '音乐']]) {
    const profile = sqliteMemory.growth.snapshot(scope);
    assert.equal(profile.count, 1);
    assert.deepEqual(Object.keys(profile.evidence), [topic]);
    assert.equal(rows.get(scope).unread.length, 1);
  }
});

test('普通消息仍走原有记录和插件路径，停止对旧内置核心的重复采集', async t => {
  const old = globalThis.__hakimiBuiltinHeart;
  let observed = 0;
  globalThis.__hakimiBuiltinHeart = { observeMessage() { observed++; } };
  t.after(() => {
    if (old === undefined) delete globalThis.__hakimiBuiltinHeart;
    else globalThis.__hakimiBuiltinHeart = old;
  });
  const { send, history, extensions, calls } = chat();
  await send('晚安，明天去拍照');
  await send('今天天气真好', group);
  await send('/心情');
  await send('/heartbeat');
  await send('/other 心');
  assert.equal(observed, 0);
  assert.deepEqual(history.map(a => [a[0], a[3], a[11]]), [[dm, '晚安，明天去拍照', true], [group, '今天天气真好', true]]);
  assert.deepEqual(extensions, ['onMessage', 'onMessage', '/心情', '/heartbeat', '/心']);
  assert.deepEqual(calls, []);
});

test('机器人回显、署名和会话冲突只进普通历史，不成为本人习惯或群成长证据', async () => {
  const { send, history, calls } = chat();
  for (const [key, patch] of [
    [dm, { post_type: 'message_sent' }], [dm, { sender: { user_id: '99999' } }],
    [dm, { message_type: 'group' }], [dm, { user_id: other }], [group, { group_id: '20002' }],
    [group, { user_id: other, sender: { user_id: owner } }], [group, { anonymous: {} }],
    [group, { post_type: 'message_sent' }], [group, { _channel: 'unknown' }],
  ]) {
    await send('一起拍照', key, patch);
    assert.equal(history.length, 1);
    const args = history.pop();
    assert.deepEqual([args[0], args[3], args[11]], [key, '一起拍照', false]);
  }
  assert.deepEqual(calls, []);
});

test('帮助目录对三个别名只展示统一用法，旧 MOD 不引导用户另建档案', async () => {
  const { send, replies } = chat();
  for (const term of ['心', 'heart', '/成长']) {
    await send('/help ' + term);
    const [, help] = replies.pop();
    assert.match(help, /\/心 本群开启/);
    assert.match(help, /仅主人/);
    assert.match(help, /\/heart、\/成长/);
    assert.doesNotMatch(help, /重名消歧|hakimi-heart/);
  }
  await send('/help 心', group, { user_id: other });
  assert.doesNotMatch(replies.pop()[1], /本群开启/);
});
