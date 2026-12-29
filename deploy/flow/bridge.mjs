// Only image requests over a permission-restricted Unix socket. No raw MCP pass-through.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants, statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { connect, home, imageReady } from './mcp.mjs';

import { imagePreset, prepareImage } from './image-settings.mjs';
import { createLoginMonitor } from './login-monitor.mjs';
import { browserSession } from './browser-session.mjs';
import { dimensions, matchesSize } from './dimensions.mjs';
import { refusal } from './refusal.mjs';
import { createReviewHold } from './review-hold.mjs';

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

// Inspect diagnostics only, never the user's prompt, browser state or filenames.
function diagnostic(error) {
  if (typeof error==='string') return error;
  return [error?.code,error?.message,error?.reason,error?.status,error?.type]
    .filter(x=>typeof x==='string' || typeof x==='number').join(' ');
}

function hasOutput(job) {
  return Boolean(job?.file || job?.image || [job?.created,job?.files].some(
    a => a != null && (!Array.isArray(a) || a.length > 0)));
}

function failure(error, phase) {
  const blocked = refusal(error);
  if (blocked) return blocked;
  if (/outcome_unknown:/i.test(diagnostic(error))) return unknown();
  if (phase === 'preflight') return unavailable();
  // A refusal of flow_wait or flow_download says nothing about the original generation.
  if (phase !== 'generation' || hasOutput(error)) return unknown();
  const s = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').trim();
  if (/[\r\n]|download|outcome_unknown|(?:flow_|network )timeout/i.test(s)) return unknown();
  if (/^request_refused:\s*(?:[^\r\n]*\((?:http 429|api_error (?:429|RESOURCE_EXHAUSTED)|rpc_status 8)\)|credit_quota_exceeded|insufficient_quota|resource_exhausted)$/i.test(s) ||
      /^Failed to find an enabled Create or Generate button in the Flow UI:\s*credit_quota_exceeded\b/i.test(s)) {
    return { ...unavailable(), reason:'quota' };
  }
  // flow-mcp v2.22 emits these diagnostics before clicking Generate.
  if (/^(setting_not_applied|model_not_found|model_ambiguous|direct_command_not_active)(:|\s|$)/i.test(s) ||
      /^Failed to (?:configure Flow generation UI|find an enabled Create or Generate button in the Flow UI):/i.test(s)) return unavailable();
  return unknown();
}

export function classification(error, submitted) {
  return failure(error, submitted ? 'generation' : 'preflight').code;
}

// Log only controlled categories. Provider diagnostics may contain prompts, credentials or paths.
function errorKind(error) {
  const s = diagnostic(error);
  if (/outcome_unknown:\s*Flow made the outputs\b.*but the project list does not show them/i.test(s)) return 'outputs_not_listed';
  if (/outcome_unknown:\s*The page did not answer while Flow ran the job/i.test(s)) return 'page_unresponsive';
  if (/outcome_unknown:\s*Timed out waiting for Flow\b/i.test(s)) return 'job_wait_timeout';
  if (/flow_timeout|\btimeout\b|timed? out/i.test(s)) return 'timeout';
  if (/flow_protocol_error/i.test(s)) return 'protocol_error';
  if (/flow_offline|network error|ECONNRESET|EPIPE/i.test(s)) return 'transport';
  if (error instanceof SyntaxError) return 'invalid_response';
  if (/ENOENT|EACCES|ENOTDIR|ELOOP|ENOSPC/.test(s)) return 'file_access';
  if (/\b429\b|quota|resource_exhausted/i.test(s)) return 'rate_signal';
  if (/\b40[13]\b|unauthorized|forbidden|access denied/i.test(s)) return 'access_signal';
  if (/\b50[0-4]\b|service[_ ]unavailable/i.test(s)) return 'server_signal';
  if (/request_refused/i.test(s)) return 'request_refused';
  if (/download/i.test(s)) return 'download_signal';
  return error ? 'unclassified_error' : 'missing_error';
}

function step(ctx,stage) {
  ctx.stage=stage;
  ctx.since=Date.now();
}

function record(ctx,reason,result=unknown(),job) {
  const status=['queued','running','done','failed','cancelled','error','blocked','timed_out'].includes(job?.status) ? job.status : '-';
  const count=a=>Array.isArray(a) ? a.length : a==null ? 0 : -1;
  const now=Date.now();
  console.log('Flow image trace','stage='+ctx.stage,'reason='+reason,'job='+ctx.id,
    'model='+ctx.preset.model,'resolution='+ctx.preset.resolution,'aspect='+ctx.aspect,'refs='+ctx.refs,
    'status='+status,'created='+count(job?.created),'files='+count(job?.files),
    'polls='+ctx.polls,'gaps='+ctx.gaps,'stage_ms='+(now-ctx.since),'elapsed_ms='+(now-ctx.start),
    'since_queue_ms='+(ctx.queuedAt==null ? '-' : now-ctx.queuedAt),
    'outcome='+(result?.ok ? 'ok' : result?.code || 'pending'));
  return result;
}

// No re-submission. A short, empty pending snapshot is not a terminal failure.
// Query only the original ID, tolerating at most two transient gaps across the whole job.
async function waitForJob(ctx) {
  for (;;) {
    step(ctx,'wait');
    if (!ctx.connected()) return {result:record(ctx,'disconnected')};
    if (ctx.polls) await sleep(350);
    const left=110000-(Date.now()-ctx.start);
    if (left<1500 || ctx.polls>=320) return {result:record(ctx,'deadline')};
    if (!ctx.connected()) return {result:record(ctx,'disconnected')};
    ctx.polls++;
    let reply;
    try {
      reply=await ctx.tool('flow_wait',{id:ctx.id,timeout:Math.min(18,Math.floor(left/1000))},Math.min(left,22000));
    } catch (err) {
      if (err?.message!=='flow_timeout' || refusal(err)) throw err;
      if (++ctx.gaps>2) return {result:record(ctx,'timeout')};
      record(ctx,'timeout',null);
      continue;
    }
    if (reply?.error) return {result:record(ctx,errorKind(reply.error),failure(reply.error,'result'))};
    if (reply?.project_id!=null && reply.project_id!==ctx.project) return {result:record(ctx,'wrong_project')};
    if (reply?.ok===false || (reply?.job_id!=null && reply.job_id!==ctx.id)) return {result:record(ctx,'invalid_wait')};
    const matches=Array.isArray(reply?.jobs) ? reply.jobs.filter(j=>j?.id===ctx.id) : [];
    if (matches.length===1) return {job:matches[0]};
    if (matches.length>1) return {result:record(ctx,'duplicate_job',refusal(...matches.map(j=>j.error)) || unknown())};
    if (reply?.pending!==true || (reply.jobs!=null && !Array.isArray(reply.jobs))) {
      return {result:record(ctx,'missing_job')};
    }
    if (++ctx.gaps>2) return {result:record(ctx,'pending_limit')};
    record(ctx,'pending_missing',null);
  }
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

const missingDownload = Symbol('missing download');
async function readImage(root,file) {
  const downloads = path.join(root,'downloads');
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.startsWith(downloads+path.sep) ||
      path.resolve(file) !== file || file.includes('\0')) return;
  let stat;
  try { stat = await fs.lstat(file); }
  catch (err) {
    if (err.code === 'ENOENT' && path.dirname(file) === downloads) return missingDownload;
    throw err;
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 20*MB) return;
  const real = await fs.realpath(file);
  if (real !== file || !real.startsWith(downloads+path.sep)) return;
  const handle=await fs.open(real,constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let bytes;
  try {
    const current=await handle.stat();
    if (!current.isFile() || current.nlink!==1 || current.size>20*MB ||
        current.ino!==stat.ino || current.dev!==stat.dev) return;
    if (!current.size) return missingDownload;
    bytes=await handle.readFile();
    if (bytes.length!==current.size) return;
  } finally { await handle.close(); }
  const ext = format(bytes);
  if (!ext) return;
  // A truncated automatic download must not become a successful bridge response.
  if ((ext === 'png' && bytes.subarray(-8,-4).toString('ascii') !== 'IEND') ||
      (ext === 'jpg' && bytes.readUInt16BE(bytes.length-2) !== 0xffd9) ||
      (ext === 'webp' && bytes.readUInt32LE(4)+8 !== bytes.length)) return missingDownload;
  return {bytes,real,stat};
}

// flow_download can use fuzzy matching. Verify the returned record, not just the search term.
// Only read binding metadata; the record also carries the prompt and a source URL.
function matchingDownload(reply,asset,project,id) {
  if (!reply || reply.ok === false || (reply.project_id!=null && reply.project_id!==project) ||
      (reply.job_id!=null && reply.job_id!==id) || (reply.id!=null && reply.id!==asset && reply.id!==id) ||
      [reply.asset_id,reply.assetId,reply.match,typeof reply.asset==='string'?reply.asset:reply.asset?.id]
        .some(value => value !== undefined && value !== asset)) return false;
  // Older replies can omit the full record. A path or echoed search term
  // alone does not establish which asset a fuzzy match downloaded.
  if (!Object.hasOwn(reply,'record')) return reply.resource_uri==null &&
    (reply.asset_id===asset || reply.assetId===asset || reply.asset?.id===asset);
  const r=reply.record;
  return r != null && r.asset_id===asset && (r.project_id==null || r.project_id===project) &&
    r.kind==='image' && r.file_path===reply.file && Number.isSafeInteger(r.size_bytes) &&
    r.size_bytes>0 && r.size_bytes<=20*MB && (reply.resource_uri==null || r.resource_uri===reply.resource_uri);
}

async function finishImage(ctx,job,preset,aspect) {
  const {root,tool,connected,start} = ctx;
  const { id, created } = job;
  const files = job.files ?? [];
  if (!Array.isArray(created) || created.length !== 1 || !Array.isArray(files) || files.length > 1) {
    return record(ctx,'artifact_count',unknown(),job);
  }
  const asset=created[0];
  if (typeof asset!=='string' || !asset.trim()) return record(ctx,'invalid_asset',unknown(),job);
  if (!connected()) return record(ctx,'disconnected',unknown(),job);
  step(ctx,'file');
  let data = files.length ? await readImage(root,files[0]) : missingDownload;
  if (data === missingDownload) {
    if (!/^[a-z0-9][a-z0-9_-]{5,255}$/i.test(asset) ||
        /^(latest|newest|last|current|recent|previous)(?:$|[-_])/i.test(asset)) {
      return record(ctx,'invalid_asset',unknown(),job);
    }
    if (!connected() || Date.now()-start >= 94000) return record(ctx,'recovery_unavailable',unknown(),job);
    record(ctx,files.length?'incomplete_file':'missing_file',null,job);
    step(ctx,'download');
    const retry = await tool('flow_download',{match:asset},17000);
    if (retry?.error) return record(ctx,errorKind(retry.error),failure(retry.error,'result'),job);
    if (!matchingDownload(retry,asset,ctx.project,id)) return record(ctx,'wrong_download',unknown(),job);
    record(ctx,'download_received',null,job);
    if (!connected()) return record(ctx,'disconnected',unknown(),job);
    step(ctx,'file');
    data = await readImage(root,retry.file);
    if (retry.record && data?.bytes?.length!==retry.record.size_bytes) return record(ctx,'wrong_file_size',unknown(),job);
  }
  if (!data || data === missingDownload) return record(ctx,'invalid_file',unknown(),job);
  const {bytes,real,stat} = data;
  const size = dimensions(bytes);
  if (!size) return record(ctx,'invalid_dimensions',unknown(),job);
  if (!matchesSize(size, preset.resolution, aspect)) {
    console.warn('Flow size mismatch', id, preset.name, preset.resolution, size.width, size.height);
    // Keep this original in downloads for manual recovery. Never regenerate it.
    return record(ctx,'size_mismatch',fail('size_mismatch'),job);
  }
  // The bridge has a dedicated profile. Keep the Flow asset, not a second full-size local copy.
  const current=await fs.lstat(real).catch(()=>null);
  if (current?.ino===stat.ino && current.dev===stat.dev && current.nlink===1) await fs.unlink(real).catch(()=>{});
  console.log('Flow image downloaded', id, preset.name, preset.resolution, size.width + 'x' + size.height);
  return record(ctx,'verified',{ok:true,image:bytes.toString('base64'),model:preset.model,resolution:preset.resolution,...size},job);
}

export async function runImage({tool,root=home,project,connected=()=>true,prepare=prepareImage,sessionState}, input) {
  const start = Date.now();
  let dir;
  const preset = imagePreset(input?.model, input?.resolution);
  if (!preset) return fail('invalid_preset');
  const model = preset.name;
  if (!project || !aspects.includes(input?.aspect) || typeof input.prompt !== 'string' ||
      !input.prompt.trim() || input.prompt.length > 3000) return fail('invalid_request');
  const ctx = {tool,root,project,connected,start,stage:'preflight',since:start,id:'-',polls:0,gaps:0,
    preset,aspect:input.aspect,refs:0};
  try {
    dir = await fs.mkdtemp(path.join(root,'refs-'));
    let refs;
    try { refs = await references(input.references || [],dir); } catch { return fail('invalid_refs'); }
    ctx.refs=refs.frames.length;
    const status = await tool('flow_status',{},24000);
    sessionState?.(status.flow);
    if (status.error || status.flow?.error) return record(ctx,'session',refusal(status.error,status.flow?.error) || unavailable());
    if (!status.flow?.signed_in || !status.flow.page_ready) {
      console.warn('Flow session unavailable');
      return unavailable();
    }
    if (status.jobs?.some(job=>['running','queued'].includes(job.status))) return unavailable();
    if (status.flow.project_id !== project || !status.flow.in_project) {
      const opened = await tool('flow_projects',{action:'open',id:project},23000);
      if (opened.error) return record(ctx,'open_project',failure(opened.error,ctx.stage));
      if (!opened.opened || opened.project_id !== project) {
        console.warn('Flow could not open the dedicated project');
        return unavailable();
      }
    }
    const probe = await tool('flow_status',{probe:true},10000);
    const current = probe.flow;
    sessionState?.(current);
    if (probe.error || current?.error) return record(ctx,'probe',refusal(probe.error,current?.error) || unavailable());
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
    step(ctx,'generation');
    let job = await tool('flow_generate',{
      prompt:[input.prompt.trim(),...refs.notes].join('\n'),mode:'image',model,
      aspect:input.aspect,count:1,frames:refs.frames,download:true,
    },20000);
    const id=job?.id;
    if (typeof id!=='string' || !/^[\w-]{8}$/.test(id)) return record(ctx,'invalid_job',refusal(job?.error) || unknown());
    ctx.id=id;
    ctx.queuedAt=Date.now();
    console.log('Flow image queued', id);
    record(ctx,'accepted',null,job);
    let sawOutput = false, asset;
    for (;;) {
      step(ctx,'job');
      const blocked = refusal(job.error);
      if (blocked) return record(ctx,'refusal',blocked,job);
      if (/outcome_unknown:/i.test(diagnostic(job.error))) return record(ctx,errorKind(job.error),unknown(),job);
      if (job.project_id!=null && job.project_id!==project) return record(ctx,'wrong_project',unknown(),job);
      if (job.mode && job.mode!=='image') return record(ctx,'wrong_mode',unknown(),job);
      if (job.model && job.model!==model) return record(ctx,'wrong_model',unknown(),job);
      // A later failed status cannot erase already observed assets or files.
      sawOutput ||= hasOutput(job);
      if (job.created?.length) {
        if (!Array.isArray(job.created) || job.created.length !== 1 ||
            (asset !== undefined && asset !== job.created[0])) return record(ctx,'asset_conflict',unknown(),job);
        asset = job.created[0];
      }
      if (!['queued','running'].includes(job.status)) break;
      const next=await waitForJob(ctx);
      if (next.result) return next.result;
      job=next.job;
      if (!['running','queued'].includes(job.status)) record(ctx,'terminal',null,job);
    }
    if (job.status === 'failed' && !sawOutput) return record(ctx,errorKind(job.error),failure(job.error,'generation'),job);
    if (job.status!=='done' || job.mode!=='image') {
      return record(ctx,job.error ? errorKind(job.error) : 'inconsistent_job',unknown(),job);
    }
    if (typeof job.progress==='string' && job.progress.startsWith('completed with download error(s):')) {
      record(ctx,'download_error_confirmed',null,job);
    }
    return await finishImage(ctx,job,preset,input.aspect);
  } catch (err) {
    return record(ctx,errorKind(err),failure(err,ctx.stage));
  } finally {
    if (dir) await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
  }
}

export function createFlowServer({project,root=home,open=connect,prepare=prepareImage}) {
  if (typeof project!=='string' || !/^[\w-]{4,100}$/.test(project)) throw Error('Invalid dedicated project');
  let busy=false;
  const review = createReviewHold(root);
  // The hold survives restarts. Its notification deliberately does not.
  // Only a live transition can signal a new problem to the existing QQ poll.
  let incident;
  const browser = browserSession(open);
  const paused = () => ({ok:false,code:review.code,reason:'review_pending'});
  async function retain(code) {
    if (code!=='account_flagged' && code!=='verification_required') return;
    const fresh = !review.paused;
    if (!await review.hold(code)) console.error('Flow review hold not persisted. Keep the bridge offline.');
    if (fresh) incident = {id:randomUUID(), at:Date.now()};
  }
  const login = createLoginMonitor(browser,{onReview:retain});
  const server=http.createServer(async(req,res)=>{
    const reply = body => {
      if (res.destroyed) return;
      if (req.url === '/session/check' && req.headers['x-hakimi-flow-review'] === '1' &&
          body.reason === 'review_pending' && incident && Date.now() - incident.at < 120_000) {
        body = {...body, incident};
      }
      res.writeHead(body.ok ? 200 : 409,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if(req.url==='/health' && req.method==='GET') return reply({
      ok:true,busy:busy || !!login.pending,paused:review.paused,model:defaultModel,version:2,
      browser:browser.state,loginRequired:!review.paused && login.loginRequired,
    });
    if(req.method!=='POST' || !['/image','/image/v2','/session/check'].includes(req.url)) return reply(fail('invalid_request'));
    if(review.paused) return reply(paused());
    const renewing = statSync('/run/hakimi-flow-renewing',{throwIfNoEntry:false});
    if(busy || (renewing && Date.now()-renewing.mtimeMs < 30000)) return reply(unavailable());
    if (req.url === '/session/check') {
      if (browser.state === 'verification_needed' || browser.state === 'closing' ||
          req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return reply(unavailable());
      try {
        const state=await login.check();
        return reply(review.paused ? paused() : {ok:true,...state});
      } catch { return reply(review.paused ? paused() : unavailable()); }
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
      if (review.paused) return reply(paused());
      const mcp = await browser.acquire();
      let result;
      try {
        result = await runImage({root,project,prepare,tool:mcp.tool,connected:()=>!res.destroyed,sessionState:login.observe},input);
        await retain(result.code);
        console.log('Flow',result.ok?'ok':result.code,Date.now()-start,'ms');
        reply(result);
      } finally { browser.release(result); }
    } catch { reply(unknown()); }
    finally { busy=false; }
  });
  server.requestTimeout=10000;
  server.headersTimeout=5000;
  server.maxConnections=5;
  server.once('close',()=>browser.stop());
  return server;
}

async function serve() {
  if(process.env.LISTEN_FDS!=='1' || +process.env.LISTEN_PID!==process.pid) throw Error('Requires systemd Unix socket');
  const project=(await fs.readFile(path.join(home,'hakimi-project'),'utf8')).trim();
  const server=createFlowServer({project});
  server.listen({fd:3});
  process.on('SIGTERM',()=>server.close());
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await serve();
