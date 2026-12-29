// Isolated session evidence and owner-only notification tests. Never call QQ or Google.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {once} from 'node:events';
import {mockFlowSocket} from './flow-test-fixture.mjs';
import {createLoginMonitor,sessionEvidence} from '../deploy/flow/login-monitor.mjs';
import {runImage} from '../deploy/flow/bridge.mjs';
import {createFlowOwnerAlert, readSession, renewalText} from '../src/flow-owner-alert.js';

const active = {signed_in:true,page_ready:true,url:'https://flow.google.com/project/testing'};
const signIn = {signed_in:false,page_ready:true,url:'https://accounts.google.com/v3/signin/identifier?continue=private'};
const about = {...signIn,url:'https://flow.google.com/about',frontend:{ok:true}};
const missing = {signed_in:false,page_ready:false,in_project:false};
const expired = {state:'expired',lastActiveAt:0};
const confirmed = {state:'active',lastActiveAt:1000};
const makeDir = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'flow-notice-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return root;
};
function fakeMonitor(sequence) {
  let time = 1000;
  const calls = [];
  const browser = {
    acquire:async()=>({tool: async(name,args)=>{
      calls.push([name,args]);
      const entry = sequence.shift();
      if (entry instanceof Error) throw entry;
      return name === 'flow_status' ? {flow:entry} : entry;
    }}),
    release:()=>calls.push(['release']),
  };
  const login = createLoginMonitor(browser,{now:()=>time,wait:async()=>{}});
  return {login,calls,advance:ms=>{time+=ms;}};
}

test('A parked page, general Google error, quota, unusual activity and network errors are not login evidence',()=>{
  for (const item of [null, {}, {signed_in:false}, {...missing,error:'parked'},
    {...signIn,error:'network'}, {...signIn,url:'https://accounts.google.com.invalid/signin'},
    {...signIn,url:'https://accounts.google.com/signin/rejected'}, {...signIn,url:'http://accounts.google.com/signin'},
    {...signIn,url:'https://flow.google.com/unsupported-country'}, {...about,frontend:{ok:false}},
    {...active,signed_in:false}, {...active,signed_in:false,error:'HTTP 429'}, {...active,error:'account_flagged'},
  ]) assert.equal(sessionEvidence(item),'unknown');
});

test('Confirm an expired session twice, share concurrent probes and never generate, upload or change a session',async()=>{
  const {login,calls,advance} = fakeMonitor([about,signIn,active]);
  const got = await Promise.all([login.check(),login.check()]);
  assert.deepEqual(got,[expired,expired]);
  assert.deepEqual(calls,[['flow_status',{}],['flow_status',{}],['release']]);
  assert.equal(login.loginRequired,true);
  advance(119*60_000);
  assert.deepEqual(await login.check(),expired);
  assert.equal(calls.length,3);
  advance(60_000);
  assert.equal((await login.check()).state,'active');
  assert.equal(login.loginRequired,false);
});

test('Do not alert during SSO, startup, transient failures or an ambiguous browser profile',async()=>{
  const a = fakeMonitor([about,active]);
  assert.deepEqual(await a.login.check(),confirmed);
  for (const entries of [[about,new Error('timeout')],[new Error('not signed in')],[about,missing],
    [missing,{ok:true,signedIn:false,pageReady:false,windowVisible:true,cookiesSaved:false}],
    [missing,{ok:true,signedIn:false,pageReady:false,cookiesSaved:true}],
  ]) {
    const m=fakeMonitor(entries);
    assert.equal((await m.login.check()).state,'unknown');
    assert.equal(m.login.loginRequired,false);
    assert.equal(m.calls.at(-1)[0],'release');
  }
  const b=fakeMonitor([missing,{ok:true,signedIn:false,pageReady:false,windowVisible:false,cookiesSaved:false,url:''}]);
  assert.deepEqual(await b.login.check(),expired);
  assert.deepEqual(b.calls[1],['flow_login',{action:'status'}]);
});

test('A stale workspace does not trigger a DM but shortens the next idle check',async()=>{
  const {login,calls,advance}=fakeMonitor([active]);
  login.observe(active);
  login.observe({...active,signed_in:false});
  assert.equal(login.loginRequired,false);
  advance(179_000); await login.check(); assert.equal(calls.length,0);
  advance(1000); await login.check(); assert.equal(calls.length,2);
});

test('Normal image preflight postpones the idle check. A later sign-out is confirmed without delaying fallback',async t=>{
  const {login,calls,advance}=fakeMonitor([about,signIn]);
  login.observe(active);
  advance(50_000);
  assert.deepEqual(await login.check(),confirmed);
  const root=await makeDir(t);
  const events=[];
  const result=await runImage({project:'testing',root,tool:async name=>{
    events.push(name);
    return {flow:signIn};
  },sessionState:login.observe},{prompt:'a hill',aspect:'1:1'});
  assert.equal(result.code,'flow_unavailable');
  assert.deepEqual(events,['flow_status']);
  assert.equal(calls.length,0);
  assert.deepEqual(await login.check(),{state:'expired',lastActiveAt:1000});
  login.observe(active);
  assert.equal((await login.check()).state,'active');
});

test('Only allow a local SSH alias and a fixed loopback tunnel in owner messages',()=>{
  for (const invalid of [null,'','-oControlMaster','name;echo','a b','host\ncmd','[CQ:at,qq=all]','${host}']) {
    assert.equal(renewalText(invalid),'');
  }
  assert.equal(renewalText('vm-demo').split('\n').at(-1),
    'ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:16087:127.0.0.1:16087 vm-demo "sudo -n /opt/hakimi-flow/login.sh --renew"');
});

function harness(stateDir) {
  const sends=[], logs=[];
  let current = expired, time = 1000, owner='10101', enabled=true, err;
  const bot = {isConnected:true,call:async(...args)=>{sends.push(args); if(err)throw err; return {message_id:1};}};
  const make = (overrides={})=>createFlowOwnerAlert({
    host:'vm-demo',stateDir,getOwner:()=>owner,enabled:()=>enabled,bot,log:s=>logs.push(s),
    check:async()=>current,now:()=>time,...overrides,
  });
  return {make,sends,logs,bot,advance:ms=>{time+=ms;},status:s=>{current=s;},
    owner:id=>{owner=id;},enable:x=>{enabled=x;},error:e=>{err=e;}};
}

test('One private DM per incident, even after restart. Ignore all remote text, host and recipient fields',async t=>{
  const h=harness(await makeDir(t));
  h.status({...expired,recipient:20202,host:'evil',url:signIn.url,message:'private data'});
  const n=h.make();
  await Promise.all([n.tick(),n.tick(),n.tick()]);
  await h.make().tick();
  assert.deepEqual(h.sends,[['send_private_msg',{user_id:10101,auto_escape:true,message:renewalText('vm-demo')},{timeoutMs:15000}]]);
  assert.doesNotMatch(h.logs.join(' '),/10101|private|evil/);
  h.status(confirmed); await n.tick();
  h.status(expired); await n.tick();
  assert.equal(h.sends.length,2);
  h.advance(3000);
  h.status({...expired,lastActiveAt:2000}); await n.tick();
  assert.equal(h.sends.length,3);
});

test('No DM without an owner, active Flow config, connected QQ and a confirmed expiry',async t=>{
  const h=harness(await makeDir(t));
  assert.equal(h.make({host:''}),null);
  const n=h.make();
  h.bot.isConnected=false; await n.tick(); h.bot.isConnected=true;
  h.enable(false); await n.tick(); h.enable(true);
  for (const id of ['','1.2e5','-1','12345,56789',null,0]) { h.owner(id); await n.tick(); }
  h.owner(10101);
  for(const value of [null,confirmed,{state:'unknown'},{paused:true}]){h.status(value);await n.tick();}
  const late=h.make({check:async()=>{h.enable(false);return expired;}});
  await late.tick();
  assert.equal(h.sends.length,0);
  h.enable(true); h.status(expired); await n.tick();
  assert.equal(h.sends.length,1);
});

test('Definite failures back off and retry, while unknown delivery is not repeated',async t=>{
  const h=harness(await makeDir(t));
  const n=h.make();
  h.error(Object.assign(Error('private data'),{_notSentOverWs:true}));
  await n.tick(); h.advance(59_000); await h.make().tick();
  assert.equal(h.sends.length,1);
  h.error(null); h.advance(1_000); await n.tick();
  assert.equal(h.sends.length,2);
  h.status(confirmed); await n.tick(); h.status(expired);
  h.error(Error('unknown delivery')); await n.tick(); h.advance(10_000_000); await h.make().tick();
  assert.equal(h.sends.length,3);
  assert.doesNotMatch(h.logs.join(' '),/private data|unknown delivery/);
});

test('The monitor only accepts bounded, typed local replies without forwarding any secrets',async t=>{
  const dir=await makeDir(t), socket=mockFlowSocket(dir);
  let code=200, body={ok:true,...expired,raw:'sensitive',recipient:12345};
  const server=http.createServer((req,res)=>{
    assert.equal(req.method,'POST');
    assert.equal(req.url,'/session/check');
    assert.equal(req.headers['content-length'],'0');
    res.writeHead(code);
    res.end(JSON.stringify(body));
  });
  server.listen(socket); await once(server,'listening');
  t.after(()=>server.close());
  assert.deepEqual(await readSession(socket),expired);
  code=409; assert.equal(await readSession(socket),null);
  code=200;
  for(const obj of [{}, {state:'expired',ok:false}, {ok:true,state:'expired',lastActiveAt:Date.now()+100000},
    {ok:true,...expired,raw:'x'.repeat(1500)}, {ok:true,...expired,state:'unknown'}]) {
    body=obj; assert.equal(await readSession(socket),null);
  }
  assert.equal(await readSession('https://example.invalid'),null);
  assert.equal(await readSession(socket+'.missing'),null);
});
