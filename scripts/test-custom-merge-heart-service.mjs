import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createHeartArchive } from '../src/memory/heart-archive.js';
import { createGrowthStore } from '../src/memory/growth-store.js';
import { REQUIRED_RUNTIME_FILES } from '../src/install-manifest.js';

const id = '10980', dm = 'qq:private:' + id, group = 'qq:group:' + id, wechat = 'wechat:private:' + id;
const now = Date.UTC(2026, 4, 10, 8);
function fixture(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-heart-service-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => id, getOwnerWechatId: () => id, ...options });
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  const archive = createHeartArchive({ db, stateDir });
  const raw = scope => db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(scope)?.state;
  t.after(() => {
    db.close();
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { mem, db, archive, raw, g: mem.growth };
}

test('运行清单同时包含统一引擎、存储、备份与恢复工具', () => {
  const files = new Set(REQUIRED_RUNTIME_FILES.map(p => p.join('/')));
  for (const name of ['unified-heart', 'heart-archive', 'growth-store', 'personality-growth', 'heart-persona']) {
    assert.ok(files.has('src/memory/' + name + '.js'), name);
  }
  assert.ok(files.has('scripts/heart-profile-backup.mjs'));
});

test('禁用分享，只有本人能访问，改免打扰不会创建或开启任何档案', t => {
  const { mem, raw, g } = fixture(t);
  assert.equal(g.updateConfig({ share: true }).share, false);
  assert.match(g.command(dm, '开启主动'), /尚未启用/);
  assert.match(g.command(dm, '免打扰', '22-6'), /22:00/);
  assert.match(g.command(dm, '免打扰', '25-9'), /用法/);
  g.command(group, '免打扰', '关');
  g.command('private:10981', '免打扰', '关');
  assert.match(g.command(dm, '免打扰'), /22:00 - 6:00/);
  assert.equal(raw(dm), undefined);
  g.command(dm, '开启', '', now);
  for (const userId of ['u' + id, '10981']) {
    mem.recordEvent({ scope: dm, userId, text: '今天想拍照', ts: now, habitEvidence: true });
  }
  assert.equal(g.snapshot(dm, now).count, 0);
  const before = raw(dm);
  assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: false, nowMs: now }).active, false);
  assert.equal(raw(dm), before);
  assert.equal(g.onBeforeWake({ sessionKey: dm, isOwnerSession: true, reason: 'proactiveCheck', nowMs: now }).extraPrompt, '');
  assert.equal(g.getUiSnapshot({ id: 'a'.repeat(24) }).ok, false);
});

test('多连接并发更新时旧视图不可覆盖新档案，含清空后的失效写入', t => {
  const { g, db, archive, raw } = fixture(t);
  g.command(dm, '开启', '', now);
  db.prepareCached = sql => db.prepare(sql);
  const store = createGrowthStore(db, { archive, owners: () => [dm] });
  const stale = store.read(dm, now);
  g.observe(dm, id, '一起拍照', now);
  const fresh = raw(dm);
  assert.throws(() => store.save(dm, stale), { code: 'HEART_ARCHIVE_CONFLICT' });
  assert.throws(() => store.remove(dm, stale), { code: 'HEART_ARCHIVE_CONFLICT' });
  assert.equal(raw(dm), fresh);
  const stale2 = store.read(dm, now);
  g.command(dm, '清空', '确认', now);
  assert.throws(() => store.save(dm, stale2), { code: 'HEART_ARCHIVE_CONFLICT' });
  assert.equal(raw(dm), undefined);
});

test('群成员或单独画像删除不清除成长，私聊级联仅清除本平台、本账号，异常全回滚', t => {
  const { mem, db, archive, raw, g } = fixture(t);
  for (const scope of [dm, group, wechat]) g.command(scope, scope === group ? '本群开启' : '开启', '', now);
  const rows = [dm, group, wechat].map(raw);
  const member = { userId: id, groupId: 'private' };
  const insert = db.prepare('INSERT OR IGNORE INTO member_profiles(group_id, user_id, summary) VALUES(?,?,?)');
  insert.run(id, id, '群');
  insert.run('private', id, '个人');
  mem.deleteProfile({ userId: id, groupId: id, cascade: true });
  mem.deleteProfile(member);
  assert.deepEqual([dm, group, wechat].map(raw), rows);
  insert.run('private', id, '个人');
  db.exec("CREATE TRIGGER stop_erase BEFORE DELETE ON personality_growth BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  assert.throws(() => mem.deleteProfile({ ...member, cascade: true }), /test rollback/);
  assert.deepEqual([dm, group, wechat].map(raw), rows);
  assert.ok(archive.inspect(dm));
  db.exec('DROP TRIGGER stop_erase');
  assert.equal(mem.deleteProfile({ ...member, cascade: true }), true);
  assert.equal(g.snapshot(dm, now), null);
  assert.equal(archive.inspect(dm), null);
  assert.equal(archive.inspect('private:' + id), null);
  assert.deepEqual([group, wechat].map(raw), rows.slice(1));
  assert.ok(archive.inspect(group) && archive.inspect(wechat));
});

test('短群号和尾号冲突的档案有可区分的标签，错误选择不影响其他档案', t => {
  const { g } = fixture(t);
  for (const scope of ['qq:group:5', 'qq:group:12345', 'qq:group:22345']) g.command(scope, '本群开启');
  const profiles = g.getUiSnapshot().profiles.filter(p => p.group);
  assert.equal(profiles.length, 3);
  assert.equal(new Set(profiles.map(p => p.label)).size, 3);
  assert.ok(profiles.every(p => !p.label.includes(':') && !p.label.includes('尾号')));
  assert.equal(g.performUiAction({ id: 'b'.repeat(24), action: '暂停' }).ok, false);
  assert.equal(g.getUiSnapshot().activeCount, 3);
});
