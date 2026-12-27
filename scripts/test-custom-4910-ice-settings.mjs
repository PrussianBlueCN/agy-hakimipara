import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as settle } from 'node:timers/promises';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createConsoleAdminRoutes } from '../src/routes/console-admin.js';

const qq = 'qq:group:10001', wx = 'wechat:group:10001', user = '10001';
const endpoint = '/api/whitelist/proactive-groups';
function fixture(t, extra = {}) {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ice-settings-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(ROOT, 'config.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (_, v) => fs.writeFileSync(file, JSON.stringify(v));
  write(file, {
    allow: { groups: [10001, wx, '10002'] }, proactiveGroupIds: [],
    socialV2: { proactive: { enabled: false } }, untouched: { key: 'value' }, ...extra,
  });
  const { loadConfig, allowed } = createConfigAndTokenGuard({
    ROOT, log() {}, setRoleInjectMaxChars() {}, safeResolveAgyBinary: value => value,
  });
  const cfg = loadConfig();
  const calls = [];
  const ctx = {
    ROOT, cfg, allowed, log() {}, seedContactsCacheFromDisk() {}, reconcileSessionPolicies() {},
    resolveSessionDisplayMeta(key) { return { groupName: key.startsWith('wechat:') ? '微信' : 'QQ' }; },
    readConfigObject: read, atomicWriteJson: write,
    cancelProactiveCheckV2(key) { calls.push(['cancel', key]); },
    scheduleProactiveCheckV2(key) { calls.push(['schedule', key]); },
  };
  const route = createConsoleAdminRoutes(ctx);
  const request = async (body, url = endpoint, headers = {}) => {
    let result;
    assert.equal(await route({ method: body ? 'POST' : 'GET', headers }, {}, new URL(url, 'http://localhost'), {
      readBody: async () => body, sendJson: (data, status = 200) => { result = { ...data, status }; },
    }), true);
    return result;
  };
  return { cfg, ctx, read, loadConfig, request, calls };
}

test('旧配置保持原开关，显式启用人格破冰不会打开总开关，重载后旧客户端不会降级', async t => {
  const { cfg, read, loadConfig, request, calls } = fixture(t);
  assert.deepEqual(cfg.heartIcebreakerGroupIds, []);
  const initial = await request();
  assert.equal(initial.masterEnabled, false);
  assert.deepEqual(initial.groups[0], { id: user, name: 'QQ', enabled: false });
  assert.equal((await request({ groupId: user, enabled: true, mode: 'heart' })).mode, 'heart');
  assert.deepEqual(cfg.heartIcebreakerGroupIds, [qq]);
  assert.equal((await request()).masterEnabled, false);
  assert.deepEqual((await request()).groups[0], { id: user, name: 'QQ', enabled: true, mode: 'heart' });
  await request({ groupId: qq, enabled: true });
  assert.deepEqual(read().proactiveGroupIds, [user]);
  assert.deepEqual(loadConfig().heartIcebreakerGroupIds, [qq]);
  assert.deepEqual(read().untouched, { key: 'value' });
  assert.deepEqual(calls, [['schedule', qq]]);
});

test('切换模式撤销旧定时器后再排程，裸群号和显式键共享选择，微信同号不串台', async t => {
  const { cfg, read, request, calls } = fixture(t, { proactiveGroupIds: [qq, user, wx] });
  const select = mode => request({ groupId: user, enabled: mode !== 'off', mode });
  await select('heart');
  assert.deepEqual(calls, [['cancel', qq], ['cancel', 'group:' + user], ['schedule', qq]]);
  assert.deepEqual((await request()).groups.map(x => x.mode), ['heart', undefined, undefined]);
  calls.length = 0;
  await select('random');
  await select('random');
  assert.deepEqual(calls, [['cancel', qq], ['cancel', 'group:' + user], ['schedule', qq]]);
  assert.deepEqual(cfg.heartIcebreakerGroupIds, []);
  calls.length = 0;
  await select('off');
  assert.deepEqual(read().proactiveGroupIds, [wx]);
  assert.deepEqual(calls, [['cancel', qq], ['cancel', 'group:' + user]]);
});

test('配置读入忽略未被选中、格式无效、私聊和跨平台同号的冒泡模式', t => {
  const { cfg } = fixture(t, {
    proactiveGroupIds: [qq, wx, 'wechat:group:10002'],
    heartIcebreakerGroupIds: [user, qq, wx, '10002', 'qq:private:10001', ['10001'], '0', '10003'],
  });
  assert.deepEqual(cfg.heartIcebreakerGroupIds, [qq]);
});

test('拒绝非控制台、被禁止的群、非法模式和越权写入', async t => {
  const { read, request, calls } = fixture(t, { deny: { groups: [10002] } });
  const original = read();
  const select = { groupId: user, enabled: true, mode: 'heart' };
  for (const groupId of [wx, 'wechat:10001', 'private:10001', 'qq:private:10001', ['10001'], 10002, 99999, '-1', '0010001']) {
    assert.equal((await request({ ...select, groupId })).status, 400, '' + groupId);
  }
  for (const mode of [null, {}, 'off', 'test']) assert.equal((await request({ ...select, mode })).status, 400);
  assert.equal((await request({ ...select, enabled: false })).status, 400);
  assert.equal((await request(select, endpoint, { 'x-agent-token': 'fake' })).status, 403);
  assert.equal((await request(null, endpoint, { 'x-agent-call': '' })).status, 403);
  assert.equal((await request({ allow: { groups: [] } }, '/api/whitelist', { 'x-agent-token': '' })).status, 403);
  assert.deepEqual(read(), original);
  assert.deepEqual(calls, []);
});

test('同时修改两群互不覆盖，保存失败不切换定时器，移出白名单时清除所有旧键及人格模式', async t => {
  const { cfg, ctx, read, request, calls } = fixture(t);
  await Promise.all([user, '10002'].map(groupId => request({ groupId, enabled: true, mode: 'heart' })));
  assert.deepEqual(read().heartIcebreakerGroupIds, [qq, 'qq:group:10002']);
  calls.length = 0;
  const write = ctx.atomicWriteJson;
  ctx.atomicWriteJson = () => { throw Error('disk full'); };
  await assert.rejects(request({ groupId: qq, enabled: true, mode: 'random' }), /disk full/);
  assert.deepEqual(cfg.heartIcebreakerGroupIds, read().heartIcebreakerGroupIds);
  assert.deepEqual(calls, []);
  ctx.atomicWriteJson = write;
  await request({ allow: { groups: [wx, 10002] } }, '/api/whitelist');
  assert.deepEqual(read().proactiveGroupIds, ['10002']);
  assert.deepEqual(read().heartIcebreakerGroupIds, ['qq:group:10002']);
  assert.deepEqual(calls, [['cancel', qq], ['cancel', 'group:' + user]]);
  await request({ allow: { groups: [wx, user, 10002] }, deny: { groups: [10002] } }, '/api/whitelist');
  assert.deepEqual(cfg.proactiveGroupIds, []);
  assert.deepEqual(read().heartIcebreakerGroupIds, []);
});

test('切换黑名单时取消被移除的人格群且不得回落到随机，保留原有其他冒泡群', async t => {
  const { cfg, request, calls } = fixture(t, { proactiveGroupIds: [user, wx], heartIcebreakerGroupIds: [qq] });
  await request({ allow: { groups: [] }, groupAccessMode: 'blacklist' }, '/api/whitelist');
  assert.deepEqual(cfg.heartIcebreakerGroupIds, []);
  assert.deepEqual(cfg.proactiveGroupIds, [wx]);
  assert.deepEqual(calls, [['cancel', qq], ['cancel', 'group:' + user]]);
  assert.equal((await request({ groupId: user, enabled: true, mode: 'heart' })).status, 400);
  assert.deepEqual(cfg.proactiveGroupIds, [wx]);
});

test('控制台仅对 QQ 显示人格选项，提交互斥模式，失败回滚选择和样式', async t => {
  const f = fixture(t);
  const listeners = {};
  const elements = Object.fromEntries(['v2FeatureHub', 'v2HubBody', 'v2GroupProactivePage', 'v2GroupProactiveList', 'v2GroupProactiveStatus']
    .map(id => [id, { children: [], replaceChildren() {}, addEventListener(type, fn) { listeners[id + type] = fn; } }]));
  const globals = {
    document: { getElementById: id => elements[id] ?? null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} },
    window: { addEventListener() {} }, mountLiquidSegmented() {}, esc: String, showConsoleToast() {},
    api: (url, method, body) => f.request(body, url),
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  await import('../public/views/social-v2-proactive-and-groups.js');
  const open = async () => {
    listeners.v2HubBodyclick({ target: { closest: s => s === '[data-open-proactive-groups]' } });
    await settle();
    return elements.v2GroupProactiveList.innerHTML;
  };
  const html = await open();
  assert.equal((html.match(/value="heart"/g) || []).length, 2);
  assert.equal((html.match(/value="off" selected/g) || []).length, 3);
  const styles = [];
  const input = {
    dataset: { proactiveGroup: user, savedMode: 'off' }, value: 'heart',
    closest: () => ({ classList: { toggle: (...args) => styles.push(args) } }),
  };
  const change = async () => {
    listeners.v2GroupProactiveListchange({ target: { closest: () => input } });
    await settle();
    assert.equal(input.disabled, false);
  };
  await change();
  assert.equal(input.dataset.savedMode, 'heart');
  assert.deepEqual(f.cfg.heartIcebreakerGroupIds, [qq]);
  assert.match(await open(), /value="heart" selected/);
  input.value = 'off';
  f.ctx.atomicWriteJson = () => { throw Error('disk full'); };
  await change();
  assert.equal(input.value, 'heart');
  assert.deepEqual(styles, [['is-off', false]]);
});
