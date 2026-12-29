import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateFlowFirst, generateStudioImage } from '../src/studio-image.js';
import { generateImageWithFlow } from '../src/flow-imagegen.js';

import { image, mockFlowSocket } from './flow-test-fixture.mjs';
const png = Buffer.from(image, 'base64');

async function bridge(t, respond) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-test-'));
  const socketPath = mockFlowSocket(tmp);
  const outputDir = path.join(tmp, 'out');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks)) });
    respond(res);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tmp, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  return {
    requests, outputDir, socketPath,
    generate: options => generateImageWithFlow({ prompt: '湖面上的船', outputDir, socketPath, ...options }),
  };
}

test('Flow sends only the drawing fields and writes the returned single image privately', async t => {
  const { generate, requests, outputDir } = await bridge(t, res => res.end(JSON.stringify({ ok: true, image })));
  const ref = { buffer: png, label: '船', note: '红色', filePath: '/private', token: 'secret' };
  const result = await generate({ shape: '16:9 landscape', referenceImages: [ref, ref, ref], token: 'secret' });
  assert.deepEqual(requests, [{
    path:'/image', method:'POST',
    body: { prompt: '湖面上的船', aspect: '16:9', references: Array(3).fill({ data: image, label: '船', note: '红色' }) },
  }]);
  assert.equal(result.ok, true);
  assert.equal(result.bytes, png.length);
  assert.equal(path.dirname(result.outputPath), outputDir);
  assert.equal(path.extname(result.outputPath), '.png');
  assert.deepEqual(await fs.readFile(result.outputPath), png);
  if (process.platform !== 'win32') assert.equal((await fs.stat(result.outputPath)).mode & 0o777, 0o600);
  await generate();
  assert.deepEqual(requests[1].body.references, []);
  assert.equal(requests[1].body.aspect, '1:1');
});

test('Flow permits fallback only for requests known not to be submitted', async t => {
  const { generate, requests, socketPath, outputDir } = await bridge(t, res => {
    res.writeHead(503);
    res.end(JSON.stringify({ ok: false, code: 'flow_unavailable' }));
  });
  const down = { code: 'flow_unavailable' };
  await assert.rejects(generate({ socketPath: socketPath + '.missing' }), down);
  const unsupported = { code: 'invalid_image_options', retryable: false };
  await assert.rejects(generate({ transparent: true }), unsupported);
  await assert.rejects(generate({ shape: '17:5 landscape' }), unsupported);
  await assert.rejects(generateFlowFirst({ prompt: 'cat', socketPath, outputDir, transparent: true, fallback: true }, generateImageWithFlow, null,
    () => assert.fail('An unsupported flag cannot trigger a second provider')), unsupported);
  await assert.rejects(generate({ timeoutMs: 0 }), down);
  await assert.rejects(generate({ referenceImages: [png,png,png,png] }), /3 张/);
  await assert.rejects(generate({ referenceImages: [Buffer.from('bad')] }), /参考图无效/);
  await assert.rejects(generate({ referenceImages: [Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)])] }), /10 MiB/);
  assert.equal(requests.length, 0);
  await assert.rejects(generate(), down);
  assert.equal(requests.length, 1);
});

test('Only known quota refusals with no artifact permit a single secondary engine', async t => {
  let status = 409;
  let response;
  const { generate, requests } = await bridge(t, res => {
    res.writeHead(status);
    res.end(JSON.stringify(response));
  });
  response = {ok:false, code:'flow_unavailable', reason:'quota'};
  await assert.rejects(generate(), err => err.code === 'flow_unavailable' && err.reason === 'quota' &&
    !err.retryable && /限流|额度/.test(err.message) && !err.message.includes('尚未提交'));
  let secondary=0;
  const draw = () => generateFlowFirst({}, () => generate(), null, async () => {
    secondary++;
    return { ok:true };
  });
  assert.equal((await draw()).fallbackUsed,true);
  for (const fields of [{image}, {created:['asset-1']}, {file:'out.png'}, {files:['out.png']},
    {reason:'unknown'}, {code:'settings_unavailable',image}, {error:'account_flagged'}]) {
    response = {ok:false,code:'flow_unavailable',...fields};
    await assert.rejects(draw(),{ code:'outcome_unknown', retryable:false });
  }
  status=429;
  response = {ok:false,code:'flow_unavailable'};
  await assert.rejects(draw(),{ code:'outcome_unknown' });
  assert.equal(secondary,1);
  assert.equal(requests.length,10);
});

test('Flow refusals and ambiguous responses never retry, leak raw errors or trust returned paths', async t => {
  let response;
  const { generate, requests, outputDir } = await bridge(t, res => res.end(JSON.stringify(response)));
  const cases = ['moderation_blocked', 'generation_refused', 'account_flagged', 'verification_required', 'outcome_unknown'];
  for (const code of cases) {
    response = { ok: false, code, message: 'private prompt' };
    await assert.rejects(generate(), err => err.code === code && !err.retryable && !err.message.includes('private'));
  }
  for (const bad of [image + '!!!!', png.subarray(0, 24).toString('base64'), '/tmp/photo.jpg', 'http://127.0.0.1']) {
    response = { ok: true, image: bad };
    await assert.rejects(generate(), { code: 'outcome_unknown' });
  }
  assert.equal(requests.length, cases.length + 4);
  await assert.rejects(fs.stat(outputDir), { code: 'ENOENT' });
});

test('Flow rejects malformed, oversized, interrupted and timed-out responses without resubmission', async t => {
  const actions = [
    res => { res.writeHead(429); res.end('rate limit'); },
    res => { res.writeHead(200, { 'Content-Length': 40 * 1024 * 1024 }); res.flushHeaders(); },
    res => res.destroy(),
    res => { res.writeHead(200); res.write('{'); },
  ];
  const { generate, requests } = await bridge(t, res => actions.shift()(res));
  for (let i = 0; i < 4; i++) {
    await assert.rejects(generate({ timeoutMs: 350 }), { code: 'outcome_unknown' });
  }
  assert.equal(requests.length, 4);
});

test('Studio flow provider uses Google Flow for image edits', async t => {
  const { outputDir, requests, socketPath } = await bridge(t, res => res.end(JSON.stringify({ ok: true, image })));
  const result = await generateStudioImage({ provider: 'flow' }, {
    outputDir, socketPath,
    prompt: '红色纸船', referenceImages: [png], shape: '3:4 portrait',
  });
  assert.equal(result.engineLabel, 'Google Flow');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.aspect, '3:4');
  assert.equal(requests[0].body.references[0].data, image);
});

test('Only an unavailable Flow can switch directly to Codex within the original deadline', async t => {
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  const input = { prompt: '纸船', referenceImages: [{ buffer: png }], shape: '3:4 portrait',
    model: 'nb3', resolution: '2K', fallback: true, agyConfig: {}, socketPath: '/nonexistent', outputDir: 'tmp' };
  const attempts = [];
  const engine = (name, duration, code) => async options => {
    assert.equal(options.referenceImages, input.referenceImages);
    assert.equal(options.prompt, input.prompt);
    attempts.push([name, options.timeoutMs]);
    clock += duration;
    if (code) throw Object.assign(new Error(code), { code });
    if (name === 'codex') {
      for (const field of ['model', 'resolution', 'fallback', 'agyConfig', 'socketPath']) {
        assert.equal(Object.hasOwn(options, field), false, field);
      }
      assert.equal(options.shape, input.shape);
      assert.equal(options.outputDir, input.outputDir);
      // If a wrapper echoed the original Flow preset it still cannot be advertised as a Codex result.
      return { ok: true, elapsedMs: duration, model: 'nb3', resolution: '2K', width: 1024, height: 1365 };
    }
    return { ok: true, elapsedMs: duration };
  };
  const flowDown = engine('flow', 115_000, 'flow_unavailable');
  const agyDown = engine('agy', 5000, 'agy_unavailable');
  const codex = engine('codex', 3100);
  const primary = await generateFlowFirst(input, engine('flow', 5100), agyDown, codex);
  assert.deepEqual(attempts.splice(0), [['flow',120_000]]);
  assert.equal(primary.engineLabel, 'Google Flow');
  assert.equal(primary.elapsedMs, 5100);

  const secondary = await generateFlowFirst(input, engine('flow', 50, 'flow_unavailable'), engine('agy', 4000), codex);
  assert.deepEqual(attempts.splice(0), [['flow',120_000],['codex',134_950]]);
  assert.match(secondary.engineLabel, /^Codex CLI/);
  assert.equal(secondary.elapsedMs, 3150);
  assert.equal(secondary.imageProvider, 'codex');
  assert.equal(secondary.fallbackUsed, true);
  assert.equal(Object.hasOwn(secondary, 'model'), false);
  assert.equal(Object.hasOwn(secondary, 'resolution'), false);
  assert.deepEqual([secondary.width, secondary.height], [1024, 1365]);

  const last = await generateFlowFirst(input, flowDown, agyDown, codex);
  assert.deepEqual(attempts.splice(0), [['flow',120_000],['codex',20_000]]);
  assert.match(last.engineLabel, /^Codex CLI/);
  assert.equal(last.elapsedMs, 118_100);

  await assert.rejects(generateFlowFirst(input, engine('flow', 134_001, 'flow_unavailable'), agyDown, codex), { code: 'flow_unavailable' });
  assert.deepEqual(attempts.splice(0), [['flow',120_000]]);
});

test('No other provider receives a blocked or possibly already submitted request', async () => {
  const attempts = [];
  const reject = (name, code) => async () => {
    attempts.push(name);
    throw Object.assign(new Error(code), { code });
  };
  const fallback = reject('codex', 'unexpected');
  for (const code of ['moderation_blocked', 'generation_refused', 'account_flagged', 'outcome_unknown', 'flow_save_failed', 'ETIMEDOUT']) {
    await assert.rejects(generateFlowFirst({}, reject('flow', code), reject('agy', 'agy_unavailable'), fallback), { code });
    assert.deepEqual(attempts.splice(0), ['flow']);
  }
  const down = reject('flow', 'flow_unavailable'), unexpected = reject('agy', 'unexpected');
  for (const flag of [false, 'false', null]) {
    await assert.rejects(generateFlowFirst({ fallback: flag }, down, unexpected, fallback), { code: 'flow_unavailable' });
    assert.deepEqual(attempts.splice(0), ['flow']);
  }
  for (const code of ['moderation_blocked', 'outcome_unknown', 'generation_refused', 'quota', undefined]) {
    const error = code ? Object.assign(new Error(code), { code, retryable: false }) : new Error('unclassified');
    await assert.rejects(generateFlowFirst({}, down, unexpected, async () => {
      attempts.push('codex');
      throw error;
    }), err => err === error);
    assert.deepEqual(attempts.splice(0), ['flow', 'codex']);
  }
});
