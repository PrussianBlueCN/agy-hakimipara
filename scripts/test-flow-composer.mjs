import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { choose } from '../deploy/flow/image-settings.mjs';

// Exercise exactly the serialized function evaluated in the dedicated tab. No
// external scripts, real project, browser, prompts or credentials are involved.
function page({mode='direct',draft='',alert='',chipMode='',missing=false,change=false,
  wrong=false,vanish=false,demand=false,late=false,loading=0}={}) {
  let panel=false,menu=false,picker=false,kind='video',count='x4',res='1K',model='Nano Banana 2.1';
  const trace=[];
  const location={origin:'https://flow.google.com',pathname:'/project/sample'};
  const el=(text='',extra={})=>({textContent:text,innerText:text,getClientRects:()=>[0],
    getAttribute:()=>null,querySelectorAll:()=>[],...extra});
  const input=el(draft,{
    closest:()=>mode==='classic'?null:input,
    focus(){document.activeElement=input;},
  });
  const command=el('/image',{
    querySelectorAll:()=>[el('/image')],
    click(){trace.push('pick-image');chipMode=wrong?'video':'image';input.textContent='';menu=false;},
  });
  const video=el('/video',{querySelectorAll:()=>[el('/video')],click(){trace.push('unexpected-video');}});
  const trigger=el('',{click(){trace.push('settings');panel=!panel;if(late&&!panel)alert='Verify it’s you';}});
  const toggle=el('',{click(){trace.push('manual');mode='classic';}});
  const box=el('',{querySelectorAll:selector=>{
    if(selector.includes('contenteditable')) return [input];
    if(selector.includes('direct-command-chip') && chipMode) return [el('',{querySelectorAll:()=>[el(chipMode)]})];
    if(selector.includes('agent-mode-switch') && mode==='switch') return [toggle];
    return [];
  }});
  const radio=(value,current,apply)=>el(value,{
    getAttribute:k=>k==='aria-checked' && value===current?'true':null,
    click(){trace.push(value);apply();},
  });
  const settings=el('',{querySelectorAll:selector=>{
    if (selector.includes('Select model family')) return [el(model,{click(){picker=true;}})];
    if (!selector.includes('radio')) return [];
    return [
      ...(mode==='classic'?[radio('image',kind,()=>{kind='image';})]:[]),
      radio('x1',count,()=>{count='x1';if(vanish)chipMode='';if(change)location.pathname='/project/moved';
        if(demand)alert='Please verify your identity';}),
      radio('2K',res,()=>{res='2K';}),
    ];
  }});
  const document={
    querySelectorAll(selector) {
      if(selector.includes('role="alert"'))return alert?[el(alert)]:[];
      if(selector==='flow-prompt-box')return loading-->0?[]:[box];
      if(selector.includes('is-agent-centric'))return mode==='direct'?[box]:[];
      if(selector.includes('direct-command-menu'))return !menu?[]:missing?[video]:[video,command];
      if(selector.includes('Settings trigger'))return mode==='classic'||chipMode==='image'?[trigger]:[];
      if(selector.includes('settings-content-overlay'))return panel?[settings]:[];
      if(selector.includes('model-picker-panel')&&picker)return [el('Nano Banana 3',{click(){model='Nano Banana 3';picker=false;}})];
      return [];
    },
    execCommand(name,unused,text) {
      trace.push(name);
      if(name==='insertText'){assert.equal(text,'/');input.textContent='/';menu=true;}
      if(name==='undo')input.textContent='';
    },
  };
  const run=vm.runInNewContext('('+choose.toString()+')',{location,document,setTimeout:fn=>fn()});
  return {run:(model='Nano Banana 2.1',size='1K')=>run('sample',model,size),trace,input,
    state:()=>({mode,model,res,count,chipMode,kind,panel})};
}

test('Agent-first mode selects /image and x1 once, including a delayed prompt box',async()=>{
  const p=page({loading:36});
  assert.equal(await p.run(),true);
  assert.deepEqual(p.trace,['insertText','pick-image','settings','x1','settings']);
  assert.equal(p.state().panel,false);
  assert.equal(p.state().chipMode,'image');
  const ready=page({chipMode:'image'});
  assert.equal(await ready.run(),true);
  assert.deepEqual(ready.trace,['settings','x1','settings']);
});

test('The classic prompt and its Agent toggle both retain model, 2K and x1 checks',async()=>{
  for(const mode of ['classic','switch','direct']) {
    const p=page({mode});
    assert.equal(await p.run('Nano Banana 3','2K'),true);
    assert.equal(p.state().model,'Nano Banana 3');
    assert.equal(p.state().res,'2K');
    assert.equal(p.state().count,'x1');
    assert.equal(p.state().panel,false);
    if(mode!=='direct')assert.equal(p.state().kind,'image');
  }
});

test('Do not change a draft, another direct command, an account notice or a verification dialog',async()=>{
  for(const [opts,expected] of [
    [{draft:'unrelated draft'},false],[{chipMode:'video'},false],
    [{alert:'We noticed some unusual activity'},'account_flagged'],
    [{alert:'Verify you are human'},'verification_required'],
  ]) {
    const p=page(opts);
    assert.equal(await p.run(),expected);
    assert.deepEqual(p.trace,[]);
    assert.equal(p.input.textContent,opts.draft||'');
  }
});

test('Missing option, wrong chip, lost chip, project navigation or late verification never authorize submission',async()=>{
  const p=page({missing:true});
  assert.equal(await p.run(),false);
  assert.equal(p.input.textContent,'');
  assert.deepEqual(p.trace,['insertText','undo']);
  for(const opts of [{wrong:true},{vanish:true},{change:true}]) assert.equal(await page(opts).run(),false);
  assert.equal(await page({demand:true}).run(),'verification_required');
  assert.equal(await page({late:true}).run(),'verification_required');
});
