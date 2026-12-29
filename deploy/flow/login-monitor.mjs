// A false signed_in also occurs during startup, a network failure or a parked page.
// Only a verified login surface or a consistently missing profile warrants a DM.
import { setTimeout as sleep } from 'node:timers/promises';
import { refusal } from './refusal.mjs';

const NORMAL = 2 * 60 * 60_000;
const UNCERTAIN = 10 * 60_000;
export function sessionEvidence(flow) {
  if (flow?.error || typeof flow?.signed_in !== 'boolean') return 'unknown';
  if (!flow.page_ready) {
    return flow.page_ready === false && flow.signed_in === false && !flow.url &&
      flow.in_project === false && !flow.frontend ? 'missing' : 'unknown';
  }
  let url;
  try { url = new URL(flow.url); } catch { return 'unknown'; }
  if (url.username || url.password || url.protocol !== 'https:' || url.port) return 'unknown';
  const route = url.pathname;
  const workspace = url.hostname === 'flow.google.com' ||
    (url.hostname === 'labs.google' && /^\/fx\/tools\/flow(?:\/|$)/i.test(route));
  if (flow.signed_in) return workspace ? 'active' : 'unknown';
  if (url.hostname === 'accounts.google.com' &&
      /^\/(?:v\d+\/)?(?:signin|servicelogin|accountchooser|interactivelogin)(?:\/|$)/i.test(route)
      && !/captcha|disabled|rejected|denied|blocked/i.test(route)) return 'login';
  if (workspace && /^\/(?:fx\/)?(?:tools\/flow\/|flow\/)?(?:about|login)\/?$/i.test(route)
      && flow.frontend?.ok === true) return 'login';
  return 'unknown';
}

// The app polls the local socket. A cached result never launches a browser.
// The bridge serializes these probes against real requests and profile renewal.
export function createLoginMonitor(browser, { now = Date.now, wait = sleep, onReview } = {}) {
  let state = 'unknown', lastActiveAt = 0, next = 0, pending;
  const snapshot = () => ({ state, lastActiveAt });
  function record(value) {
    if (value === 'active') lastActiveAt = now();
    state = value;
    next = now() + (state === 'unknown' ? UNCERTAIN : NORMAL);
  }
  function observe(flow) {
    const evidence = sessionEvidence(flow);
    if (evidence === 'active') record('active');
    else if (state !== 'expired' && (evidence === 'login' || evidence === 'missing')) {
      // A failed preflight should not delay AGY/Codex, or notify on a redirect in progress.
      state = 'unknown';
      next = 0;
    } else if (state === 'active' && flow?.signed_in === false) {
      // A project tab may have lost its token without redirecting yet. Allow
      // the browser to park, then re-check on a fresh page, without alerting.
      next = Math.min(next, now() + 3 * 60_000);
    }
  }
  async function probe() {
    let reviewCode;
    async function blocked(...errors) {
      const issue=refusal(...errors);
      if (!issue) return false;
      if (['account_flagged','verification_required'].includes(issue.code)) {
        reviewCode=issue.code;
        await onReview?.(reviewCode);
      }
      return true;
    }
    try {
      const client = await browser.acquire();
      const first = await client.tool('flow_status', {}, 24000);
      if (await blocked(first.error,first.flow?.error)) return record('unknown');
      const signal = sessionEvidence(first.flow);
      if (signal === 'active') return record('active');
      if (signal === 'unknown' || first.jobs?.some(j => ['queued','running'].includes(j.status))) {
        return record('unknown');
      }
      await wait(2000);
      if (signal === 'missing') {
        const check = await client.tool('flow_login', {action:'status'}, 12000);
        if (await blocked(check.error)) return record('unknown');
        return record(check.ok === true && check.pageReady === false && check.signedIn === false &&
          check.cookiesSaved === false && !check.windowVisible && !check.url ? 'expired' : 'unknown');
      }
      const second = await client.tool('flow_status', {}, 16000);
      if (await blocked(second.error,second.flow?.error)) return record('unknown');
      const confirmed = sessionEvidence(second.flow);
      record(confirmed === 'login' ? 'expired' : confirmed === 'active' ? 'active' : 'unknown');
    } catch (error) {
      await blocked(error);
      record('unknown');
    } finally {
      // No generation or upload was requested. Normal safe parking still applies.
      browser.release({code:reviewCode || 'status_checked'});
    }
  }
  return {
    observe,
    get pending() { return pending; },
    get loginRequired() { return state === 'expired'; },
    async check() {
      if (!pending && now() >= next) pending = probe().finally(() => { pending = undefined; });
      if (pending) await pending;
      return snapshot();
    },
  };
}
