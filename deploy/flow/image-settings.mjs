// flow-mcp 2.22 applies its resolution argument only to videos. Use the
// existing dedicated browser's visible image controls before the one MCP job.
// No user text, reference, selector, script or target URL comes from the chat.
import { createRequire } from 'node:module';
import { once } from 'node:events';

export const models = Object.freeze({
  'nb2.1': 'Nano Banana 2.1',
  'nb2-lite': 'Nano Banana 2 Lite',
  nb3: 'Nano Banana 3',
});

export function imagePreset(model = 'nb2.1', resolution = '1K') {
  if (typeof model !== 'string' || !Object.hasOwn(models, model)) return null;
  if (resolution !== '1K' && !(resolution === '2K' && model === 'nb3')) return null;
  return { model, name: models[model], resolution };
}

// Executed in the single project tab. Never click the generation button.
async function choose(project, target, resolution) {
  const samePage = () => location.origin === 'https://flow.google.com'
    && location.pathname.split('/project/')[1]?.split('/')[0] === project;
  const visible = el => el && el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const find = (scope, selector, test = () => true) =>
    Array.from(scope?.querySelectorAll(selector) || []).find(el => visible(el) && test(el));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(read) {
    for (let i = 0; i < 22 && samePage(); i++) {
      const result = read();
      if (result) return result;
      await pause(65);
    }
    return null;
  }
  const button = () => find(document, 'flow-prompt-box button[aria-label="Settings trigger"]');
  const panel = () => find(document, 'flow-prompt-box-settings, .settings-content-overlay');
  const family = () => find(panel(), 'button[aria-label="Select model family"]');
  const label = el => (el?.innerText || '').split('\n')[0].replace(/^[^a-z0-9]+/i,'').trim();
  const radio = value => find(panel(), 'button[role="radio"],button[role="tab"]',
    el => el.innerText.trim().split('\n').at(-1).trim().toLowerCase() === value.toLowerCase());
  const selected = el => ['aria-checked','aria-selected','aria-pressed'].some(k => el?.getAttribute(k) === 'true');
  async function set(value) {
    const el = await until(() => radio(value));
    if (!el) return false;
    if (!selected(el)) el.click();
    return !!await until(() => selected(radio(value)));
  }
  if (!samePage() || !await until(button)) return false;
  try {
    if (!panel()) button().click();
    if (!await until(panel) || !await set('image') || !await until(family)) return false;
    if (label(family()) !== target) {
      family().click();
      const pick = await until(() => find(document,
        '.cdk-overlay-pane button[role="menuitem"],.flow-model-picker-panel button',
        el => label(el) === target));
      if (!pick) return false;
      pick.click();
      if (!await until(() => label(family()) === target)) return false;
      await pause(220);
    }
    if (target === 'Nano Banana 3' && !await set(resolution)) return false;
    if (!await set('x1')) return false;
    await pause(160);
    return samePage() && selected(radio('image')) && selected(radio('x1'))
      && label(family()) === target && (target !== 'Nano Banana 3' || selected(radio(resolution)));
  } finally {
    if (samePage() && panel()) {
      button()?.click();
      await pause(130);
    }
  }
}

export async function prepareImage(status, project, preset) {
  if (!status.flow?.signed_in || status.flow.project_id !== project || !/^[\w-]{4,100}$/.test(project)) return false;
  const base = new URL(status.cdp_endpoint);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port || base.username || base.password) return false;
  const page = new URL(status.flow.url);
  if (page.origin !== 'https://flow.google.com' || page.pathname.split('/project/')[1]?.split('/')[0] !== project) return false;
  const response = await fetch(new URL('/json/list', base), { redirect:'error', signal:AbortSignal.timeout(2500) });
  if (!response.ok) return false;
  const rows = (await response.json()).filter(row => row.type === 'page' && row.url === status.flow.url);
  if (rows.length !== 1) return false;
  const address = new URL(rows[0].webSocketDebuggerUrl);
  if (address.protocol !== 'ws:' || address.host !== base.host || address.username || address.password ||
      !/^\/devtools\/page\/[a-zA-Z0-9-]+$/.test(address.pathname)) return false;
  // Debian's node-ws. Load only for the live browser, never in the QQ process.
  const WebSocket = createRequire(import.meta.url)('ws');
  const ws = new WebSocket(address, { handshakeTimeout: 2000, maxPayload: 256 * 1024, followRedirects: false });
  ws.on('error', () => {});
  try {
    await once(ws, 'open');
    const expression = '(' + choose.toString() + ')(...' + JSON.stringify([project, preset.name, preset.resolution]) + ')';
    return await new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 11500);
      function finish(ok) { clearTimeout(timer); resolve(ok); }
      ws.once('error', () => finish(false));
      ws.once('close', () => finish(false));
      ws.on('message', data => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return finish(false); }
        if (msg.id === 1) finish(!msg.error && !msg.result?.exceptionDetails && msg.result?.result?.value === true);
      });
      ws.send(JSON.stringify({ id:1, method:'Runtime.evaluate',
        params:{ expression, awaitPromise:true, returnByValue:true, timeout:10000 } }));
    });
  } finally { ws.terminate(); }
}
