import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, date } from '../src/memory/hakimi-heart-engine.mjs';
import {
  isHeartData, mergeHeart, syncHeart, observeHeart, heartView, heartCommand, heartWake, heartAfterReply,
} from '../src/memory/heart-persona.js';

const D = 86_400_000;
const H = 3_600_000;
const t = Date.parse('2026-12-21T12:00:00+08:00');
const row = (extra = {}) => ({
  enabled: true, linked: false, day: date(t), count: 9, evidence: {}, blocked: [], history: [], ...extra,
});
const wake = (text, extra = {}) => ({ reason: 'message', recentUserText: text, unreadCount: 1, ...extra });
const proactive = { reason: 'proactiveCheck', unreadCount: 0 };
const share = { share: true };

test('合并保留两边的档案、未知字段和原始文件，同日只算一次，重复迁移不会还原已完成心愿', () => {
  const s = row({
    evidence: { 摄影: [date(t - D), date(t)], 新主题: ['保留'] },
    history: [{ at: t - 400, why: '旧档兴趣记录' }], samples: [{ at: t - 200, v: 7 }],
    pending: { at: t, key: '音乐' }, custom: { text: 'SQL' },
  });
  const legacy = {
    ...fresh(t), count: 5, topics: { 摄影: [date(t - 2 * D), date(t)] },
    habits: { 早安招呼: [date(t - 2 * D), date(t - D), date(t)] },
    wishes: ['美食'], diary: [{ day: date(t - D), line: '昨天的手记' }],
    dreams: [{ day: date(t), line: '旧梦' }], dream: '旧梦', dreamDay: date(t),
    events: [{ at: t, why: '旧心愿' }], extra: { future: 12 },
  };
  const initial = structuredClone(legacy);
  assert.equal(mergeHeart(s, legacy, t), s);
  assert.equal(s.count, 9);
  assert.deepEqual(s.evidence, { 摄影: [date(t - 2 * D), date(t - D), date(t)], 新主题: ['保留'],
    早安招呼: [date(t - 2 * D), date(t - D), date(t)] });
  assert.deepEqual(s.custom, { text: 'SQL' });
  assert.equal(s.heart.extra.future, 12);
  const v = heartView(s, t);
  assert.deepEqual(v.interests, ['摄影']);
  assert.deepEqual(v.habits, ['早安招呼']);
  assert.deepEqual(v.wishes, ['美食', '音乐']);
  assert.deepEqual(v.events, [...legacy.events, ...s.history]);
  assert.deepEqual(v.samples, s.samples);
  assert.deepEqual(v.dreams, legacy.dreams);
  assert.equal(heartCommand(s, '梦境', '', t), '旧梦');
  assert.match(heartCommand(s, '日记', '', t), /昨天的手记/);
  assert.match(heartCommand(s, '成长', '', t), /旧心愿[\s\S]*旧档兴趣记录/);
  assert.match(heartCommand(s, '状态', '', t), /美食、音乐/);
  assert.match(heartCommand(s, '心愿', '', t), /美食、音乐/);
  assert.match(heartCommand(s, '完成', '音乐', t), /已完成/);
  assert.equal(s.pending, undefined);
  assert.equal(s.heart.wishMeta.音乐, undefined);
  assert.equal(heartCommand(s, '完成', '音乐', t), null);
  assert.equal(heartCommand(s, '未知', '', t), null);
  v.events[0].why = 'UI 内部编辑';
  assert.equal(s.heart.events[0].why, '完成 · 音乐');
  const once = structuredClone(s);
  assert.deepEqual(mergeHeart(s, legacy, t + D), once);
  assert.deepEqual(legacy, initial);
});

test('一方已暂停时保留未过期心愿，但取消待发送话题，不恢复已停用的心愿', () => {
  for (const blocked of [[], ['音乐']]) {
    const pending = { at: t - 500, key: '音乐' };
    const s = mergeHeart(row({ pending }), { ...fresh(t), enabled: false, blocked }, t);
    assert.equal(s.enabled, false);
    assert.equal(s.pending, undefined);
    assert.deepEqual(heartView(s, t).wishes, blocked.length ? [] : ['音乐']);
    assert.equal(heartWake(s, proactive, t, share), '');
  }
});

test('暂停和停用取更严格的一方，撤销过的档案不从旧 JSON 重新学习，联动碎片不是互动证据', () => {
  for (const sqlEnabled of [false, true]) {
    const s = row({
      enabled: sqlEnabled, linked: true, blocked: ['美食'], evidence: { 音乐: [date(t)] },
      history: [{ at: t, why: '撤销 摄影，从下一次互动重新积累' }],
    });
    mergeHeart(s, {
      ...fresh(t), enabled: !sqlEnabled, blocked: ['音乐'], wishes: ['音乐', '美食', '摄影', '绘画'],
      topics: { 摄影: [date(t - D), date(t)], 美食: [date(t)] },
    }, t);
    assert.equal(s.enabled, false);
    assert.equal(s.linked, false);
    assert.deepEqual(s.blocked, ['美食', '音乐']);
    assert.deepEqual(s.evidence, {});
    assert.deepEqual(heartView(s, t).wishes, ['绘画']);
    const paused = structuredClone(s);
    assert.equal(observeHeart(s, '今天拍照', t + D), false);
    assert.equal(heartWake(s, proactive, t + D, share), '');
    assert.deepEqual(s, paused);
  }
  const linked = mergeHeart(null, { ...fresh(t), hybrid: true, mood: null, shareOptIn: true,
    topics: { 摄影: [date(t)] }, wishes: ['摄影'], count: 4 }, t);
  assert.notEqual(linked.heart.shareOptIn, true);
  assert.deepEqual(linked.evidence, {});
  assert.equal(heartView(linked, t).count, 4);
  assert.deepEqual(heartView(linked, t).wishes, ['摄影']);
  assert.equal(heartView(linked, t).mood.name, '平静');
});

test('异常心智档案停止合并，不修改 SQLite 行', () => {
  assert.equal(mergeHeart(null, null, t), null);
  assert.equal(isHeartData(null), false);
  const old = { day: date(t), today: [], mood: { v: 4, b: 1, at: t }, wishes: [], events: [], diary: [] };
  assert.equal(isHeartData(old), true);
  const loaded = row({ heart: old });
  syncHeart(loaded, '停用', '摄影', t);
  assert.equal(isHeartData(loaded.heart), true);
  assert.equal(heartView(loaded, t).mood.v, 4);
  assert.equal(isHeartData(loaded.heart), true);
  for (const bad of [{ wishes: null }, { events: [{ why: '缺日期' }] }, { day: '2026-02-30' },
    { mood: null }, { topics: { 摄影: 'invalid' } }, { diary: [null] }, { wishMeta: [] }]) {
    const s = row();
    assert.throws(() => mergeHeart(s, { ...fresh(t), ...bad }, t), /无法合并/);
    assert.deepEqual(s, row());
  }
});

test('旧档停用项与梦境共存时保留正文，不再自动提起，过期未决话题不转心愿', () => {
  const s = mergeHeart(row({ pending: { at: t - 8 * D, key: '美食' } }),
    { ...fresh(t), blocked: ['绘画'], dream: '旧纸灯', dreamDay: date(t) }, t);
  assert.equal(heartView(s, t).dream, '旧纸灯');
  assert.deepEqual(heartView(s, t).dreams, [{ day: date(t), line: '旧纸灯' }]);
  assert.deepEqual(heartView(s, t).wishes, []);
  assert.equal(heartWake(s, wake('早安'), t), '');
  syncHeart(s, '停用', '摄影', t);
  assert.deepEqual(heartView(s, t).dreams, [{ day: date(t), line: '旧纸灯' }]);
});

test('早上第一次谈到的新话题不会被写进昨夜的梦，新的用户互动仍可形成心愿', () => {
  const s = row();
  observeHeart(s, '晚安', t + 11 * H);
  const dawn = t + 20 * H;
  s.day = date(dawn);
  s.count = 1;
  s.evidence.摄影 = [date(dawn)];
  observeHeart(s, '下次一起去拍照', dawn);
  assert.equal(heartView(s, dawn).dream, '');
  assert.deepEqual(heartView(s, dawn).wishes, ['摄影']);
});

test('无旧 JSON 的 SQL 档案跨日只读预览不会初始化或写回，实际互动只补一篇手记', () => {
  const s = row({ evidence: { 摄影: [date(t)] }, pending: { at: t, key: '摄影' } });
  const before = structuredClone(s);
  const first = heartView(s, t + D);
  assert.equal(first.count, 0);
  assert.deepEqual(first.wishes, ['摄影']);
  assert.equal(first.diary.length, 1);
  assert.match(first.diary[0].line, /9 条消息.*摄影/);
  assert.match(heartCommand(s, '日记', '', t + D), /9 条消息/);
  assert.deepEqual(heartView(s, t + D), first);
  assert.deepEqual(s, before);
  mergeHeart(s, null, t + D);
  const initialized = structuredClone(s);
  assert.deepEqual(heartView(s, t + D), first);
  assert.deepEqual(s, initialized);
  s.day = date(t + D);
  s.count = 1;
  observeHeart(s, '下午好', t + D);
  assert.deepEqual(s.heart.diary, first.diary);
  const after = structuredClone(s);
  assert.equal(heartView(s, t + D).count, 1);
  assert.equal(heartView(s, t + 2 * D).diary.length, 2);
  assert.deepEqual(s, after);
});

test('一次观察不会重复累计、存储原文或生成第二条兴趣、习惯提示，回执完成会清理本次心愿', () => {
  const s = row({ evidence: { 摄影: [date(t - D), date(t)], 早安招呼: [date(t - 2 * D), date(t - D), date(t)] } });
  const base = structuredClone(s);
  assert.equal(observeHeart(s, '我们下次一起去拍照呀', t), true);
  const { heart, ...rest } = s;
  assert.deepEqual(rest, base);
  for (const k of ['topics', 'habits', 'blocked', 'enabled']) assert.ok(!(k in heart));
  assert.doesNotMatch(JSON.stringify(heart), /我们下次一起去拍照呀|形成兴趣|形成习惯/);
  assert.equal(heartWake(s, wake('早安，拍照'), t), '');
  assert.equal(heartView(s, t).count, 9);
  assert.equal(heart.wishMeta.摄影.createdAt, t);
  assert.match(heartCommand(s, '完成', '摄影', t), /已完成/);
  assert.deepEqual(heartView(s, t).wishes, []);
  assert.deepEqual(s.evidence, base.evidence);
});

test('日记按成长原行的消息数收尾，跨日继承心情，醒来后只说一次梦，平复清理余韵', () => {
  const bed = t + 11 * H;
  const dawn = bed + 9 * H;
  const s = row({ evidence: { 摄影: [date(t)] } });
  observeHeart(s, '谢谢！下次拍照，晚安', bed);
  assert.equal(heartView(s, bed).sleeping, true);
  assert.equal(heartWake(s, wake('梦'), bed + H), '');
  s.day = date(dawn);
  s.count = 1;
  s.evidence.早安招呼 = [date(dawn)];
  observeHeart(s, '早安', dawn);
  const v = heartView(s, dawn);
  assert.equal(v.count, 1);
  assert.equal(v.sleeping, false);
  assert.equal(v.yesterdayMood.name, '开心');
  assert.equal(v.mood.carryoverFrom, '开心');
  assert.match(v.diary[0].line, /9 条消息/);
  assert.match(v.dream, /暗房/);
  assert.match(heartWake(s, wake('早安'), dawn), /虚构的梦/);
  assert.equal(heartWake(s, wake('梦'), dawn + H), '');
  assert.equal(heartView(s, dawn + H).diary.length, 1);
  assert.match(heartCommand(s, '平复', '', dawn + H), /已平复/);
  assert.equal(heartView(s, dawn + H).yesterdayMood, null);
});

test('普通消息只附加心情，提示开关、冷却及暂时不聊均有效，不重复发送兴趣和习惯', () => {
  const s = row({ evidence: { 音乐: [date(t - D), date(t)], 早安招呼: [date(t - 2 * D), date(t - D), date(t)] } });
  observeHeart(s, '早安，听音乐真开心', t);
  const ctx = wake('早安，听音乐真开心');
  assert.equal(heartWake(s, ctx, t, { hints: false }), '');
  assert.equal(heartWake(s, { ...ctx, quiet: true }, t), '');
  assert.equal(heartWake(s, { ...ctx, unreadCount: 0 }, t), '');
  const text = heartWake(s, ctx, t);
  assert.match(text, /此刻略感开心/);
  assert.doesNotMatch(text, /音乐|习惯|打招呼|灵感|主动/);
  assert.equal(heartWake(s, ctx, t + 1000), '');
  assert.match(heartWake(s, ctx, t + 600_000), /此刻略感开心/);
  assert.equal(s.heart.events.filter(e => /互动线索/.test(e.why)).length, 1);
});

test('不把未发送、已过期或停用的主动建议认作已聊过的话题', () => {
  for (const [messages, delta, blocked] of [
    [['别的话题'], 10, []], [['摄影'], 600_000, []], [['摄影'], -1, []], [['摄影'], 10, ['摄影']],
  ]) {
    const s = mergeHeart(row(), null, t);
    s.heart.pending = { k: '摄影', kind: 'share', at: t };
    s.blocked = blocked;
    assert.equal(heartAfterReply(s, messages, t + delta), true);
    assert.equal(s.heart.pending, null);
    assert.ok(!s.heart.last);
  }
});

test('旧唤醒入口不能预扣主动分享或把无关发言记作已经提醒', () => {
  const s = row({ evidence: { 摄影: [date(t)] } });
  observeHeart(s, '改天一起拍照', t);
  const next = t + 4 * D;
  for (const c of [{}, { share: false }, { share: 'true' }, { share: true, proactiveMuted: true }, { share: true, hints: false }]) {
    assert.equal(heartWake(s, proactive, next, c), '');
  }
  assert.equal(heartWake(s, proactive, next - 6 * H, share), '');
  assert.equal(heartWake(s, { ...proactive, unreadCount: 1 }, next, share), '');
  s.quietUntil = next + H;
  assert.equal(heartWake(s, proactive, next, share), '');
  assert.equal(s.heart.proactiveCount, 0);
  assert.equal(s.heart.wishMeta.摄影.remindedAt, 0);
  const before = structuredClone(s);
  assert.equal(heartWake(s, proactive, next + H, share), '');
  assert.equal(heartAfterReply(s, ['一起去摄影吧'], next + H + 1), false);
  assert.deepEqual(s, before);
  assert.equal(heartAfterReply(s, ['再次摄影'], next + H + 2), false);
  assert.equal(heartWake(s, proactive, next + 2 * H, share), '');
  assert.equal(heartView(s, next + 2 * H).proactiveToday, 0);
  assert.equal(s.heart.wishMeta.摄影.remindedAt, 0);
  assert.equal(heartWake(row(), proactive, next, share), '');
});

test('停用、恢复、撤销和暂停均不从旧偏好复活心愿，日记与梦境档案保留', () => {
  const s = row({ evidence: { 摄影: [date(t - D), date(t)] } });
  const legacy = { ...fresh(t), today: ['摄影'], wishes: ['摄影'], wishMeta: { 摄影: { createdAt: t } },
    dream: '旧梦', dreamDay: date(t), dreams: [{ day: date(t), line: '旧梦' }], diary: [{ day: date(t - D), line: '旧日记' }] };
  mergeHeart(s, legacy, t);
  delete s.evidence.摄影;
  s.blocked.push('摄影');
  syncHeart(s, '停用', '摄影', t);
  assert.equal(heartWake(s, wake('早安'), t), '');
  assert.equal(heartWake(s, proactive, t, share), '');
  assert.deepEqual(heartView(s, t).wishes, []);
  assert.deepEqual(s.heart.wishMeta, {});
  assert.deepEqual(s.heart.dreams, legacy.dreams);
  assert.deepEqual(s.heart.diary, legacy.diary);
  s.blocked = [];
  syncHeart(s, '恢复', '摄影', t);
  assert.deepEqual(heartView(s, t).interests, []);
  observeHeart(s, '下次一起拍照', t + 1);
  assert.deepEqual(heartView(s, t + 1).wishes, ['摄影']);
  syncHeart(s, '撤销', '摄影', t + 2);
  assert.deepEqual(heartView(s, t + 2).wishes, []);
  s.heart.pending = { k: '美食', at: t };
  s.enabled = false;
  syncHeart(s, '暂停', '', t + 3);
  assert.equal(s.heart.pending, null);
  assert.equal(heartAfterReply(s, ['美食'], t + 4), false);
});
