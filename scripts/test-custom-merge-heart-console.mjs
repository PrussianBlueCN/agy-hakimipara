import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';

const owner = 'a'.repeat(24), group = 'b'.repeat(24), stale = 'c'.repeat(24);
const profiles = [
  { id: owner, group: false, label: '主人私聊 · aaaa', enabled: true },
  { id: group, group: true, label: '群聊 · bbbb', enabled: true },
];
const base = '/api/hakimi-heart/', old = '/api/memory-v2/growth';
const makeSnapshot = (id = '') => ({
  ok: true, builtin: true, id: id || owner, group: id === group, profiles,
  state: { enabled: true, interests: [id === group ? '音乐' : '露营'], habits: ['早安'], blocked: [],
    diary: [{ day: '周一', line: '私聊手记' }], mood: { name: '轻快' }, dream: '私聊梦境',
    thought: '今日灵感', wishes: ['摄影'], raw: '无关原文' },
  config: { share: false, dndStartHour: 21, dndEndHour: 7, maxProactivePerDay: 3 },
});
function makeCall(sqliteMemory, enabled = true) {
  const handler = createMemoryV2Routes({
    getCfg: () => ({ socialV2: { memoryV2: { enabled } } }), sqliteMemory,
  });
  return async function call(path, body, headers = {}) {
    let output;
    const handled = await handler({ method: body ? 'POST' : 'GET', headers }, {}, new URL(path, 'http://localhost'), {
      readBody: async () => body,
      sendJson: (data, status = 200) => { output = { data, status }; },
    });
    assert.equal(handled, true);
    return output;
  };
}
function fixture(overrides = {}, enabled = true) {
  const calls = [];
  const growth = {
    unified: true,
    getUiSnapshot({ id, nowMs }) {
      calls.push(['read', id, nowMs]);
      // 模拟旧服务把不存在的档案偷偷换成第一项。
      return makeSnapshot(id === group ? group : owner);
    },
    performUiAction(p) {
      calls.push(['action', p]);
      return { ok: true, changed: true, state: { enabled: false } };
    },
    updateConfig(patch) { calls.push(['write', patch]); return patch; },
    snapshot(scope) { return this.profiles().find(p => p.scope === scope); },
    command(...args) { calls.push(['command', ...args]); return '已处理'; },
    profiles() { return [{ scope: 'private:12345', group: false }, { scope: 'group:67890', group: true }]; },
    ...overrides,
  };
  return { call: makeCall({ growth }, enabled), calls };
}

test('心与成长共用 SQLite，群档案只返回自己的聚合类别，控制台私聊设置按白名单写入', async () => {
  const { calls, call } = fixture();
  const { data } = await call(base + 'state');
  assert.equal(data.id, owner);
  assert.deepEqual(data.profiles, profiles);
  assert.equal(data.state.diary[0].line, '私聊手记');
  assert.equal(data.config.share, false);
  assert.doesNotMatch(JSON.stringify(data), /无关原文/);
  const selected = (await call(base + 'state?id=' + group)).data;
  assert.equal(selected.id, group);
  assert.equal(selected.group, true);
  assert.deepEqual(selected.state.interests, ['音乐']);
  assert.doesNotMatch(JSON.stringify(selected), /私聊手记|私聊梦境|无关原文|露营|mood|diary|dream|thought|wishes|config|share/);
  assert.equal((await call(base + 'settings', { id: owner, share: false, raw: '无关原文' })).status, 200);
  assert.deepEqual(calls.at(-1), ['write', { share: false }]);
  assert.equal((await call(base + 'action', { id: owner, action: '暂停' })).data.changed, true);
  const a = calls.find(([type]) => type === 'action')[1];
  assert.equal(a.action, '暂停');
  assert.equal(a.id, owner);
  assert.ok(a.nowMs > 0 && calls.filter(([type]) => type === 'read').every(([, , ms]) => ms > 0));
  assert.equal((await call(old, { scope: 'group:67890', action: '停用', item: '摄影' })).status, 200);
  assert.deepEqual(calls.at(-1), ['command', 'group:67890', '停用', '摄影']);
});

test('失效或未授权档案不回退、不写入，群不能修改私聊设置，清空不经控制台执行', async () => {
  const { calls, call } = fixture();
  assert.ok((await call(base + 'settings', { share: false })).status >= 400);
  assert.ok((await call(base + 'settings', { id: owner, share: 'true' })).status >= 400);
  assert.ok((await call(base + 'state?id=' + owner + '&id=' + group)).status >= 400);
  assert.ok((await call(base + 'state?id=')).status >= 400);
  for (const id of [stale, 'private:12345', group]) {
    if (id !== group) {
      const out = await call(base + 'state?id=' + id);
      assert.ok(out.status >= 400);
      assert.equal(out.data.state, undefined);
    }
    assert.ok((await call(base + 'settings', { id, hints: false })).status >= 400);
    assert.ok((await call(base + 'action', { id, action: '暂停' })).status >= 400);
  }
  for (const action of ['清空', '清空 确认']) {
    assert.ok((await call(base + 'action', { id: owner, action, k: '确认' })).status >= 400);
    assert.ok((await call(old, { scope: 'private:12345', action, item: '确认' })).status >= 400);
  }
  assert.ok((await call(old, { scope: 'group:67890', action: '联动' })).status >= 400);
  assert.ok((await call(old, { scope: 'group:88888', action: '开启' })).status >= 400);
  assert.ok(calls.every(([type]) => type === 'read'));
  const disabled = fixture({}, false);
  assert.ok((await disabled.call(base + 'action', { id: owner, action: '开启' })).status >= 400);
  assert.ok((await disabled.call(base + 'settings', { id: owner, share: true })).status >= 400);
  assert.ok((await disabled.call(old, { scope: 'private:12345', action: '联动' })).status >= 400);
  assert.ok(disabled.calls.every(([type]) => type === 'read'));
});

test('新旧控制台入口拒绝代理令牌，SQLite 不可用时不回退 JSON、不外泄异常', async () => {
  const { call, calls } = fixture();
  for (const headers of [{ 'x-agent-call': '1' }, { 'x-agent-token': 'mock' }, { 'x-agent-token': '' }]) {
    for (const [path, body] of [[base + 'state'], [base + 'action', { id: owner, action: '暂停' }],
      [base + 'settings', { id: owner, share: true }], [old], [old, { scope: 'private:12345', action: '暂停' }]]) {
      assert.equal((await call(path, body, headers)).status, 403);
    }
  }
  assert.deepEqual(calls, []);
  for (const overrides of [{ unified: false }, { getUiSnapshot() { throw new Error('不应外泄的路径'); } }]) {
    const broken = fixture(overrides);
    const out = await broken.call(base + 'settings', { id: owner, hints: false });
    assert.ok(out.status >= 400);
    assert.doesNotMatch(JSON.stringify(out), /不应外泄的路径/);
    assert.deepEqual(broken.calls, []);
  }
});

test('真实 SQLite 读写使用同一档案，两处暂停状态一致，重启保留设置且不另建 JSON', async t => {
  const { createSqliteMemoryEngine } = await import('../src/memory-sqlite.js');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-console-'));
  const open = () => createSqliteMemoryEngine({ stateDir, getOwnerQq: () => '51001' });
  let mem = open();
  t.after(() => {
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const dm = 'qq:private:51001', room = 'qq:group:52002';
  const call = makeCall(mem);
  const first = (await call(base + 'state')).data;
  assert.equal(first.group, false);
  assert.equal(first.state, null);
  assert.equal(first.canEnableShare, false);
  assert.equal((await call(base + 'settings', { id: first.id, share: true })).status, 400);
  assert.equal((await call(base + 'settings', { id: first.id, enabled: true })).status, 400);
  assert.equal((await call(base + 'settings', { id: first.id, dndStartHour: 18 })).status, 200);
  assert.equal(mem.growth.snapshot(dm), null, '保存设置不会替用户开启');
  assert.equal((await call(base + 'action', { id: first.id, action: '开启' })).data.changed, true);
  assert.equal(mem.growth.snapshot(dm).enabled, true);
  mem.growth.command(room, '本群开启');
  const { data } = await call(base + 'state');
  assert.equal(data.ok, true);
  const { id } = data.profiles.find(p => !p.group);
  const selected = data.profiles.find(p => p.group).id;
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.doesNotMatch(JSON.stringify(data), /qq:private:|qq:group:/);
  assert.equal((await call(base + 'settings', { id, dndStartHour: 19 })).status, 200);
  assert.equal((await call(base + 'action', { id, action: '暂停' })).data.changed, true);
  assert.equal((await call(base + 'settings', { id, share: true })).status, 400);
  assert.equal((await call(base + 'settings', { id, enabled: true })).status, 400);
  assert.equal((await call(base + 'settings', { id, dndStartHour: 19 })).status, 200);
  const oldProfiles = (await call(old)).data.profiles;
  assert.equal(oldProfiles.find(p => !p.group).enabled, false);
  assert.equal(oldProfiles.find(p => p.group).enabled, true);
  const scope = oldProfiles.find(p => !p.group).scope;
  assert.equal((await call(old, { scope, action: '开启' })).status, 200);
  assert.equal((await call(base + 'state?id=' + id)).data.state.enabled, true);
  const roomView = (await call(base + 'state?id=' + selected)).data;
  assert.equal(roomView.group, true);
  assert.equal(roomView.config, undefined);
  assert.equal(roomView.state.enabled, true);
  assert.equal((await call(base + 'settings', { id: selected, dndStartHour: 15 })).status, 403);
  assert.equal((await call(base + 'action', { id: selected, action: '暂停' })).status, 403);
  assert.equal((await call(base + 'settings', { id: selected, share: true })).status, 403);
  assert.equal((await call(base + 'state?id=' + id)).data.canEnableShare, true);
  assert.equal((await call(base + 'settings', { id, share: true })).data.config.share, true);
  mem.close();
  mem = open();
  const again = await makeCall(mem)(base + 'state?id=' + id);
  assert.equal(again.data.config.dndStartHour, 19);
  assert.equal(again.data.config.share, true);
  assert.equal(again.data.state.enabled, true);
  assert.equal(fs.existsSync(path.join(stateDir, 'hakimi-heart.json')), false);
});

test('首选主人档损坏时保留原文、禁用写入，仍可切到健康群档', async t => {
  const { createSqliteMemoryEngine } = await import('../src/memory-sqlite.js');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heart-console-broken-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => '51001' });
  const db = new DatabaseSync(path.join(stateDir, 'memory-v2.sqlite'));
  t.after(() => {
    db.close();
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = makeCall(mem);
  mem.growth.command('qq:group:52002', '本群开启');
  const raw = '{"未经处理的损坏原文"';
  db.prepare('INSERT INTO personality_growth(scope,state) VALUES(?,?)').run('qq:private:51001', raw);
  const { data } = await call(base + 'state');
  assert.equal(data.ok, true);
  assert.equal(data.unavailable, true);
  assert.equal(data.config, undefined);
  assert.equal(data.state, null);
  assert.equal(data.profiles.find(p => p.id === data.id).unavailable, true);
  assert.doesNotMatch(JSON.stringify(data), /未经处理的损坏原文/);
  assert.equal((await call(base + 'settings', { id: data.id, dndStartHour: 15 })).status, 503);
  assert.equal((await call(base + 'action', { id: data.id, action: '开启' })).status, 503);
  const healthyId = data.profiles.find(p => p.group).id;
  const healthy = (await call(base + 'state?id=' + healthyId)).data;
  assert.equal(healthy.id, healthyId);
  assert.equal(healthy.state.enabled, true);
  assert.equal(healthy.config, undefined);
  assert.equal(db.prepare('SELECT state FROM personality_growth WHERE scope=?').get('qq:private:51001').state, raw);
});

test('没有可用档案不返回任何手记，状态与目录冲突时不读写，不对外暴露 scope', async () => {
  const snap = makeSnapshot();
  const { call, calls } = fixture({ getUiSnapshot: () => snap });
  snap.profiles = profiles.map(p => ({ ...p, scope: 'private:12345' }));
  assert.doesNotMatch(JSON.stringify((await call(base + 'state')).data), /private:12345/);
  snap.group = true;
  assert.ok((await call(base + 'state?id=' + owner)).status >= 400);
  assert.ok((await call(base + 'settings', { id: owner, hints: false })).status >= 400);
  snap.id = '';
  snap.profiles = [];
  const { data } = await call(base + 'state');
  assert.equal(data.state, null);
  assert.equal(data.config, undefined);
  assert.deepEqual(calls, []);
});

test('控制台切群立即清除私聊，旧响应不能覆盖新档案，失效选择不会改为默认项', async t => {
  const controls = new Map(), calls = [];
  const element = () => ({
    dataset: {}, style: {}, textContent: '', value: '', checked: false,
    reportValidity: () => true,
    addEventListener(event, fn) { this[event] = fn; },
    replaceChildren(...items) { this.items = items; },
    append(item) { (this.items ??= []).push(item); },
    setAttribute(k, v) { this[k] = v; },
  });
  const get = id => {
    if (!controls.has(id)) controls.set(id, element());
    return controls.get(id);
  };
  let pending, resolveOld, staleGroup = false;
  const browser = {
    document: { getElementById: get, createElement: element },
    window: { api: async (url, method, body) => {
      calls.push({ url, method, body });
      if (method === 'POST') return pending || { ok: true };
      const id = new URL(url, 'http://localhost').searchParams.get('id');
      if (id === owner && pending) return pending;
      return makeSnapshot(id === group && staleGroup ? owner : id);
    } },
  };
  for (const [name, value] of Object.entries(browser)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else delete globalThis[name];
    });
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  await import('../public/views/hakimi-heart-panel.js');
  const drawer = get('memBuiltinHeartDrawer'), select = get('hhProfile'), save = get('btnHhSave');
  drawer.open = true;
  await drawer.toggle();
  assert.equal(select.value, owner);
  assert.deepEqual(select.items.map(p => p.textContent), profiles.map(p => p.label));
  assert.match(get('hhDiary').textContent, /私聊手记/);
  assert.equal(get('hhDndStart').value, '21');
  get('hhDndStart').value = '20';
  await save.click();
  const written = calls.at(-2);
  assert.equal(calls.at(-1).method, 'GET');
  assert.equal(calls.at(-1).url, base + 'state?id=' + owner);
  assert.match(get('hhStatusMsg').textContent, /已保存/);
  assert.equal(written.body.enabled, undefined);
  assert.equal(written.method, 'POST');
  assert.equal(written.body.id, owner);
  assert.equal(written.body.dndStartHour, 20);
  assert.equal(written.body.share, undefined);

  pending = new Promise(resolve => { resolveOld = resolve; });
  const oldResponse = get('btnHhRefresh').click();
  select.value = group;
  const next = select.change();
  assert.equal(get('hhDiary').textContent, '');
  assert.equal(get('hhDream').textContent, '—');
  assert.equal(get('hhDndStart').value, '');
  assert.equal(get('hhPrivateSettings').style.display, 'none');
  await next;
  resolveOld(makeSnapshot(owner));
  await oldResponse;
  assert.equal(select.value, group);
  assert.match(get('hhDiary').textContent, /仅本群.*音乐/);
  assert.doesNotMatch(get('hhDiary').textContent, /私聊手记/);
  assert.equal(get('hhPrivateStats').style.display, 'none');
  assert.equal(save.disabled, true);
  assert.equal(get('btnHhToggle').disabled, true);
  await get('btnHhToggle').click();
  await save.click();
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  select.value = owner;
  await select.change();
  pending = new Promise(resolve => { resolveOld = resolve; });
  const delayedToggle = get('btnHhToggle').click();
  assert.deepEqual(calls.at(-1).body, { id: owner, action: '暂停' });
  assert.equal(get('btnHhToggle').disabled, true);
  assert.equal(save.disabled, true);
  await get('btnHhToggle').click();
  await save.click();
  assert.equal(calls.filter(c => c.method === 'POST').length, 2);
  select.value = group;
  await select.change();
  const requestCount = calls.length;
  resolveOld({ ok: true, changed: true, state: { enabled: false } });
  await delayedToggle;
  assert.equal(calls.length, requestCount, '过期写入回执不能重读或影响新选择');
  assert.equal(get('hhStatusMsg').textContent, '');
  assert.equal(get('btnHhToggle').disabled, true);
  assert.match(get('hhDiary').textContent, /仅本群.*音乐/);
  staleGroup = true;
  await get('btnHhRefresh').click();
  assert.equal(select.value, group);
  assert.equal(get('hhDiary').textContent, '');
  assert.match(get('hhStatusMsg').textContent, /失败/);
  drawer.open = false;
  await drawer.toggle();
  assert.equal(get('hhBadge').textContent, '展开查看');
});
