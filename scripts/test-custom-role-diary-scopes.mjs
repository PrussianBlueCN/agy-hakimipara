import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { normalizeRoleBondPeerKey } from '../src/memory/role-bond-diary.js';

const roleName = '云朵猫';
const owner = '10001', friend = '10002', wxOwner = '10003';
const dm = { scope: `qq:private:${owner}`, userId: owner };
const a = { scope: 'qq:group:20001', userId: owner };
const b = { scope: 'qq:group:20002', userId: owner };
const c = { scope: a.scope, userId: friend };
const wx = { scope: 'wechat:group:20001', userId: owner };

function fixture(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-diary-scopes-'));
  const open = () => createSqliteMemoryEngine({
    stateDir, getRoleName: () => roleName, getOwnerQq: () => owner, getOwnerWechatId: () => wxOwner, ...options,
  });
  let mem = open();
  t.after(() => {
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { mem, reopen() { mem.close(); mem = open(); return mem; } };
}

function save(mem, target, label) {
  const text = `[专属称呼: ${label}称呼][羁绊印象: ${label}印象][手账: ${label}手账]`;
  assert.equal(mem.applyRoleBondTagsForSession(target.scope, text, target).applied, 3);
}

function prompt(mem, target, extra = {}) {
  return mem.buildPromptInjection({
    scope: target.scope, speakerId: target.userId, roleName: target.roleName, maxChars: 1200, ...extra,
  });
}

test('同一角色按平台、群、发言人分开，重开数据库后称呼、印象、日记与私聊仍独立', t => {
  const f = fixture(t);
  const cases = [
    [dm, '主人私聊'], [a, '东群主人'], [b, '西群主人'], [c, '东群好友'], [wx, '微信同号'],
    [{ scope: 'private:10002', userId: friend }, '好友私聊'],
    [{ ...a, roleName: '晚霞猫' }, '另一角色'],
  ];
  for (const [target, label] of cases) save(f.mem, target, label);
  const mem = f.reopen();
  for (const [target, label] of cases) {
    assert.equal(mem.getRoleBond(target).sharedNickname, label + '称呼');
    assert.deepEqual(mem.listRoleBonds(target).map(row => row.impression), [label + '印象']);
    assert.deepEqual(mem.listRoleDiaries(target).map(row => row.entry), [label + '手账']);
    for (const promptProfile of ['standard', 'on_demand', 'thin_shell']) {
      const text = prompt(mem, target, { promptProfile, query: '手账' });
      for (const suffix of ['称呼', '印象', '手账']) assert.ok(text.includes(label + suffix), text);
      for (const [, other] of cases) if (other !== label) assert.ok(!text.includes(other), text);
    }
  }
  assert.equal(mem.resolveRoleBondPeerKey(a), 'group:qq:20001:10001');
  assert.equal(mem.resolveRoleBondPeerKey(wx), 'group:wechat:20001:10001');
  assert.match(prompt(mem, { scope: 'group:20001', userId: owner }), /东群主人手账/);
  assert.equal(mem.getRoleBond({ scope: 'QQ:GROUP:020001', userId: '010001' }).peerKey, 'group:qq:20001:10001');
  assert.match(prompt(mem, { scope: 'private:10001' }), /主人私聊手账/);
  assert.match(prompt(mem, { scope: 'wechat:private:10003' }), /主人私聊手账/);
  assert.match(prompt(mem, { scope: 'desktop:pet' }), /主人私聊手账/);
  assert.doesNotMatch(prompt(mem, { scope: 'wechat:private:10001' }), /主人私聊/);
  assert.doesNotMatch(prompt(mem, { scope: 'qq:private:10003' }), /主人私聊/);
});

test('群手账只有确切的本轮发言人可读写，无发言人、冲突键或昵称里的数字不能代替账号', t => {
  const { mem } = fixture(t);
  save(mem, dm, '私密');
  save(mem, a, '本群');
  save(mem, c, '同群朋友');
  const before = mem.listRoleBonds({ roleName });
  const id = mem.listRoleDiaries(dm)[0].id;
  for (const target of [
    { scope: a.scope }, { ...a, userId: '名字10001' }, { ...a, userId: '10001/10002' },
    { ...a, userId: '0' }, { ...a, userId: '' }, { ...a, userId: null }, { ...a, userId: ['10001'] },
    { ...a, scope: 'other:group:20001' }, { ...a, scope: 'qq:group:20001别名' }, { ...a, scope: '' },
    { ...a, peerKey: 'owner' }, { ...a, peerKey: 'group:qq:20002:10001' },
    { ...dm, userId: friend }, { ...dm, peerKey: 'group:qq:20001:10001' },
  ]) {
    assert.equal(mem.resolveRoleBondPeerKey(target), '');
    assert.equal(mem.applyRoleBondTagsForSession(target.scope, '[手账: 不应写入]', target).applied, 0);
    assert.equal(mem.noteRoleBondTurn(target), null);
    assert.equal(mem.upsertRoleBond({ ...target, impression: '不应覆盖' }), null);
    assert.equal(mem.addRoleDiaryEntry({ ...target, entry: '不应写入' }), null);
    assert.equal(mem.getRoleBond(target), null);
    assert.deepEqual(mem.buildRoleBondPromptLines({ ...target, isPrivate: true }), []);
    assert.deepEqual(mem.listRoleBonds(target), []);
    assert.deepEqual(mem.listRoleDiaries(target), []);
    assert.equal(mem.deleteRoleDiaryEntry(id, target).deleted, false);
  }
  assert.deepEqual(mem.listRoleBonds({ roleName }), before);
  assert.equal(mem.listRoleDiaries({ roleName }).length, 3);
  assert.equal(mem.resolveRoleBondPeerKey(), '');
  assert.doesNotMatch(prompt(mem, { ...a, userId: '名字10001' }), /本群手账|私密手账/);
  assert.doesNotMatch(prompt(mem, a, { roleBondSpeakerId: '' }), /本群手账|私密手账/);
  const directed = prompt(mem, a, { roleBondSpeakerId: friend });
  assert.match(directed, /同群朋友手账/);
  assert.doesNotMatch(directed, /本群手账|私密手账/);
});

test('十轮提醒仅计算本群本角色与当前成员的直接互动，其他档案的计数和重置互不影响', t => {
  const { mem } = fixture(t);
  const say = (target, count, isDirectToBot = true) => {
    for (let i = 0; i < count; i += 1) mem.recordEvent({ ...target, text: '今天聊聊天', isDirectToBot });
  };
  say(a, 9);
  say(a, 2, false);
  say({ ...a, userId: '名字10001' }, 1);
  for (const target of [dm, b, c, wx]) say(target, 10);
  assert.equal(mem.getRoleBond(a).turnCount, 9);
  assert.doesNotMatch(prompt(mem, a), /手账小提醒/);
  say(a, 1);
  assert.match(prompt(mem, a), /手账小提醒.*本群.*10 轮/);
  assert.doesNotMatch(prompt(mem, { ...a, roleName: '晚霞猫' }), /手账小提醒/);
  assert.doesNotMatch(prompt(mem, a, { roleBondSpeakerId: '' }), /手账小提醒/);
  save(mem, a, '东群');
  assert.equal(mem.getRoleBond(a).lastDiaryTurn, 10);
  assert.doesNotMatch(prompt(mem, a), /手账小提醒/);
  for (const target of [dm, b, c, wx]) {
    assert.equal(mem.getRoleBond(target).lastDiaryTurn, 0);
    assert.match(prompt(mem, target), /手账小提醒.*10 轮/);
  }
});

test('旧无来源记录仅供明确管理，不进入群提示，按角色与对象精确删除', t => {
  const { mem } = fixture(t);
  for (const peerKey of ['owner', 'user:qq:10002', 'scope:group:20001', 'scope:qq:group:20001']) {
    const target = { roleName, peerKey };
    mem.upsertRoleBond({ ...target, sharedNickname: '旧私称', impression: '旧印象' });
    const row = mem.addRoleDiaryEntry({ ...target, entry: '旧日记' });
    assert.equal(mem.listRoleDiaries(target)[0].id, row.id);
    assert.equal(mem.deleteRoleDiaryEntry(row.id, a).deleted, false);
  }
  for (const target of [a, c, wx, { scope: a.scope }]) {
    assert.doesNotMatch(prompt(mem, target), /旧私称|旧印象|旧日记/);
  }
  const admin = { roleName, peerKey: 'group:qq:20001:10001' };
  const id = mem.addRoleDiaryEntry({ ...admin, entry: '本群新日记' }).id;
  assert.match(prompt(mem, a), /本群新日记/);
  assert.equal(mem.deleteRoleDiaryEntry(id, { roleName }).deleted, false);
  assert.equal(mem.deleteRoleDiaryEntry(id, { ...admin, roleName: '晚霞猫' }).deleted, false);
  assert.equal(mem.deleteRoleDiaryEntry(id, { roleName, peerKey: 'owner' }).deleted, false);
  assert.equal(mem.deleteRoleDiaryEntry(id, admin).deleted, true);
  assert.equal(mem.listRoleDiaries({ roleName }).length, 4);
  for (const key of ['owner旧', 'user:qq:名字10001', 'group:qq:20001', 'group:qq:20001:0', 'group:qq:20001:10001好友']) {
    assert.equal(normalizeRoleBondPeerKey(key), '');
    assert.deepEqual(mem.listRoleDiaries({ roleName, peerKey: key }), []);
  }
});

test('旧微信原始 wxid 仅完整匹配主人身份，账号中包含的数字不能命中', t => {
  const raw = 'wxid_friend10002';
  const { mem } = fixture(t, { getOwnerWechatId: () => raw });
  save(mem, dm, '主人专属');
  const legacy = { scope: `wechat:private:${raw}`, userId: raw };
  assert.match(prompt(mem, legacy), /主人专属手账/);
  assert.doesNotMatch(prompt(mem, { scope: 'wechat:private:10002', userId: friend }), /主人专属/);
  assert.doesNotMatch(prompt(mem, { ...legacy, userId: friend }), /主人专属/);
  mem.recordEvent({ ...legacy, text: '你好' });
  assert.equal(mem.getRoleBond(dm).turnCount, 1);
  const longId = '9'.repeat(19);
  assert.equal(mem.resolveRoleBondPeerKey({ scope: `wechat:private:${longId}` }), `user:wechat:${longId}`);
});

test('角色缺失或只能部分匹配时停止读写，明确指定角色后才可操作本群对象', t => {
  const { mem } = fixture(t, { getRoleName: () => null });
  save(mem, { ...a, roleName }, '角色限定');
  for (const target of [a, { ...a, roleName: '云朵/猫' }, { ...a, roleName: [roleName] }]) {
    assert.equal(mem.applyRoleBondTagsForSession(a.scope, '[手账: 不能入库]', target).applied, 0);
    assert.equal(mem.noteRoleBondTurn(target), null);
    assert.deepEqual(mem.listRoleDiaries(target), []);
    assert.doesNotMatch(prompt(mem, target), /角色限定/);
  }
  assert.match(prompt(mem, { ...a, roleName }), /角色限定手账/);
  assert.equal(mem.listRoleDiaries({ ...a, roleName }).length, 1);
});
