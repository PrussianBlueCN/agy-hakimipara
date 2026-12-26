// @ts-check
/**
 * 额度自动刹车保护模块 (src/bridge/quota-brake.js)
 *
 * 优先读取当前模型对应的 AGY CLI 订阅缓存，Gemini 可复用本地 Language Server 的双窗口快照。
 * - 仅当本次聊天预计使用 AGY 订阅且 5 小时或周额度低于安全阈值时抑制插话；
 * - 仅抑制非定向群聊闲逛插话（probability / anyMessage），绝不阻断主人私聊、@提及、点名、追问与指令；
 * - 无快照或快照过期时静默放行，零外部进程开销。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parsePlatformKey } from '../platform-key.js';

export const DEFAULT_QUOTA_BRAKE_CONFIG = Object.freeze({
  enabled: true,
  fiveHourMinPct: 15,
  weeklyMinPct: 10,
  maxSnapshotAgeMs: 15 * 60_000,
});

const snapshotCache = new Map(); // filePath -> { raw, data }

// Read the same per-session model selection as ensureChatModel, without
// starting a session or counting a turn. Legacy bare keys are QQ-only.
export function resolveQuotaBrakeRoute(api, cfg, key = '') {
  const mode = api?.backendMode || cfg?.agy?.backendMode;
  if (cfg?.backend === 'dsh' || mode === 'openai-compat' || mode === 'gemini-api') {
    return { next: 'external', resolvedModel: '' };
  }
  const overrides = cfg?.agy?.sessionModelOverrides;
  let selection;
  if (key && overrides) {
    const parsed = parsePlatformKey(key);
    const keys = [key];
    if (parsed?.explicit) {
      keys.push(parsed.key);
      if (parsed.platform === 'qq') keys.push(parsed.bareKey);
    } else if (parsed) {
      keys.push(`qq:${parsed.bareKey}`);
    }
    selection = keys.map(k => overrides[k]).find(v => typeof v?.model === 'string' && v.model.trim());
  }
  const model = selection?.model.trim();
  const fallbackModel = model || api?.defaultModel || cfg?.agy?.model || '';
  if (typeof api?.getChatRoutingStatus !== 'function') return { next: 'account', resolvedModel: fallbackModel };
  try {
    const effort = String(selection?.effort || '').trim().toLowerCase() || undefined;
    const status = api.getChatRoutingStatus(model, effort);
    return { next: status?.next ?? '', resolvedModel: status?.resolvedModel || fallbackModel };
  } catch {
    // A missing route estimate must not silence a healthy API channel.
    return { next: '', resolvedModel: '' };
  }
}

export function normalizeQuotaBrakeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampPct = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(80, Math.max(0, Math.round(n))) : def;
  };
  return {
    enabled: src.enabled !== false,
    fiveHourMinPct: clampPct(src.fiveHourMinPct, DEFAULT_QUOTA_BRAKE_CONFIG.fiveHourMinPct),
    weeklyMinPct: clampPct(src.weeklyMinPct, DEFAULT_QUOTA_BRAKE_CONFIG.weeklyMinPct),
    maxSnapshotAgeMs: Math.max(60_000, Math.min(24 * 3600_000, Number(src.maxSnapshotAgeMs) || DEFAULT_QUOTA_BRAKE_CONFIG.maxSnapshotAgeMs)),
  };
}

const validPct = (value) => Number.isFinite(value) && value >= 0 && value <= 100;

function readCachedQuotaSnapshot(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) {
      snapshotCache.delete(filePath);
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const hit = snapshotCache.get(filePath);
    if (hit && hit.raw === raw) return hit.data;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || (parsed.family && parsed.family !== 'gemini')) return null;
    // A missing or corrupt percentage (notably null) must not become 0%.
    if (!validPct(parsed.fiveHourPct) || !validPct(parsed.weeklyPct)) return null;
    const fetchedAt = Number(parsed.fetchedAt ?? parsed.updatedAt ?? fs.statSync(filePath).mtimeMs);
    if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return null;
    const data = {
      source: 'client-ls',
      fiveHourPct: parsed.fiveHourPct,
      weeklyPct: parsed.weeklyPct,
      fetchedAt,
    };
    snapshotCache.set(filePath, { raw, data });
    if (snapshotCache.size > 16) {
      const oldest = snapshotCache.keys().next().value;
      if (oldest !== undefined) snapshotCache.delete(oldest);
    }
    return data;
  } catch {
    return null;
  }
}

function readSubscriptionQuota(api, model, nowMs, maxAgeMs, snapshotFile) {
  const fresh = s => Number.isFinite(s?.fetchedAt) && s.fetchedAt > 0 &&
    s.fetchedAt <= nowMs && nowMs - s.fetchedAt <= maxAgeMs;
  try {
    const cli = api?.getSubscriptionQuota?.(model);
    if (cli?.source === 'agy-cli' && fresh(cli)) {
      const fiveHourPct = validPct(cli.fiveHourPct) ? cli.fiveHourPct : null;
      const weeklyPct = validPct(cli.weeklyPct) ? cli.weeklyPct : null;
      // Never splice different sources or use one window for both thresholds.
      if (fiveHourPct !== null || weeklyPct !== null) {
        return { source: 'agy-cli', fiveHourPct, weeklyPct, fetchedAt: cli.fetchedAt };
      }
    }
  } catch { /* The optional CLI cache may be unavailable. */ }
  // The plugin's older untagged two-window file is Gemini-only. A non-Gemini
  // or unrecognised explicit model cannot inherit the default Gemini budget.
  if (model && (!/(?:^|[/:\s])gemini(?:$|[-_.\d\s])/i.test(model) || /argon|claude|gpt|openai|anthropic/i.test(model))) return null;
  const legacy = readCachedQuotaSnapshot(snapshotFile);
  return fresh(legacy) ? legacy : null;
}

// Synchronous and side-effect-free with respect to model turns. Only the
// selected subscription route can consult the account's cached percentages.
export function evaluateChatQuotaBrake({
  api = null, cfg = null, key = '', route = null,
  stateDir = '', snapshotFile = '', nowMs = Date.now(), config = null,
} = {}) {
  const limits = normalizeQuotaBrakeConfig(config ?? cfg?.socialV2?.wake?.quotaBrake);
  const result = {
    active: false, reason: '', status: 'unknown', source: '',
    fetchedAt: null, fiveHourPct: null, weeklyPct: null,
  };
  const useFive = limits.fiveHourMinPct > 0;
  const useWeek = limits.weeklyMinPct > 0;
  if (!limits.enabled || (!useFive && !useWeek)) return { ...result, status: 'disabled' };
  const selected = route ?? resolveQuotaBrakeRoute(api, cfg, key);
  if (selected.next !== 'account') return { ...result, status: 'not_applicable' };
  const dir = stateDir || cfg?.stateDir;
  const file = snapshotFile || (dir ? path.join(String(dir), 'quota-sense', 'snapshot.json') : '');
  const model = selected.resolvedModel || api?.defaultModel || cfg?.agy?.model || '';
  const snap = readSubscriptionQuota(api, model, nowMs, limits.maxSnapshotAgeMs,
    file ? path.resolve(file) : '');
  if (!snap) return result;
  const { fiveHourPct, weeklyPct } = snap;
  const five = useFive && fiveHourPct !== null;
  const week = useWeek && weeklyPct !== null;
  if (!five && !week) return result;
  if (five && fiveHourPct <= limits.fiveHourMinPct) {
    return { ...snap, active: true, status: 'low', reason: `5小时额度偏低 (${fiveHourPct}% <= ${limits.fiveHourMinPct}%)` };
  }
  if (week && weeklyPct <= limits.weeklyMinPct) {
    return { ...snap, active: true, status: 'low', reason: `周额度偏低 (${weeklyPct}% <= ${limits.weeklyMinPct}%)` };
  }
  const status = ((useFive && !five) || (useWeek && !week)) ? 'partial' : 'healthy';
  return { ...snap, active: false, reason: '', status };
}

// Retain the upstream shape for consumers that compare the result exactly.
export function evaluateQuotaBrake({
  stateDir = '', snapshotFile = '', config = null, nowMs = Date.now(), next = 'account',
} = {}) {
  const { active, reason, fiveHourPct, weeklyPct } = evaluateChatQuotaBrake({
    stateDir, snapshotFile, config, nowMs, route: { next, resolvedModel: '' },
  });
  return fiveHourPct == null && weeklyPct == null
    ? { active, reason }
    : { active, reason, fiveHourPct, weeklyPct };
}
