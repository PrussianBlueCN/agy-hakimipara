import { createHash } from 'node:crypto';
import {
  computeAntiSpamMultiplier, computeDampedAffectionDelta, computeMoodMultiplier,
  getAffectionBeijingDate, roundAffectionScore, roundDimensionScore,
} from '../affection-system.js';
import { safeParseJsonObj } from './profile-json.js';
import { RELATIONSHIP_REPLAY_MS } from '../relationship-event-inputs.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DISPUTE = 20 * MINUTE;
const EVENT_LABELS = Object.freeze({
  kindness: '明确的善意', support: '具体帮助', respect: '尊重边界',
  kept_promise: '实际履约', shared_experience: '共同经历', apology: '主动道歉',
  hurt: '明确冒犯', escalation: '冲突明显升级', broken_promise: '明确失信',
  neutral: '日常交流', ambiguous: '情境不明', banter: '善意玩笑',
  activity: '有效互动', manual: '手动调整', lock: '锁定', unlock: '解除锁定',
});
const NEGATIVE = new Set(['hurt', 'escalation', 'broken_promise']);
const POSITIVE = new Set(['kindness', 'support', 'respect', 'kept_promise', 'shared_experience', 'apology']);
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const tenth = v => Math.round(v * 10) / 10 || 0;
const numeric = v => Number.isFinite(Number(v)) ? tenth(Math.min(100, Math.max(-100, Number(v)))) : 0;
const elapsed = (at, then, duration) => Number(then) > 0 && at >= then && at - then < duration;

export function relationshipScores(row) {
  return {
    affinity: roundAffectionScore(row?.affinity),
    trust: roundDimensionScore(row?.trust),
    intimacy: roundDimensionScore(row?.intimacy),
    familiarity: roundDimensionScore(row?.familiarity),
  };
}

export function qualityEntry(kind, before, after, reasons = []) {
  const changed = Object.keys(before).some(k => before[k] !== after[k]);
  const status = changed || ['lock', 'unlock', 'manual'].includes(kind)
    ? (reasons.length ? 'limited' : 'applied') : 'skipped';
  return { kind, status, reasons, before, after };
}
export function qualityLabel(kind) {
  return Object.hasOwn(EVENT_LABELS, kind) ? EVENT_LABELS[kind] : EVENT_LABELS.ambiguous;
}

// Keep the safeguards on the profile, independent of the size or retention of
// the visible audit log. Only opaque event fingerprints and counters are needed.
export function evaluateRelationship({
  row, groupId, userId, config, moodValence, eventKind, eventId, isFriendlyBanter,
  delta, trustDelta, intimacyDelta, nowMs,
}) {
  const before = relationshipScores(row);
  const after = { ...before };
  const state = safeParseJsonObj(row?.relationship_limits_json);
  const reasons = [];
  const negative = NEGATIVE.has(eventKind);
  const positive = POSITIVE.has(eventKind);
  const kind = isFriendlyBanter || eventKind === 'banter' ? 'banter'
    : negative || positive || eventKind === 'neutral' ? eventKind : 'ambiguous';
  const raw = numeric(delta);
  const requested = { affinity: raw, trust: numeric(trustDelta), intimacy: numeric(intimacyDelta) };
  const done = (reason, save = false) => {
    if (reason) reasons.push(reason);
    if (save) state.updatedAt = nowMs;
    return {
      quality: { ...qualityEntry(kind, before, after, reasons), requested },
      limits: save ? JSON.stringify(state) : null,
    };
  };
  if (row?.affinity_locked) return done('档案已锁定');
  const id = typeof eventId === 'string' || Number.isSafeInteger(eventId) ? String(eventId).trim() : '';
  if (!id || id.length > 256) return done('缺少可靠的原消息标识');
  if (nowMs < (Number(state.updatedAt) || 0)) return done('忽略乱序事件');
  const scope = digest(groupId, userId);
  const key = digest(scope, id);
  const seen = Array.isArray(state.seen) ? state.seen.filter(e => elapsed(nowMs, e?.at, RELATIONSHIP_REPLAY_MS)) : [];
  if (seen.some(e => e.id === key)) return done('同一条消息已处理');
  // Retain effective decisions through a flood of suppressed attempts.
  const remember = (reason = '') => {
    const changed = Object.keys(before).some(k => before[k] !== after[k]);
    seen.push({ id: key, at: nowMs, applied: changed });
    state.seen = [...seen.filter(e => e.applied).slice(-128), ...seen.filter(e => !e.applied).slice(-32)];
    return done(reason, true);
  };
  if (kind === 'banter') return remember('玩笑不计分');
  if (kind === 'ambiguous') return remember('没有明确的相处事件');
  if (kind === 'neutral') return remember('普通交流只影响熟悉度');
  const date = getAffectionBeijingDate(nowMs);
  const daily = state.daily?.date === date ? state.daily
    : { date, gains: 0, drops: 0, positive: 0, negative: 0, trust: 0, intimacy: 0 };
  state.daily = daily;
  // Concurrent conversations must not reset another chat's cooldown or let
  // an apology in one chat heal an unrelated incident in a different one.
  const disputes = Array.isArray(state.disputes)
    ? state.disputes.filter(d => elapsed(nowMs, d?.lastAt, 2 * DAY)) : [];
  const conflict = disputes.find(d => d.scope === scope);
  state.disputes = disputes;
  const sameDispute = elapsed(nowMs, conflict?.lastAt, DISPUTE);
  if (negative && sameDispute) {
    conflict.lastAt = nowMs;
    if (kind !== 'escalation' || conflict.escalated) return remember('同一场争执已计分');
  }
  if (kind === 'apology') {
    if (!elapsed(nowMs, conflict?.hurtAt, 2 * DAY)) return remember('近期本会话没有待修复的伤害');
    if (conflict.repaired) return remember('此次道歉已计入');
  } else if (positive && elapsed(nowMs, state.rewardAt?.[kind], 30 * MINUTE)) {
    return remember('同类善意在半小时内只计一次');
  }

  let aff = negative ? Math.min(0, raw) : Math.max(0, raw);
  if (aff !== raw) reasons.push('方向与事件不符');
  const mood = computeMoodMultiplier({ rawDelta: aff, moodValence, enabled: config.moodLinkEnabled });
  const spam = computeAntiSpamMultiplier({ rawDelta: aff, dailyPositiveCount: daily.positive, enabled: config.antiSpamDiminish });
  for (const mod of [mood, spam]) if (mod.note) reasons.push(mod.note);
  const calc = computeDampedAffectionDelta({
    currentScore: before.affinity, rawDelta: aff * mood.multiplier * spam.multiplier, config,
    dailyNegativeCount: daily.negative, dailyNegativeDropUsed: daily.drops,
  });
  reasons.push(...calc.damperNotes);
  aff = calc.appliedDelta;
  if (aff > 0) {
    // An apology can only repair part of a recent loss. Concrete, sustained
    // kindness on later occasions can gradually repair the rest.
    const cap = kind === 'apology' ? Math.min(1, Math.floor((Number(conflict.loss) || 0) * 5) / 10)
      : elapsed(nowMs, state.lastHurtAt, DAY) ? 1 : 3;
    if (aff > cap) reasons.push(kind === 'apology' ? '道歉只缓和部分损失' :
      cap === 1 ? '近期受伤，逐步恢复' : '单次善意上限');
    aff = Math.min(aff, cap);
    if (aff + daily.gains > 6) reasons.push('本日好感增加已限幅');
    aff = Math.max(0, Math.min(aff, tenth(6 - daily.gains)));
  }
  after.affinity = roundAffectionScore(before.affinity + aff);

  // A pleasant conversation does not by itself prove reliability or closeness.
  for (const dimension of ['trust', 'intimacy']) {
    const trust = dimension === 'trust';
    const label = trust ? '信任' : '亲密';
    const amount = requested[dimension];
    if (!amount) continue;
    const eligible = trust ? (amount > 0 ? kind === 'kept_promise' : kind === 'broken_promise')
      : (amount > 0 ? kind === 'shared_experience' : kind === 'hurt' || kind === 'escalation');
    if (!eligible) { reasons.push(label + '缺少对应依据'); continue; }
    const change = Math.sign(amount) * Math.max(0, Math.min(2, Math.abs(amount), tenth(4 - daily[dimension])));
    if (tenth(change) !== amount) reasons.push(label + '单次或每日限幅');
    after[dimension] = roundDimensionScore(before[dimension] + change);
    daily[dimension] = tenth(daily[dimension] + Math.abs(after[dimension] - before[dimension]));
  }
  const moved = Object.keys(before).some(k => before[k] !== after[k]);
  if (!moved) return remember(reasons.length ? '' : '没有可用变动或已到边界');
  if (aff > 0) {
    daily.gains = tenth(daily.gains + aff);
    daily.positive++;
    if (kind === 'apology') {
      conflict.repaired = true;
      if (!disputes.some(d => !d.repaired && elapsed(nowMs, d.hurtAt, DAY))) state.lastApologyAt = nowMs;
    }
  }
  if (positive) state.rewardAt = { ...state.rewardAt, [kind]: nowMs };
  if (aff < 0) {
    daily.drops = tenth(daily.drops - aff);
    daily.negative++;
    state.lastHurtAt = nowMs;
    delete state.lastApologyAt;
  }
  if (negative) {
    const episode = {
      scope, lastAt: nowMs, escalated: kind === 'escalation',
      ...(aff < 0 ? { hurtAt: nowMs, loss: -aff } : {}),
    };
    state.disputes = [...disputes.filter(d => d.scope !== scope), episode].slice(-24);
  }
  return remember();
}
