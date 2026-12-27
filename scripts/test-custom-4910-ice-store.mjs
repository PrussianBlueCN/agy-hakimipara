import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createGroupIceStore } from '../src/memory/group-ice-store.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { pickGroupInspiration } from '../src/memory/group-inspiration.js';

const group = 'qq:group:71001', legacy = 'group:71001', other = 'qq:group:71002';
const day = 86_400_000, gap = 1_800_000;
const start = Date.UTC(2026, 11, 5, 4), midnight = Date.UTC(2026, 11, 5, 16);
const blank = { history: [], lastSentAt: 0, lastAttemptFor: 0, recentCategories: [], waiting: false };
const opportunity = nowMs => ({ nowMs, lastIncomingAt: nowMs - gap });
const idea = pickGroupInspiration({
  scope: group, nowMs: start, profile: { group: true, enabled: true, interests: ['摄影'] },
});
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.prepareCached = sql => db.prepare(sql);
  db.exec("CREATE TABLE personality_growth(scope,state); INSERT INTO personality_growth VALUES('qq:group:71001','retained')");
  t.after(() => db.close());
  const ice = createGroupIceStore({ db });
  const raw = () => db.prepare('SELECT state FROM qq_group_ice WHERE scope=?').get(group)?.state;
  return { db, ice, raw };
}
function send(ice, key, now) {
  assert.equal(ice.claim(key, opportunity(now)), true);
  assert.equal(ice.canSend(key, opportunity(now)), true);
  assert.equal(ice.markSent(key, { ...opportunity(now), ...idea }), true);
}

test('只读、无效群与未授权回执均无建表副作用，关闭后拒绝所有操作', t => {
  const { db, ice } = fixture(t);
  const req = opportunity(start);
  for (const key of ['wechat:group:71001', 'qq:private:71001', 'group:0', 'qq:group:01', group + ':x', [group], null]) {
    assert.equal(ice.noteHuman(key, { nowMs: start }), false);
    assert.equal(ice.claim(key, req), false);
    assert.deepEqual(ice.snapshot(key, start), blank);
  }
  assert.deepEqual(ice.snapshot(group, start), blank);
  assert.equal(ice.clear(group), false);
  assert.equal(ice.canSend(group, req), false);
  assert.equal(ice.markSent(group, { ...req, ...idea }), false);
  for (const lastIncomingAt of [undefined, 0, NaN, start - day, start + 1, String(start)]) {
    assert.equal(ice.claim(group, { ...req, lastIncomingAt }), false);
  }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='qq_group_ice'").get(), undefined);
  const closed = createGroupIceStore({ db, isClosed: () => true });
  assert.equal(closed.claim(group, req), false);
  assert.deepEqual(closed.snapshot(group, start), blank);
});

test('类别只取近七个北京时间自然日，连续两天才积累，其他群和私聊没有入口', t => {
  const { ice, raw } = fixture(t);
  const categories = ['动画', '动画', '原话不可保存', 'sender:333333', '摄影\n', null, { toString: () => '游戏' }];
  const before = midnight - 1;
  ice.noteHuman(legacy, { nowMs: before, categories, text: '这是一句原话', userId: '222222', messageId: '481516' });
  ice.noteHuman(group, { nowMs: before, categories });
  assert.deepEqual(ice.snapshot(group, before).recentCategories, []);
  ice.noteHuman(group, { nowMs: midnight, categories: [...categories, '游戏'] });
  assert.deepEqual(ice.snapshot(legacy, midnight).recentCategories, ['动画']);
  assert.deepEqual(ice.snapshot(other, midnight), blank);
  assert.deepEqual(ice.snapshot('qq:private:71001', midnight), blank);
  assert.deepEqual(ice.snapshot(group, midnight + 6 * day - 1).recentCategories, ['动画']);
  assert.deepEqual(ice.snapshot(group, midnight + 6 * day).recentCategories, []);
  assert.doesNotMatch(raw(), /原话|sender|摄影|222222|481516/);
});

test('无先前记录也能申请，审核时仅允许同一份有效候选，不存原话或消息 ID', t => {
  const { ice, raw } = fixture(t);
  const req = opportunity(start);
  assert.equal(ice.claim(group, req), true);
  assert.equal(ice.claim(legacy, req), false);
  assert.equal(ice.claim(group, opportunity(start + 1)), false);
  assert.equal(ice.canSend(legacy, req), true);
  assert.equal(ice.canSend(other, req), false);
  for (const patch of [{ source: 'network' }, { id: '无效' }, { topic: '人物' }, { topic: '音乐' }, { lastIncomingAt: start }]) {
    assert.equal(ice.markSent(legacy, { ...req, ...idea, ...patch }), false);
  }
  assert.equal(ice.markSent(group, { ...req, ...idea, messageId: '481516', text: '原话' }), true);
  assert.equal(ice.canSend(group, req), false);
  assert.equal(ice.markSent(group, { ...req, ...idea }), false);
  assert.equal(raw().includes(idea.idea), false);
  assert.doesNotMatch(raw(), /481516|原话/);
  const { id, topic, source } = idea;
  assert.deepEqual(ice.snapshot(legacy, start), {
    lastAttemptFor: req.lastIncomingAt, lastSentAt: start, history: [{ id, topic, source, at: start, engaged: null }],
    waiting: true, recentCategories: [],
  });
});

test('旧冷场作废后不重发，下一次真实冷场可重新选择', t => {
  const { ice } = fixture(t);
  const first = opportunity(start);
  ice.noteHuman(group, { nowMs: first.lastIncomingAt });
  assert.equal(ice.claim(group, { ...first, lastIncomingAt: first.lastIncomingAt - 1 }), false);
  assert.equal(ice.claim(group, first), true);
  assert.equal(ice.canSend(group, { ...first, nowMs: start + day }), false);
  ice.noteHuman(group, { nowMs: start + 1 });
  assert.equal(ice.noteHuman(group, { nowMs: start }), false);
  assert.equal(ice.canSend(legacy, { ...first, nowMs: start + 2 }), false);
  assert.equal(ice.claim(group, first), false);
  send(ice, group, start + gap + 1);
});

test('确认发出后按北京时间记每日次数，无人接话时跨日也不发', t => {
  const { ice } = fixture(t);
  send(ice, group, start);
  assert.equal(ice.snapshot(group, start + day).history[0].engaged, false);
  assert.equal(ice.claim(group, opportunity(start + 2 * day)), false);
  assert.equal(ice.snapshot(group, start + 35 * day).waiting, true);
  send(ice, other, start);
  ice.noteHuman(other, { nowMs: start + 1000, engaged: '1' });
  assert.equal(ice.snapshot(other, start + 1000).history[0].engaged, null);
  assert.equal(ice.claim(other, opportunity(midnight - 1)), false);
  send(ice, other, midnight);
  assert.deepEqual(ice.snapshot(other, midnight).history.map(x => x.at), [midnight, start]);
});

test('只有明确接话才加分，发送与回执间的新入站解除等待但不会绕过限频', t => {
  const { ice } = fixture(t);
  for (const [key, engaged] of [[group, true], [other, false]]) {
    const req = opportunity(start);
    assert.equal(ice.claim(key, req), true);
    assert.equal(ice.canSend(key, req), true);
    ice.noteHuman(key, { nowMs: start + 100, engaged });
    assert.equal(ice.canSend(key, { ...req, nowMs: start + 200 }), false);
    assert.equal(ice.markSent(key, { ...req, ...idea, nowMs: start + 300 }), true);
    const snap = ice.snapshot(key, start + 300);
    assert.equal(snap.waiting, false);
    assert.equal(snap.history[0].engaged, engaged || null);
    assert.equal(ice.claim(key, opportunity(start + gap + 100)), false);
  }
  ice.noteHuman(other, { nowMs: start + 1000, engaged: true });
  assert.equal(ice.snapshot(other, start + 2 * day).history[0].engaged, true);
  assert.equal(ice.snapshot(group, start + 300 + 30 * day).history.length, 0);
});

test('跨连接争用同一机会仅一次通过，未发送的尝试与已发送状态跨重启保留', t => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'group-ice-test-'));
  const filename = path.join(tmp, 'sample.sqlite');
  const handles = new Set();
  const open = () => {
    const db = new DatabaseSync(filename);
    handles.add(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1;');
    return { db, ice: createGroupIceStore({ db }) };
  };
  t.after(() => {
    for (const db of handles) db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const a = open(), b = open();
  const req = opportunity(start);
  a.db.exec('BEGIN IMMEDIATE');
  assert.equal(a.ice.claim(group, req), true);
  assert.equal(b.ice.claim(legacy, req), false);
  a.db.exec('COMMIT');
  assert.equal(b.ice.claim(legacy, req), false);
  a.db.close();
  handles.delete(a.db);
  const reopened = open();
  assert.equal(reopened.ice.claim(group, req), false);
  assert.equal(reopened.ice.canSend(group, req), true);
  assert.equal(reopened.ice.markSent(group, { ...req, ...idea }), true);
  assert.equal(b.ice.markSent(legacy, { ...req, ...idea }), false);
  assert.equal(b.ice.snapshot(group, start).waiting, true);
});

test('撤销单个类别仅重置其日期，并撤销对应或未标记的候选，成功历史不丢失', t => {
  const { ice } = fixture(t);
  const req = opportunity(start + day);
  for (const key of [group, other]) {
    for (const nowMs of [start - 2 * day, start - day]) {
      ice.noteHuman(key, { nowMs, categories: ['摄影', '音乐'] });
    }
    send(ice, key, start);
    ice.noteHuman(key, { nowMs: start + 1 });
    assert.equal(ice.claim(key, { ...req, topic: '非法主题' }), false);
    assert.equal(ice.claim(key, { ...req, topic: key === group ? '摄影' : '' }), true);
    assert.equal(ice.forget(key, '非法主题'), false);
    assert.equal(ice.forget(key, '音乐'), true);
    assert.equal(ice.canSend(key, req), key === group);
    const snap = ice.snapshot(key, req.nowMs);
    assert.deepEqual(snap.recentCategories, ['摄影']);
    assert.equal(snap.lastSentAt, start);
    assert.equal(snap.history.length, 1);
    assert.equal(snap.lastAttemptFor, req.lastIncomingAt);
  }
  assert.ok(ice.forget(legacy, '摄影'));
  assert.equal(ice.canSend(group, req), false);
  assert.equal(ice.claim(group, req), false);
  assert.deepEqual(ice.snapshot(other, req.nowMs).recentCategories, ['摄影']);
  assert.deepEqual(ice.snapshot(group, req.nowMs).recentCategories, []);
  ice.noteHuman(group, { nowMs: req.nowMs + 1, categories: ['摄影'] });
  assert.deepEqual(ice.snapshot(group, req.nowMs + 1).recentCategories, []);
});

test('本群清空与成长事务同进退，保留无正文限频戳，不清空其他群和记忆', t => {
  const { ice, db, raw } = fixture(t);
  ice.noteHuman(group, { nowMs: start - 2 * day, categories: ['摄影'] });
  ice.noteHuman(group, { nowMs: start - day, categories: ['摄影'] });
  send(ice, group, start);
  const before = raw();
  db.exec('BEGIN IMMEDIATE');
  assert.equal(ice.clear(legacy), true);
  db.exec('ROLLBACK');
  assert.equal(raw(), before);
  send(ice, other, start);
  assert.equal(ice.clear(group), true);
  assert.deepEqual(ice.snapshot(legacy, start), { ...blank, waiting: true, lastSentAt: start, lastAttemptFor: start - gap });
  assert.equal(ice.snapshot(other, start).history.length, 1);
  assert.equal(db.prepare('SELECT state FROM personality_growth').get().state, 'retained');
  ice.noteHuman(group, { nowMs: start + 1 });
  assert.equal(ice.claim(group, opportunity(start + gap + 1)), false);
  const req = opportunity(start + day);
  assert.equal(ice.claim(group, req), true);
  ice.clear(legacy);
  assert.equal(ice.canSend(group, req), false);
  assert.equal(ice.markSent(group, { ...req, ...idea }), false);
  assert.equal(ice.claim(group, req), false);
});

test('真实成长命令撤销、停用、恢复和清空会同步处理破冰类别，异常时一起回滚', t => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'group-ice-integration-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => '71007' });
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  t.after(() => {
    db.close();
    mem.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  const g = mem.growth;
  g.command(group, '本群开启', '', start - 2 * day);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='qq_group_ice'").get(), undefined);
  for (const nowMs of [start - day, start]) {
    g.observe(group, '71008', '今天拍照', nowMs);
    g.ice.noteHuman(group, { nowMs, categories: ['游戏', '摄影', '动画'] });
  }
  const categories = () => g.ice.snapshot(group, start).recentCategories.sort();
  assert.deepEqual(categories(), ['游戏', '摄影', '动画'].sort());
  g.command(legacy, '撤销', '摄影', start);
  assert.deepEqual(categories(), ['游戏', '动画'].sort());
  g.command(group, '停用', '游戏', start);
  assert.deepEqual(categories(), ['动画']);
  g.command(group, '恢复', '游戏', start);
  assert.deepEqual(categories(), ['动画']);
  db.exec("CREATE TRIGGER protect_group BEFORE DELETE ON personality_growth BEGIN SELECT RAISE(ABORT, 'rollback'); END");
  g.command(legacy, '清空', '确认', start);
  assert.equal(g.snapshot(group, start).enabled, true);
  assert.deepEqual(categories(), ['动画']);
  db.exec('DROP TRIGGER protect_group');
  g.command(group, '清空', '确认', start);
  assert.equal(g.snapshot(group, start), null);
  assert.deepEqual(categories(), []);
});
