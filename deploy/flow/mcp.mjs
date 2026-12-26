// Minimal newline-delimited MCP transport for flow-mcp v2.22.0. No public HTTP listener.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';

export const home = process.env.FLOW_MCP_HOME || path.join(os.homedir(), '.flow-mcp');

export function connect() {
  const child = spawn(process.env.FLOW_BINARY || '/opt/hakimi-flow/flow-mcp',
    ['serve', '--home', home, '--chrome', process.env.FLOW_MCP_CHROME || '/usr/bin/google-chrome',
      '--no-frontend-pin', '--no-compat-update'],
    { stdio: ['pipe','pipe','ignore'] });
  const calls = new Map();
  let id = 0, failed = false;
  function stop() {
    failed = true;
    for (const {reject} of calls.values()) reject(new Error('flow_offline'));
    calls.clear();
  }
  const exited = new Promise(resolve => child.once('close', resolve));
  child.once('error', stop);
  child.once('exit', stop);
  child.stdin.on('error', stop);
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  lines.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'ping') {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:msg.id, result:{}})+'\n');
      return;
    }
    const pending = calls.get(msg.id);
    if (!pending) return;
    calls.delete(msg.id);
    if (msg.error) pending.reject(new Error('flow_protocol_error'));
    else pending.resolve(msg.result);
  });
  function rpc(method, params, ms) {
    const key = ++id;
    if (failed) return Promise.reject(new Error('flow_offline'));
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => { calls.delete(key); reject(new Error('flow_timeout')); },ms);
      calls.set(key, {resolve:r=>{clearTimeout(timer); resolve(r);},reject:e=>{clearTimeout(timer); reject(e);}});
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:key,method,params})+'\n');
    });
  }
  const ready = rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'hakimi-flow',version:'1.0'}},15000)
    .then(() => child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n'));
  ready.catch(()=>{});
  return {
    get offline() { return failed; },
    close(){ child.stdin.end(); return exited; },
    async tool(name,args={},ms=48000) {
      await ready;
      const r = await rpc('tools/call',{name,arguments:args},ms);
      const raw = r?.content?.find(x=>x.type==='text')?.text || '';
      if (r?.isError) throw new Error(raw.slice(0,1500));
      return JSON.parse(raw);
    }
  };
}

// Flow's global flag also tests unrelated operations (e.g. deleting assets, chat).
// For image requests require a verified build and all relevant project checks.
export function imageReady(flow, uploading = false) {
  if (!flow?.signed_in || !flow.page_ready) return false;
  const front = flow.frontend;
  if (front?.ok === true) return true;
  const checks = front?.checks;
  if (!Array.isArray(checks)) return false;
  const passed = name => checks.some(c => c.name === name && c.ok === true);
  if (!passed('verified_build')) return false;
  if (!flow.in_project) return true;
  return Number.isInteger(flow.assets_count) &&
    ['lview_registry','store_bound','tile_map','prompt_items'].every(passed) &&
    (!uploading || front.operations?.project_upload?.ok === true);
}
