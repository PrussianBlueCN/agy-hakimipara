import { isHeartData, mergeHeart } from './heart-persona.js';

const object = v => v && typeof v === 'object' && !Array.isArray(v);
const invalid = () => Object.assign(new Error('成长档案格式异常，已保留原文。'), { code: 'HEART_ARCHIVE_INVALID' });
const conflict = () => Object.assign(new Error('发现并存或已变化的成长档案。'), { code: 'HEART_ARCHIVE_CONFLICT' });
export const canonicalScope = scope => /^(private|group):/.test(scope) ? 'qq:' + scope : scope;
const alias = scope => scope.replace(/^qq:/, '');

export function decodeGrowth(raw) {
  let s;
  try { s = JSON.parse(raw); } catch { throw invalid(); }
  if (!object(s) || typeof s.enabled !== 'boolean' || !Array.isArray(s.blocked)
    || !Array.isArray(s.history) || !object(s.evidence) || !Object.values(s.evidence).every(Array.isArray)
    || (s.samples != null && !Array.isArray(s.samples)) || (s.last && !Array.isArray(s.last.topics))
    || (Object.hasOwn(s, 'heart') && !isHeartData(s.heart))) throw invalid();
  return s;
}

// Resolve aliases against the DB on every operation. Never cache live state
// across requests, including after an erasure or an owner change.
export function createGrowthStore(db, { archive, owners, ice }) {
  const source = new WeakMap();
  function locate(scope) {
    const key = canonicalScope(scope);
    const rows = db.prepareCached('SELECT scope,state FROM personality_growth WHERE scope IN (?,?)')
      .all(key, alias(key));
    if (rows.length > 1) throw conflict();
    return rows[0] || { scope, state: null };
  }
  function read(scope, now = Date.now()) {
    const row = locate(scope);
    let s = row.state === null ? null : decodeGrowth(row.state);
    if (/^(?:(?:qq|wechat):)?private:/.test(scope) && !s?.heart) {
      const legacy = archive.readLegacy(row.scope);
      if (s || legacy?.session) s = mergeHeart(s, legacy?.session, now, legacy?.config);
    }
    if (s) source.set(s, row);
    return s;
  }
  function write(scope, s, raw, change) {
    const before = source.get(s) || { scope, state: null };
    if (canonicalScope(before.scope) !== canonicalScope(scope)) throw conflict();
    archive.withWrite(before.scope, () => {
      const row = locate(scope);
      if (row.state !== before.state || row.scope !== before.scope) throw conflict();
      if (ice && canonicalScope(scope).startsWith('qq:group:')) {
        if (raw === null) ice.clear(scope);
        else if (change && ['撤销', '停用', '恢复'].includes(change.action)) ice.forget(scope, change.key);
      }
      if (raw === null) db.prepareCached('DELETE FROM personality_growth WHERE scope=?').run(row.scope);
      else db.prepareCached(
        'INSERT INTO personality_growth(scope,state) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET state=excluded.state',
      ).run(row.scope, raw);
    });
  }
  function save(scope, s, change) {
    const raw = JSON.stringify(s);
    decodeGrowth(raw);
    write(scope, s, raw, change);
  }
  function remove(scope, s) {
    if (s) write(scope, s, null);
  }
  function scopes() {
    const rows = db.prepareCached('SELECT scope FROM personality_growth ORDER BY scope').all();
    const found = new Set(rows.map(r => canonicalScope(r.scope)));
    for (const scope of owners()) if (!found.has(scope)) rows.push({ scope });
    return rows;
  }
  // Only invoked inside the explicit, private, cascading profile deletion.
  function purgePrivateHeart(scope) {
    if (!/^(?:(?:qq|wechat):)?private:\d{5,24}$/.test(scope)) return;
    archive.purge(scope);
    db.prepareCached('DELETE FROM personality_growth WHERE scope IN (?,?)')
      .run(canonicalScope(scope), alias(scope));
  }
  return { read, save, remove, scopes, purgePrivateHeart };
}
