import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { makePlatformKey } from '../src/platform-key.js';

const owner = '10001', friend = '10002';
const dm = makePlatformKey('qq', 'private', owner);
const group = makePlatformKey('qq', 'group', '20001');
const other = makePlatformKey('qq', 'group', '20002');
const start = Date.UTC(2026, 1, 1, 8), day = 86_400_000;

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-growth-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => owner });
  t.after(() => {
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const say = (scope, text, ts, userId = owner) =>
    mem.recordEvent({ scope, userId, text, ts, habitEvidence: true });
  return { mem, growth: mem.growth, say };
}

test('仅显式启用主人私聊和指定 QQ 群，群内不同人可共同积累，其他会话不参与', t => {
  const { growth, say } = fixture(t);
  for (const key of [dm, group, other]) assert.equal(growth.snapshot(key), null);
  growth.command(dm, '开启', '', start);
  assert.equal(growth.snapshot(group), null);
  growth.command(group, '本群开启', '', start);
  assert.match(growth.command(group, '联动'), /不与私聊/);
  const friendDm = makePlatformKey('qq', 'private', friend);
  assert.match(growth.command(friendDm, '开启'), /仅支持/);
  const now = start + day;
  for (const ts of [start, now]) {
    say(dm, '下次一起拍照', ts);
    say(group, '吉他，群内原文', ts, ts === start ? owner : friend);
    say(other, '我在做饭', ts, friend);
  }
  const priv = growth.snapshot(dm, now);
  const pub = growth.snapshot(group, now);
  for (const v of [priv, pub]) {
    assert.equal(v.enabled, true);
    assert.equal(v.linked, false);
  }
  assert.deepEqual(priv.interests, ['摄影']);
  assert.equal(priv.pendingTopic, '摄影');
  assert.deepEqual(pub.interests, ['音乐']);
  assert.equal(pub.pendingTopic, '');
  assert.doesNotMatch(JSON.stringify(pub), /群内原文|10001|10002/);
  assert.match(growth.hint(dm, '拍照', now, now), /摄影/);
  assert.match(growth.hint(group, '吉他', now, now), /本群氛围.*音乐/);
  assert.equal(growth.hint(group, '拍照', now, now), '');
  assert.equal(growth.hint(dm, '吉他', now, now), '');
  for (const key of [other, friendDm, 'wechat:group:20001']) {
    assert.equal(growth.snapshot(key, now), null);
    assert.equal(growth.hint(key, '做饭', now, now), '');
  }
});

test('即使另一群已有独立档案，同一好友在两群的发言也不合并', t => {
  const { growth, say } = fixture(t);
  const now = start + day;
  for (const key of [group, other]) growth.command(key, '本群开启', '', start);
  say(group, '拍照', start, friend);
  say(other, '拍照', now, friend);
  for (const key of [group, other]) assert.deepEqual(growth.snapshot(key, now).interests, []);
  say(group, '拍照', now, friend);
  assert.deepEqual(growth.snapshot(group, now).interests, ['摄影']);
  assert.equal(growth.hint(other, '拍照', now, now), '');
  growth.command(other, '清空', '确认', now);
  assert.match(growth.hint(group, '拍照', now, now), /摄影/);
});

for (const [target, kept] of [[group, dm], [dm, group]]) {
  test(`撤销、暂停和清空 ${target} 不影响另一会话的同名兴趣`, t => {
    const { growth, say } = fixture(t);
    growth.command(dm, '开启', '', start);
    growth.command(group, '本群开启', '', start);
    const now = start + day;
    for (const key of [dm, group]) {
      say(key, '拍照和听歌', start);
      say(key, '拍照和听歌', now);
      assert.deepEqual(growth.snapshot(key, now).interests, ['摄影', '音乐']);
    }
    const before = growth.snapshot(kept, now, now);
    growth.command(target, '撤销', '摄影', now);
    assert.deepEqual(growth.snapshot(target, now).interests, ['音乐']);
    assert.deepEqual(growth.snapshot(kept, now, now), before);
    growth.command(target, '暂停', '', now);
    assert.equal(growth.snapshot(target, now).enabled, false);
    say(target, '做饭', now + 1);
    assert.equal(growth.snapshot(target, now + 1).evidence.美食, undefined);
    assert.deepEqual(growth.snapshot(kept, now + 1, now), before);
    growth.command(target, '清空', '确认', now + 2);
    assert.equal(growth.snapshot(target, now + 2), null);
    assert.deepEqual(growth.snapshot(kept, now + 2, now), before);
    assert.match(growth.hint(kept, '拍照', now + 2, now), /摄影/);
  });
}

test('相识纪念只在私聊中使用私称，群内使用本群昵称或用户编号', t => {
  const { mem, say } = fixture(t);
  for (const scope of [dm, group, other]) say(scope, '初次见面', start);
  mem.upsertProfile({ groupId: '20001', userId: owner, nickname: '群内小橘', nowMs: start });
  // 先建立群档案，再修改私称，覆盖群档案里同步缓存 dm_* 字段的真实路径。
  mem.upsertProfile({
    groupId: 'private', userId: owner, dmNickname: '私下小桃', dmSummary: '私聊专属摘要', nowMs: start,
  });
  const prompt = scope => mem.buildPromptInjection({ scope, speakerId: owner, nowMs: start + 99 * day });
  assert.match(prompt(dm), /\[相识纪念\].*私下小桃认识的第 100 天/);
  const named = prompt(group), unnamed = prompt(other);
  assert.match(named, /\[相识纪念\].*群内小橘认识的第 100 天/);
  assert.match(unnamed, /\[相识纪念\].*10001认识的第 100 天/);
  assert.doesNotMatch(named + unnamed, /私下小桃|私聊专属摘要/);
  assert.doesNotMatch(unnamed, /群内小橘/);
});
