// Exercise the real local bridge and owner monitor with an in-process named pipe.
// Only test doubles implement the provider and the private QQ transport.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFlowServer } from '../deploy/flow/bridge.mjs';
import { generateImageWithFlow } from '../src/flow-imagegen.js';
import { createFlowOwnerAlert, readSession, renewalText } from '../src/flow-owner-alert.js';
import { mockFlowSocket } from './flow-test-fixture.mjs';

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fra-'));
  const socketPath = mockFlowSocket(root);
  let server;
  async function close() {
    if (!server) return;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    server = undefined;
  }
  async function serve(make) {
    await close();
    server = make();
    server.listen(socketPath);
    await once(server, 'listening');
  }
  t.after(async () => { await close(); await fs.rm(root, {recursive:true, force:true}); });
  return {root, socketPath, serve};
}

function harness(root, check, now = Date.now) {
  const sends = [], logs = [];
  let failure, enabled = true, recipient = '10101';
  const bot = {isConnected:true, async call(...args) {
    sends.push(args);
    if (failure) throw failure;
    return {message_id:1};
  }};
  const make = (overrides = {}) => createFlowOwnerAlert({
    host:'vm-demo', stateDir:root, getOwner:() => recipient, enabled:() => enabled,
    log:text => logs.push(text), bot, check, now, ...overrides,
  });
  return {
    make, sends, logs, bot,
    owner:v => { recipient = v; },
    enable:v => { enabled = v; },
    fail:v => { failure = v; },
  };
}

const project = 'only-for-tests';
const connected = {signed_in:true, page_ready:true, in_project:true, frontend:{ok:true}, project_id:project};
const events = {
  account_flagged:'异常',
  verification_required:'本人验证',
};

for (const [code, label] of Object.entries(events)) {
  for (const detect of ['image', 'session']) {
    test(code + ' from ' + detect + ' signals only one owner DM without re-opening a held browser', async t => {
      const {root, socketPath, serve} = await workspace(t);
      const calls = [];
      const diagnostic = code + ': sensitive-diagnostic';
      const start = () => serve(() => createFlowServer({
        root, project, prepare:async () => true,
        open:() => {
          calls.push('open');
          return {close(){}, async tool(name) {
            calls.push(name);
            if (name === 'flow_status') return {flow:detect === 'session' ? {error:diagnostic} : connected};
            if (name === 'flow_generate') return {id:'mock1234', status:'queued'};
            if (name === 'flow_wait') return {jobs:[{id:'mock1234', status:'failed', error:diagnostic}]};
            throw Error('Unexpected operation');
          }};
        },
      }));
      await start();
      const read = () => readSession(socketPath);
      const h = harness(root, read);
      const monitor = h.make();
      const draw = () => generateImageWithFlow({
        prompt:'sensitive-prompt', model:'nb2.1', resolution:'1K', socketPath, outputDir:root,
      });
      if (detect === 'image') await assert.rejects(draw(), {code, retryable:false});
      await Promise.all([monitor.tick(), monitor.tick(), monitor.tick()]);
      const status = await read();
      assert.equal(status.state, 'review');
      assert.equal(status.code, code);
      assert.deepEqual(Object.keys(status.incident).sort(), ['at', 'id']);
      assert.equal(h.sends.length, 1);
      const [[method, params, options]] = h.sends;
      assert.equal(method, 'send_private_msg');
      assert.deepEqual(params, {user_id:10101, auto_escape:true, message:params.message});
      assert.deepEqual(options, {timeoutMs:15000});
      assert.ok(params.message.includes(label));
      assert.match(params.message, /官方网页/);
      assert.doesNotMatch(params.message, /ssh|--renew|login\.sh|http|sensitive|vm-demo|\[CQ:/i);
      assert.doesNotMatch(h.logs.join(' '), /10101|vm-demo|sensitive/);
      const saved = JSON.parse(await fs.readFile(path.join(root, 'flow-review-notice.json'), 'utf8'));
      assert.deepEqual(saved, status.incident);
      // Same incident across retries, another monitor, owner change and a fresh bridge.
      await assert.rejects(draw(), e => e.code === code && e.message.includes('本次未提交'));
      await monitor.tick();
      await h.make({now:() => status.incident.at}).tick();
      h.owner('20202');
      await monitor.tick();
      await start();
      assert.equal(await read(), null);
      await monitor.tick();
      await h.make().tick();
      assert.equal(h.sends.length, 1);
      assert.deepEqual(calls, detect === 'session' ? ['open','flow_status']
        : ['open','flow_status','flow_status','flow_generate','flow_wait']);
    });
  }
}

test('An existing review_pending, bad metadata, unspecific refusals and untrusted text cannot trigger a DM', async t => {
  const {root, socketPath, serve} = await workspace(t);
  let status = 409, body;
  await serve(() => http.createServer((req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/session/check');
    assert.equal(req.headers['content-length'], '0');
    res.writeHead(status);
    res.end(JSON.stringify(body));
  }));
  const h = harness(root, () => readSession(socketPath));
  const monitor = h.make();
  const incident = {id:randomUUID(), at:Date.now()};
  const blocked = {ok:false, code:'account_flagged', reason:'review_pending'};
  for (const variant of [
    blocked, {...blocked, incident:{...incident, id:'bad'}},
    {...blocked, incident:{...incident, at:incident.at + 60_000}},
    {...blocked, incident:{...incident, at:incident.at - 120_000}},
    {...blocked, incident:{...incident, at:String(incident.at)}},
    {...blocked, incident, ok:true}, {...blocked, incident, reason:'quota'},
    {...blocked, incident, state:'expired', lastActiveAt:0},
    {...blocked, incident, message:'x'.repeat(1300)},
    ...['__proto__','toString','moderation_blocked','outcome_unknown','flow_unavailable','generation_refused']
      .map(code => ({...blocked, incident, code})),
  ]) {
    body = variant;
    assert.equal(await readSession(socketPath), null);
    await monitor.tick();
  }
  status = 200;
  body = {...blocked, incident, ok:true, state:'expired', lastActiveAt:0};
  await monitor.tick();
  body = {...blocked, incident, recipient:20202, owner:20202, message:'sensitive', url:'sensitive'};
  for (status of [200, 403, 503]) await monitor.tick();
  assert.equal(h.sends.length, 0);
  status = 409;
  await monitor.tick();
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0][1].user_id, 10101);
  assert.doesNotMatch(JSON.stringify(h.sends), /sensitive|20202/);
});

test('Only current incidents are eligible, and a late owner change or disabled provider cancels delivery', async t => {
  const {root} = await workspace(t);
  let now = 1000, checks = 0;
  const incident = {id:randomUUID(), at:now};
  const status = {state:'review', code:'verification_required', incident};
  const h = harness(root, async () => { checks++; return status; }, () => now);
  now++;
  await h.make().tick(); // Monitor restarted after the challenge.
  assert.equal(h.sends.length, 0);
  const n = h.make();
  h.enable(false); await n.tick(); h.enable(true);
  h.bot.isConnected = false; await n.tick(); h.bot.isConnected = true;
  h.owner(''); await n.tick(); h.owner('10101');
  assert.equal(checks, 1);
  for (const change of [() => h.enable(false), () => { h.bot.isConnected = false; }, () => h.owner('20202')]) {
    incident.at = ++now;
    let first = true;
    const late = h.make({check:async () => {
      if (first) change();
      first = false;
      return status;
    }});
    await late.tick();
    h.enable(true); h.bot.isConnected = true; h.owner('10101');
    await late.tick();
    assert.equal(h.sends.length, 0);
  }
});

test('Do not attempt delivery without first reserving the incident locally', async t => {
  const {root} = await workspace(t);
  const invalidDir = path.join(root, 'not-a-dir');
  await fs.writeFile(invalidDir, 'test');
  const status = {state:'review', code:'account_flagged', incident:{id:randomUUID(), at:1000}};
  const h = harness(invalidDir, async () => status, () => 1000);
  await h.make().tick();
  assert.equal(h.sends.length, 0);
  assert.doesNotMatch(h.logs.join(' '), /not-a-dir|10101|ENOENT|EEXIST/);
});

test('Unknown DM delivery is not repeated, later reviewed incidents and expiry are independent', async t => {
  const {root} = await workspace(t);
  let now = 1000;
  const makeIncident = () => ({state:'review', code:'account_flagged', incident:{id:randomUUID(), at:now}});
  let status = makeIncident();
  const h = harness(root, async () => status, () => now);
  const monitor = h.make();
  h.fail(Error('sensitive-error'));
  await monitor.tick();
  h.fail(null);
  await h.make().tick();
  assert.equal(h.sends.length, 1);
  now++;
  status = {state:'expired', lastActiveAt:0};
  await monitor.tick();
  await monitor.tick();
  assert.equal(h.sends[1][1].message, renewalText('vm-demo'));
  status = {state:'active', lastActiveAt:now};
  await monitor.tick();
  now++;
  status = makeIncident();
  await monitor.tick();
  await monitor.tick();
  assert.equal(h.sends.length, 3);
  assert.match(h.sends[2][1].message, /异常/);
  assert.doesNotMatch(h.logs.join(' '), /sensitive-error/);
});
