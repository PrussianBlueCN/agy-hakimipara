import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeSchedulerRuntime, isDirectedWakeReason } from '../src/bridge/wake-scheduler-runtime.js';
import { planIncomingWake } from '../src/bridge/wake-policy.js';
import { isPrivateSessionKey } from '../src/platform-key.js';

const key = 'qq:group:24242';
const uid = '12001';
const role = '小猫';
const query = '再说一遍';
const row = (seq) => ({ seq, userId: uid, messageId: String(100 + seq), isSelf: false, plain: query });

function setup({ rankIds = false, asyncRecall = false } = {}) {
  let revision = 1, injections = 0, confirmations = 0;
  const incoming = row(1);
  const st = { recentMessages: [incoming], unread: [incoming], lastUnreadSeq: 1, pendingWakeTriggerSeq: 1 };
  const runtime = createWakeSchedulerRuntime({
    cfg: { socialV2: { memoryV2: { enabled: true }, sticker: { enabled: false } },
      semanticAux: { enabled: asyncRecall, embeddingEnabled: asyncRecall } },
    resolveSessionRole: () => role, extractContextQueryV2: () => query, isOwnerQqSessionKey: () => false,
    sqliteMemory: {
      getRecallRevision: () => String(revision),
      recall: rankIds ? () => [{ id: 7, scope: key, content: '不能缓存这段原文' }] : undefined,
      recallAsync: async () => [],
      buildPromptInjection({ recordTrace, delivery }) {
        assert.equal(recordTrace, false);
        injections++;
        delivery.confirmMemory = () => { confirmations++; };
        return '缓存文字';
      },
    },
  });
  return {
    warm: () => runtime.prebuildWakePromptBundleV2(key, 'atMention', st),
    consume: (hasFacts = false) => runtime.consumeSpeculativeWakeBundleV2(key, st, query, role, false, uid, hasFacts),
    invalidate: () => { revision++; },
    counts: () => [injections, confirmations],
  };
}

test('文本预热只转交同一版本的回执，预热自己不触发记忆投递', () => {
  const f = setup();
  f.warm();
  assert.deepEqual(f.counts(), [1, 0]);
  const valid = f.consume();
  assert.equal(valid.sqliteMemText, '缓存文字');
  valid.confirmMemory();
  assert.equal(f.consume(), null);
  f.warm();
  f.invalidate();
  const stale = f.consume();
  assert.equal(stale.sqliteMemText, null);
  assert.equal(stale.confirmMemory, undefined);
  assert.deepEqual(f.counts(), [2, 1]);
});

test('同步预热只携带待校验 ID，正式召回已完成时连旧 ID 也不采用', () => {
  const f = setup({ rankIds: true });
  assert.deepEqual(f.warm().precomputedFacts, [{ id: 7 }]);
  f.invalidate();
  const toCheck = f.consume();
  assert.deepEqual(toCheck.precomputedFacts, [{ id: 7 }]);
  assert.equal(toCheck.sqliteMemText, null);
  assert.equal(toCheck.confirmMemory, undefined);
  f.warm();
  assert.equal(f.consume(true).precomputedFacts, null);
  assert.deepEqual(f.counts(), [0, 0]);
});

test('异步召回即使超时，也不退回预热文本或回执', () => {
  const f = setup({ asyncRecall: true, rankIds: true });
  f.warm();
  const result = f.consume();
  assert.equal(result.precomputedFacts, null);
  assert.equal(result.sqliteMemText, null);
  assert.equal(result.confirmMemory, undefined);
  assert.deepEqual(f.counts(), [0, 0]);
});

test('拆分后的唤醒决策排除本条和后到消息，同时保留新版本的撤回检查', async () => {
  const incoming = row(2);
  const recentMessages = [row(1), incoming, row(3)];
  const ticket = {};
  const result = await planIncomingWake({
    key, cfg: {}, kind: 'group', reason: 'probability', incoming, ticket, recentMessages,
    event: { user_id: uid }, plainContent: query, replyTargetUserId: '12002',
  }, {
    isPrivateSessionKey, isDirectedWakeReason, botLoopGuard: { evaluateIncoming: () => ({ blocked: false }) },
    silenceJudge: { async evaluateAsync(input) {
      assert.deepEqual(input.recentMessages, [row(1)]);
      assert.equal(input.replyToUserId, '12002');
      ticket.staleQuote = true;
      return { blocked: false };
    } },
  });
  assert.deepEqual(result, { action: 'cancel' });
  assert.equal(recentMessages.length, 3);
});
