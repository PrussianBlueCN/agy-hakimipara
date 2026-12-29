import { qqConversationMergeEnabled, qqConversationWaitMs, QQ_CONVERSATION_MAX_MS } from '../message-merge.js';

// Only a host-selected, contiguous run of live messages can replace an unsent
// draft. Never put message objects or callbacks in the prompt / persisted state.
const marker = Symbol('QQ input window');
const pending = new WeakMap();
const deferred = new WeakSet();
const ordinary = /^(?:private|atMention|nameMention|direct:followup|question|speaker|anyMessage)$/;

function complete(snapshot, rows) {
  return rows.length > 0 && snapshot?.partial === false && !snapshot.skippedOlderUnreadCount
    && snapshot.messages?.length === rows.length && snapshot.readThroughSeq === rows.at(-1)?.seq
    && rows.every((row, i) => row && snapshot.messages[i] && row.seq === snapshot.messages[i].seq
      && String(row.messageId) === String(snapshot.messages[i].messageId)
      && String(row.userId) === String(snapshot.messages[i].userId));
}

export function qqDraftNotice(rows) {
  return rows.some(m => deferred.has(m))
    ? '\n上一轮草稿未发送。请合并理解同一人的连续发言，一次回应，不要假定对方已经读过草稿。' : '';
}

export function qqInputWindow({ key, sessionId, st, opts, snapshot, rebuild, cfg }) {
  const enabled = () => qqConversationMergeEnabled(cfg.socialV2?.wake, key);
  if (!enabled() || !ordinary.test(opts.wakeReason) || opts.silent || opts.replyDelivery
    || opts.lookupContinuation || opts.qqPokeTurn || opts.beforeDispatch || opts.media?.length
    || !Array.isArray(st.unread) || !complete(snapshot, st.unread)) return null;
  const rows = st.unread.slice();
  const first = rows[0], through = rows.at(-1).seq;
  const token = st.agentToken;
  const uid = String(first.userId ?? '');
  const eligible = (m, i, arr) => m && m.isSelf === false && !m.recalled && !m.kind
    && String(m.userId) === uid && /^-?[1-9]\d*$/.test(String(m.messageId))
    && m.seq === first.seq + i && Number.isSafeInteger(m.receivedAt) && m.receivedAt > 0
    && (!i || m.receivedAt >= arr[i - 1].receivedAt)
    && !m.hasForward && !m.forwardIds?.length && !m.quotedMessageId && !m.replyToMessageId
    && !(m.atOther && !m.atSelf)
    && !m.media?.some(item => !['image', 'face', 'sticker'].includes(item?.kind))
    && qqConversationWaitMs({ key, reason: opts.wakeReason, message: m }) > 0;
  if (!/^[1-9]\d*$/.test(uid) || (key.startsWith('qq:private:') && key !== 'qq:private:' + uid)
    || !Number.isSafeInteger(first.seq) || first.seq <= 0
    || !rows.every(eligible) || rows.some(m => deferred.has(m))) return null;

  function refresh() {
    const live = st.unread;
    if (!enabled() || st.agentToken !== token || !Array.isArray(live) || live.length <= rows.length
      || !rows.every((row, i) => live[i] === row) || !live.every(eligible)
      || st.lastUnreadSeq !== live.at(-1).seq || st.lastReadThroughSeq >= first.seq
      || live.at(-1).receivedAt - first.receivedAt > QQ_CONVERSATION_MAX_MS
      || live.at(-1).receivedAt > Date.now()) return null;
    // A focused or truncated next snapshot could silently discard the older input.
    try {
      const fresh = rebuild();
      return complete(fresh, live) ? fresh : null;
    } catch { return null; } // Preserve the original draft if the preview fails.
  }
  return {
    refresh,
    attach(timing, signal) {
      if (!timing || !signal || signal.aborted || st._activeImageTask) return;
      const ticket = {};
      timing[marker] = ticket;
      pending.set(ticket, {
        key, sessionId,
        hold(current, seq, commit) {
          if (st !== current || signal.aborted || seq !== through || st._activeImageTask
            || st.pendingWakeTimer || st.rateLimitRetryTimer || st.notInGroup
            || st.recentMessages?.at(-1)?.isSelf || st.lastAiReplyAt >= first.receivedAt
            || deferred.has(first) || !Array.isArray(st.pendingWakeReasons) || st.pendingWakeReasons.length >= 20
            || !st.pendingWakeReasons.every(p => ordinary.test(p?.reason) && p.seq > through && p.seq <= st.lastUnreadSeq)
            || !st.pendingWakeReasons.some(p => p.seq === st.lastUnreadSeq)
            || !refresh()) return false;
          if (commit) {
            // Keep the original callout alive even if the extra message is later
            // recalled. One existing replay, no new model call or read receipt here.
            deferred.add(first);
            st.pendingWakeReasons.unshift({ reason: opts.wakeReason, seq: first.seq, queuedAt: first.receivedAt });
          }
          return true;
        },
      });
    },
  };
}

export function takeQqDraftGuard(data, key, sessionId) {
  const ticket = data?.wakeTiming?.[marker];
  const entry = pending.get(ticket);
  if (!entry) return null;
  pending.delete(ticket);
  if (!data.turnId || !Number.isSafeInteger(data.turn) || key !== entry.key || sessionId !== entry.sessionId) return null;
  return (st, seq, end) => (!end || (end.turnId === data.turnId && end.turn === data.turn))
    && entry.hold(st, seq, Boolean(end));
}
