import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { relationshipSourceId } from '../src/relationship-event-inputs.js';

const userId = '7600001';
const gid = '8400001';
const gm = { groupId: gid, userId, nickname: '小树' };
const start = Date.parse('2026-12-20T20:00:00+08:00');
const minute = 60_000;
const day = 1440 * minute;

function fixture(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-'));
  const warnings = [];
  const config = { relationshipMode: 'quality', ...options };
  let memory;
  const restart = (patch = {}) => {
    memory?.close();
    Object.assign(config, patch);
    memory = createSqliteMemoryEngine({ stateDir, affectionConfig: config, log: s => warnings.push(s) });
  };
  restart();
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  t.after(() => {
    memory.close();
    db.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  function send(text, ts, extra = {}) {
    memory.recordEvent({ ...gm, scope: 'group:' + gid, text, ts, ...extra });
  }
  const profile = (groupId = gid) => db.prepare('SELECT * FROM member_profiles WHERE group_id=? AND user_id=?').get(groupId, userId);
  function scores(groupId) {
    const p = profile(groupId);
    return p && [p.affinity, p.trust, p.intimacy, p.familiarity];
  }
  function seed(patch = {}) {
    memory.upsertProfile({ ...gm, summary: '旧档保留', nowMs: start - 1 });
    assert.equal(memory.setMemberAffection({
      ...gm, affinity: 21, trust: 5.2, intimacy: 24.8, nowMs: start - 1, ...patch,
    }).ok, true);
  }
  return { get memory() { return memory; }, db, warnings, send, profile, scores, seed, restart };
}

test('引用和普通刷屏均不补分，长期不活跃、跨日连签也不改变三维', t => {
  const f = fixture(t);
  f.seed();
  for (const [i, text] of ['哦', '嗯', '[表情]', '/help', '哈哈哈哈哈', '[CQ:image,file=secret.jpg]'].entries()) {
    f.send(text, start + i, { isDirectToBot: true });
  }
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 0]);
  for (let n = 0; n < 30; n++) {
    f.send('今天去逛博物馆' + n, start + 1000 + n * 1000, { isDirectToBot: n % 2 === 0 });
  }
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 2]);
  assert.equal(f.profile().msg_count, 36);
  assert.equal(f.profile().interaction_count, 21);
  assert.doesNotMatch(f.profile().familiarity_state_json, /博物馆/);
  assert.equal(f.memory.setMemberAffection({ ...gm, affinity: 68, nowMs: start + minute }).ok, true);
  for (const d of [1, 2, 3, 35]) f.send('周末换个展馆看看', start + d * day, { isDirectToBot: true });
  assert.deepEqual(f.scores(), [68, 5.2, 24.8, 10]);
  assert.equal(f.profile().summary, '旧档保留');
});

test('仅计有效新回合，十分钟窗口和每日上限跨重启、跨群、跨北京时间午夜', t => {
  const f = fixture(t);
  const another = { groupId: '8400002', scope: 'group:8400002' };
  f.send('我们要不要爬山？', start, { sourceMessageId: 'foo1', habitEvidence: true });
  f.send('我推荐另一条路线', start + 10 * minute - 1);
  f.send('我们要不要爬山！', start + 11 * minute);
  assert.deepEqual(f.scores(), [0, 0, 0, 2]);
  f.restart();
  f.send('重复投递又改变了展示文字', start + 12 * minute, { sourceMessageId: 'foo1' });
  assert.equal(f.profile().familiarity, 2);
  f.send('看看哪个山头好', start + 13 * minute, another);
  f.send('风景真不错啊', start + 23 * minute);
  f.send('到了山顶再说', start + 35 * minute);
  assert.deepEqual(f.scores(), [0, 0, 0, 4]);
  assert.deepEqual(f.scores(another.groupId), f.scores());
  f.restart();
  f.send('走哪条路回程呢', start + 239 * minute);
  assert.equal(f.profile().familiarity, 4);
  f.send('下次要再来一次', start + 240 * minute);
  f.send('迟到消息不倒拨窗口', start + 128 * minute);
  assert.equal(f.profile().familiarity, 6);
  assert.equal(f.profile().last_interaction_date, '2026-12-21');
  f.send('第二天新的内容', start + 243 * minute);
  assert.equal(f.profile().familiarity, 6);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM member_affection_logs').get().n, 4);
  const entries = f.memory.listAffectionLogs(gm).reverse();
  assert.deepEqual(entries.map(e => [e.quality.kind, e.quality.before.familiarity, e.quality.after.familiarity]),
    [['activity', 0, 2], ['activity', 2, 3], ['activity', 3, 4], ['activity', 4, 6]]);
  assert.ok(entries.every(e => e.beforeScore === e.afterScore && e.appliedDelta === 0));
  assert.doesNotMatch(JSON.stringify(entries), /爬山|foo1|我们|回程/);
});

test('午夜不清除十分钟间隔，同一平台消息隔天重投不累计，未关联平台不串分', t => {
  const f = fixture(t);
  const midnight = start + 240 * minute;
  const privateQq = { scope: 'qq:private:' + userId, groupId: '' };
  const privateWx = { scope: 'wechat:private:' + userId, groupId: '' };
  f.send('深夜还有人在吗', midnight - 4 * minute, { sourceMessageId: 'midnight-one' });
  f.send('刚好过了十二点', midnight, privateQq);
  assert.equal(f.profile('private').familiarity, 2);
  f.send('十分钟后继续聊', midnight + 6 * minute, privateQq);
  assert.equal(f.profile().familiarity, 4);
  f.restart();
  f.send('同一条跨天重新投递', midnight + day, { sourceMessageId: 'midnight-one' });
  assert.equal(f.profile().familiarity, 4);
  f.send('这位来自另一个平台', midnight + day + 1, { ...privateWx, sourceMessageId: 'midnight-one' });
  assert.equal(f.profile('wechat:private').familiarity, 2);
  assert.equal(f.profile().familiarity, 4);
});

test('共享关系仅同步数字与计数，不传播私聊备注、情绪或里程碑，也不反复写入其他群', t => {
  const f = fixture(t);
  f.send('我们聊聊新朋友', start);
  const privateQq = { scope: 'private:' + userId, groupId: '' };
  f.send('不同会话的档案', start + 1, privateQq);
  function labels(key) {
    return [key + '备注', JSON.stringify({ label: key + '心情' }), JSON.stringify([{ text: key + '经历' }])];
  }
  for (const groupId of [gid, 'private']) {
    f.db.prepare('UPDATE member_profiles SET affinity_note=?,emotion_imprint_json=?,milestones_json=? WHERE group_id=?')
      .run(...labels(groupId), groupId);
  }
  f.restart();
  f.send('上一轮结束后继续聊', start + 15 * minute, privateQq);
  f.send('今天有个新的点子', start + 30 * minute);
  f.send('同步到新群的关系', start + 31 * minute, { scope: 'group:8400002', groupId: '8400002' });
  f.restart();
  const textFields = groupId => {
    const p = f.profile(groupId);
    assert.equal(p.familiarity, 4);
    return [p.affinity_note, p.emotion_imprint_json, p.milestones_json];
  };
  assert.deepEqual(textFields(gid), labels(gid));
  assert.deepEqual(textFields('private'), labels('private'));
  assert.deepEqual(textFields('8400002'), ['', '{}', '[]']);
  f.db.exec(`CREATE TRIGGER no_repeat BEFORE UPDATE ON member_profiles
    WHEN OLD.group_id='private' BEGIN SELECT RAISE(ABORT,'redundant-write'); END`);
  const messages = f.profile().msg_count;
  for (let i = 0; i < 6; i++) f.send('哦', start + 32 * minute + i);
  assert.equal(f.profile().msg_count, messages + 6);
  assert.ok(!f.warnings.some(msg => msg.includes('redundant-write')));
});

test('评分来源仅接受本人的本地真实记录，原始平台编号不写入关系状态', t => {
  const f = fixture(t);
  f.send('晚饭做什么比较好', start, { sourceMessageId: 'synthetic-key-123' });
  const read = patch => f.memory.getRelationshipEventId({ ...gm, id: 1, ...patch });
  assert.equal(read(), relationshipSourceId('synthetic-key-123'));
  assert.match(read(), /^[a-f0-9]{64}$/);
  for (const args of [{ id: 0 }, { id: [1] }, { id: '1.0' }, { userId: '7600002' }, { groupId: 'private' }]) {
    assert.equal(read(args), '');
  }
  for (const [n, patch] of [
    { isSelf: true }, { historical: true }, { sourceMessageId: 'bad id' },
    { sourceMessageId: '0' }, { scope: 'group:993333' },
  ].entries()) {
    f.send('这条没有可信来源', start + n + 1, { sourceMessageId: 'ignored', ...patch });
    assert.equal(read({ id: n + 2 }), '');
  }
  f.memory.setAffectionConfig({ enabled: false });
  assert.equal(read(), '');
  f.send('关闭期间也不保留来源', start + day, { sourceMessageId: 'not-saved' });
  f.memory.setAffectionConfig({ enabled: true });
  assert.equal(read({ id: 7 }), '');
  assert.doesNotMatch(JSON.stringify(f.profile()), /synthetic-key-123/);
});

test('锁定与关闭后恢复时不追补期间活动，不采纳自己、插件合成与过期事件', t => {
  const f = fixture(t);
  f.seed({ locked: true });
  for (let n = 0; n < 4; n++) f.send('我今天很高兴', start + n * day);
  f.memory.setAffectionConfig({ enabled: false });
  f.memory.setMemberAffection({ ...gm, locked: false, nowMs: start + 4 * day });
  f.send('新的一天也好开心', start + 4 * day);
  f.memory.setAffectionConfig({ enabled: true });
  f.send('机器人自己的话', start + 5 * day, { isSelf: true });
  f.send('这是插件自动合成的事件', start + 6 * day, { habitEvidence: false });
  f.send('很久以前的延迟投递', start + 7 * day, { sourceSentAt: start });
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 0]);
  f.send('今天去哪里走走', start + 8 * day);
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 2]);
  f.db.prepare('UPDATE member_profiles SET familiarity=99').run();
  f.send('这次要不要去江边', start + 9 * day);
  assert.equal(f.profile().familiarity, 100);
});

test('旧库惰性迁移只在首个有效回合算一次保守初值，切回 legacy 保留旧规则', t => {
  const f = fixture(t, { relationshipMode: 'legacy' });
  f.send('旧版普通消息', start - day, { sourceMessageId: 'old-id' });
  f.send('旧版直接回复', start - day + 1, { isDirectToBot: true });
  assert.equal(f.profile().affinity, 4);
  f.seed();
  f.memory.close();
  f.db.exec(`
    UPDATE member_profiles SET streak_days=80;
    DROP INDEX idx_raw_relationship_source;
    ALTER TABLE raw_events DROP COLUMN relationship_source;
    ALTER TABLE member_profiles DROP COLUMN familiarity;
    ALTER TABLE member_profiles DROP COLUMN familiarity_state_json;
    ALTER TABLE member_profiles DROP COLUMN relationship_limits_json;
    ALTER TABLE member_affection_logs DROP COLUMN quality_json;
  `);
  f.restart({ relationshipMode: 'quality' });
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 0]);
  assert.equal(f.memory.getRelationshipEventId({ ...gm, id: 1 }), '');
  assert.equal(f.db.prepare('SELECT quality_json FROM member_affection_logs LIMIT 1').get().quality_json, '{}');
  f.send('哦', start);
  f.send('聊聊我的新摄影计划', start + 1);
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 22]);
  assert.equal(f.memory.listAffectionLogs(gm)[0].quality.initialFamiliarity, 20);
  f.restart();
  f.send('喜欢的焦段是什么', start + day);
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 24]);
  f.memory.setAffectionConfig({ relationshipMode: 'legacy' });
  f.send('哦', start + day + 1, { isDirectToBot: true });
  assert.equal(f.profile().affinity, 24);
  assert.equal(f.profile().familiarity, 24);
});

test('冷启动与已有原始记录的私聊补档均不奖励旧消息，不从旧高分反弹', t => {
  const f = fixture(t);
  const now = Date.now() - minute;
  const recentMessages = [
    { userId, sender: '小树', plain: '聊到以前的故事', time: now - day },
    { userId, sender: '小树', plain: '引用很久以前的内容', quoteTargetIsSelf: true, time: now },
  ];
  const key = 'private:' + userId;
  const data = { ['group:' + gid]: { recentMessages } };
  assert.equal(f.memory.backfillFromSocialV2(data).eventsAdded, 2);
  assert.deepEqual(f.scores(), [0, 0, 0, 0]);
  f.seed({ nowMs: now + 1 });
  f.db.prepare('INSERT INTO raw_events(scope,group_id,user_id,text,created_at) VALUES(?,?,?,?,?)')
    .run(key, 'private', userId, '旧记录已存在', now);
  f.db.prepare('INSERT INTO member_profiles(group_id,user_id,affinity,affinity_updated_at) VALUES(?,?,?,?)')
    .run('8400002', userId, 87, now - 2 * day);
  assert.equal(f.memory.backfillFromSocialV2({ [key]: { recentMessages } }).profilesAdded, 1);
  assert.deepEqual(f.scores('private'), [21, 5.2, 24.8, 0]);
  assert.equal(f.profile('private').msg_count, 2);
  assert.equal(f.profile('private').interaction_count, 1);
  f.restart();
  f.send('去试试今天的甜品', now + 2, { groupId: '8400002', scope: 'group:8400002' });
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 2]);
  assert.deepEqual(f.scores('private'), f.scores());
  assert.deepEqual(f.scores('8400002'), f.scores());
});

test('未开启跨群合并时按会话独立累计，熟悉流水写入失败则回滚', t => {
  const f = fixture(t, { mergeAllUserAffection: false, mergeOwnerAffection: false });
  f.seed();
  f.db.exec("CREATE TRIGGER test_abort_familiarity BEFORE INSERT ON member_affection_logs BEGIN SELECT RAISE(ABORT,'test-log-blocked'); END");
  const old = f.profile();
  f.send('今天的活动开始啦', start);
  assert.deepEqual(f.profile(), old);
  assert.ok(f.warnings.some(s => s.includes('test-log-blocked')));
  f.db.exec('DROP TRIGGER test_abort_familiarity');
  f.send('活动地点在哪里', start + minute);
  f.send('今天江边好热闹', start + 2 * minute, { scope: 'private:' + userId, groupId: '' });
  assert.deepEqual(f.scores(), [21, 5.2, 24.8, 2]);
  assert.deepEqual(f.scores('private'), [0, 0, 0, 2]);
});
