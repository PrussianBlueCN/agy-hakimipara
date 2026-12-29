// Offline QQ to studio integration. The socket is private and the sender is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import { image, mockFlowSocket } from './flow-test-fixture.mjs';
import { flowPreset, requestChoices, requestText, qqFlowOptions } from '../src/flow-options.js';
import { generateFlowFirst } from '../src/studio-image.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';

test('Ordinary chat defaults to 2.1, the agent can choose, and the original request wins', () => {
  const normal = {model:'nb2.1',resolution:'1K',shape:'1:1 square',fallback:true};
  assert.deepEqual(qqFlowOptions({}),normal);
  assert.deepEqual(qqFlowOptions({model:'auto',resolution:'auto'}),normal);
  assert.deepEqual(qqFlowOptions({model:'nb2-lite'}),{...normal,model:'nb2-lite'});
  assert.deepEqual(qqFlowOptions({resolution:'2K'}),{...normal,model:'nb3',resolution:'2K'});
  const bot = {model:'nb3',resolution:'2K',aspect:'16:9',fallback:true};
  assert.deepEqual(qqFlowOptions(bot,'做张 3:4 插画'),{...normal,model:'nb3',resolution:'2K',shape:'3:4 portrait'});
  assert.deepEqual(qqFlowOptions(bot,'用 2.1 画一张 4：3 的帆船'), {...normal,shape:'4:3 landscape',fallback:false});
  assert.deepEqual(qqFlowOptions({model:'nb2.1',resolution:'1K'},'用ＮＢ３ ２Ｋ画猫，不换模型'),
    {...normal,model:'nb3',resolution:'2K',fallback:false});
  assert.deepEqual(qqFlowOptions({},'用 2k 出图，允许回退'),{...normal,model:'nb3',resolution:'2K'});
  assert.deepEqual(qqFlowOptions({shape:'portrait'},'用 Nano Banana 2 Lite 画一张草稿'),{...normal,model:'nb2-lite',shape:'9:16 vertical',fallback:false});
  assert.equal(qqFlowOptions({fallback:true},'不要兜底').fallback,false);
  assert.deepEqual(requestChoices('海报上写“NB3 2K”，其他自由发挥'),{});
  assert.equal(requestChoices('不要 NB3，用 2.1 画').model,'nb2.1');
  assert.equal(requestChoices('请用 NB3 1K，原比例 3:4').resolution,'1K');
  assert.equal(requestChoices('不需要 2K，来一张 1K').resolution,'1K');
  assert.equal(sniffWakePromptIntents({contextQuery:'用 NB3 2K 来一张'}).needsImageGen,true);
});

test('Only bound non-self messages can override a call. Reject unavailable combinations up front', () => {
  const messages = [{messageId:'9',plain:'NB3 2K'}, {messageId:10,plain:'用 nb2-lite'}, {messageId:11,isSelf:true,plain:'2K'}];
  assert.equal(requestText({requestMessageId:9,replyToMessageId:10},messages),'NB3 2K');
  assert.equal(requestText({replyToMessageId:'10'},messages),'用 nb2-lite');
  for (const body of [{}, {requestMessageId:12}, {requestMessageId:11}, {referenceMessageIds:['9']}]) {
    assert.equal(requestText(body,messages),'');
  }
  for (const input of [{model:'veo'}, {resolution:'8K'}, {resolution:'2K',model:'nb2-lite'}, {model:null}]) {
    assert.throws(()=>flowPreset(input),{code:'invalid_image_options',retryable:false});
  }
  for (const input of [{fallback:'off'}, {aspect:'2:3'}, {shape:'5:4 portrait'}]) {
    assert.throws(()=>qqFlowOptions(input),{code:'invalid_image_options'});
  }
  assert.throws(()=>qqFlowOptions({},'用NB2.1 原生2K画一只猫'),/2K/);
  assert.throws(()=>qqFlowOptions({},'用 NB3 生成 4K 图'),/分辨率/);
});

test('Image references, quotes and recalled messages cannot override this request',()=>{
  const list=[
    {messageId:1,plain:'用 NB3 2K 画猫'},
    {messageId:2,plain:'',text:'引用 NB3 2K'},
    {messageId:3,plain:'不要兜底',recalled:true},
    {messageId:4,plain:'现在画水彩',text:'引用 NB3 2K',tail:'用 2.1 画'},
  ];
  assert.equal(requestText({replyToMessageId:'1',referenceMessageIds:[1]},list),'');
  for (const requestMessageId of [2,3]) assert.equal(requestText({requestMessageId},list),'');
  assert.deepEqual(requestChoices(requestText({requestMessageId:4},list)),{model:'nb2.1'});
  assert.deepEqual(requestChoices('不用 2.1 画，模型你选'),{});
  assert.equal(requestChoices('之前是 NB3，现在用 2.1 画').model,'nb2.1');
  assert.equal(requestChoices('2.1，画只小猫').model,'nb2.1');
  assert.deepEqual(requestChoices('3:4 构图，天空占三分之二'),{aspect:'3:4'});
});

test('An explicit model blocks fallback by default. An allowed Flow fallback calls Codex once, skipping AGY',async()=>{
  const calls=[];
  const fail=async()=>{calls.push('flow');throw Object.assign(new Error('before submit'),{code:'flow_unavailable'});};
  const agy=async()=>{calls.push('agy');throw Object.assign(new Error('unavailable'),{code:'agy_unavailable'});};
  const codex=async()=>{calls.push('codex');return {ok:true};};
  await assert.rejects(generateFlowFirst(qqFlowOptions({},'请用 NB3 2K'),fail,agy,codex),{code:'flow_unavailable'});
  assert.deepEqual(calls.splice(0),['flow']);
  const res=await generateFlowFirst(qqFlowOptions({}),fail,agy,codex);
  assert.equal(res.fallbackUsed,true);
  assert.equal(res.imageProvider,'codex');
  assert.deepEqual(calls.splice(0),['flow','codex']);
  const explicit=await generateFlowFirst(qqFlowOptions({},'请用 NB3 2K，允许兜底'),fail,agy,codex);
  assert.equal(explicit.imageProvider,'codex');
  assert.deepEqual(calls.splice(0),['flow','codex']);
});

test('QQ route binds the source, checks permissions before generation and forwards only allowed drawing fields',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'nb-qq-'));
  const socket=mockFlowSocket(root);
  const calls=[], sent=[];
  let response={ok:true,image,model:'nb3',resolution:'2K',width:2336,height:1752};
  const server=http.createServer(async(req,res)=>{
    const chunks=[];
    for await (const b of req) chunks.push(b);
    calls.push([req.url, JSON.parse(Buffer.concat(chunks))]);
    res.end(JSON.stringify(response));
  });
  const prior=process.env.HAKIMI_FLOW_SOCKET;
  process.env.HAKIMI_FLOW_SOCKET=socket;
  t.after(async()=>{
    if(prior===undefined)delete process.env.HAKIMI_FLOW_SOCKET;
    else process.env.HAKIMI_FLOW_SOCKET=prior;
    server.closeAllConnections();
    await new Promise(r=>server.close(r));
    await fs.rm(root,{force:true,recursive:true});
  });
  server.listen(socket);
  await once(server,'listening');
  const key='qq:private:17001';
  let sourceId='45';
  const ctx={ ROOT:root, cfg:{}, currentMode:'reserved2', agentTokenOk:(k,v)=>k===key&&v==='session',
    v2SessionAllowed:()=>true, v2ToolEnabled:()=>true, modeAllowed:()=>true, shouldBlockSilentReply:()=>false,
    refImageStore:{getStudioConfig:()=>({provider:'flow'})},
    getSocialV2State:()=>({recentMessages:[{messageId:sourceId,plain:'用 NB3 2K 画一张 4:3 小船，不要换模型'},{messageId:'46',plain:'用 NB2 Lite 来张猫'}]}),
    sendGeneratedImageV2: async(k,file)=>{ assert.equal(k,key); sent.push(file); assert.equal(await fs.readFile(file,'base64'),image); return {messageId:'out'}; },
    log:()=>{}, appendActivity:()=>{} };
  const route=createSocialV2MediaRoutes(ctx);
  async function call(fields,token='session'){
    let result;
    await route({method:'POST',headers:{'x-agent-token':token}}, {}, new URL('http://localhost/api/socialV2/codex-generate-image'), {
      readBody:async()=>({key,prompt:'boat',disableAutoRef:true,...fields}),
      sendJson:(json,status=200)=>{ result={...json,status}; },
    });
    return result;
  }
  assert.equal((await call({},'wrong')).status,403);
  assert.equal((await call({model:'nb2-lite',resolution:'2K'})).code,'invalid_image_options');
  assert.equal(calls.length,0);
  const first=await call({requestMessageId:'45',model:'nb2.1',resolution:'1K',aspect:'9:16',fallback:true,mode:'video',count:4});
  assert.equal(first.ok,true);
  assert.deepEqual([first.provider,first.model,first.resolution,first.width,first.height,first.fallbackUsed],['flow','nb3','2K',2336,1752,false]);
  assert.deepEqual(calls[0],['/image/v2',{prompt:'boat',model:'nb3',resolution:'2K',aspect:'4:3',references:[]}]);
  assert.equal(sent.length,1);
  const duplicate=await call({requestMessageId:'45',prompt:'different description'});
  assert.equal(duplicate.code,'duplicate_image_request');
  assert.equal(duplicate.requestStatus,'delivered');
  assert.deepEqual([calls.length,sent.length],[1,1]);
  await assert.rejects(fs.stat(sent[0]),{code:'ENOENT'});
  response={...response,model:'nb2.1',resolution:'1K',width:1024,height:1024};
  const next=await call({});
  assert.equal(next.model,'nb2.1');
  assert.equal(calls[1][1].aspect,'1:1');
  assert.equal(sent.length,2);
  // Each independent provider failure needs a fresh, server-observed request.
  let nextId=47;
  for(const code of ['size_mismatch','account_flagged','moderation_blocked','outcome_unknown']){
    response={ok:false,code};
    sourceId=String(nextId++);
    const failed=await call({requestMessageId:sourceId});
    assert.equal(failed.code,code);
    assert.equal(failed.retryable,false);
  }
  response={ok:true,image,model:'nb2.1',resolution:'1K',width:1376,height:768};
  sourceId=String(nextId);
  assert.equal((await call({requestMessageId:sourceId})).code,'outcome_unknown');
  assert.equal(sent.length,2);
});
