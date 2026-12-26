import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSoulMarketRoutes } from '../src/routes/soul-market-routes.js';
import { readConsoleViewSource } from './helpers/console-view-vm.mjs';

const groupA = 'group:qq:111:789';
const groupB = 'group:qq:222:789';
const role = '小猫';

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-admin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  return dir;
}

test('角色手账管理只返回对应正文，删除时同时匹配角色与对象', async t => {
  const root = tempRoot(t);
  const memory = createSqliteMemoryEngine({ stateDir: path.join(root, 'state') });
  try {
    const route = createSoulMarketRoutes({ sqliteMemory: memory, validateRoleName: name => name });
    async function invoke(fields, method = 'GET', status = 200) {
      const url = new URL('/api/roles/bond-diary', 'http://127.0.0.1');
      const body = { name: role, ...fields };
      if (method === 'GET') url.search = new URLSearchParams(body);
      let payload;
      const handled = await route({ method, headers: {} }, {}, url, {
        readBody: async () => body,
        sendJson(data, code = 200) { assert.equal(code, status); payload = data; },
      });
      assert.ok(handled);
      assert.equal(payload.ok, status === 200);
      return payload;
    }
    const peers = [groupA, groupB, 'group:qq:111:456', 'group:wechat:111:789', 'user:qq:789', 'owner'];
    for (const peerKey of peers) {
      await invoke({ peerKey, action: 'save_bond', impression: '印象-' + peerKey }, 'POST');
      const saved = await invoke({ peerKey, action: 'add_diary', entry: '记录-' + peerKey }, 'POST');
      assert.equal(saved.diary.peerKey, peerKey);
      assert.deepEqual(saved.diaries.map(row => row.entry), ['记录-' + peerKey]);
    }
    const page = await invoke({ peerKey: groupA });
    assert.equal(page.bond.impression, '印象-' + groupA);
    assert.equal(page.bonds.length, peers.length);
    assert.ok(page.bonds.every(item => Object.keys(item).sort().join() === 'peerKey,peerName'));
    assert.deepEqual(page.diaries.map(row => row.entry), ['记录-' + groupA]);
    const deletion = { action: 'delete_diary', id: page.diaries[0].id, peerKey: groupA };
    for (const peerKey of peers.slice(1)) {
      assert.equal((await invoke({ ...deletion, peerKey }, 'POST')).deleted, false);
    }
    assert.equal((await invoke({ ...deletion, name: '另一张卡' }, 'POST')).deleted, false);
    assert.equal((await invoke({ peerKey: groupA })).diaries.length, 1);
    assert.equal((await invoke(deletion, 'POST')).deleted, true);
    assert.equal((await invoke({ peerKey: groupA })).diaries.length, 0);
    for (const peerKey of [null, '', '  ', 'group:qq:111', 'group:unknown:111:789', 'owner' + 'x'.repeat(99)]) {
      await invoke({ peerKey, action: 'add_diary', entry: '不应写入' }, 'POST', 400);
      await invoke({ peerKey }, 'GET', 400);
    }
    await invoke({ action: 'add_diary', scope: 'unknown', entry: '不应写入' }, 'POST', 400);
    await invoke({ scope: 'unknown' }, 'GET', 400);
    assert.equal((await invoke({})).peerKey, 'owner');
    assert.deepEqual((await invoke({ peerKey: 'owner' })).diaries.map(row => row.entry), ['记录-owner']);
  } finally {
    memory.close();
  }
});

test('手账 CLI 兼容默认主人管理，显式对象不串组，不接受错误键', t => {
  const dir = tempRoot(t);
  const script = fileURLToPath(new URL('./soul-card-cli.mjs', import.meta.url));
  function cli(...args) {
    const child = spawnSync(process.execPath, [script, 'diary', '--data-dir', dir, '--name', role, ...args], {
      encoding: 'utf8', env: { ...process.env, QQ_CAT_DATA_DIR: dir }, timeout: 15000,
    });
    assert.ifError(child.error);
    const out = JSON.parse(child.stdout);
    assert.equal(child.status, out.ok ? 0 : 1, child.stderr);
    return out;
  }
  const owner = cli('--add', '私人记录');
  assert.equal(owner.peerKey, 'owner');
  const a = cli('--peer', groupA, '--add', '群内记录');
  assert.deepEqual(a.diaries.map(row => row.entry), ['群内记录']);
  const id = String(a.diaries[0].id);
  assert.equal(cli('--peer', groupB, '--delete', id).deleted, false);
  assert.equal(cli('--peer', groupA, '--delete', id).deleted, true);
  assert.equal(cli('--peer=', '--add', '错误记录').ok, false);
  assert.equal(cli('--scope', 'unknown', '--add', '错误记录').ok, false);
  assert.deepEqual(cli().diaries.map(row => row.entry), ['私人记录']);
});

test('控制台切换对象时清空草稿，旧的读取、删除与提交响应均不能覆盖新手账', async () => {
  const nodes = new Map();
  function element() {
    return {
      style: {}, value: '', children: [],
      addEventListener(event, cb) { this[event] = cb; },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.children.push(item); },
      replaceChildren(...items) { this.children = items; },
      set innerHTML(html) { this.children = []; this.html = html; },
    };
  }
  const requests = [];
  const sandbox = vm.createContext({
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, element());
        return nodes.get(id);
      },
      createElement: element,
    },
    esc: String, showConsoleToast() {},
    api(url, method, data) {
      const response = Promise.withResolvers();
      requests.push({ ...response, url, method, data });
      return response.promise;
    },
  });
  vm.runInContext(readConsoleViewSource('persona', { includeCompanions: false }), sandbox);
  vm.runInContext("roleEditorState = { mode: 'edit', name: '小猫' }; roleCache = [{ name: '小猫' }];", sandbox);
  const get = sandbox.document.getElementById;
  const selector = get('roleBondPeerSelect');
  function select(peerKey) {
    selector.value = peerKey;
    return sandbox.loadRoleBondDiary(role);
  }
  function reply(peerKey, entry) {
    return {
      ok: true, role, peerKey, bonds: [],
      bond: { roleName: role, peerKey, impression: entry },
      diaries: [{ roleName: role, peerKey, entry, id: 1 }],
    };
  }
  const stale = select(groupA);
  const newer = select(groupB);
  requests[1].resolve(reply(groupB, '第二群'));
  await newer;
  requests[0].resolve(reply(groupA, '第一群'));
  await stale;
  assert.equal(selector.value, groupB);
  assert.equal(get('roleBondImpressionInput').value, '第二群');
  const oldDelete = get('roleDiaryList').children[0].children[1];
  get('roleDiaryEntryInput').value = '第二群草稿';
  const pending = get('roleDiaryAddBtn').click();
  assert.equal(requests[2].data.peerKey, groupB);
  const latest = select(groupA);
  assert.equal(get('roleDiaryEntryInput').value, '');
  assert.equal(get('roleDiaryAddBtn').disabled, true);
  requests[3].resolve(reply(groupA, '新记录'));
  await latest;
  await oldDelete.click();
  assert.equal(requests.length, 4);
  get('roleDiaryEntryInput').value = '新草稿';
  requests[2].resolve(reply(groupB, '第二群草稿'));
  await pending;
  assert.equal(get('roleDiaryEntryInput').value, '新草稿');
  assert.equal(get('roleDiaryList').children[0].children[0].children[1].textContent, '新记录');
  assert.equal(get('roleDiaryAddBtn').disabled, false);
});
