import test from 'node:test';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import { normalizeOwnerProactiveState } from '../src/owner-proactive.js';
import { createBurstAndV2Sender } from '../src/bridge/burst-and-v2-sender.js';
import { captureHeartSend, isHeartShareTurn } from '../src/bridge/owner-heart-share.js';
import { buildOwnerRecentCrossChannelDialog } from '../src/desktop-pet.js';
import { buildPrivateCrossGroupMemory } from '../src/bm25-search.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { createSnapshotAndNoticesRuntime } from '../src/bridge/social-v2-snapshot-and-notices.js';
import { createCompanionAndSlowRuntime } from '../src/bridge/companion-and-slow-runtime.js';
import { createWakeAndRoleHelpers } from '../src/bridge/social-v2-wake-and-role-helpers.js';
import { atomicWriteJson, readJsonSafe } from '../src/bridge/bootstrap-fs-and-lock.js';
import { parsePlatformKey, isGroupSessionKey } from '../src/platform-key.js';
import { createChatBots, telegramMessage, discordMessage, settings } from '../src/chat-bots.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const uid = '310001', dm = 'qq:private:' + uid, group = 'qq:group:310001', plain = '早安，今天想拍照';
const yes = () => true, no = () => false, noop = () => {}, empty = () => '';
const { extractContextQueryV2 } = createWakeAndRoleHelpers({});

// 真实唤醒、构建提示和发送后回执。只有模型、扩展和记忆读写用本地记录器替代。
function fixture(t, { key = dm, owner = key === dm, hooks = true, unified = true } = {}) {
  const calls = { observe: [], before: [], after: [], hooks: [], legacy: [], delivered: [], profiles: [] };
  const switches = { owner, enabled: true, allowed: true, provider: false, mode: 'reserved2', skip: false };
  const cfg = { ownerQQ: uid, socialV2: { enabled: true, memoryV2: { enabled: true },
    context: { privateReadGroupMemory: false }, fastPath: { enabled: true }, wake: {}, sticker: { enabled: false } } };
  const st = { unread: [], recentMessages: [], lastUnreadSeq: 0, agentToken: 'offline',
    wakeConfig: { infinite: true }, wakeTimes: [], sendTimes: [], ownerProactive: {} };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const old = globalThis.__hakimiBuiltinHeart;
  globalThis.__hakimiBuiltinHeart = {
    isSessionEnabled: yes,
    onBeforeWake(p) { calls.legacy.push(p); return { active: true, extraPrompt: '旧内置心' }; },
    onAfterReply(p) { calls.legacy.push(p); },
  };
  t.after(() => { globalThis.__hakimiBuiltinHeart = old; });
  const growth = {
    unified, isSessionEnabled: () => switches.enabled,
    observe(...args) { calls.observe.push(args); },
    snapshot(k) { calls.profiles.push(k); return { enabled: true, linked: true, privateData: '私密档案' }; },
    hint: k => k === group ? '当前群成长' : '原有相处提示',
    onBeforeWake(p) { calls.before.push(p); return { active: true, extraPrompt: '主人私聊梦境' }; },
    onAfterReply(p) { calls.after.push(p); },
  };
  const sqliteMemory = { growth, buildPromptInjection: empty, recordEvent(e) {
    if (e.habitEvidence && !e.isSelf) growth.observe(e.scope, e.userId, e.text, e.ts);
  } };
  const checkOwner = () => switches.owner;
  const deps = {
    cfg, socialV2, getCfg: () => cfg, getSocialV2: () => socialV2, sqliteMemory,
    getCurrentMode: () => switches.mode, getSocialV2State: () => st, getState: () => ({ sessions: {} }),
    isSessionAllowedInCurrentMode: () => switches.allowed, allowed: yes, isGroupMutedNow: no,
    isOwnerChatSessionKey: checkOwner, isOwnerQqSessionKey: checkOwner, isOwnerPrivateSessionKey: checkOwner,
    ownerContext: { isTargetKey: () => switches.provider, getLatestContext: () => null, getActiveScopeId: empty, recordDeliveredText: noop },
    extensionManager: hooks ? { runHook(name, ctx, options) {
      calls.hooks.push({ name, ctx, options });
      return { skip: switches.skip, extraPrompts: [{ extensionId: 'hakimi-heart', text: '旧心插件' }, { extensionId: 'other', text: '普通扩展' }] };
    } } : null,
    parsePlatformKey, isGroupSessionKey, canonicalV2Key: k => k, getSelfUserId: () => '911111',
    getSelfDisplayName: () => '小猫', getSelfNickCandidates: () => ['小猫'], isCliProcessIdentityBound: yes,
    seenMessageIds: new Set(), rememberSeenForwardIds: (_, ids) => ids, saveSocialV2State: noop, log: noop,
    rollbackFactCheckAutoCooldown: noop, clearPendingFactCheckCooldown: noop,
    onOwnerPrivateIncomingV2: noop, onOwnerPrivateSentV2: noop, recordSmartChimeReply: noop,
    redactKnownTokensOnly: x => x, ensureOwnerProactiveState: () => st.ownerProactive,
    getStickerEntries: () => [], v2ToolEnabled: yes, wakeReasonSeq: () => 1, findV2MessageBySeq: () => st.unread[0],
    roleForWake: () => ({ full: false, text: '角色' }), resolveSessionRole: () => '小猫',
    selfIdentityTextV2: empty, extractContextQueryV2, formatMemoryV2: empty, sharedMemory: { buildPromptInjection: empty },
    companionState: { buildPromptLine: empty }, agyDailySchedule: { buildPromptInjection: empty, getActiveStudioLinkText: empty },
    groupStyleManager: { buildPromptInjection: empty }, ownerProactiveScheduler: { getOwnerProactiveSchedule: () => ({}) },
    refImageStore: { getStudioConfig: () => ({ enabled: false }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, resolveSessionPromptHintsV2: () => ({ participationHintEnabled: false }),
    formatParticipationV2: empty, formatInitialPromptV2: empty, replyTimingV2: () => ({ remainingQuietMs: 0 }),
    buildTimeSenseLine: empty, selfRefShownSessions: new Set(), pendingWakeKeys: new Set(), promptQueues: new Map(),
    hostLookupUsedKeys: new Set(), activeTurnReadOnlyLeases: new Map(), pendingFactCheckByKey: new Map(),
    pendingNcmEventByKey: new Map(), armPendingWakeLease: noop, disarmPendingWakeLease: noop,
    deliverPrompt(k, _, { wakeReason }) {
      switches.beforeBuild?.();
      calls.delivered.push(scheduler.buildWakePromptV2(k, wakeReason));
      return switches.deliveryResult ?? { ok: true };
    },
  };
  const scheduler = createWakePromptAndScheduler(deps);
  const snap = createSnapshotAndNoticesRuntime(deps);
  const append = () => scheduler.appendSocialV2Message(key, '测试', plain, plain, false, owner,
    '101', [], parsePlatformKey(key).id, [], Date.now(), true);
  const fire = async () => {
    await scheduler.sendWakePromptV2(key, key === group ? 'atMention' : 'private', Date.now());
    assert.equal(calls.delivered.length, 1);
    return calls.delivered[0];
  };
  return { cfg, socialV2, calls, deps, growth, switches, st, scheduler, append, fire,
    sent: (list = ['拍张春天的花吧']) => snap.recordSentMessagesV2(key, list) };
}

test('真实 SQLite 私聊入库、重复 ID、预热、唤醒、回复和重启后新旧视图均只计一次', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-heart-wake-'));
  const open = () => createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  let memory = open();
  t.after(() => { memory.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const f = fixture(t);
  Object.assign(f.deps.sqliteMemory, memory);
  assert.equal(memory.growth.unified, true);
  memory.growth.command(dm, '开启');
  memory.growth.command(group, '本群开启');
  assert.equal(memory.growth.isSessionEnabled(dm), true);
  const counts = () => {
    assert.equal(memory.growth.snapshot(dm).count, 1);
    assert.equal(memory.growth.getUiSnapshot().state.count, 1);
    assert.equal(memory.growth.snapshot(group).count, 0);
  };
  assert.ok(f.append());
  assert.equal(f.append(), undefined);
  assert.equal(f.st.unread.length, 1);
  counts();
  f.scheduler.prebuildWakePromptBundleV2(dm, 'private', f.st);
  assert.doesNotMatch(await f.fire(), /旧心插件|旧内置心/);
  f.sent();
  assert.equal(f.append(), undefined);
  counts();
  memory.close();
  memory = open();
  counts();
  assert.equal(existsSync(join(stateDir, 'hakimi-heart.json')), false);
  assert.deepEqual(f.calls.legacy, []);
});

test('真实跨日私聊可同时使用原有兴趣和梦境，均只注入一次', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-heart-dream-'));
  const morning = Date.parse('2026-12-23T08:00:00+08:00'), night = morning - 9 * 3600_000;
  t.mock.method(Date, 'now', () => morning);
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  t.after(() => { memory.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const f = fixture(t);
  Object.assign(f.deps.sqliteMemory, memory);
  memory.growth.command(dm, '开启', '', night);
  memory.growth.observe(dm, uid, '拍照，晚安', night);
  f.append();
  const prompt = await f.fire();
  assert.equal(prompt.match(/本会话跨天出现的线索「摄影」/g)?.length, 1);
  assert.equal(prompt.match(/可顺口说起这场虚构的梦/g)?.length, 1);
  assert.doesNotMatch(prompt, /最近对摄影感兴趣|旧心插件|旧内置心/);
  const again = f.scheduler.buildWakePromptV2(dm, 'private');
  assert.doesNotMatch(again, /可顺口说起这场虚构的梦/);
  assert.equal(memory.growth.getUiSnapshot().state.count, 1);
});

for (const hooks of [true, false]) {
  test('主人私聊只采集一次，相处提示与梦境各一条，真实回执回到同一档案，扩展=' + hooks, async t => {
    const f = fixture(t, { hooks });
    f.append();
    f.append();
    f.scheduler.prebuildWakePromptBundleV2(dm, 'private', f.st);
    assert.deepEqual(f.calls.before, []);
    const prompt = await f.fire();
    assert.equal(prompt.match(/原有相处提示/g)?.length, 1);
    assert.equal(prompt.match(/主人私聊梦境/g)?.length, 1);
    assert.doesNotMatch(prompt, /旧心插件|旧内置心/);
    if (hooks) assert.match(prompt, /普通扩展/);
    assert.equal(f.calls.observe.length, 1);
    assert.equal(f.calls.before.length, 1);
    const p = f.calls.before[0];
    assert.deepEqual(p, { sessionKey: dm, isOwnerSession: true, reason: 'private', unreadCount: 1, recentUserText: plain, nowMs: p.nowMs });
    assert.ok(p.nowMs > 0);
    f.sent([]);
    f.sent(['拍张春天的花吧', '好呀']);
    assert.deepEqual(f.calls.after.map(a => [a.sessionKey, a.messages]), [[dm, ['拍张春天的花吧', '好呀']]]);
    assert.equal(f.calls.observe.length, 1);
    assert.deepEqual(f.calls.profiles, []);
    assert.deepEqual(f.calls.legacy, []);
    assert.doesNotMatch(JSON.stringify(f.calls.hooks), /私密档案|主人私聊梦境|原有相处提示/);
  });
}

for (const [label, options, change] of [
  ['群聊与主人同号', { key: group }, noop],
  ['普通好友', { key: 'qq:private:310002' }, noop],
  ['暂停本档案', {}, f => { f.switches.enabled = false; }],
  ['关闭记忆', {}, f => { f.cfg.socialV2.memoryV2.enabled = false; }],
  ['暂停聊天', {}, f => { f.socialV2.paused = true; }],
  ['撤销授权', {}, f => { f.switches.allowed = false; }],
  ['切到外部角色', {}, f => { f.switches.provider = true; }],
  ['切换模式', {}, f => { f.switches.mode = 'chat'; }],
  ['主人换号', {}, f => { f.switches.owner = false; }],
]) {
  test('排队到实际投递期间复核权限，旧 MOD 不回退 · ' + label, async t => {
    const f = fixture(t, options);
    f.append();
    f.switches.beforeBuild = () => change(f);
    const prompt = await f.fire();
    f.sent();
    assert.doesNotMatch(prompt, /原有相处提示|主人私聊梦境|旧心插件|旧内置心/);
    if (options.key === group) assert.match(prompt, /当前群成长/);
    assert.deepEqual(f.calls.before, []);
    assert.deepEqual(f.calls.after, []);
    assert.deepEqual(f.calls.legacy, []);
    assert.deepEqual(f.calls.profiles, []);
  });
}

test('扩展拦截和旧回合剩余提示不能触发主人心智，旧提示不恢复', async t => {
  const f = fixture(t);
  f.append();
  f.switches.skip = true;
  await f.scheduler.sendWakePromptV2(dm, 'private');
  assert.deepEqual(f.calls.before, []);
  assert.deepEqual(f.calls.delivered, []);
  f.st.pendingExtExtraPrompt = { text: '旧心插件', at: Date.now() };
  assert.doesNotMatch(f.scheduler.buildWakePromptV2(dm, 'replyCheck'), /旧心插件|主人私聊梦境/);
  assert.deepEqual(f.calls.before, []);
});

test('还原的历史未读只保留既有相处提示，不会消费新梦境', async t => {
  const f = fixture(t);
  const row = structuredClone(f.append());
  f.st.recentMessages = f.st.unread = [row];
  const prompt = await f.fire();
  assert.match(prompt, /原有相处提示/);
  assert.doesNotMatch(prompt, /主人私聊梦境/);
  assert.deepEqual(f.calls.before, []);
});

test('附加提示读取异常时保留已有成长提示，不能回退旧引擎', async t => {
  const f = fixture(t);
  f.append();
  f.growth.onBeforeWake = () => { throw Error('模拟失败'); };
  const prompt = await f.fire();
  assert.match(prompt, /原有相处提示/);
  assert.doesNotMatch(prompt, /旧内置心|旧心插件|主人私聊梦境/);
  assert.deepEqual(f.calls.legacy, []);
});

test('未接统一服务的旧安装保留既有处理路径', async t => {
  const f = fixture(t, { unified: false });
  f.append();
  const prompt = await f.fire();
  f.sent();
  assert.match(prompt, /旧内置心/);
  assert.doesNotMatch(prompt, /旧心插件|主人私聊梦境/);
  assert.equal(f.calls.legacy.length, 2);
  assert.equal(f.calls.hooks[0].options.heartSnapshot.privateData, '私密档案');
});

test('平台适配前保留直接私聊证据，引用、转发、媒体、群聊不能伪装成本人原话', () => {
  const bot = { id: 9, username: 'cat' };
  const tg = { from: { id: 3 }, chat: { id: 3, type: 'private' }, text: plain };
  const dc = { channel: { type: 1 }, type: 0, author: { id: '3' }, content: plain, mentions: {} };
  assert.equal(telegramMessage(tg, bot).directText, true);
  assert.equal(discordMessage(dc, bot).directText, true);
  for (const extra of [{ reply_to_message: {} }, { external_reply: {} }, { forward_origin: {} },
    { forward_from: {} }, { quote: {} }, { entities: [{ type: 'blockquote' }] }, { chat: { id: -5, type: 'group' } },
    { voice: { duration: 3, file_id: 'clip' } }, { photo: [{ file_id: 'img' }], caption: plain }]) {
    assert.equal(telegramMessage({ ...tg, ...extra }, bot, true, true).directText, false);
  }
  for (const extra of [{ reference: {} }, { guildId: '9' }, { type: 19 }, { channel: { type: 3 } },
    { messageSnapshots: { size: 1 } }, { attachments: [{ contentType: 'image/png' }] }, { content: '> ' + plain }]) {
    assert.equal(discordMessage({ ...dc, ...extra }, bot).directText, false);
  }
});

test('已绑定外部私聊仅学习本人原话，不透传心情、档案和回执，解绑或暂停后不再使用', async t => {
  const f = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'hk-bound-heart-'));
  const oldClose = globalThis.__runtimeDbClose, oldStop = globalThis.__qqCatStopNcm;
  const oldConfig = process.env.ANTIGRAVITY_CONFIG_DIR;
  process.env.ANTIGRAVITY_CONFIG_DIR = root;
  globalThis.__runtimeDbClose = undefined;
  let rt, bots;
  t.after(() => {
    bots?.close();
    rt?.stopQzoneAutoScheduler();
    globalThis.__qqCatStopNcm?.();
    globalThis.__runtimeDbClose?.();
    globalThis.__runtimeDbClose = oldClose;
    globalThis.__qqCatStopNcm = oldStop;
    if (oldConfig === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
    else process.env.ANTIGRAVITY_CONFIG_DIR = oldConfig;
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(f.cfg, { qzone: { enabled: false }, ncm: { enabled: false }, douyin: { enabled: false }, doctor: { autoHeal: false } });
  const api = { events: {}, sessions: { create: noop, prompt: ({ content }) => {
    f.calls.delivered.push(content[0].text);
    return { result: { ok: true } };
  } } };
  rt = createCompanionAndSlowRuntime({
    ...f.deps, ROOT: root, CODE_ROOT: root, STATE_DIR: root, getBot: () => null,
    readJsonSafe, atomicWriteJson, getApi: () => api, getDshReady: yes, getIsAgyBackend: no,
    genericChannelLocks: new Map(), genericWakeCounter: new Map(), learnerSessions: new Set(), learnerCollectors: new Map(),
    currentRoleHintV2: empty, ensureChatModel: noop, waitLearnerTurn: () => '[SILENT]', isSilentMarker: yes,
    hasKnownTokenFragment: no, isOwnerUpdateNotifyDisabled: yes, convKey: (k, id, platform) => [platform, k, id].join(':'),
    runtimeDb: { reclaimTimedOutTasks: () => 0, claimNextTask: () => null },
  });
  let receive, last, seq = 0;
  const errors = [];
  bots = createChatBots({ currentOwner: () => uid, connect: { telegram: async (_, signal, fn) => { receive = fn; } },
    reply: async (m, config) => {
      last = m;
      const result = await rt.handleGenericChannelMessage(m, config);
      if (!result.ok) errors.push(result.error);
      return result;
    } });
  const token = '1:' + 'x'.repeat(24);
  bots.apply('telegram', settings('telegram', { enabled: true, dm: true, users: '3,4', ownerUser: '3', ownerQQ: uid, token }));
  const deliver = async (extra = {}) => {
    const before = f.calls.delivered.length;
    receive(telegramMessage({ from: { id: 3 }, chat: { id: 3, type: 'private' }, text: plain, message_id: ++seq, ...extra },
      { id: 9, username: 'cat' }), noop);
    await tick();
    assert.deepEqual(errors, []);
    assert.equal(f.calls.delivered.length, before + 1);
    return f.calls.delivered.at(-1);
  };
  assert.match(await deliver(), /原有相处提示/);
  assert.deepEqual(f.calls.observe.map(a => a.slice(0, 3)), [[dm, uid, plain]]);
  for (const extra of [{ reply_to_message: {} }, { forward_origin: {} }, { text: '[语音] ' + plain },
    { text: token + plain }, { from: { id: 4 }, chat: { id: 4, type: 'private' } }]) {
    assert.doesNotMatch(await deliver(extra), /原有相处提示/);
  }
  f.switches.provider = true;
  assert.doesNotMatch(await deliver(), /原有相处提示/);
  f.switches.provider = false;
  f.socialV2.paused = true;
  assert.doesNotMatch(await deliver(), /原有相处提示/);
  f.socialV2.paused = false;
  bots.close();
  assert.equal((await rt.handleGenericChannelMessage(last, {})).ok, false);
  assert.equal(f.calls.observe.length, 1);
  assert.doesNotMatch(f.calls.delivered.join('\n'), /私密档案|主人私聊梦境|旧内置心|旧心插件/);
  for (const name of ['legacy', 'profiles', 'hooks', 'before', 'after']) assert.deepEqual(f.calls[name], []);
  assert.equal(existsSync(join(root, 'hakimi-heart.json')), false);
});

// Real owner scheduler -> prompt -> QQ text transport -> SQLite. Only the
// model output, platform and clock are fake. No timer is needed for wishes.
function shareFixture(t, { own = false, enabled = true } = {}) {
  const now = Date.parse('2026-11-24T20:30:00+08:00');
  const day = 86400_000;
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-private-share-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  const f = fixture(t, { hooks: false });
  const { st, deps, cfg, socialV2 } = f;
  t.after(() => {
    clearTimeout(st.proactiveTimer);
    memory.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  Object.assign(deps.sqliteMemory, memory);
  const g = memory.growth;
  g.command(dm, '开启', '', now - day * 7);
  if (own) {
    g.observe(dm, uid, '我最近喜欢玩游戏', now - day * 4);
    g.observe(dm, uid, '游戏真有趣', now - day * 2);
  } else g.observe(dm, uid, '下次一起去拍月亮吧', now - day * 4);
  g.command(dm, '开启主动', '', now - day);
  cfg.socialV2.proactive = { ownerPrivateEnabled: enabled };
  st.lastIncomingAt = now - day;
  st.ownerProactive = normalizeOwnerProactiveState({ lastChatTime: now - day });
  const owner = createOwnerProactiveScheduler({
    ...deps, rootDir: stateDir, convKey: (kind, id, platform) => [platform, kind, id].join(':'),
    boundedTimerDelay: v => v, isOnebotOnline: yes, getDshReady: yes,
    proactiveTargetEnabled: key => key === dm && cfg.socialV2.proactive.ownerPrivateEnabled,
    isConversationBusyV2: no, ensureWakeableV2: noop, sendWakePromptV2: f.scheduler.sendWakePromptV2,
  });
  Object.assign(deps.ownerProactiveScheduler, owner);
  const snapshot = createSnapshotAndNoticesRuntime({ ...deps, onOwnerPrivateSentV2: owner.onOwnerPrivateSentV2 });
  const state = () => g.getUiSnapshot().state;
  const messages = [];
  let ship = async (_action, p) => {
    messages.push(p.message.map(m => m.data.text).join(''));
    return { message_id: messages.length };
  };
  const sender = createBurstAndV2Sender({
    ...deps, SEND_TIMEOUT_MS: 3000, getBotForKey: () => ({ call: (...args) => ship(...args) }),
    sendChainFor: () => Promise.resolve(), sendChainKey: k => k, rememberSendChain: (_k, p) => p,
    runInActiveSendChain: (_k, fn) => fn(), captureSendGuard: () => noop, sleep: noop,
    hasKnownTokenFragment: no, escapeCqText: s => s, withTimeout: p => p, lastSendFailed: new Map(),
    trySendGroupForward: no, rememberSelfSentMessageId: noop, cancelProactiveCheckV2: noop, markGroupMuted: noop,
    getTypingScale: () => 1, isProactiveSessionTurn: yes, randInt: min => min,
  });
  return { ...f, owner, memory, g, messages, state, now, advance: ms => { clock += ms; },
    fail: () => { ship = async () => { throw new Error('测试发送失败'); }; },
    async wake() {
      const res = owner.runOwnerProactiveCheckNowV2(dm);
      await tick();
      return { res, prompt: f.calls.delivered.at(-1) || '' };
    },
    async send(...lines) {
      const actual = await sender.sendMessagesV2(dm, lines, [], null);
      snapshot.recordSentMessagesV2(dm, actual);
      return actual;
    },
  };
}

test('主动分享沿用主人的一次检查，生成提示不扣次数，只有真实可见的第二条消息命中才记账', async t => {
  const f = shareFixture(t);
  const { res, prompt } = await f.wake();
  assert.equal(res.triggered, true);
  assert.equal(f.calls.delivered.length, 1);
  assert.match(prompt, /共同心愿/);
  assert.match(prompt, /拍月亮/);
  assert.equal(f.state().proactiveToday, 0);
  assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, []);
  assert.ok(isHeartShareTurn(f.st, dm));
  await f.send('突然想到一件事');
  assert.equal(f.state().proactiveToday, 0);
  assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, [f.now], '首个可见气泡已经算普通联系');
  assert.ok(isHeartShareTurn(f.st, dm));
  await f.send('哪天一起拍月亮怎么样？');
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, [f.now], '同轮后续气泡不重复计算');
  assert.equal(f.state().proactiveToday, 1);
  assert.equal(f.state().wishDetails[0].remindedAt, f.now);
  assert.equal(f.st.ownerProactive.unansweredProactiveCount, 1);
  assert.ok(f.st.recentMessages.filter(m => m.isSelf).every(m => m.heartShare === true));
  assert.equal(f.owner.getCombinedOwnerContextV2().recentMessages.some(m => m.heartShare), false);
  f.st.recentMessages.push({ isSelf: true, plain: '普通互通保留', time: f.now, ts: f.now });
  const peer = 'wechat:private:' + uid;
  const other = buildPrivateCrossGroupMemory({ privateKey: peer, isOwner: true, ownerQQ: uid, ownerWechatId: uid,
    privateEntries: [{ key: dm, state: f.st }], nowMs: f.now });
  const desktop = buildOwnerRecentCrossChannelDialog({ socialV2: f.socialV2, ownerQq: uid, nowMs: f.now }).block;
  for (const block of [other, desktop]) {
    assert.match(block, /普通互通保留/);
    assert.doesNotMatch(block, /拍月亮|突然想到/);
  }
  f.owner.onOwnerProactiveTurnEndedV2(dm, true);
  assert.equal(isHeartShareTurn(f.st, dm), false);
});

for (const outcome of ['投递被拒', '投递跳过', '会话被暂停']) {
  test('失败的主动唤醒不占普通联系次数，也不阻塞下一次正常唤醒 · ' + outcome, async t => {
    const f = shareFixture(t);
    if (outcome === '会话被暂停') f.socialV2.paused = true;
    if (outcome === '投递被拒') f.switches.deliveryResult = { ok: false };
    if (outcome === '投递跳过') f.switches.deliveryResult = { skipped: true };
    await f.wake();
    assert.equal(f.calls.delivered.length, outcome === '会话被暂停' ? 0 : 1);
    assert.equal(f.st.ownerProactive.pendingProactiveTurn, false);
    assert.equal(isHeartShareTurn(f.st, dm), false);
    assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, []);
    assert.equal(f.state().proactiveToday, 0);
    f.socialV2.paused = false;
    f.switches.deliveryResult = undefined;
    f.advance(1000);
    const next = await f.wake();
    assert.equal(next.res.triggered, true);
    assert.ok(isHeartShareTurn(f.st, dm));
    await f.send('想一起去拍月亮吗');
    assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, [f.now + 1000]);
    assert.equal(f.state().proactiveToday, 1);
  });
}

test('角色自主心愿不得说成主人承诺，首泡、同轮分次发送或分片均受保护', async t => {
  const f = shareFixture(t, { own: true });
  assert.equal(f.state().wishDetails[0].source, 'self');
  const { prompt } = await f.wake();
  assert.match(prompt, /自己新萌生的愿望/);
  assert.doesNotMatch(prompt, /主人明确答应过/);
  await f.send('突然有个灵感');
  await assert.rejects(f.send('你之前答', '应过陪我设计一个小游戏。'));
  assert.equal(f.messages.length, 1);
  assert.equal(f.state().proactiveToday, 0);
  assert.equal(f.memory.listPromises({scope:dm}).length, 0);
});

test('两次调用先排队后送达，第二条仍须结合首条消息重新核对归属', async t => {
  const f = shareFixture(t, { own: true });
  await f.wake();
  const capture = text => captureHeartSend(f.st, dm, [text], () => f.cfg);
  const first = capture('你答');
  const next = capture('应过要陪我设计一个小游戏');
  first.check();
  first.delivered('你答', '你答', '100');
  assert.throws(() => next.check(), /误认约定/);
  assert.equal(f.state().proactiveToday, 0);
});

test('普通的自主分享实际送达，不增加承诺或挪用额外次数', async t => {
  const f = shareFixture(t, { own: true });
  assert.match((await f.wake()).prompt, /设计一个小游戏/);
  await f.send('我突然好想设计一个小游戏');
  assert.equal(f.state().proactiveToday, 1);
  assert.equal(f.state().wishDetails[0].source, 'self');
  assert.equal(f.memory.listPromises({scope:dm}).length, 0);
  await f.send('你觉得做成解谜的怎么样？');
  assert.equal(f.state().proactiveToday, 1);
  assert.equal(f.st.ownerProactive.unansweredProactiveCount, 1);
  await assert.rejects(f.send('你上次答应过要陪我一起做。'));
  assert.equal(f.messages.length, 2);
});

test('心愿分享不允许借隐藏休眠标记建立早安闹钟', async t => {
  const f = shareFixture(t);
  await f.wake();
  assert.ok(isHeartShareTurn(f.st, dm));
  f.owner.onOwnerRawSleepTagV2(dm);
  f.owner.onOwnerPrivateSentV2(dm, f.st, ['[SLEEP]']);
  assert.equal(f.st.ownerProactive.isSleeping, false);
  assert.equal(f.st.ownerProactive.eventAlarms.length, 0);
  assert.equal(f.state().proactiveToday, 0);
});

test('主动联系总开关关闭，心愿授权不能唤醒模型或另起定时器', async t => {
  const f = shareFixture(t, { enabled: false });
  assert.equal(f.owner.scheduleOwnerProactiveV2(dm), 0);
  assert.ok(!f.st.proactiveTimer);
  assert.equal(f.calls.delivered.length, 0);
  assert.equal(f.state().proactiveToday, 0);
});

for (const scenario of ['沉默', '发信失败', '暂停', '收回分享许可', '切换作息总开关', '迟到', '完成心愿', '新消息']) {
  test('心愿实际发出前的中止 · ' + scenario, async t => {
    const f = shareFixture(t);
    assert.match((await f.wake()).prompt, /拍月亮/);
    if (scenario === '沉默') {
      f.owner.onOwnerProactiveTurnEndedV2(dm, false);
      assert.equal(isHeartShareTurn(f.st, dm), false);
    } else {
      const queued = f.send('下次还想拍月亮吗？');
      if (scenario === '发信失败') f.fail();
      if (scenario === '暂停') f.g.command(dm, '暂停');
      if (scenario === '收回分享许可') f.g.command(dm, '关闭主动');
      if (scenario === '切换作息总开关') f.cfg.socialV2.proactive.ownerPrivateEnabled = false;
      if (scenario === '迟到') f.advance(600_001);
      if (scenario === '完成心愿') f.g.command(dm, '完成', 'W1');
      if (scenario === '新消息') f.owner.onOwnerPrivateIncomingV2(dm, f.st, '我回来了');
      await assert.rejects(queued);
    }
    assert.equal(f.messages.length, 0);
    assert.equal(f.state().proactiveToday, 0);
    assert.deepEqual(f.st.ownerProactive.ordinaryContactTimes, [], '失败或中止不占用普通联系次数');
    assert.equal(f.state().wishDetails[0]?.remindedAt ?? 0, 0);
  });
}
