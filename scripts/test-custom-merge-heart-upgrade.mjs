import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { initSqliteMemorySchema } from '../src/memory/schema-and-migrations.js';
import { createHeartArchive } from '../src/memory/heart-archive.js';

const owner = '81001', friend = '81002';
const dm = 'qq:private:' + owner, group = 'qq:group:72001', paused = 'qq:group:72002';
const date = t => new Date(t + 8 * 3600000).toISOString().slice(0, 10);
const today = date(Date.now()), now = Date.parse(today + 'T12:00:00+08:00');
const yesterday = date(now - 86400000), earlier = date(now - 2 * 86400000);
const diary = { day: yesterday, line: '旧手记里有一盏纸灯' };
const dream = '我梦见纸灯飞上了云端';
const key = scope => createHash('sha256').update(scope).digest('hex').slice(0, 24);

// Freeze the original formats here so a future change to fresh() cannot silently change the upgrade input.
function oldSession(enabled) {
  return {
    enabled, day: today, count: 5, today: ['散步'], mood: { v: 18, b: 0, at: now - 1000 },
    topics: { 散步: [yesterday, today] }, habits: {}, blocked: ['绘画'],
    wishes: ['星空'], wishMeta: { 星空: { createdAt: now - 2000, remindedAt: 0 } },
    diary: [diary], dream, dreamDay: today, dreams: [{ day: today, line: dream }],
    events: [{ at: now - 2000, why: '旧心愿' }], sleep: 0, shareAt: 0, hintAt: 0,
    proactiveDay: today, proactiveCount: 1,
  };
}

function seedMemories(db) {
  db.prepare('INSERT INTO memory_facts(scope, owner_uid, content, created_at, updated_at) VALUES(?,?,?,?,?)')
    .run(dm, owner, '喜欢乌龙茶', now, now);
  db.prepare('INSERT INTO group_memories(scope, summary, updated_at) VALUES(?,?,?)').run(group, '周六运动会', now);
  db.prepare('INSERT INTO memory_wiki(wiki_key, kind, scope, title, markdown, updated_at) VALUES(?,?,?,?,?,?)')
    .run('diary:' + group + ':' + yesterday, 'diary', group, '群日记', '讨论运动会', now);
  db.prepare('INSERT INTO member_profiles(group_id, user_id, summary, affinity) VALUES(?,?,?,?)')
    .run('72001', friend, '喜欢长跑', 37);
  db.prepare('INSERT INTO member_affection_logs(scope, group_id, user_id, after_score, created_at) VALUES(?,?,?,?,?)')
    .run(group, '72001', friend, 37, now);
  db.prepare('INSERT INTO cat_promises(scope, owner_uid, content, created_at, updated_at) VALUES(?,?,?,?,?)')
    .run(dm, owner, '周日带伞', now, now);
  for (const peer of ['owner', 'group:qq:72001:' + friend]) {
    db.prepare('INSERT INTO role_persona_bonds(role_name, peer_key, impression, turn_count) VALUES(?,?,?,?)')
      .run('小猫', peer, '旧印象' + peer, 19);
    db.prepare('INSERT INTO role_persona_diaries(role_name, peer_key, entry, created_at) VALUES(?,?,?,?)')
      .run('小猫', peer, '旧手账' + peer, now);
  }
  const tables = ['memory_facts', 'group_memories', 'memory_wiki', 'member_profiles',
    'member_affection_logs', 'cat_promises', 'role_persona_bonds', 'role_persona_diaries'];
  const read = () => Object.fromEntries(tables.map(name => [name, db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]));
  const before = read();
  return () => assert.deepEqual(read(), before, '成长变更不得改写已有事实、手账、好感度、约定和群记忆');
}

function fixture(t, { sqlEnabled = true, jsonEnabled = true, source = 'both', oldScope = dm, damage,
  masterEnabled, noJsonSession = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-heart-upgrade-'));
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  let mem;
  t.after(() => {
    mem?.close();
    db.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 });
  });
  // Populate both sources before the very first engine startup, including any one-time import marker.
  initSqliteMemorySchema(db);
  const checkMemories = seedMemories(db);
  const file = path.join(stateDir, 'hakimi-heart.json');
  const json = damage === 'json' ? '{"sessions":' : JSON.stringify({
    config: { dndEnabled: true, dndStartHour: 22, dndEndHour: 8, share: false, enabled: masterEnabled },
    sessions: noJsonSession ? {} : { [key(oldScope)]: oldSession(jsonEnabled) },
  }, null, 2);
  const hasJson = source === 'both' || source === 'json';
  if (source === 'both' || source === 'sqlite') {
    const insert = db.prepare('INSERT INTO personality_growth(scope, state) VALUES(?,?)');
    const base = { enabled: true, linked: false, blocked: [], history: [], day: today, count: 3 };
    insert.run(oldScope, JSON.stringify({
      ...base, enabled: sqlEnabled, count: 5, blocked: ['美食'],
      evidence: { 摄影: [earlier, yesterday], 早安招呼: [earlier, yesterday, today] },
      history: [{ at: now - 3000, why: '旧成长记录' }], samples: [{ at: now - 3000, v: 19 }],
      customField: { version: 1, flags: ['保留旧版扩展'] },
    }, null, 2));
    insert.run(group, JSON.stringify({ ...base, evidence: { 音乐: [yesterday, today] } }));
    // 散步在部分日期会自然联想到水族，不能用这个词判定群档案泄漏。
    // 阅读不在本例私聊或活动群兴趣的联想路径上。
    insert.run(paused, JSON.stringify({ ...base, enabled: false, evidence: { 阅读: [yesterday, today] } }));
    if (damage === 'alias') {
      insert.run('private:' + owner, JSON.stringify({ ...base, evidence: { 阅读: [earlier, today] } }));
    }
  }
  if (hasJson) fs.writeFileSync(file, json);
  function open(currentOwner = owner) {
    mem?.close();
    mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => currentOwner });
    return mem.growth;
  }
  function intact() {
    checkMemories();
    if (hasJson) assert.equal(fs.readFileSync(file, 'utf8'), json, '旧 JSON 原件必须按字节保留');
  }
  const raw = scope => db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(scope)?.state;
  const original = raw(oldScope);
  const ownerRows = () => [raw(dm), raw('private:' + owner)];
  const prior = ownerRows();
  function checkArchive() {
    const archived = createHeartArchive({ db }).inspect(oldScope);
    assert.ok(archived, '首次写入前必须留存回滚副本');
    assert.equal(archived.original, original ?? null, '备份保留原始 SQLite 文本，包括空格和换行');
    if (hasJson && !noJsonSession) assert.deepEqual(archived.legacy.session, oldSession(jsonEnabled));
    if (masterEnabled === false) assert.equal(archived.legacy.config.enabled, false);
  }
  const growth = open();
  intact();
  return {
    growth, open, intact, raw, checkArchive, archive: createHeartArchive({ db, stateDir }),
    checkUnchanged: () => assert.deepEqual(ownerRows(), prior),
    get engine() { return mem; },
  };
}

function view(growth, isGroup = false) {
  const { profiles } = growth.getUiSnapshot({ nowMs: now });
  const matches = profiles.filter(p => p.group === isGroup && (!isGroup || p.enabled));
  assert.equal(matches.length, 1, '档案应唯一且可选择');
  const [{ id, label, enabled }] = matches;
  assert.ok(id && label);
  const ui = growth.getUiSnapshot({ id, nowMs: now });
  assert.equal(ui.id, id);
  assert.equal(ui.state.enabled, enabled);
  return ui.state;
}

function assertJournal(state) {
  assert.deepEqual(state.diary.filter(d => d.line === diary.line), [diary]);
  assert.deepEqual(state.wishes, ['星空']);
  assert.equal(state.dreams.filter(d => d.line === dream).length, 1);
}

function assertNoOwnerRecord(f, growth) {
  const ui = growth.getUiSnapshot({ nowMs: now });
  const ownerEntries = ui.profiles.filter(p => !p.group);
  assert.ok(ownerEntries.length <= 1);
  for (const p of ownerEntries) {
    assert.equal(p.enabled, false);
    assert.equal(growth.getUiSnapshot({ id: p.id, nowMs: now }).state, null);
  }
  assert.equal(growth.snapshot(dm, now), null);
  assert.equal(f.raw(dm), undefined);
  assert.equal(f.raw('private:' + owner), undefined);
}

test('统一升级保留两套旧档和八张独立记忆表，群档案只显示本群聚合', t => {
  const f = fixture(t);
  let g = f.growth;
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(g.unified, true);
    const ui = g.getUiSnapshot({ nowMs: now });
    assert.equal(ui.profiles.length, 3);
    assert.equal(ui.activeCount, 2);
    assert.equal(ui.config.dndStartHour, 22);
    assert.equal(ui.config.dndEndHour, 8);
    assert.equal(ui.config.share, false);
    const original = g.snapshot(dm, now);
    assert.equal(original.enabled, true);
    assert.equal(original.linked, false);
    assert.equal(original.count, 5);
    assert.deepEqual(original.evidence.摄影, [earlier, yesterday]);
    assert.ok(original.habits.includes('早安招呼'));
    assert.ok(original.blocked.includes('美食'));
    assert.ok(original.events.some(e => e.why === '旧成长记录'));
    assert.deepEqual(original.samples, [{ at: now - 3000, v: 19 }]);
    assert.deepEqual(JSON.parse(f.raw(dm)).customField, { version: 1, flags: ['保留旧版扩展'] });
    const state = view(g);
    assertJournal(state);
    assert.equal(state.dream, dream);
    assert.equal(state.proactiveToday, 1);
    assert.ok(state.events.some(e => e.why === '旧心愿'));
    assert.ok(state.blocked.includes('绘画'));
    assert.ok(state.interests.includes('摄影'));
    assert.ok(state.interests.includes('散步'));
    assert.doesNotMatch(JSON.stringify(state), /音乐|阅读/);
    assert.equal(original.evidence.水族, undefined, '联想不能写成用户的兴趣证据');
    const local = view(g, true);
    assert.deepEqual(local.interests, ['音乐']);
    for (const name of ['diary', 'dreams', 'wishes']) assert.deepEqual(local[name] ?? [], []);
    assert.doesNotMatch(JSON.stringify(local), /纸灯|摄影|散步|早安招呼|星空|美食|阅读|水族|旧成长记录/);
    assert.equal(g.snapshot(paused, now).enabled, false);
    assert.deepEqual(g.snapshot(paused, now).interests, ['阅读']);
    f.checkUnchanged();
    f.intact();
    if (!pass) g = f.open();
  }
});

test('暂停、重开、撤销和清空只影响选中档案，重启不会复活旧 JSON', t => {
  const f = fixture(t);
  let g = f.growth;
  const other = g.snapshot(group, now), off = g.snapshot(paused, now);
  const check = () => {
    assert.deepEqual(g.snapshot(group, now), other);
    assert.deepEqual(g.snapshot(paused, now), off);
    f.intact();
  };
  g.command(dm, '暂停', '', now);
  f.checkArchive();
  g.observe(dm, owner, '下次一起画画', now + 1);
  g = f.open();
  assert.equal(g.snapshot(dm, now).enabled, false);
  assert.equal(g.snapshot(dm, now).count, 5);
  assertJournal(view(g));
  check();
  g.command(dm, '开启', '', now);
  assert.equal(g.snapshot(dm, now).enabled, true);
  assertJournal(view(g));
  check();
  g.command(dm, '撤销', '摄影', now);
  g = f.open();
  assert.ok(!g.snapshot(dm, now).evidence.摄影);
  assert.ok(!view(g).interests.includes('摄影'));
  assertJournal(view(g));
  f.checkArchive();
  check();
  g.command(dm, '停用', '散步', now);
  g = f.open();
  assert.ok(view(g).blocked.includes('散步'));
  assert.ok(!g.snapshot(dm, now).evidence.散步);
  g.command(dm, '恢复', '散步', now);
  g = f.open();
  assert.ok(!view(g).blocked.includes('散步'));
  assert.ok(!view(g).interests.includes('散步'), '恢复后应重新积累，不能重新导入旧 JSON 证据');
  assertJournal(view(g));
  check();
  g.command(dm, '清空', '', now);
  assertJournal(view(g));
  g.command(dm, '清空', '确认', now);
  for (let pass = 0; pass < 2; pass++) {
    assertNoOwnerRecord(f, g);
    check();
    if (!pass) g = f.open();
  }
  g.command(dm, '开启', '', now);
  assert.deepEqual(view(g).diary, []);
  assert.deepEqual(view(g).wishes, []);
  assert.deepEqual(g.snapshot(dm, now).evidence, {});
  check();
});

for (const [sqlEnabled, jsonEnabled] of [[false, true], [true, false]]) {
  test('开关冲突时保留暂停状态及历史，显式开启才恢复 · SQL ' + sqlEnabled, t => {
    const f = fixture(t, { sqlEnabled, jsonEnabled });
    const g = f.growth;
    assert.equal(g.snapshot(dm, now).enabled, false);
    assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, nowMs: now }).active, false);
    assertJournal(view(g));
    g.command(dm, '开启', '', now);
    const resumed = f.open();
    assert.equal(resumed.snapshot(dm, now).enabled, true);
    assertJournal(view(resumed));
    f.intact();
  });
}

test('只有 SQLite 旧档时沿用原来的 QQ 会话键，不新建第二份档案', t => {
  const bare = 'private:' + owner;
  const f = fixture(t, { source: 'sqlite', oldScope: bare });
  const g = f.growth;
  assert.deepEqual(g.snapshot(dm, now).interests, ['摄影']);
  assert.deepEqual(view(g).diary, []);
  g.observe(dm, owner, '下次一起拍照', now);
  const next = f.open();
  assert.equal(next.snapshot(bare, now).count, 6);
  assert.deepEqual(view(next).wishes, ['摄影']);
  assert.equal(f.raw(dm), undefined);
  assert.ok(f.raw(bare));
  f.checkArchive();
  f.intact();
});

test('只有内置 JSON 旧档时仍能找回主人，完成心愿后不会从旧文件反复导入', t => {
  const f = fixture(t, { source: 'json', oldScope: 'private:' + owner });
  const g = f.growth;
  assertJournal(view(g));
  assert.deepEqual(g.snapshot(dm, now).interests, ['散步']);
  g.command(dm, '完成', '星空', now);
  const next = f.open();
  assert.deepEqual(view(next).wishes, []);
  assert.deepEqual(view(next).diary, [diary]);
  f.checkArchive();
  f.intact();
});

test('更换主人后旧档不可见、不能被新主人清空，换回后仍可读', t => {
  const f = fixture(t);
  const oldId = f.growth.getUiSnapshot({ nowMs: now }).profiles.find(p => !p.group).id;
  const other = f.open(friend);
  assert.equal(other.snapshot(dm, now), null);
  assert.equal(other.onBeforeWake({ sessionKey: dm, isOwnerSession: true, nowMs: now }).active, false);
  assert.doesNotMatch(JSON.stringify(other.getUiSnapshot({ id: oldId, nowMs: now })), /纸灯|星空|旧成长记录/);
  other.command(dm, '清空', '确认', now);
  const restored = f.open();
  assertJournal(view(restored));
  assert.deepEqual(restored.snapshot(dm, now).evidence.摄影, [earlier, yesterday]);
  f.intact();
});

for (const [damage, label] of [['json', '旧 JSON 截断'], ['alias', 'QQ 私聊短键与显式键冲突']]) {
  test(label + '时保留原件，拒绝覆盖，其他群继续积累', t => {
    const f = fixture(t, { damage });
    const g = f.growth;
    assert.equal(g.snapshot(dm, now), null);
    assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, nowMs: now }).active, false);
    g.command(dm, '开启', '', now);
    g.observe(dm, owner, '下次一起画画', now);
    g.command(dm, '清空', '确认', now);
    f.checkUnchanged();
    f.intact();
    g.observe(group, friend, '继续听音乐', now);
    const next = f.open();
    assert.equal(next.snapshot(dm, now), null);
    assert.equal(next.snapshot(group, now).count, 4);
    assert.deepEqual(view(next, true).interests, ['音乐']);
    f.checkUnchanged();
    f.intact();
  });
}

test('群内不存人名、原话和私聊心愿，清空本群不会清空主人或别群', t => {
  const f = fixture(t);
  const g = f.growth;
  const before = g.snapshot(dm, now), other = g.snapshot(paused, now);
  g.observe(group, friend, '下次一起听音乐，带上蓝色长笛', now);
  assert.equal(g.snapshot(group, now).count, 4);
  assert.doesNotMatch(f.raw(group), /蓝色长笛|"81002"|纸灯|星空/);
  const local = view(g, true);
  for (const k of ['diary', 'dreams', 'wishes']) assert.deepEqual(local[k] ?? [], []);
  for (const action of ['日记', '心愿', '梦境']) assert.doesNotMatch(g.command(group, action, '', now), /纸灯|星空/);
  g.command(group, '清空', '确认', now);
  const next = f.open();
  assert.equal(next.snapshot(group, now), null);
  assert.deepEqual(next.snapshot(paused, now), other);
  assert.deepEqual(next.snapshot(dm, now), before);
  assertJournal(view(next));
  f.intact();
});

test('新安装不默认建档，主人和群分别授权，非主人私聊不能开启', t => {
  const f = fixture(t, { source: 'none' });
  const g = f.growth, other = 'qq:private:' + friend;
  g.command(other, '开启', '', now);
  g.command(group, '开启', '', now);
  for (const scope of [dm, other, group]) {
    g.observe(scope, scope === dm ? owner : friend, '今天拍照', now);
    assert.equal(g.onBeforeWake({ sessionKey: scope, isOwnerSession: true, nowMs: now }).active, false);
    assert.equal(g.snapshot(scope, now), null);
    assert.equal(f.raw(scope), undefined);
  }
  assertNoOwnerRecord(f, g);
  assert.equal(g.getUiSnapshot({ nowMs: now }).activeCount, 0);
  g.command(group, '本群开启', '', now);
  assert.equal(g.snapshot(group, now).enabled, true);
  assert.equal(g.snapshot(dm, now), null);
  g.command(dm, '开启', '', now);
  assert.equal(g.snapshot(dm, now).enabled, true);
  assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: false, nowMs: now }).active, false);
  g.command(group, '清空', '确认', now);
  const next = f.open();
  assert.equal(next.snapshot(group, now), null);
  assert.equal(next.snapshot(dm, now).enabled, true);
  f.intact();
});

for (const [source, noJsonSession] of [['both', false], ['json', false], ['both', true]]) {
  test('4.9.10 的明确总暂停只约束初次私聊迁移与原档恢复 · ' + source + (noJsonSession ? ' 无旧会话' : ''), t => {
    const f = fixture(t, { masterEnabled: false, source, noJsonSession });
    const g = f.growth, before = g.snapshot(dm, now);
    assert.equal(before.enabled, false);
    if (source === 'both') assert.equal(g.snapshot(group, now).enabled, true);
    if (!noJsonSession) assertJournal(view(g));
    g.observe(dm, owner, '今天听音乐', now);
    assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, nowMs: now }).active, false);
    assert.deepEqual(g.snapshot(dm, now), before);
    f.checkUnchanged();
    g.command(dm, '开启', '', now);
    f.checkArchive();
    const resumed = f.open();
    assert.equal(resumed.snapshot(dm, now).enabled, true, '原文件中的总暂停不能覆盖后来明确开启的单档');
    const rev = f.archive.inspect(dm);
    const { savedRevision } = f.archive.restore(dm, { expectedCurrent: rev.current, expectedRevision: rev.latestRevision });
    assert.deepEqual(f.open().snapshot(dm, now), before);
    f.archive.restore(dm, { revision: savedRevision, expectedCurrent: rev.original, expectedRevision: savedRevision });
    assert.equal(f.open().snapshot(dm, now).enabled, true);
    f.intact();
  });
}

test('4.9.10 旧总开关格式不明时不猜测开启，也不修改原件或阻断独立群档', t => {
  const f = fixture(t, { masterEnabled: 'false', noJsonSession: true });
  assert.equal(f.growth.snapshot(dm, now), null);
  assert.equal(f.growth.snapshot(group, now).enabled, true);
  f.growth.observe(dm, owner, '今天听音乐', now);
  assert.match(f.growth.command(dm, '开启', '', now), /保留原档/);
  f.checkUnchanged();
  f.intact();
});

test('4.9.10 默认总开关不能自动建档或重新开启原先暂停的私聊', t => {
  const empty = fixture(t, { source: 'json', masterEnabled: true, noJsonSession: true });
  const g = empty.growth;
  g.observe(dm, owner, '今天听音乐', now);
  assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, nowMs: now }).active, false);
  assertNoOwnerRecord(empty, g);
  empty.intact();
  const off = fixture(t, { masterEnabled: true, sqlEnabled: false });
  assert.equal(off.growth.snapshot(dm, now).enabled, false);
  off.checkUnchanged();
  off.intact();
});

test('一条真实入站记录只累计一次，多次唤醒和重启均不再计数或重复建愿望', t => {
  const f = fixture(t);
  const g = f.growth, text = '下次一起去拍照';
  f.engine.recordEvent({ scope: dm, userId: owner, text, ts: now, habitEvidence: true });
  const heartSnapshot = g.snapshot(dm, now, now);
  assert.equal(heartSnapshot.count, 6);
  for (let i = 0; i < 3; i++) {
    const res = g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, unreadCount: 1,
      recentUserText: text, heartSnapshot, nowMs: now + i });
    assert.equal(res.active, true);
    assert.equal(typeof res.extraPrompt, 'string');
    assert.equal(g.snapshot(dm, now).count, 6);
    assert.equal(view(g).count, 6);
  }
  const next = f.open();
  assert.equal(next.snapshot(dm, now).count, 6);
  assert.equal(view(next).count, 6);
  assert.deepEqual(view(next).wishes.slice().sort(), ['星空', '摄影'].sort());
  assert.equal(next.snapshot(group, now).count, 3);
});
