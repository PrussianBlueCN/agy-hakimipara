import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { selfReportFromQuote, witnessedGroupInteraction } from '../src/memory/claim-sources.js';
import { createWaitAndInspectRoutes } from '../src/routes/social-v2-wait-and-inspect.js';

const now = Date.UTC(2026, 11, 19, 5), uid = '71234', peer = '71235';
const groupId = '61234', scope = 'qq:group:' + groupId, dm = 'qq:private:' + uid;
const original = '阿青平常只喝乌龙茶', claim = '阿青最近改喝冰美式咖啡';
const factKey = '饮品.首选', originalProfile = '一位热心的群友';
const proposed = { content: claim, ownerUid: uid, factKey, isDirectSelfReport: true };

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hakimi-claims-source-'));
  const memory = createSqliteMemoryEngine({ stateDir });
  const db = new DatabaseSync(memory.dbPath);
  t.after(() => {
    db.close();
    memory.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  const old = memory.addFact({ scope, ownerUid: uid, content: original, factKey, nowMs: now - 20_000 });
  memory.saveGroupMemory({ scope, summary: originalProfile, nowMs: now - 20_000 });
  function say(userId, text, i) {
    memory.recordEvent({ scope, groupId, userId, nickname: userId === uid ? '阿青' : '阿红',
      text, isSelf: false, ts: now - 10_000 + i });
  }
  function count() { return db.prepare('SELECT COUNT(*) AS n FROM memory_pending_claims').get().n; }
  function intact() {
    assert.equal(db.prepare('SELECT archived FROM memory_facts WHERE id=?').get(old.id).archived, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE content LIKE '%冰美式%'").get().n, 0);
    assert.equal(memory.getGroupMemory(scope).summary, originalProfile);
  }
  return { memory, db, count, intact, say };
}

test('归属只接受真人原文唯一作者，拒绝重复、陌生或机器人引文', () => {
  const text = '我最近改喝冰美式咖啡';
  const owner = { text, userId: uid }, other = { text, userId: peer };
  assert.equal(selfReportFromQuote(text, [owner], uid), true);
  assert.equal(selfReportFromQuote(text, [other], uid), false);
  assert.equal(selfReportFromQuote(text, [owner, other], uid), undefined);
  assert.equal(selfReportFromQuote(text, [other, { ...owner, isSelf: true }], uid), false);
  assert.equal(selfReportFromQuote(text, [{ ...owner, firewallContextOnly: true }], uid), undefined);
  assert.equal(selfReportFromQuote(text, [{ text }], uid), undefined);
  assert.equal(selfReportFromQuote(text, [owner], ''), undefined);
});

for (const dlq of [false, true]) {
  test((dlq ? '重试' : '普通') + '归纳时，转述纵使被改写也不能覆盖旧事实或进入摘要；独立事实照常写入', async t => {
    const { memory, db, say, count, intact } = fixture(t);
    say(uid, '明天还要去图书馆', 1);
    say(peer, claim, 2);
    say(uid, '我已经预约了周日的科普展览', 3);
    say(peer, '周末天气暖和', 4);
    const confirmed = '阿青已经预约了周日的科普展览';
    const out = { summary: '阿青换了新饮品', facts: [proposed, { content: confirmed, ownerUid: uid }] };
    const result = await memory.runSleepConsolidationAsync({
      nowMs: now, llmConsolidate: async () => { if (dlq) throw new Error('offline'); return out; },
    });
    if (dlq) {
      assert.equal(result.dlqEnqueued, 1);
      const retry = await memory.replayAllPendingDlq({ nowMs: now + 500, llmConsolidate: async () => out });
      assert.equal(retry.replayed, 1);
    } else {
      assert.equal(result.llmFactsAdded, 1);
      const entries = memory.listWikiPages({ scope, kind: 'diary' });
      assert.equal(entries.length, 1);
      assert.match(entries[0].markdown, /科普展览/);
      assert.doesNotMatch(entries[0].markdown, /冰美式|新饮品/);
    }
    assert.equal(count(), 1);
    assert.equal(db.prepare('SELECT owner_uid FROM memory_pending_claims').get().owner_uid, uid);
    assert.equal(db.prepare('SELECT owner_uid FROM memory_facts WHERE content=?').get(confirmed).owner_uid, uid);
    intact();
  });
}

test('成员画像与关系保持原样，只有当事人清晰的同键自述才确认', t => {
  const { memory, db, say, count, intact } = fixture(t);
  say(uid, '欢迎回来', 1);
  say(peer, claim, 2);
  memory.upsertProfile({ groupId, userId: uid, nickname: '阿青', summary: originalProfile });
  const result = memory.consolidateMember({ groupId, userId: uid, nowMs: now, forceOverwrite: true,
    llmResult: { facts: [proposed], tags: ['冰美式咖啡', '饮品爱好者'], summary: '咖啡是每日必需品',
      relation: '咖啡同好', relations: [{ targetUid: peer, relation: '咖啡搭子' }] } });
  assert.equal(result.factsAdded, 0);
  assert.equal(result.summary, originalProfile);
  assert.equal(result.relationsAdded, 0);
  assert.equal(count(), 1);
  intact();
  say(uid, '我现在只喝热柠檬茶', 11_000);
  const confirmed = memory.consolidateMember({ groupId, userId: uid, nowMs: now + 2000,
    llmResult: { facts: [{ content: '阿青现在只喝热柠檬茶', factKey }] } });
  assert.equal(confirmed.factsAdded, 1);
  assert.equal(count(), 0);
  assert.equal(db.prepare('SELECT archived FROM memory_facts WHERE content=?').get(original).archived, 1);
});

function appendFixture(t) {
  const base = fixture(t), writes = [], embeds = [];
  const state = { recentMessages: [{ userId: uid }, { userId: peer }],
    activeTopics: [{ text: original }], pendingThoughts: [{ text: original }],
    memberImpressions: { [uid]: { traits: [original] } } };
  const ctx = {
    cfg: { socialV2: {} }, sqliteMemory: base.memory, v2SessionAllowed: () => true,
    agentTokenOk: () => true, v2ToolEnabled: () => true,
    getSocialV2State: () => state, saveSocialV2State() {}, redactKnownTokensOnly: value => value,
    appendMemoryV2: (_st, _category, content) => writes.push(content),
    embedSingleFactQuietly: (_id, content) => embeds.push(content), formatMemoryV2: () => '',
  };
  const route = createWaitAndInspectRoutes(ctx);
  async function append(key, content, extra, category = 'activeTopic') {
    let result;
    await route({ method: 'POST', headers: { 'x-agent-token': 'test' } }, {}, { pathname: '/api/socialV2/memory-append' }, {
      readBody: async () => ({ key, category, content, extra, isDirectSelfReport: true }),
      sendJson: value => { result = value; },
    });
    return result;
  }
  async function update(key, newContent, category = 'activeTopic') {
    let result;
    await route({ method: 'POST', headers: { 'x-agent-token': 'test' } }, {}, { pathname: '/api/socialV2/memory-update' }, {
      readBody: async () => ({ key, category, oldContent: original, target: uid, newContent, isDirectSelfReport: true }),
      sendJson: value => { result = value; },
    });
    return result;
  }
  return { ...base, writes, embeds, append, update, ctx, state };
}

test('存储关闭时普通追加仍调用旧入口，传闻不写即时记忆、不覆盖旧值', async t => {
  const { ctx, state, writes, embeds, append, update, count } = appendFixture(t);
  ctx.cfg.socialV2.memoryV2 = { enabled: false };
  ctx.sqliteMemory = undefined;
  assert.equal((await append(scope, '明天一起读书')).ok, true);
  assert.equal((await append(scope, '听说' + claim)).recorded, false);
  assert.equal((await update(scope, '据说' + claim)).recorded, false);
  assert.deepEqual(writes, ['明天一起读书']);
  assert.deepEqual(embeds, []);
  assert.equal(state.activeTopics[0].text, original);
  assert.equal(count(), 0);
});

test('代理编辑不能用传闻或去掉推测前缀的候选覆盖即时记忆，普通编辑正常', async t => {
  const { state, append, update, intact } = appendFixture(t);
  const before = structuredClone(state);
  for (const category of ['activeTopic', 'pendingThought', 'memberImpression']) {
    const result = await update(scope, '听说' + claim, category);
    assert.equal(result.ok, false);
    assert.equal(result.recorded, false);
    assert.doesNotMatch(JSON.stringify(result), /冰美式/);
  }
  assert.equal((await append(dm, '听说' + claim)).pending, true);
  assert.equal((await update(dm, claim)).recorded, false);
  assert.equal((await append(scope, '据说' + claim, { target: uid }, 'memberImpression')).pending, true);
  assert.equal((await update(scope, claim, 'memberImpression')).recorded, false);
  assert.deepEqual(state, before);
  assert.equal((await update(scope, '周日一起去读书会')).ok, true);
  assert.equal(state.activeTopics[0].text, '周日一起去读书会');
  intact();
});

test('QQ 追加不把候选写到即时记忆和向量，不能由客户端声明已确认，私聊只信会话主体', async t => {
  const { db, count, writes, embeds, append, intact } = appendFixture(t);
  const result = await append(dm, '听说最近喜欢冰美式咖啡', { ownerUid: peer, isDirectSelfReport: true });
  assert.equal(result.pending, true);
  assert.equal(result.recorded, false);
  assert.doesNotMatch(JSON.stringify(result), /冰美式/);
  assert.equal(db.prepare('SELECT owner_uid FROM memory_pending_claims').get().owner_uid, uid);
  assert.equal(count(), 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(embeds, []);
  const text = '周末一起去参加读书会';
  assert.equal((await append(scope, text, {})).ok, true);
  assert.deepEqual(writes, [text]);
  assert.deepEqual(embeds, [text]);
  intact();
});

test('群印象不能凭昵称、数字片段或未核实群成员归属，可靠 ID 的传闻也不覆盖旧画像', async t => {
  const { memory, writes, count, db, append } = appendFixture(t);
  memory.upsertProfile({ groupId, userId: uid, nickname: '阿青', summary: originalProfile });
  for (const target of ['阿青', '昵称' + uid, '70101']) {
    const result = await append(scope, '听说' + claim, { target, ownerUid: uid }, 'memberImpression');
    assert.equal(result.ok, false);
    assert.equal(count(), 0);
  }
  assert.equal((await append(scope, '听说' + claim, { target: uid, factKey }, 'memberImpression')).pending, true);
  assert.equal(count(), 1);
  assert.equal((await append(scope, claim, { target: uid, factKey }, 'memberImpression')).pending, true);
  assert.deepEqual(writes, []);
  assert.equal(db.prepare('SELECT summary FROM member_profiles WHERE user_id=?').get(uid).summary, originalProfile);
});

test('多人互动事件中的传闻仍待核实，属性键不能假借多人事件自动替换', t => {
  const { memory, say, count, intact } = fixture(t);
  say(uid, '今天真热闹', 1);
  say(peer, '据说群友一起去逛花市', 2);
  say(peer, '群友说阿青最近改喝冰美式咖啡', 3);
  const event = { kind: 'episodic', eventDate: '2026-12-18', category: '事件' };
  const result = memory.consolidateMember({ groupId, userId: uid, nowMs: now, llmResult: { facts: [
    { ...event, content: '群友一起去逛花市' },
    { ...event, content: '群友说' + claim, factKey },
  ] } });
  assert.equal(result.factsAdded, 0);
  assert.equal(count(), 2);
  intact();
});

test('只有日期有效、无个人属性键的群内互动允许群友见证', () => {
  const event = { content: '群友共同讨论摄影展', factKind: 'episodic', eventDate: '2026-12-18', isPrivate: false };
  assert.equal(witnessedGroupInteraction(event), true);
  for (const change of [{ eventDate: '' }, { eventDate: '2026-02-30' }, { eventDate: '2026-99-99' },
    { isPrivate: true }, { factKind: 'fact' }, { factKey }, { content: '群友说阿青有台新手机' }]) {
    assert.equal(witnessedGroupInteraction({ ...event, ...change }), false);
  }
});

test('只返回摘要时，不能把去掉据说的改写记进群纪要和画像；不为无归属摘要虚构询问对象', async t => {
  const { memory, count, say, intact } = fixture(t);
  say(uid, '下午去拍照了', 1);
  say(peer, '据说' + claim, 2);
  say(peer, '明天要不要去郊游', 3);
  say(uid, '周日天气应该不错', 4);
  const stats = await memory.runSleepConsolidationAsync({ nowMs: now, llmConsolidate: async () => ({ summary: claim }) });
  assert.equal(stats.diariesUpdated, 0);
  assert.equal(stats.watermarkBatchesAdvanced, 1);
  memory.upsertProfile({ groupId, userId: uid, nickname: '阿青', summary: originalProfile });
  for (const summary of [claim, '据说他现在养了条小狗']) {
    const result = memory.consolidateMember({ groupId, userId: uid, nowMs: now, forceOverwrite: true, llmResult: { summary } });
    assert.equal(result.summary, originalProfile);
    assert.equal(result.summaryUpdated, false);
  }
  assert.equal(count(), 0);
  intact();
});

test('规则提取不能在截去推测前缀后把内容当自述', t => {
  const { memory, count, say, intact } = fixture(t);
  say(uid, '听说我喜欢冰美式咖啡', 1);
  const result = memory.consolidateMember({ groupId, userId: uid, nowMs: now });
  assert.equal(result.factsAdded, 0);
  assert.equal(count(), 1);
  intact();
});

test('明确传闻不产生自动画像标签和高频话题，原始事件与同条消息中的其他话题仍保留', t => {
  const { memory, say, db } = fixture(t);
  for (let i = 0; i < 8; i++) say(uid, '据说我喜欢 OOLONG。现在在看 IMAX', i);
  memory.runSleepConsolidation({ nowMs: now });
  const tags = () => db.prepare('SELECT tags_json FROM member_profiles WHERE user_id=?').get(uid).tags_json;
  const diary = memory.listWikiPages({ scope, kind: 'diary' })[0].markdown;
  assert.doesNotMatch(tags(), /oolong/i);
  assert.match(tags(), /imax/i);
  assert.doesNotMatch(diary, /oolong/i);
  assert.match(diary, /imax/i);
  memory.consolidateMember({ groupId, userId: uid, nowMs: now, forceOverwrite: true });
  assert.doesNotMatch(tags(), /oolong/i);
  assert.match(tags(), /imax/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE text LIKE '%OOLONG%'").get().n, 8);
});
