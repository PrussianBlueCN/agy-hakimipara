import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { fresh, date } from '../src/memory/hakimi-heart-engine.js';
import { heartCommand, heartView, heartWake, isHeartData, mergeHeart, observeHeart } from '../src/memory/heart-persona.js';

const t = Date.parse('2026-11-10T18:00:00+08:00'), day = 86_400_000;
const id = '80992', dm = 'qq:private:' + id, group = 'qq:group:' + id, wx = 'wechat:private:' + id;
const row = () => ({ enabled: true, linked: false, day: date(t), count: 1, evidence: {}, blocked: [], history: [] });

function fixture(testContext) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-persona-'));
  const open = () => createSqliteMemoryEngine({ stateDir, getOwnerQq: () => id, getOwnerWechatId: () => id });
  let mem = open();
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  testContext.after(() => {
    mem.close();
    db.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  mem.growth.command(dm, '开启', '', t);
  return {
    restart() { mem.close(); mem = open(); },
    get growth() { return mem.growth; },
    get promises() { return mem.listPromises({ scope: dm }); },
    raw(scope = dm) { return JSON.parse(db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(scope).state); },
    view(nowMs = t) { return mem.growth.getUiSnapshot({ nowMs }).state; },
    send(text, ts = t, fields = {}) {
      mem.recordEvent({ scope: dm, text, ts, userId: id, habitEvidence: true, ...fields });
    },
  };
}

test('首条含未来时间的私聊不会经旧成长字段变成共同心愿', context => {
  const f = fixture(context);
  const texts = ['下次我自己去拍月亮', '改天帮我看看相机参数', '下次不想拍月亮了', '下次拍照', '她说下次一起拍照',
    '引用 下次一起拍照', '/心 下次一起拍照', '如果下次一起拍照', '下次和同事一起拍照'];
  for (const [i, text] of texts.entries()) {
    f.send(text, t + i);
    const s = f.raw();
    assert.ok(!s.pending && !s.last?.wish, text);
    assert.deepEqual(f.view(t + i).wishDetails, [], text);
    assert.ok(!f.growth.snapshot(dm, t + i, t + i).interaction?.wish, text);
    assert.doesNotMatch(JSON.stringify(s), /记下一件想一起做的事|共同心愿/);
  }
  f.restart();
  assert.deepEqual(f.view(t + day).wishes, []);
});

test('旧心愿未约定，和同类别的具体邀请并存后有独立编号，可单独完成', () => {
  const s = mergeHeart(row(), { ...fresh(t), wishes: ['摄影'] }, t);
  assert.match(heartCommand(s, '心愿', '', t), /旧心愿.*来源未明.*摄影/);
  assert.equal(heartWake(s, { reason: 'proactiveCheck' }, t + 4 * day, { share: true }), '');
  observeHeart(s, '下次一起拍月亮吧', t + 1000);
  const view = heartView(s, t + 1000);
  const shared = view.wishDetails.find(w => w.source === 'shared');
  const legacy = structuredClone(view.wishDetails.find(w => w.source === 'legacy'));
  assert.match(shared.id, /^W\d+$/);
  assert.match(legacy.id, /^W\d+$/);
  assert.notEqual(legacy.id, shared.id);
  assert.deepEqual(view.wishes, ['摄影']);
  assert.equal(shared.text, '拍月亮');
  view.wishDetails[0].source = 'self';
  assert.equal(heartView(s, t + 1000).wishDetails[0].source, 'legacy');
  const before = structuredClone(s);
  const question = heartCommand(s, '完成', '摄影', t + 2000);
  assert.match(question, /按编号/);
  assert.ok(question.includes(legacy.id) && question.includes(shared.id));
  assert.deepEqual(s, before);
  assert.match(heartCommand(s, '完成', shared.id.toLowerCase(), t + 2000), /已完成/);
  assert.deepEqual(heartView(s, t + 2000).wishDetails, [legacy]);
  assert.match(heartCommand(s, '完成', '摄影', t + 3000), /已完成/);
  assert.deepEqual(heartView(s, t + 3000).wishDetails, []);
});

test('自主愿望在没有主动发送权限时也能形成，独立于主人许下的明确承诺', context => {
  const f = fixture(context);
  f.send('我喜欢玩游戏');
  f.send('我喜欢玩游戏', t + 60000);
  assert.deepEqual(f.view().wishDetails, []);
  f.send('我喜欢玩游戏', t + day);
  const [own] = f.view(t + day).wishDetails;
  assert.equal(own.source, 'self');
  assert.match(own.text, /设计.*小游戏/);
  assert.equal(own.remindedAt, 0);
  assert.equal(f.growth.getUiSnapshot({ nowMs: t + day }).config.share, false);
  assert.ok(!f.growth.snapshot(dm, t + day, t + day).interaction.wish);
  assert.equal(f.growth.snapshot(dm, t + day).pendingTopic, '');
  assert.deepEqual(f.promises, []);
  f.send('下次一起玩游戏吧', t + day + 1);
  const { wishDetails } = f.view(t + day + 1);
  const shared = wishDetails.find(w => w.source === 'shared');
  assert.equal(wishDetails.length, 2);
  assert.deepEqual(f.promises, []);
  const display = f.growth.command(dm, '心愿', '', t + day + 1);
  assert.match(display, /我的想法（未约定）.*设计.*小游戏/);
  assert.match(display, /共同心愿.*玩游戏/);
  assert.ok(display.includes(own.id) && display.includes(shared.id));
  assert.match(f.growth.command(dm, '状态', '', t + day + 1), /我的想法（未约定）.*游戏/);
  f.send('我答应你明天把设计好的小游戏发给你', t + day + 2);
  const commitments = f.promises;
  assert.equal(commitments.length, 1);
  assert.equal(commitments[0].actor, 'owner');
  assert.deepEqual(f.view(t + day + 2).wishDetails, wishDetails);
  f.restart();
  assert.deepEqual(f.view(t + day + 3).wishDetails, wishDetails);
  const before = f.raw();
  assert.match(f.growth.command(dm, '完成', '游戏', t + day + 4), /按编号/);
  assert.deepEqual(f.raw(), before);
  assert.match(f.growth.command(dm, '完成', own.id, t + day + 5), /已完成/);
  assert.deepEqual(f.view(t + day + 5).wishDetails, [shared]);
  assert.deepEqual(f.promises, commitments);
});

test('只有主人原私聊的直接文本可以形成该私聊的心愿，不向群和其他平台透出', context => {
  const f = fixture(context);
  f.growth.command(group, '本群开启', '', t);
  f.growth.command(wx, '开启', '', t);
  for (const fields of [{ isSelf: true }, { habitEvidence: false }, { userId: '80993' }, { scope: group }]) {
    f.send('下次一起拍月亮', t + 1, fields);
  }
  assert.deepEqual(f.view(t + 1).wishDetails, []);
  assert.ok(!f.raw(group).heart);
  f.send('下次一起看《星际穿越》吧', t + 2);
  assert.match(f.growth.command(dm, '心愿', '', t + 3), /共同心愿.*星际穿越/);
  assert.doesNotMatch(f.growth.command(wx, '心愿', '', t + 3), /星际穿越/);
  assert.doesNotMatch(f.growth.command(group, '心愿', '', t + 3), /星际穿越/);
  assert.doesNotMatch(JSON.stringify(f.growth.profiles()), /星际穿越|wishBook|wishDetails/);
  assert.doesNotMatch(JSON.stringify(f.raw()), /下次一起看|一起拍月亮/);
});

test('同类别中点名一件只取消该项，停用整个类别才清理所有相关愿望', context => {
  const f = fixture(context);
  f.send('下次一起拍月亮');
  f.send('下次一起拍日出', t + 1);
  assert.equal(f.view(t + 1).wishDetails.length, 2);
  f.send('别再提拍月亮了', t + 2);
  assert.deepEqual(f.view(t + 2).wishDetails.map(w => w.text), ['拍日出']);
  assert.deepEqual(f.view(t + 2).blocked, []);
  f.send('别再提摄影', t + 3);
  assert.deepEqual(f.view(t + 3).wishDetails, []);
  assert.deepEqual(f.view(t + 3).blocked, ['摄影']);
  f.growth.command(dm, '恢复', '摄影', t + 4);
  f.send('下次一起拍日出', t + 5);
  assert.match(f.growth.command(dm, '撤销', '摄影', t + 6), /已撤销/);
  assert.deepEqual(f.view(t + 6).wishDetails, []);
});

test('私聊扩展主题可暂停、恢复、撤销和停用，不会复活旧条目或跨群停用', context => {
  const f = fixture(context);
  f.growth.command(group, '本群开启', '', t);
  for (const [idx, [topic, text]] of [['动画', '看动画'], ['游戏', '玩游戏'], ['电影', '看电影']].entries()) {
    const now = t + idx * day;
    f.send('下次一起' + text, now);
    assert.deepEqual(f.view(now).wishes, [topic]);
    f.growth.command(dm, '暂停', '', now + 1);
    f.send('下次一起拍月亮', now + 2);
    f.growth.command(dm, '开启', '', now + 3);
    assert.deepEqual(f.view(now + 3).wishes, [topic]);
    assert.match(f.growth.command(dm, '停用', topic, now + 4), /已停用/);
    f.send('下次一起' + text, now + 5);
    assert.deepEqual(f.view(now + 5).wishes, []);
    assert.deepEqual(f.growth.snapshot(group, now + 5).blocked, []);
    f.growth.command(dm, '恢复', topic, now + 6);
    assert.deepEqual(f.view(now + 6).wishes, []);
    f.send('下次一起' + text, now + 7);
    assert.deepEqual(f.view(now + 7).wishes, [topic]);
    f.growth.command(dm, '撤销', topic, now + 8);
    assert.deepEqual(f.view(now + 8).wishDetails, []);
  }
});

test('直接调用观察接口也会同步撤销旧类别和新明细，保留其他类别', () => {
  const s = row();
  observeHeart(s, '下次一起拍月亮', t);
  observeHeart(s, '改天一起听音乐', t + 1);
  observeHeart(s, '别再提摄影', t + 2);
  assert.equal(isHeartData(s.heart), true);
  assert.deepEqual(heartView(s, t + 2).wishes, ['音乐']);
  assert.deepEqual(heartView(s, t + 2).wishDetails.map(w => w.text), ['听音乐']);
});

test('来源或内容被篡改的心愿资料无法载入，不降级成看似正常的旧档', () => {
  const s = row();
  observeHeart(s, '下次一起拍月亮', t);
  assert.equal(isHeartData(s.heart), true);
  s.heart.wishBook.items[0].source = 'promise';
  assert.equal(isHeartData(s.heart), false);
  assert.throws(() => mergeHeart(s, null, t), /无法合并/);
  assert.equal(s.heart.wishBook.items[0].source, 'promise');
});
