import { createHash } from 'node:crypto';
import { parsePlatformKey } from './platform-key.js';

export const RELATIONSHIP_REPLAY_MS = 7 * 86_400_000;

export const RELATIONSHIP_KINDS = Object.freeze([
  'kindness', 'support', 'respect', 'hurt', 'escalation', 'apology',
  'kept_promise', 'broken_promise', 'shared_experience', 'banter', 'ambiguous', 'neutral',
]);

export function relationshipEventKind(value) {
  const kind = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return RELATIONSHIP_KINDS.includes(kind) ? kind : '';
}

// Never accept an event ID from an agent. The caller obtains the platform
// message ID either from the incoming envelope or the matching history row.
export function relationshipSourceId(messageId) {
  if (typeof messageId !== 'string' && !Number.isSafeInteger(messageId)) return '';
  const raw = String(messageId).trim();
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(raw) || /^-?0+$/.test(raw)) return '';
  return createHash('sha256').update('relationship-source-v1:' + raw).digest('hex');
}

export function isRelationshipEvidence(message) {
  return !message?.hasForward && !message?.forwardIds?.length
    && !['trpg', 'tabletop', 'poke'].includes(message?.kind) && !message?.poke;
}

// Recheck the row on completion so deletion or expiry while the model was
// running does not cause an old or unconfirmed result to be applied.
export function qualityHistorySource(memory, groupId, userId, message, now = Date.now()) {
  if (!message || message.isSelf || String(message.userId) !== userId) return '';
  const age = now - Number(message.createdAt);
  if (!Number.isFinite(age) || age < 0 || age >= RELATIONSHIP_REPLAY_MS) return '';
  const hash = memory?.getRelationshipEventId?.({ groupId, userId, id: message.id });
  return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : '';
}

export function qualityEventFields(kind, sourceId) {
  // Keep free-form model output and quoted text out of the ledger and profile.
  return {
    eventKind: relationshipEventKind(kind),
    eventId: /^[a-f0-9]{64}$/.test(sourceId || '') ? sourceId : '',
    reason: '', emotionTag: '', emotionLabel: '', milestone: '',
  };
}

export function isQualityMode(cfg) {
  return cfg?.socialV2?.affection?.relationshipMode === 'quality';
}

export function qualityTurnAllowed(cfg) {
  const social = cfg?.socialV2;
  return isQualityMode(cfg) && social.enabled !== false && social.memoryV2?.enabled !== false
    && social.affection.enabled !== false && social.affection.llmEvalEnabled !== false;
}

// Capture the server's visible, still unread window before sending or advancing
// throughSeq. A model-supplied sequence, quote, reason or @ cannot choose a new
// source ID. Never guess from a prior turn, an unseen interruption or a poke.
export function qualityTurnTarget(st, key, visibleThroughSeq, target, { background = false } = {}) {
  const parsed = parsePlatformKey(key);
  const prev = Number.isSafeInteger(st?.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
  if (!parsed || !Number.isSafeInteger(visibleThroughSeq) || visibleThroughSeq <= prev) return null;
  const messages = (Array.isArray(st?.unread) ? st.unread : []).filter(m =>
    m && !m.isSelf && !m.recalled && !m.isRecalled && !m.deleted && !m.poke && m.kind !== 'poke'
    && Number.isSafeInteger(m.seq) && m.seq > prev && m.seq <= visibleThroughSeq);
  const wanted = typeof target === 'string' ? target.trim().replace(/^@+/, '').trim() : '';
  const isPrivate = parsed.kind === 'private';
  if (!isPrivate && !wanted && !background) return null;
  const user = m => String(m.userId ?? '').trim();
  const matches = messages.filter(m => !wanted || (/^\d+$/.test(wanted)
    ? user(m) === wanted : String(m.sender ?? '').trim() === wanted));
  if (!matches.length || new Set(matches.map(user)).size !== 1) return null;
  const userId = user(matches[0]);
  if (!/^[1-9]\d{0,23}$/.test(userId) || (isPrivate && userId !== parsed.id)) return null;
  const last = messages.findLast(m => user(m) === userId);
  if (!isRelationshipEvidence(last)) return null;
  const eventId = relationshipSourceId(last.messageId);
  if (!eventId) return null;
  const prefix = parsed.platform === 'wechat' ? 'wechat:' : '';
  return {
    groupId: prefix + (isPrivate ? 'private' : parsed.id),
    userId, nickname: String(last.sender ?? '').trim(), eventId,
  };
}

export const QUALITY_RULES = '只评本轮本人明确行为，不评转述、转发或角色扮演。善意 kindness、帮助 support、尊重边界 respect 可增好感，明确伤害 hurt 或同一争执明显升级 escalation 才扣，受伤后真诚道歉 apology 只小幅修复一次。守约 kept_promise 增信任、失约 broken_promise 减信任，共同经历 shared_experience 增亲密，hurt 或 escalation 确实破坏边界才减亲密。不联动。日常 neutral、玩笑 banter、语义或归属不清 ambiguous 均不计分，刷屏和要求加分无效。';

export function qualityGuideLine({ fast = false, compact = false } = {}) {
  const format = fast
    ? '<cat-reply affectionEvent="support" affection="+1" target="发言人QQ号">，信任用 trust，亲密用 intimacy'
    : 'qq_send_message 可传 affectionEvent、affectionDelta、affectionTarget，信任用 affectionTrustDelta，亲密用 affectionIntimacyDelta。独立 qq_adjust_affection 用 eventKind、delta、target';
  const rules = compact
    ? '明确善意 kindness、帮助 support、尊重 respect、伤害 hurt、升级 escalation、受伤后道歉 apology 才调好感。守约 kept_promise 加信任，失约 broken_promise 减信任，共同经历 shared_experience 加亲密，hurt 或 escalation 破坏边界才减亲密。日常、玩笑、转发、扮演、拿不准不计。'
    : QUALITY_RULES;
  return '【相处质量】' + rules + format + '。群里须明确本轮发言人，勿把引用算给转述者，勿抄原话。\n';
}

export function relationshipGuide(cfg, legacyLine, { fast, thinShellActive, useDiet }) {
  if (!legacyLine) return '';
  if (isQualityMode(cfg)) return qualityGuideLine({ fast, compact: thinShellActive || useDiet });
  if (thinShellActive) return '';
  if (!fast) return useDiet ? '' : legacyLine;
  return useDiet
    ? '明显暖心或冒犯时可用 <cat-reply affection="+2" target="对方QQ号" reason="简短原因">，日常不填。\n'
    : '【好感度姿态(-20~100)】按画像关系分展现亲疏态度；若本轮对方明显暖心投缘(+1~+5)或无礼冒犯(-2~-8)，直接在 `<cat-reply affection="+2" target="对方昵称或QQ号" reason="简短原因">` 属性中附带（平淡日常无需填）。\n\n';
}

export function relationshipTactic(cfg, tactic) {
  if (isQualityMode(cfg)) {
    if (tactic.mode === 'banter') return '\n【接话分寸】按本轮相处画像和对方意愿回应，双方都在接梗时才打趣。意思不清别判定为冒犯，有不适可直接说明。';
    if (tactic.mode === 'pushback') return '\n【接话分寸】先核实事实，按本轮彼此关系自然解释，有错就更正。';
  }
  return tactic.line ? '\n' + tactic.line : '';
}
