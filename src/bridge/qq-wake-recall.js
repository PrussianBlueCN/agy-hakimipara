// Only remember reasons which were actually approved by the group's wake
// rules. A chatty spectator or a supplemental bubble is not a new trigger.
// A WeakMap keeps this transient bookkeeping out of saved conversations.
const windows = new WeakMap();
const isQqGroup = key => /^qq:group:[1-9]\d*$/.test(key);
const conversational = reason => /^(?:atMention|nameMention|direct|question|speaker|keyword|anyMessage|probability)(?:[:@]|$)/.test(reason);
const live = (st, seq) => st.unread?.find(m => m && !m.recalled && !m.isSelf && m.seq === seq);

export function groupWakeSeq(key, reason, seq) {
  return isQqGroup(key) && conversational(reason) && Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

export function rememberGroupTrigger({ key, st, reason, msg, sourceId, reschedule, priority }) {
  if (!isQqGroup(key) || !conversational(reason) || !msg?.seq || msg.recalled || msg.isSelf) return;
  let current = windows.get(st);
  if (!current || current.key !== key) {
    current = { key, items: new Map(), reschedule, priority };
    windows.set(st, current);
  }
  const queuedAt = Number(msg.receivedAt ?? msg.time) || Date.now();
  const original = current.items.get(msg.seq);
  current.items.set(msg.seq, { seq: msg.seq, reason, queuedAt, messageId: String(msg.messageId ?? ''),
    sourceId: original?.sourceId || sourceId || '' });
  // Bound abandoned busy sessions as tightly as the existing replay queue.
  if (current.items.size > 24) {
    const oldest = [...current.items.keys()].find(seq => seq !== st.pendingWakeTriggerSeq);
    current.items.delete(oldest);
  }
}

export function clearGroupTriggers(st) {
  windows.delete(st);
}

export function retractGroupTrigger(key, st, messageId, originals) {
  if (!isQqGroup(key) || !messageId) return false;
  const removed = new Set(originals.map(m => m.seq).filter(Boolean));
  const current = windows.get(st);
  if (current?.key === key) {
    for (const item of current.items.values()) {
      if (item.messageId === messageId || item.sourceId === messageId) removed.add(item.seq);
    }
    for (const seq of removed) current.items.delete(seq);
  }
  if (Array.isArray(st.pendingWakeReasons)) {
    st.pendingWakeReasons = st.pendingWakeReasons.filter(item =>
      !(conversational(item?.reason) && removed.has(item.seq)));
  }
  if (!current || current.key !== key || !st.pendingWakeTimer ||
      !conversational(st.pendingWakeReason) || !removed.has(st.pendingWakeTriggerSeq)) return removed.size > 0;
  const candidates = [...current.items.values()].filter(item => live(st, item.seq));
  candidates.sort((a, b) => current.priority(b.reason) - current.priority(a.reason) || a.queuedAt - b.queuedAt);
  const next = candidates[0];
  if (next && st.pendingWakeReasons?.length) {
    st.pendingWakeReasons = st.pendingWakeReasons.filter(item => item.seq !== next.seq || item.reason !== next.reason);
  }
  if (!next) windows.delete(st);
  current.reschedule(key, st, next);
  return true;
}

// The timer and its queued delivery can race a recall. Check the original
// sequence again before release, without inferring an intent from another row.
export function withdrawnGroupTrigger(key, st, reason, seq) {
  return Boolean(groupWakeSeq(key, reason, seq)
    && [st?.unread, st?.recentMessages].some(rows => rows?.some(m => m && m.seq === seq && m.recalled)));
}
