import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnerProactiveScheduler } from '../src/bridge/owner-proactive-scheduler.js';
import { captureHeartSend } from '../src/bridge/owner-heart-share.js';
import { createSocialV2Persistence } from '../src/bridge/social-v2-persistence.js';
import { buildOwnerProactiveOrAlarmPromptV2 } from '../src/bridge/wake-scheduler-helpers.js';
import { normalizeOwnerProactiveState } from '../src/owner-proactive.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { evaluateOwnerContact, normalizeContactTimes, recordContactSent } from '../src/owner-contact-policy.js';

const H = 3_600_000, DAY = 24 * H, noon = Date.parse('2026-11-24T12:13:00+08:00');
const uid = '710017', dm = 'qq:private:' + uid;
const noop = () => {}, yes = () => true;

test('滚动限制与最小间隔同时生效，取更迟的那一刻，边界精确到毫秒', () => {
  const nowTs = noon, event = { category: 'follow_up', summary: '上次提到的面试' };
  for (const [times, expected, nextAt] of [
    [[], true, 0],
    [[noon - 6 * H], true, 0],
    [[noon - 6 * H + 1], false, noon + 1],
    [[noon - DAY, noon - 6 * H], true, 0],
    [[noon - DAY + 1, noon - 6 * H], false, noon + 1],
    [[noon - 23 * H, noon - H], false, noon + 5 * H],
    [[noon - 9 * H, noon - 2 * H], false, noon + 15 * H],
  ]) {
    const op = { ordinaryContactTimes: Object.freeze(times) };
    const result = evaluateOwnerContact({ nowTs, op, event });
    assert.equal(result.allowWake, expected);
    assert.equal(result.nextAt, nextAt);
  }
});

test('迁移只接受旧版已确认的 QQ 主动发送，空数组优先，时间有序、去重且不超过两轮', () => {
  const line = '[12:13] 中档时段 [作息节律与三餐关怀] -> 模型决定在QQ主动搭话并已发送（连续未回复 1/2，买账度 55%）';
  const logs = [
    { ts: noon - 80, text: line },
    { ts: noon - 70, text: line.replace('QQ', '微信') },
    { ts: noon - 60, text: line.replace('中档时段', '手动测试') },
    { ts: noon - 50, text: line.replace('作息节律与三餐关怀', '到期约定与承诺兑现') },
    { ts: noon - 40, text: line.replace('并已发送', '并发送失败') },
    { ts: noon - 30, text: '[12:13] 中档时段 -> 模型思考后决定保持沉默' },
  ];
  assert.deepEqual(normalizeContactTimes({ logs }, noon), [noon - 80]);
  assert.deepEqual(normalizeContactTimes({ logs, ordinaryContactTimes: [] }, noon), []);
  const manual = [
    { ts: noon - 30_000, text: '[12:12] 中档时段 -> 手动立即唤醒模型在QQ思考是否搭话' },
    { ts: noon, text: line },
  ];
  assert.deepEqual(normalizeContactTimes({ logs: manual }, noon), []);
  assert.deepEqual(normalizeContactTimes({ logs: [...manual, { ts: noon + H, text: line }] }, noon + H), [noon + H]);
  const events = ['follow_up', 'life_share', 'due_promise', 'ownerEventAlarm'].map((category, i) =>
    ({ category, summary: '旧内容', ts: noon - (9 - i) * H }));
  assert.deepEqual(normalizeContactTimes({ recentProactiveEvents: events }, noon), [noon - 9 * H, noon - 8 * H]);
  const raw = [noon + 1, noon - 30, noon - H, noon - 30, NaN, noon - 60, 0, -1, noon - DAY, '23'];
  assert.deepEqual(normalizeContactTimes({ ordinaryContactTimes: raw }, noon), [noon - 60, noon - 30]);
});

test('选题需要具体依据，待发思绪必须对应本轮，心愿和特别日也要受普通次数限制', () => {
  const check = (event, input) => evaluateOwnerContact({ event, ...input, nowTs: noon });
  for (const event of [
    { category: 'circadian_care', summary: '午饭时间' }, { category: 'long_absence_miss' },
    { category: 'life_share', summary: '今天的日程' }, { category: 'memory_echo' },
    { category: 'follow_up', summary: ' ' }, { category: 'special_day' },
  ]) assert.equal(check(event).gate, 'no_topic');
  const pending = { category: 'life_share', outboxId: 'card-a' };
  assert.equal(check(pending, { claimedThought: { id: 'card-b', title: '演唱会' } }).allowWake, false);
  const full = Object.freeze({ ordinaryContactTimes: [noon - 11 * H, noon - 4 * H] });
  for (const [event, data] of [
    [pending, { claimedThought: { id: 'card-a', title: '观星指南' } }],
    [{ category: 'long_absence_miss' }, { heartCard: { prompt: '一起拍月亮' } }],
    [{ category: 'memory_echo' }, { topic: '水草缸' }],
    [{ category: 'memory_echo' }, { dormantFact: { content: '刚换了新相机' } }],
    [{ category: 'special_day', specialDayGreetTag: 'anniversary' }, {}],
    [{ category: 'life_share', realActivity: true }, {}],
  ]) {
    assert.equal(check(event, data).allowWake, true);
    assert.equal(check(event, { ...data, op: full }).allowWake, false);
  }
  for (const category of ['ownerEventAlarm', 'ownerMorningAlarm', 'due_promise']) {
    const result = check({ category }, { op: full });
    assert.ok(result.allowWake && !result.ordinary);
    assert.deepEqual(recordContactSent(full, noon, category), full.ordinaryContactTimes);
  }
});

// 驱动真实主人定时器和提示构造器。模型、时钟和平台回执由本地测试控制。
function fixture(t, { at = noon, raw = {}, memory = {} } = {}) {
  let clock = at;
  t.mock.method(Date, 'now', () => clock);
  const cfg = { ownerQQ: uid, socialV2: { enabled: true, proactive: { enabled: true, ownerPrivateEnabled: true },
    memoryV2: { enabled: true } } };
  const st = {
    recentMessages: [], unread: [], wakeTimes: [], sendTimes: [], wakeConfig: { infinite: true },
    lastIncomingAt: at - 3 * H,
    ownerProactive: normalizeOwnerProactiveState({ lastChatTime: at - 3 * H, ...raw }),
  };
  const socialV2 = { paused: false, conversations: new Map([[dm, st]]) };
  const prompts = [], flags = { real: '', planned: '', fail: false };
  const checkOwnerChat = key => key === dm;
  const companionState = { getSnapshot: () => ({ schedule: {
    realActivityActive: !!flags.real, realActivity: { activity: flags.real },
    currentSlot: { activity: flags.planned },
  } }) };
  const owner = createOwnerProactiveScheduler({
    cfg, socialV2, companionState, sqliteMemory: memory,
    convKey: (kind, id, platform) => [platform, kind, id].join(':'),
    boundedTimerDelay: v => v, getCurrentMode: () => 'reserved2', getDshReady: yes, isOnebotOnline: yes,
    isOwnerQqSessionKey: checkOwnerChat, isOwnerChatSessionKey: checkOwnerChat,
    proactiveTargetEnabled: checkOwnerChat, isSessionAllowedInCurrentMode: yes,
    getSocialV2State: key => socialV2.conversations.get(key), saveSocialV2State: noop,
    isConversationBusyV2: () => false, ensureWakeableV2: noop,
    async sendWakePromptV2(key, reason) {
      assert.equal(key, dm);
      if (flags.fail) throw new Error('模拟模型唤醒失败');
      const prompt = buildOwnerProactiveOrAlarmPromptV2({
        key, reason, st, checkOwnerChat, effBase: '', companionState, sqliteMemory: memory,
        getOwnerProactiveSchedule: owner.getOwnerProactiveSchedule,
        ensureOwnerProactiveState: owner.ensureOwnerProactiveState, ownerProactiveScheduler: owner,
        allowHeartShare: true, allowApprovedTopics: true,
      });
      prompts.push({ reason, prompt });
    },
  });
  t.after(() => {
    owner.clearOwnerProactiveTimerOnly(st);
    owner.clearOwnerWakeUpTimer(st);
    owner.clearOwnerAlarmTimers(st);
  });
  return {
    owner, cfg, socialV2, flags, st, prompts,
    advance: elapsed => { clock += elapsed; },
    check: options => owner.runOwnerProactiveCheckNowV2(dm, options),
    sent: (...lines) => owner.onOwnerPrivateSentV2(dm, st, lines),
    incoming: text => owner.onOwnerPrivateIncomingV2(dm, st, text),
    end: delivered => owner.onOwnerProactiveTurnEndedV2(dm, delivered),
    times: () => st.ownerProactive.ordinaryContactTimes,
  };
}

test('饭点、日程占位、很久没聊天都不能单独唤醒模型，一整天可以零主动', t => {
  const f = fixture(t);
  f.flags.planned = '休息一下';
  for (const hours of [0, 2, 4, 4, 2, 10, 2]) {
    f.advance(hours * H);
    const result = f.check();
    assert.equal(result.triggered, false);
    assert.equal(result.gate, 'no_topic');
  }
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.times(), []);
});

for (const [kind, withTopic, times, count] of [
  ['没话题', false, [], 0],
  ['有话题但未满六小时', true, [noon - 4 * H], 0],
  ['今天已有两轮', true, [noon - 17 * H, noon - 8 * H], 0],
  ['有话题且达到间隔', true, [noon - 7 * H], 1],
]) {
  test('连接后启动检查也适用普通主动联系规则 · ' + kind, t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, { raw: { ordinaryContactTimes: times } });
    if (withTopic) f.flags.real = '看到一场天文直播';
    f.owner.triggerOwnerStartupProactiveCheckV2();
    f.owner.triggerOwnerStartupProactiveCheckV2();
    f.advance(3000);
    t.mock.timers.tick(3000);
    assert.equal(f.prompts.length, count);
    assert.deepEqual(f.times(), times);
    if (count) {
      assert.match(f.prompts[0].prompt, /天文直播/);
      f.sent('今天有天文直播');
      assert.deepEqual(f.times(), [...times, noon + 3000]);
    }
  });
}

test('没有消耗之前的待发送话题，到间隔后才取用，空消息不能计成一轮', t => {
  const f = fixture(t, { raw: { ordinaryContactTimes: [noon - 5 * H] } });
  const topic = '今晚能看到木星合月';
  f.owner.enqueueOwnerProactiveThoughtV2({ category: 'life_share', title: topic });
  assert.equal(f.check().gate, 'contact_gap');
  assert.equal(f.st.ownerProactive.thoughtOutbox[0].status, 'thought');
  f.advance(H);
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts[0].prompt, /木星合月/);
  assert.equal(f.st.ownerProactive.thoughtOutbox[0].status, 'attempted');
  f.sent();
  assert.deepEqual(f.times(), [noon - 5 * H]);
  f.sent(topic);
  assert.equal(f.st.ownerProactive.thoughtOutbox[0].status, 'delivered');
  assert.deepEqual(f.times(), [noon - 5 * H, noon + H]);
});

test('QQ 普通主动联系可感知群内活跃时间，选题和附带的聊天片段都留在本私聊', t => {
  const f = fixture(t);
  f.flags.real = '看到一场天文直播';
  f.st.recentMessages = [
    { time: noon - 3 * H, isOwner: true, plain: '私聊里的水星' },
    { time: noon - 3 * H, isOwner: true, plain: '撤回的木星', recalled: true },
    { time: noon - 3 * H, isSelf: true, plain: '旧心愿分享', heartShare: true },
  ];
  const at = noon - 80 * 60_000;
  f.socialV2.conversations.set('qq:group:531001', {
    recentMessages: [{ time: at, isOwner: true, plain: '群聊里的土星' }],
  });
  assert.equal(f.owner.getCombinedOwnerContextV2().lastOwnerGroupActiveAt, at);
  assert.equal(f.check().triggered, true);
  const text = f.prompts[0].prompt;
  assert.match(text, /天文直播/);
  assert.match(text, /私聊里的水星/);
  assert.match(text, /80 分钟前刚在群聊中活跃/);
  assert.doesNotMatch(text, /群聊里的土星|撤回的木星|旧心愿分享/);
});

test('核准话题在饭点也能成为本次实际的开场内容，未获回应后不会再拿它搭话', t => {
  const f = fixture(t, { memory: { approvedPrivateTopic: () => '夜跑' } });
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts[0].prompt, /夜跑/);
  f.sent('最近夜跑顺利吗');
  f.end(true);
  f.advance(7 * H);
  assert.equal(f.check().triggered, false);
  assert.equal(f.prompts.length, 1);
});

test('开口后跨过午夜照算 6 小时与滚动 24 小时，时间从首个成功气泡起算', t => {
  const first = Date.parse('2026-11-24T18:12:00+08:00');
  const f = fixture(t, { at: first });
  f.flags.real = '看了星空延时摄影';
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts[0].prompt, /星空延时摄影/);
  assert.equal(f.check().triggered, false, '回执到达前的重复调度不能再开一轮');
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.times(), []);
  f.advance(1000);
  f.sent('刚看了个星空延时', '拍得好慢');
  const sent = first + 1000;
  f.advance(2500);
  f.sent('但很好看');
  f.end(true);
  f.incoming('好看');
  f.sent('这次是正常回复');
  assert.deepEqual(f.times(), [sent]);
  f.flags.real = '听了小提琴独奏';
  f.advance(6 * H - 2501);
  const preview = f.owner.getOwnerProactiveStatusV2();
  assert.equal(preview.localGate.gate, 'contact_gap');
  assert.equal(preview.localGate.nextAt, sent + 6 * H);
  assert.equal(f.check({ ignoreCooldown: true }).gate, 'contact_gap');
  f.advance(1);
  assert.equal(f.owner.getOwnerProactiveStatusV2().localGate.allowWake, true);
  assert.equal(f.check().triggered, true);
  f.sent('听到一首很特别的独奏');
  f.end(true);
  f.incoming('好啊');
  assert.deepEqual(f.times(), [sent, sent + 6 * H]);
  f.flags.real = '刚看完一场沙画表演';
  f.advance(18 * H - 1);
  assert.equal(f.check().gate, 'contact_limit');
  assert.equal(f.prompts.length, 2);
  f.advance(1);
  assert.equal(f.check().triggered, true);
  assert.equal(f.prompts.length, 3);
});

test('快回复不再加快检查，连续未回应仍会放慢', t => {
  const f = fixture(t);
  t.mock.method(Math, 'random', () => 0.5);
  const delay = () => f.owner.scheduleOwnerProactiveV2(dm, { reschedule: true, silent: true });
  const baseline = delay();
  const history = Array.from({ length: 6 }, (_, i) => ({
    ts: noon - (i + 2) * DAY, replied: true, replyLatencyMs: 3000, category: 'life_share',
  }));
  f.st.ownerProactive.receptivityHistory = history;
  assert.equal(delay(), baseline);
  f.st.ownerProactive.receptivityHistory = history.map(row => ({ ...row, replied: false }));
  assert.ok(delay() > baseline);
});

test('沉默、唤醒失败和被用户先发的新消息打断均不记次数', async t => {
  const f = fixture(t);
  f.flags.real = '在图书馆看到星图';
  assert.equal(f.check().triggered, true);
  f.end(false);
  assert.deepEqual(f.times(), []);
  f.flags.fail = true;
  assert.equal(f.check().triggered, true);
  await tick();
  assert.deepEqual(f.times(), []);
  f.flags.fail = false;
  assert.equal(f.check().triggered, true);
  f.incoming('在吗');
  f.sent('在呢');
  assert.deepEqual(f.times(), []);
});

test('普通联系额度用完，仍能回复、触发到期约定和闹钟，手动测试不计入额度', t => {
  const times = [noon - 10 * H, noon - 3 * H], notified = [];
  const pending = [];
  const f = fixture(t, { raw: { ordinaryContactTimes: times }, memory: {
    listDuePromises: () => pending.slice(), markPromiseNotified: id => { notified.push(id); pending.length = 0; },
  } });
  f.flags.real = '刚看了展览';
  assert.equal(f.check().triggered, false);
  f.incoming('还在吗');
  f.sent('在呀');
  pending.push({ id: 13, content: '提醒把烤箱关掉', dueAt: noon - 1 });
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts.at(-1).prompt, /烤箱/);
  f.sent('烤箱到时间啦');
  f.end(true);
  assert.deepEqual(notified, [13]);
  const reminder = f.owner.createOwnerEventAlarmV2(dm, { title: '提醒我取快递', delayMin: 1 });
  f.advance(60_000);
  assert.equal(f.owner.fireOwnerEventAlarmNowV2(dm, reminder.alarm.id).ok, true);
  assert.equal(f.prompts.at(-1).reason, 'ownerEventAlarm');
  f.sent('该取快递了');
  f.end(true);
  assert.equal(f.check({ force: true }).triggered, true);
  f.sent('这是控制台手动测试');
  f.end(true);
  assert.deepEqual(f.times(), times);
});

test('真实保存快照和重建运行态后保留限制，次数记录不含消息文本', t => {
  const f = fixture(t);
  f.flags.real = '刚看完一段猫咪追雪的短片';
  assert.equal(f.check().triggered, true);
  f.sent('刚才那只猫追雪团追得好开心');
  f.end(true);
  const prev = globalThis.__qqCatFlushSocialV2State;
  t.after(() => {
    if (prev) globalThis.__qqCatFlushSocialV2State = prev;
    else delete globalThis.__qqCatFlushSocialV2State;
  });
  const persistence = createSocialV2Persistence({ cfg: f.cfg, socialV2: f.socialV2, seenForwardIds: new Map() });
  const raw = JSON.parse(JSON.stringify(persistence.buildSocialV2SnapshotObject())).conversations[dm].ownerProactive;
  assert.deepEqual(raw.ordinaryContactTimes, [noon]);
  f.st.ownerProactive = normalizeOwnerProactiveState(raw);
  f.advance(2 * H);
  assert.equal(f.check().gate, 'contact_gap');
});

test('心愿本身可以提供话题，生成和查看不记账，普通 6 小时限制与心愿 24 小时限制分别生效', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-owner-contact-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  t.after(() => { memory.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const now = Date.parse('2026-11-24T13:40:00+08:00');
  const f = fixture(t, { at: now, memory, raw: { ordinaryContactTimes: [now - 6 * H + 1] } });
  memory.growth.command(dm, '开启', '', now - 7 * DAY);
  memory.growth.observe(dm, uid, '下次一起去拍月亮吧', now - 5 * DAY);
  memory.growth.observe(dm, uid, '下次一起去散步吧', now - 4 * DAY);
  memory.growth.command(dm, '开启主动', '', now - DAY);
  assert.equal(memory.growth.getUiSnapshot().state.wishDetails.length, 2);
  assert.equal(f.check().gate, 'contact_gap');
  assert.deepEqual(f.prompts, []);
  f.advance(1);
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts[0].prompt, /拍月亮/);
  assert.deepEqual(f.times(), [now - 6 * H + 1]);
  const line = '我们去拍月亮吧';
  const receipt = captureHeartSend(f.st, dm, [line], () => f.cfg);
  receipt.check();
  receipt.delivered(line, line, '101');
  f.sent(line);
  assert.equal(memory.growth.getUiSnapshot().state.proactiveToday, 1);
  f.end(true);
  f.incoming('好啊');
  assert.deepEqual(f.times(), [now - 6 * H + 1, now + 1]);
  f.advance(20 * H);
  assert.equal(memory.growth.offerShare(dm, Date.now()), null);
  assert.equal(f.check().triggered, false);
  f.advance(4 * H);
  assert.equal(f.check().triggered, true);
  assert.match(f.prompts.at(-1).prompt, /散步/);
});
