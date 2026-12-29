import { resolveRelationshipToneContext, resolveAffectionStage, resolveCompositeRelationshipProfile } from '../affection-system.js';
import { evaluateRelationship, qualityEntry, qualityLabel, relationshipScores } from './relationship-quality.js';

// Score, deduplication state and explanation are one unit, even during a
// nested write by the message recorder. A failure must never lose the audit.
export function withRelationshipWrite(db, fn) {
  db.exec('SAVEPOINT relationship_decision');
  try {
    const result = fn();
    db.exec('RELEASE relationship_decision');
    return result;
  } catch (e) {
    db.exec('ROLLBACK TO relationship_decision; RELEASE relationship_decision');
    throw e;
  }
}

export function createRelationshipLedger({
  db, getMoodState, getAffectionConfig, resolveTargetMember, resolveQualityRow,
  insertAffectionLog, formatProfileScope, isMergedUser, isMergedOwner, isWechatGroupId,
  syncUserAffectionRows, writeAudit,
}) {
  function record({ gid, uid, nickname, source, quality, nowMs }) {
    const { kind, status, reasons, before, after, requested } = quality;
    const stage = resolveAffectionStage(after.affinity);
    const appliedDelta = Math.round((after.affinity - before.affinity) * 10) / 10;
    const scope = formatProfileScope(gid, uid);
    const damperNote = reasons.join('，');
    const reason = qualityLabel(kind);
    const damped = status !== 'applied';
    const rawDelta = requested?.affinity ?? appliedDelta;
    insertAffectionLog({
      scope, groupId: gid, userId: uid, nickname, source, rawDelta, appliedDelta,
      beforeScore: before.affinity, afterScore: after.affinity,
      stageKey: stage.key, stageLabel: stage.label,
      reason, damped, damperNote, quality, nowMs,
    });
    if (status !== 'skipped' && kind !== 'activity') {
      writeAudit('affection', 'profile', scope, uid,
        [reason, '好感 ' + before.affinity + ' → ' + after.affinity,
          '信任 ' + before.trust + ' → ' + after.trust,
          '亲密 ' + before.intimacy + ' → ' + after.intimacy, damperNote].filter(Boolean).join('，'), nowMs);
    }
    return { rawDelta, appliedDelta, stage, damped, damperNote, reason };
  }
  function recordFamiliarityLog({ groupId: gid, userId: uid, nickname, before, after, nowMs }) {
    const quality = qualityEntry('activity', relationshipScores(before), relationshipScores(after));
    if (quality.before.familiarity === 0 && quality.after.familiarity > 2) {
      quality.initialFamiliarity = quality.after.familiarity - 2;
      quality.reasons.push('其中 ' + quality.initialFamiliarity + ' 点来自既有互动天数');
    }
    if (quality.status !== 'skipped') record({ gid, uid, nickname, source: 'activity', quality, nowMs });
  }
  function applyQualityDecision(input) {
    return withRelationshipWrite(db, () => {
      const target = resolveTargetMember(input);
      if (!target?.cur || target.uid.startsWith('name:')) return { ok: false, skipped: true, error: 'target_not_found' };
      const { gid, uid, nickname, cur } = target;
      const wc = isWechatGroupId(gid);
      const merged = isMergedUser(uid, wc);
      const row = (merged && resolveQualityRow(uid, gid)) || cur;
      const { nowMs, source } = input;
      let moodValence = 0;
      try { moodValence = Number(getMoodState?.()?.valence) || 0; } catch {}
      const { quality, limits } = evaluateRelationship({
        ...input, row, groupId: gid, userId: uid, config: getAffectionConfig(), moodValence,
      });
      const { before, after, status } = quality;
      const saved = { ...row };
      if (limits) {
        // Share scores only for explicitly linked identities. Never copy model
        // text, nicknames, quotations or details about the underlying dispute.
        saved.relationship_limits_json = limits;
        if (status !== 'skipped') saved.affinity_updated_at = nowMs;
        Object.assign(saved, after);
        db.prepareCached(`UPDATE member_profiles SET affinity = ?, trust = ?, intimacy = ?,
          affinity_updated_at = ?, relationship_limits_json = ?
          WHERE group_id = ? AND user_id = ?`).run(after.affinity, after.trust, after.intimacy,
          saved.affinity_updated_at, limits, gid, uid);
        if (merged) syncUserAffectionRows(uid, saved, gid);
      }
      const result = record({ gid, uid, nickname, source, quality, nowMs });
      const beforeStage = resolveAffectionStage(before.affinity);
      const locked = Boolean(row.affinity_locked);
      return {
        ...result, ok: !locked, skipped: status === 'skipped', locked,
        groupId: gid, userId: uid, nickname, quality,
        beforeScore: before.affinity, afterScore: after.affinity, trust: after.trust,
        intimacy: after.intimacy, familiarity: after.familiarity, beforeStage,
        afterStage: result.stage, stageChanged: beforeStage.key !== result.stage.key,
        compositeProfile: resolveCompositeRelationshipProfile({
          ...after, ...resolveRelationshipToneContext(saved, nowMs),
        }),
        isOwnerMerged: isMergedOwner(uid, wc), isAffectionMerged: merged,
      };
    });
  }
  return { recordFamiliarityLog, applyQualityDecision };
}
