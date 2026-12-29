import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import { normalizeAffectionConfig } from '../src/affection-system.js';
import { evalConsoleViewInVm } from './helpers/console-view-vm.mjs';

const template = assembleConsoleTemplate(fileURLToPath(new URL('../public/console.html', import.meta.url)));
const profile = { groupId: '12345', userId: '10001', nickname: '小明', affinity: 21, familiarity: 81, trust: 5.2, intimacy: 24.8 };
const scores = { affinity: 21, familiarity: 81, trust: 5.2, intimacy: 24.8 };
const event = {
  groupId: profile.groupId, nickname: profile.nickname, createdAt: Date.UTC(2026, 11, 29),
  reason: '模拟原话不展示', damperNote: '旧版评语不展示',
  quality: {
    kind: 'hurt', status: 'limited', reasons: ['单日扣分上限', '单日扣分上限'],
    before: { ...scores, affinity: 24 }, after: scores, requested: { affinity: -5 },
  },
};

function panel(config, { profiles = [], recentLogs = [], reject = false } = {}) {
  const fields = {};
  for (const [, id] of template.matchAll(/id="((?:aff|memAffMode)\w+|memDetailPane)"/g)) {
    fields[id] = {
      dataset: {}, innerHTML: '', disabled: false, querySelectorAll: () => [], querySelector: () => null,
      addEventListener(name, fn) { this[name] = fn; },
    };
  }
  const writes = [];
  const notices = [];
  const ctx = vm.createContext({
    window: {}, URLSearchParams,
    document: { getElementById: (id) => fields[id], querySelectorAll: () => [] },
    esc: (str) => String(str ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    patchHtmlIfChanged(el, html) { el.innerHTML = html; return true; },
    showConsoleToast: (s) => notices.push(s),
    api: async (url, method = 'GET', body) => {
      if (method === 'GET') return { ok: true, config: { ...config }, profiles, recentLogs };
      assert.equal(url, '/api/memory-v2/affection/config');
      assert.equal(method, 'POST');
      writes.push({ ...body });
      if (reject) return { ok: false, error: '模拟保存失败' };
      config = normalizeAffectionConfig(body, config);
      return { ok: true, config: { ...config } };
    },
  });
  evalConsoleViewInVm('memory', ctx);
  return { ctx, fields, writes, notices, state: vm.runInContext('memUiState', ctx) };
}

test('旧版没有评分方式时隐藏切换选项，单独保留历史分数与流水', async () => {
  const { ctx, fields, writes } = panel({}, {
    profiles: [{ ...profile, familiarity: undefined }],
    recentLogs: [{ nickname: '小明', beforeScore: 24, afterScore: 21, appliedDelta: -3, reason: '旧记录' }],
  });
  await fields.memAffModeSwitch.click();
  await fields.affCfgSaveBtn.click();
  await ctx.loadMemAffectionTab();
  await fields.memAffModeSwitch.click();
  assert.equal(fields.memAffModePanel.hidden, true);
  assert.equal(writes.length, 0);
  assert.match(fields.affTableWrap.innerHTML, /熟悉 21/);
  assert.doesNotMatch(fields.affTableWrap.innerHTML, /熟悉度/);
  assert.match(fields.affRecentLogsList.innerHTML, /旧记录/);
});

test('明确切换后只修改评分方式，自动保存其他设置不会切回或覆盖暂停的旧参数', async () => {
  const initial = normalizeAffectionConfig({ passiveWarmupCap: 16, decayGraceDays: 13, ambientWarmupCap: 2, mergeAllUserAffection: false });
  const { ctx, fields, writes, state } = panel(initial);
  state.overview = { profiles: [] };
  let refreshed = 0;
  ctx.refreshSqliteMemoryOverview = ({ force }) => { if (force) refreshed++; };
  await ctx.loadMemAffectionTab();
  assert.equal(writes.length, 0);
  assert.equal(fields.memAffModePanel.hidden, false);
  await fields.memAffModeSwitch.click();
  assert.deepEqual(writes[0], { relationshipMode: 'quality' });
  assert.equal(fields.affCfgWarmupCap.disabled, true);
  assert.equal(fields.affCfgDecayGraceDays.disabled, true);
  fields.affCfgWarmupCap.value = 38;
  fields.affCfgDailyMaxDrop.value = 14;
  await fields.affCfgSaveBtn.click();
  assert.equal(writes[1].dailyMaxDrop, 14);
  for (const k of ['relationshipMode', 'passiveWarmupCap', 'decayGraceDays']) assert.equal(k in writes[1], false);
  assert.equal(state.affData.config.relationshipMode, 'quality');
  await fields.memAffModeSwitch.click();
  assert.deepEqual(writes[2], { relationshipMode: 'legacy' });
  assert.equal(refreshed, 2);
  assert.equal(fields.affCfgWarmupCap.disabled, false);
  assert.equal(fields.affCfgWarmupCap.value, '16');
  assert.deepEqual({ ...state.affData.config }, { ...initial, dailyMaxDrop: 14 });
});

test('切换失败保留原有显示与当前参数', async () => {
  const { ctx, fields, notices, state } = panel({ relationshipMode: 'legacy' }, { reject: true });
  await ctx.loadMemAffectionTab();
  await fields.memAffModeSwitch.click();
  assert.equal(state.affData.config.relationshipMode, 'legacy');
  assert.equal(fields.memAffModeSwitch.disabled, false);
  assert.equal(fields.affCfgWarmupCap.disabled, false);
  assert.match(notices.at(-1), /模拟保存失败/);
});

test('切换响应丢失后只重新读取配置，不重复切换', async () => {
  const { ctx, fields, notices, state } = panel({ relationshipMode: 'legacy' });
  await ctx.loadMemAffectionTab();
  const calls = [];
  ctx.api = async (url, method = 'GET') => {
    calls.push(method);
    if (method === 'POST') throw new Error('模拟连接中断');
    return { ok: true, config: { relationshipMode: 'quality' } };
  };
  await fields.memAffModeSwitch.click();
  assert.deepEqual(calls, ['POST', 'GET']);
  assert.match(notices.at(-1), /没收到切换结果/);
  assert.equal(state.affData.config.relationshipMode, 'quality');
  assert.equal(fields.memAffModeSwitch.disabled, false);
});

test('同一成员的好感与熟悉独立展示，列表和档案均能核对限幅前后且没有旧评语', async () => {
  const { ctx, fields, state } = panel({ relationshipMode: 'quality' }, { profiles: [profile], recentLogs: [event] });
  await ctx.loadMemAffectionTab();
  state.memberDetail = { profile, affectionLogs: [event] };
  ctx.renderMemDetailPane(profile, false);
  for (const html of [fields.affTableWrap.innerHTML, fields.memDetailPane.innerHTML]) {
    assert.match(html, /好感 21/);
    assert.match(html, /熟悉度 81/);
    assert.doesNotMatch(html, /熟悉 21/);
  }
  for (const html of [fields.affRecentLogsList.innerHTML, fields.memDetailPane.innerHTML]) {
    assert.match(html, /冒犯 · 已限幅/);
    assert.match(html, /好感 24 → 21（原评 -5）/);
    assert.match(html, /信任 5.2 · 亲密 24.8/);
    assert.equal(html.match(/单日扣分上限/g)?.length, 1);
    assert.doesNotMatch(html, /模拟原话|旧版评语/);
  }
});

test('去重、空分数和异常字段不产生伪造变动或未转义 HTML', () => {
  const { ctx } = panel({});
  const html = ctx.renderMemQualityLogHtml({
    ...event, nickname: '<img onerror=1>', quality: {
      kind: '__proto__', status: 'skipped', reasons: ['同一事件已合并', '<script>'],
      before: { ...scores, trust: '<b>' }, after: scores,
    },
  }, true);
  assert.match(html, /关系事件 · 未计分/);
  assert.match(html, /同一事件已合并/);
  assert.doesNotMatch(html, /<img|<script>|→|信任|模拟原话/);
  assert.match(ctx.renderAffectionBadgeHtml(24, true, true, 0), /好感 24 🔒.*熟悉度 0/);
});
