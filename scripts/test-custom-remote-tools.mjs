import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildDefaultExternalChatToolset, sniffExternalToolIntents } from '../src/external-chat-tools.js';

const tool = 'qq_remote_task';
const taskToken = 'rtk_' + 'a'.repeat(48);
let instance = 0;

// 每个用例用独立数据目录和进程绑定加载真实 MCP 注册逻辑，保留旧配置模拟升级。
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-remote-tools-'));
  const env = ['QQ_CAT_DATA_DIR', 'QQ_BRIDGE_SELF_KEY', 'QQ_BRIDGE_AGENT_TOKEN', 'QQ_MCP_PROFILE', 'QQ_MCP_HOST'];
  const before = env.map(name => process.env[name]);
  t.after(() => {
    env.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
    fs.rmSync(path.join(root, 'config.json'), { force: true });
    fs.rmdirSync(root);
  });
  process.env.QQ_CAT_DATA_DIR = root;
  process.env.QQ_MCP_HOST = 'client-ls';
  return async ({ key = '', token = '', profile = 'full', enabled = true } = {}) => {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
      ownerQQ: '10001', remoteTask: { enabled, allowChatDispatch: true },
    }));
    process.env.QQ_BRIDGE_SELF_KEY = key;
    process.env.QQ_BRIDGE_AGENT_TOKEN = token;
    process.env.QQ_MCP_PROFILE = profile;
    return (await import('../src/mcp-onebot-safe.js?remote-tools=' + ++instance)).registeredTools;
  };
}

test('主人私聊、群、微信、B 站和仅绑定令牌的 MCP 进程均不注册远程任务工具', async t => {
  const load = fixture(t);
  for (const key of ['qq:private:10001', 'private:10001', 'qq:group:1', 'wechat:private:2', 'bili-dm:3']) {
    const tools = await load({ key });
    assert.ok(!tools.has(tool), key);
    assert.ok(tools.has('qq_send_message'), key);
  }
  assert.ok(!(await load({ key: 'qq:private:10001', token: 'mock', profile: 'client_ls_slim' })).has(tool));
  assert.ok(!(await load({ token: 'mock' })).has(tool));
  assert.ok(!(await load({ enabled: false })).has(tool));
});

test('独立任务的完整和精简 MCP 仅允许凭 taskToken 调用任务 API', async t => {
  const load = fixture(t);
  let declaration;
  const register = McpServer.prototype.registerTool;
  t.mock.method(McpServer.prototype, 'registerTool', function (name, spec, handler) {
    if (name === tool) declaration = spec;
    return register.call(this, name, spec, handler);
  });
  const calls = [];
  t.mock.method(http, 'request', (opts, respond) => Object.assign(new EventEmitter(), {
    end(body) {
      calls.push({ ...opts, body: JSON.parse(body.toString()) });
      respond(Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { statusCode: 200, complete: true }));
    },
  }));
  for (const profile of ['full', 'client_ls_slim']) {
    const run = (await load({ profile })).get(tool);
    assert.equal(typeof run, 'function');
    assert.doesNotMatch(declaration.description, /主人私聊|dispatch|cancel|对话派活/);
    const fields = declaration.inputSchema.shape;
    assert.equal(fields.taskToken.isOptional(), false);
    for (const key of ['key', 'token', 'task', 'taskId', 'fresh', 'model']) assert.ok(!(key in fields));
    for (const action of ['dispatch', 'cancel', 'status']) {
      const denied = await run({ key: 'qq:private:10001', token: 'mock', action });
      assert.equal(denied.isError, true);
      if (action !== 'status') assert.equal((await run({ action, taskToken })).isError, true);
    }
    assert.equal((await run({ action: 'status', taskToken: 'mock' })).isError, true);
    assert.equal(calls.length, 0);
    for (const action of ['ask_owner', 'list_contacts', 'read_recent', 'search_history', 'send_cross_chat', 'status']) {
      assert.ok(!(await run({ action, taskToken })).isError);
      const call = calls.shift();
      assert.equal(call.path, '/api/remote-task/agent/call');
      assert.equal(call.headers['x-remote-task-token'], taskToken);
      assert.equal(call.body.action, action);
    }
  }
});

test('外部聊天不会推荐或调用远程任务工具', async t => {
  const fetchImpl = t.mock.fn(() => assert.fail('普通聊天不能发起远程任务请求'));
  const { matchedTools } = sniffExternalToolIntents('让 AGY 帮我查日志，派个后台任务', { hasBridgeSessionAuth: true });
  assert.ok(!matchedTools.has(tool));
  for (const intentFilter of [null, matchedTools, new Set([tool])]) {
    const chat = buildDefaultExternalChatToolset({
      sessionKey: 'qq:private:10001', boundToken: 'mock', bridgeControlUrl: 'http://127.0.0.1:3120',
      intentFilter, fetchImpl,
    });
    assert.ok(!chat.tools.some(item => item.name === tool));
    assert.equal((await chat.executeToolCall(tool, { action: 'dispatch', task: '查日志' })).ok, false);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});
