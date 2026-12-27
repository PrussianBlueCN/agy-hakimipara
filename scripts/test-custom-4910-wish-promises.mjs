import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractPromisesFromText, matchCompletedPromises } from '../src/cat-memory-v20.js';
import { createSqliteMemoryEngine, filterEventsWithAntiFeedbackFirewall } from '../src/memory-sqlite.js';

const now = Date.parse('2026-12-23T10:00:00+08:00');
const scope = 'qq:private:31001', owner = '31001';
function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-4910-wish-promises-'));
  const memory = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => owner });
  t.after(() => {
    memory.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  let ts = now;
  const record = (text, opts = {}) => memory.recordEvent({
    scope, userId: opts.isSelf ? '51001' : owner, text, ts: ++ts, ...opts,
  });
  return { memory, record };
}

test('提议、否认、转述、假设、玩笑和问句不能变成个人承诺', () => {
  for (const text of [
    '下次一起拍月亮吧', '我想和你一起做个小游戏', '我好想和你约好周末一起拍月亮',
    '要不我们约好明天见', '我没和你说好周末拍月亮', '没有说好下次一起拍月亮',
    '不要再提醒我明天拍月亮', '别提醒我去拍月亮', '你之前说我答应你周末去拍月亮',
    '引用：我答应你周末去拍月亮', '转发消息：我答应你周末去拍月亮',
    '你上条发的“我们约好明天一起打游戏”不是我同意了', '我答应你周末去拍月亮？',
    '假设我答应你周末去拍月亮', '我答应你周末去拍月亮。开玩笑的！',
    '我从没说过我答应你周末拍月亮', '朋友提醒我明天要开会',
    '我们约好明天去拍月亮吧', '我们约好明天去拍月亮，好不好',
    '你想让我答应你周末去拍月亮', '我想我答应你周末去拍月亮了吧', '我答应你周末拍月亮，纯属玩笑',
    '你说你希望我答应你明天写完游戏给你看', '你把我答应你周末画画当真了',
  ]) assert.deepEqual(extractPromisesFromText(text, { nowMs: now }), [], text);
  assert.deepEqual(extractPromisesFromText('我想和你一起做个小游戏', { isSelf: true, nowMs: now }), []);
});

test('明确日期、共同约定及同一消息内真实提醒仍可提取', () => {
  for (const [text, actor, content] of [
    ['我答应你周末去拍月亮', 'owner', '周末去拍月亮'],
    ['我保证明天送修相机', 'owner', '明天送修相机'],
    ['我们说好了周末去打球', 'owner', '周末去打球'],
    ['等我明天考完跟你说结果', 'owner', '明天考完跟你说'],
    ['下次一起拍月亮？别忘了提醒我明早带三脚架', 'owner', '明早带三脚架'],
    ['我想和你一起画画。记得提醒我两小时后去买画笔', 'owner', '两小时后去买画笔'],
    ['我保证明天送修相机，想和你一起去', 'owner', '明天送修相机'],
    ['我答应你明早七点叫你起床', 'bot', '明早七点叫你起床'],
  ]) {
    const rows = extractPromisesFromText(text, { nowMs: now, isSelf: actor === 'bot' });
    assert.equal(rows.length, 1, text);
    assert.equal(rows[0].actor, actor);
    assert.equal(rows[0].content, content);
    assert.ok(rows[0].dueAt > now, text);
  }
  const [mixed] = extractPromisesFromText('明天想和你一起画画，另外记得提醒我后天带画笔', { nowMs: now });
  assert.equal(mixed.content, '后天带画笔');
  assert.equal(mixed.dueAt, now + 2 * 86400000);
  assert.equal(mixed.sourceQuote, '另外记得提醒我后天带画笔');
});

test('已发心愿只保留本会话的机器人历史，不写全局自述、不新建承诺、不核销双方承诺', t => {
  const { memory, record } = setup(t);
  record('我答应你周末去拍月亮', { habitEvidence: true });
  record('我答应你明天画完头像', { isSelf: true });
  const original = memory.listPromises({ scope });
  assert.equal(original.length, 2);
  const ownFacts = memory.listSelfFacts();
  const texts = ['我平时最喜欢吃蛋糕啦', '我答应你周末去买咖啡', '月亮已经拍完了，搞定了', '头像画完了，完成了', '下次一起拍月亮？'];
  for (const text of texts) record(text, { isSelf: true, heartShare: true });
  assert.deepEqual(memory.listSelfFacts(), ownFacts);
  assert.deepEqual(memory.listPromises({ scope }), original);
  assert.deepEqual(memory.listPromises({ scope, status: 'done' }), []);
  const recent = memory.listHistoryPage({ scope }).items.slice(-texts.length);
  assert.deepEqual(recent.map(row => row.text), texts);
  assert.ok(recent.every(row => row.isSelf));
  assert.deepEqual(memory.listHistoryPage({ scope: 'wechat:private:' + owner }).items, []);
  // Consolidation drops bot statements and marks short questions context-only.
  const filtered = filterEventsWithAntiFeedbackFirewall(recent);
  assert.equal(filtered.events.length, 1);
  assert.equal(filtered.events[0].firewallContextOnly, true);
});

test('普通机器人发言不能替主人核销，双方仍可分别履约', t => {
  const { memory, record } = setup(t);
  record('我答应你周末去拍月亮');
  record('月亮已经拍完了，搞定了', { isSelf: true });
  assert.equal(memory.listPromises({ scope })[0].actor, 'owner');
  record('我答应你明天画完头像', { isSelf: true });
  record('头像画完了，完成了', { isSelf: true });
  assert.deepEqual(memory.listPromises({ scope, status: 'done' }).map(p => p.actor), ['bot']);
  record('月亮已经拍完了，搞定了', { habitEvidence: true });
  assert.equal(memory.listPromises({ scope }).length, 0);
  assert.equal(memory.listPromises({ scope, status: 'done' }).length, 2);
});

test('私聊的引用、伪造来源和否定不影响已存承诺，也不能凭空新增', t => {
  const { memory, record } = setup(t);
  record('我答应你周末去拍月亮', { habitEvidence: true });
  const rows = memory.listPromises({ scope });
  assert.equal(rows.length, 1);
  for (const options of [
    { habitEvidence: false }, { userId: '31002', habitEvidence: true },
    { userId: '昵称31001', habitEvidence: true },
  ]) {
    record('我答应你明天去拍日出', options);
    record('月亮已经拍完了，搞定了', options);
  }
  for (const text of ['引用：拍月亮的事搞定了', '明天等你完成了工作，想一起拍月亮', '月亮拍摄搞定了，开玩笑的']) {
    assert.deepEqual(matchCompletedPromises(text, rows), []);
  }
  assert.deepEqual(memory.listPromises({ scope }), rows);
});
