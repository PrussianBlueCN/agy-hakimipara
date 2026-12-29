// Keep Chrome's profile, but let the owned browser exit after flow-mcp has
// parked the page. Never retire on wall-clock time alone.
export function safeToClose(status) {
  const r = status?.runtime;
  return status?.local === true && r?.state === 'parked' && r.active_leases === 0
    && !r.blocked_reason && !r.park_skip_reason
    && !status.jobs?.some(j => j.status === 'running' || j.status === 'queued')
    && !status.background_tasks?.some(t => t.state === 'running');
}

export function browserSession(connect, {delayMs = 135_000} = {}) {
  let current, timer, closing, generation = 0;
  let busy = false, held = false;
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(retire, ms);
    timer.unref?.();
  }
  async function retire() {
    const owner = current;
    const revision = generation;
    if (!owner || busy || held || closing || owner.offline) return;
    let ready = false;
    try { ready = safeToClose(await owner.tool('flow_status', {local:true}, 5000)); }
    catch { /* A timeout is not proof of idleness. */ }
    if (revision !== generation || current !== owner || busy || held || closing) return;
    if (!ready) { schedule(30000); return; }
    current = undefined;
    closing = owner.close();
    try { await closing; console.log('Flow idle browser closed'); }
    finally { closing = undefined; }
  }
  return {
    get state() {
      if (held) return 'verification_needed';
      if (closing) return 'closing';
      return current && !current.offline ? 'running' : 'cold';
    },
    async acquire() {
      generation++;
      clearTimeout(timer);
      busy = true;
      if (closing) await closing;
      if (!current || current.offline) current = connect();
      return current;
    },
    release(result) {
      busy = false;
      if (result?.ok) held = false;
      if (!result || ['account_flagged','verification_required','outcome_unknown'].includes(result.code)) held = true;
      if (!held) schedule(delayMs);
    },
    stop() {
      generation++;
      clearTimeout(timer);
      current?.close();
    },
    retire,
  };
}
