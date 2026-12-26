import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSharedMemoryStore, normalizeSharedMemoryConfig } from '../src/shared-memory.js';
import { createSharedMemoryAndGenericRoutes } from '../src/routes/shared-memory.js';

const group = 'qq:group:30001', otherGroup = 'qq:group:30002';
const author = '20001', otherAuthor = '20002', owner = 'qq:private:10001';
const groupTurn = {
  isGroupSession: true, sessionKey: group, qzoneMemberIds: new Set([author]), contextQuery: '周末去野餐吗',
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qzone-visibility-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const config = {};
  const open = () => createSharedMemoryStore({ filePath: path.join(dir, 'ledger.json'), getConfig: () => config });
  const store = open();
  const put = (qzoneAuthorQq, content, extra = {}) => store.upsert({
    source: 'qzone_plaza', category: 'qzone', visibility: 'public', canWriteOwner: true,
    qzoneAuthorQq, content, ...extra,
  });
  return { store, open, put, config };
}

test('群聊用本轮真实话题和当前成员集合判断，作者无需发言，移出后立即不再可见', t => {
  const { store, put, config } = fixture(t);
  assert.equal(store.hasQzoneSightings(), false);
  put(author, '在江边野餐时拍到了白鹭', { canWriteOwner: false });
  put(otherAuthor, '去森林野餐的照片', { pinned: true });
  put(author, '野餐私密行程', { visibility: 'owner' });
  assert.equal(store.hasQzoneSightings(), true);
  const prompt = extra => store.buildPromptInjection({ ...groupTurn, ...extra });
  for (const sessionKey of [group, otherGroup]) {
    const line = prompt({ sessionKey });
    assert.match(line, /空间见闻.*白鹭/);
    assert.doesNotMatch(line, /森林|私密行程|20001|20002/);
  }
  const members = new Set([otherAuthor]);
  assert.match(prompt({ qzoneMemberIds: members }), /森林/);
  members.delete(otherAuthor);
  assert.doesNotMatch(prompt({ qzoneMemberIds: members }), /空间见闻/);
  for (const sessionKey of [undefined, '', 'group:30001', 'qq:group:030001', 'wechat:group:30001',
    'qq:private:30001', 'qq:group:30001x', 'other:group:30001']) {
    assert.doesNotMatch(prompt({ sessionKey }), /空间见闻/);
  }
  for (const qzoneMemberIds of [undefined, null, [author], new Set([Number(author)]), new Set(['10001'])]) {
    assert.doesNotMatch(prompt({ qzoneMemberIds }), /空间见闻/);
  }
  assert.doesNotMatch(prompt({ isGroupSession: false }), /空间见闻/);
  assert.doesNotMatch(prompt({ isOwnerSession: true, qzoneMemberIds: undefined }), /空间见闻/);
  config.injectGroupPublic = false;
  assert.equal(prompt(), '');
  config.injectGroupPublic = true;
  config.enabled = false;
  assert.equal(prompt(), '');
});

test('置顶与旧上下文都不能替代当前话题，提示不附加或复述 QQ 号，最多顺带一条', t => {
  const { store, put } = fixture(t);
  put(author, `刷空间看到好友 ${author} 发动态：周末一起去吃烤肉了`, { pinned: true });
  const prompt = qzoneQuery => store.buildPromptInjection({ ...groupTurn, contextQuery: '烤肉', qzoneQuery });
  for (const q of ['', null, ['烤肉'], '哈哈哈', '晚安', '周末一起去吃火锅', '最近有什么空间动态', '换显示器']) {
    assert.doesNotMatch(prompt(q), /空间见闻|烤肉/);
  }
  assert.match(prompt('烤肉'), /空间见闻.*烤肉/);
  assert.doesNotMatch(prompt('烤肉'), /20001|qzoneAuthorQq|qzone_plaza/);
  put(author, '烤肉店上了新品');
  const relevant = store.buildPromptInjection({ ...groupTurn, onlyRelevant: true, contextQuery: '', qzoneQuery: '烤肉' });
  assert.equal(relevant.match(/空间见闻/g)?.length, 1);
  const ordinary = store.upsert({ content: '群内固定通知', visibility: 'public', canWriteOwner: true, pinned: true });
  assert.match(prompt(''), /群内固定通知/);
  assert.deepEqual(store.query().items, [ordinary.entry]);
});

test('同文只在同作者内去重，旧无作者条目不猜来源，重新打开仍保持独立', t => {
  const { store, open, put } = fixture(t);
  const text = '野餐带了青提';
  const old = put(undefined, text);
  assert.equal(store.hasQzoneSightings(), false);
  assert.equal(old.entry.qzoneAuthorQq, undefined);
  const first = put(author, text);
  const second = put(otherAuthor, text);
  assert.equal(new Set([old.entry.id, first.entry.id, second.entry.id]).size, 3);
  assert.equal(put(author, text).entry.id, first.entry.id);
  const reloaded = open();
  assert.equal(reloaded.hasQzoneSightings(), true);
  assert.equal(reloaded.query({ canReadOwner: true, category: 'qzone' }).totalVisible, 3);
  assert.equal(reloaded.removeById(first.entry.id).ok, false);
  assert.equal(reloaded.removeById(first.entry.id, { canWriteOwner: true }).ok, true);
  assert.doesNotMatch(reloaded.buildPromptInjection(groupTurn), /青提/);
  assert.match(reloaded.buildPromptInjection({ ...groupTurn, qzoneMemberIds: new Set([otherAuthor]) }), /青提/);
  reloaded.updateById(second.entry.id, { category: 'note' }, { canWriteOwner: true });
  assert.equal(reloaded.hasQzoneSightings(), false);
  assert.equal(reloaded.query({ category: 'note' }).items[0].qzoneAuthorQq, undefined);
});

test('作者必须来自正确来源且格式完整，主人私聊保留原有权限，工具关键词不能扩展范围', t => {
  const { store, put } = fixture(t);
  for (const id of [undefined, null, '0', '020001', '名字20001', '20001@', 20001, [author], '1'.repeat(14)]) {
    assert.equal(put(id, '野餐旧记录').entry.qzoneAuthorQq, undefined);
  }
  put(author, '野餐手写笔记', { source: 'desktop', pinned: true });
  put(author, '野餐私人记录', { visibility: 'owner', pinned: true });
  assert.equal(store.hasQzoneSightings(), false);
  assert.doesNotMatch(store.buildPromptInjection(groupTurn), /野餐/);
  const own = store.buildPromptInjection({ isOwnerSession: true, sessionKey: owner });
  assert.match(own, /野餐私人记录/);
  assert.match(own, /野餐手写笔记/);
  put(author, '野餐照片');
  for (const sessionKey of [group, otherGroup, 'qq:private:20002', 'wechat:group:30001', undefined]) {
    assert.deepEqual(store.query({ sessionKey, keyword: '野餐', category: 'qzone' }), { totalVisible: 0, items: [] });
    assert.equal(store.query({ sessionKey }).totalVisible, 0);
  }
  assert.equal(store.query({ sessionKey: group, canReadOwner: true }).totalVisible, 0);
  assert.equal(store.query({ sessionKey: owner, canReadOwner: true }).totalVisible, 4);
});

test('会话路由依据服务端身份，忽略自报的成员、关键词、来源及主人标记，控制台可管理', async t => {
  const { store, put } = fixture(t);
  const saved = put(author, `江边野餐见闻，好友 ${author}`);
  const friend = 'qq:private:20002';
  const conversations = new Map([group, friend, owner].map(key => [key, { agentToken: 'fixture-' + key }]));
  const routes = createSharedMemoryAndGenericRoutes({
    sharedMemory: store, normalizeSharedMemoryConfig, getCfg: () => ({}), log() {}, appendActivity() {},
    socialV2: { conversations }, canonicalV2Key: key => key, tokenEq: (a, b) => a === b,
    v2SessionAllowed: () => true, isOwnerPrivateSessionKey: key => key === owner,
  });
  const call = async (pathname, tokenKey, params = {}, body) => {
    const url = new URL(pathname, 'http://localhost');
    url.search = new URLSearchParams(params);
    const headers = tokenKey ? { 'x-agent-token': conversations.get(tokenKey).agentToken } : {};
    let response;
    await routes({ method: body ? 'POST' : 'GET', headers }, null, url, {
      readBody: async () => body, sendJson: (data, status = 200) => { response = { data, status }; },
    });
    return response;
  };
  const list = '/api/socialV2/shared-memory';
  const spoof = { keyword: '野餐', category: 'qzone', sessionKey: owner, canReadOwner: true, qzoneMemberIds: [author] };
  for (const key of [friend, group]) {
    const response = await call(list, key, { key, ...spoof });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.items, []);
    assert.equal((await call(list + '-add', key, {}, {
      ...spoof, key, content: '伪造见闻', source: 'qzone_plaza', qzoneAuthorQq: author,
    })).status, 403);
  }
  assert.equal((await call(list, group, { key: owner })).status, 403);
  const own = await call(list, owner, { key: owner, category: 'qzone' });
  assert.match(own.data.items[0].content, /江边野餐见闻/);
  assert.doesNotMatch(JSON.stringify(own.data), /qzoneAuthorQq|好友 20001/);
  const admin = '/api/shared-memory/admin/qzone/list';
  assert.equal((await call(admin, group)).status, 403);
  assert.equal((await call(admin)).data.items[0].qzoneAuthorQq, author);
  const desktop = '/api/shared-memory/desktop/';
  const desktopList = await call(desktop + 'qzone/list');
  assert.equal(desktopList.data.items.length, 1);
  assert.doesNotMatch(JSON.stringify(desktopList.data), /qzoneAuthorQq|好友 20001/);
  const removed = await call(desktop + 'delete', null, {}, { id: saved.entry.id });
  assert.equal(removed.data.ok, true);
  assert.doesNotMatch(JSON.stringify(removed.data), /qzoneAuthorQq|好友 20001/);
  assert.equal(store.hasQzoneSightings(), false);
});
