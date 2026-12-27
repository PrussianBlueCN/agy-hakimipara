import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createIncomingCommandAndChatHandler } from '../src/bridge/incoming-command-and-chat-handler.js';
import { watchWakeMessages } from '../src/bridge/message-intake.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';

function groupChat(cfg) {
  const st = { recentMessages: [], unread: [], bootstrapSent: true };
  const socialV2 = { paused: false, conversations: new Map([['qq:group:12345', st]]) };
  const shared = {
    getSocialV2: () => socialV2, getSocialV2State: () => st,
    getCurrentMode: () => 'reserved2', getSelfUserId: () => '88888',
    convKey: (kind, id, channel) => [channel, kind, id].join(':'),
    messageMediaStore: new Map(), saveSocialV2State() {}, log() {},
  };
  const { appendSocialV2Message } = createWakePromptAndScheduler({
    ...shared, cfg, seenMessageIds: new Set(), isOwnerQqSessionKey: () => false,
    rememberSeenForwardIds: (_key, ids) => ids, sqliteMemory: { recordEvent() {} },
  });
  const { handleRecallNotice } = createMuxPendingAndNoticeHelpers({
    ...shared, canonicalV2Key: key => key, replyInfoCache: new Map(), seenForwardIds: new Map(),
  });
  const { handleIncoming, recallIncoming } = createIncomingCommandAndChatHandler({
    ...shared, appendSocialV2Message, getCfg: () => cfg,
    getSelfDisplayName: () => '助手', getBot: () => null,
    sessionTransportMap: new Map(), qqEntityIds: { groups: new Set() },
    pending: new Map(), factCheckAutoCooldown: new Map(),
    modeAllowed: () => true, ignoredSender: () => false, isSessionAllowedInCurrentMode: () => true,
    extractMediaFromSegments: () => [], readRoleState: () => ({}),
    resolveSessionWakeOverrideV2: () => null, feedSlangWindow() {}, isGroupMutedNow: () => false,
    repeatChain: { observe: () => ({ shouldRepeat: false }) }, hasAtAllWithoutExplicitSelf: () => false,
    evaluateWakeTriggerV2: () => null, extendPendingMessageMergeV2: () => false,
    sanitizeDisplayName: v => String(v ?? '').trim(), appendActivity() {},
  });
  let id = 0;
  async function receive(user, text) {
    const event = {
      post_type: 'message', message_type: 'group', group_id: 12345, self_id: 88888,
      user_id: user, message_id: ++id, message: [{ type: 'text', data: { text } }],
    };
    await handleIncoming('group', 12345, event, cfg, { liveOneBot: true });
    const row = st.unread.at(-1);
    assert.equal(row?.messageId, String(id));
    assert.equal(row.plain, text);
    return row;
  }
  function recall(row) {
    const notice = { notice_type: 'group_recall', group_id: 12345, message_id: row.messageId };
    recallIncoming(notice);
    assert.equal(handleRecallNotice(notice), true);
  }
  return { receive, recall };
}

test('默认和非布尔开关下，文字纠正保留多人合并回合，QQ 原生撤回仍取消', async () => {
  for (const value of [undefined, false, 'false', 'true', 1, null]) {
    const cfg = value === undefined ? {} : { socialV2: { fastPath: { cancelOnTextCorrection: value } } };
    const { receive, recall } = groupChat(cfg);
    const a = await receive(11111, '明天吃什么');
    const b = await receive(22222, '几点出发');
    const merged = watchWakeMessages([a, b]);
    const other = watchWakeMessages([b]);
    await receive(11111, '不对，我说的是后天');
    await receive(11111, '先别回');
    assert.equal(merged.aborted, false, JSON.stringify(value));
    recall(a);
    assert.equal(merged.aborted, true);
    assert.equal(other.aborted, false);
  }
});

test('配置读盘、局部更新及重载均只接受布尔 true，开启后沿用同一发言人的纠正规则', async t => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-correction-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
  const { loadConfig } = createConfigAndTokenGuard({
    ROOT, log() {}, setRoleInjectMaxChars() {}, safeResolveAgyBinary: value => value,
  });
  const file = path.join(ROOT, 'config.json');
  for (const value of [undefined, 1, false, true]) {
    write(file, value === undefined ? {} : { socialV2: { fastPath: { cancelOnTextCorrection: value } } });
    assert.equal(loadConfig().socialV2.fastPath.cancelOnTextCorrection, value === true);
  }
  // 普通保存会再次合入磁盘上的旧值，检查读盘和保存两个入口。
  write(file, { socialV2: { fastPath: { cancelOnTextCorrection: 'true' } } });
  const cfg = loadConfig();
  assert.equal(cfg.socialV2.fastPath.cancelOnTextCorrection, false);
  const route = createSocialV2WakeAndWaitRoutes({
    ROOT, cfg, log() {}, atomicWriteJson: write,
    readConfigObject: name => JSON.parse(fs.readFileSync(name, 'utf8')),
  });
  async function update(fastPath, expected) {
    let response;
    await route({ method: 'POST' }, {}, { pathname: '/api/socialV2/config' }, {
      readBody: async () => fastPath ? { fastPath } : {}, sendJson: body => { response = body; },
    });
    assert.equal(response.ok, true);
    assert.equal(cfg.socialV2.fastPath.cancelOnTextCorrection, expected);
    assert.equal(loadConfig().socialV2.fastPath.cancelOnTextCorrection, expected);
    assert.equal(cfg.socialV2.fastPath.debouncePrewarm, true);
  }
  await update(undefined, false);
  const { receive } = groupChat(cfg);
  const own = watchWakeMessages([await receive(11111, '看一下周末计划')]);
  const other = watchWakeMessages([await receive(22222, '周末可能下雨')]);
  await update({ cancelOnTextCorrection: true }, true);
  await update({ simpleQuestionCompact: false }, true);
  await receive(11111, '今天是周五');
  assert.equal(own.aborted, false);
  await receive(11111, '刚才那个不算');
  assert.equal(own.aborted, true);
  assert.equal(other.aborted, false);
  for (const value of ['true', 1, false]) {
    await update({ cancelOnTextCorrection: value }, false);
    await receive(22222, '不对');
    assert.equal(other.aborted, false);
  }
});
