import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

const owner = '73108420', peer = '73108421', dm = 'qq:private:' + owner;
const group = 'qq:group:73108422', wechat = 'wechat:private:' + owner;
const hour = 3600_000, day = 24 * hour;
const start = Date.parse('2026-12-14T21:15:00+08:00');
const photo = ['我喜欢拍下雨时路灯的倒影。', '今晚踩碎了一盏水里的月亮，手机没来得及拍。'];
const ripples = '我喜欢路灯倒影上的金色涟漪。';
const reflection = '我喜欢拍雨后水洼里的月亮倒影。';
const paint = ['最近喜欢用水彩画金色银杏叶', '我用水彩给银杏叶添了橘色的边'];
const dream = '我想在雨后用尾巴让水洼里的路灯和月亮一起晃起来。';
const reply = JSON.stringify({ wish: dream });
const privateText = /我喜欢拍下雨时|踩碎了一盏|手机没来得及|73108420|薄荷脆饼/;

// The clock, model and permissions are local to one engine. Yield to its zero-delay
// timer and promise continuations without advancing the simulated calendar.
async function settle() {
  await setImmediate();
  await setTimeout(5);
}

function fixture(t, { growth = true, share = true, legacy = false, run = async () => reply } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'hk-wish-journal-'));
  let memory;
  const f = {
    now: start, currentOwner: owner, allowed: true, busy: false, calls: [],
    get memory() { return memory; },
    get g() { return memory.growth; },
    restart(old = false) {
      memory?.close();
      memory = createSqliteMemoryEngine({
        stateDir, getOwnerQq: () => f.currentOwner, getOwnerWechatId: () => owner,
        wishRuntime: old ? null : {
          enabled: () => f.allowed, busy: () => f.busy, now: () => f.now, delayMs: 0,
          async run(args) { f.calls.push(args); return run(args); },
        },
      });
    },
    command(action, item = '', scope = dm) { return f.g.command(scope, action, item, f.now); },
    send(text, ts, fields = {}) {
      f.now = ts;
      memory.recordEvent({ scope: dm, userId: owner, nickname: '薄荷脆饼', habitEvidence: true, ts, text, ...fields });
    },
    pair(lines = photo, at = start, fields = {}) {
      f.send(lines[0], at, fields);
      f.send(lines[1], at + day, fields);
    },
    wishes() {
      const ui = f.g.getUiSnapshot({ nowMs: f.now });
      assert.ok(ui.ok && !ui.unavailable && ui.state);
      return ui.state.wishDetails;
    },
    // Ordinary message history is intentionally retained. Only inspect the
    // separate growth journal for copies of private text or discarded drafts.
    saved(scope = dm) {
      const db = new DatabaseSync(join(stateDir, 'memory-v2.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT state FROM personality_growth WHERE scope=?').get(scope)?.state; }
      finally { db.close(); }
    },
  };
  t.after(() => {
    memory?.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 4 });
  });
  f.restart(legacy);
  if (growth) {
    assert.match(f.command('开启'), /已开启/);
    if (share) assert.match(f.command('开启主动'), /已允许/);
  }
  return f;
}

test('同日发出、延迟至午夜后才入库的消息不算第二天，延迟回放也不补采', async t => {
  const f = fixture(t);
  const midnight = Date.parse('2026-12-15T00:00:00+08:00');
  f.send(photo[0], midnight - 3_000, { sourceSentAt: midnight - 3_000 });
  f.send(photo[1], midnight + 1_000, { sourceSentAt: midnight - 2_000 });
  await settle();
  assert.equal(f.calls.length, 0);
  f.send('我喜欢路灯倒影上的金色涟漪。', midnight + 800_000, { sourceSentAt: midnight + 60_000 });
  await settle();
  assert.equal(f.calls.length, 0);
  f.send('我喜欢路灯倒影上的金色涟漪。', midnight + 900_000, { sourceSentAt: midnight + 899_000 });
  await settle();
  assert.equal(f.calls.length, 1);
});

test('同一 UTC 日期跨北京时间两天，异步构思只用关键词，私聊重启仍可查看', async t => {
  const f = fixture(t);
  f.send(photo[0], start);
  f.send(photo[0], start + 1);
  await settle();
  assert.equal(f.calls.length, 0);
  f.restart();
  f.send(photo[1], start + 10 * hour);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
  await settle();
  assert.equal(f.calls.length, 1);
  const [{ scope, prompt, signal }] = f.calls;
  assert.equal(scope, dm);
  assert.ok(signal instanceof AbortSignal);
  assert.match(prompt, /路灯/);
  assert.match(prompt, /月亮/);
  assert.doesNotMatch(prompt, privateText);
  assert.doesNotMatch(f.saved(), privateText);
  const [w] = f.wishes();
  assert.deepEqual(f.wishes(), [{ id: 'W1', text: dream, topic: '摄影', source: 'self',
    origin: 'helium-low', createdAt: f.now, remindedAt: 0, engagedAt: 0 }]);
  assert.equal(f.g.snapshot(dm, f.now, f.now).interaction.wish, false);
  assert.equal(f.g.snapshot(dm, f.now).pendingTopic, '');
  assert.deepEqual(f.memory.listPromises({ scope: dm }), []);
  f.restart();
  assert.deepEqual(f.wishes(), [w]);
  const journal = f.command('心愿');
  assert.ok(journal.includes(dream));
  assert.match(journal, /我的想法.*未约定/);
  assert.match(journal, /放下 W1/);
  for (const scope of [wechat, group, 'qq:private:' + peer]) {
    assert.ok(!f.command('心愿', '', scope).includes(dream));
  }
  assert.ok(!JSON.stringify(f.g.profiles()).includes(dream));
  assert.equal(f.calls.length, 1);
});

test('单开成长能记心愿，主动分享须另行同意，只有正确的一次送达才记回执', async t => {
  const f = fixture(t, { share: false });
  f.pair();
  await settle();
  assert.equal(f.wishes()[0]?.text, dream);
  assert.equal(f.g.offerShare(dm, f.now), null);
  f.command('开启主动');
  const card = f.g.offerShare(dm, f.now);
  assert.equal(card?.source, 'self');
  assert.equal(card.origin, 'helium-low');
  assert.equal(card.text, dream);
  assert.match(card.prompt, /第一人称/);
  assert.doesNotMatch(card.prompt, privateText);
  assert.ok(f.g.validateShare(dm, card, f.now));
  assert.equal(f.g.acknowledgeShare(wechat, card, [dream], f.now), false);
  for (const messages of [[], ['摄影'], ['月亮真圆'], ['你答应过我，' + dream]]) {
    assert.equal(f.g.acknowledgeShare(dm, card, messages, f.now), false);
  }
  assert.equal(f.wishes()[0].remindedAt, 0);
  const delivered = ++f.now;
  assert.ok(f.g.acknowledgeShare(dm, card, [dream], delivered));
  assert.equal(f.g.acknowledgeShare(dm, card, [dream], delivered), false);
  f.restart();
  assert.equal(f.wishes()[0].remindedAt, delivered);
  assert.equal(f.g.offerShare(dm, delivered + 8 * day), null);
  assert.match(f.command('完成', 'W1'), /已完成/);
  f.restart();
  assert.deepEqual(f.wishes(), []);
  assert.deepEqual(f.memory.listPromises({ scope: dm }), []);
});

test('放下只针对自己的编号，不撤销同题邀请，也不核销真实承诺', async t => {
  const f = fixture(t);
  f.pair();
  await settle();
  const pending = f.g.offerShare(dm, f.now);
  assert.equal(pending?.id, 'W1');
  f.send('下次一起拍日出吧', f.now + 1);
  f.send('我答应你明天送修相机', f.now + 1);
  const commitments = f.memory.listPromises({ scope: dm });
  assert.equal(commitments.length, 1);
  const [own, joint] = f.wishes();
  assert.equal(joint.source, 'shared');
  assert.equal(joint.text, '拍日出');
  for (const key of ['摄影', joint.id, 'W999']) {
    assert.doesNotMatch(f.command('放下', key), /已放下/);
    assert.deepEqual(f.wishes(), [own, joint]);
  }
  assert.match(f.command('放下', 'W1'), /已放下/);
  assert.equal(f.g.acknowledgeShare(dm, pending, [dream], f.now), false);
  f.restart();
  assert.deepEqual(f.wishes(), [joint]);
  assert.ok(!f.saved().includes(dream));
  assert.match(f.command('完成', joint.id), /已完成/);
  assert.deepEqual(f.wishes(), []);
  assert.deepEqual(f.memory.listPromises({ scope: dm }), commitments);
});

test('即便运行时放行，群、白名单私聊、微信和非本人原文也不能为 QQ 主人构思', async t => {
  const f = fixture(t);
  f.command('本群开启', '', group);
  f.command('开启', '', wechat);
  f.command('开启主动', '', wechat);
  const sources = [{ scope: group }, { scope: 'qq:private:' + peer, userId: peer }, { scope: wechat },
    { userId: peer }, { userId: 'QQ' + owner }, { isSelf: true }, { habitEvidence: false }, { habitEvidence: undefined }];
  for (const [i, text] of photo.entries()) {
    for (const [j, source] of sources.entries()) f.send(text, start + i * day + j, source);
  }
  await settle();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
  assert.equal(f.saved('qq:private:' + peer), undefined);
  assert.equal(JSON.parse(f.saved(group)).heart, undefined);
  assert.doesNotMatch(f.saved(wechat), /helium-low/);
  f.send(photo[1], f.now + 1);
  await settle();
  assert.equal(f.calls.length, 0, '外部线索不能和主人私聊的一句话拼接');
});

test('转述、引用、指令、承诺和重复旧线索都不能作为跨日新材料', async t => {
  const f = fixture(t);
  f.send(photo[0], start);
  for (const [i, text] of [photo[0], '朋友说' + photo[1], '转述一下，' + photo[1], '引用：' + photo[1],
    '/心 ' + photo[1], '我答应你明天拍下水里月亮的倒影'].entries()) {
    f.send(text, start + day + i);
    await settle();
    assert.equal(f.calls.length, 0, text);
  }
  assert.deepEqual(f.wishes(), []);
  assert.equal(f.memory.listPromises({ scope: dm }).length, 1);
});

test('未授权、暂停、运行时禁用、停用主题期间的线索不在恢复后补采', async t => {
  const f = fixture(t, { growth: false });
  f.pair();
  await settle();
  assert.equal(f.saved(), undefined);
  f.command('开启');
  f.command('开启主动');
  f.command('暂停');
  f.pair(photo, start + 2 * day);
  await settle();
  f.command('开启');
  f.allowed = false;
  f.pair(photo, start + 4 * day);
  await settle();
  f.allowed = true;
  f.command('停用', '摄影');
  f.pair(photo, start + 6 * day);
  await settle();
  f.command('恢复', '摄影');
  f.send(photo[1], start + 8 * day);
  await settle();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
  assert.equal(f.g.offerShare(dm, f.now), null);
});

test('同一天的新材料不能构成跨日线索，满三十个北京时间自然日的旧材料失效', async t => {
  const f = fixture(t);
  f.send(photo[0], start);
  f.send(photo[1], start + hour);
  await settle();
  assert.equal(f.calls.length, 0);
  f.send(ripples, start + 30 * day - 11 * hour);
  await settle();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
});

test('停用摄影时，相机和摄影主题不能借日常物件触发构思', async t => {
  const f = fixture(t);
  assert.match(f.command('停用', '摄影'), /已停用/);
  f.pair(['我喜欢摄影时路灯的倒影', '我用相机抓住了月亮和路灯的倒影']);
  await settle();
  assert.equal(f.calls.length, 0);
  assert.equal(JSON.parse(f.saved()).heart.wishDraft?.refs?.length || 0, 0);
});

for (const mode of ['撤销摄影', '全局暂停']) {
  test(mode + ' 清除未成熟的线索，重新开启不能补采', async t => {
    const f = fixture(t);
    f.send(photo[0], start);
    assert.equal(JSON.parse(f.saved()).heart.wishDraft.refs.length, 1);
    if (mode === '撤销摄影') assert.match(f.command('撤销', '摄影'), /已撤销/);
    else {
      f.g.updateConfig({ enabled: false });
      f.g.updateConfig({ enabled: true });
    }
    f.restart();
    f.send(photo[1], start + day);
    await settle();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.wishes(), []);
  });
}

test('明确撤回自己的话时撤掉当轮素材，包含容易被误当成转述的拒绝句', async t => {
  const f = fixture(t);
  for (const [i, text] of ['我撤回刚才说的话', '刚才说的不要记', '别把刚才的话记成心愿', '别再说我喜欢路灯倒影了'].entries()) {
    f.pair(photo, start + 2 * i * day);
    f.send(text, f.now + 1);
    await settle();
    assert.equal(f.calls.length, 0, text);
    assert.equal(JSON.parse(f.saved()).heart.wishDraft.refs.length, 0, text);
  }
});

test('自主心愿中不能把主人说成发过誓或作出保证，拒绝错误送达回执', async t => {
  const f = fixture(t);
  f.pair();
  await settle();
  const card = f.g.offerShare(dm, f.now);
  assert.ok(card?.origin === 'helium-low');
  for (const prefix of ['你保证会陪我去拍月亮的。', '你发誓会陪我去拍月亮。', '主人向我许下过诺言。']) {
    assert.equal(f.g.acknowledgeShare(dm, card, [prefix, dream], f.now), false);
  }
  assert.equal(f.wishes()[0].remindedAt, 0);
  assert.equal(f.g.acknowledgeShare(dm, card, [dream], f.now), true);
});

test('只有成熟的兴趣类别时不生成固定心愿，也不把固定灵感当作分享候选', async t => {
  const f = fixture(t);
  f.pair(['我喜欢摄影', '我最近喜欢摄影']);
  await settle();
  assert.ok(f.g.snapshot(dm, f.now).interests.includes('摄影'));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
  assert.equal(f.g.offerShare(dm, f.now), null);
});

for (const [kind, run] of [
  ['主动放弃', async () => '{"wish":null}'],
  ['残缺响应', async () => reply.slice(0, -1)],
  ['伪造邀请', async () => JSON.stringify({ wish: '我想让你陪我在路灯旁拍下月亮的倒影。' })],
  ['无关想法', async () => JSON.stringify({ wish: '我想把一小朵云缝在毛线围巾的末尾。' })],
  ['模型异常', async () => { throw new Error('模拟失败'); }],
]) {
  test(kind + '时既不写入心愿，也不改用固定文案或自动重试', async t => {
    const f = fixture(t, { run });
    f.pair();
    await settle();
    assert.equal(f.calls.length, 1);
    f.restart();
    assert.deepEqual(f.wishes(), []);
    assert.equal(f.g.offerShare(dm, f.now), null);
    assert.doesNotMatch(f.saved(), /尾巴让水洼|陪我在路灯|毛线围巾|模拟失败|光影相册/);
    assert.deepEqual(f.memory.listPromises({ scope: dm }), []);
    assert.equal(f.calls.length, 1);
  });
}

test('空结果也消耗当日尝试，重启不能重试，次日新材料允许再试', async t => {
  let tries = 0;
  const f = fixture(t, { run: async () => ++tries === 1 ? '{"wish":null}' : reply });
  f.pair();
  await settle();
  assert.equal(f.calls.length, 1);
  f.restart();
  f.send(ripples, start + day + hour);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.wishes(), []);
  f.send(reflection, start + day + 13 * hour);
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.wishes()[0]?.text, dream);
});

test('已尝试的两条线索换日原样重放或调换顺序都不再触发', async t => {
  const f = fixture(t, { run: async () => '{"wish":null}' });
  f.pair();
  await settle();
  assert.equal(f.calls.length, 1);
  f.restart();
  for (const [i, text] of [photo[1], photo[0], photo[1]].entries()) {
    f.send(text, start + (i + 2) * day);
    await settle();
    assert.equal(f.calls.length, 1, text);
  }
  assert.deepEqual(f.wishes(), []);
});

test('放下并重启不重置七天间隔，满七天后新主题使用下一个编号', async t => {
  const painting = '我想用尾巴蘸着橘色水彩给蓝色的蝴蝶印一圈小脚印。';
  const f = fixture(t, { run: async ({ prompt }) => prompt.includes('银杏') ? JSON.stringify({ wish: painting }) : reply });
  f.pair();
  await settle();
  assert.match(f.command('放下', 'W1'), /已放下/);
  f.restart();
  f.pair(paint, start + 6 * day);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.wishes(), []);
  f.send('我把银杏叶画成了蓝色的蝴蝶', start + 8 * day);
  await settle();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.wishes().map(w => [w.id, w.text]), [['W2', painting]]);
});

test('已有旧版个人想法、共同邀请和回执跨版本保留，新增心愿不覆盖旧条目', async t => {
  const f = fixture(t, { legacy: true });
  f.pair(['我喜欢玩游戏', '我喜欢玩游戏']);
  const card = f.g.offerShare(dm, f.now);
  assert.equal(card?.text, '设计一个小游戏');
  assert.ok(f.g.acknowledgeShare(dm, card, [card.text], f.now));
  f.send('下次一起看电影吧', f.now + 1);
  const old = f.wishes();
  assert.deepEqual(old.map(w => w.source), ['self', 'shared']);
  f.restart();
  assert.deepEqual(f.wishes(), old);
  f.pair(photo, start + 7 * day);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.wishes().slice(0, 2), old);
  assert.equal(f.wishes()[2]?.text, dream);
  assert.equal(f.wishes()[2]?.id, 'W3');
});

test('已有三条未完成的旧想法时不消耗构思次数，完成一条才能再写', async t => {
  const f = fixture(t, { legacy: true });
  for (const [i, text] of ['我喜欢玩游戏', '我喜欢看电影', '我最近喜欢看动漫'].entries()) {
    f.pair([text, text], start + i * 7 * day);
  }
  assert.deepEqual(f.wishes().map(w => w.source), ['self', 'self', 'self']);
  f.restart();
  f.pair(photo, start + 21 * day);
  await settle();
  assert.equal(f.calls.length, 0);
  assert.match(f.command('完成', 'W1'), /已完成/);
  f.pair(photo, start + 23 * day);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.wishes().map(w => w.id), ['W2', 'W3', 'W4']);
});

test('对话正忙时不启动，已过十分钟的排队任务不补做', async t => {
  const f = fixture(t);
  f.busy = true;
  f.pair();
  await settle();
  assert.equal(f.calls.length, 0);
  f.restart();
  f.busy = false;
  f.send(ripples, start + 2 * day);
  f.now += 601_000;
  await settle();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.wishes(), []);
});

test('排队后临时失去授权不占用当天尝试，恢复权限且有新材料时可继续', async t => {
  const f = fixture(t);
  f.pair();
  f.allowed = false;
  await settle();
  assert.equal(f.calls.length, 0);
  f.allowed = true;
  f.send(reflection, f.now + 60_000);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.wishes()[0]?.text, dream);
});

test('草拟期间普通互动和关闭主动都能保留，成功写回不会覆盖新状态', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, { run: () => pending.promise });
  f.pair();
  await settle();
  assert.equal(f.calls.length, 1);
  f.send('我到家了', f.now + 1);
  f.command('关闭主动');
  const current = f.g.snapshot(dm, f.now, f.now);
  assert.ok(current.interaction.cues.includes('到家报平安'));
  pending.resolve(reply);
  await settle();
  f.restart();
  assert.equal(f.wishes()[0]?.text, dream);
  assert.deepEqual(f.g.snapshot(dm, f.now, f.now), current);
  assert.equal(f.g.offerShare(dm, f.now), null);
});

for (const [kind, interrupt, abort] of [
  ['暂停又开启', f => { f.command('暂停'); f.command('开启'); }, true],
  ['清空', f => f.command('清空', '确认'), true],
  ['级联删除私聊', f => f.memory.deleteProfile({ groupId: 'private', userId: owner, cascade: true }), true],
  ['关闭再启动', f => f.restart(), true],
  ['更换主人账号', f => { f.currentOwner = peer; }, false],
  ['临时失去运行权限', f => { f.allowed = false; }, false],
  ['回执晚于两分钟', f => { f.now += 120_001; }, false],
  ['主人明确放弃', f => f.send('我不想再拍月亮了', f.now + 1), true],
  ['有新线索取代旧线索', f => f.send(ripples, f.now + 1), false],
]) {
  test('构思中' + kind + '，迟到的有效答复不得写回', async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, { run: () => pending.promise });
    f.pair();
    await settle();
    assert.equal(f.calls.length, 1);
    const [{ signal }] = f.calls;
    assert.equal(signal.aborted, false);
    interrupt(f);
    if (abort) assert.ok(signal.aborted);
    const after = f.saved();
    pending.resolve(reply);
    await settle();
    f.allowed = true;
    f.currentOwner = owner;
    f.restart();
    assert.equal(f.saved(), after);
    if (kind === '清空' || kind === '级联删除私聊') assert.equal(f.saved(), undefined);
    else assert.deepEqual(f.wishes(), []);
    assert.equal(f.calls.length, 1);
  });
}
