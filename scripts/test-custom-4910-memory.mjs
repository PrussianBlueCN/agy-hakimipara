import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createRecallCoalescer } from '../src/memory/recall-coalescer.js';

const group = 'qq:group:62000', a = '61001', b = '61002';
const hour = 3600000;
function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-4910-recall-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => a });
  const writer = new DatabaseSync(memory.dbPath);
  t.after(() => {
    writer.close();
    memory.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { memory, writer };
}

test('冲突核实按会话和本人冷却，旧 QQ 键复用，丢弃与迟到的回执不消耗或缩短冷却', t => {
  const { memory } = setup(t);
  const now = Date.now();
  for (const [ownerUid, first, second] of [[a, '非常喜欢乌龙茶', '最爱喝冰咖啡'], [b, '偏爱芒果口味', '更爱吃水蜜桃']]) {
    const p = { ownerUid, scope: group, autoSupersede: false, factKey: 'taste', importance: 4 };
    assert.ok(memory.addFact({ ...p, content: first, nowMs: now - hour }).ok);
    assert.ok(memory.addFact({ ...p, content: second, nowMs: now }).conflictCreated);
  }
  const ask = (uid, patch = {}) => memory.buildPromptInjection({
    scope: group, speakerId: uid, roleBondSpeakerId: uid, precomputedFacts: [], nowMs: now, ...patch,
  });
  const delivery = {}, discard = {};
  const prior = ask(a, { delivery });
  assert.match(prior, /记忆核实提示/);
  assert.doesNotMatch(prior, /芒果|水蜜桃/);
  ask(a, { delivery: discard });
  discard.confirmMemory('丢弃');
  assert.match(ask(a, { nowMs: now + hour }), /记忆核实提示/);
  delivery.confirmMemory(prior);
  const other = ask(b, { nowMs: now + hour });
  assert.match(other, /记忆核实提示/);
  assert.doesNotMatch(other, /乌龙茶|冰咖啡/);
  for (const uid of [a, b]) {
    assert.doesNotMatch(ask(uid, { scope: 'group:62000', nowMs: now + 12 * hour }), /记忆核实提示/);
    assert.match(ask(uid, { nowMs: now + 13 * hour }), /记忆核实提示/);
  }
});

test('向量请求等待期间另一连接撤回同群事实，旧预热和后续召回都不可见', async t => {
  const { memory, writer } = setup(t);
  const p = { scope: group, ownerUid: a, query: '青瓷茶具' };
  const fact = memory.addFact({ scope: group, ownerUid: a, content: '我喜欢收藏青瓷茶具', importance: 4 });
  assert.ok(fact.ok);
  const initial = await memory.recallAsync(p);
  assert.ok(initial.some(f => f.id === fact.id));
  const deferred = Promise.withResolvers();
  const timing = {};
  const running = memory.recallAsync({ ...p, embedFn: () => deferred.promise, timing });
  // 首次查询与远端向量并行，等同步文本结果已取回再模拟另一连接撤销注入。
  await nextTurn();
  await nextTurn();
  await nextTurn();
  const rev = memory.getRecallRevision();
  writer.prepare('UPDATE memory_facts SET no_inject=1 WHERE id=?').run(fact.id);
  assert.notEqual(memory.getRecallRevision(), rev);
  deferred.resolve(null);
  assert.equal(timing.cached, false);
  assert.ok(!(await running).some(f => f.id === fact.id));
  assert.ok(!(await memory.recallAsync(p)).some(f => f.id === fact.id));
  const text = memory.buildPromptInjection({ ...p, speakerId: a, roleBondSpeakerId: a, precomputedFacts: initial });
  assert.doesNotMatch(text, /青瓷茶具/);
});

test('维护只清理过期传闻，不清理已确认事实和会话档案', t => {
  const { memory, writer } = setup(t);
  const old = Date.now() - 31 * 24 * hour;
  const fact = memory.addFact({ scope: group, ownerUid: b, content: '我喜欢吃小笼包' });
  const pending = memory.addFact({
    scope: group, ownerUid: a, content: '听说小林要去杭州旅行', source: 'agent', nowMs: old,
  });
  assert.equal(pending.pending, true);
  const count = () => writer.prepare('SELECT COUNT(*) AS n FROM memory_pending_claims').get().n;
  assert.equal(count(), 1);
  memory.growth.command(group, '本群开启');
  const before = memory.growth.snapshot(group);
  assert.ok(before.enabled);
  const rev = memory.getRecallRevision();
  assert.ok(memory.runMaintenance().integrityOk);
  assert.notEqual(memory.getRecallRevision(), rev);
  assert.equal(count(), 0);
  assert.deepEqual(memory.growth.snapshot(group), before);
  assert.equal(writer.prepare('SELECT content FROM memory_facts WHERE id=?').get(fact.id).content, '我喜欢吃小笼包');
});

test('在途任务作废后：旧完成不会写回缓存，也不会移除同键的新任务', async () => {
  const c = createRecallCoalescer();
  const key = c.buildKey(group, { q: '抹茶' });
  const older = Promise.withResolvers(), newer = Promise.withResolvers();
  const previous = c.run(key, () => older.promise, { scope: group });
  c.invalidateScope(group);
  const next = c.run(key, () => newer.promise, { scope: group });
  older.resolve(['已过期']);
  await previous;
  const follow = c.run(key, () => ['未复用'], { scope: group });
  newer.resolve(['有效']);
  assert.deepEqual(await next, ['有效']);
  assert.deepEqual(await follow, ['有效']);
  assert.deepEqual(await c.run(key, () => [], { scope: group }), ['有效']);
});
