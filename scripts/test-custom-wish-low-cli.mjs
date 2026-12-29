import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWishLow } from '../src/agy/wish-low.js';

const model = 'gemini-helium-low';
const id = 'fixture-session';
const prompt = '/command --model other\n"example" & echo example';
const response = '{"wish":"去看月亮"}';
const init = { event: 'init', conversation_id: id, init: { model, tools: ['read_file'], mcp_servers: [] } };
const step = fields => ({ event: 'step_update', step_update: { conversation_id: id, ...fields } });
const result = fields => ({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response, ...fields } });
const stream = (...events) => events.map(event => JSON.stringify(event)).join('\r\n') + '\n';
const success = stream(init,
  step({ step_type: 'agent_response', state: 'ACTIVE', thinking_delta: 'private' }),
  step({ step_type: 'agent_response', state: 'DONE', text_delta: 'partial' }), result());

// All paths, including expected early returns, install an in-process mock.
async function invoke({ output = success, error, throws, during, config, ...options } = {}) {
  const calls = [];
  const value = await runWishLow({
    prompt, agyConfig: { binaryPath: 'agy', botAgyHomeEnabled: false, ...config }, ...options,
    execFileImpl(bin, args, opt, done) {
      const call = { bin, args, opt, files: fs.readdirSync(opt.cwd), mode: fs.statSync(opt.cwd).mode };
      calls.push(call);
      if (throws) throw throws;
      during?.(call);
      queueMicrotask(() => done(error, output, 'fixture stderr'));
      return { stdin: { end() { call.closed = true; } } };
    },
  });
  for (const { opt } of calls) assert.equal(fs.existsSync(opt.cwd), false);
  return { value, calls };
}

test('wish | one bounded subscription print, isolated empty cwd, no inherited capabilities', async t => {
  const blocked = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'QQ_BRIDGE_AGENT_TOKEN',
    'QQ_BRIDGE_SELF_KEY', 'QQ_MCP_PROFILE', 'QQ_CONSOLE_TOKEN', 'QQ_CAT_DATA_DIR', 'QQ_CAT_CODE_DIR',
    'OPENAI_API_KEY', 'OTHER_PRIVATE_KEY', 'HTTPS_PROXY', 'NODE_OPTIONS', 'AGY_HOME', 'BOT_AGY_HOME'];
  for (const name of blocked) {
    const before = process.env[name];
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
    process.env[name] = 'fixture-secret';
  }
  const signal = new AbortController().signal;
  const { value, calls } = await invoke({
    signal, config: { defaultModel: 'ignored', backendMode: 'gemini-api', apiKey: 'ignored', conversationId: id },
    during: ({ opt }) => {
      assert.equal(path.dirname(opt.cwd), path.resolve(os.tmpdir()));
      assert.match(path.basename(opt.cwd), /^hakimi-wish-/);
      fs.writeFileSync(path.join(opt.cwd, 'disposable'), '', { flag: 'wx' });
    },
  });
  assert.equal(value, response);
  assert.equal(calls.length, 1);
  const [{ bin, args, opt, files, mode, closed }] = calls;
  assert.equal(bin, 'agy');
  assert.deepEqual(args, ['--no-server', '--settings', JSON.stringify({ permissions: {
    deny: ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'read_file(*)', 'write_file(*)', 'generate_image(*)'],
  } }), '--disable-slash-commands', '--model', model, '--output-format', 'stream-json',
  '--print-timeout', '45s', '--print=' + prompt]);
  assert.deepEqual(files, []);
  if (process.platform !== 'win32') assert.equal(mode & 0o077, 0);
  assert.equal(closed, true);
  assert.equal(opt.shell, false);
  assert.equal(opt.windowsHide, true);
  assert.equal(opt.signal, signal);
  assert.equal(opt.killSignal, 'SIGKILL');
  assert.ok(opt.timeout > 0 && opt.timeout <= 50000);
  assert.ok(opt.maxBuffer > 0 && opt.maxBuffer <= 256 * 1024);
  assert.ok(opt.env.PATH === process.env.PATH);
  for (const name of blocked) assert.equal(opt.env[name], undefined);
});

test('wish | configured account home, valid absolute binary, fresh workspace for each call', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const binaryPath = path.join(dataDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(binaryPath, 'inert fixture');
  const config = { binaryPath, botAgyHomeEnabled: true, botAgyHomePath: 'account' };
  const home = path.join(dataDir, 'account');
  const [a, b] = await Promise.all([invoke({ dataDir, config }), invoke({ dataDir, config })]);
  assert.equal(a.value, response);
  assert.equal(b.value, response);
  const [{ bin, opt }] = a.calls;
  assert.equal(bin, binaryPath);
  assert.notEqual(opt.cwd, b.calls[0].opt.cwd);
  for (const key of ['HOME', 'USERPROFILE', 'BOT_AGY_HOME', 'AGY_HOME']) assert.equal(opt.env[key], home);
  assert.equal(opt.env.XDG_CONFIG_HOME, path.join(home, '.config'));
  assert.equal(opt.env.XDG_DATA_HOME, path.join(home, '.local', 'share'));
  if (process.platform === 'win32') assert.equal(opt.env.APPDATA, path.join(home, 'AppData', 'Roaming'));
  assert.equal(fs.existsSync(home), false);
});

test('wish | reject invalid input, unsafe paths and pre-cancelled work before spawn', async () => {
  for (const options of [
    ...['', '  ', null, 1, 'bad\0input', 'x'.repeat(16001)].map(prompt => ({ prompt })),
    ...[process.execPath, 'agy.cmd', 'C:agy', 'agy --model bad', '\\\\server\\share\\agy.exe', 'bad\n/agy',
      './agy', path.join(os.tmpdir(), 'wish-missing-directory', 'agy')].map(binaryPath => ({ config: { binaryPath } })),
    { dataDir: process.cwd(), config: { botAgyHomeEnabled: true, botAgyHomePath: 'cat-workspace/secret' } },
    { signal: AbortSignal.abort() },
  ]) assert.deepEqual(await invoke(options), { value: '', calls: [] });
});

test('wish | model and ID attestation may be on the envelope or payload', async () => {
  for (const key of ['model', 'model_id', 'model_name', 'modelId', 'modelName']) {
    const output = stream({ event: 'init', init: { conversation_id: id } }, { ...result(), [key]: model });
    assert.equal((await invoke({ output })).value, response);
  }
});

test('wish | malformed, partial, cross-session, fallback, tool or oversized streams fail closed', async () => {
  const first = stream(init);
  const last = stream(result());
  for (const output of [
    '', first, last, first + 'invalid\n' + last, success + last, first + success, success + first,
    stream({ event: 'init', conversation_id: id }, result()), stream({ ...init, init: { model: 'other' } }, result()),
    stream(init, step({ model_name: 'other' }), result()), stream(init, result({ usage: { model_id: 'other' } })),
    stream(init, { ...result(), conversation_id: 'other' }), stream(init, result({ conversation_id: 'other' })),
    stream(init, step({ conversation_id: 'other' }), result()), stream(init, result({ conversation_id: null })),
    stream(init, result({ status: 'ERROR' })), stream(init, result({ error: 'failed' })),
    stream(init, step({ error: 'failed' }), result()), stream(init, step({ state: 'ERROR' }), result()),
    stream(init, { event: 'tool_result' }, result()), stream(init, step({ step_type: 'tool' }), result()),
    stream(init, { ...step({}), step_type: 'tool' }, result()), stream(init, { event: 'step_update' }, result()),
    stream(init, result({ tools: ['private'] })), stream(init, step({ functionCall: {} }), result()),
    stream(init, step({ tool_info: { output: 'private' } }), result()), stream(init, result({ tool_calls: [{}] })),
    stream(init, step({ text_delta: 'x'.repeat(256 * 1024) }), result()),
    ...[null, {}, '', ' ', 'x'.repeat(4097)].map(response => stream(init, result({ response }))),
  ]) {
    const turn = await invoke({ output });
    assert.equal(turn.value, '');
    assert.equal(turn.calls.length, 1);
  }
});

test('wish | no stdout fallback, retries or logging on launch error, timeout or late cancellation', async t => {
  const logs = ['log', 'warn', 'error', 'debug', 'info'].map(name => t.mock.method(console, name, () => {}));
  const controller = new AbortController();
  const error = new Error(prompt + id);
  for (const options of [{ throws: error }, { error }, { error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } },
    { error: { killed: true, signal: 'SIGKILL' } }, { signal: controller.signal, during: () => controller.abort() }]) {
    const turn = await invoke(options);
    assert.equal(turn.value, '');
    assert.equal(turn.calls.length, 1);
  }
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});
