import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { PENDING_CLAIM_TTL_MS } from '../src/memory/pending-claims.js';

const scope = 'qq:group:42001', uid = '11001', other = '11002';
const who = { scope, ownerUid: uid, factKey: 'drink' };
const tea = '平常只喝烘焙乌龙茶';
const coffee = '现在只喝冰美式咖啡';
const rumor = { ...who, content: coffee, source: 'agent', quote: '听说他改喝冰美式了，转述内容不应入库' };
const held = { ok: false, pending: true, reason: 'pending_verification' };

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-pending-claims-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  const db = new DatabaseSync(memory.dbPath);
  t.after(() => {
    db.close();
    memory.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const rows = () => db.prepare('SELECT * FROM memory_pending_claims ORDER BY id').all();
  const facts = () => db.prepare('SELECT * FROM memory_facts ORDER BY id').all();
  return { stateDir, memory, db, rows, facts };
}

test('暂存优先于相似合并、同键覆盖和普通冲突，不进入检索、摘要或来源引语', t => {
  const { db, memory, rows, facts } = fixture(t);
  assert.ok(memory.addFact({ ...who, content: tea }).ok);
  const original = facts();
  for (const source of ['agent', 'sleep_llm', 'member_llm', 'member_rule', 'auto_supersede']) {
    assert.deepEqual(memory.addFact({ ...rumor, source, autoSupersede: true }), held);
  }
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].content, coffee);
  assert.doesNotMatch(JSON.stringify(rows()), /转述内容/);
  assert.deepEqual(memory.addFact({ ...rumor, content: tea, importance: 5 }), held);
  assert.deepEqual(facts(), original);
  assert.equal(memory.listConflicts().length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_facts_fts').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_embeddings').get().n, 0);
  assert.doesNotMatch(JSON.stringify(memory.recall({ scope, query: '冰美式咖啡', ownerUid: uid, includeNoInject: true })), /咖啡|转述内容/);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM memory_audits').all()), /咖啡|转述内容/);
});

test('无键推测、直接转述均单独待核实，拒绝把玩笑列为待确认，手工录入不受自动规则限制', t => {
  const { memory, rows, facts } = fixture(t);
  assert.deepEqual(memory.addFact({ ...who, factKey: '', source: 'agent', content: '听说他改喝冰美式了' }), held);
  assert.deepEqual(memory.addFact({ ...who, source: 'member_llm', content: coffee, isDirectSelfReport: false }), held);
  assert.equal(memory.addFact({ ...who, content: '改喝柠檬茶了，开玩笑的', source: 'agent' }).ok, false);
  assert.equal(rows().length, 2);
  assert.equal(facts().length, 0);
  assert.ok(memory.addFact({ ...who, factKey: 'manual', content: '据说下周有春季展会', autoSupersede: true }).ok);
  assert.equal(facts().length, 1);
});

test('只有本人明确澄清或手工更新可取代旧记录，不能把自动再归纳当作证据', t => {
  const { memory, rows, facts } = fixture(t);
  const original = memory.addFact({ ...who, content: tea });
  assert.deepEqual(memory.addFact(rumor), held);
  assert.deepEqual(memory.addFact({ ...who, content: coffee, source: 'sleep_llm' }), held);
  assert.deepEqual(memory.addFact({ ...who, content: coffee, factKey: '', source: 'member_llm' }), held);
  assert.equal(facts()[0].archived, 0);
  const confirmed = memory.addFact({ ...who, content: coffee, source: 'member_llm', isDirectSelfReport: true });
  assert.ok(confirmed.ok);
  assert.deepEqual(confirmed.supersededIds, [original.id]);
  assert.equal(rows().length, 0);
  assert.deepEqual(memory.addFact({ ...rumor, content: tea }), held);
  assert.ok(memory.addFact({ ...who, content: coffee, source: 'member_llm', isDirectSelfReport: true }).merged);
  assert.equal(rows().length, 0);
  assert.deepEqual(memory.addFact({ ...rumor, content: tea }), held);
  assert.ok(memory.updateFact({ id: confirmed.id, content: '早餐习惯喝热牛奶' }).ok);
  assert.equal(rows().length, 0);
});

test('同人同作用域内去重，私聊、群、账号、平台和属性相互隔离', t => {
  const { memory, rows } = fixture(t);
  const peer = { ...rumor, ownerUid: other };
  for (const input of [
    rumor, { ...rumor, scope: 'group:42001' }, peer, { ...rumor, scope: 'group:42002' },
    { ...rumor, scope: 'wechat:group:42001' }, { ...rumor, scope: 'private:' + uid, ownerUid: '' },
    { ...rumor, factKey: 'fruit', content: '听说喜欢青苹果' },
  ]) assert.deepEqual(memory.addFact(input), held);
  assert.equal(rows().length, 6);
  assert.equal(rows().find(r => r.scope === 'qq:private:' + uid).visibility, 'dm');
  assert.ok(memory.addFact({ ...who, content: tea, scope: 'group:42001' }).ok);
  assert.equal(rows().length, 5);
  assert.ok(rows().some(r => r.scope === scope && r.owner_uid === other));
  assert.ok(rows().some(r => r.scope === scope && r.fact_key === 'fruit'));
});

test('无键候选仅对同人同范围且剔除推测词后完全相同的内容匹配，否定和相似表述保留区分', t => {
  const { memory, rows } = fixture(t);
  const nowMs = Date.now();
  const entry = { scope, ownerUid: uid, content: coffee, nowMs, source: 'agent' };
  assert.deepEqual(memory.addFact({ ...entry, content: '听说' + coffee }), held);
  assert.deepEqual(memory.addFact({ ...entry, content: '可能' + coffee }), held);
  assert.equal(rows().length, 1);
  assert.ok(memory.hasPendingClaim({ ...entry, scope: 'group:42001' }));
  assert.deepEqual(memory.addFact(entry), held);
  for (const diff of [
    { content: '现在不喝冰美式咖啡' }, { content: coffee + '和乌龙茶' }, { ownerUid: other }, { scope: 'wechat:group:42001' },
    { scope: 'private:' + uid }, { nowMs: nowMs + PENDING_CLAIM_TTL_MS },
  ]) assert.equal(memory.hasPendingClaim({ ...entry, ...diff }), false);
  assert.ok(memory.addFact({ ...entry, isDirectSelfReport: true }).ok);
  assert.equal(rows().length, 0);
});

test('本人逐字重申原事实时复用原键清理候选，不从相似句或普通模型推断属性', t => {
  const { memory, rows } = fixture(t);
  memory.addFact({ ...who, content: tea });
  assert.deepEqual(memory.addFact(rumor), held);
  const restate = { scope, ownerUid: uid, content: tea, source: 'agent' };
  assert.equal(memory.addFact(restate).merged, true);
  assert.equal(rows().length, 1);
  assert.equal(memory.addFact({ ...restate, isDirectSelfReport: true }).merged, true);
  assert.equal(rows().length, 0);
});

test('无有效主体、禁止注入或不属于本人的私聊不创建任何记录', t => {
  const { memory, rows, facts } = fixture(t);
  for (const change of [
    { noInject: true }, { scope: 'global' }, { ownerUid: '' }, { ownerUid: '昵称11001' }, { ownerUid: [uid] }, { visibility: 'dm' },
    { scope: 'private:' + other }, { scope: 'desktop:pet', ownerUid: other },
  ]) {
    const res = memory.addFact({ ...rumor, ...change });
    assert.equal(res.ok, false);
    assert.ok(!res.pending);
  }
  assert.equal(rows().length + facts().length, 0);
});

for (const action of ['archive', 'hidden', 'erase']) {
  test('归档、关闭注入或删除后不能再次带出同键待核实记录：' + action, t => {
    const { memory, rows } = fixture(t);
    const old = memory.addFact({ ...who, content: tea, scope: 'group:42001' });
    assert.deepEqual(memory.addFact(rumor), held);
    assert.deepEqual(memory.addFact({ ...rumor, ownerUid: other }), held);
    if (action === 'archive') assert.ok(memory.archiveFact(old.id));
    if (action === 'hidden') assert.ok(memory.updateFact({ id: old.id, noInject: true }).ok);
    if (action === 'erase') assert.ok(memory.deleteFact(old.id));
    assert.equal(memory.addFact(rumor).ok, false);
    assert.deepEqual(rows().map(r => r.owner_uid), [other]);
  });
}

test('级联删除同时清理无具体事实关联的候选并拦截旧批次，无关账号保留', t => {
  const { memory, rows } = fixture(t);
  const past = Date.now() - 10000;
  memory.upsertProfile({ groupId: '42001', userId: uid, nickname: '测试者' });
  for (const id of [uid, other]) assert.deepEqual(memory.addFact({ ...rumor, ownerUid: id, nowMs: past }), held);
  assert.ok(memory.deleteProfile({ groupId: '42001', userId: uid, cascade: true }));
  assert.equal(memory.addFact({ ...rumor, nowMs: past }).reason, 'explicitly_removed_fact');
  assert.deepEqual(rows().map(r => r.owner_uid), [other]);
});

test('旧数据库升级可重复，重启保留待核实内容，重复消息不延长三十天上限', t => {
  const { stateDir, memory, db, rows } = fixture(t);
  assert.ok(memory.addFact({ ...who, content: tea }).ok);
  memory.close();
  db.exec('DROP TABLE memory_pending_claims');
  const then = Date.now() - PENDING_CLAIM_TTL_MS - 10000;
  const upgraded = createSqliteMemoryEngine({ stateDir });
  try {
    assert.deepEqual(upgraded.addFact({ ...rumor, nowMs: then }), held);
    assert.deepEqual(upgraded.addFact({ ...rumor, nowMs: then + 5000 }), held);
  } finally { upgraded.close(); }
  const reopened = createSqliteMemoryEngine({ stateDir });
  try {
    assert.equal(rows()[0].created_at, then);
    assert.equal(rows()[0].updated_at, then + 5000);
    assert.equal(reopened.runMaintenance().ok, true);
    assert.equal(rows().length, 0);
    assert.equal(db.prepare('SELECT content FROM memory_facts').get().content, tea);
  } finally { reopened.close(); }
});
