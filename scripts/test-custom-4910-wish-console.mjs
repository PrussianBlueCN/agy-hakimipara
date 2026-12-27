import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { evalConsoleViewInVm } from './helpers/console-view-vm.mjs';

const owner = 'a'.repeat(24), room = 'b'.repeat(24);
const privateWishes = [
  { id: 'W1', source: 'self', topic: '游戏', text: '想设计一个小游戏', createdAt: 100, raw: '隐私字段' },
  { id: 'W2', source: 'shared', topic: '摄影', text: '一起拍月亮', createdAt: 120, remindedAt: 200, engagedAt: 400 },
  { id: '音乐', source: 'legacy', topic: '音乐', text: '音乐' },
];
const snapshot = id => ({
  ok: true, unified: true, group: id === room, id,
  profiles: [{ id: owner, group: false, enabled: true }, { id: room, group: true, enabled: true }],
  config: { share: false, dndEnabled: true },
  state: { enabled: true, wishes: ['摄影'], wishDetails: privateWishes },
});
function api(growth) {
  let enabled = true;
  const handler = createMemoryV2Routes({
    sqliteMemory: { growth }, getCfg: () => ({ socialV2: { memoryV2: { enabled } } }),
  });
  return async (route, body, onRead) => {
    let out;
    const handled = await handler({ method: body ? 'POST' : 'GET', headers: {} }, {},
      new URL('/api/hakimi-heart/' + route, 'http://localhost'), {
        readBody: async () => { if (onRead) enabled = onRead(); return body; },
        sendJson(data, status = 200) { out = { status, data }; },
      });
    assert.ok(handled && out);
    return out;
  };
}
test('控制台只把明确的许可写入所选主人私聊，拒绝字符串、越权和读取期间被关闭的档案', async () => {
  const writes = [];
  const selected = snapshot(owner);
  const call = api({
    unified: true, getUiSnapshot: ({ id }) => id === room ? snapshot(room) : selected,
    updateConfig(patch, options) { writes.push([patch, options]); return patch; },
  });
  const get = async id => (await call('state?id=' + id)).data;
  const st = await get(owner);
  assert.equal(st.canEnableShare, true);
  assert.equal(st.ownerContactEnabled, false);
  assert.equal(st.state.wishDetails[0].source, 'self');
  assert.equal(st.state.wishDetails[1].id, 'W2');
  assert.doesNotMatch(JSON.stringify(st), /隐私字段/);
  assert.doesNotMatch(JSON.stringify(await get(room)), /wishDetails|share|canEnableShare|ownerContactEnabled|拍月亮|音乐|W1/);
  for (const share of [1, 'true', 'false', null, {}, []]) {
    assert.equal((await call('settings', { id: owner, share })).status, 400);
  }
  assert.equal((await call('settings', { id: room, share: true })).status, 403);
  selected.profiles[0].enabled = false;
  assert.equal((await call('settings', { id: owner, share: true })).status, 400);
  selected.profiles[0].enabled = true;
  selected.state.enabled = false;
  assert.equal((await call('settings', { id: owner, share: true })).status, 400);
  selected.state.enabled = true;
  assert.equal((await call('settings', { id: owner, share: true }, () => false)).status, 400);
  assert.equal((await get(owner)).canEnableShare, false);
  assert.deepEqual(writes, []);
  assert.equal((await call('settings', { id: owner, share: false })).status, 200);
  await call('settings', { id: owner, hints: true });
  await call('settings', { id: owner, share: true, ownerPrivateEnabled: true }, () => true);
  assert.deepEqual(writes, [
    [{ share: false }, { id: owner }], [{ hints: true }, { id: owner }], [{ share: true }, { id: owner }],
  ]);
});

test('真实 SQLite 主人换号或切到同号微信后不会继承分享许可，旧选择失效', async t => {
  const { createSqliteMemoryEngine } = await import('../src/memory-sqlite.js');
  let uid = '55001';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-profiles-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => uid, getOwnerWechatId: () => '55001' });
  t.after(() => { mem.close(); fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 }); });
  const call = api(mem.growth);
  for (const key of ['qq:private:55001', 'wechat:private:55001']) mem.growth.command(key, '开启');
  const first = (await call('state')).data;
  const other = first.profiles.find(p => p.id !== first.id);
  assert.ok(other);
  assert.equal(first.config.share, false);
  assert.equal((await call('settings', { id: first.id, share: true })).data.config.share, true);
  assert.equal((await call('state?id=' + other.id)).data.config.share, false);
  await call('settings', { id: other.id, dndStartHour: 18 });
  assert.equal((await call('state?id=' + first.id)).data.config.share, true);
  uid = '55002';
  mem.growth.command('qq:private:55002', '开启');
  const next = (await call('state')).data;
  assert.notEqual(next.id, first.id);
  assert.equal(next.config.share, false);
  assert.equal((await call('settings', { id: first.id, share: true })).status, 404);
});

test('同类心愿按编号完成，群视图不带出愿望，过期编号不能误完成下一条', async t => {
  const { createSqliteMemoryEngine } = await import('../src/memory-sqlite.js');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-complete-'));
  const mem = createSqliteMemoryEngine({ stateDir, getOwnerQq: () => '55001' });
  t.after(() => { mem.close(); fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 }); });
  const g = mem.growth, dm = 'qq:private:55001', now = Date.now() - 1000;
  g.command(dm, '开启', '', now);
  g.command('qq:group:55002', '本群开启', '', now);
  g.observe(dm, '55001', '下次一起拍月亮吧', now + 1);
  g.observe(dm, '55001', '下次一起拍日出吧', now + 2);
  const call = api(g);
  const { id, profiles, state } = (await call('state')).data;
  assert.deepEqual(state.wishDetails.map(w => w.text), ['拍月亮', '拍日出']);
  assert.equal(state.wishDetails[0].source, 'shared');
  const roomId = profiles.find(p => p.group).id;
  assert.doesNotMatch(JSON.stringify(await call('state?id=' + roomId)), /wish|拍月亮|拍日出|W1/);
  const body = { id, action: '完成', k: 'W1' };
  assert.equal((await call('action', { ...body, id: roomId })).status, 403);
  assert.equal((await call('action', { ...body, k: '摄影' })).status, 409);
  assert.equal((await call('action', { ...body, wishAt: now - 1 })).status, 409);
  const done = await call('action', { ...body, wishAt: state.wishDetails[0].createdAt });
  assert.equal(done.status, 200);
  assert.deepEqual(done.data.state.wishDetails.map(w => w.id), ['W2']);
  assert.equal((await call('action', body)).status, 409);
  assert.deepEqual((await call('state')).data.state.wishDetails.map(w => w.text), ['拍日出']);
});

function panel() {
  const els = new Map(), calls = [];
  const element = () => ({
    dataset: {}, style: {}, textContent: '', value: '', checked: false, items: [],
    reportValidity: () => true,
    addEventListener(k, fn) { this[k] = fn; },
    replaceChildren(...items) { this.items = items; },
    append(item) { this.items.push(item); },
    setAttribute(k, v) { this[k] = v; },
    set innerHTML(_) { throw new Error('不得用心愿生成 HTML'); },
  });
  const get = id => {
    if (id === 'hhMaxDaily') return null;
    if (!els.has(id)) els.set(id, element());
    return els.get(id);
  };
  const profile = { ...snapshot(owner), canEnableShare: true, ownerContactEnabled: false };
  evalConsoleViewInVm('hakimi-heart-panel', {
    document: { getElementById: get, createElement: element },
    window: { api: async (path, method, body) => {
      if (method === 'GET') return path.endsWith(room) ? snapshot(room) : profile;
      calls.push(structuredClone(body));
      if (path.endsWith('/settings')) Object.assign(profile.config, body);
      return { ok: true, changed: true };
    } },
  });
  const drawer = get('memBuiltinHeartDrawer');
  drawer.open = true;
  return { get, profile, calls, refresh: () => drawer.toggle() };
}

test('面板按来源展示心愿，按具体 W 编号完成，切群后清空并拒绝已卸载按钮', async () => {
  const { get, calls, refresh } = panel();
  await refresh();
  const list = get('hhWishes');
  assert.equal(list.items.length, 3);
  assert.match(list.items[0].items[0].textContent, /W1.*未约定.*小游戏/);
  assert.match(list.items[1].items[0].textContent, /W2.*共同心愿.*拍月亮/);
  assert.match(list.items[2].items[0].textContent, /旧心愿.*音乐/);
  await list.items[1].items[1].click();
  assert.deepEqual(calls[0], { id: owner, action: '完成', k: 'W2', wishAt: 120 });
  await list.items[2].items[1].click();
  assert.deepEqual(calls[1], { id: owner, action: '完成', k: '音乐' });
  const stale = list.items[0].items[1], select = get('hhProfile');
  select.value = room;
  await select.change();
  assert.equal(list.items.length, 0);
  assert.equal(get('hhShare').disabled, true);
  assert.equal(get('hhShareStatus').textContent, '');
  await stale.click();
  select.value = owner;
  await select.change();
  await stale.click();
  assert.equal(calls.length, 2);
});

test('手动勾选才会请求分享，普通保存不会重新开启已被 QQ 关闭的分享', async () => {
  const { get, profile, calls, refresh } = panel();
  await refresh();
  const share = get('hhShare'), save = get('btnHhSave');
  assert.equal(share.checked, false);
  assert.equal(share.disabled, false);
  share.checked = true;
  await save.click();
  assert.deepEqual(calls[0], { id: owner, share: true });
  assert.match(get('hhShareStatus').textContent, /主动联系已关闭/);
  profile.ownerContactEnabled = true;
  profile.config.proactiveMuted = true;
  await refresh();
  assert.match(get('hhShareStatus').textContent, /静音/);
  profile.config.share = false;
  get('hhDndStart').value = '21';
  await save.click();
  assert.deepEqual(calls[1], { id: owner, dndStartHour: 21 });
  assert.equal(share.checked, false);
  profile.canEnableShare = false;
  profile.state.enabled = false;
  await refresh();
  assert.equal(share.disabled, true);
  share.checked = true;
  await save.click();
  assert.equal(calls[2].share, undefined);
  profile.config.share = true;
  await refresh();
  assert.equal(share.disabled, false);
  share.checked = false;
  await save.click();
  assert.deepEqual(calls[3], { id: owner, share: false });
});
