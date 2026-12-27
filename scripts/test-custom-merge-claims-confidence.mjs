import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildConflictConfirmationHint,
  buildProactiveMemoryRecallHint,
  classifyMemoryConfidence,
  normalizeClaimContent,
} from '../src/memory/memory-v3-intelligence.js';

test('正文、原话、转述身份各自能指明信息未经确认，玩笑不要求核实', () => {
  const assertion = '小齐现在只喝黑咖啡';
  for (const text of [
    '听同学说小齐现在只喝黑咖啡', '我猜他爱吃辣', '据传换了工作', '疑似搬家',
    '推测小齐喜欢滑雪', '小齐不太确定要不要去旅行', '传\u200b闻小齐准备出国',
    '小齐也许要回家了', '看样子准备考研', 'I heard Qi moved to Hangzhou',
  ]) {
    for (const result of [classifyMemoryConfidence(text), classifyMemoryConfidence(assertion, text)]) {
      assert.equal(result.level, 'inferred', text);
      assert.equal(result.canOverrideConfirmed, false);
    }
  }
  assert.equal(classifyMemoryConfidence(assertion, '', { isDirectSelfReport: false }).level, 'inferred');
  assert.equal(classifyMemoryConfidence('听说我在火星买了房，开玩笑的').level, 'joke');
  for (const text of ['我喜欢听说唱', '尽可能用中文回复', '我不可能喝咖啡', '我不是开玩笑，我已经搬家了']) {
    assert.equal(classifyMemoryConfidence(text).level, 'confirmed', text);
  }
});

test('候选去重保留主体和否定语义，不做模糊覆盖', () => {
  assert.equal(normalizeClaimContent('听说，他可能不喝咖啡。'), '他不喝咖啡。');
  assert.equal(normalizeClaimContent('小齐大概喜欢美式'), '小齐喜欢美式');
  assert.notEqual(normalizeClaimContent('据说小齐不喝美式'), normalizeClaimContent('据说小齐喝美式'));
  assert.notEqual(normalizeClaimContent('据说小齐喝美式'), normalizeClaimContent('据说小周喝美式'));
  assert.equal(normalizeClaimContent('听说'), '听说');
});

test('旧版留下的推测不经普通冲突确认或计划回访复述，包含被展示长度截去的证据', () => {
  const a = '之前一直只喝乌龙茶';
  const b = '现在改喝冰咖啡';
  const late = '从前的情况已经变化'.repeat(10) + '，只是一种猜测';
  for (const pair of [
    { oldContent: a, newContent: late },
    { oldContent: a, newContent: b, newQuote: '听别人说的' },
    { oldContent: a, newContent: b, oldQuote: '推测' },
  ]) assert.equal(buildConflictConfirmationHint(pair), '');
  assert.ok(buildConflictConfirmationHint({ oldContent: a, newContent: b }));
  const nowMs = Date.UTC(2026, 11, 27);
  const fact = { id: 8, ownerUid: '7002', visibility: 'public', content: '我准备搬家', scope: 'qq:group:7001', updatedAt: nowMs - 20 * 86_400_000 };
  const hint = patch => buildProactiveMemoryRecallHint({
    facts: [{ ...fact, ...patch }], currentScope: fact.scope, currentTurn: { userId: '7002', text: '搬家的事情' }, nowMs,
  });
  assert.equal(hint({ quote: '据说是这样', confidenceLevel: 'confirmed' }), null);
  assert.equal(hint({ confidenceLevel: 'inferred' }), null);
  assert.equal(hint({ content: '小齐准备搬家' }), null);
  assert.equal(hint({}).factId, 8);
});
