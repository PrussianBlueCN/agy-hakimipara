import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';
import { createRemoteTaskRunner } from '../src/remote-task-runner.js';

const key = 'qq:group:56789';
const owner = '12345';
const guest = '45678';
const model = 'gemini-4-hydrogen-low';
const cid = 'cli-origin-1';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function drain() {
  await tick();
  await tick();
}

// Use the actual runner, global slot scheduler and CLI protocol. The only
// process is an in-memory stream peer controlled by the test.
function fixture(t, maxConcurrentTurns = 2, {
  backend = 'agy-cli', standalone = false, execute, rejectOnce = '',
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-queue-'));
  const cfg = { ownerQQ: owner, agy: { backendMode: backend }, remoteTask: {
    enabled: true, model, timeoutMs: 5000, extraAllowedIds: guest, bootPrewarm: false,
  } };
  const sent = [], launched = [], results = [];
  const routing = new QuotaRouting({ config: { policy: 'account-only' } });
  const offline = () => assert.fail('unexpected external operation');
  const api = new AgyApiClient({
    quotaRouting: routing, maxConcurrentTurns, backendMode: 'agy-cli', warmPoolEnabled: false,
    dataDir: home, botAgyHome: home, homeDir: home, workspaceDir: home, defaultModel: model,
    fetchImpl: offline, execFileImpl: offline, binaryPath: path.join(home, 'agy'),
    spawnImpl(_bin, args, { cwd }) {
      assert.equal(cwd, path.join(home, 'remote-workspace'));
      assert.equal(args.includes('--continue'), false);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, killed: false,
      });
      const messages = [];
      child.stdin.on('data', chunk => messages.push(JSON.parse(chunk).message.content));
      child.kill = signal => { child.killed = true; child.signalCode = signal; child.stdout.end(); };
      const index = args.indexOf('--conversation');
      launched.push({ child, messages, conversationId: index < 0 ? '' : args[index + 1] });
      return child;
    },
  });
  api.fetchAvailableModels = async () => ({ models: [{ id: model }], source: 'agy-cli', probed: true });
  api._selectTurnBackend = async () => backend;
  api.getLiveStatus = () => ({ backend });
  const runner = createRemoteTaskRunner({
    api: standalone ? null : api, homeDir: home, workspaceDir: home, getCfg: () => cfg,
    inspectDesktopInputFn: async () => false, createStandbyCascadeFn: async () => null,
    fetchImpl: offline, executeClientLsTurnFn: execute || offline, executeAgyCliTurnFn: execute || offline,
    async sendToQQ(target, text, opts) {
      if (rejectOnce && text === rejectOnce) { rejectOnce = ''; return false; }
      const mid = 'm' + (sent.length + 1);
      sent.push({ target, text, mid });
      opts.onSentMessageId?.(mid);
      return true;
    },
    onTaskResultDelivered(_task, summary) { results.push(summary); },
  });
  t.after(async () => {
    await runner.shutdownPhysical();
    await drain();
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(api._globalRunningSlots, 0);
    assert.equal(routing.status().api, 0);
  });
  async function say(plainContent, override = {}) {
    const result = await runner.tryHandleIncomingMessage({ key, kind: 'group', userId: owner, plainContent, ...override });
    await drain();
    return result;
  }
  async function event(index, data) {
    assert.ok(launched[index], 'expected CLI turn #' + (index + 1));
    launched[index].child.stdout.write(JSON.stringify(data) + '\n');
    await drain();
  }
  const init = (index = 0) => event(index, { event: 'init', conversation_id: cid });
  const finish = (index = 0, response = '完成', id = cid) =>
    event(index, { event: 'result', result: { status: 'SUCCESS', conversation_id: id, response } });
  return { cfg, sent, launched, results, say, event, init, finish, status: () => runner.getStatusSnapshot() };
}

test('同一对话在首次 init 之前及之后排队的追问仍按发送顺序串行，全部显示原对话号', async t => {
  const h = fixture(t);
  await h.say('/agy 新建 检查磁盘');
  const firstReceipt = h.sent[0].mid;
  await h.say('/agy T1 检查空闲空间');
  await h.init();
  await h.say('检查进程', { quotedMessageId: firstReceipt });
  assert.equal(h.launched.length, 1);
  assert.equal(h.status().tasks.filter(row => row.phase === 'queued').length, 2);
  await h.finish(0, '本机容量');
  assert.equal(h.launched.length, 2, '第三轮必须等第二轮完成');
  assert.match(h.launched[1].messages[0], /检查空闲空间/);
  await h.finish(1, '可用容量');
  assert.equal(h.launched.length, 3);
  assert.match(h.launched[2].messages[0], /检查进程/);
  await h.finish(2, '进程列表');
  assert.deepEqual(h.launched.map(turn => turn.conversationId), ['', cid, cid]);
  assert.deepEqual(h.sent.filter(m => /本机容量|可用容量|进程列表/.test(m.text)).map(m => m.text),
    ['[T1] 本机容量', '[T1] 可用容量', '[T1] 进程列表']);
  assert.ok(h.status().tasks.every(row => row.dialogId === 'T1' && row.status === 'completed'));
  assert.equal(new Set(h.status().tasks.map(row => row.taskId)).size, 3);
  assert.equal(h.results.length, 3);
});

test('排队期间撤销任务白名单，当前轮结果不外发，后续轮不启动', async t => {
  const h = fixture(t);
  await h.say('/agy 检查磁盘', { userId: guest });
  await h.init();
  await h.say('/agy T1 看进程', { userId: guest });
  h.cfg.remoteTask.extraAllowedIds = '';
  await h.finish(0, '撤权后不应回传的结果');
  assert.equal(h.launched.length, 1);
  assert.equal(h.sent.some(m => m.text.includes('撤权后不应回传')), false);
  assert.deepEqual(h.results, []);
  assert.ok(h.status().tasks.every(row => row.status !== 'running'));
});

test('等待账号全局槽位期间撤权，放行后不能启动已经失去资格的新任务', async t => {
  const h = fixture(t, 1);
  await h.say('/agy 主人任务');
  await h.say('/agy 等待中的任务', { userId: guest });
  assert.equal(h.launched.length, 1);
  assert.equal(h.status().tasks.length, 2);
  h.cfg.remoteTask.extraAllowedIds = '';
  await h.finish(0, '主人任务完成');
  assert.equal(h.launched.length, 1);
  assert.equal(h.results.length, 1);
  assert.ok(h.status().tasks.every(row => row.status !== 'running'));
});

test('首次 init 后父轮失败，不能继续执行已排队的补充任务', async t => {
  const h = fixture(t);
  await h.say('/agy 检查磁盘');
  await h.init();
  await h.say('/agy T1 看进程');
  await h.event(0, { event: 'result', result: { conversation_id: cid, status: 'ERROR', error: 'mock failure' } });
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.results, []);
  assert.ok(h.status().tasks.every(row => ['failed', 'cancelled'].includes(row.status)));
  await h.say('/agy resume');
  assert.equal(h.sent.at(-1).text.includes('引用本条即可继续'), false);
});

test('首轮结束始终没有可验证 ID，排队、按号和引用续接都不能悄悄新开', async t => {
  const h = fixture(t);
  await h.say('/agy 检查磁盘');
  const mid = h.sent.at(-1).mid;
  await h.say('/agy T1 看进程');
  await h.finish(0, '首轮完成', '');
  await h.say('/agy T1 看状态');
  await h.say('补一段', { quotedMessageId: mid });
  assert.equal(h.launched.length, 1);
  assert.equal(h.results.length, 1);
  assert.ok(h.status().tasks.every(row => row.status !== 'running'));
});

test('按对话号取消会停止当前轮和所有排队轮，不再发送完成结果', async t => {
  const h = fixture(t);
  await h.say('/agy 新建 检查磁盘');
  await h.say('/agy T1 看容量');
  await h.init();
  await h.say('/agy T1 看进程');
  await h.say('/agy 取消 T1');
  assert.equal(h.status().tasks.length, 3);
  assert.ok(h.status().tasks.every(row => row.status === 'cancelled'));
  assert.equal(h.launched.length, 1);
  assert.equal(h.launched[0].child.killed, true);
  assert.deepEqual(h.results, []);
});

test('引用审批问题说 1 不会另派任务或越过显式确认，只有原发起人可以作答', async t => {
  const h = fixture(t);
  await h.say('/agy 检查磁盘');
  await h.init();
  await h.finish(0, JSON.stringify({ qq_remote_task: {
    action: 'ask_owner', question: '需要继续吗？', options: ['确认', '取消'],
  } }));
  const question = h.sent.at(-1);
  assert.match(question.text, /D1/);
  await h.say('1', { quotedMessageId: question.mid });
  await h.say('/答 D1 1', { userId: guest });
  await h.say('/答 D1 1', { key: 'qq:group:99887' });
  assert.equal(h.status().tasks.length, 1);
  assert.equal(h.status().pendingDecisions.length, 1);
  assert.equal(h.launched[0].messages.length, 1);
  await h.say('/答 D1 1');
  assert.equal(h.status().pendingDecisions.length, 0);
  assert.equal(h.launched[0].messages.length, 2);
  await h.finish(0, '本轮已完成');
  assert.equal(h.launched.length, 1);
  assert.equal(h.results.length, 1);
});

for (const [backend, standalone] of [['agy-cli', true], ['client-ls', true], ['client-ls', false]]) {
  test('兼容执行器续接必须确认原对话，失败不污染下次续接 · ' + backend + (standalone ? ' 独立' : ' 订阅'), async t => {
    const ids = [];
    const h = fixture(t, 2, {
      backend, standalone,
      async execute({ conversationId, onConversationId, onTextDelta }) {
        ids.push(conversationId || '');
        if (ids.length === 1) return { conversationId: cid, response: '初始回复' };
        if (ids.length === 2) {
          onTextDelta('拒绝输出进度', 0, '拒绝输出进度 || 正文');
          return { conversationId: 'wrong-id', response: '拒绝输出一' };
        }
        if (ids.length === 3) return { response: '拒绝输出二' };
        if (ids.length === 4) {
          // The compatibility CLI may swallow callback exceptions.
          try { onConversationId('unexpected-id'); } catch {}
          return { conversationId: cid, response: '拒绝输出三' };
        }
        if (ids.length === 5) return { conversationId: cid, response: '正确恢复' };
        return { response: '无 ID 的新建仍可完成' };
      },
    });
    await h.say('/agy 新建 检查磁盘');
    for (let i = 0; i < 3; i++) {
      await h.say('/agy T1 检查容量');
      assert.equal(h.status().tasks[0].status, 'failed');
      assert.equal(h.results.length, 1);
    }
    await h.say('/agy T1 检查空闲空间');
    assert.equal(h.status().tasks[0].status, 'completed');
    assert.equal(h.status().tasks[0].dialogId, 'T1');
    await h.say('/agy 新建 检查负载');
    assert.deepEqual(ids, ['', cid, cid, cid, cid, '']);
    assert.ok(h.sent.every(m => !m.text.includes('拒绝输出')));
    assert.match(h.sent.at(-1).text, /无 ID 的新建仍可完成/);
    assert.equal(h.results.length, 3);
  });
}

test('原会话已成功送达的相同正文只发一次，实际失败或内容不同则保留最终答复', async t => {
  const original = '磁盘还剩 10 GB';
  const extra = '内存剩余 2 GB';
  for (const [reply, rejectOnce, expected] of [
    [original, '', [original]],
    [extra, '', [original, extra]],
    [original, original, [original]],
  ]) {
    const h = fixture(t, 2, { rejectOnce });
    await h.say('/agy 核对容量');
    await h.init();
    await h.finish(0, JSON.stringify({ qq_remote_task: {
      action: 'send_cross_chat', target: key, message: original,
    } }));
    assert.equal(h.launched[0].messages.length, 2);
    await h.finish(0, reply);
    const bodies = h.sent.filter(m => /GB/.test(m.text)).map(m => m.text.replace(/^\[T1\]\s*/, ''));
    assert.deepEqual(bodies, expected);
  }
});

test('等待前两轮的时间不消耗第三轮的任务工具有效期', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const h = fixture(t);
  h.cfg.remoteTask.timeoutMs = 20 * 60_000;
  await h.say('/agy 查磁盘');
  await h.init();
  await h.say('/agy T1 查 CPU');
  await h.say('/agy T1 查内存');
  now += 18 * 60_000;
  await h.finish(0);
  now += 18 * 60_000;
  await h.finish(1);
  assert.equal(h.launched.length, 3);
  await h.finish(2, JSON.stringify({ qq_remote_task: {
    action: 'ask_owner', question: '需要继续吗？', options: ['确认', '取消'],
  } }));
  assert.equal(h.status().pendingDecisions.length, 1);
  await h.say('/答 D1 1');
  assert.equal(h.launched[2].messages.length, 2);
  await h.finish(2);
  assert.equal(h.results.length, 3);
  assert.ok(h.status().tasks.every(row => row.status === 'completed'));
});

test('经过 31 轮淘汰首轮记录，引用最初的 resume 气泡仍回到原对话，不会误接最新任务', async t => {
  const h = fixture(t);
  await h.say('/agy 新建 检查磁盘');
  await h.finish(0);
  await h.say('/agy resume');
  const original = h.sent.at(-1);
  assert.match(original.text, /T1/);
  for (let i = 1; i < 31; i++) {
    await h.say('/agy T1 继续第 ' + (i + 1) + ' 轮');
    await h.finish(i);
  }
  assert.ok(h.status().tasks.every(row => row.taskId !== 'T1' && row.dialogId === 'T1'));
  await h.say('/agy 新建 检查网络');
  await h.finish(31, '网络正常', 'other-conversation');
  assert.equal(h.status().tasks[0].dialogId, 'T2');
  await h.say('看下容量', { quotedMessageId: original.mid, userId: guest });
  await h.say('看下容量', { quotedMessageId: original.mid, key: 'qq:group:99887' });
  assert.equal(h.launched.length, 32);
  await h.say('看下容量', { quotedMessageId: original.mid });
  assert.equal(h.launched.length, 33);
  assert.equal(h.launched[32].conversationId, cid);
  await h.finish(32, '磁盘可用');
  assert.equal(h.sent.at(-1).text, '[T1] 磁盘可用');
});
