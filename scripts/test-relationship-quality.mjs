import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { relationshipSourceId } from '../src/relationship-event-inputs.js';
import { mergeQualitySnapshot } from '../src/memory/affection-sync.js';

const base = { userId: '6000123', nickname: '小树', groupId: '7012345' };
const start = Date.parse('2026-12-12T12:00:00+08:00');
const minute = 60_000, day = 1440 * minute;

function fixture(t, opts = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-'));
  let memory;
  const config = { relationshipMode: 'quality', moodLinkEnabled: false, ...opts };
  const open = (change = {}) => {
    memory?.close();
    Object.assign(config, change);
    memory = createSqliteMemoryEngine({ stateDir, affectionConfig: config });
  };
  open();
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  t.after(() => { memory.close(); db.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  function set(patch = {}) {
    return memory.setMemberAffection({ ...base, nowMs: start - minute, ...patch });
  }
  memory.upsertProfile({ ...base, summary: '旧档', nowMs: start - minute * 2 });
  set({ affinity: 24, trust: 5.2, intimacy: 24.8 });
  let seq = 0;
  const event = (kind, delta, time = start, extra = {}) => {
    const eventId = relationshipSourceId('mock-' + (++seq));
    return memory.applyAffectionDelta({ ...base, eventKind: kind, eventId, delta, nowMs: time, ...extra });
  };
  const row = (group = base.groupId, uid = base.userId) =>
    db.prepare('SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?').get(group, uid);
  const scores = (group, uid) => {
    const r = row(group, uid);
    return [r.affinity, r.trust, r.intimacy, r.familiarity];
  };
  const send = (text, ts, direct = true, groupId = base.groupId) =>
    memory.recordEvent({ ...base, groupId, scope: 'group:' + groupId, text, isDirectToBot: direct, ts });
  const logs = () => memory.listAffectionLogs({ ...base, limit: 200 }).reverse();
  return { get m() { return memory; }, db, open, event, set, row, scores, send, logs };
}

test('同一组四次独立评价后分别插入普通消息和引用，均不把好感刷回 24', t => {
  for (const direct of [true, false]) {
    const f = fixture(t);
    const values = [];
    for (const [i, delta] of [-3, -2, -5, -2].entries()) {
      const when = start + i * 60 * minute;
      const actual = f.event('hurt', delta, when);
      for (let j = 1; j <= 12; j++) f.send('哦', when + j, direct);
      values.push(f.scores()[0]);
      assert.equal(actual.afterScore, values.at(-1));
    }
    assert.deepEqual(values, [21, 19, 16.5, 16]);
    assert.deepEqual(f.scores(), [16, 5.2, 24.8, 0]);
    assert.equal(f.row().summary, '旧档');
    f.open();
    assert.deepEqual(f.scores(), [16, 5.2, 24.8, 0]);
  }
});

test('轻松玩笑、语义不明、无来源、无类别和错符号都不自动修改任何维度', t => {
  const f = fixture(t);
  for (const [kind, extra] of [['banter', {}], ['ambiguous', {}], ['hurt', { isFriendlyBanter: true }],
    ['hurt', { eventId: '' }], ['neutral', {}], ['bad_kind', {}], ['', {}], ['support', {}]]) {
    const result = f.event(kind, -8, start, { trustDelta: -4, intimacyDelta: -4, ...extra });
    assert.equal(result.skipped, true);
    assert.ok(result.quality.reasons.length);
    assert.deepEqual(f.scores(), [24, 5.2, 24.8, 0]);
  }
  assert.equal(f.m.applyAffectionDelta({ ...base, userId: '98765432', eventKind: 'hurt', eventId: 'never' }).ok, false);
  assert.equal(f.row(base.groupId, '98765432'), undefined);
});

test('短时争执合并，升级一次；重启后不能按同一原消息再次评分', t => {
  const f = fixture(t);
  const eventId = relationshipSourceId('same');
  const times = [start, start + minute, start + minute * 2, start + minute * 3];
  const results = ['hurt', 'hurt', 'escalation', 'escalation'].map((kind, i) =>
    f.event(kind, -3, times[i], !i ? { eventId } : {}));
  assert.deepEqual(results.map(r => r.appliedDelta), [-3, 0, -3, 0]);
  f.open();
  const again = f.event('support', 5, start + 60 * minute, { eventId, source: 'auto_eval' });
  assert.match(again.damperNote, /同一条消息/);
  assert.equal(again.afterScore, 18);
  const newHurt = f.event('hurt', -8, start + 61 * minute);
  assert.equal(newHurt.appliedDelta, -4);
  assert.match(newHurt.damperNote, /阻尼/);
});

test('修复来自同一会话的一次道歉与后续行动，不能靠刷道歉或跨群补分', t => {
  const f = fixture(t);
  const other = '7012346';
  f.send('明天要去哪里玩', start - 30_000, false, other);
  assert.equal(f.event('apology', 4).appliedDelta, 0);
  assert.equal(f.event('hurt', -4, start + 1).afterScore, 20);
  assert.equal(f.event('apology', 3, start + 2, { groupId: other }).appliedDelta, 0);
  const first = f.event('apology', 5, start + 3, { trustDelta: 5, intimacyDelta: 5 });
  assert.deepEqual([first.afterScore, first.trust, first.intimacy], [21, 5.2, 24.8]);
  f.open();
  assert.equal(f.event('apology', 3, start + 4).appliedDelta, 0);
  assert.equal(f.event('respect', 3, start + minute).appliedDelta, 1);
  assert.equal(f.event('respect', 3, start + minute * 2).appliedDelta, 0);
  assert.equal(f.event('support', 2, start + day + 1).afterScore, 24);
  assert.deepEqual(f.scores(other), f.scores());
  assert.equal(f.event('apology', 2, start + 3 * day).appliedDelta, 0);
});

test('同人多群合并与关闭合并，重复来源只在同一会话生效，旧高分不盖过新低分', t => {
  const other = '7012346', eventId = relationshipSourceId('one');
  const f = fixture(t);
  f.send('看看今天的天气', start - 5, false, other);
  f.event('hurt', -3, start, { eventId });
  f.db.prepare('UPDATE member_profiles SET affinity=55, trust=80, intimacy=95, affinity_updated_at=? WHERE group_id=?')
    .run(start - 4, other);
  f.open();
  assert.deepEqual(f.scores(other), [21, 5.2, 24.8, 2]);
  assert.equal(f.event('support', 1, start + 10, { groupId: other, eventId }).appliedDelta, 1);
  f.open({ mergeAllUserAffection: false, mergeOwnerAffection: false });
  f.event('hurt', -3, start + day);
  assert.equal(f.scores()[0], 19);
  assert.equal(f.scores(other)[0], 22);
  f.open({ mergeAllUserAffection: true });
  assert.equal(f.scores(other)[0], 19);
});

test('好感、信任、亲密分别需要合适的依据；同类刷屏、单次上限、北京日上限有效', t => {
  const f = fixture(t);
  const helpful = f.event('support', 6, start, { trustDelta: 4, intimacyDelta: 4, reason: '守约 交心' });
  assert.deepEqual([helpful.afterScore, helpful.trust, helpful.intimacy], [27, 5.2, 24.8]);
  assert.equal(f.event('support', 5, start + 100).appliedDelta, 0);
  assert.equal(f.event('respect', 4, start + 200).appliedDelta, 3);
  assert.equal(f.event('kindness', 2, start + 300).appliedDelta, 0);
  const trust = f.event('kept_promise', 0, start + 400, { trustDelta: 1.5, intimacyDelta: 2 });
  assert.deepEqual([trust.afterScore, trust.trust, trust.intimacy], [30, 6.7, 24.8]);
  const shared = f.event('shared_experience', 0, start + 500, { trustDelta: 2, intimacyDelta: 1 });
  assert.deepEqual([shared.afterScore, shared.trust, shared.intimacy], [30, 6.7, 25.8]);
  f.event('broken_promise', 0, start + 600, { trustDelta: -2 });
  assert.deepEqual(f.scores(), [30, 4.7, 25.8, 0]);
  assert.equal(f.event('kindness', 3, start + 12 * 60 * minute).appliedDelta, 3);
  const negatives = Array.from({ length: 6 }, (_, i) => f.event('hurt', -8, start + (13 + i) * 60 * minute));
  assert.equal(negatives.reduce((n, r) => n + r.appliedDelta, 0), -12);
  assert.equal(negatives.at(-1).appliedDelta, 0);
  f.open();
  assert.equal(f.event('hurt', -5, start + 20 * 60 * minute).appliedDelta, 0);
});

test('每笔日志可重放，日志与跨群状态不含原文、提示词、未脱敏 ID 或模型理由', t => {
  const f = fixture(t);
  const quotation = '模拟聊天原文不应进流水';
  const extras = { reason: quotation, emotionLabel: quotation, milestone: quotation, eventId: quotation };
  f.send('计划看看日出', start);
  f.event('hurt', -3, start + 1, extras);
  f.event('escalation', -6, start + 2, extras);
  f.event('apology', 5, start + 3);
  f.event('kept_promise', 0, start + day, { trustDelta: 1 });
  f.set({ intimacy: 18, nowMs: start + day + 10, reason: quotation });
  const logs = f.logs();
  assert.equal(logs.length, 7);
  for (const [i, log] of logs.entries()) {
    assert.ok(log.quality);
    if (i) assert.deepEqual(log.quality.before, logs[i-1].quality.after);
    assert.equal(log.afterScore, log.quality.after.affinity);
  }
  assert.deepEqual(Object.values(logs.at(-1).quality.after), f.scores());
  assert.equal(JSON.stringify({ logs, profile: f.row() }).includes(quotation), false);
  assert.equal(f.m.getAffectionOverview().profiles[0].familiarity, 2);
});

test('记录流水失败整笔回滚，不留下空扣、空加、失效去重或半完成锁定', t => {
  const f = fixture(t);
  f.db.exec("CREATE TRIGGER reject_ledger BEFORE INSERT ON member_affection_logs BEGIN SELECT RAISE(ABORT,'no audit'); END");
  const eventId = relationshipSourceId('retry');
  assert.throws(() => f.event('hurt', -3, start, { eventId }), /no audit/);
  assert.throws(() => f.set({ locked: true, affinity: 45, nowMs: start + 1 }), /no audit/);
  assert.deepEqual(f.scores(), [24, 5.2, 24.8, 0]);
  assert.equal(f.row().affinity_locked, 0);
  f.db.exec('DROP TRIGGER reject_ledger');
  assert.equal(f.event('hurt', -3, start + 2, { eventId }).afterScore, 21);
});

test('锁定、关闭、回退与旧流水兼容，不重算已有分数或清除档案', t => {
  const f = fixture(t, { relationshipMode: 'legacy' });
  assert.ok(f.logs().every(l => !l.quality));
  f.open({ relationshipMode: 'quality' });
  assert.deepEqual(f.scores(), [24, 5.2, 24.8, 0]);
  f.set({ locked: true, nowMs: start });
  assert.equal(f.event('hurt', -5, start + 10).locked, true);
  f.send('今天风景怎么样', start + 20);
  f.open();
  assert.deepEqual(f.scores(), [24, 5.2, 24.8, 0]);
  f.set({ locked: false, nowMs: start + 30 });
  f.m.setAffectionConfig({ enabled: false });
  assert.equal(f.event('hurt', -3, start + 40).reason, 'affection_disabled');
  f.m.setAffectionConfig({ enabled: true });
  assert.equal(f.event('hurt', -3, start + 50).afterScore, 21);
  f.open({ relationshipMode: 'legacy' });
  assert.equal(f.row().summary, '旧档');
  assert.equal(f.row().affinity, 21);
  f.send('普通引用', start + 60);
  assert.equal(f.row().affinity, 24);
  assert.equal(f.logs().filter(l => !l.quality).length, 1);
});

test('锁定优先且不从别群拼接信任、亲密或更高分数', () => {
  const row = mergeQualitySnapshot([
    { affinity: -3, trust: 10, intimacy: 12, affinity_locked: 1, affinity_updated_at: 500 },
    { affinity: 45, trust: 60, intimacy: 78, affinity_updated_at: 800, familiarity: 44 },
  ]);
  assert.deepEqual([row.affinity, row.trust, row.intimacy, row.familiarity], [-3, 10, 12, 44]);
  assert.equal(row.affinity_locked, true);
});

test('两群交错争执各自防重，分别道歉；不跨聊天带出备注、印记和里程碑', t => {
  const f = fixture(t);
  const other = '7134567';
  f.send('下午一起去看看展', start, true, other);
  const local = f.db.prepare(`UPDATE member_profiles SET affinity_note = ?, emotion_imprint_json = ?,
    milestones_json = ? WHERE group_id = ?`);
  for (const [g, text] of [[base.groupId, '本群资料'], [other, '另一群资料']]) {
    local.run(text, JSON.stringify({ label: text }), JSON.stringify([{ text }]), g);
  }
  const c = { groupId: other };
  assert.equal(f.event('hurt', -4, start + 1).afterScore, 20);
  assert.equal(f.event('hurt', -3, start + 2, c).afterScore, 17);
  assert.equal(f.event('hurt', -4, start + 3).appliedDelta, 0);
  assert.equal(f.event('apology', 4, start + 4).afterScore, 18);
  assert.equal(f.event('apology', 4, start + 5).appliedDelta, 0);
  assert.equal(f.event('apology', 4, start + 6, c).afterScore, 19);
  f.open();
  f.send('那就这么决定了', start + 15 * minute);
  f.set({ trust: 8, nowMs: start + 16 * minute });
  for (const [g, text] of [[base.groupId, '本群资料'], [other, '另一群资料']]) {
    const row = f.row(g);
    assert.equal(row.affinity_note, text);
    assert.deepEqual(JSON.parse(row.emotion_imprint_json), { label: text });
    assert.deepEqual(JSON.parse(row.milestones_json), [{ text }]);
    assert.equal(row.affinity, 19);
    assert.equal(row.trust, 8);
  }
});

test('玩笑重评、跨日重复投递和大量无效请求不会重演已生效的扣分', t => {
  const f = fixture(t);
  const joke = { eventId: relationshipSourceId('joke') };
  const id = { eventId: relationshipSourceId('once') };
  assert.equal(f.event('banter', -3, start, joke).appliedDelta, 0);
  assert.equal(f.event('hurt', -3, start + 1, joke).appliedDelta, 0);
  assert.equal(f.event('hurt', -3, start + 2, id).afterScore, 21);
  for (let i = 0; i < 100; i++) f.event('ambiguous', 2, start + 3 + i);
  f.open();
  assert.equal(f.event('hurt', -3, start + day, id).appliedDelta, 0);
  assert.equal(f.row().affinity, 21);
});
