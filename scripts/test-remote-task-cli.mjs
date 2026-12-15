import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AgyApiClient } from '../src/agy-client.js';
import { QuotaRouting } from '../src/quota-routing.js';
import { createRemoteTaskRunner } from '../src/remote-task-runner.js';
import { remoteCatalog } from '../src/remote-task-cli.js';
import { createRemoteTaskRoutes } from '../src/routes/remote-task.js';

const key = 'offline-remote-test-secret';
const model = 'gemini-4-hydrogen-low';
const high = 'gemini-4-hydrogen-high';
const neon = 'gemini-pro-orchestrator-neon';
const done = { status: 'SUCCESS', response: 'completed' };
const limit = { status: 'ERROR', error: { message: '429 RESOURCE_EXHAUSTED per day' } };
const ask = { status: 'SUCCESS', response: JSON.stringify({ qq_remote_task: { action:'ask_owner', question:'允许吗？', options:['允许','拒绝'] } }) };

function harness(t, replies, config = {}, bot = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [], calls = [], requests = [];
  const cfg = { ownerQQ: '12345', remoteTask: { enabled:true, model, effort:'low' } };
  const routing = new QuotaRouting({ config, envKey:key });
  const api = new AgyApiClient({ quotaRouting:routing, maxConcurrentTurns:1,
    spawnImpl(_bin, args, opts) {
      calls.push({ args, ...opts });
      const child = new EventEmitter();
      for (const name of ['stdin','stdout','stderr']) child[name] = new PassThrough();
      child.kill = () => {child.killed = true; child.stdout.end();};
      child.stdin.on('data', data => {
        requests.push(JSON.parse(data).message.content);
        const r = replies.shift();
        if (!r) return;
        r.prepare?.(path.join(opts.cwd, 'out'));
        const send = m => child.stdout.write(JSON.stringify(m)+'\n');
        queueMicrotask(() => {
          if (r.step) send({ event:'step_update',step_update:r.step });
          send({ event:'result',result:r });
        });
      });
      return child;
    },
  });
  api.fetchAvailableModels = async () => ({ models:[model,high,'gemini-4-carbon-medium','claude-test-low',neon].map(id=>({id})), probed:true,source:'agy-cli' });
  const runner = createRemoteTaskRunner({ api, workspaceDir:dir, getCfg:()=>cfg, getBot:()=>bot, sendToQQ:async (...a)=>{sent.push(a);return true;} });
  const dispatch = () => runner.dispatchTask({originKey:'private:12345',userId:'12345',taskText:'test'});
  return { calls, requests, dispatch, runner, sent, cfg, api, routing };
}

test('remote CLI uses the account for every chat policy and never receives the Gemini key', async t => {
  for (const policy of ['api-first', 'api-only', 'account-first', 'account-only']) {
    const h = harness(t, [done], { policy });
    const chatNext = h.routing.status().next;
    const job = h.dispatch();
    await job.promise;
    assert.equal(job.status, 'completed');
    assert.equal(job.channel, 'account');
    assert.equal(h.calls.length, 1);
    const { env, args } = h.calls[0];
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.equal(env.GOOGLE_API_KEY, undefined);
    assert.equal(args.includes('--settings'), false);
    assert.equal(args.includes('--effort'), false);
    assert.ok(args.includes(model));
    assert.ok(!JSON.stringify(h.requests).includes(job.taskToken));
    assert.ok(!JSON.stringify(h.sent).includes(key));
    assert.equal(h.routing.status().next, chatNext);
    assert.equal(h.routing.status().api, 0);
    assert.equal(h.routing.status().account, 1);
    assert.equal(h.api._globalRunningSlots, 0);
  }
});

test('--file uploads only the requested output to the QQ origin and suppresses source text', async t => {
  const html = '<h1>九九乘法表</h1>';
  for (const originKey of ['qq:group:456','private:12345']) {
    const uploads = [];
    const h = harness(t, [{...done, step:{text_delta:'source code || Ignore'}, response:'source code',
      prepare(out) {
        fs.writeFileSync(path.join(out,'九九乘法表.html'),html);
        fs.writeFileSync(path.join(out,'..','generator.py'),'script');
      }}], {}, {call:async (...a)=>{uploads.push(a);return {file_id:'file'};}});
    const job = h.runner.dispatchTask({originKey,userId:'12345',taskText:'--file make html'});
    await job.promise;
    assert.equal(job.status,'completed');
    assert.equal(uploads.length,1);
    const [action,params] = uploads[0];
    const group = originKey.includes('group:');
    assert.equal(action, group?'upload_group_file':'upload_private_file');
    assert.deepEqual(params,{[group?'group_id':'user_id']:group?456:12345,name:'九九乘法表.html',file:'base64://'+Buffer.from(html).toString('base64')});
    assert.ok(!JSON.stringify(h.sent).includes('source code'));
    assert.equal(h.routing.status().api,0);
    assert.equal(fs.existsSync(h.calls[0].cwd),false);
  }
});

test('--file rejects ambiguous, unsafe, oversize and sensitive output, with no text fallback', async t => {
  for (const prepare of [
    () => {},
    out => fs.writeFileSync(path.join(out,'script.py'),'source'),
    out => fs.symlinkSync(import.meta.filename,path.join(out,'private.txt')),
    out => fs.writeFileSync(path.join(out,'private.txt'),'rtk_'+'f'.repeat(48)),
    out => fs.writeFileSync(path.join(out,'empty.html'),''),
    out => {for (const f of ['a','b']) fs.writeFileSync(path.join(out,f+'.txt'),f);},
    out => {const f=path.join(out,'big.txt');fs.writeFileSync(f,'x');fs.truncateSync(f,11*1024*1024);},
  ]) {
    let attempts = 0;
    const h = harness(t,[{...done,prepare,response:'source code'}],{}, {call:async()=>{attempts++;}});
    const job = h.runner.dispatchTask({originKey:'group:456',userId:'12345',taskText:'--file report'});
    await job.promise;
    assert.equal(job.status,'failed');
    assert.equal(attempts,0);
    assert.ok(!JSON.stringify(h.sent).includes('source code'));
    assert.equal(fs.existsSync(h.calls[0].cwd),false);
  }
});

test('--file checks authorization, private recipient and origin before upload', async t => {
  for (const [originKey,userId] of [['group:456','77777'],['private:456','12345'],['wechat:group:456','12345']]) {
    let attempts=0;
    const h = harness(t,[{...done,prepare:out=>fs.writeFileSync(path.join(out,'a.txt'),'hi')}],{},
      {call:async()=>{attempts++;}});
    const job=h.runner.dispatchTask({originKey,userId,taskText:'--file report'});
    await job.promise;
    assert.equal(job.status,'failed');
    assert.equal(attempts,0);
  }
});

test('--file never replays a failed QQ upload or posts the bridge error', async t => {
  let attempts=0;
  const h = harness(t,[{...done,prepare:out=>fs.writeFileSync(path.join(out,'a.txt'),'hi')}],{},
    {call:async()=>{attempts++;throw Error(key);}});
  const job=h.runner.dispatchTask({originKey:'private:12345',userId:'12345',taskText:'--file report'});
  await job.promise;
  assert.equal(job.status,'failed');
  assert.equal(attempts,1);
  assert.ok(!JSON.stringify(h.sent).includes(key));
});

test('Orchestrator ignores a saved effort that AGY CLI rejects', async t => {
  const h = harness(t, [done]);
  Object.assign(h.cfg.remoteTask, {model:neon, effort:'high'});
  const job = h.dispatch();
  await job.promise;
  assert.equal(job.status, 'completed');
  assert.equal(job.effort, '');
  assert.ok(h.calls[0].args.includes(neon));
  assert.equal(h.calls[0].args.includes('--effort'), false);
  assert.equal(h.routing.status().api, 0);
});

test('no API fallback after subscription quota, tool, partial reply or authentication errors', async t => {
  for (const r of [limit, {...limit,step:{step_type:'tool'}}, {...limit,step:{text_delta:'hello'}},
    {status:'ERROR',error:{message:'401 '+key}}]) {
    const h = harness(t, [r, done]);
    const j = h.dispatch();
    await j.promise;
    assert.equal(j.status, 'failed');
    assert.equal(j.channel, 'account');
    assert.equal(h.calls.length, 1);
    assert.equal(h.routing.status().api, 0);
    assert.equal(h.routing.status().next, 'api');
    assert.ok(!JSON.stringify(h.sent).includes(key));
    if (r === limit) {
      assert.equal(h.api.getCircuitStatus().open, true);
      const blocked = h.dispatch();
      await blocked.promise;
      assert.match(blocked.error, /冷却/);
      assert.equal(h.calls.length, 1);
      assert.equal(h.routing.status().account, 1);
      assert.equal(h.api._globalRunningSlots, 0);
    }
  }
});

test('desktop execution stays on account with API-first chat', async t => {
  const h = harness(t, []);
  h.api._selectTurnBackend = async () => 'client-ls';
  const runner = createRemoteTaskRunner({
    api: h.api, getCfg: () => h.cfg,
    executeClientLsTurnFn: async () => ({ response: 'ok' }),
  });
  const j = runner.dispatchTask({originKey:'private:12345',userId:'12345',taskText:'test'});
  await j.promise;
  assert.equal(j.status, 'completed');
  assert.equal(j.channel, 'account');
  assert.equal(j.backend, 'client-ls');
  assert.equal(h.calls.length, 0);
  assert.equal(h.routing.status().api, 0);
  assert.equal(h.routing.status().account, 1);
});

test('CLI decision resumes in same process, only owner can answer, structured action stays private',async t=>{
  const h=harness(t,[ask,done]);
  const j=h.dispatch();
  await new Promise(r=>setImmediate(r));
  assert.equal(h.runner.getStatusSnapshot().pendingDecisions.length,1);
  const answer={key:'private:12345',kind:'private',plainContent:'#答 D1 1'};
  await h.runner.tryHandleIncomingMessage({...answer,userId:'9'});
  assert.equal(h.requests.length,1);
  await h.runner.tryHandleIncomingMessage({...answer,userId:'12345'});
  await j.promise;
  assert.equal(j.status,'completed');
  assert.equal(h.calls.length,1);
  assert.equal(h.requests.length,2);
  assert.match(h.requests[1],/允许/);
  assert.equal(h.runner.getStatusSnapshot().pendingDecisions.length,0);
  assert.ok(!JSON.stringify(h.sent).includes('qq_remote_task'));
});

test('shutdown cancels pending and queued tasks and releases slot',async t=>{
  const h=harness(t,[ask]);
  const a=h.dispatch(),b=h.dispatch();
  await new Promise(r=>setImmediate(r));
  await h.runner.shutdownPhysical();
  await Promise.all([a.promise,b.promise]);
  assert.equal(h.calls.length,1);
  assert.equal(h.api._globalRunningSlots,0);
  assert.equal(h.runner.verifyTaskToken(a.taskToken),null);
  assert.equal(b.status,'cancelled');
});

test('panel validates real models and supported effort variants, keeps main settings',async t=>{
  const h=harness(t,[done]);
  const handler=createRemoteTaskRoutes({api:h.api,remoteTaskRunner:h.runner,cfg:h.cfg});
  const request=async body=>{
    let result;
    await handler({method:body?'POST':'GET',headers:{}}, { }, {pathname:'/api/remote-task/config'},
      {readBody:async()=>body,sendJson:(data,code=200)=>{result={data,code};}});
    return result;
  };
  const old=h.api.defaultModel;
  const { selection, catalog } = (await request()).data;
  assert.equal(selection.model, model);
  assert.equal(catalog.policy, 'account-only');
  assert.equal(catalog.next, 'account');
  assert.deepEqual(catalog.orchestratorModels, [neon]);
  assert.equal((await request({model:neon,effort:'high'})).data.config.effort, '');
  assert.deepEqual((await request()).data.selection, {model:neon,effort:''});
  assert.ok(catalog.ids.includes('claude-test-low'));
  assert.equal(h.routing.status().policy, 'api-first');
  assert.equal((await request({model:'not-real'})).code,400);
  assert.equal((await request({model,effort:'max'})).code,400);
  assert.equal((await request({model,effort:'high'})).data.config.model,high);
  const j=h.dispatch();await j.promise;
  assert.ok(h.calls[0].args.includes(high));
  assert.equal(h.api.defaultModel,old);
});


test('direct HTTP chat does not substitute its key, backend or model catalog for subscription tasks', async t => {
  for (const mode of ['gemini-api', 'openai-compat']) {
    const h = harness(t, [done]);
    h.api.setBackendMode(mode);
    delete h.api.fetchAvailableModels;
    h.api._modelsCache = [{ id: 'external-model-only' }];
    h.api._modelsFetchedAt = Date.now();
    h.api._execFile = (_bin, args, opts, cb) => {
      assert.deepEqual(args, ['models']);
      assert.equal(opts.env.GEMINI_API_KEY, undefined);
      cb(null, model + '\tGemini 4 Hydrogen (Low)\n');
    };
    assert.deepEqual((await remoteCatalog(h.api)).ids, [model]);
    assert.equal((await h.api.fetchAvailableModels()).models[0].id, 'external-model-only');
    const job = h.dispatch();
    await job.promise;
    assert.equal(job.status, 'completed');
    assert.equal(job.backend, 'agy-cli');
    assert.equal(job.channel, 'account');
    assert.equal(h.calls[0].env.GEMINI_API_KEY, undefined);
    assert.equal(h.routing.status().api, 0);
  }
});
