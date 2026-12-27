import { memoryTextDigest } from './erasure-guards.js';
import { normalizeClaimContent } from './memory-v3-intelligence.js';

export const PENDING_CLAIM_TTL_MS = 30 * 86_400_000;
const AUTOMATIC_SOURCES = new Set([
  'agent', 'member_llm', 'member_rule', 'sleep_llm', 'auto_supersede', 'desktop_pet',
]);
const pending = () => ({ ok: false, pending: true, reason: 'pending_verification' });

export function prunePendingClaims(db, nowMs = Date.now()) {
  db.prepareCached('DELETE FROM memory_pending_claims WHERE created_at <= ?').run(nowMs - PENDING_CLAIM_TTL_MS);
}

// Old bare QQ scopes and explicit QQ scopes refer to the same conversation.
function claimScope(scope) {
  return /^(?:group|private):/.test(scope) ? 'qq:' + scope : scope;
}

function claimMatch(row) {
  return [claimScope(row.scope), row.owner_uid, row.visibility, row.fact_key, memoryTextDigest(normalizeClaimContent(row.content))];
}
const MATCH = `scope=? AND owner_uid=? AND visibility=?
  AND ((fact_key<>'' AND fact_key=?) OR claim_key=?)`;

export function hasPendingClaim(db, row, nowMs) {
  return Boolean(db.prepareCached(`SELECT 1 FROM memory_pending_claims
    WHERE ${MATCH} AND created_at > ? AND created_at <= ? LIMIT 1`)
    .get(...claimMatch(row), nowMs - PENDING_CLAIM_TTL_MS, nowMs));
}

export function clearPendingClaims(db, row, erase = false) {
  const args = claimMatch(row);
  // Erasing a fact also forgets associated suggestions. A later automatic
  // summary cannot recreate those suggestions from the original messages.
  if (erase) {
    db.prepareCached(`INSERT OR IGNORE INTO memory_fact_erasure(scope,owner_uid,visibility,digest)
      SELECT scope,owner_uid,visibility,'pending:' || claim_key FROM memory_pending_claims WHERE ${MATCH}`)
      .run(...args);
  }
  db.prepareCached(`DELETE FROM memory_pending_claims WHERE ${MATCH}`).run(...args);
}

// This is called before similarity matching, fact hooks, FTS and supersession.
// A later model paraphrase without speaker evidence is not a confirmation.
export function checkPendingClaim(db, row, {
  scopes, source, kind, level, isDirectSelfReport, nowMs, ownerQq, ownerUid,
}) {
  const automatic = AUTOMATIC_SOURCES.has(source) || kind === 'llm_sleep' || typeof isDirectSelfReport === 'boolean';
  if (!automatic) return null;
  if (level === 'joke') return { ok: false, reason: 'joke_not_a_fact' };
  if (level !== 'inferred') {
    if (isDirectSelfReport === true) return null;
    return hasPendingClaim(db, row, nowMs) ? pending() : null;
  }

  const [scope, uid, visibility, key, digest] = claimMatch(row);
  const match = /^(qq|wechat):(group|private):([1-9]\d{0,23})$/.exec(scope);
  const pet = scope === 'desktop:pet' && uid === ownerQq;
  if ((typeof ownerUid !== 'string' && !(Number.isSafeInteger(ownerUid) && ownerUid > 0))
    || (!match && !pet) || !/^[1-9]\d{0,23}$/.test(uid) || !digest
    || (match?.[2] === 'private' && uid !== match[3])) {
    return { ok: false, reason: 'claim_owner_unknown' };
  }
  if (row.no_inject || (match?.[2] === 'group' && visibility !== 'public')) {
    return { ok: false, reason: 'claim_not_visible' };
  }
  if (match) {
    const gid = (match[1] === 'wechat' ? 'wechat:' : '') + (match[2] === 'private' ? 'private' : match[3]);
    if (db.prepareCached(`SELECT 1 FROM profile_deletion_barriers
      WHERE group_id=? AND user_id=? AND deleted_at>=?`).get(gid, uid, nowMs)) {
      return { ok: false, reason: 'explicitly_removed_fact' };
    }
  }
  const holders = scopes.map(() => '?').join(',');
  const owner = `scope IN (${holders}) AND owner_uid=? AND visibility=?`;
  const erased = db.prepareCached(`SELECT 1 FROM memory_fact_erasure
    WHERE ${owner} AND digest IN (?,?,?) LIMIT 1`)
    .get(...scopes, uid, visibility, memoryTextDigest(row.content), digest, 'pending:' + digest);
  if (erased) return { ok: false, reason: 'explicitly_removed_fact' };
  const hidden = db.prepareCached(`SELECT fact_key, content FROM memory_facts WHERE ${owner}
    AND (no_inject=1 OR (archived=1 AND superseded_by=0))`).all(...scopes, uid, visibility);
  if (hidden.some(f => (key && key === f.fact_key) || memoryTextDigest(normalizeClaimContent(f.content)) === digest)) {
    return { ok: false, reason: 'claim_not_visible' };
  }

  // Repetition is not corroboration. Keep the original creation time so a
  // repeated rumour cannot extend the confirmation window.
  prunePendingClaims(db, nowMs);
  db.prepareCached(`INSERT INTO memory_pending_claims
      (scope,owner_uid,visibility,fact_key,content,claim_key,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(scope,owner_uid,visibility,claim_key)
    DO UPDATE SET updated_at=MAX(updated_at,excluded.updated_at),
      fact_key=CASE WHEN fact_key='' THEN excluded.fact_key ELSE fact_key END`)
    .run(scope, uid, visibility, key, row.content, digest, nowMs, nowMs);
  return pending();
}
