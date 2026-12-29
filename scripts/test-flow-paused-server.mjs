// Real clients and a private local pipe. Fake Flow operations, no Chrome or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { mockFlowSocket } from './flow-test-fixture.mjs';
import { createFlowServer } from '../deploy/flow/bridge.mjs';
import { generateFlowFirst } from '../src/studio-image.js';

const project='unit-test-only';
const connected={signed_in:true,page_ready:true,in_project:true,frontend:{ok:true},project_id:project};

async function fixture(t,handle) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'review-'));
  const socketPath=mockFlowSocket(root);
  const calls=[];
  const open=()=>{
    calls.push('open');
    return {close(){},async tool(name,args) {
      calls.push(name);
      if (handle) {
        const result=await handle(name,args);
        if (result) return result;
      }
      if (name==='flow_status') return {flow:connected};
      if (name==='flow_generate') return {id:'mock1234',status:'queued'};
      throw new Error('Unexpected provider operation');
    }};
  };
  let server;
  async function close() {
    if (!server) return;
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    server=undefined;
  }
  async function start() {
    await close();
    server=createFlowServer({project,root,open,prepare:async()=>true});
    server.listen(socketPath);
    await once(server,'listening');
  }
  t.after(async()=>{await close(); await fs.rm(root,{recursive:true,force:true});});
  await start();
  const request=async route=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:route,method:route==='/health'?'GET':'POST',
      headers:{'content-length':0},agent:false},async res=>{
      let body='';
      for await (const chunk of res) body+=chunk;
      resolve({status:res.statusCode,...JSON.parse(body)});
    });
    req.on('error',reject);
    req.end();
  });
  const draw=()=>generateFlowFirst({
    prompt:'unit test',outputDir:root,socketPath,model:'nb2.1',resolution:'1K',fallback:true,
  },undefined,undefined,async()=>{calls.push('fallback');throw new Error('Unexpected Codex call');});
  return {calls,start,request,draw};
}

for (const [label,code,diagnostic] of [
  ['alert','account_flagged','generation_refused: We noticed some unusual activity. Please try again later.'],
  ['RPC refusal','account_flagged',"request_refused: Flow refused the generation request (rpc_status 7). Answer: )]}' "+
    JSON.stringify([['wrb.fr','sample',null,null,null,[7,['PUBLIC_ERROR_UNUSUAL_ACTIVITY']]]])+'. Do not submit the same request again.'],
  ['interactive check','verification_required','recaptcha_blocked: Open Flow in Chrome and check the page.'],
]) {
  test('The first '+label+' stops later images and account probes even after a restart',async t=>{
    const f=await fixture(t,name=>name==='flow_wait' && {
      jobs:[{id:'mock1234',status:'failed',error:diagnostic}],
    });
    await assert.rejects(f.draw(),e=>e.code===code && !e.retryable && !e.message.includes('本次未提交'));
    const expected=['open','flow_status','flow_status','flow_generate','flow_wait'];
    assert.deepEqual(f.calls,expected);
    for (const restart of [false,true]) {
      if (restart) await f.start();
      const health=await f.request('/health');
      assert.equal(health.paused,true);
      assert.equal(health.loginRequired,false);
      assert.deepEqual(await f.request('/session/check'),{status:409,ok:false,code,reason:'review_pending'});
      await assert.rejects(f.draw(),e=>e.code===code && !e.retryable && e.message.includes('本次未提交'));
      assert.deepEqual(f.calls,expected);
    }
  });
}

test('A simultaneous login probe reporting a challenge cannot hand the browser to an image request',async t=>{
  let ready,release;
  const waiting=new Promise(r=>{ready=r;});
  const finish=new Promise(r=>{release=r;});
  const f=await fixture(t,async name=>{
    if (name==='flow_status') {
      ready();
      await finish;
      return {flow:{error:{code:'verification_required'}}};
    }
  });
  const check=f.request('/session/check');
  await waiting;
  const draw=assert.rejects(f.draw(),e=>e.code==='verification_required' && e.message.includes('本次未提交'));
  try {
    for (let i=0;i<12;i++) {
      if ((await f.request('/health')).busy) break;
    }
  } finally { release(); }
  await draw;
  assert.equal((await check).code,'verification_required');
  await f.start();
  assert.equal((await f.request('/health')).paused,true);
  assert.deepEqual(f.calls,['open','flow_status']);
});

test('A generic loading problem is not a verified account restriction or permission to retry',async t=>{
  const f=await fixture(t,name=>name==='flow_wait' && {
    jobs:[{id:'mock1234',status:'failed',error:'Unable to load recaptcha.js'}],
  });
  await assert.rejects(f.draw(),{code:'outcome_unknown',retryable:false});
  assert.equal((await f.request('/health')).paused,false);
  assert.deepEqual(f.calls,['open','flow_status','flow_status','flow_generate','flow_wait']);
});
