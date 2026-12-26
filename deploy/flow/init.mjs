// Run as the dedicated browser user only, with the bridge stopped.
// No account identifiers, prompts, authentication material or project URLs in stdout.
import fs from 'node:fs/promises';
import path from 'node:path';
import {connect, home, imageReady} from './mcp.mjs';
const client = connect();
const file = path.join(home, 'hakimi-project');
const valid = id => typeof id==='string' && /^[\w-]{4,100}$/.test(id);
function report(flow) {
  const front = flow?.frontend;
  console.log({ signedIn: flow?.signed_in, pageReady: flow?.page_ready, build: front?.build,
    inProject: flow?.in_project, supported: front?.ok,
    failed: Object.entries(front?.operations || {}).filter(([,v])=>!v.ok).map(([k])=>k) });
}
async function init() {
  const {flow, jobs} = await client.tool('flow_status');
  report(flow);
  if (!imageReady(flow)) throw Error('not_ready');
  if (jobs?.some(j=>['queued','running'].includes(j.status))) throw Error('busy');
  let id = await fs.readFile(file,'utf8').then(s=>s.trim()).catch(e=>{
    if(e.code!=='ENOENT') throw e;
    return null;
  });
  if (id===null) {
    if (!process.argv.includes('--create')) throw Error('no_project');
    const created = await client.tool('flow_new_project',{title:'Hakimipara Studio'},53000);
    if (!valid(created.project_id) || !created.created) throw Error('check_project_manually');
    id = created.project_id;
    await fs.writeFile(file,id+'\n',{mode:0o600,flag:'wx'});
    console.log('Dedicated project created');
  } else {
    if (!valid(id)) throw Error('invalid_project');
    await client.tool('flow_projects',{action:'open',id});
  }
  const now = (await client.tool('flow_status',{probe:true})).flow;
  report(now);
  if (!now?.signed_in || !now.in_project || now.project_id!==id || !imageReady(now)) throw Error('project_not_ready');
  console.log('Dedicated project ready');
}
try { await init(); }
catch (e) {
  const code = e.message.match(/^[a-z_]{3,45}$/)?.[0] || 'setup_failed';
  console.error(code);
  process.exitCode=1;
} finally { client.close(); }
