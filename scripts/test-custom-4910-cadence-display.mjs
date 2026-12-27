import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';
import { createWakeTriggerAndDigestHelpers } from '../src/bridge/wake-scheduler-runtime.js';
import { parsePlatformKey } from '../src/platform-key.js';
import { evalConsoleViewInVm } from './helpers/console-view-vm.mjs';

const now = Date.UTC(2026, 11, 27, 4);
const qq = 'qq:group:501';
const wx = 'wechat:group:501';
const denied = 'qq:group:502';
const idle = 'qq:group:503';
const dm = 'qq:private:501';

function session(n, probability = .03) {
  const recentMessages = Array.from({ length: n }, (_, i) => ({
    time: now - 300000 + i, userId: 'person-secret', sender: 'nickname-secret', plain: 'message-secret',
  }));
  recentMessages.push({ time: now, isSelf: true }, { time: now - 300001 });
  return {
    wakeConfig: { mode: 'diving', triggers: { probability } }, recentMessages,
    unread: [], smartChimeReplyTimes: [now - 86400000], smartChimeNonOwnerTimes: [now - 100],
  };
}

function fixture(t) {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => assert.fail('监控不得消耗随机数'));
  const cfg = { allow: { groups: [qq, wx, idle] }, socialV2: { smartChime: {} } };
  const conversations = new Map([[qq, session(6)], [wx, session(60, .18)], [denied, session(25)], [dm, session(7)]]);
  const presets = new Map();
  const ctx = {
    cfg, currentMode: 'reserved2', socialV2: { conversations },
    allowed: (kind, id, _cfg, platform) => platform + ':' + kind + ':' + id !== denied,
    resolveSessionWakeOverrideV2: key => ({ preset: presets.get(key) || '' }),
    getSocialV2State: key => conversations.get(key),
    defaultWakeConfigV2: () => ({ mode: 'diving', triggers: { probability: .03 } }),
    computeWakeSafetyV2: () => ({}), agentTokenOk: (_key, token) => token === 'valid',
    v2SessionAllowed: key => key !== denied, v2ToolEnabled: () => true,
    saveSocialV2State: () => assert.fail('监控不得落盘'),
  };
  const route = createSocialV2WakeAndWaitRoutes(ctx);
  async function get(path, headers = {}, status = 200) {
    let result;
    await route({ method: 'GET', headers }, {}, new URL(path, 'http://mock.invalid'), {
      sendJson: (value, code = 200) => { assert.equal(code, status); result = value; },
    });
    assert.equal(result.ok, status === 200);
    return result;
  }
  const list = () => get('/api/socialV2/states');
  const state = (key = qq, headers, status) => get('/api/socialV2/state?key=' + encodeURIComponent(key), headers, status);
  const read = async key => (await state(key)).groupCadence;
  return { cfg, ctx, presets, conversations, list, state, read };
}

test('群列表与详情同源，按平台隔离，只有控制台准入群包含无正文的统计', async t => {
  const { cfg, ctx, list, state, conversations } = fixture(t);
  const before = structuredClone({ cfg, conversations });
  const res = await list();
  const rows = new Map(res.conversations.map(row => [row.key, row]));
  for (const [key, count, level, probability] of [[qq, 6, 'normal', .2], [wx, 60, 'flood', .09]]) {
    const d = rows.get(key).groupCadence;
    assert.deepEqual(d, (await state(key)).groupCadence);
    assert.deepEqual([d.messageCount, d.level, d.probability, d.smartBase, d.cooldownSec, d.legacyUsed],
      [count, level, probability, .2, 30, false]);
  }
  assert.deepEqual([rows.get(idle).groupCadence.level, rows.get(idle).groupCadence.probability], [null, null]);
  assert.equal(conversations.has(idle), false);
  assert.doesNotMatch(JSON.stringify(res), /secret|recentMessages|distinctUsers|plain|userId/);
  for (const key of [dm, denied]) {
    assert.ok(!('groupCadence' in rows.get(key)));
    assert.ok(!('groupCadence' in await state(key)));
  }
  for (const [key, token, status] of [[qq, 'invalid', 403], [qq, 'valid', 200], [denied, 'valid', 403]]) {
    assert.ok(!('groupCadence' in await state(key, { 'x-agent-token': token }, status)));
  }
  for (const headers of [{ 'x-agent-call': '1' }, { 'x-agent-token': '' }]) {
    assert.ok(!('groupCadence' in await state(qq, headers)));
  }
  ctx.v2SessionAllowed = () => false;
  assert.ok((await list()).conversations.every(c => !c.groupCadence));
  assert.deepEqual({ cfg, conversations }, before);
});

test('四档边界含 5 分钟整、忽略机器人消息，动态关闭、封顶、精度与兼容模式均对齐实际抽选', async t => {
  const { cfg, ctx, conversations, read } = fixture(t);
  let roll;
  Math.random.mock.mockImplementation(() => {
    assert.notEqual(roll, undefined, '读取快照不应抽样');
    return roll;
  });
  const { evaluateWakeTriggerV2 } = createWakeTriggerAndDigestHelpers({
    ...ctx, parsePlatformKey, isGroupMutedNow: () => false, hasAtAllWithoutExplicitSelf: () => false,
    getSelfNickCandidates: () => [], saveSocialV2State() {},
  });
  for (const [n, expected, smart = {}, level] of [
    [0, .25, {}, 'quiet'], [5, .25, {}, 'quiet'], [6, .2, {}, 'normal'], [24, .2, {}, 'normal'],
    [25, .15, {}, 'busy'], [59, .15, {}, 'busy'], [60, .09, {}, 'flood'],
    [60, .2, { dynamicCadence: false }, 'flood'], [2, 1, { chimeProbability: .98 }, 'quiet'],
    [1, .038, { chimeProbability: .03 }, 'quiet'], [60, .0135, null, 'flood'],
  ]) {
    const st = session(n);
    conversations.set(qq, st);
    cfg.socialV2.smartChime = smart;
    const d = await read();
    assert.deepEqual([d.level, d.probability, d.legacy, d.legacyUsed, d.cooldownSec],
      [level, expected, .03, !smart, smart ? 30 : null]);
    if (smart?.dynamicCadence === false) assert.deepEqual([d.dynamic, d.scale], [false, 1]);
    const text = '大家周末想去哪儿玩？';
    for (const [value, hit] of [[expected - .00001, 'probability'], [expected, null]]) {
      roll = value;
      assert.equal(evaluateWakeTriggerV2(qq, structuredClone(st), { user_id: '2', message: [] },
        'group', text, text, false), hit);
      roll = undefined;
    }
  }
});

test('单群和全局省流仅在传统概率归零时阻止智能随机插话，直接触发、暂停和关闭均不显示抽选', async t => {
  const { cfg, ctx, presets, conversations, read } = fixture(t);
  const st = conversations.get(qq);
  const tr = st.wakeConfig.triggers;
  presets.set(qq, 'eco');
  assert.equal((await read()).probability, .2);
  tr.probability = 0;
  assert.equal((await read()).blocked, 'eco');
  presets.clear();
  assert.equal((await read()).probability, .2);
  cfg.socialV2.activePreset = 'eco';
  assert.equal((await read()).blocked, 'eco');
  tr.anyMessage = true;
  assert.equal((await read()).blocked, 'anyMessage');
  presets.set(qq, 'at_only');
  assert.equal((await read()).blocked, 'at_only');
  presets.clear();
  cfg.socialV2.activePreset = '';
  tr.anyMessage = false;
  tr.probability = .03;
  for (const [object, key, value, blocked] of [
    [cfg.socialV2.smartChime, 'chimeProbability', 0, 'zero'], [st, 'mutedUntil', now + 10, 'muted'],
    [st, 'postMuteWaitExplicitAt', true, 'post_mute'], [cfg.socialV2, 'enabled', false, 'disabled'],
    [ctx.socialV2, 'paused', true, 'paused'], [ctx, 'currentMode', 'closed-agent', 'disabled'],
  ]) {
    const prior = object[key];
    object[key] = value;
    const d = await read();
    assert.deepEqual([d.blocked, d.probability, d.legacyUsed], [blocked, null, false]);
    object[key] = prior;
  }
});

test('余温提升与冷却按实际窗口计算，夜间静默和不活跃会话分别显示', async t => {
  const { cfg, read, conversations } = fixture(t);
  const st = conversations.get(qq);
  st.smartChimeLastAt = now - 1200;
  cfg.socialV2.smartChime = { followUpWindowSec: 120, chimeCooldownSec: 35, followUpCooldownSec: 4 };
  const before = structuredClone(st);
  const d = await read();
  assert.deepEqual([d.probability, d.cooldownSec, d.cooling, d.followUp], [.75, 4, 3, true]);
  assert.deepEqual(st, before);
  st.recentMessages.find(m => m.isSelf).time = now - 90000;
  assert.equal((await read()).probability, .475);
  cfg.socialV2.smartChime = { nightQuietStartHour: 0, nightQuietEndHour: 24 };
  assert.equal((await read()).nightQuiet, true);
  st.recentMessages = [];
  const unknown = await read();
  assert.deepEqual([unknown.level, unknown.messageCount, unknown.probability], [null, null, null]);
  delete st.recentMessages;
  assert.deepEqual(await read(), unknown);
});

test('旧键只按唯一匹配会话读取，有同号或平台权限冲突时不回传抽选数据', async t => {
  const { ctx, conversations, presets, read } = fixture(t);
  const bare = 'group:501';
  ctx.getSocialV2State = () => conversations.get(qq);
  assert.equal(await read(bare), undefined);
  conversations.delete(wx);
  presets.set(qq, 'at_only');
  assert.equal((await read(bare)).blocked, 'at_only');
  ctx.resolveSessionPlatform = () => ({ status: 'ambiguous' });
  assert.equal(await read(bare), undefined);
  ctx.resolveSessionPlatform = () => ({ ok: true, platform: 'qq' });
  ctx.v2SessionAllowed = key => key !== qq;
  assert.equal(await read(bare), undefined);
});

function consoleFixture(api) {
  const nodes = new Map();
  function control(id) {
    if (!nodes.has(id)) {
      const listeners = {};
      nodes.set(id, { id, listeners, value: '', dataset: {}, style: {}, innerHTML: '', textContent: '',
        addEventListener: (type, fn) => { listeners[type] = fn; }, querySelectorAll: () => [] });
    }
    return nodes.get(id);
  }
  const ui = {
    window: { __msCatalogLoaded: true, addEventListener() {} },
    document: {
      getElementById: id => /^(v2|voice|role|newRole|simPrompt|dshModel|tsSend|restartBtn|clearWsBtn|sdWakeBody|ovPreset)/.test(id)
        ? control(id) : null,
      addEventListener() {}, querySelectorAll: () => [],
    },
    msFamilies: [], MS_EFFORT_DEFS: [], sendVoiceFromConsole() {}, updateRoleEditorWarnings() {},
    syncRoleEditorBackdropScroll() {}, setLgSliderPct() {}, upgradeLgGlassSliders() {}, api,
    LIVE_TRIGGER_TAG_LABELS: { probability: '随机接话', atmention: '被 @' },
    esc: value => String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  };
  for (const view of ['social-v2', 'onboarding-presets-and-doctor', 'overview-dashboard', 'sessions']) {
    evalConsoleViewInVm(view, ui, { includeCompanions: false });
  }
  ui.buildUnifiedTargetRows = () => [];
  return { ui, control };
}

test('卡片、折叠摘要、群详情和排序统一显示服务端合格消息抽选率，编辑旧值不改快照', async t => {
  const { cfg, list, state, conversations } = fixture(t);
  conversations.get(qq).lastWakeReason = 'probability';
  const states = await list();
  const { ui, control } = consoleFixture(async (path, method) => {
    assert.equal(path, '/api/socialV2/states');
    assert.equal(method, undefined);
    return states;
  });
  control('v2WakeSortSelect').value = 'prob_desc';
  control('v2ScChimeProb').value = '99';
  control('v2ProbSlider').value = '28';
  const board = control('v2WakeMonitorList');
  const slider = control('groupSlider');
  const status = control('status');
  const label = control('label');
  slider.dataset.groupProbSlider = label.dataset.groupProbLabel = qq;
  slider.closest = () => ({ querySelector: () => status });
  board.querySelectorAll = q => ({
    '[data-group-prob-slider]': [slider], '[data-group-prob-label]': [label],
  }[q] || []);
  await ui.renderV2WakeMonitor();
  const html = board.innerHTML;
  assert.match(html, /正常 · 合格消息抽选率 20%/);
  assert.match(html, /刷屏 · 合格消息抽选率 9%/);
  assert.match(html, /传统概率 3%（未生效）/);
  assert.match(html, /智能插话基础概率 20%/);
  assert.match(html, /冷却 30 秒/);
  assert.match(html, /上次唤醒：随机接话/);
  assert.match(html, /暂无活跃度数据/);
  assert.doesNotMatch(html, /合格消息抽选率 (3|18|99|28)%|随机 3%|接话概率: 3%|未准入/);
  assert.ok(html.indexOf(qq) < html.indexOf(wx) && html.indexOf(wx) < html.indexOf(idle));
  slider.value = '29';
  slider.listeners.input();
  assert.equal(status.textContent, '未保存');
  assert.equal(label.textContent, '29%');
  assert.equal(board.innerHTML, html);
  board.querySelector = () => status.dataset.pending && status;
  const previous = states.conversations;
  states.conversations = [];
  await ui.renderV2WakeMonitor({ passive: true });
  assert.equal(board.innerHTML, html, '全局设置自动刷新不覆盖未保存的群微调');
  states.conversations = previous;
  const detail = ui.formatWakeStatus(await state(qq));
  assert.match(detail, /正常 · 合格消息抽选率 20%/);
  assert.doesNotMatch(detail, /普通消息概率|29%|99%/);
  assert.doesNotMatch(ui.formatWakeStatus(await state(dm)), /合格消息|智能插话|传统概率/);
  ui.renderOverviewPresetTile({ ...cfg.socialV2, wake: { recommendedProbability: .03 } }, false);
  assert.match(control('ovPresetMeta').textContent, /智能基础 20%/);
  control('v2WakeSearchInput').value = wx;
  await ui.renderV2WakeMonitor({ useCache: true });
  assert.match(board.innerHTML, /刷屏 · 合格消息抽选率 9%/);
  assert.doesNotMatch(board.innerHTML, /合格消息抽选率 20%/);
});

test('切换同号微信和 QQ 群，迟到响应、失败和错群响应均不会覆盖当前展示', async t => {
  const { state } = fixture(t);
  const wait = Promise.withResolvers();
  const { ui, control } = consoleFixture(async path => {
    if (path.startsWith('/api/socialV2/state?key=')) {
      return path.endsWith(encodeURIComponent(qq)) ? wait.promise : state(wx);
    }
    return {};
  });
  const first = ui.openSessionDetailDrawer(qq);
  await ui.openSessionDetailDrawer(wx);
  const drawer = control('sdWakeBody');
  assert.match(drawer.innerHTML, /刷屏 · 合格消息抽选率 9%/);
  wait.resolve(await state(qq));
  await first;
  assert.match(drawer.innerHTML, /刷屏 · 合格消息抽选率 9%/);
  for (const response of [await state(qq), { ok: false, error: '403' }]) {
    ui.api = async () => response;
    await ui.openSessionDetailDrawer(wx);
    assert.match(drawer.innerHTML, /无法读取当前会话/);
    assert.doesNotMatch(drawer.innerHTML, /抽选率/);
  }
});

test('刷新失败后清除缓存，过期响应和后续搜索均无法重新展示已失效群状态', async t => {
  const { list } = fixture(t);
  const states = await list();
  const { ui, control } = consoleFixture(async () => states);
  await ui.renderV2WakeMonitor();
  const board = control('v2WakeMonitorList');
  assert.match(board.innerHTML, /合格消息抽选率/);
  const pending = Promise.withResolvers();
  ui.api = () => pending.promise;
  const stale = ui.renderV2WakeMonitor();
  ui.api = async () => ({ ok: false, error: '403' });
  await ui.renderV2WakeMonitor();
  pending.resolve(states);
  await stale;
  assert.match(board.innerHTML, /读取失败/);
  await ui.renderV2WakeMonitor({ useCache: true });
  assert.doesNotMatch(board.innerHTML, /合格消息抽选率/);
});

test('禁用、兼容、固定、未知和恶意标签不会显示为普通智能抽选', async t => {
  const { state, cfg, conversations } = fixture(t);
  const { ui } = consoleFixture();
  const st = conversations.get(qq);
  st.lastWakeReason = '<img src=x>';
  cfg.socialV2.smartChime = null;
  const legacy = ui.formatWakeStatus(await state());
  assert.match(legacy, /传统概率 3%（生效）/);
  assert.doesNotMatch(legacy, /智能插话基础概率|<img/);
  assert.match(legacy, /&lt;img/);
  cfg.socialV2.smartChime = { dynamicCadence: false };
  assert.match(ui.formatWakeStatus(await state()), /调频关闭 · 合格消息抽选率 20%/);
  st.wakeConfig.triggers.anyMessage = true;
  const all = ui.formatWakeStatus(await state());
  assert.match(all, /全部消息触发，跳过抽选/);
  assert.doesNotMatch(all, /合格消息抽选率 [0-9]/);
  assert.equal(ui.describeGroupCadence({}).summary, '暂无插话数据');
  assert.equal(ui.describeGroupCadence({ isAllowed: false, groupCadence: {} }).summary, '未准入');
});
