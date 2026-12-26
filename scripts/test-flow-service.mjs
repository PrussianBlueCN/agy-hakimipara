// Offline contract tests: only the injected fake tool runs. No MCP process or Google session.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { classification, runImage } from '../deploy/flow/bridge.mjs';

import { image } from './flow-test-fixture.mjs';
const project = 'studio-test';
const id = 'abc12345';
const request = { aspect: '16:9', prompt: '  画一只纸船  ' };
const ready = { signed_in: true, in_project: true, project_id: project, page_ready: true, frontend: { ok: true } };
const done = { id, status: 'done', model: 'Nano Banana 2.1', mode: 'image', created: ['asset-1'] };

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flow-service-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const downloads = path.join(root, 'downloads');
  await fs.mkdir(downloads);
  const file = path.join(downloads, 'out.png');
  const run = async (handlers, input = request, connected = () => true) => {
    const calls = [];
    const tool = async (name, args) => {
      calls.push({ name, args });
      if (handlers[name]) return handlers[name](args);
      if (name === 'flow_status') return { flow: ready };
      throw Error('unexpected tool: ' + name);
    };
    const result = await runImage({ tool, project, root, connected }, input);
    assert.deepEqual((await fs.readdir(root)).filter(s => s.startsWith('refs-')), []);
    assert.ok(calls.filter(c => c.name === 'flow_generate').length <= 1, 'generation submitted more than once');
    return { result, calls, names: calls.map(c => c.name) };
  };
  return { file, root, run };
}

test('Flow classification distinguishes preflight, refusal, account warnings and uncertain delivery', () => {
  for (const submitted of [true, false]) {
    assert.equal(classification('generation_refused: This generation might violate our policies', submitted), 'moderation_blocked');
    assert.equal(classification('安全审核拦截', submitted), 'moderation_blocked');
    assert.equal(classification('generation_refused', submitted), 'generation_refused');
    assert.equal(classification('We noticed some unusual activity', submitted), 'account_flagged');
  }
  assert.equal(classification('flow_timeout', false), 'flow_unavailable');
  for (const error of ['flow_timeout', 'HTTP 429', 'project_changed', 'outcome_unknown', 'network error: model_not_found']) {
    assert.equal(classification(error, true), 'outcome_unknown');
  }
  for (const error of ['setting_not_applied', 'model_not_found: test', 'model_ambiguous: test',
    'Failed to configure Flow generation UI: model_not_found:test',
    'Failed to find an enabled Create or Generate button in the Flow UI: credit_quota_exceeded',
    'Failed to find an enabled Create or Generate button in the Flow UI: high_demand_warning',
    'direct_command_not_active: did not submit', 'request_refused: limit (http 429)']) {
    assert.equal(classification(error, true), 'flow_unavailable');
  }
});

test('Flow submits one image, uses temporary private references and waits for the exact job ID', async t => {
  const { file, run } = await fixture(t);
  await fs.writeFile(file, image, 'base64');
  let reference, mode;
  const { result, calls, names } = await run({
    flow_generate: async args => {
      reference = await fs.readFile(args.frames[0], 'base64');
      mode = (await fs.stat(args.frames[0])).mode & 0o777;
      return { id, status: 'queued' };
    },
    flow_wait: () => ({ pending: true, jobs: [
      { ...done, id: 'another1', files: ['/unrelated'] }, { ...done, files: [file] },
    ] }),
  }, { ...request, references: [{ data: image, label: '纸船', note: '红色', filePath: '/untrusted' }] });
  assert.deepEqual(result, { ok: true, image });
  assert.deepEqual(names, ['flow_status', 'flow_status', 'flow_generate', 'flow_wait']);
  assert.equal(calls[1].args.probe, true);
  const args = calls[2].args;
  assert.equal(args.mode, 'image');
  assert.equal(args.model, 'Nano Banana 2.1');
  assert.equal(args.count, 1);
  assert.equal(args.aspect, request.aspect);
  assert.equal(args.download, true);
  assert.equal(args.prompt, '画一只纸船\n参考图 1：纸船 红色');
  assert.equal(reference, image);
  if (process.platform !== 'win32') assert.equal(mode, 0o600);
  assert.equal(calls[3].args.id, id);
  await assert.rejects(fs.stat(args.frames[0]), { code: 'ENOENT' });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('Invalid input and malformed second reference are rejected and cleaned before any tool runs', async t => {
  const { run } = await fixture(t);
  for (const [fields, code] of [
    [{ aspect: 'bad' }, 'invalid_request'], [{ prompt: ' ' }, 'invalid_request'],
    [{ references: [{ data: image }, { data: image + '!!!!' }] }, 'invalid_refs'],
    [{ references: Array(4).fill({ data: image }) }, 'invalid_refs'],
  ]) {
    const { result, calls } = await run({}, { ...request, ...fields });
    assert.deepEqual(result, { ok: false, code });
    assert.deepEqual(calls, []);
  }
});

test('Preflight stops on expired login, busy queue, incompatible page, disconnect or wrong project', async t => {
  const { run } = await fixture(t);
  for (const status of [{ signed_in: false }, { page_ready: false }, { frontend: { ok: false } }]) {
    const { result, names } = await run({ flow_status: () => ({ flow: { ...ready, ...status } }) });
    assert.equal(result.code, 'flow_unavailable');
    assert.ok(names.every(n => n === 'flow_status'));
  }
  const busy = await run({ flow_status: () => ({ flow: ready, jobs: [{ status: 'running' }] }) });
  assert.equal(busy.result.code, 'flow_unavailable');
  assert.deepEqual(busy.names, ['flow_status']);
  const offline = await run({}, request, () => false);
  assert.equal(offline.result.code, 'flow_unavailable');
  assert.ok(!offline.names.includes('flow_generate'));
  for (const opened of ['other', project]) {
    const { result, names, calls } = await run({
      flow_status: () => ({ flow: { ...ready, project_id: 'other' } }),
      flow_projects: () => ({ opened: true, project_id: opened }),
    });
    assert.equal(result.code, 'flow_unavailable');
    assert.deepEqual(calls[1].args, { action: 'open', id: project });
    assert.ok(!names.includes('flow_generate'));
  }
});

test('Timeout, refused job, wrong ID and unexpected media do not start another generation', async t => {
  const { run } = await fixture(t);
  const queued = () => ({ id, status: 'queued' });
  for (const [code, override] of [
    ['outcome_unknown', { flow_generate: () => { throw Error('flow_timeout'); } }],
    ['outcome_unknown', { flow_wait: () => ({ jobs: [{ ...done, id: 'other123' }] }) }],
    ['outcome_unknown', { flow_generate: () => ({ ...done, mode: 'video' }) }],
    ['outcome_unknown', { flow_generate: () => ({ ...done, model: 'unexpected' }) }],
    ['outcome_unknown', { flow_generate: () => ({ ...done, created: ['one', 'two'] }) }],
    ['moderation_blocked', { flow_generate: () => ({ id, status: 'failed', error: 'safety filter' }) }],
    ['account_flagged', { flow_generate: () => { throw Error('account_flagged'); } }],
  ]) {
    const { result, names } = await run({ flow_generate: queued, ...override }, { ...request, references: [{ data: image }] });
    assert.deepEqual(result, { ok: false, code });
    assert.deepEqual(names, ['flow_status', 'flow_status', 'flow_generate', ...(override.flow_wait ? ['flow_wait'] : [])]);
  }
});

test('Missing download retries only the original asset, never generation', async t => {
  const { run, file } = await fixture(t);
  await fs.writeFile(file, image, 'base64');
  const { result, names, calls } = await run({ flow_generate: () => done, flow_download: () => ({ file }) });
  assert.deepEqual(names, ['flow_status', 'flow_status', 'flow_generate', 'flow_download']);
  assert.deepEqual(calls.at(-1).args, { match: 'asset-1' });
  assert.deepEqual(result, { ok: true, image });
});

test('The download reader rejects paths outside downloads, links, oversize and non-images without deleting them', async t => {
  const { root, file, run } = await fixture(t);
  const outside = path.join(root, 'outside.png');
  await fs.writeFile(outside, image, 'base64');
  const reject = async filename => {
    const { result, names } = await run({ flow_generate: () => ({ ...done, files: [filename] }) });
    assert.deepEqual(result, { ok: false, code: 'outcome_unknown' });
    assert.deepEqual(names, ['flow_status', 'flow_status', 'flow_generate']);
  };
  await reject(outside);
  await reject('out.png');
  if (process.platform !== 'win32') {
    await fs.symlink(outside, file);
    await reject(file);
    await fs.unlink(file);
    await fs.link(outside, file);
    await reject(file);
    await fs.unlink(file);
  }
  await fs.writeFile(file, 'not an image');
  await reject(file);
  assert.equal(await fs.readFile(file, 'utf8'), 'not an image');
  await fs.writeFile(file, image, 'base64');
  await fs.truncate(file, 20 * 1024 * 1024 + 1);
  await reject(file);
  assert.equal((await fs.stat(file)).size, 20 * 1024 * 1024 + 1);
  assert.equal(await fs.readFile(outside, 'base64'), image);
});
