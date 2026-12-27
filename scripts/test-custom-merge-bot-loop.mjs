import assert from 'node:assert/strict';
import test from 'node:test';
import { createBotLoopGuard } from '../src/group-intelligence.js';

const group = 'qq:group:100';
const bot = { userId: '101', senderName: 'bot' };
const incoming = (guard, nowMs, peer = bot, key = group) =>
  guard.evaluateIncoming(key, { ...peer, nowMs });

test('only one incoming bot message can count per self reply, even with a burst of bubbles', () => {
  const guard = createBotLoopGuard();
  assert.equal(incoming(guard, 10).pingPongCount, 0);
  guard.noteSelfReply(group, 20);
  guard.noteSelfReply(group, 30);
  for (const t of [40, 50, 60]) {
    const verdict = incoming(guard, t);
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.pingPongCount, 1);
  }
  guard.noteSelfReply(group, 70);
  assert.equal(incoming(guard, 80).pingPongCount, 2);
  assert.equal(incoming(guard, 90).blocked, false);
  guard.noteSelfReply(group, 100);
  assert.equal(incoming(guard, 110).reason, 'bot_loop_tripped');
});

test('three genuine exchanges within the same millisecond still trip the guard', () => {
  const guard = createBotLoopGuard();
  for (let round = 1; round <= 3; round++) {
    guard.noteSelfReply(group, 500);
    const verdict = incoming(guard, 500);
    assert.equal(verdict.pingPongCount, round);
    assert.equal(verdict.blocked, round === 3);
  }
});

test('cooldown expires on either side of the exchange and never carries a reply across it', () => {
  for (const firstAfterCooldown of ['self', 'peer']) {
    const guard = createBotLoopGuard({ maxAlternatingTurns: 2, cooldownMs: 500 });
    guard.noteSelfReply(group, 10);
    assert.equal(incoming(guard, 20).pingPongCount, 1);
    guard.noteSelfReply(group, 30);
    assert.equal(incoming(guard, 40).reason, 'bot_loop_tripped');
    guard.noteSelfReply(group, 500);
    assert.equal(incoming(guard, 539).reason, 'bot_loop_cooldown');
    assert.equal(incoming(guard, 539, { userId: '102' }).blocked, false);
    assert.equal(incoming(guard, 539, bot, 'qq:group:200').blocked, false);
    if (firstAfterCooldown === 'peer') assert.equal(incoming(guard, 540).pingPongCount, 0);
    guard.noteSelfReply(group, 540);
    const fresh = incoming(guard, 550);
    assert.equal(fresh.blocked, false);
    assert.equal(fresh.pingPongCount, 1);
  }
});

test('a long pause or a different bot breaks the alternating sequence', () => {
  const guard = createBotLoopGuard({ pingPongWindowMs: 100, knownBotIds: ['201'] });
  guard.noteSelfReply(group, 10);
  assert.equal(incoming(guard, 110).pingPongCount, 1);
  guard.noteSelfReply(group, 211);
  assert.equal(incoming(guard, 212).pingPongCount, 1);
  guard.noteSelfReply(group, 213);
  assert.equal(incoming(guard, 214, { userId: '201' }).pingPongCount, 1);
  guard.noteSelfReply(group, 215);
  assert.equal(incoming(guard, 316, { userId: '201' }).pingPongCount, 0);
});
