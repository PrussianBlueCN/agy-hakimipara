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
export async function choose(project, target, resolution) {
  const samePage = () => location.origin === 'https://flow.google.com'
    && location.pathname.split('/project/')[1]?.split('/')[0] === project;
  const visible = el => el && el.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const find = (scope, selector, test = () => true) =>
    Array.from(scope?.querySelectorAll(selector) || []).find(el => visible(el) && test(el));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Limit checks to visible notices. Never acknowledge a challenge, read the project
  // history or replace an existing draft. Only fixed error codes may leave this page.
  function gate() {
    const notices = [...document.querySelectorAll(
      'flow-snackbar,mat-snack-bar-container,[role="alert"],[role="alertdialog"],dialog,[role="dialog"]',
    )].filter(visible).map(el => el.innerText || '').join('\n');
    if (/we (?:have )?(?:noticed|detected) (?:some )?(?:unusual|suspicious) activity|检测到异常活动|account (?:is |has been )?(?:suspended|restricted)/i.test(notices)) return 'account_flagged';
    if (/verify (?:your identity|you are human|it.s you|you.re (?:human|not a robot))|complete (?:the )?captcha|身份验证|请完成验证|unusual activity|suspicious activity/i.test(notices)) return 'verification_required';
    return '';
  }
  async function until(read, limit=30) {
    for (let i = 0; i < limit && samePage(); i++) {
      if (gate()) return null;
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
  const box = () => find(document,'flow-prompt-box');
  const direct = () => !!find(document,'flow-prompt-box.is-agent-centric');
  const chip = () => find(box(),'flow-direct-command-chip');
  const imageChip = () => !!chip() && [...chip().querySelectorAll('span,mat-icon')]
    .some(el => el.textContent?.trim().toLowerCase()==='image');
  const editor = () => find(box(),'[contenteditable="true"]');
  const noDraft = () => !(editor()?.textContent || '').trim();
  const safe = () => samePage() && !gate() && noDraft();
  if (!samePage() || !await until(() => box() && (button() || editor()), 160)) return gate() || false;
  if (!safe() || find(document,'[role="alertdialog"],dialog,[role="dialog"]')) return gate() || false;

  // Flow's Agent-first prompt exposes model settings only after its built-in
  // /image option is selected. This is not a free-form Agent turn.
  const agentFirst = direct();
  if (agentFirst && !imageChip()) {
    const input = editor();
    if (chip() || !input?.closest('flow-creative-agent-prompt-box') || !safe()) return gate() || false;
    input.focus();
    if (document.activeElement!==input || !safe()) return gate() || false;
    document.execCommand('insertText', false, '/');
    const option=await until(()=>find(document,'flow-direct-command-menu [role="option"]',
      el => [...el.querySelectorAll('span')].some(s=>s.textContent?.trim().toLowerCase()==='/image')));
    if (!option || !samePage() || gate() || editor()!==input || !/^\/?$/.test(input.textContent.trim())) {
      // Undo only this invocation's lone slash. Leave any unrelated change intact.
      if (samePage() && !gate() && editor()===input && document.activeElement===input && input.textContent==='/')
        document.execCommand('undo', false);
      return gate() || false;
    }
    option.click();
    if (!await until(() => imageChip() && noDraft())) return gate() || false;
  } else if (!agentFirst && !button() && editor()?.closest('flow-creative-agent-prompt-box')) {
    // On the classic layout, switch the empty active Agent composer to manual.
    const manual = find(box(),'flow-agent-mode-switch button[aria-pressed="true"],flow-agent-mode-toggle-chip button[aria-pressed="true"]');
    if (!manual || !safe()) return gate() || false;
    manual.click();
  }
  const correctMode = () => agentFirst ? direct() && imageChip() :
    !direct() && !editor()?.closest('flow-creative-agent-prompt-box') && selected(radio('image'));
  if (!await until(button,50) || !safe()) return gate() || false;
  let confirmed=false;
  try {
    if (!panel()) button().click();
    if (!await until(panel) || (!agentFirst && !await set('image')) || !await until(family)) return gate() || false;
    if (label(family()) !== target) {
      family().click();
      const pick = await until(() => find(document,
        '.cdk-overlay-pane button[role="menuitem"],.flow-model-picker-panel button',
        el => label(el) === target));
      if (!pick) return gate() || false;
      pick.click();
      if (!await until(() => label(family()) === target)) return gate() || false;
      await pause(220);
    }
    if (target === 'Nano Banana 3' && !await set(resolution)) return gate() || false;
    if (!await set('x1')) return gate() || false;
    await pause(160);
    confirmed = safe() && correctMode() && selected(radio('x1'))
      && label(family()) === target && (target !== 'Nano Banana 3' || selected(radio(resolution)));
  } finally {
    if (samePage() && !gate() && panel()) {
      button()?.click();
      await pause(130);
    }
  }
  if (gate()) return gate();
  return confirmed && safe() && !panel() && (!agentFirst || imageChip());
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
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 20500);
      function finish(ok) { clearTimeout(timer); resolve(ok); }
      ws.once('error', () => finish(false));
      ws.once('close', () => finish(false));
      ws.on('message', data => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return finish(false); }
        if (msg.id === 1) finish(!msg.error && !msg.result?.exceptionDetails && msg.result?.result?.value);
      });
      ws.send(JSON.stringify({ id:1, method:'Runtime.evaluate',
        params:{ expression, awaitPromise:true, returnByValue:true, timeout:19000 } }));
    });
    if (result==='verification_required' || result==='account_flagged') throw new Error(result);
    return result===true;
  } finally { ws.terminate(); }
}
