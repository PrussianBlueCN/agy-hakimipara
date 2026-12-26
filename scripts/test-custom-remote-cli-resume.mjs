import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeRoutedTask, remoteCatalog } from '../src/remote-task-cli.js';
import { detectDesktopIntervention } from '../src/remote-task-routing.js';
import { QuotaRouting } from '../src/quota-routing.js';

const cid = 'remote-conv-1';
const resume = { reusedConversation: true, conversationId: cid, reuseBackend: 'agy-cli' };
const init = { event: 'init', init: { conversation_id: cid } };
const delta = { event: 'step_update', step_update: { text_delta: '进展 || 详情', step_index: 1 } };
const finish = (id, response = '已完成') => ({
  event: 'result', result: { status: 'SUCCESS', conversation_id: id, response },
});
const ask = JSON.stringify({ qq_remote_task: { action: 'ask_owner', question: '继续吗？' } });

test('设置页用一次订阅探测获取和任务一致的模型 ID、显示名', async () => {
  let calls = 0;
  const result = await remoteCatalog({
    async fetchAvailableModels(options) {
      calls++;
      assert.deepEqual(options, { subscriptionOnly: true });
      return { source: 'agy-cli', probed: true, models: [
        { id: 'pro' }, { id: 'not valid' },
        { id: 'gemini-4-hydrogen-low', name: ' Hydrogen Low ', internal: 'omit' },
        { id: 'gemini-4-carbon-medium', label: 'Carbon Medium' },
        { id: 'gemini-pro-orchestrator-neon' },
      ] };
    },
    getCircuitStatus: () => ({ open: false }),
  });
  assert.deepEqual(result.models, [
    { id: 'gemini-4-hydrogen-low', name: 'Hydrogen Low' },
    { id: 'gemini-4-carbon-medium', name: 'Carbon Medium' },
    { id: 'gemini-pro-orchestrator-neon', name: 'gemini-pro-orchestrator-neon' },
  ]);
  assert.deepEqual(result.ids, result.models.map(m => m.id));
  assert.deepEqual(result.orchestratorModels, ['gemini-pro-orchestrator-neon']);
  assert.equal(calls, 1);
});

function harness(t, batches, { backend = 'agy-cli', action, timeoutMs = 5000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-cli-resume-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const routing = new QuotaRouting({ config: { policy: 'api-only' }, envKey: 'offline-fake-key' });
  const trace = { calls: [], messages: [], tools: [], ids: [], progress: [], killed: 0, released: 0, tripped: 0, desktop: 0 };
  const api = {
    routing, botAgyHome: home,
    _acquireGlobalSlot: async () => true,
    _releaseGlobalSlot() { trace.released++; },
    _selectTurnBackend: async () => backend,
    getCircuitStatus: () => ({ open: false }),
    _tripCircuitIfMatched() { trace.tripped++; },
    _killProcess(child) { trace.killed++; child.stdout.end(); },
    _spawn(_bin, args, { cwd, env }) {
      assert.equal(env.GEMINI_API_KEY, undefined);
      assert.equal(env.QQ_BRIDGE_AGENT_TOKEN, undefined);
      assert.equal(env.GOOGLE_API_KEY, undefined);
      assert.ok(!args.includes('--continue') && !args.includes('-c'));
      trace.calls.push({ args, cwd });
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.on('data', chunk => {
        trace.messages.push(JSON.parse(chunk).message.content);
        const events = batches.shift() || [];
        queueMicrotask(() => {
          for (const event of events) child.stdout.write(JSON.stringify(event) + '\n');
        });
      });
      return child;
    },
  };
  const opts = {
    workspaceDir: home, timeoutMs,
    onConversationId: id => trace.ids.push(id),
    onTextDelta: text => trace.progress.push(text),
  };
  function run(fields = resume) {
    const task = { model: 'gemini-4-hydrogen-low', taskText: '加一页摘要', platform: 'qq',
      taskToken: 'never-send-a-task-token', turnState: { aborted: false }, ...fields };
    const promise = executeRoutedTask(api, task, opts, command => {
      trace.tools.push(command);
      return action ? action(command) : { answer: '允许' };
    }, async () => { trace.desktop++; return { response: 'desktop' }; });
    return { task, promise };
  }
  return { run, trace, routing, home };
}

test('新建不借用全局会话，只有返回的 ID 进入下一次 CLI 指令', async t => {
  const h = harness(t, [[{ event: 'init', conversation_id: cid }, finish()], [init, delta, finish(cid)]]);
  const first = await h.run({}).promise;
  assert.equal(first.conversationId, cid);
  assert.equal(h.trace.calls[0].args.includes('--conversation'), false);
  const next = h.run({ ...resume, conversationId: first.conversationId });
  assert.equal((await next.promise).conversationId, cid);
  assert.equal(next.task.backend, 'agy-cli');
  assert.equal(next.task.channel, 'account');
  assert.equal(h.routing.status().api, 0);
  assert.equal(h.routing.status().account, 2);
  const { args } = h.trace.calls[1];
  assert.equal(args.filter(flag => flag === '--conversation').length, 1);
  assert.equal(args[args.indexOf('--conversation') + 1], cid);
  assert.equal(h.trace.calls[0].cwd, h.trace.calls[1].cwd);
  assert.deepEqual(h.trace.ids, [cid, cid]);
  assert.equal(h.trace.progress.length, 1);
  assert.equal(h.trace.killed, 2);
  assert.equal(h.trace.released, 2);
  assert.equal(next.task.turnState.cancelClientLs, null);
});

test('旧 CLI 单轮无 ID 仍可完成，续接标识、来源后端或授权不明时不执行', async t => {
  const h = harness(t, [[finish()]]);
  assert.equal((await h.run({}).promise).conversationId, '');
  for (const fields of [
    { conversationId: '' }, { conversationId: '--continue' }, { conversationId: '../wrong' },
    { conversationId: 'id\n' }, { conversationId: true }, { reuseBackend: '' },
    { reuseBackend: 'client-ls' }, { reusedConversation: false },
  ]) {
    await assert.rejects(h.run({ ...resume, ...fields }).promise, /续接|绑定/);
  }
  assert.equal(h.trace.calls.length, 1);
  assert.equal(h.routing.status().account, 1);
  assert.equal(h.trace.released, 9);
  const switched = harness(t, [], { backend: 'client-ls' });
  await assert.rejects(switched.run().promise, /后端/);
  assert.equal(switched.trace.desktop, 0);
  const good = switched.run({ ...resume, reuseBackend: 'client-ls' });
  assert.equal((await good.promise).response, 'desktop');
  assert.equal(good.task.backend, 'client-ls');
});

test('显式续接时拒绝 ID 缺失、相互矛盾或 CLI 悄悄换号，不派发工具也不泄露进展', async t => {
  const invalid = [
    [delta, finish(undefined, ask)],
    [{ ...init, conversation_id: 'wrong' }, finish(cid, ask)],
    [init, { ...delta, conversation_id: 'wrong' }, finish(cid, ask)],
    [init, finish('wrong', ask)],
    [delta, finish('wrong')],
    [init, { ...finish(cid), conversation_id: 'wrong' }],
  ];
  for (const events of invalid) {
    const h = harness(t, [events]);
    await assert.rejects(h.run().promise, /对话/);
    assert.equal(h.trace.tools.length, 0);
    assert.equal(h.trace.progress.length, 0);
    assert.equal(h.trace.calls.length, 1);
    assert.equal(h.trace.killed, 1);
    assert.equal(h.trace.released, 1);
    assert.ok(h.trace.ids.every(id => id === cid));
  }
});

test('同进程审批前后仍绑定原对话，桥接输入不会被误判为桌面端插话', async t => {
  const h = harness(t, [
    [{ event: 'step_update', step_update: { conversation_id: cid } }, finish(undefined, ask)],
    [finish(cid)],
  ]);
  assert.equal((await h.run().promise).response, '已完成');
  assert.equal(h.trace.calls.length, 1);
  assert.equal(h.trace.messages.length, 2);
  assert.equal(h.trace.tools[0].action, 'ask_owner');
  assert.match(h.trace.messages[1], /允许/);
  assert.ok(h.trace.messages.every(text => !text.includes('never-send-a-task-token') && !text.includes(cid)));
  const dir = path.join(h.home, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'transcript.jsonl');
  const entry = content => JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content }) + '\n';
  fs.writeFileSync(transcript, h.trace.messages.map(entry).join(''));
  assert.equal(detectDesktopIntervention(cid, h.home), false);
  fs.appendFileSync(transcript, entry('桌面端人工输入'));
  assert.equal(detectDesktopIntervention(cid, h.home), true);
  const changed = harness(t, [[init, finish(cid, ask)], [finish('wrong')]]);
  await assert.rejects(changed.run().promise, /不匹配/);
  assert.equal(changed.trace.calls.length, 1);
});

test('附件续接沿用上下文，每轮独立输出目录，不能重复提交旧成品', async t => {
  const h = harness(t, [[finish(cid)], [finish(cid)]]);
  const runFile = async fields => {
    const { task, promise } = h.run({ ...fields, fileMode: true });
    try { await promise; } finally {
      const cwd = task.delivery?.cwd;
      if (cwd && path.dirname(cwd) === os.tmpdir() && path.basename(cwd).startsWith('agy-delivery-')) {
        t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
      }
    }
    return task.delivery;
  };
  const first = await runFile({});
  fs.writeFileSync(path.join(first.out, 'old.txt'), '旧成品');
  const second = await runFile(resume);
  assert.notEqual(first.cwd, second.cwd);
  assert.equal(h.trace.calls[1].cwd, second.cwd);
  assert.deepEqual(fs.readdirSync(second.out), []);
  assert.match(h.trace.messages[1], /本轮 out/);
  assert.ok(!h.trace.messages[1].includes(first.cwd));
});

test('续接失败、额度受限和审批超时不会自动重跑、调用 API 或挂住并发槽', async t => {
  for (const [error, pattern] of [['conversation not found', /续接/], ['429 RESOURCE_EXHAUSTED', /额度/]]) {
    const h = harness(t, [[{ event: 'result', result: { status: 'ERROR', error: { message: error } } }]]);
    await assert.rejects(h.run().promise, pattern);
    assert.equal(h.trace.calls.length, 1);
    assert.equal(h.routing.status().api, 0);
    assert.equal(h.trace.tripped, error.startsWith('429') ? 1 : 0);
    assert.equal(h.trace.released, 1);
  }
  const blocked = harness(t, [[init, finish(cid, ask)]], { action: () => new Promise(() => {}), timeoutMs: 40 });
  await assert.rejects(blocked.run().promise, /超时/);
  assert.equal(blocked.trace.tools.length, 1);
  assert.equal(blocked.trace.messages.length, 1);
  assert.equal(blocked.trace.killed, 1);
  assert.equal(blocked.trace.released, 1);
});

test('续接中途明确取消会停止当前进程和等待中的审批', async t => {
  const h = harness(t, [[init, finish(cid, ask)]], { action: () => new Promise(() => {}) });
  const { task, promise } = h.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.trace.tools.length, 1);
  task.turnState.aborted = true;
  task.turnState.cancelClientLs();
  assert.deepEqual(await promise, { aborted: true });
  assert.equal(h.trace.messages.length, 1);
  assert.equal(h.trace.killed, 1);
  assert.equal(h.trace.released, 1);
});
