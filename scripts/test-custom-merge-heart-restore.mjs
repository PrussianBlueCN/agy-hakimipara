import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHeartArchive } from '../src/memory/heart-archive.js';
import { fresh } from '../src/memory/hakimi-heart-engine.mjs';

const cli = fileURLToPath(new URL('./heart-profile-backup.mjs', import.meta.url));
const scope = 'qq:private:31001', group = 'qq:group:32001';
const profile = count => JSON.stringify({
  enabled: true, linked: false, evidence: {}, history: [], blocked: [], count, note: '私密记录',
}, null, 2);

function run(args, success = true) {
  const result = spawnSync(process.execPath, ['--no-warnings', cli, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /私密记录|31001|32001|核对档案|心愿原文/);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  if (success) return JSON.parse(result.stdout);
  assert.equal(result.stdout, '');
}

function fixture(t, { legacy = false, empty = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-cli-'));
  const file = path.join(dir, '核对档案 #1.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  db.exec('CREATE TABLE personality_growth(scope TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const save = db.prepare('INSERT OR REPLACE INTO personality_growth VALUES(?,?)');
  const raw = key => db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(key)?.state ?? null;
  const jsonFile = path.join(dir, 'hakimi-heart.json');
  if (legacy) {
    const id = createHash('sha256').update(scope).digest('hex').slice(0, 24);
    const session = { ...fresh(Date.now()), wishes: ['心愿原文'] };
    fs.writeFileSync(jsonFile, JSON.stringify({ sessions: { [id]: session } }));
  }
  if (!empty) save.run(scope, profile(1));
  save.run(group, profile(1));
  const archive = createHeartArchive({ db, stateDir: dir });
  for (const key of [scope, group]) archive.withWrite(key, () => save.run(key, profile(2)));
  const args = ['--db', file, '--scope', scope];
  const inspect = (n = 0) => run([...args, '--revision', String(n)]);
  const restore = (n, hash = inspect(n).fingerprint, ok = true) =>
    run([...args, '--revision', String(n), '--restore', '--expect', hash, '--confirm-stopped'], ok);
  return { file, db, archive, raw, args, inspect, restore, jsonFile, save };
}

test('离线核对不输出原文、不建库、不写入、不接受模糊参数', t => {
  const { file, args, db, archive } = fixture(t);
  const before = db.prepare('PRAGMA data_version').get();
  const status = run(args);
  assert.equal(status.revision, 0);
  assert.equal(status.latestRevision, 0);
  assert.equal(status.hasOriginal && status.hasCurrent, true);
  assert.equal(status.hasLegacy || status.hasPendingLegacy, false);
  assert.match(status.fingerprint, /^[a-f0-9]{64}$/);
  const missing = file + '.missing';
  run(['--db', missing, '--scope', scope], false);
  assert.equal(fs.existsSync(missing), false);
  for (const extra of [
    ['--revision', '-1'], ['--revision', '7'], ['--scope', group], ['--restore'],
    ['--revision', '0', '--restore', '--expect', status.fingerprint],
    ['--restore', '--expect', status.fingerprint, '--confirm-stopped'],
    ['--revision', '0', '--restore', '--confirm-stopped'],
    ['--confirm-stopped'], ['--expect', status.fingerprint],
  ]) run([...args, ...extra], false);
  assert.deepEqual(db.prepare('PRAGMA data_version').get(), before);
  assert.equal(archive.inspect(scope).latestRevision, 0);
});

test('同一会话逐字恢复并支持反向恢复，旧指纹即使原文相同也失效', t => {
  const { args, inspect, restore, archive, raw } = fixture(t);
  const first = inspect();
  const wrong = run([...args.slice(0, 2), '--scope', group]);
  restore(0, wrong.fingerprint, false);
  assert.deepEqual(restore(0, first.fingerprint), { savedRevision: 1, restoredRevision: 0 });
  assert.equal(raw(scope), profile(1));
  assert.equal(archive.inspect(scope, 1).original, profile(2));
  restore(1, inspect(0).fingerprint, false);
  assert.deepEqual(restore(1), { savedRevision: 2, restoredRevision: 1 });
  assert.equal(raw(scope), profile(2));
  restore(0, first.fingerprint, false);
  assert.equal(archive.inspect(scope).latestRevision, 2);
  assert.equal(raw(group), profile(2));
  assert.equal(archive.inspect(group).latestRevision, 0);
});

test('WAL 库中，私聊旧键与显式键双向恢复，群档案只恢复本群', t => {
  const { db, args, restore, raw } = fixture(t);
  db.exec('PRAGMA journal_mode=WAL');
  const bare = scope.slice(3);
  db.prepare('UPDATE personality_growth SET scope=? WHERE scope=?').run(bare, scope);
  restore(0);
  assert.equal(raw(scope), profile(1));
  assert.equal(raw(bare), null);
  restore(1);
  assert.equal(raw(scope), null);
  assert.equal(raw(bare), profile(2));
  const groupArgs = [...args.slice(0, 2), '--scope', group, '--revision', '0'];
  const { fingerprint } = run(groupArgs);
  run([...groupArgs, '--restore', '--expect', fingerprint, '--confirm-stopped']);
  assert.equal(raw(group), profile(1));
  assert.equal(raw(bare), profile(2));
});

test('仅旧 JSON 有内容时仍可恢复、撤回及再次恢复；不碰后来变化的 JSON', t => {
  const { inspect, restore, raw, archive, jsonFile } = fixture(t, { empty: true, legacy: true });
  fs.writeFileSync(jsonFile, '旧文件换过了');
  const row = inspect();
  assert.equal(row.hasOriginal, false);
  assert.equal(row.hasLegacy, true);
  restore(0, row.fingerprint);
  assert.equal(raw(scope), null);
  assert.deepEqual(archive.readLegacy(scope).session.wishes, ['心愿原文']);
  assert.equal(inspect(1).hasPendingLegacy, true);
  restore(1);
  assert.equal(raw(scope), profile(2));
  assert.equal(archive.readLegacy(scope), null);
  restore(2);
  assert.equal(raw(scope), null);
  assert.deepEqual(archive.readLegacy(scope).session.wishes, ['心愿原文']);
  assert.equal(fs.readFileSync(jsonFile, 'utf8'), '旧文件换过了');
});

test('原档为空也能撤回恢复，包括无旧 JSON 的档案', t => {
  const { restore, raw } = fixture(t, { empty: true });
  restore(0);
  assert.equal(raw(scope), null);
  restore(1);
  assert.equal(raw(scope), profile(2));
});

test('旧 JSON 的日期损坏但仍可解析时阻止恢复，不改当前档案', t => {
  const { args, inspect, restore, raw, db, archive } = fixture(t, { legacy: true });
  const { fingerprint } = inspect();
  db.prepare("UPDATE heart_upgrade_archive SET legacy=json_set(legacy,'$.session.day','私密记录') WHERE identity=?").run(scope);
  run(args, false);
  restore(0, fingerprint, false);
  assert.equal(raw(scope), profile(2));
  assert.equal(archive.inspect(scope).latestRevision, 0);
});

test('现状已变化时拒绝旧检查结果，可从有效备份修复损坏行，不能反向写回损坏行', t => {
  const { args, inspect, restore, save, raw, archive } = fixture(t);
  const { fingerprint } = inspect();
  const bad = '{"note":"私密记录"';
  save.run(scope, bad);
  restore(0, fingerprint, false);
  assert.equal(raw(scope), bad);
  restore(0);
  assert.equal(raw(scope), profile(1));
  assert.equal(archive.inspect(scope, 1).original, bad);
  run([...args, '--revision', '1'], false);
  assert.equal(archive.inspect(scope).latestRevision, 1);
});

test('数据库正被写入或提交前校验不符则整笔回滚，不产生伪成功版本', t => {
  const { db, inspect, restore, raw, archive } = fixture(t);
  const { fingerprint } = inspect();
  db.exec('BEGIN IMMEDIATE');
  try { restore(0, fingerprint, false); }
  finally { db.exec('ROLLBACK'); }
  db.exec(`CREATE TRIGGER test_fault AFTER INSERT ON personality_growth BEGIN
    UPDATE personality_growth SET state='{}' WHERE scope=NEW.scope;
  END`);
  restore(0, fingerprint, false);
  assert.equal(raw(scope), profile(2));
  assert.equal(archive.inspect(scope).latestRevision, 0);
});
