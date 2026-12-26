import { parsePlatformKey } from '../platform-key.js';

// A host-selected unread message must also be in the actual prompt. Never
// infer a peer from a quote, mention, model output, nickname or latest arrival.
export function resolveRoleDiarySpeaker(key, st, snapshot, triggerSeq) {
  const target = parsePlatformKey(key);
  if (target?.kind !== 'group') return undefined;
  if (target.platform !== 'qq' || !Number.isSafeInteger(triggerSeq) || triggerSeq <= 0) return '';
  if (!Array.isArray(snapshot?.messages) || !Array.isArray(st?.unread)) return '';
  const shown = snapshot.messages.filter(m => m?.seq === triggerSeq);
  const matching = st.unread.filter(m => m?.seq === triggerSeq);
  if (shown.length !== 1 || matching.length !== 1) return '';
  const m = matching[0], display = shown[0];
  if (typeof m.userId !== 'string' && !Number.isSafeInteger(m.userId)) return '';
  const uid = String(m.userId ?? '');
  if (m.isSelf !== false || m.kind || m.recalled || display.isSelf || display.recalled
    || !/^[1-9]\d{0,23}$/.test(uid) || String(display.userId) !== uid
    || !/^-?[1-9]\d*$/.test(String(m.messageId)) || String(display.messageId) !== String(m.messageId)) return '';
  return uid;
}

// The opaque marker survives the in-process wakeTiming spread, but JSON,
// session persistence and model input never contain the turn binding.
const marker = Symbol('role diary');
const pending = new WeakMap();
const active = new WeakMap();

export function attachRoleDiaryTurn(wakeTiming, { key, sessionId, st, triggerSeq, userId, roleName }) {
  if (!wakeTiming || !sessionId || !userId || !roleName) return;
  const source = st.unread.find(m => m?.seq === triggerSeq);
  if (!source || source.recalled || String(source.userId) !== userId) return;
  const ticket = {};
  wakeTiming[marker] = ticket;
  pending.set(ticket, { key, sessionId, st, source, triggerSeq, messageId: source.messageId, token: st.agentToken, userId, roleName });
}

function stillBound(entry) {
  const { source, st, userId, token } = entry;
  return token === st.agentToken && !source.recalled && source.isSelf === false
    && source.seq === entry.triggerSeq && source.messageId === entry.messageId
    && String(source.userId) === userId
    && (st.unread?.includes(source) || st.recentMessages?.includes(source));
}

export function startRoleDiaryTurn(data, key, sessionId, st) {
  if (st) active.delete(st);
  const ticket = data?.wakeTiming?.[marker];
  const entry = pending.get(ticket);
  if (!entry) return null;
  pending.delete(ticket);
  if (key !== entry.key || sessionId !== entry.sessionId || st !== entry.st || !stillBound(entry)
    || !Number.isSafeInteger(data.turn) || !data.turnId) return null;
  const turn = { ...entry, turn: data.turn, turnId: data.turnId, tags: [] };
  active.set(st, turn);
  return turn;
}

export function discardRoleDiaryTurn(turn) {
  if (turn && active.get(turn.st) === turn) active.delete(turn.st);
}

export function discardRoleDiaryState(st) {
  active.delete(st);
}

// Tool-authenticated session keys identify a group, not the member. Hold
// group tags until the host confirms this exact turn completed successfully.
export function collectToolDiaryTags(memory, key, st, tags) {
  if (parsePlatformKey(key)?.kind !== 'group') return memory?.applyRoleBondTagsForSession?.(key, tags);
  const turn = active.get(st);
  if (turn?.key === key && stillBound(turn)) turn.tags.push(...tags);
}

export function finishRoleDiaryTurn(turn, data, memory) {
  if (!turn || active.get(turn.st) !== turn) return null;
  discardRoleDiaryTurn(turn);
  if (data?.reason?.kind !== 'completed' || data.turn !== turn.turn || data.turnId !== turn.turnId
    || !stillBound(turn)) return null;
  const peer = { userId: turn.userId, roleName: turn.roleName };
  if (turn.tags.length) {
    try { memory?.applyRoleBondTagsForSession?.(turn.key, turn.tags, peer); } catch {}
  }
  return peer;
}
