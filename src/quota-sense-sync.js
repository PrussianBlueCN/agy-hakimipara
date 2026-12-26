/**
 * 基米 · 额度自知 (`quota-sense`) 宿主侧跨平台实时额度快照桥接器 (src/quota-sense-sync.js)
 *
 * 直接复用宿主已连接的本机 Antigravity Language Server (`RetrieveUserQuotaSummary`)，
 * 提取 `gemini-5h` 与 `gemini-weekly` 实时剩余比例及北京时间/英国时间重置时刻，
 * 原子同步至宿主 `<stateDir>/quota-sense/snapshot.json` 与插件沙箱
 * `<sandboxHomeDir>/.gemini/agy-hakimipara/state/quota-sense/snapshot.json`。
 * 让 `quota-sense` 在 Windows / macOS / Linux 免 `systemd`、免安装 `agy` CLI 开箱即用。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  callClientLsRpc as defaultCallClientLsRpc,
  discoverClientLanguageServer as defaultDiscoverClientLs,
} from './client-ls-runner.js';

const fmtUk = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Europe/London',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const fmtCn = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formatQuotaSensePercent(frac) {
  const p = Number(frac) * 100;
  if (!Number.isFinite(p) || p <= 0) return { pct: 0, text: '0' };
  if (p < 0.001) return { pct: p, text: '不到 0.001' };
  return { pct: Number(p.toFixed(3)), text: p.toFixed(p < 1 ? 3 : 2) };
}

function clampFraction(val) {
  if (typeof val !== 'number' && !(typeof val === 'string' && val.trim())) return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function formatResetPair(isoStr) {
  const ts = Date.parse(String(isoStr || '').trim());
  if (!Number.isFinite(ts)) return { iso: '', uk: '待定', cn: '待定' };
  const d = new Date(ts);
  return {
    iso: d.toISOString(),
    uk: fmtUk.format(d),
    cn: fmtCn.format(d),
  };
}

function atomicWriteSnapshotJson(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) return false;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    return true;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function readExistingSnapshotSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.family && parsed.family !== 'gemini') return null;
    if (![parsed.fiveHourPct, parsed.weeklyPct].every(v => Number.isFinite(v) && v >= 0 && v <= 100)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readRefreshReqTimestamp(quotaDirs) {
  let latest = 0;
  for (const dir of quotaDirs) {
    const reqFile = path.join(dir, 'refresh.req');
    try {
      if (!fs.existsSync(reqFile)) continue;
      const raw = Number(String(fs.readFileSync(reqFile, 'utf8')).trim());
      const st = fs.statSync(reqFile);
      const ts = Number.isFinite(raw) && raw > 0 ? raw : st.mtimeMs;
      if (ts > latest) latest = ts;
    } catch {}
  }
  return latest;
}

export function resolveQuotaSenseDirs({ stateDir = '', sandboxHomeDir = '' } = {}) {
  const dirs = [];
  if (stateDir) {
    dirs.push(path.join(path.resolve(String(stateDir)), 'quota-sense'));
  }
  const sbHome = sandboxHomeDir
    ? path.resolve(String(sandboxHomeDir))
    : (stateDir ? path.join(path.resolve(String(stateDir)), 'plugin-sandbox-home') : '');
  if (sbHome) {
    dirs.push(path.join(sbHome, '.gemini', 'agy-hakimipara', 'state', 'quota-sense'));
  }
  return [...new Set(dirs)];
}

export function buildQuotaSenseSnapshotFromRpc(rawResp, nowMs = Date.now()) {
  const root = rawResp?.response || rawResp || {};
  // quota-sense 1.x presents both percentages as Gemini. Skip the write if
  // either bucket is missing rather than duplicating a window or another family.
  const buckets = new Map();
  for (const group of (Array.isArray(root.groups) ? root.groups : [])) {
    const gName = String(group?.displayName || '');
    for (const b of (Array.isArray(group?.buckets) ? group.buckets : [])) {
      const remaining = clampFraction(b?.remainingFraction ?? b?.remaining_fraction);
      if (remaining == null) continue;
      const id = String(b?.bucketId || b?.bucket_id || b?.id || '').trim().toLowerCase();
      const label = id + ' ' + gName;
      if (!/gemini/i.test(label) || /argon|claude|gpt|anthropic|openai|third/i.test(label)) continue;
      const byId = /(?:^|[-_.:])(5h|weekly)$/.exec(id)?.[1] || '';
      const declared = String(b?.window || '').trim().toLowerCase();
      if (byId && declared && byId !== declared) continue;
      const window = declared || byId;
      if (window !== '5h' && window !== 'weekly') continue;
      const resetTime = String(b?.resetTime || b?.reset_time || '').trim();
      const canonical = id === 'gemini-' + window;
      const prev = buckets.get(window);
      if (prev && prev.canonical && !canonical) continue;
      if (prev && prev.canonical === canonical && (prev.remaining !== remaining || prev.resetTime !== resetTime)) {
        prev.ambiguous = true;
        continue;
      }
      if (!prev || !prev.canonical && canonical) buckets.set(window, { canonical, remaining, resetTime });
    }
  }
  const b5 = buckets.get('5h');
  const bw = buckets.get('weekly');
  if (!b5 || !bw || b5.ambiguous || bw.ambiguous) return null;

  const f5 = formatQuotaSensePercent(b5.remaining);
  const fw = formatQuotaSensePercent(bw.remaining);
  const r5 = formatResetPair(b5.resetTime);
  const rw = formatResetPair(bw.resetTime);

  return {
    family: 'gemini',
    fiveHourPct: f5.pct,
    fiveHourText: f5.text,
    fiveHourResetIso: r5.iso || b5.resetTime || '',
    fiveHourUk: r5.uk,
    fiveHourCn: r5.cn,
    weeklyPct: fw.pct,
    weeklyText: fw.text,
    weeklyResetIso: rw.iso || bw.resetTime || '',
    weeklyUk: rw.uk,
    weeklyCn: rw.cn,
    updatedAt: nowMs,
    source: 'RetrieveUserQuotaSummary',
  };
}

const inflightByStateDir = new Map();

export async function syncQuotaSenseSnapshots({
  stateDir = '',
  sandboxHomeDir = '',
  homeDir = undefined,
  endpoint = null,
  discoverClientLanguageServer = defaultDiscoverClientLs,
  callClientLsRpc = defaultCallClientLsRpc,
  fetchImpl = fetch,
  force = false,
  maxAgeMs = 60_000,
  nowFn = () => Date.now(),
} = {}) {
  const quotaDirs = resolveQuotaSenseDirs({ stateDir, sandboxHomeDir });
  if (quotaDirs.length === 0) return { ok: false, reason: 'no_state_dir', snapshot: null };

  const nowMs = nowFn();
  const refreshReqAt = readRefreshReqTimestamp(quotaDirs);
  const existingSnapshots = quotaDirs.map((d) => readExistingSnapshotSafe(path.join(d, 'snapshot.json')));
  const allPresentAndFresh = !force
    && existingSnapshots.every((s) => (
      s
      && Number(s.updatedAt) > 0
      && (nowMs - Number(s.updatedAt)) < maxAgeMs
      && Number(s.updatedAt) >= refreshReqAt
    ));
  if (allPresentAndFresh) {
    return { ok: true, cached: true, snapshot: existingSnapshots[0], paths: quotaDirs.map((d) => path.join(d, 'snapshot.json')) };
  }

  const lockKey = quotaDirs.join('|');
  if (!force && inflightByStateDir.has(lockKey)) {
    return inflightByStateDir.get(lockKey);
  }

  const task = (async () => {
    try {
      const ep = endpoint || await discoverClientLanguageServer?.({ force: false, fetchImpl, ...(homeDir ? { homeDir } : {}) });
      if (!ep?.address) return { ok: false, reason: 'ls_unavailable', snapshot: existingSnapshots.find(Boolean) || null };

      const resp = await callClientLsRpc(
        ep,
        'exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
        {},
        3000,
        fetchImpl,
      );
      const snap = buildQuotaSenseSnapshotFromRpc(resp, nowFn());
      if (!snap) return { ok: false, reason: 'empty_buckets', snapshot: existingSnapshots.find(Boolean) || null };

      const writtenPaths = [];
      for (const dir of quotaDirs) {
        const fp = path.join(dir, 'snapshot.json');
        if (atomicWriteSnapshotJson(fp, snap)) writtenPaths.push(fp);
        const reqFp = path.join(dir, 'refresh.req');
        try { if (fs.existsSync(reqFp)) fs.unlinkSync(reqFp); } catch {}
      }
      return { ok: true, cached: false, snapshot: snap, paths: writtenPaths };
    } catch (err) {
      return {
        ok: false,
        reason: 'rpc_error',
        error: String(err?.message || err).slice(0, 160),
        snapshot: existingSnapshots.find(Boolean) || null,
      };
    }
  })().finally(() => {
    if (inflightByStateDir.get(lockKey) === task) inflightByStateDir.delete(lockKey);
  });

  inflightByStateDir.set(lockKey, task);
  return task;
}
