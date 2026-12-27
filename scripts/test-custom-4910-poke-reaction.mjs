import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCompanionStateManager } from '../src/companion-state.js';
import { createSleepConsolidationMethods } from '../src/memory/sleep-consolidation.js';
import { choosePokeReaction, pokeReactionProbabilities } from '../src/bridge/qq-poke-reaction.js';

const key = 'qq:group:31001', sender = '73001', now = 1_800_000_000_000;
const neutral = Object.freeze({ valence: 12, arousal: 48, social: 0.88 });
const happy = Object.freeze({ valence: 60, arousal: 78, social: 0.9 });
const tired = Object.freeze({ valence: 60, arousal: 18, social: 0.9 });
const toList = ({ silent, back, reply }) => [silent, back, reply];

function turn(score = null, mood = neutral, senderIds = [sender]) {
  const st = Object.freeze({ key });
  const ctx = {
    cfg: { socialV2: { memoryV2: { enabled: true }, affection: { enabled: true } } },
    socialV2: { conversations: new Map([[key, st]]) },
    getSelfUserId: () => '91001',
    sqliteMemory: { getMemberAffinity: () => score },
    companionState: { peekMood: () => ({ enabled: true, ...mood }) },
  };
  return { ctx, key, st, senderIds, now };
}

// 穷举百分位中点，避免随机抽样误差，同时验证边界和三种结果的完整性。
function distribution(input) {
  const result = { silent: 0, back: 0, reply: 0 };
  for (let i = 0; i < 100; ++i) {
    const pick = choosePokeReaction({ ...input, rng: () => (i + 0.5) / 100 });
    assert.ok(Object.hasOwn(result, pick));
    result[pick]++;
  }
  return toList(result);
}

test('好感分段含边界，亲近以上共用一档，不喜更克制', () => {
  for (const [stage, scores, expected] of [
    ['dislike', [-20, -0.1], [80, 18, 2]],
    ['normal', [0, 19.9], [55, 35, 10]],
    ['familiar', [20, 39.9], [35, 50, 15]],
    ['close', [40, 59.9], [25, 55, 20]],
    ['intimate', [60, 79.9], [25, 55, 20]],
    ['yearning', [80, 100], [25, 55, 20]],
  ]) {
    assert.deepEqual(toList(pokeReactionProbabilities({ stage })), expected);
    for (const score of scores) assert.deepEqual(distribution(turn(score)), expected);
  }
  assert.deepEqual(toList(pokeReactionProbabilities({ stage: '__proto__' })), [55, 35, 10]);
});

test('单人只有一次抽选，只读本群好感和心情，不读取聊天或写入', () => {
  const input = turn(null, neutral, Object.freeze([sender, Number(sender), sender]));
  const calls = [];
  input.ctx.sqliteMemory = new Proxy({}, { get(_, name) {
    calls.push(name);
    if (name === 'getMemberAffinity') return (...params) => { calls.push(params); return 20; };
  } });
  input.ctx.companionState.peekMood = time => {
    calls.push(time);
    return { enabled: true, ...neutral };
  };
  input.rng = () => { calls.push('draw'); return 0.35; };
  assert.equal(choosePokeReaction(input), 'back');
  assert.deepEqual(calls, ['getAffectionConfig', 'getMemberAffinity', ['31001', sender, null], now, 'draw']);
  assert.deepEqual(distribution(turn(20, neutral, new Set([sender, Number(sender)]))), [35, 50, 15]);
});

test('内存 SQLite 只读本群对应行，区分缺档案和真实 20 分，私聊、其他群和同号微信均不补档', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE member_profiles(group_id TEXT, user_id TEXT, affinity REAL, PRIMARY KEY(group_id, user_id));
    INSERT INTO member_profiles VALUES ('private', '73001', 95), ('wechat:31001', '73001', 60),
      ('51001', '73001', 40), ('31001', '73002', 20);
    PRAGMA query_only = ON;`);
  const input = turn();
  input.ctx.sqliteMemory = createSleepConsolidationMethods({
    isClosed: () => false, prepareRecallStmt: sql => db.prepare(sql),
  });
  assert.equal(input.ctx.sqliteMemory.getMemberAffinity('31001', sender), 20);
  assert.equal(input.ctx.sqliteMemory.getMemberAffinity('31001', sender, null), null);
  assert.deepEqual(distribution(input), [55, 35, 10]);
  assert.deepEqual(distribution({ ...input, senderIds: ['73002'] }), [35, 50, 15]);
  const other = 'qq:group:51001';
  assert.deepEqual(distribution({ ...input, key: other, st: { key: other } }), [25, 55, 20]);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, 4);
});

test('多人只在静默和即兴发言之间选，无论顺序和次数，绝不按最熟的人决定', () => {
  for (const senderIds of [[sender, '73002', sender], new Set(['73002', sender])]) {
    for (const [mood, expected] of [[neutral, [80, 0, 20]], [happy, [70, 0, 30]], [tired, [95, 0, 5]]]) {
      let reads = 0;
      const input = turn(100, mood, senderIds);
      Object.defineProperty(input.ctx, 'sqliteMemory', { get() { ++reads; } });
      assert.deepEqual(distribution(input), expected);
      assert.equal(reads, 0);
    }
  }
});

test('开心且精力充足减少 10 点静默，低落、困倦和社交疲惫只增加一次 15 点', () => {
  assert.deepEqual(distribution(turn(0, happy)), [45, 42, 13]);
  assert.deepEqual(distribution(turn(20, happy)), [25, 57, 18]);
  assert.deepEqual(distribution(turn(55, happy)), [15, 62, 23]);
  assert.deepEqual(distribution(turn(55, { ...happy, social: 0.4 })), [25, 55, 20]);
  for (const mood of [tired, { ...happy, social: 0.1 }, { valence: -38, arousal: 42 },
    { valence: -65, arousal: 10, social: 0.05 }]) {
    assert.deepEqual(distribution(turn(0, mood)), [70, 25, 5]);
    assert.deepEqual(distribution(turn(-20, mood)), [95, 5, 0]);
  }
});

test('无档案、引擎不可用、异常分数或未启用好感时按普通群友处理', () => {
  for (const score of [null, '', '85', NaN, Infinity, -21, 101, { valueOf: () => 90 }]) {
    assert.deepEqual(distribution(turn(score)), [55, 35, 10]);
  }
  const input = turn(100);
  let reads = 0;
  input.ctx.sqliteMemory.getMemberAffinity = () => { ++reads; throw Error('离线模拟'); };
  for (const disabled of ['memoryV2', 'affection']) {
    input.ctx.cfg.socialV2[disabled].enabled = false;
    assert.deepEqual(distribution(input), [55, 35, 10]);
    input.ctx.cfg.socialV2[disabled].enabled = true;
  }
  input.ctx.sqliteMemory.getAffectionConfig = () => ({ enabled: false });
  assert.deepEqual(distribution(input), [55, 35, 10]);
  assert.equal(reads, 0);
  delete input.ctx.sqliteMemory.getAffectionConfig;
  assert.deepEqual(distribution(input), [55, 35, 10]);
  assert.equal(reads, 100);
  delete input.ctx.sqliteMemory;
  assert.deepEqual(distribution(input), [55, 35, 10]);
});

test('情绪未启用、缺失、越界或读取异常不影响原有分档', () => {
  const input = turn(20, happy);
  let reads = 0;
  input.ctx.getCfg = () => ({ companion: { moodEnabled: false } });
  input.ctx.companionState.peekMood = () => { ++reads; throw Error('离线模拟'); };
  assert.deepEqual(distribution(input), [35, 50, 15]);
  assert.equal(reads, 0);
  delete input.ctx.getCfg;
  assert.deepEqual(distribution(input), [35, 50, 15]);
  assert.equal(reads, 100);
  for (const snapshot of [null, happy, { enabled: false, ...happy }]) {
    input.ctx.companionState.peekMood = () => snapshot;
    assert.deepEqual(distribution(input), [35, 50, 15]);
  }
  for (const mood of [null, {}, { ...happy, valence: Infinity }, { ...happy, arousal: '98' }, { ...happy, social: -1 }]) {
    assert.deepEqual(distribution(turn(20, mood)), [35, 50, 15]);
  }
  assert.deepEqual(distribution({ ...turn(20, happy), now: NaN }), [35, 50, 15]);
  input.ctx.companionState = { getSnapshot: () => { ++reads; } };
  assert.deepEqual(distribution(input), [35, 50, 15]);
  assert.equal(reads, 100);
});

test('真实陪伴状态只读预览与正常衰减一致，跨日抽选不推进时钟、不生成或写入日程', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-poke-peek-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const midday = Date.parse('2026-12-20T12:00:00+08:00'), beforeDawn = midday + 16 * 3600_000;
  const cfg = { moodEnabled: true, baselineValence: 50, baselineArousal: 80 };
  const settings = { now: () => midday, getConfig: () => cfg };
  let scheduleReads = 0;
  const companion = createCompanionStateManager({ ...settings, stateDir, getRoleName: () => { ++scheduleReads; } });
  const expected = createCompanionStateManager(settings).getSnapshot(beforeDawn).mood;
  const initial = companion.peekMood(midday);
  const input = turn(0);
  input.ctx.companionState = companion;
  assert.deepEqual(distribution({ ...input, now: midday }), [45, 42, 13]);
  assert.deepEqual(distribution({ ...input, now: beforeDawn }), [70, 25, 5]);
  assert.deepEqual(companion.peekMood(beforeDawn), {
    enabled: true, valence: expected.valence, arousal: expected.arousal, social: expected.social,
  });
  assert.deepEqual(companion.peekMood(midday), initial);
  cfg.moodEnabled = false;
  assert.deepEqual(companion.peekMood(beforeDawn), { enabled: false });
  assert.deepEqual(distribution({ ...input, now: midday }), [55, 35, 10]);
  assert.equal(scheduleReads, 0);
  assert.deepEqual(readdirSync(stateDir), []);
});

test('只接受明确 QQ 群与有效拍者，拒绝同号跨平台、群状态串用、自拍及畸形批次', () => {
  const input = turn(100, happy);
  let reads = 0;
  input.ctx.sqliteMemory.getMemberAffinity = () => { ++reads; return 80; };
  input.ctx.companionState.peekMood = () => { ++reads; };
  input.rng = () => { ++reads; return 0.99; };
  for (const invalidKey of ['wechat:group:31001', 'group:31001', 'qq:private:31001', 'QQ:group:31001',
    'qq:group:031001', 'qq:group:0', 'qq:group:1 ', 'qq:group:9007199254740992', {}, null]) {
    assert.equal(choosePokeReaction({ ...input, key: invalidKey, st: {} }), 'silent');
  }
  for (const senderIds of [[], new Set(), sender, null, [0], [-1], ['007'], [sender, ''], ['1e3'], [2.1],
    [9007199254740992], ['91001'], [sender, 91001], [{ toString: () => sender }]]) {
    assert.equal(choosePokeReaction({ ...input, senderIds }), 'silent');
  }
  for (const st of [{ key }, { key: 'qq:group:99' }, { groupId: '99' }, { sessionKey: 'wechat:group:31001' }]) {
    assert.equal(choosePokeReaction({ ...input, st }), 'silent');
  }
  assert.equal(reads, 0);
});

test('抽选临界值清晰，随机源异常时静默，不泄露错误内容', () => {
  const pick = rng => choosePokeReaction({ ...turn(), rng });
  assert.equal(pick(() => 0.54999), 'silent');
  assert.equal(pick(() => 0.55), 'back');
  assert.equal(pick(() => 0.9), 'reply');
  for (const value of [-1, 1, NaN, Infinity, '0.91', null]) assert.equal(pick(() => value), 'silent');
  assert.equal(pick(() => { throw Error('模拟隐私信息'); }), 'silent');
});
