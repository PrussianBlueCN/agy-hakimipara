import assert from 'node:assert/strict';
import test from 'node:test';
import { evalConsoleViewInVm } from './helpers/console-view-vm.mjs';

// Use the console's own scripts with local status fixtures only. No HTTP, CLI or browser.
function consoleFixture() {
  const node = () => ({
    dataset: {}, textContent: '', classList: { add() {}, toggle() {}, remove() {} },
    addEventListener() {}, setAttribute() {}, after() {}, querySelector: () => node(),
    appendChild() {}, replaceChildren() {},
  });
  const ids = [
    'section-activity', 'refreshConsole', 'consoleTokenInput', 'slangModalOverlay',
    'statusText', 'dshProviderText', 'liveCurrentModel', 'msQuotaFallbackBanner',
    'smLeadDot', 'smTitle', 'smRowEngine', 'smNameEngine', 'smValEngine',
    'accessSummary', 'lastUpdated', 'connectionAlert', 'dshModelSelect', 'dshEffortSelect',
    'msChannelHint', 'msResolvedIdPreview',
    'liveSessionFilter', 'liveAutoScroll', 'liveClearBtn', 'liveAbortBtn', 'liveInjectSelect',
    'liveInjectSend', 'liveInjectText',
  ];
  const el = Object.fromEntries(ids.map(id => [id, node()]));
  const ui = {
    document: {
      getElementById: id => el[id] || null, createElement: node,
      querySelectorAll: () => [], querySelector: node, addEventListener() {},
    },
    window: { addEventListener() {} }, MutationObserver: class { observe() {} },
    renderOnebotHealth() {}, renderObservabilityCard() {},
    currentConsolePage: 'settings', __ovExtrasFetchAt: 1,
  };
  for (const view of ['models', 'router']) evalConsoleViewInVm(view, ui, { includeCompanions: false });
  const status = overrides => ({
    backend: 'agy-cli', onebot: { connected: true },
    agy: {
      backend: 'agy-cli', defaultModel: 'gemini-neon', defaultEffort: 'high',
      binaryExists: true, activeTurns: 0, quotaRouting: { next: 'api', resolvedModel: 'gemini-neon-high' },
      ...overrides,
    },
  });
  return { ui, el, show: overrides => ui.updateOverview(status(overrides)) };
}

test('quota route preview, running session and missing/blocked model stay distinct', () => {
  const { show, el } = consoleFixture();
  show({});
  assert.equal(el.smNameEngine.textContent, 'Gemini API (CLI)');
  assert.match(el.statusText.textContent, /Gemini API .*就绪/);
  const running = { running: true, activeBackend: 'client-ls', activeModel: 'claude-sonnet', activeEffort: 'low' };
  show({ activeTurns: 1, sessions: [running, { running: false, lastBackend: 'openai-compat' }] });
  assert.equal(el.smNameEngine.textContent, '客户端引擎');
  assert.equal(el.liveCurrentModel.textContent, 'claude-sonnet · low');
  assert.match(el.statusText.textContent, /客户端引擎 思考中.*下次 Gemini API/);
  show({ activeTurns: 1, sessions: [{ ...running, activeBackend: '', lastBackend: 'gemini-cli' }] });
  assert.equal(el.smNameEngine.textContent, '等待调度');
  show({ activeTurns: 2, sessions: [running, { running: true, activeBackend: 'gemini-cli', activeModel: 'gemini-neon' }] });
  assert.equal(el.dshProviderText.textContent, '多通道');
  assert.equal(el.liveCurrentModel.textContent, '多个模型');
  const blocked = { quotaRouting: { next: '', modelBlocked: true }, engineReady: true };
  show({ ...blocked, activeTurns: 1, sessions: [running] });
  assert.match(el.statusText.textContent, /思考中.*不可用/);
  show(blocked);
  assert.match(el.statusText.textContent, /模型或强度不可用/);
  assert.equal(el.smTitle.textContent, '告警');
  show({ binaryExists: false, engineReady: true });
  assert.match(el.statusText.textContent, /需安装/);
  assert.equal(el.smTitle.textContent, '异常');
});

test('direct Gemini HTTP, subscription, threshold and 429 retain their own labels', async () => {
  const { show, el, ui } = consoleFixture();
  const http = { backend: 'gemini-api', quotaRouting: { next: 'external' }, externalApi: { geminiModel: 'direct', geminiReady: true } };
  show(http);
  assert.equal(el.dshProviderText.textContent, 'Gemini API');
  assert.equal(el.liveCurrentModel.textContent, 'direct');
  assert.equal(ui.isExternalEngineActive(), true);
  ui.api = async () => ({
    backend: 'agy-cli', provider: 'gemini-api', model: 'direct', reasoningEffort: 'none',
    models: [{ id: 'direct' }], externalApi: http.externalApi,
  });
  await ui.refreshDshModel();
  assert.equal(el.liveCurrentModel.textContent, 'direct');
  show({ quotaRouting: { next: 'account' } });
  assert.equal(el.smNameEngine.textContent, 'AGY CLI');
  ui.HakimiReasoning = { resolve: () => ({ label: '增强' }), provider: () => 'OpenAI API' };
  const fb = {
    backend: 'openai-compat', quotaRouting: { next: 'external' }, quotaFallbackActive: true,
    quotaFallbackBackend: 'openai-compat', quotaPercent: 0, quotaThresholdPercent: 15,
    externalApi: { openaiModel: 'fallback', openaiReady: true },
  };
  show({ ...fb, quotaFallbackReason: 'threshold' });
  assert.match(el.statusText.textContent, /阈值接管.*剩余 0%.*15%/);
  assert.equal(el.liveCurrentModel.textContent, 'fallback · 增强');
  ui.api = async () => ({ backend: 'agy-cli', provider: 'antigravity', model: 'gemini-x', models: [{ id: 'gemini-x' }] });
  await ui.refreshDshModel();
  assert.equal(el.liveCurrentModel.textContent, 'fallback · 增强');
  assert.equal(ui.isExternalEngineActive(), false);
  assert.equal(el.msQuotaFallbackBanner.hidden, false);
  show({ ...fb, quotaFallbackReason: 'rate_limit' });
  assert.match(el.smValEngine.textContent, /429/);
  show({});
  assert.equal(el.msQuotaFallbackBanner.hidden, true);
  assert.equal(el.smNameEngine.textContent, 'Gemini API (CLI)');
});

test('family labels, unavailable models and model/effort-specific route previews', async () => {
  const { ui, el, show } = consoleFixture();
  const models = [
    { id: 'gemini-neon-low', channels: ['api', 'account'], next: 'api' },
    { id: 'gemini-neon-high', channels: ['account'], next: 'account' },
  ];
  ui.api = async () => ({ backend: 'agy-cli', model: 'gemini-neon-high', models });
  await ui.refreshDshModel();
  ui.syncResolvedModelInputs();
  assert.equal(el.dshModelSelect.value, 'gemini-neon');
  assert.equal(el.dshEffortSelect.value, 'high');
  assert.match(el.msChannelHint.textContent, /本档支持 订阅.*预计使用 订阅/);
  show({ quotaRouting: { next: '', modelBlocked: true } });
  assert.match(el.msChannelHint.textContent, /不可用/);
  const [both, missing] = ui.buildModelFamilies(models, 'claude-legacy');
  const button = {}, desc = {};
  ui.updateModelCardInfo(button, desc, both);
  assert.equal(desc.textContent, 'Gemini · API / 订阅');
  ui.updateModelCardInfo(button, desc, missing);
  assert.match(desc.textContent, /Claude.*当前清单未列出/);
  ui.api = async () => ({ backend: 'agy-cli', model: 'claude-legacy', models });
  await ui.refreshDshModel();
  ui.syncResolvedModelInputs();
  assert.equal(el.dshModelSelect.value, 'claude-legacy');
  assert.match(el.msChannelHint.textContent, /已保留配置/);
});

test('a bare API model keeps independent effort choices when only a single account variant is listed', async () => {
  const { ui, el } = consoleFixture();
  ui.api = async () => ({
    backend: 'agy-cli', model: 'gemini-x', reasoningEffort: 'low',
    models: [
      { id: 'gemini-x', channels: ['api'], next: 'api' },
      { id: 'gemini-x-high', channels: ['account', 'api'], next: 'api' },
    ],
  });
  await ui.refreshDshModel();
  ui.syncResolvedModelInputs();
  assert.equal(el.dshEffortSelect.value, 'low');
  assert.equal(el.dshModelSelect.value, 'gemini-x');
  assert.match(el.msChannelHint.textContent, /预计使用 Gemini API/);
  assert.equal(ui.resolveModelFamilyRoute('gemini-x', 'high').modelId, 'gemini-x-high');
  assert.equal(ui.resolveModelFamilyRoute('gemini-x', 'medium').modelId, 'gemini-x');
});

test('SSE snapshots and overview use the same running model even during a new HTTP fallback', () => {
  const { ui, el, show } = consoleFixture();
  evalConsoleViewInVm('live', ui);
  const agy = {
    backend: 'openai-compat', quotaRouting: { next: 'external' }, defaultModel: 'default-http',
    quotaFallbackActive: true, quotaFallbackReason: 'threshold', quotaFallbackBackend: 'openai-compat',
    sessions: [{ key: 'group:12', running: true, activeModel: 'gemini-x', activeEffort: 'high', activeBackend: 'gemini-cli' }],
    activeTurns: 1,
  };
  show(agy);
  assert.equal(el.liveCurrentModel.textContent, 'gemini-x · high');
  ui.applyLiveStatusSnapshot(agy);
  assert.equal(el.liveCurrentModel.textContent, 'gemini-x · high');
  ui.applyLiveStatusSnapshot({ ...agy, activeTurns: 0, sessions: [] });
  assert.equal(el.liveCurrentModel.textContent, 'default-http');
});

test('the quota card shows a 503 cooldown and never renders keys or untrusted error details', () => {
  const card = { addEventListener() {}, replaceChildren() {} };
  const ui = {
    document: { getElementById: () => card, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({}) },
    window: { addEventListener() {} },
  };
  evalConsoleViewInVm('external-reasoning', ui);
  evalConsoleViewInVm('onboarding', ui, { includeCompanions: false });
  const q = { keySource: 'file', next: 'account', reason: 'unavailable', until: Date.now() + 60_000, api: 2, account: 3, geminiApiKey: 'fake-key' };
  ui.renderQuotaStatus({ quotaRouting: q });
  assert.match(card.textContent, /预计使用 订阅.*服务暂时不可用/);
  assert.doesNotMatch(card.textContent, /undefined|fake-key|耗尽/);
  ui.renderQuotaStatus({ quotaRouting: { ...q, next: 'external', fallbackBackend: 'openai-compat', reason: 'do-not-display' } });
  assert.match(card.textContent, /预计使用 备用 API.*通道冷却中/);
  assert.doesNotMatch(card.textContent, /undefined|fake-key|do-not-display/);
});
