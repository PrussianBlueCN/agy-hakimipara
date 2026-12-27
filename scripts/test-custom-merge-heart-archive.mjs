import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHeartArchive } from '../src/memory/heart-archive.js';
import { fresh } from '../src/memory/hakimi-heart-engine.mjs';

const qq = 'qq:private:54321', bare = 'private:54321', wx = 'wechat:private:54321';
const group = 'qq:group:54321', peer = 'qq:private:54322';
const hash = key => createHash('sha256').update(key).digest('hex').slice(0, 24);
const invalid = { code: 'HEART_ARCHIVE_INVALID' }, conflict = { code: 'HEART_ARCHIVE_CONFLICT' };
const growth = tag => JSON.stringify({ enabled: false, evidence: {}, history: [], blocked: [], custom: tag }, null, 2);
const session = tag => ({ ...fresh(Date.UTC(2026, 10, 20)), diary: [{ date: '2026-11-19', note: tag }], wishes: ['摄影'], extra: tag });

function setup(t) {
  const data = mkdtempSync(path.join(tmpdir(), 'hk-heart-archive-'));
  const stateDir = path.join(data, 'state');
  mkdirSync(stateDir);
  const builtin = path.join(stateDir, 'hakimi-heart.json');
  const file = path.join(stateDir, 'memory.db');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(data, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE personality_growth(scope TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE memory_facts(scope TEXT PRIMARY KEY, body TEXT);
    INSERT INTO memory_facts VALUES('private:54321','ordinary-memory');`);
  const set = (scope, raw) => db.prepare('INSERT OR REPLACE INTO personality_growth VALUES(?,?)').run(scope, raw);
  const get = scope => db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(scope)?.state ?? null;
  const clear = scope => db.prepare('DELETE FROM personality_growth WHERE scope=?').run(scope);
  const put = (target, contents) => {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof contents === 'string' ? contents : JSON.stringify(contents));
  };
  const logs = [];
  const create = () => createHeartArchive({ db, stateDir, log: msg => logs.push(msg) });
  return { data, stateDir, builtin, file, db, set, get, clear, put, logs, create, archive: create() };
}

test('只预览匹配的主人档案，首次事务原样备份，重启和清空后不从 QQ 别名重新导入', t => {
  const { put, get, set, clear, db, builtin, archive, create } = setup(t);
  const old = session('旧主人心愿');
  const config = { dreams: false, dndStartHour: 21, dndEndHour: 8, share: true, proactiveMuted: true, surprise: true };
  put(builtin, '\uFEFF' + JSON.stringify({ config, sessions: {
    [hash(bare)]: old, [hash(peer)]: session('peer-only'), [hash(wx)]: session('wx-only'), [hash(group)]: session('group-only'),
  } }));
  const originalFile = readFileSync(builtin);
  const original = growth('原始缩进\n和扩展') + '\n';
  set(bare, original);
  set(wx, growth('wx-sql'));
  set(group, growth('group-sql'));
  const allowed = { dreams: false, dndStartHour: 21, dndEndHour: 8, share: false, proactiveMuted: true };
  assert.deepEqual(archive.getLegacyConfig(), allowed);
  archive.getLegacyConfig().share = true;
  assert.equal(archive.getLegacyConfig().share, false);
  assert.deepEqual(archive.readLegacy(qq), { session: old, config: allowed });
  assert.equal(archive.readLegacy(wx).session.extra, 'wx-only');
  assert.equal(archive.readLegacy(group), null);
  assert.equal(archive.readLegacy('qq:private:99999'), null);
  assert.equal(archive.inspect(qq), null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='heart_upgrade_archive'").get().n, 0);
  assert.equal(archive.withWrite(bare, () => { set(bare, growth('新档')); return 123; }), 123);
  const first = archive.inspect(qq);
  assert.equal(first.scope, bare);
  assert.equal(first.original, original);
  assert.equal(first.current, growth('新档'));
  assert.equal(first.latestRevision, 0);
  assert.deepEqual(first.legacy.session, old);
  assert.doesNotMatch(JSON.stringify(first), /peer-only|wx-only|group-only/);
  assert.equal(create().readLegacy(qq), null);
  create().withWrite(bare, () => clear(bare));
  assert.equal(create().readLegacy(bare), null);
  assert.equal(create().readLegacy(qq), null);
  assert.equal(create().inspect(qq).latestRevision, 0);
  assert.equal(get(bare), null);
  assert.equal(get(group), growth('group-sql'));
  assert.equal(get(wx), growth('wx-sql'));
  assert.deepEqual(readFileSync(builtin), originalFile);
});

for (const location of ['extensions', 'mods', 'state/extensions', 'state/mods']) {
  test('旧 MOD 原始映射只读兼容 ' + location, t => {
    const { data, archive, set, put } = setup(t);
    const modFile = path.join(data, location, 'hakimi-heart', '.hakimi-cache', 'heart-v1.json');
    const hybrid = { ...session('已联动'), hybrid: true, mood: null };
    put(modFile, { [hash(qq)]: hybrid });
    const bytes = readFileSync(modFile);
    assert.equal(archive.readLegacy(wx), null);
    assert.equal(archive.readLegacy(peer), null);
    assert.deepEqual(archive.readLegacy(bare), { session: hybrid, config: {} });
    archive.withWrite(qq, () => set(qq, growth('合并')));
    assert.equal(archive.inspect(qq).original, null);
    assert.deepEqual(archive.inspect(qq).legacy.session, hybrid);
    assert.deepEqual(readFileSync(modFile), bytes);
  });
}

test('别名、异源、重名 JSON 字段冲突与读写之间的变更一律中止，不串聊天', t => {
  const { data, builtin, put, get, set, archive } = setup(t);
  const old = session('one'), other = session('two');
  set(qq, growth('untouched'));
  put(builtin, { sessions: { [hash(qq)]: old, [hash(bare)]: other } });
  assert.throws(() => archive.readLegacy(qq), conflict);
  assert.throws(() => archive.withWrite(qq, () => assert.fail('must stop')), conflict);
  put(builtin, '{"sessions":{"' + hash(qq) + '":{},"' + hash(qq) + '":' + JSON.stringify(old) + '}}');
  assert.throws(() => archive.readLegacy(qq), conflict);
  put(builtin, { sessions: { [hash(qq)]: { ...old, sessionKey: wx } } });
  assert.throws(() => archive.readLegacy(qq), conflict);
  put(builtin, { sessions: { [hash(qq)]: old, [hash(bare)]: old } });
  const mod = path.join(data, 'extensions/hakimi-heart/.hakimi-cache/heart-v1.json');
  put(mod, { [hash(qq)]: other });
  assert.throws(() => archive.readLegacy(bare), conflict);
  put(mod, { [hash(qq)]: old });
  assert.deepEqual(archive.readLegacy(bare).session, old);
  put(builtin, { sessions: {} });
  put(mod, { [hash(qq)]: other });
  assert.throws(() => archive.withWrite(qq, () => assert.fail('stale preview')), conflict);
  assert.equal(archive.inspect(qq), null);
  set(bare, growth('also untouched'));
  assert.throws(() => archive.withWrite(qq, () => assert.fail('two rows')), conflict);
  assert.equal(get(qq), growth('untouched'));
  assert.equal(get(bare), growth('also untouched'));
});

test('损坏外档保护主人原件，不阻塞健康群人格及普通记忆，不在日志中泄露内容', t => {
  const { db, builtin, put, get, set, archive, logs } = setup(t);
  set(qq, growth('safe'));
  for (const bad of ['{"SECRET', '', 42, {}, { sessions: { [hash(qq)]: { enabled: true } } }]) {
    put(builtin, bad);
    const bytes = readFileSync(builtin);
    assert.throws(() => archive.readLegacy(qq), invalid);
    assert.throws(() => archive.withWrite(qq, () => assert.fail('no overwrite')), invalid);
    assert.deepEqual(readFileSync(builtin), bytes);
  }
  put(builtin, '{"SECRET');
  assert.deepEqual(archive.getLegacyConfig(), {});
  assert.ok(logs.length);
  assert.doesNotMatch(logs.join(''), /SECRET|54321/);
  assert.equal(get(qq), growth('safe'));
  archive.withWrite(group, () => set(group, growth('ok')));
  assert.equal(archive.inspect(group).legacy, null);
  assert.equal(db.prepare('SELECT body FROM memory_facts').get().body, 'ordinary-memory');
  set(group, '{invalid');
  assert.throws(() => archive.withWrite(group, () => assert.fail('corrupt SQL')), invalid);
  assert.equal(get(group), '{invalid');
  assert.throws(() => archive.withWrite('qq:private:54321:other', () => assert.fail('bad key')), invalid);
});

test('回调失败或外层事务撤销时，升级标记、当前档和历史一并回滚', t => {
  const { db, stateDir, set, get, put, builtin, archive } = setup(t);
  set(qq, growth('prior'));
  put(builtin, { sessions: { [hash(qq)]: session('original') } });
  assert.throws(() => archive.withWrite(qq, async () => set(qq, growth('async'))), invalid);
  assert.equal(get(qq), growth('prior'));
  assert.throws(() => archive.withWrite(qq, () => { set(qq, growth('bad')); throw Error('abort'); }), /abort/);
  assert.equal(archive.inspect(qq), null);
  assert.equal(get(qq), growth('prior'));
  const cached = createHeartArchive({ db: { prepareCached: sql => db.prepare(sql), exec: sql => db.exec(sql) }, stateDir });
  db.exec('BEGIN IMMEDIATE');
  cached.withWrite(qq, () => set(qq, growth('pending')));
  assert.equal(cached.readLegacy(qq), null);
  db.exec('ROLLBACK');
  assert.equal(cached.inspect(qq), null);
  assert.equal(cached.readLegacy(qq).session.extra, 'original');
  assert.equal(get(qq), growth('prior'));
});

test('SQLite 旧字段重名或恢复过程中插入失败时不触碰原档案', t => {
  const { db, archive, set, get } = setup(t);
  const repeated = '{"enabled":true,"enabled":false}';
  set(qq, repeated);
  assert.throws(() => archive.withWrite(qq, () => assert.fail('不应覆盖冲突档案')), conflict);
  assert.equal(get(qq), repeated);
  assert.equal(archive.inspect(qq), null);
  set(qq, growth('before'));
  archive.withWrite(qq, () => set(qq, growth('after')));
  db.exec("CREATE TRIGGER fail_restore BEFORE INSERT ON personality_growth BEGIN SELECT RAISE(ABORT, 'fail restore'); END");
  assert.throws(() => archive.restore(qq, { expectedCurrent: growth('after') }), /fail restore/);
  assert.equal(archive.inspect(qq).latestRevision, 0);
  assert.equal(get(qq), growth('after'));
});

test('离线按原始 SQLite 文本核对后恢复，仅回退所选聊天，并可撤销恢复', t => {
  const { db, file, set, clear, get, archive } = setup(t);
  const original = growth('raw') + '\n';
  set(bare, original);
  set(wx, growth('wx-untouched'));
  archive.withWrite(bare, () => set(bare, growth('after')));
  const offline = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(createHeartArchive({ db: offline }).inspect(qq).original, original);
  } finally {
    offline.close();
  }
  const view = createHeartArchive({ db });
  const stale = view.inspect(qq);
  archive.withWrite(bare, () => clear(bare));
  archive.withWrite(qq, () => set(qq, growth('newest')));
  assert.throws(() => view.restore(qq), conflict);
  assert.throws(() => view.restore(qq, { expectedCurrent: stale.current }), conflict);
  assert.equal(view.inspect(qq).latestRevision, 0);
  const { current, latestRevision } = view.inspect(qq);
  const result = view.restore(qq, { expectedCurrent: current, expectedRevision: latestRevision });
  assert.deepEqual(result, { restoredRevision: 0, savedRevision: 1 });
  assert.equal(get(qq), null);
  assert.equal(get(bare), original);
  assert.equal(view.inspect(bare, 1).original, growth('newest'));
  assert.throws(() => view.restore(qq, { expectedCurrent: original, expectedRevision: 0 }), conflict);
  view.restore(bare, { expectedCurrent: original, revision: result.savedRevision });
  assert.equal(get(qq), growth('newest'));
  assert.equal(get(bare), null);
  assert.equal(get(wx), growth('wx-untouched'));
  assert.equal(db.prepare('SELECT body FROM memory_facts').get().body, 'ordinary-memory');
});

test('原来只有 JSON 的档案须显式恢复，重启读已存副本，下一次成功写入或清空就结束恢复', t => {
  const { db, create, builtin, set, get, put, clear, archive } = setup(t);
  const old = session('唯一旧档');
  put(builtin, { sessions: { [hash(bare)]: old } });
  archive.withWrite(qq, () => set(qq, growth('first')));
  put(builtin, '{no longer readable');
  archive.withWrite(qq, () => clear(qq));
  assert.equal(create().readLegacy(bare), null);
  const offline = createHeartArchive({ db });
  offline.restore(bare, { expectedCurrent: null });
  assert.equal(get(qq), null);
  assert.deepEqual(create().readLegacy(qq).session, old);
  assert.throws(() => archive.withWrite(bare, () => { throw Error('rollback'); }), /rollback/);
  assert.deepEqual(create().readLegacy(qq).session, old);
  archive.withWrite(bare, () => clear(bare));
  assert.equal(create().readLegacy(qq), null);
  assert.equal(create().inspect(qq).latestRevision, 1);
  assert.equal(readFileSync(builtin, 'utf8'), '{no longer readable');
});

test('主动级联删除移除所有可恢复版本，保留防重导标记，不改旧文件或其他平台', t => {
  const { db, create, set, clear, put, archive, builtin } = setup(t);
  put(builtin, { sessions: { [hash(bare)]: session('old-private'), [hash(wx)]: session('wx-private') } });
  const bytes = readFileSync(builtin);
  archive.withWrite(wx, () => set(wx, growth('wx')));
  archive.withWrite(qq, () => set(qq, growth('private')));
  archive.restore(qq, { expectedCurrent: growth('private') });
  assert.equal(archive.readLegacy(qq).session.extra, 'old-private');
  db.exec('BEGIN IMMEDIATE');
  archive.purge(bare);
  db.exec('ROLLBACK');
  assert.equal(archive.inspect(qq).latestRevision, 1);
  db.exec('BEGIN IMMEDIATE');
  archive.purge(bare);
  clear(qq);
  db.exec('COMMIT');
  assert.equal(create().inspect(qq), null);
  assert.equal(create().inspect(bare, 1), null);
  assert.equal(create().readLegacy(qq), null);
  assert.throws(() => create().restore(qq, { expectedCurrent: null }), invalid);
  assert.equal(create().inspect(wx).legacy.session.extra, 'wx-private');
  assert.deepEqual(readFileSync(builtin), bytes);
  const freshArchive = setup(t);
  freshArchive.put(freshArchive.builtin, { sessions: { [hash(qq)]: session('pre-upgrade') } });
  freshArchive.archive.purge(qq);
  freshArchive.archive.withWrite(bare, () => freshArchive.set(bare, growth('start over')));
  assert.equal(freshArchive.create().readLegacy(qq), null);
  assert.equal(freshArchive.create().inspect(bare), null);
});
