// Only image requests over a permission-restricted Unix socket. No raw MCP pass-through.
import http from 'node:http';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { connect, home, imageReady } from './mcp.mjs';

import { imagePreset, prepareImage } from './image-settings.mjs';
import { createLoginMonitor } from './login-monitor.mjs';
import { browserSession } from './browser-session.mjs';
import { dimensions, matchesSize } from './dimensions.mjs';

const MB = 1024 * 1024;
const defaultModel = imagePreset().name;
const aspects = ['1:1','16:9','9:16','4:3','3:4'];
const fail = code => ({ok:false,code});
const unknown = () => fail('outcome_unknown');
const unavailable = () => fail('flow_unavailable');
function format(bytes) {
  if (bytes.length < 24) return;
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'jpg';
  if (bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') return 'webp';
}

export function classification(error, submitted) {
  const s = String(error || '');
  if (/account_flagged|unusual activity|captcha|异常活动/i.test(s)) return 'account_flagged';
  if (/moderation_blocked|safety filter|violat.{0,25}polic|policy violation|content policy|prohibited content|安全审核|违反.*政策/i.test(s)) return 'moderation_blocked';
  if (/generation_refused/i.test(s)) return 'generation_refused';
  // These two diagnostics are emitted before the button click in generation.rs v2.22.
  if (!submitted || /^(setting_not_applied|model_not_found|model_ambiguous|direct_command_not_active)(:|\s|$)/i.test(s) ||
      /^Failed to (?:configure Flow generation UI|find an enabled Create or Generate button in the Flow UI):/i.test(s) ||
      /^request_refused:[^\n]*\((?:http 429|api_error (?:429|RESOURCE_EXHAUSTED)|rpc_status 8)\)/i.test(s)) return 'flow_unavailable';
  return 'outcome_unknown';
}

async function references(items, dir) {
  if (!Array.isArray(items) || items.length > 3) throw Error('invalid_refs');
  const frames = [], notes = [];
  let total = 0;
  for (const item of items) {
    const bytes = Buffer.from(item.data,'base64');
    total += bytes.length;
    const ext = format(bytes);
    if (!ext || bytes.length > 10*MB || total > 20*MB || bytes.toString('base64') !== item.data) throw Error('invalid_refs');
    const file = path.join(dir,'reference-' + (frames.length+1) + '.' + ext);
    await fs.writeFile(file,bytes,{flag:'wx',mode:0o600});
    frames.push(file);
    const note = [item.label,item.note].filter(Boolean).join(' ').slice(0,310);
    if (note) notes.push('参考图 ' + frames.length + '：' + note);
  }
  return { frames, notes };
}

async function readImage(root,file) {
  const downloads = path.join(root,'downloads');
  if (typeof file !== 'string' || !path.isAbsolute(file)) return;
  const real = await fs.realpath(file);
  if (real !== file || !real.startsWith(downloads+path.sep)) return;
  const stat = await fs.lstat(real);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20*MB) return;
  const bytes = await fs.readFile(real);
  if (!format(bytes)) return;
  return {bytes,real};
}

async function finishImage(root,file,preset,aspect,id) {
  const data = await readImage(root, file);
  if (!data) return unknown();
  const {bytes,real} = data;
  const size = dimensions(bytes);
  if (!size) return unknown();
  if (!matchesSize(size, preset.resolution, aspect)) {
    console.warn('Flow size mismatch', id, preset.name, preset.resolution, size.width, size.height);
    // Keep this original in downloads for manual recovery. Never regenerate it.
    return fail('size_mismatch');
  }
  // The bridge has a dedicated profile. Keep the Flow asset, not a second full-size local copy.
  await fs.unlink(real).catch(()=>{});
  console.log('Flow image downloaded', id, preset.name, preset.resolution, size.width + 'x' + size.height);
  return {ok:true, image:bytes.toString('base64'), model:preset.model, resolution:preset.resolution, ...size};
}

export async function runImage({tool,root=home,project,connected=()=>true,prepare=prepareImage,sessionState}, input) {
  const start = Date.now();
  let submitted = false, dir;
  const preset = imagePreset(input?.model, input?.resolution);
  if (!preset) return fail('invalid_preset');
  const model = preset.name;
  if (!project || !aspects.includes(input?.aspect) || typeof input.prompt !== 'string' ||
      !input.prompt.trim() || input.prompt.length > 3000) return fail('invalid_request');
  try {
    dir = await fs.mkdtemp(path.join(root,'refs-'));
    let refs;
    try { refs = await references(input.references || [],dir); } catch { return fail('invalid_refs'); }
    const status = await tool('flow_status',{},24000);
    sessionState?.(status.flow);
    if (!status.flow?.signed_in || !status.flow.page_ready) {
      console.warn('Flow session unavailable');
      return unavailable();
    }
    if (status.jobs?.some(job=>['running','queued'].includes(job.status))) return unavailable();
    if (status.flow.project_id !== project || !status.flow.in_project) {
      const opened = await tool('flow_projects',{action:'open',id:project},23000);
      if (!opened.opened || opened.project_id !== project) {
        console.warn('Flow could not open the dedicated project');
        return unavailable();
      }
    }
    const probe = await tool('flow_status',{probe:true},10000);
    const current = probe.flow;
    sessionState?.(current);
    if (!current?.in_project || current.project_id!==project || !current.signed_in ||
        !imageReady(current, refs.frames.length > 0) || !connected() || Date.now()-start > 50000) {
      console.warn('Flow project preflight failed');
      return unavailable();
    }

    if (!await prepare(probe, project, preset)) {
      console.warn('Flow settings not confirmed', model, preset.resolution);
      return fail('settings_unavailable');
    }
    if (!connected() || Date.now()-start > 55000) return unavailable();
    // Never issue a second generation after an ambiguous result or transport error.
    submitted = true;
    let job = await tool('flow_generate',{
      prompt:[input.prompt.trim(),...refs.notes].join('\n'),mode:'image',model,
      aspect:input.aspect,count:1,frames:refs.frames,download:true,
    },20000);
    const id=job?.id;
    if (typeof id!=='string' || id.length!==8) return unknown();
    console.log('Flow image queued', id);
    while (['queued','running'].includes(job.status)) {
      const left=110000-(Date.now()-start);
      if (left<1500) return unknown();
      const w=await tool('flow_wait',{id,timeout:Math.min(18,Math.floor(left/1000))},Math.min(left,22000));
      job=w.jobs?.find(x=>x.id===id);
      if (!job) return unknown();
      if (['running','queued'].includes(job.status)) await sleep(350);
    }
    if (job.status!=='done') return fail(classification(job.error,true));
    if (job.mode!=='image' || job.created?.length!==1 || (job.model && job.model!==model)) return unknown();
    let file=job.files?.length===1 ? job.files[0] : null;
    if (!file && !job.files?.length && Date.now()-start<94000) {
      const retry=await tool('flow_download',{match:job.created[0]},17000);
      file=retry.file;
    }
    return await finishImage(root,file,preset,input.aspect,id);
  } catch (err) {
    return fail(classification(err.message,submitted));
  } finally {
    if (dir) await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
  }
}

async function serve() {
  const project=(await fs.readFile(path.join(home,'hakimi-project'),'utf8')).trim();
  if (!/^[\w-]{4,100}$/.test(project)) throw Error('Invalid dedicated project');
  let busy=false, paused=false;
  const browser = browserSession(connect);
  const login = createLoginMonitor(browser);
  const server=http.createServer(async(req,res)=>{
    const reply = body => {
      if (res.destroyed) return;
      res.writeHead(body.ok ? 200 : 409,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if(req.url==='/health' && req.method==='GET') return reply({
      ok:true,busy:busy || !!login.pending,paused,model:defaultModel,version:2,
      browser:browser.state,loginRequired:login.loginRequired,
    });
    if(req.method!=='POST' || !['/image','/image/v2','/session/check'].includes(req.url)) return reply(fail('invalid_request'));
    if(paused) return reply(fail('account_flagged'));
    const renewing = statSync('/run/hakimi-flow-renewing',{throwIfNoEntry:false});
    if(busy || (renewing && Date.now()-renewing.mtimeMs < 30000)) return reply(unavailable());
    if (req.url === '/session/check') {
      if (browser.state === 'verification_needed' || browser.state === 'closing' ||
          req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return reply(unavailable());
      try { return reply({ok:true,...await login.check()}); }
      catch { return reply(unavailable()); }
    }
    busy=true;
    const start=Date.now();
    try {
      if (Number(req.headers['content-length'])>29*MB) return reply(fail('invalid_request'));
      const chunks=[];
      let n=0;
      for await(const b of req) {
        n+=b.length;
        if(n>29*MB) return reply(fail('invalid_request'));
        chunks.push(b);
      }
      const input=JSON.parse(Buffer.concat(chunks).toString());
      // An overlapping read-only check must not force a fallback or share Chrome concurrently.
      if (login.pending) await login.pending;
      if (res.destroyed) return;
      const mcp = await browser.acquire();
      let result;
      try {
        result = await runImage({project,tool:mcp.tool,connected:()=>!res.destroyed,sessionState:login.observe},input);
        if (result.code==='account_flagged') paused=true;
        console.log('Flow',result.ok?'ok':result.code,Date.now()-start,'ms');
        reply(result);
      } finally { browser.release(result); }
    } catch { reply(unknown()); }
    finally { busy=false; }
  });
  server.requestTimeout=10000;
  server.headersTimeout=5000;
  server.maxConnections=5;
  if(process.env.LISTEN_FDS!=='1' || +process.env.LISTEN_PID!==process.pid) throw Error('Requires systemd Unix socket');
  server.listen({fd:3});
  process.on('SIGTERM',()=>{server.close();browser.stop();});
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await serve();
