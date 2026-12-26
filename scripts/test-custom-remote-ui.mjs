import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flushEvents } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readConsoleHtmlCached } from '../src/console-template-assembler.js';
import { parseRemoteTaskCommand } from '../src/remote-task/command-and-prompt.js';
import { createRemoteTaskRoutes } from '../src/routes/remote-task.js';
import { evalConsoleViewInVm } from './helpers/console-view-vm.mjs';

// Exercise the assembled page served by the bridge, including its actual
// mounted controls, initial state and examples, independent of partial layout.
const page = readConsoleHtmlCached(fileURLToPath(new URL('..', import.meta.url)));
const section = page.match(/<section\b[^>]*\bid="section-remote-task"[^>]*>[\s\S]*?<\/section>/)?.[0] || '';
const model = 'gemini-4-hydrogen-low';
const higher = 'gemini-4-hydrogen-high';
const orchestrator = 'gemini-pro-orchestrator-x';
const configPath = '/api/remote-task/config';

// Exercise the actual HTTP handlers and console script against an in-memory
// runner. No model, file delivery, QQ or local service is started by these tests.
function fixture() {
  const cfg = { remoteTask: {
    enabled: true, model, effort: 'low', allowChatDispatch: true, allowKeywordTrigger: true, smartRouting: true,
    extraAllowedIds: '12345', timeoutMs: 150000, sessionReuseMaxAgeMs: 600000,
  } };
  const calls = [], probes = [], status = { tasks: [], multiturnSessions: [] };
  const api = {
    routing: {}, getCircuitStatus: () => ({ open: false }), getLiveStatus: () => ({ backend: 'agy-cli' }),
    async fetchAvailableModels(options) {
      probes.push(options);
      return { source: 'agy-cli', probed: true, models: [
        { id: model, name: 'Hydrogen Low' }, { id: higher }, { id: orchestrator }, { id: 'pro' },
      ] };
    },
  };
  const runner = {
    getStatusSnapshot: () => status, isEnabled: () => true,
    handleOwnerChatAction: () => assert.fail('ordinary owner chat must not dispatch an action'),
  };
  const route = createRemoteTaskRoutes({
    cfg, api, remoteTaskRunner: runner, agentTokenOk: () => true, isOwnerPrivateSessionKey: () => true,
  });
  async function request(pathname, method = 'GET', body, headers = {}) {
    calls.push({ pathname, method, body });
    let result;
    const handled = await route({ method, headers }, {}, { pathname }, {
      readBody: async () => body, sendJson: (value, code = 200) => { result = { value, code }; },
    });
    assert.equal(handled, true);
    return result;
  }

  const elements = {};
  function element(attrs = '') {
    const label = {}, events = new Map();
    return {
      style: {}, value: '', checked: /\schecked\b/.test(attrs), disabled: /\sdisabled\b/.test(attrs),
      closest: () => label, querySelectorAll: () => [],
      addEventListener(type, listener) { events.set(type, listener); },
      async click() {
        if (!this.disabled) events.get('click')?.({ currentTarget: this });
        await flushEvents();
      },
      replaceChildren(...options) { this.options = options; },
      add(option, pos) { this.options.splice(pos, 0, option); },
    };
  }
  for (const [, attrs, id] of section.matchAll(/<[\w-]+\b([^>]*?\bid="(rt\w+)"[^>]*)>/g)) {
    assert.ok(!elements[id], 'duplicate control ' + id);
    elements[id] = element(attrs);
  }
  const choices = section.match(/<select\b[^>]*\bid="rtResumeCount"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '';
  const options = [...choices.matchAll(/<option\b([^>]+)>([^<]*)<\/option>/g)].map(([, attrs, text]) => ({
    text, value: attrs.match(/\bvalue="([^"]*)"/)?.[1], selected: /\sselected\b/.test(attrs),
  }));
  elements.rtResumeCount.replaceChildren(...options);
  elements.rtResumeCount.value = (options.find(o => o.selected) || options[0])?.value;
  elements['section-remote-task'] = { getClientRects: () => [] };
  const ui = {
    document: {
      getElementById: id => elements[id] || (id.startsWith('rt') ? null : element()),
      querySelectorAll: () => [], addEventListener() {},
    },
    window: { smhAgyCatalog: [{ id: 'external-http-model' }] },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    api: async (...args) => (await request(...args)).value,
  };
  evalConsoleViewInVm('slang-security', ui);
  return { ui, cfg, el: elements, request, calls, probes, api, status };
}

test('旧配置、控制台保存或主人私聊令牌都不能重新启用自然语言派活和自动续接', async () => {
  const { cfg, request } = fixture();
  for (const path of [configPath, '/api/remote-task/status']) {
    const { value: { config } } = await request(path);
    assert.equal(config.allowWechat, false);
    assert.equal(config.smartRouting, false);
    assert.equal(config.allowKeywordTrigger, false);
    assert.equal(config.allowChatDispatch, false);
  }
  const saved = await request(configPath, 'POST', { allowKeywordTrigger: true, allowChatDispatch: true, smartRouting: true });
  assert.equal(saved.code, 200);
  assert.equal(cfg.remoteTask.allowChatDispatch, false);
  assert.equal(cfg.remoteTask.allowKeywordTrigger, false);
  assert.equal(cfg.remoteTask.smartRouting, false);
  for (const action of ['dispatch', 'status', 'cancel']) {
    const denied = await request('/api/remote-task/agent/owner-chat', 'POST',
      { action, key: 'qq:private:12345' }, { 'x-agent-token': 'valid' });
    assert.equal(denied.code, 403);
  }
  assert.equal((await request(configPath, 'POST', { allowWechat: true }, { 'x-agent-call': '1' })).code, 403);
  assert.equal(cfg.remoteTask.allowWechat, false);
});

test('订阅模型与强度可以从真实表单保存，保留原有权限与超时', async () => {
  const { ui, el, cfg, probes } = fixture();
  await ui.loadRemoteTaskPanel();
  assert.deepEqual(probes, [{ subscriptionOnly: true }]);
  assert.equal(el.rtEnabled.checked, true);
  assert.equal(el.rtEnabled.disabled, false);
  assert.equal(el.rtSaveBtn.disabled, false);
  assert.equal(el.rtAllowWechat.checked, false);
  assert.equal(el.rtSmartRouting, undefined);
  assert.equal(el.rtModel.value, model);
  assert.equal(el.rtModel.options[0].text, 'Hydrogen Low (' + model + ')');
  assert.deepEqual(el.rtModel.options.map(m => m.value), [model, higher, orchestrator]);
  assert.deepEqual(el.rtEffort.options.map(m => m.value), ['low', 'high']);
  assert.equal(el.rtPrewarmBtn.hidden, true);
  assert.equal(el.rtBootPrewarm.closest('label').hidden, true);
  el.rtEffort.value = 'high';
  el.rtEffort.onchange();
  assert.equal(el.rtModel.value, higher);
  await ui.saveRemoteTaskConfig();
  assert.equal(cfg.remoteTask.smartRouting, false);
  assert.equal(cfg.remoteTask.model, higher);
  assert.equal(cfg.remoteTask.effort, 'high');
  assert.equal(cfg.remoteTask.extraAllowedIds, '12345');
  assert.equal(cfg.remoteTask.allowWechat, false);
  assert.equal(cfg.remoteTask.sessionReuseMaxAgeMs, 600000);
  assert.equal(cfg.remoteTask.timeoutMs, 150000);
  await ui.loadRemoteTaskPanel();
  el.rtModel.value = orchestrator;
  el.rtModel.onchange();
  assert.equal(el.rtEffort.disabled, true);
  await ui.saveRemoteTaskConfig();
  assert.equal(cfg.remoteTask.model, orchestrator);
  assert.equal(cfg.remoteTask.effort, '');
});

test('最近对话数量默认 4，表单只提交数字 3、4、5，越界或无效输入不落盘', async () => {
  const { ui, el, cfg, calls, request } = fixture();
  assert.deepEqual(el.rtResumeCount.options.map(o => o.value), ['3', '4', '5']);
  assert.equal(el.rtResumeCount.value, '4');
  assert.equal(el.rtEnabled.disabled, true);
  await el.rtSaveBtn.click();
  assert.equal(calls.length, 0);
  await ui.window.loadRemoteTaskPanel();
  assert.equal(el.rtResumeCount.value, '4');
  for (const count of [3, 4, 5]) {
    el.rtResumeCount.value = String(count);
    await el.rtSaveBtn.click();
    assert.equal(calls.at(-1).body.resumeCount, count);
    assert.deepEqual(Object.keys(calls.at(-1).body), ['resumeCount']);
    assert.equal(cfg.remoteTask.resumeCount, count);
    el.rtResumeCount.value = '';
    await el.rtRefreshBtn.click();
    assert.equal(el.rtResumeCount.value, String(count));
  }
  for (const invalid of [0, 2, 3.5, 6, '4', null, true, [4], {}]) {
    const rejected = await request(configPath, 'POST', { resumeCount: invalid, allowWechat: true });
    assert.equal(rejected.code, 400);
    assert.equal(cfg.remoteTask.resumeCount, 5);
    assert.equal(cfg.remoteTask.allowWechat, false);
  }
});

test('旧标签页只改提示语时不能恢复已撤销的权限或总开关', async () => {
  const { ui, el, cfg, calls } = fixture();
  await ui.loadRemoteTaskPanel();
  cfg.remoteTask.enabled = false;
  cfg.remoteTask.extraAllowedIds = '';
  el.rtAckText.value = '已收到 {taskId}';
  await ui.saveRemoteTaskConfig();
  assert.deepEqual(Object.keys(calls.at(-1).body), ['ackText']);
  assert.equal(cfg.remoteTask.extraAllowedIds, '');
  assert.equal(cfg.remoteTask.enabled, false);
  assert.equal(el.rtEnabled.checked, false);
});

test('订阅模型探测期间撤销管理员权限，旧请求不会覆盖新配置', async () => {
  const { request, cfg, api } = fixture();
  const probe = api.fetchAvailableModels;
  api.fetchAvailableModels = async options => {
    cfg.remoteTask.enabled = false;
    cfg.remoteTask.extraAllowedIds = '';
    return probe(options);
  };
  const response = await request(configPath, 'POST', { model: higher, effort: 'high' });
  assert.equal(response.code, 409);
  assert.equal(cfg.remoteTask.enabled, false);
  assert.equal(cfg.remoteTask.extraAllowedIds, '');
  assert.equal(cfg.remoteTask.model, model);
});

test('主模型刷新只通知已打开的面板，保留订阅模型、强度和未保存草稿', async () => {
  const { ui, el, probes } = fixture();
  await ui.loadRemoteTaskPanel();
  await ui.window.updateRemoteTaskModelCatalog();
  assert.equal(probes.length, 1);
  el['section-remote-task'].getClientRects = () => [{}];
  el.rtEffort.value = 'high';
  el.rtEffort.onchange();
  el.rtExtraAllowedIds.value = '99995';
  el.rtAckText.value = '收到';
  await ui.window.updateRemoteTaskModelCatalog();
  assert.deepEqual(probes, [{ subscriptionOnly: true }, { subscriptionOnly: true }]);
  assert.equal(el.rtModel.value, higher);
  assert.equal(el.rtEffort.value, 'high');
  assert.equal(el.rtExtraAllowedIds.value, '99995');
  assert.equal(el.rtAckText.value, '收到');
  assert.ok(!el.rtModel.options.some(option => option.value === 'external-http-model'));
});

test('订阅目录离线时显示已有设置，更新其他选项不会覆盖模型或强度', async () => {
  const { ui, el, cfg, api, calls } = fixture();
  api.fetchAvailableModels = async () => { throw new Error('offline'); };
  await ui.loadRemoteTaskPanel();
  assert.equal(el.rtModel.disabled, true);
  assert.equal(el.rtEnabled.checked, true);
  assert.equal(el.rtModel.value, model);
  assert.match(el.rtRouteHint.textContent, /未读取到/);
  el.rtAckText.value = '已收到 {taskId}';
  await ui.saveRemoteTaskConfig();
  assert.equal(Object.hasOwn(calls.at(-1).body, 'model'), false);
  assert.equal(Object.hasOwn(calls.at(-1).body, 'effort'), false);
  assert.equal(cfg.remoteTask.model, model);
  assert.equal(cfg.remoteTask.effort, 'low');
  assert.equal(cfg.remoteTask.ackText, '已收到 {taskId}');
  assert.equal(cfg.remoteTask.smartRouting, false);
});

test('任务按固定对话编号显示，保留真实轮次、排队和订阅模型，转义用户文本', async () => {
  const { ui, el, status } = fixture();
  status.tasks = [{
    taskId: 'T5', dialogId: 'T1', rootTaskId: 'T3', parentTaskId: 'T4', subject: '<script>标题</script>', status: 'running',
    phaseLabel: '排队等待续接', originKey: 'qq:private:12345', channel: 'account', backend: 'agy-cli',
    reportedModel: higher, model, conversationId: 'do-not-display',
  }];
  status.multiturnSessions = [{ active: true, paused: true, sessionKey: '<b>QQ</b>', taskId: 'T3' }];
  await ui.loadRemoteTaskPanel();
  const rows = el.rtTaskList.innerHTML;
  for (const text of ['>T1</b>', '内部任务 T5 · 首轮 T3', '排队等待续接', 'data-rt-cancel="T5"', 'data-rt-dialog="T1"', higher, '订阅', 'agy-cli']) {
    assert.ok(rows.includes(text), text);
  }
  assert.match(rows, /&lt;script&gt;标题/);
  assert.doesNotMatch(rows, /<script>|<b>QQ|do-not-display|连续模式|已挂起/);
});

test('控制台使用说明中的命令经真实解析器进入正确的列表、定位、续接和附件流程', () => {
  const guide = section.match(/<details\b[^>]*\bid="rtUsageGuideDetails"[^>]*>([\s\S]*?)<\/details>/)?.[1] || '';
  const commands = [...guide.matchAll(/<code>(\/agy[^<]*)<\/code>/g)].map(([, cmd]) => cmd);
  assert.ok(commands.includes('/agyhelp'));
  const examples = commands.map(parseRemoteTaskCommand);
  assert.ok(examples.every((item, i) => item && (item.kind === 'help') === (commands[i] === '/agyhelp')));
  const kinds = new Set(examples.map(item => item.kind));
  for (const kind of ['resumeList', 'resumeSelect', 'dispatch', 'status', 'cancel']) assert.ok(kinds.has(kind), kind);
  const selected = examples.find(item => item.kind === 'resumeSelect');
  assert.ok(selected.refTaskId && !selected.taskText);
  const jobs = examples.filter(item => item.kind === 'dispatch');
  assert.ok(jobs.some(item => item.fresh && !item.refTaskId));
  assert.ok(jobs.some(item => item.taskText.startsWith('--file ')));
  const replies = jobs.filter(item => item.refTaskId);
  assert.ok(replies.length >= 3);
  for (const reply of replies) {
    assert.equal(reply.refTaskId, selected.refTaskId);
    assert.equal(reply.taskText, replies[0].taskText);
  }
  const visible = guide.replace(/<[^>]+>/g, ' ');
  assert.match(visible, /每个对话一条消息.*直接引用/);
  assert.match(visible, /不会重跑.*普通消息仍是闲聊/);
  assert.match(visible, /原聊天.*10 MiB/);
  assert.doesNotMatch(visible, /自动判断|免斜杠|让AGY|关键词直通|\/mt|连续模式|引用列表回复/);
});
