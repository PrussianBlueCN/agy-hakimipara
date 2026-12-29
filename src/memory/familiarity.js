import { getAffectionBeijingDate } from '../affection-system.js';
import { memoryTextDigest } from './erasure-guards.js';
import { safeParseJsonObj } from './profile-json.js';
import { withRelationshipWrite } from './relationship-ledger.js';
import { isNumericUserUid, isWechatGroupId } from './sqlite-identity-and-epochs.js';
import { TRIVIAL_NOISE_RE } from './text-and-member-heuristics.js';

const DAY = 86_400_000;
const ROUND_GAP = 10 * 60_000;
const DAILY_ROUNDS = 3;

function turnDigest(text) {
  // CQ placeholders, stickers, short acknowledgements and commands do not
  // establish a new conversation. Never persist a copy of the message here.
  const plain = text.replace(/\[[^\]]{1,160}\]/gu, '').replace(/@\S+/gu, '').trim();
  if (/^[./!！]/u.test(plain) || TRIVIAL_NOISE_RE.test(plain)) return '';
  const letters = plain.match(/\p{L}/gu);
  return letters?.length >= 4 ? memoryTextDigest(plain) : '';
}

function nextFamiliarity(db, before, event, enabled) {
  const { groupId, userId, nowMs, source, eventId, sourceSentAt, text, historical } = event;
  const score = Number(before.familiarity) || 0;
  let stateJson = before.familiarity_state_json || '{}';
  // Freeze a conservative estimate once. Later noise, locked periods and
  // disabled periods must not increase the initial estimate retroactively.
  if (!score && stateJson === '{}') {
    const sameDay = before.last_interaction_date === getAffectionBeijingDate(nowMs);
    const seed = Math.min(20, Math.max(0, (Number(before.streak_days) || 0) - Number(sameDay)));
    stateJson = JSON.stringify({ seed });
  }
  const unchanged = { score, stateJson };
  if (!enabled || historical || !text || before.affinity_locked || score >= 100 || !isNumericUserUid(userId)) return unchanged;
  const state = safeParseJsonObj(stateJson);
  const lastAt = Number(state.lastAt) || 0;
  if ((lastAt && nowMs - lastAt < ROUND_GAP) || getAffectionBeijingDate(nowMs) < before.last_interaction_date
    || (sourceSentAt > 0 && nowMs - sourceSentAt > DAY)) return unchanged;
  const turns = lastAt && getAffectionBeijingDate(lastAt) === getAffectionBeijingDate(nowMs) && Array.isArray(state.turns)
    ? state.turns : [];
  if (turns.length >= DAILY_ROUNDS) return unchanged;
  const digest = turnDigest(text);
  if (!digest || turns.includes(digest)) return unchanged;
  if (source && db.prepareCached(`SELECT 1 FROM raw_events
    WHERE relationship_source = ? AND group_id = ? AND user_id = ? AND id < ? LIMIT 1`)
    .get(source, groupId, userId, eventId)) return unchanged;
  const seed = score ? 0 : Math.max(0, Math.min(20, Number(state.seed) || 0));
  return {
    score: Math.min(100, score + seed + (turns.length ? 1 : 2)),
    stateJson: JSON.stringify({ lastAt: nowMs, turns: [...turns, digest] }),
  };
}

// Keep the existing per-chat activity counters, but never run passive
// affection, trust, intimacy, streak rewards or inactivity penalties here.
export function createFamiliarityActivity({
  db, stmtUpsertActivity, getAffectionConfig, isMergedUser, resolveQualityRow, syncUserAffectionRows, recordFamiliarityLog,
}) {
  // No diary, imprint, nickname, manual note or other free-form profile text
  // participates in this path, even when the person's scores are linked.
  const profile = db.prepareCached(`SELECT affinity, trust, intimacy, affinity_locked, affinity_updated_at,
    familiarity, familiarity_state_json, relationship_limits_json, streak_days, last_interaction_date,
    first_met_at, last_seen_at, updated_at FROM member_profiles WHERE group_id = ? AND user_id = ?`);
  return function recordQualityActivity(event) {
    const { groupId, userId, nickname, nowMs, messages = 1, interactions = 0 } = event;
    // The initial history import already owns a transaction.
    return withRelationshipWrite(db, () => {
      const merged = isMergedUser(userId, isWechatGroupId(groupId));
      const local = profile.get(groupId, userId);
      const before = (merged && resolveQualityRow(userId, groupId)) || local || {};
      const eligible = getAffectionConfig().enabled && nowMs >= (Number(local?.last_seen_at) || 0);
      const { score, stateJson } = nextFamiliarity(db, before, event, eligible);
      const today = getAffectionBeijingDate(nowMs);
      const last = String(before.last_interaction_date || '');
      const streak = Math.max(0, Number(before.streak_days) || 0);
      const nextStreak = last >= today ? streak : (last === getAffectionBeijingDate(nowMs - DAY) ? streak + 1 : 1);
      stmtUpsertActivity.run(groupId, userId, nickname, interactions, 0, 0, nowMs,
        Math.max(nowMs, Number(local?.updated_at) || 0), 0, 0, 0);
      // Only fixed schema keys belong here. During a burst most messages need
      // just the local counter update above, not a rewrite of every linked copy.
      const snapshot = {
        first_met_at: Math.min(Number(local?.first_met_at) || Infinity, nowMs),
        streak_days: nextStreak, last_interaction_date: last > today ? last : today,
        familiarity: score, familiarity_state_json: stateJson,
        relationship_limits_json: before.relationship_limits_json || '{}',
        affinity: before.affinity ?? 0, trust: before.trust ?? 0, intimacy: before.intimacy ?? 0,
        affinity_locked: before.affinity_locked ? 1 : 0,
        affinity_updated_at: before.affinity_updated_at ?? 0,
      };
      const columns = Object.keys(snapshot);
      if (local && messages === 1 && columns.every(name => local[name] === snapshot[name])) return;
      db.prepareCached(`UPDATE member_profiles SET msg_count = MAX(msg_count, ?),
        ${columns.map(name => name + ' = ?').join(', ')} WHERE group_id = ? AND user_id = ?`)
        .run(messages, ...Object.values(snapshot), groupId, userId);
      const changed = score !== (Number(before.familiarity) || 0);
      if (merged || changed) {
        const after = profile.get(groupId, userId);
        if (merged) syncUserAffectionRows(userId, after, groupId);
        if (changed) recordFamiliarityLog({ groupId, userId, nickname, before, after, nowMs });
      }
    });
  };
}
