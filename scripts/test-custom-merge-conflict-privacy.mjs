import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const now = Date.UTC(2026, 10, 17);
const uid = '88801';
const group = 'qq:group:12001';
const dm = `qq:private:${uid}`;
const before = '一直偏爱烘焙乌龙茶';
const after = '只喜欢冰美式咖啡';
const hidden = (text, message) => assert.doesNotMatch(text, /记忆核实提示|烘焙乌龙茶|冰美式咖啡/, message);
function visible(text) {
  assert.match(text, /记忆核实提示/);
  assert.ok(text.includes(before) && text.includes(after), text);
}

function fixture(t, scope = group, noInject = false) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hakimi-conflict-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid });
  const db = new DatabaseSync(memory.dbPath);
  t.after(() => {
    db.close();
    memory.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const common = { scope, ownerUid: uid, factKey: 'drink', autoSupersede: false, nowMs: now };
  const left = memory.addFact({ ...common, content: before, noInject });
  const right = memory.addFact({ ...common, content: after });
  assert.equal(right.conflictCreated, true);
  // 预热为空，隔离核实提示与普通公开事实召回，后者仍可独立显示可见的一侧。
  const prompt = opts => memory.buildPromptInjection({
    scope, speakerId: uid, precomputedFacts: [], nowMs: now, ...opts,
  });
  return { db, memory, prompt, left, right };
}

test('同一 QQ 群兼容旧会话键，正常核实后仍按会话冷却 12 小时', t => {
  const { prompt } = fixture(t, 'group:12001');
  visible(prompt({ scope: group, speakerId: Number(uid), roleBondSpeakerId: uid }));
  hidden(prompt());
  visible(prompt({ nowMs: now + 12 * 3600_000 }));
});

test('拒绝失配、缺失或由昵称拼出的身份，拒绝串群、串平台及触发人不确定的轮次', t => {
  const { prompt } = fixture(t);
  for (const speakerId of ['', '88802', '昵称88801', ['88801'], null, 0]) hidden(prompt({ speakerId }));
  for (const roleBondSpeakerId of ['', '88802', '昵称88801', null]) hidden(prompt({ roleBondSpeakerId }));
  for (const scope of ['qq:group:12002', 'wechat:group:12001', dm, 'global']) hidden(prompt({ scope }));
  visible(prompt());
});

test('两侧任何一条不可见、已衰减、跨会话或换属主，均不复述原文', t => {
  const { db, prompt, left, right } = fixture(t);
  for (const { id } of [left, right]) {
    const original = db.prepare('SELECT * FROM memory_facts WHERE id=?').get(id);
    for (const change of [
      { no_inject: 1 }, { archived: 1 }, { superseded_by: 99 }, { kind: 'habit', category: '候选习惯' },
      { fact_key: 'habit-candidate.drink' }, { visibility: 'dm' }, { visibility: 'unknown' },
      { scope: 'global' }, { scope: 'qq:group:12002' }, { scope: 'wechat:group:12001' },
      { scope: dm }, { owner_uid: '88802' }, { owner_uid: '' }, { quote: '只是开玩笑' },
      { importance: 1, updated_at: 1000, created_at: 1000 },
    ]) {
      const keys = Object.keys(change);
      const update = db.prepare(`UPDATE memory_facts SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`);
      update.run(...Object.values(change), id);
      hidden(prompt(), `fact ${id}: ${JSON.stringify(change)}`);
      update.run(...keys.map(k => original[k]), id);
    }
  }
  visible(prompt());
});

test('核实记录本身也必须属于当前用户与会话，且仍待处理', t => {
  const { db, prompt } = fixture(t);
  for (const [scope, owner, status] of [
    [group, '', 'pending'], [group, '88802', 'pending'], [group, uid, 'resolved'],
    ['qq:group:12002', uid, 'pending'], [group, uid, 'pending'],
  ]) {
    db.prepare('UPDATE memory_conflicts SET scope=?, owner_uid=?, status=?').run(scope, owner, status);
    if (scope === group && owner === uid && status === 'pending') visible(prompt());
    else hidden(prompt());
  }
});

test('本人私聊可以核实，缺发言人、会话与账号不符或跨端互通时不能借用其他会话原文', t => {
  const { db, prompt, left } = fixture(t, dm);
  hidden(prompt({ speakerId: '' }));
  hidden(prompt({ speakerId: '88802' }));
  const move = db.prepare('UPDATE memory_facts SET scope=? WHERE id=?');
  move.run('desktop:pet', left.id);
  hidden(prompt({ ownerInterop: { ownerQq: uid, syncEnabled: true } }));
  move.run(dm, left.id);
  visible(prompt());
});

test('写入时设为禁止注入的冲突内容不会进入实际召回与追踪记录', t => {
  const { prompt, memory } = fixture(t, group, true);
  const text = prompt({ precomputedFacts: null, query: '还喜欢烘焙乌龙茶还是冰美式咖啡', recordTrace: true });
  assert.doesNotMatch(text, /记忆核实提示|烘焙乌龙茶/);
  assert.ok(text.includes(after));
  assert.doesNotMatch(memory.listRecentRecalls()[0].preview, /记忆核实提示|烘焙乌龙茶/);
});

test('遵守重复注入抑制开关', t => {
  const { db, prompt, left } = fixture(t);
  db.exec("UPDATE memory_conflicts SET status='resolved'");
  assert.ok(prompt({ precomputedFacts: [left], suppressRecentRepeats: true }).includes(before));
  db.exec("UPDATE memory_conflicts SET status='pending'");
  hidden(prompt({ suppressRecentRepeats: true }));
  visible(prompt({ suppressRecentRepeats: false }));
});
