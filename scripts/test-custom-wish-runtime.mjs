import { strict as assert } from 'node:assert';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { runWishLow } from '../src/agy/wish-low.js';
import { createOwnerWishRuntime } from '../src/bridge/owner-wish-runtime.js';
import { handleBuiltinCommands } from '../src/bridge/incoming-builtin-commands.js';
import { createMuxPendingAndNoticeHelpers } from '../src/bridge/mux-pending-and-notices.js';

const uid = '78031706';
const key = 'qq:private:' + uid;
const idea = '我想在雨停后的水洼边蹲着，用尾巴轻轻蘸一下，看看路灯和月亮会不会一起晃成小碎片。';
const first = '我喜欢拍下雨时路灯的倒影。';
const last = '今晚踩碎了一盏水里的月亮，手机没来得及拍。';
const start = Date.parse('2026-12-08T14:00:00+08:00');
const day = 86_400_000;

function runtimeFixture() {
  const cfg = { ownerQQ: uid, socialV2: { memoryV2: {} },
    agy: { binaryPath: 'agy', model: 'other', effort: 'high', botAgyHomeEnabled: false, quotaRouting: { policy: 'api-first' } } };
  const socialV2 = { conversations: new Map() };
  const requests = [];
  const state = { cfg, socialV2, requests, now: start };
  const runtime = createOwnerWishRuntime({
    cfg, socialV2, dataDir: '', allowed: k => k === key && !state.off, busy: (k, st) => st.busy,
    ownerContext: { isTargetKey: k => k === state.mask },
    run: opts => state.turn = runWishLow({ ...opts, execFileImpl(_bin, args, options, done) {
      requests.push({ args, options });
      const id = 'wish-fixture-only';
      const events = [
        { event: 'init', conversation_id: id, init: { model: 'gemini-helium-low' } },
        { event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE' } },
        { event: 'result', result: { status: 'SUCCESS', conversation_id: id, response: JSON.stringify({ wish: idea }) } },
      ];
      const deliver = () => done(null, events.map(v => JSON.stringify(v)).join('\n'), '');
      if (state.hold) state.deliver = deliver;
      else queueMicrotask(deliver);
      return { stdin: { end() {} } };
    } }),
  });
  return Object.assign(state, { runtime: { ...runtime, delayMs: 0, now: () => state.now } });
}

test('wish runtime only accepts the active owner QQ profile on an eligible subscription backend', async () => {
  const f = runtimeFixture(), { runtime, cfg, socialV2 } = f;
  const ask = async () => {
    assert.equal(runtime.enabled(key), false);
    assert.equal(await runtime.run({ scope: key, prompt: 'ineligible' }), '');
    assert.equal(f.requests.length, 0);
  };
  assert.equal(runtime.enabled(key), true);
  for (const scope of ['qq:private:78031707', 'qq:group:' + uid, 'wechat:private:' + uid, 'private:' + uid, key + ':xx']) {
    assert.equal(runtime.enabled(scope), false);
  }
  for (const mode of ['client-ls', 'openai', 'external', 'unknown']) {
    cfg.agy.backendMode = mode;
    await ask();
  }
  cfg.agy.backendMode = 'agy-cli';
  for (const [obj, prop, value] of [
    [cfg, 'ownerQQ', '78031707'], [cfg.socialV2, 'enabled', false], [cfg.socialV2.memoryV2, 'enabled', false],
    [socialV2, 'paused', true], [cfg.agy.quotaRouting, 'policy', 'api-only'], [f, 'mask', key],
    [f, 'mask', key.slice(3)], [f, 'off', true],
  ]) {
    const old = obj[prop];
    obj[prop] = value;
    await ask();
    obj[prop] = old;
  }
  assert.equal(runtime.enabled(key), true);
  for (const st of [{ unread: [{}] }, { busy: true }, { ownerProactive: { pendingProactiveTurn: true } }]) {
    socialV2.conversations.set(key.slice(3), st);
    assert.ok(runtime.busy(key));
  }
  const cancel = new AbortController();
  cancel.abort();
  assert.equal(await runtime.run({ scope: key, prompt: 'cancelled', signal: cancel.signal }), '');
  assert.equal(f.requests.length, 0);
});

function fixture(t) {
  const f = runtimeFixture();
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-low-bridge-'));
  const db = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => f.cfg.ownerQQ, wishRuntime: f.runtime });
  const inspect = new DatabaseSync(join(stateDir, 'memory-v2.sqlite'));
  t.after(() => {
    inspect.close();
    db.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  db.growth.command(key, '开启', '', start);
  const send = (text, ts, scope = key, sourceMessageId = '') => {
    f.now = ts;
    db.recordEvent({ scope, text, userId: uid, ts, habitEvidence: true, sourceMessageId });
  };
  const pair = () => {
    send(first, start, key.slice(3));
    send(last, start + day, key);
  };
  return Object.assign(f, { db, inspect, send, pair, read: () => db.growth.command(key, '心愿', '', f.now) });
}

test('direct events → Low CLI adapter with a simulated process → private journal → QQ command', async t => {
  const f = fixture(t);
  const cfg = JSON.stringify(f.cfg.agy);
  f.pair();
  await delay(8);
  assert.equal(f.requests.length, 1);
  assert.equal(await f.turn, JSON.stringify({ wish: idea }));
  const args = f.requests[0].args;
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-helium-low');
  assert.equal(JSON.stringify(f.cfg.agy), cfg);
  const data = JSON.parse(args.at(-1).split('\n').at(-1));
  assert.equal(data.topic, '摄影');
  assert.equal(data.clues.length, 2);
  assert.equal(args.join(' ').includes(uid), false);
  assert.equal(args.join(' ').includes(first), false);
  assert.match(f.read(), /W1 我想在雨停后/);
  const replies = [];
  async function command(from, text, kind = 'private') {
    const localKey = 'qq:' + kind + ':' + uid;
    await handleBuiltinCommands({
      cfg: f.cfg, incomingChannel: 'qq', key: localKey, kind, id: uid, isOwner: true, receivedAt: f.now,
      ticket: {}, isSessionAllowedInCurrentMode: () => true, plainContent: text, sqliteMemory: f.db,
      event: { user_id: from, self_id: '78031709', post_type: 'message', message_type: kind,
        group_id: kind === 'group' ? uid : undefined, message: [{ type: 'text', data: { text } }] },
      sendToQQ: async (target, msg) => replies.push({ target, msg }),
    });
  }
  await command('78031707', '/心 放下 W1');
  assert.equal(replies.length, 0);
  await command(uid, '/心 放下 W1', 'group');
  assert.doesNotMatch(replies[0].msg, /水洼|路灯/);
  assert.ok(f.read().includes(idea));
  await command(uid, '/心 放下 W1');
  assert.match(replies.at(-1).msg, /已放下/);
  assert.doesNotMatch(f.read(), /W1|水洼|路灯/);
  assert.equal(f.requests.length, 1);
});

for (const phase of ['waiting', 'in-flight']) {
  test('deleting an original clue while ' + phase + ' invalidates the selection', async t => {
    const f = fixture(t);
    f.hold = true;
    f.pair();
    if (phase === 'in-flight') {
      await delay(8);
      assert.equal(f.requests.length, 1);
    }
    f.inspect.prepare('DELETE FROM raw_events WHERE created_at=?').run(start);
    f.deliver?.();
    await f.turn;
    await delay(8);
    assert.equal(f.requests.length, phase === 'waiting' ? 0 : 1);
    assert.doesNotMatch(f.read(), /W1|水洼|路灯/);
  });
}

test('an attempted day is durable even if the bridge loses the permission before receipt', async t => {
  const f = fixture(t);
  f.hold = true;
  f.pair();
  await delay(8);
  assert.equal(f.requests.length, 1);
  f.cfg.agy.quotaRouting.policy = 'api-only';
  f.deliver();
  await f.turn;
  await delay(8);
  f.cfg.agy.quotaRouting.policy = 'api-first';
  f.send(last, f.now + 60_000);
  await delay(8);
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(f.read(), /W1|水洼|路灯/);
});

for (const when of ['before', 'during', 'unrelated']) {
  test('QQ friend recall retires exactly the owner clue even outside recent chat · ' + when, async t => {
    const f = fixture(t);
    const { handleRecallNotice } = createMuxPendingAndNoticeHelpers({
      sqliteMemory: f.db, getSocialV2: () => f.socialV2, canonicalV2Key: k => k,
      convKey: (kind, id, channel) => channel + ':' + kind + ':' + id,
    });
    const recall = event => handleRecallNotice({ notice_type: 'friend_recall', user_id: uid,
      message_id: -193, ...event });
    f.send(first, start, key.slice(3), -193);
    if (when === 'before') recall();
    else {
      recall({ _channel: 'wechat' });
      recall({ user_id: '78031707' });
      recall({ notice_type: 'group_recall', group_id: uid });
      recall({ message_id: 193 });
    }
    f.hold = when === 'during';
    f.send(last, start + day, key, 194);
    await delay(8);
    assert.equal(f.requests.length, when === 'before' ? 0 : 1);
    if (when === 'during') {
      recall();
      assert.equal(f.requests[0].options.signal.aborted, true);
      f.deliver();
    }
    await f.turn;
    assert.equal(f.read().includes(idea), when === 'unrelated');
  });
}

test('QQ recall after writing invalidates only the derived private wish and its pending share', async t => {
  const f = fixture(t);
  f.db.growth.command(key, '开启主动', '', start);
  f.send(first, start, key.slice(3), '311');
  f.send(last, start + day, key, '317');
  await delay(8);
  await f.turn;
  assert.ok(f.read().includes(idea));
  const offer = f.db.growth.offerShare(key, f.now);
  assert.equal(offer?.id, 'W1');
  f.send('下次一起拍月亮吧。', f.now + 10, key, '321');
  assert.match(f.read(), /W2 拍月亮/);
  const g = f.db.growth;
  assert.equal(g.retractWishClue(key, '321'), false);
  assert.equal(g.retractWishClue(key, '311'), true);
  assert.equal(g.retractWishClue(key, '317'), false);
  assert.equal(g.validateShare(key, offer, f.now), false);
  assert.match(f.read(), /W2 拍月亮/);
  assert.ok(!f.read().includes(idea));
  const saved = JSON.parse(f.inspect.prepare('SELECT state FROM personality_growth').get().state);
  assert.equal(saved.heart.wishBook.lastSelfAt, start + day);
  assert.equal(saved.heart.wishDraft.attemptedAt, start + day);
  assert.equal(saved.heart.wishSources, undefined);
});

for (const tail of [last, '我用水彩给银杏叶添了橘色的边。']) {
  test('extra messages in the same pause must not bury eligible material · ' + tail, async t => {
    const f = fixture(t);
    f.pair();
    f.send(tail, f.now + 1);
    await delay(8);
    await f.turn;
    assert.equal(f.requests.length, 1);
    assert.ok(f.read().includes(idea));
    assert.doesNotMatch(f.requests[0].args.at(-1), /银杏/);
  });
}
