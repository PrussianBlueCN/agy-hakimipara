// Offline contract tests: only the injected fake tool runs. No MCP process or Google session.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { classification, runImage } from '../deploy/flow/bridge.mjs';

import { image as tiny } from './flow-test-fixture.mjs';
import { imagePreset, prepareImage } from '../deploy/flow/image-settings.mjs';
import { dimensions, matchesSize } from '../deploy/flow/dimensions.mjs';
import { browserSession, safeToClose } from '../deploy/flow/browser-session.mjs';

// Only the image header is examined in these isolated size checks.
function header(width, height) {
  const bytes = Buffer.from(tiny, 'base64');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}
const image = header(1376,768);
const metadata = {model:'nb2.1', resolution:'1K', width:1376, height:768};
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
    const result = await runImage({ tool, project, root, connected, prepare:handlers.prepare || (async () => true) }, input);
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
  assert.deepEqual(result, { ok: true, image, ...metadata });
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
  const { result, names, calls } = await run({ flow_generate: () => done, flow_download: () => ({ file, asset_id:done.created[0] }) });
  assert.deepEqual(names, ['flow_status', 'flow_status', 'flow_generate', 'flow_download']);
  assert.deepEqual(calls.at(-1).args, { match: 'asset-1' });
  assert.deepEqual(result, { ok: true, image, ...metadata });
});

test('Recheck transient gaps and read timeouts by the same job ID, without resubmitting or adopting other jobs', async t => {
  const {run,file} = await fixture(t);
  await fs.writeFile(file,image,'base64');
  const observed = [];
  const responses = [
    { pending:true, jobs:[{...done,id:'other123',created:['unrelated']}] },
    Error('flow_timeout'),
    { jobs:[done] },
  ];
  const {result,names} = await run({
    flow_generate:()=>({id,status:'queued'}),
    flow_wait:args=>{
      observed.push(args.id);
      const reply = responses.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    flow_download:args=>{
      assert.deepEqual(args,{match:done.created[0]});
      return {file,asset_id:done.created[0]};
    },
  });
  assert.deepEqual(result,{ok:true,image,...metadata});
  assert.deepEqual(observed,[id,id,id]);
  assert.equal(names.filter(name=>name==='flow_generate').length,1);
  assert.equal(names.filter(name=>name==='flow_download').length,1);
});

test('A missing result stays unknown within bounded polls, deadline and connection',async t=>{
  const {run} = await fixture(t);
  let time=0;
  t.mock.method(Date,'now',()=>time);
  for (const cause of ['gap','time','disconnect','duplicate','wrong_project','wrong_model','unexpected']) {
    let connected=true;
    const {result,names} = await run({
      flow_generate:()=>({id,status:'running'}),
      flow_wait:()=>{
        if (cause==='time') time+=109000;
        if (cause==='disconnect') connected=false;
        if (cause==='duplicate') return {pending:true,jobs:[done,done]};
        if (cause==='wrong_project') return {jobs:[{...done,project_id:'unrelated'}]};
        if (cause==='wrong_model') return {jobs:[{...done,model:'unrelated'}]};
        if (cause==='unexpected') return {pending:false,jobs:[]};
        return {pending:true,jobs:[]};
      },
    },request,()=>connected);
    assert.deepEqual(result,{ok:false,code:'outcome_unknown'},cause);
    assert.equal(names.filter(name=>name==='flow_wait').length,cause==='gap'?3:1,cause);
    assert.ok(!names.includes('flow_download'));
  }
});

test('Flow trace identifies each failure stage without logging raw errors, prompts, filenames or asset names',async t=>{
  const {run} = await fixture(t);
  const output=[];
  for (const method of ['log','warn','error']) t.mock.method(console,method,(...args)=>output.push(args.join(' ')));
  const logCanary = 'private-marker';
  const draw = hooks=>run(hooks,{...request,prompt:logCanary,references:[{data:image,note:logCanary}]});
  for (const [stage,hooks] of [
    ['generation',{flow_generate:()=>{throw Error('flow_timeout '+logCanary);}}],
    ['wait',{flow_generate:()=>({id,status:'queued'}),flow_wait:()=>{throw Error('HTTP 403 '+logCanary);}}],
    ['job',{flow_generate:()=>({...done,status:'failed',created:[],error:logCanary})}],
    ['download',{flow_generate:()=>({...done,created:[logCanary]}),flow_download:()=>{throw Error('HTTP 429 '+logCanary);}}],
    ['file',{flow_generate:()=>({...done,files:['/outside/'+logCanary]})}],
  ]) {
    output.length=0;
    const {result}=await draw(hooks);
    assert.deepEqual(result,{ok:false,code:'outcome_unknown'});
    const trace = output.join('\n');
    assert.ok(trace.includes('stage='+stage) && trace.includes('outcome_unknown'),stage);
    assert.ok(!trace.includes(logCanary) && !trace.includes('/outside/'));
    assert.match(trace,/elapsed_ms=\d+/);
    if (stage!=='generation') assert.ok(trace.includes('job='+id));
  }
});

test('Only an explicit generation refusal can report a quota failure with no image', async t => {
  const { run } = await fixture(t);
  const refusal = 'request_refused: project limit (http 429)';
  const quota = { ok: false, code: 'flow_unavailable', reason: 'quota' };
  for (const error of [refusal, 'request_refused: limit (api_error RESOURCE_EXHAUSTED)',
    'request_refused: limit (rpc_status 8)', 'request_refused: credit_quota_exceeded',
    'Failed to find an enabled Create or Generate button in the Flow UI: credit_quota_exceeded']) {
    const failed = { id, status: 'failed', error, created: [], files: [] };
    assert.deepEqual((await run({ flow_generate: () => failed })).result, quota);
    assert.deepEqual((await run({
      flow_generate: () => ({ id, status:'queued' }),
      flow_wait: () => ({ jobs:[failed] }),
    })).result, quota);
    assert.deepEqual((await run({ flow_generate: () => { throw Error(error); } })).result, quota);
  }
  for (const error of ['HTTP 429', 'credit_quota_exceeded', 'quota exceeded', 'RPC status 8',
    'request_refused: limit (http 429)\nflow_timeout', 'request_refused: network error',
    'request_refused: download limit (http 429)']) {
    const { result } = await run({ flow_generate: () => ({ id, status: 'failed', error }) });
    assert.deepEqual(result,{ ok:false, code:'outcome_unknown' });
  }
});

test('An early 10s terminal response is classified immediately for both default and reference requests', async t => {
  const {run}=await fixture(t);
  const lines=[];
  const hidden='hidden-reference-or-error';
  let clock=0;
  t.mock.method(Date,'now',()=>clock);
  t.mock.method(console,'log',(...parts)=>lines.push(parts.join(' ')));
  const failed=error=>({jobs:[{id,status:'failed',error}]});
  const withRefs={...request,model:'nb3',resolution:'2K',aspect:'3:4',
    references:[{data:image,label:hidden}],prompt:hidden};
  for (const input of [request,withRefs]) {
    for (const [reply,reason,code='outcome_unknown'] of [
      [failed(null),'missing_error'],
      [failed(hidden),'unclassified_error'],
      [failed({status:403,message:hidden}),'access_signal'],
      [failed('HTTP 429 '+hidden),'rate_signal'],
      [failed('flow_protocol_error'),'protocol_error'],
      [failed({reason:'PROHIBITED_CONTENT'}),'refusal','moderation_blocked'],
      [failed('unusual activity'),'refusal','account_flagged'],
      [{jobs:[{id,status:'failed',created:['asset-1'],error:'request_refused: limit (http 429)'}]},'rate_signal'],
      [{jobs:[],pending:false},'missing_job'],
    ]) {
      lines.length=0;
      const {result,names}=await run({
        flow_generate:()=>{clock+=14500;return {id,status:'queued'};},
        flow_wait:()=>{clock+=10000;return reply;},
      },input);
      assert.deepEqual(result,{ok:false,code});
      assert.deepEqual(names,['flow_status','flow_status','flow_generate','flow_wait']);
      const final=lines.at(-1);
      assert.ok(final.includes('outcome='+code) && final.includes('reason='+reason),final);
      assert.ok(final.includes('elapsed_ms=24500 since_queue_ms=10000'));
      assert.ok(final.includes(input===request?'model=nb2.1 resolution=1K aspect=16:9 refs=0':
        'model=nb3 resolution=2K aspect=3:4 refs=1'));
      assert.ok(lines.some(s=>s.includes('stage=wait') && s.includes('stage_ms=10000')));
      assert.ok(!lines.join('\n').includes(hidden));
    }
  }
});

test('Flow 2.22 download recovery verifies the nested record before accepting a fuzzy match',async t=>{
  const {run,file}=await fixture(t);
  const output=[];
  t.mock.method(console,'log',(...parts)=>output.push(parts.join(' ')));
  const generate=()=>({...done,progress:'completed with download error(s): private-error-message'});
  const resource_uri='flow://downloads/asset-1';
  const record={asset_id:done.created[0],project_id:project,file_path:file,kind:'image',
    prompt:'private-record-prompt',source_url:'https://example.invalid/private-source-url',
    size_bytes:Buffer.from(image,'base64').length,resource_uri};
  const reply={file,resource_uri,record};
  await fs.writeFile(file,image,'base64');
  for (const bad of [{job_id:'different'}, {project_id:'elsewhere'}, {id:'wrong-asset'},
    {asset_id:'unrelated'}, {asset:'unrelated'}, {asset:{id:'wrong'}}, {match:'latest'}, {ok:false},
    {record:null}, {record:{}}, {record:undefined}, {resource_uri:'flow://downloads/other'},
    ...[{asset_id:done.created[0]+'-other'}, {project_id:project+'-other'}, {file_path:file+'.other'},
      {kind:'video'}, {size_bytes:record.size_bytes-1}, {size_bytes:0}, {resource_uri:'flow://downloads/other'}]
      .map(fields=>({record:{...record,...fields}}))]) {
    const {result,names}=await run({flow_generate:generate,flow_download:()=>({...reply,...bad})});
    assert.equal(result.code,'outcome_unknown');
    assert.equal(names.filter(n=>n==='flow_download').length,1);
    assert.equal(await fs.readFile(file,'base64'),image);
  }
  for (const project_id of [project,null]) {
    await fs.writeFile(file,image,'base64');
    const {result,names}=await run({
      flow_generate:generate,
      flow_download:({match})=>{assert.equal(match,record.asset_id);return {...reply,record:{...record,project_id}};},
    });
    assert.deepEqual(result,{ok:true,image,...metadata});
    assert.deepEqual(names,['flow_status','flow_status','flow_generate','flow_download']);
  }
  assert.ok(output.some(line=>line.includes('reason=download_error_confirmed')));
  assert.ok(output.every(line=>!line.includes('private-') && !line.includes(resource_uri) && !line.includes(file)));
});

test('Output IDs embedded in unknown diagnostics or failed jobs never authorize a download',async t=>{
  const {run}=await fixture(t);
  const lines=[];
  t.mock.method(console,'log',(...parts)=>lines.push(parts.join(' ')));
  const error='outcome_unknown: Flow made the outputs private-asset-1, but the project list does not show them';
  for (const flow_generate of [
    ()=>({...done,status:'failed',error}),
    ()=>({...done,error}),
    ()=>{throw Error(error);},
    ()=>{throw Error('outcome_unknown: The page did not answer while Flow ran the job private-browser-error');},
    ()=>({...done,status:'failed',error:'outcome_unknown: Timed out waiting for Flow private-timeout-error'}),
    ()=>({...done,status:'failed',error:'download_failed',progress:'completed with download error(s): private-text'}),
  ]) {
    const {result,names}=await run({flow_generate});
    assert.equal(result.code,'outcome_unknown');
    assert.deepEqual(names,['flow_status','flow_status','flow_generate']);
  }
  const trace=lines.join('\n');
  assert.equal(lines.filter(line=>line.includes('reason=outputs_not_listed')).length,3);
  assert.match(trace,/reason=page_unresponsive/);
  assert.match(trace,/reason=job_wait_timeout/);
  assert.doesNotMatch(trace,/private-|download_error_confirmed/);
});

test('A failed wait, an existing asset or an ambiguous job must not permit a fresh generation', async t => {
  const { run } = await fixture(t);
  const error = 'request_refused: user limit (http 429)';
  const failed = { id, status:'failed', error };
  const queued = () => ({ id, status:'queued' });
  const denied = () => { throw Error(error); };
  for (const handlers of [
    { flow_generate:queued, flow_wait:denied },
    { flow_generate:queued, flow_wait:() => ({ jobs:[failed,done] }) },
    { flow_generate:() => done, flow_download:denied },
    { flow_generate:() => { throw Object.assign(Error(error),{created:done.created}); } },
    { flow_generate:() => ({ ...queued(), created:done.created }), flow_wait:() => ({ jobs:[failed] }) },
    { flow_generate:() => ({ ...queued(), created:['asset-2'] }), flow_wait:() => ({ jobs:[done] }) },
    ...[{ created:done.created }, { files:['present.png'] }, { status:'cancelled' }, { mode:'video' },
      { model:'different' }, { created:'unknown' }, { status:'done' }].map(fields => ({
      flow_generate:() => ({ ...failed, ...fields }),
    })),
  ]) {
    const { result,names } = await run(handlers);
    assert.deepEqual(result,{ ok:false, code:'outcome_unknown' });
    assert.equal(names.includes('flow_download'),!!handlers.flow_download);
  }
});

test('Account and safety refusals stop even when other signals suggest fallback or a download', async t => {
  const { run } = await fixture(t);
  for (const [warning,code] of [['unusual activity','account_flagged'],['safety filter','moderation_blocked'],
    ['PUBLIC_ERROR_UNUSUAL_ACTIVITY','account_flagged'],['account_restricted','account_flagged'],
    ['PUBLIC_ERROR_UNSAFE_PROMPT','moderation_blocked'],['PROHIBITED_CONTENT','moderation_blocked'],
    ['generation_refused','generation_refused']]) {
    const error = 'request_refused: ' + warning + ' (http 429)';
    for (const handlers of [
      { flow_generate:() => { throw Object.assign(Error('request_refused: limit (http 429)'), {code}); } },
      { flow_status:() => ({ flow:{ ...ready, signed_in:false, error } }) },
      { flow_generate:() => ({ ...done, error }) },
      { flow_generate:() => ({ ...done, status:'failed', error }) },
      { flow_generate:() => ({ id, status:'queued' }), flow_wait:() => { throw Error(error); } },
    ]) {
      const { result, names } = await run(handlers);
      assert.deepEqual(result,{ok:false,code});
      assert.ok(!names.includes('flow_download'));
    }
  }
});

test('Recover an absent or truncated local image only by its original asset ID', async t => {
  const { run, file } = await fixture(t);
  const recovered = path.join(path.dirname(file), 'recovered.png');
  for (const length of [null,undefined,0,32]) {
    if (Number.isInteger(length)) await fs.writeFile(file,Buffer.from(image,'base64').subarray(0,length));
    await fs.writeFile(recovered,image,'base64');
    const { result, names, calls } = await run({
      flow_generate:() => ({ ...done, files:length === null ? null : [file] }),
      flow_download:() => ({ file:recovered, asset_id:done.created[0] }),
    });
    assert.deepEqual(names,['flow_status','flow_status','flow_generate','flow_download']);
    assert.deepEqual(calls.at(-1).args,{ match:done.created[0] });
    assert.deepEqual(result,{ok:true,image,...metadata});
  }
});

test('Never guess the asset, retry a download twice or start recovery after disconnect or deadline', async t => {
  const { run, file } = await fixture(t);
  let clock = 0;
  t.mock.method(Date,'now',() => clock);
  for (const fields of [{created:['']}, {created:[null]}, {created:['latest']}, {created:['../secret']},
    {created:['asset-1','asset-2']}, {files:['a','b']}, {files:'malformed'}]) {
    const { result,names } = await run({flow_generate:()=>({...done,...fields})});
    assert.equal(result.code,'outcome_unknown');
    assert.ok(!names.includes('flow_download'));
  }
  for (const lost of ['connection','time']) {
    let connected=true;
    const { result,names } = await run({flow_generate:()=>{
      if (lost==='connection') connected=false;
      else clock+=100000;
      return done;
    }}, request, () => connected);
    assert.equal(result.code,'outcome_unknown');
    assert.ok(!names.includes('flow_download'));
  }
  for (const retry of [{file}, {file,match:done.created[0]}, {file,asset_id:'another'}, {file,ok:false}]) {
    await fs.writeFile(file,image,'base64');
    const {result,names} = await run({flow_generate:()=>done,flow_download:()=>retry});
    assert.equal(result.code,'outcome_unknown');
    assert.equal(names.filter(n=>n==='flow_download').length,1);
    assert.equal(await fs.readFile(file,'base64'),image);
  }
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

test('Flow model allowlist is independent of chat input. Validate the panel before enqueue, never upscale', async t => {
  const { run, file } = await fixture(t);
  for (const fields of [{model:'Veo'}, {model:'__proto__'}, {model:'nb2.1',resolution:'2K'},
    {model:'nb2-lite',resolution:'2K'}, {model:'nb3',resolution:'4K'}, {model:['nb3']}]) {
    const { result, names } = await run({}, {...request,...fields});
    assert.equal(result.code, 'invalid_preset');
    assert.deepEqual(names, []);
  }
  const input = {...request, model:'nb3', resolution:'2K'};
  const denied = await run({prepare:()=>false},input);
  assert.equal(denied.result.code, 'settings_unavailable');
  assert.deepEqual(denied.names,['flow_status','flow_status']);
  const full = header(2752,1536);
  await fs.writeFile(file, full, 'base64');
  const steps = [];
  const handlers = {
    prepare:(_status, requested, preset) => { steps.push([requested, preset]); return true; },
    flow_generate:args => {
      steps.push([args.mode,args.count,args.model,args.resolution]);
      return {...done,model:args.model,files:[file]};
    },
  };
  const { result,names } = await run(handlers,input);
  assert.deepEqual(steps,[[project,{model:'nb3',name:'Nano Banana 3',resolution:'2K'}],['image',1,'Nano Banana 3',undefined]]);
  assert.deepEqual(names,['flow_status','flow_status','flow_generate']);
  assert.deepEqual(result,{ok:true,model:'nb3',resolution:'2K',width:2752,height:1536,image:full});
  await fs.writeFile(file,image,'base64');
  const wrong = await run(handlers,input);
  assert.equal(wrong.result.code,'size_mismatch');
  assert.equal(await fs.readFile(file,'base64'),image);
  assert.equal(wrong.names.filter(n=>n==='flow_generate').length,1);
  assert.equal(imagePreset('nb2-lite').name,'Nano Banana 2 Lite');
});

test('Only the dedicated local browser and the bound project can receive settings', async () => {
  const flow = {...ready,url:'https://flow.google.com/project/'+project};
  const misleading = new URL('http://example.invalid:42');
  misleading.username = '127.0.0.1';
  const withUser = new URL('http://127.0.0.1:42');
  withUser.username = 'test';
  for (const p of [
    {flow,cdp_endpoint:'https://example.invalid:42'},
    {flow,cdp_endpoint:misleading.href},
    {flow,cdp_endpoint:withUser.href},
    {flow:{...flow,project_id:'other'},cdp_endpoint:'http://127.0.0.1:42'},
    {flow:{...flow,url:flow.url+'extra'},cdp_endpoint:'http://127.0.0.1:42'},
    {flow:{...flow,url:'https://example.invalid/project/'+project},cdp_endpoint:'http://127.0.0.1:42'},
  ]) assert.equal(await prepareImage(p,project,imagePreset()),false);
});

test('Validate decoded image headers, aspect ratio and 1K/2K independently from model names', () => {
  assert.deepEqual(dimensions(Buffer.from(header(2336,1752),'base64')),{width:2336,height:1752});
  const jpg=Buffer.alloc(90);
  jpg.set([255,216,255,225,0,14],0);
  jpg.set([255,194,0,17,8,0x06,0xd8,0x09,0x20],18);
  assert.deepEqual(dimensions(jpg),{width:2336,height:1752});
  jpg.writeUInt16BE(900,4);
  assert.equal(dimensions(jpg),null);
  const webp=Buffer.alloc(30);
  webp.write('RIFF'); webp.write('WEBPVP8X',8); webp.writeUIntLE(1023,24,3); webp.writeUIntLE(1023,27,3);
  assert.deepEqual(dimensions(webp),{width:1024,height:1024});
  assert.equal(matchesSize({width:2336,height:1752},'2K','4:3'),true);
  assert.equal(matchesSize({width:2336,height:1752},'2K','3:4'),false);
  assert.equal(matchesSize({width:1152,height:864},'2K','4:3'),false);
  assert.equal(matchesSize({width:1152,height:864},'1K','4:3'),true);
  assert.equal(matchesSize({width:1024,height:2048},'2K','1:1'),false);
});

const parked={local:true,runtime:{state:'parked',active_leases:0}};
test('Release only a safely parked browser and reopen on demand', async () => {
  for (const state of [{}, {local:false,runtime:parked.runtime}, {...parked,jobs:[{status:'queued'}]},
    {...parked,background_tasks:[{state:'running'}]},
    ...[{state:'ready'},{active_leases:1},{blocked_reason:'unknown'},{park_skip_reason:'upload'}]
      .map(change=>({local:true,runtime:{...parked.runtime,...change}}))]) {
    assert.equal(safeToClose(state),false);
  }
  let opens=0,closes=0;
  const b=browserSession(()=>({id:++opens,tool:async()=>parked,close:async()=>{closes++;}}));
  assert.equal(b.state,'cold');
  assert.equal((await b.acquire()).id,1);
  await b.retire();
  assert.equal(closes,0);
  b.release({ok:true});
  await b.retire();
  assert.equal(closes,1);
  assert.equal(b.state,'cold');
  assert.equal((await b.acquire()).id,2);
  b.release({code:'outcome_unknown'});
  await b.retire();
  assert.equal(b.state,'verification_needed');
  assert.equal(closes,1);
  b.stop();
});

test('An idle check cannot close a browser handed to a newer request',async()=>{
  let done,closes=0;
  const b=browserSession(()=>({tool:()=>new Promise(resolve=>{done=resolve;}),close:async()=>{closes++;}}));
  const owner=await b.acquire();
  b.release({ok:true});
  const checking=b.retire();
  assert.equal(await b.acquire(),owner);
  done(parked);
  await checking;
  assert.equal(closes,0);
  b.stop();
});

test('A new request waits for the old Chrome profile lock to be released',async()=>{
  let finish,opens=0;
  const b=browserSession(()=>({id:++opens,tool:async()=>parked,close:()=>new Promise(resolve=>{finish=resolve;})}));
  await b.acquire(); b.release({ok:true});
  const closing=b.retire();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(b.state,'closing');
  const next=b.acquire();
  assert.equal(opens,1);
  finish();
  await closing;
  assert.equal((await next).id,2);
  b.stop();finish();
});
