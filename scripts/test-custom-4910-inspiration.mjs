import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyGroupInterests, pickGroupInspiration, isGroupInspiration,
  isGroupInterest, isInspirationTopic, isInspirationId,
} from '../src/memory/group-inspiration.js';

const now = Date.parse('2026-03-12T16:00:00+08:00');
const day = 86_400_000;
const scope = 'qq:group:1603000';
const profile = { enabled: true, group: true, tone: '平常', quiet: false, blocked: [], interests: [] };
const pick = (args = {}, patch = {}) =>
  pickGroupInspiration({ scope, nowMs: now, profile: { ...profile, ...patch }, ...args });
const photo = { id: 'photo-1', source: 'group', topic: '摄影', at: now - day, engaged: null };
const afternoon = { id: 'time-2', source: 'offline', topic: '时段', at: now - day, engaged: null };
const categories = ['摄影', '音乐', '美食', '星空', '散步', '阅读', '水族', '绘画', '游戏', '动画'];

test('只保留十种已知兴趣，重复词、称呼和自由文本不会成为话题', () => {
  const samples = ['相机拍照', '听歌弹吉他', '甜品', '星空', '夜跑', '读小说', '鱼缸',
    '插画', '开黑打游戏', '追番'];
  samples.forEach((sample, i) => assert.deepEqual(classifyGroupInterests(sample), [categories[i]]));
  assert.deepEqual(classifyGroupInterests('这段动画的音乐和片尾音乐都很喜欢'), ['音乐', '动画']);
  assert.deepEqual(classifyGroupInterests('小王约人STEAM联机'), ['游戏']);
  assert.deepEqual(classifyGroupInterests('新出的游戏手感不错'), ['游戏']);
  assert.deepEqual(classifyGroupInterests('摸摸猫'), []);
  assert.ok(categories.every(isGroupInterest));
  for (const shape of [null, ' 游戏', '摄影 ', '日常', 'constructor', '__proto__', ['摄影'], {}]) {
    assert.equal(isGroupInterest(shape), false);
  }
});

test('否定、转述、命令、机器人、链接及敏感内容不触发兴趣分类', () => {
  for (const text of [
    null, {}, [], '', ' ', 123, '游戏'.repeat(251), '不想打游戏', '我没玩游戏', '别提动画',
    '我讨厌摄影', '转发 旅行', '听说小张去旅行了', '小张说他想听歌', '他说：读小说',
    '同学告诉我最近在玩游戏', '小张：周末去旅行', '我并非喜欢游戏', '引用游戏记录', '“动画”', '【自动回复】一起看动画', '机器人音乐',
    'bot 开黑', '机 器 人 开黑', '[CQ:at,qq=1]旅行', '转\u200B述 追番', '/心 停用 摄影', '／agy 游戏',
    ' .提取视频 动画', '请帮我找游戏', '音乐\n/agy 画画', '去旅行 @某人', '游戏 http://x',
    'b23.tv/abc 动画', '游戏 WWW.EXAMPLE.COM', '动画BV123456789a', '游戏 密码123456',
    '小王的账号是游戏昵称', '手术后打游戏', '游戏 123 456 789', '头像是游戏人物，帮我保密',
  ]) assert.deepEqual(classifyGroupInterests(text), [], String(text));
});

test('空档、私聊、微信、其他群、停用和安静均无候选', () => {
  assert.equal(pickGroupInspiration(), null);
  for (const bad of ['', null, 'qq:private:1603000', 'wechat:group:1603000', 'group:0', 'group:-1', 'group:1:2', ['group:12']]) {
    assert.equal(pick({ scope: bad }), null);
  }
  for (const patch of [{ enabled: false }, { group: false }, { quiet: true }, { tone: '暂停' },
    { tone: '安静' }, { scope: 'qq:group:28009' }, { blocked: '摄影' }]) assert.equal(pick({}, patch), null);
  for (const args of [{ profile: null }, { profile: {} }, { nowMs: NaN }, { nowMs: 9e17 }]) assert.equal(pick(args), null);
});

test('编号、主题、来源必须属于同一条本地内容', () => {
  assert.ok(isGroupInspiration(afternoon) && isGroupInspiration(photo));
  assert.ok(isGroupInspiration({ id: 'game-1', source: 'group', topic: '游戏' }));
  assert.ok(isInspirationTopic('时段') && isInspirationTopic('摄影'));
  assert.ok(['photo-1', 'time-2'].every(isInspirationId));
  for (const value of [null, 0, 'private:2', 'photo-0', 'PHOTO-1', 'photo-300', 'photo-1 ', '备注', ['photo-1']]) {
    assert.equal(isInspirationId(value), false);
    assert.equal(isInspirationTopic(value), false);
  }
  for (const record of [null, {}, 'photo-1', { ...photo, source: 'offline' },
    { ...photo, topic: '游戏' }, { ...afternoon, id: 'photo-1' }, { ...afternoon, topic: '私密原文' }]) {
    assert.equal(isGroupInspiration(record), false);
  }
});

test('首次优先本群兴趣，不引用原文，停用优先于历史和当前线索', () => {
  for (const interest of categories) {
    const chosen = pick({ recentCategories: ['私密原文', 'constructor'] }, { interests: [interest] });
    assert.equal(chosen?.topic, interest);
    assert.equal(chosen.source, 'group');
    assert.deepEqual(Object.keys(chosen).sort(), ['id', 'idea', 'source', 'topic']);
    const blocked = pick({ recentCategories: [interest] }, { interests: [interest], blocked: [interest] });
    assert.equal(blocked.source, 'offline');
    assert.ok(!classifyGroupInterests(blocked.idea).includes(interest));
  }
  const chosen = pick({ recentCategories: ['动画'] }, {
    interests: ['私密原文'], events: [{ why: '私密原文' }], diary: ['私密原文'], blocked: ['游戏'],
  });
  assert.equal(chosen.topic, '动画');
  assert.doesNotMatch(JSON.stringify(chosen), /私密原文|1603000/);
});

test('主题七天内不复用，期满改用另一句，来源交替；同号外群不影响本群', () => {
  const interests = ['摄影'];
  const next = pick({ history: [photo] }, { interests: ['摄影', '游戏'] });
  assert.equal(next.source, 'offline');
  const recent = { ...photo, at: now - 7 * day + 1 };
  assert.equal(pick({ history: [recent, afternoon] }, { interests }).source, 'offline');
  const eligible = { ...recent, at: now - 7 * day };
  const result = pick({ history: [eligible, afternoon] }, { interests });
  assert.equal(result.source, 'group');
  assert.equal(result.topic, '摄影');
  assert.notEqual(result.id, eligible.id);
  for (const other of [{ ...photo, scope: 'qq:group:2' }, { ...photo, scope: 'wechat:group:1603000' },
    { ...photo, at: now + day }, { ...photo, id: '陌生记录' }]) {
    assert.deepEqual(pick({ history: [other] }, { interests }), pick({}, { interests }));
  }
});

test('明确没接话的主题继续降权，不把未知反馈计为拒绝；离线池用尽时宁可跳过', () => {
  const ignored = { ...photo, at: now - 9 * day, engaged: false };
  const alternatives = { interests: ['摄影', '游戏'] };
  assert.equal(pick({ history: [afternoon, ignored] }, alternatives).topic, '游戏');
  const only = { interests: ['摄影'] };
  assert.equal(pick({ history: [afternoon, ignored] }, only).source, 'offline');
  assert.equal(pick({ history: [afternoon, { ...ignored, engaged: null }] }, only).topic, '摄影');
  const history = [];
  for (let i = 0; i < 30; i++) {
    const card = pick({ history });
    if (!card) break;
    assert.ok(!history.some(h => h.topic === card.topic));
    history.push({ ...card, at: now, engaged: null });
  }
  assert.ok(history.length > 5);
  assert.equal(pick({ history }), null);
});

test('按北京时间选日历与时段，跨日、跨年和本地农历都可离线处理', () => {
  const at = iso => pick({ nowMs: Date.parse(iso) });
  assert.equal(at('2026-12-24T16:00:00Z').id, 'xmas-1');
  assert.equal(at('2026-12-31T15:59:59Z').id, 'yearend-1');
  assert.equal(at('2026-12-31T16:00:00Z').id, 'newyear-1');
  assert.equal(at('2026-02-17T03:00:00Z').id, 'spring-1');
  const hours = ['morning', 'noon', 'time', 'sunset', 'evening'];
  ['02', '04', '08', '10', '13'].forEach((hour, i) => {
    assert.equal(at('2026-03-12T' + hour + ':00:00Z').id.split('-')[0], hours[i]);
  });
  const holiday = pick({ nowMs: Date.parse('2026-12-25T10:00:00+08:00') }, { blocked: ['星空'] });
  assert.notEqual(holiday.id, 'xmas-1');
});

test('连续多日及序列化重启，按群稳定挑选，不修改输入，不重放上月刚用过的句子', () => {
  let history = [];
  const p = { ...profile, interests: categories };
  for (let d = 0; d < 90; d++) {
    const args = { nowMs: now + d * day, scope, profile: p, history };
    const serialized = JSON.stringify(args);
    const card = pickGroupInspiration(args);
    assert.equal(serialized, JSON.stringify(args));
    const reread = JSON.parse(serialized);
    reread.scope = 'group:1603000';
    assert.deepEqual(pickGroupInspiration(reread), card);
    assert.ok(card && isGroupInspiration(card));
    assert.ok(card.idea.length >= 8 && card.idea.length <= 80);
    assert.doesNotMatch(card.idea, /有人吗|有人在吗|群友|听说|https?:|@|\[CQ:|\n/);
    assert.ok(!history.some(h => h.topic === card.topic && args.nowMs - h.at < 7 * day));
    assert.ok(!history.some(h => h.id === card.id && args.nowMs - h.at < 30 * day));
    assert.notEqual(card.source, history.at(-1)?.source);
    history = history.slice(-29).concat({ id: card.id, topic: card.topic, source: card.source, at: args.nowMs, engaged: true });
  }
});
