import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeDb } from '../src/runtime-db.js';
import { createStudioRequestLedger, studioOrigin } from '../src/studio-request-ledger.js';

const group = { platform: 'qq', kind: 'group', id: 1111 };
const first = { messageId: '-784915', plain: '帮我画一只海鸥', userId: '7328154', seq: 12 };
const source = (target = group, msg = first, body = {}) => studioOrigin(target, { unread: [msg] }, body);
const hash = source().hash;
const invalid = { code: 'invalid_image_request_message' };

test('身份仅取自可信会话、发言者和指令消息，不采纳模型、引用目标或自报账号', () => {
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(source(group, first, { prompt: 'other', model: 'nb3', userId: '99', atUserId: 77,
    replyToMessageId: '882', referenceMessageIds: ['882'] }).hash, hash);
  assert.notEqual(source({ ...group, id: 2222 }).hash, hash);
  assert.notEqual(source(group, { ...first, userId: '123' }).hash, hash);
  assert.notEqual(source(group, { ...first, messageId: '90' }).hash, hash);
  assert.equal(source({ ...group, platform: 'wechat' }), null);
  assert.throws(() => source(group, first, { requestMessageId: '999' }), invalid);
  assert.throws(() => source({ ...group, kind: 'private', id: 101 }, { ...first, userId: '104' }), invalid);
  for (const patch of [{ isSelf: true }, { recalled: true }, { userId: '' }, { messageId: '0' }, { plain: '补发图片' }]) {
    assert.throws(() => source(group, { ...first, ...patch }), invalid);
  }
  assert.throws(() => studioOrigin(group, { unread: [first], recentMessages: [{ ...first, seq: 77 }] }, {}), invalid);
});

test('真实 runtime.db 的两条连接原子防重，重启后处理中按未知处理，持久化不含原文和原始 ID', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ledger-'));
  const dbs = [];
  function open() {
    const runtimeDb = createRuntimeDb({ stateDir: dir });
    dbs.push(runtimeDb);
    return createStudioRequestLedger({ runtimeDb });
  }
  t.after(() => {
    for (const db of dbs) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const a = open(), b = open();
  assert.equal(a.lookup(hash), undefined);
  assert.equal(b.lookup(hash), undefined);
  const claim = a.claim(hash);
  claim.start();
  assert.equal(a.lookup(hash), 'processing');
  assert.equal(b.claim(hash), null);
  assert.equal(b.lookup(hash), 'outcome_unknown');
  dbs[0].close();
  const afterRestart = open();
  assert.equal(afterRestart.lookup(hash), 'outcome_unknown');
  assert.equal(afterRestart.claim(hash), null);
  const rows = dbs[1].getRawDb().prepare('SELECT * FROM studio_request_ledger').all();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['created_at', 'request_hash', 'run', 'status']);
  assert.equal(rows[0].request_hash, hash);
  assert.equal(JSON.stringify(rows).includes(first.plain), false);
  assert.equal(JSON.stringify(rows).includes(first.messageId), false);
});

test('预检可撤销，提交后关闭一律未知，补发只允许从确认未送达更新到终态', () => {
  const db = createRuntimeDb();
  try {
    const ledger = createStudioRequestLedger({ runtimeDb: db });
    const rejected = ledger.claim(hash);
    rejected.finish('stopped');
    rejected.close();
    assert.equal(ledger.lookup(hash), undefined);
    const sent = ledger.claim(hash);
    sent.start();
    sent.finish('not_sent');
    sent.close();
    assert.equal(ledger.lookup(hash), 'not_sent');
    sent.recordDelivery('processing');
    assert.equal(ledger.lookup(hash), 'processing');
    assert.equal(createStudioRequestLedger({ runtimeDb: db }).lookup(hash), 'outcome_unknown');
    assert.throws(() => sent.recordDelivery('processing'), { code: 'image_ledger_unavailable' });
    sent.recordDelivery('delivered');
    sent.finish('outcome_unknown');
    assert.equal(ledger.lookup(hash), 'delivered');
    assert.equal(ledger.claim(hash), null);
    const other = source(group, { ...first, messageId: '55' }).hash;
    const broken = ledger.claim(other);
    broken.start();
    broken.close();
    assert.equal(ledger.lookup(other), 'outcome_unknown');
    assert.equal(ledger.claim(other), null);
  } finally { db.close(); }
});

test('过期原消息不能重提，过期记录清理后旧回调也不能改掉新任务', () => {
  let clock = Date.UTC(2026, 10, 18);
  const now = clock;
  const db = createRuntimeDb();
  try {
    const ledger = createStudioRequestLedger({ runtimeDb: db }, () => clock);
    const old = ledger.claim(hash);
    old.start();
    old.finish('not_sent');
    clock += 29 * 86400_000;
    assert.equal(ledger.lookup(hash), 'not_sent');
    clock += 2 * 86400_000;
    assert.equal(ledger.lookup(hash), undefined);
    for (const time of [now, now / 1000]) {
      assert.throws(() => studioOrigin(group, { unread: [{ ...first, time }] }, {}, clock), invalid);
    }
    const fresh = ledger.claim(hash);
    fresh.start();
    assert.throws(() => old.recordDelivery('processing'), { code: 'image_ledger_unavailable' });
    old.recordDelivery('delivered');
    assert.equal(ledger.lookup(hash), 'processing');
    fresh.finish('stopped');
    assert.equal(ledger.lookup(hash), 'stopped');
  } finally { db.close(); }
});

test('数据库不可用时保守停止，不回退到内存生成', () => {
  const db = createRuntimeDb();
  const ledger = createStudioRequestLedger({ runtimeDb: db });
  assert.equal(ledger.lookup(hash), undefined);
  db.close();
  for (const item of [ledger, createStudioRequestLedger({ runtimeDb: db }), createStudioRequestLedger({ enableFullBridgeRoutes: true })]) {
    assert.throws(() => item.lookup(hash), { code: 'image_ledger_unavailable' });
    assert.throws(() => item.claim(hash), { code: 'image_ledger_unavailable' });
  }
});
