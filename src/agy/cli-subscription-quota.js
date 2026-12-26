// Read the subscription account's two independent usage windows without
// starting a model turn. Keep a small, process-local cache per AGY client.
import { buildAgyCliEnv } from './bot-home-isolation.js';

const REFRESH_MS = 3 * 60_000;
const RETRY_MS = 60_000;
const clients = new WeakMap();

function familyOf(label) {
  const s = String(label ?? '').trim().toLowerCase();
  if (/claude|anthropic|openai|\bgpt/.test(s)) return 'claude_third';
  if (/argon/.test(s)) return 'argon';
  if (/gemini|orchestrator|^(?:neon|carbon|hydrogen|helium)\b/.test(s)) return 'gemini';
  return '';
}

export function parseSubscriptionUsage(text, now = Date.now()) {
  const output = JSON.parse(text);
  const groups = output?.command?.data?.groups;
  const result = new Map();
  if (output?.status !== 'SUCCESS' || output?.command?.name !== 'usage' || !Array.isArray(groups)) return result;
  const seen = new Set();
  for (const group of groups) {
    const family = familyOf(group?.name);
    if (!family || !Array.isArray(group?.buckets)) continue;
    // Ambiguous data must never suppress a different model family's chat.
    if (seen.has(family)) { result.delete(family); continue; }
    seen.add(family);
    const row = { fiveHourPct: null, weeklyPct: null, fetchedAt: now, source: 'agy-cli' };
    const resetAt = {};
    for (const window of ['5h', 'weekly']) {
      const matches = group.buckets.filter(b => b?.window === window && b.disabled !== true);
      if (matches.length !== 1) continue;
      const { remaining_fraction: fraction, reset_time: reset } = matches[0];
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const field = window === '5h' ? 'fiveHourPct' : 'weeklyPct';
      if (reset) {
        const end = Date.parse(reset);
        if (!Number.isFinite(end) || end <= now) continue;
        resetAt[field] = end;
      }
      row[field] = fraction * 100;
    }
    if (row.fiveHourPct != null || row.weeklyPct != null) result.set(family, { row, resetAt });
  }
  return result;
}

function launch(client, cache, env, now) {
  cache.pending = true;
  const finish = (err, text) => {
    cache.pending = false;
    cache.nextCheck = now() + RETRY_MS;
    if (err) return;
    try {
      const rows = parseSubscriptionUsage(text, now());
      cache.rows = rows;
      if (rows.size) cache.nextCheck = now() + REFRESH_MS;
    } catch { /* Never expose CLI output or refresh stale timestamps on failure. */ }
  };
  try {
    client._execFile(client.binaryPath, ['usage', '--json'], {
      cwd: client.workspaceDir, env, windowsHide: true, timeout: 12_000,
      maxBuffer: 256 * 1024, encoding: 'utf8',
    }, finish);
  } catch { finish(true); }
}

// Never await the CLI in the QQ receive path. The first read warms the cache.
// The scheduler's maxSnapshotAgeMs determines whether a value is still usable.
export function readSubscriptionQuota(client, model, now = Date.now) {
  const family = familyOf(model);
  if (!family || !client.binaryPath || (client._hasCustomSpawn && !client._hasCustomExecFile)) return null;
  const home = client.botAgyHome;
  const scope = JSON.stringify([client.binaryPath, client.dataDir, client.workspaceDir,
    typeof home === 'object' ? [home?.enabled, home?.effectiveHome] : home,
    process.env.BOT_AGY_HOME, process.env.AGY_HOME, process.env.HOME, process.env.USERPROFILE]);
  let cache = clients.get(client);
  if (!cache || cache.scope !== scope) {
    cache = { scope, pending: false, rows: new Map(), nextCheck: 0 };
    clients.set(client, cache);
  }
  const at = now();
  const cached = cache.rows.get(family);
  const reset = cached && Object.values(cached.resetAt).some(end => end <= at && end > (cache.lastReset || 0));
  if (reset) cache.lastReset = at;
  if (!cache.pending && (at >= cache.nextCheck || reset)) {
    const env = buildAgyCliEnv({ botAgyHome: home, dataDir: client.dataDir });
    for (const name of Object.keys(env)) {
      if (/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|QQ_BRIDGE_AGENT_TOKEN|QQ_BRIDGE_SELF_KEY|QQ_CONSOLE_TOKEN)$/i.test(name)) delete env[name];
    }
    launch(client, cache, env, now);
  }
  const entry = cache.rows.get(family);
  if (!entry) return null;
  const row = { ...entry.row };
  for (const [field, end] of Object.entries(entry.resetAt)) {
    if (at >= end) row[field] = null;
  }
  return row.fiveHourPct == null && row.weeklyPct == null ? null : row;
}
