import assert from 'node:assert/strict';
import test from 'node:test';
import { date } from '../src/memory/hakimi-heart-engine.js';
import { mergeHeart } from '../src/memory/heart-persona.js';
import { completeWish, listWishes, observeWishes } from '../src/memory/heart-wishes.js';
import { canFinishShare, confirmHeartShare, isMisattributedShare, pickHeartShare } from '../src/memory/heart-sharing.js';

const DAY = 86_400_000;
const H = 3_600_000;
const now = Date.parse('2026-12-20T14:00:00+08:00');
const enabled = { share: true };
function profile(interests = ['摄影']) {
  const evidence = Object.fromEntries(interests.map(k => [k, [date(now - 8 * DAY), date(now - 7 * DAY)]]));
  return mergeHeart({ enabled: true, linked: false, evidence, blocked: [], count: 2,
    day: date(now - 7 * DAY), history: [] }, null, now - 7 * DAY);
}
function say(s, text, nowMs, interests = []) {
  observeWishes(s.heart, { text, nowMs, blocked: s.blocked, interests, allowSelf: interests.length > 0 });
}
function shared(t = now - 3 * DAY) {
  const s = profile();
  say(s, '下次我们一起去拍月亮吧', t);
  return s;
}
function own() {
  const s = profile();
  say(s, '我最近好喜欢摄影', now, ['摄影']);
  return s;
}

test('只预览当次候选，重复预览和模型沉默都不改原档、日期或提醒次数', () => {
  const s = shared();
  const original = structuredClone(s);
  const item = pickHeartShare(s, enabled, now);
  assert.equal(item.source, 'shared');
  assert.equal(item.topic, '摄影');
  assert.match(item.id, /^W\d+$/);
  assert.match(item.prompt, /共同心愿/);
  assert.match(item.prompt, /拍月亮/);
  assert.doesNotMatch(item.prompt, /下次我们|答应过|约定过/);
  assert.deepEqual(JSON.parse(JSON.stringify(item)), pickHeartShare(s, enabled, now + 2000));
  assert.equal(confirmHeartShare(s, item, [], now), false);
  assert.deepEqual(s, original);
});

test('开关、暂停、免打扰、睡眠、低落、委屈、最近提示和静默都能拦截', () => {
  const s = shared();
  for (const config of [null, {}, { share: false }, { share: 1 }, { ...enabled, enabled: false },
    { ...enabled, hints: false }, { ...enabled, proactiveMuted: true },
    { ...enabled, dndStartHour: 14, dndEndHour: 20 }]) {
    assert.equal(pickHeartShare(s, config, now), null);
  }
  for (const extra of [{ enabled: false }, { group: true }, { blocked: ['摄影'] }, { quietUntil: now + 1 }]) {
    assert.equal(pickHeartShare({ ...s, ...extra }, enabled, now), null);
  }
  for (const patch of [{ sleep: now - H }, { hintAt: now - 599_999 },
    { mood: { at: now, v: -44, b: 0, cause: '委屈' } }, { mood: { at: now, v: -35, b: 0 } }]) {
    assert.equal(pickHeartShare({ ...s, heart: { ...s.heart, ...patch } }, enabled, now), null);
  }
  assert.equal(pickHeartShare(s, enabled, now + 9 * H), null);
  assert.equal(pickHeartShare(s, enabled, now + 17 * H - 1), null);
  assert.ok(pickHeartShare(s, enabled, now + 17 * H));
  assert.ok(pickHeartShare(s, { ...enabled, dndEnabled: false }, now + 9 * H));
});

test('自主愿望只按第一人称提出，有到期共同心愿时优先共同话题', () => {
  const s = own();
  const item = pickHeartShare(s, enabled, now);
  assert.equal(item.source, 'self');
  assert.match(item.prompt, /第一人称/);
  assert.match(item.text, /光影相册/);
  assert.doesNotMatch(item.prompt, /你答应|我们说好|你之前提|主人要/);
  assert.equal(confirmHeartShare(s, item, ['忽然好想做一本光影相册，感觉会很好看。'], now + 100), true);
  assert.equal(pickHeartShare(s, enabled, now + 10 * DAY), null);
  const mixed = shared();
  say(mixed, '我最近喜欢玩游戏', now, ['游戏']);
  assert.ok(listWishes(mixed.heart).some(w => w.source === 'self'));
  assert.equal(pickHeartShare(mixed, enabled, now).source, 'shared');
});

test('候选不得借题催促或冒认承诺，自主心愿不能说成对方提过', () => {
  for (const source of ['shared', 'self', 'idea']) {
    for (const line of ['你答应过我的事呢', '你说好今晚去啊', '你  答\u200b应，我啦', '咱们约好了呀',
      '我们之前约定的呢', '你欠我一张照片', '提醒你去拍月亮', '之前的事该兑现了', '我答应你明天提醒',
      '你说过会陪我拍月亮的', '你不是说要给我做小游戏吗', 'You promised to build it with me']) {
      assert.equal(isMisattributedShare(line, source), true, line);
    }
    for (const line of ['我忽然想和你一起拍月亮', '有空要不要一起去看看夜景？', '我突然想做一本相册']) {
      assert.equal(isMisattributedShare(line, source), false, line);
    }
  }
  assert.equal(isMisattributedShare('你答应过', 'due_promise'), false);
  assert.equal(isMisattributedShare('上次你说想做一本光影相册', 'shared'), false);
  for (const line of ['上次你说想做一本光影相册', '你之前提过做一本光影相册', '这是我们的共同心愿']) {
    assert.equal(isMisattributedShare(line, 'self'), true, line);
  }
});

test('回执要匹配同一具体内容和来源，不能用主题词、其他心愿或错误归属记一次', () => {
  const s = shared();
  const item = pickHeartShare(s, enabled, now);
  const original = structuredClone(s);
  for (const messages of [null, [], ['摄影'], ['要不要一起拍日出'], ['你答应我拍月亮'], ['你答', '应过去拍月亮'],
    [null, { text: '拍月亮' }]]) {
    assert.equal(confirmHeartShare(s, item, messages, now + 50), false);
  }
  for (const changed of [{ source: 'self' }, { id: 'W100' }, { topic: '绘画' }, { text: '拍日出' }]) {
    assert.equal(confirmHeartShare(s, { ...item, ...changed }, ['拍月亮'], now + 50), false);
  }
  assert.deepEqual(s, original);
  s.heart.custom = { untouched: true };
  const deliveredAt = now + 1234;
  assert.ok(confirmHeartShare(s, item, ['突然想起了之前聊的', '要不要找天去拍月亮？'], deliveredAt));
  assert.equal(s.heart.shareAt, deliveredAt);
  assert.equal(s.heart.proactiveDay, date(deliveredAt));
  assert.equal(s.heart.proactiveCount, 1);
  assert.deepEqual(s.heart.custom, { untouched: true });
  assert.equal(listWishes(s.heart).find(w => w.id === item.id).remindedAt, deliveredAt);
  assert.equal(confirmHeartShare(s, item, ['拍月亮'], deliveredAt), false);
  assert.equal(pickHeartShare(s, enabled, now + 15 * DAY), null);
});

test('未满三天、已提未回应的共同心愿不能以同题灵感再次出现', () => {
  const s = shared(now - 3 * DAY + 1);
  assert.equal(pickHeartShare(s, enabled, now), null);
  const item = pickHeartShare(s, enabled, now + 1);
  assert.ok(confirmHeartShare(s, item, ['今天想去拍月亮吗'], now + 2));
  assert.equal(pickHeartShare(s, enabled, now + 7 * DAY + 5), null);
  s.evidence.音乐 = [date(now), date(now + DAY)];
  assert.equal(pickHeartShare(s, enabled, now + 7 * DAY + 5).topic, '音乐');
});

test('回执前完成、撤销、暂停或换档均不能写入原候选', () => {
  const s = shared();
  const item = pickHeartShare(s, enabled, now);
  const cancelled = structuredClone(s);
  assert.equal(completeWish(cancelled.heart, item.id), true);
  for (const curr of [cancelled, own(), { ...s, blocked: ['摄影'] }, { ...s, enabled: false }]) {
    const original = structuredClone(curr);
    assert.equal(confirmHeartShare(curr, item, ['要不要去拍月亮呀'], now + 200), false);
    assert.deepEqual(curr, original);
  }
});

test('不复用旧档原文、未知心愿、聊天日记或单日兴趣', () => {
  const s = profile([]);
  s.heart.wishes = ['旧档里的隐私文本', '摄影'];
  s.heart.diary.push({ day: date(now), line: '未授权的原话' });
  s.evidence.摄影 = [date(now - DAY), date(now)];
  s.evidence.美食 = [date(now)];
  assert.equal(pickHeartShare(s, enabled, now), null);
  s.evidence.美食.unshift(date(now - DAY));
  const item = pickHeartShare(s, enabled, now);
  assert.equal(item.topic, '美食');
  assert.doesNotMatch(JSON.stringify(item), /原话|隐私|摄影/);
});

test('仅确认已发出的离线灵感并轮换，控制台即使填入更大上限仍须隔满 24 小时', () => {
  const s = profile(['音乐', '美食']);
  const config = { ...enabled, maxProactivePerDay: 5 };
  const item = pickHeartShare(s, config, now);
  assert.equal(item.source, 'idea');
  assert.equal(confirmHeartShare(s, item, [item.topic], now), false);
  assert.ok(confirmHeartShare(s, item, [item.text], now));
  assert.equal(pickHeartShare(s, config, now + DAY - 1), null);
  const next = pickHeartShare(s, config, now + DAY);
  assert.equal(next.source, 'idea');
  assert.notEqual(next.topic, item.topic);
  assert.ok(confirmHeartShare(s, next, [next.text], now + DAY));
  assert.equal(pickHeartShare(s, config, now + 2 * DAY), null);
});

test('共同心愿只有本人才再次表现期待后才可重提，距离实际送达至少七天', () => {
  const s = shared();
  const item = pickHeartShare(s, enabled, now);
  assert.ok(confirmHeartShare(s, item, ['找天一起去拍月亮吗？'], now));
  say(s, '好期待拍月亮呀', now + H);
  assert.equal(pickHeartShare(s, enabled, now + 7 * DAY - 1), null);
  const second = pickHeartShare(s, enabled, now + 7 * DAY);
  assert.equal(second.id, item.id);
  assert.ok(confirmHeartShare(s, second, ['有空再去拍月亮嘛？'], now + 7 * DAY));
  assert.equal(pickHeartShare(s, enabled, now + 15 * DAY), null);
});

test('同主题不同心愿不会相互确认，已有共同心愿时不抢先发同类自主想法', () => {
  const s = own();
  say(s, '下次我们一起去拍月亮吧', now + 500);
  assert.equal(pickHeartShare(s, enabled, now + H), null);
  say(s, '改天我们一起去拍日出吧', now + H);
  const when = now + 4 * DAY;
  const item = pickHeartShare(s, enabled, when);
  assert.equal(item.text, '拍月亮');
  assert.equal(confirmHeartShare(s, item, ['想拍日出呀'], when), false);
  assert.ok(confirmHeartShare(s, item, ['找天去拍月亮吧'], when));
  const next = pickHeartShare(s, enabled, when + DAY);
  assert.equal(next.text, '拍日出');
  assert.notEqual(next.id, item.id);
  assert.ok(confirmHeartShare(s, next, ['想去拍日出吗？'], when + DAY));
  assert.equal(pickHeartShare(s, enabled, when + 10 * DAY), null);
});

test('档案内容被篡改时不向提示注入新文本，已有回执也不消耗配额', () => {
  const s = shared();
  const item = pickHeartShare(s, enabled, now);
  s.heart.wishBook.items[0].text = '旧消息未授权内容';
  const original = structuredClone(s);
  assert.equal(pickHeartShare(s, enabled, now), null);
  assert.equal(confirmHeartShare(s, item, ['去拍月亮吗'], now), false);
  assert.deepEqual(s, original);
});

test('八类成熟兴趣的离线灵感都能真实确认，三十天内不重复原句', () => {
  for (const topic of ['摄影', '音乐', '美食', '星空', '散步', '阅读', '水族', '绘画']) {
    const s = profile([topic]);
    const item = pickHeartShare(s, enabled, now);
    assert.equal(item.topic, topic);
    assert.equal(item.source, 'idea');
    assert.equal(isMisattributedShare(item.text, item.source), false);
    assert.ok(confirmHeartShare(s, item, [item.text], now));
    s.evidence[topic] = [date(now + 15 * DAY), date(now + 16 * DAY)];
    assert.equal(pickHeartShare(s, enabled, now + 30 * DAY - 1), null);
    assert.equal(pickHeartShare(s, enabled, now + 30 * DAY).id, item.id);
  }
});

test('首段确认后只放行同一批气泡，不能切换话题、重复扣次或越过免打扰边界', () => {
  const s = shared(), first = now + 9 * H - 1000;
  const item = pickHeartShare(s, enabled, first);
  assert.equal(canFinishShare(s, enabled, item, first), false);
  assert.ok(confirmHeartShare(s, item, ['今天有空拍月亮吗？'], first));
  const delivered = structuredClone(s);
  assert.ok(canFinishShare(s, enabled, item, first + 500));
  assert.equal(canFinishShare(s, enabled, item, first + 1000), false);
  assert.equal(canFinishShare(s, enabled, item, first - 1), false);
  assert.equal(canFinishShare(s, { ...enabled, dndEnabled: false }, item, first + 600_000), false);
  for (const patch of [{ enabled: false }, { share: false }, { hints: false }, { proactiveMuted: true }]) {
    assert.equal(canFinishShare(s, { ...enabled, ...patch }, item, first + 1), false);
  }
  for (const patch of [{ topic: '绘画' }, { source: 'self' }, { id: 'W990' }, { text: '拍日出' }]) {
    assert.equal(canFinishShare(s, enabled, { ...item, ...patch }, first + 1), false);
  }
  assert.deepEqual(s, delivered);
  assert.ok(completeWish(s.heart, item.id));
  assert.equal(canFinishShare(s, enabled, item, first + 2), false);
});

test('续发按实时投影判断旧睡眠和新静默状态，启用中的档案也无法绕过撤销', () => {
  for (const s of [shared(), own(), profile()]) {
    s.heart.sleep = now - 38 * H;
    const item = pickHeartShare(s, enabled, now);
    assert.ok(confirmHeartShare(s, item, [item.text], now));
    assert.ok(canFinishShare(s, enabled, item, now + 1));
    assert.equal(s.heart.sleep, now - 38 * H);
    for (const patch of [{ enabled: false }, { blocked: [item.topic] }, { quietUntil: now + 60_000 }]) {
      assert.equal(canFinishShare({ ...s, ...patch }, enabled, item, now + 1), false);
    }
    s.heart.sleep = now;
    assert.equal(canFinishShare(s, enabled, item, now + 2), false);
    s.heart.sleep = 0;
    s.heart.mood = { at: now, v: -50, b: 0, cause: '委屈' };
    assert.equal(canFinishShare(s, enabled, item, now + 3), false);
  }
});

test('北京时间当日配额与最近一次实际送达时间分别生效，旧记录不提前解锁', () => {
  const s = shared();
  s.heart.proactiveCount = 1;
  s.heart.proactiveDay = date(now);
  assert.equal(pickHeartShare(s, enabled, now), null);
  assert.ok(pickHeartShare(s, enabled, now + DAY));
  s.heart.shareAt = now + 1;
  assert.equal(pickHeartShare(s, enabled, now + DAY), null);
  assert.ok(pickHeartShare(s, enabled, now + DAY + 1));
});
