// A suggestion belongs to one live, already scheduled owner turn. Never put it
// on ownerProactive (which is shared across platforms), the timer or the outbox.
import { isMisattributedShare } from '../memory/heart-sharing.js';

const pending = new WeakMap();
const receipts = new WeakMap();
const ordinary = new Set(['life_share', 'long_absence_miss', 'memory_echo']);
const windowMs = 10 * 60_000;

export function cancelHeartShare(st) {
  if (st) pending.delete(st);
}

export function isHeartShareTurn(st, key) {
  const t = st && pending.get(st);
  const now = Date.now();
  return !!t && !t.ended && key === t.key && now >= t.at && now - t.at < windowMs
    && t.incoming === st.lastIncomingAt && t.wake === st.wakeConfig?.lastWakeAt
    && (!st.lastWakeReason || st.lastWakeReason === 'proactiveCheck');
}

export function finishHeartShare(st, replied) {
  const t = st && pending.get(st);
  if (!t) return;
  if (replied) t.ended = true; // A captured batch may still have queued bubbles.
  else cancelHeartShare(st);
}

function canOffer(event, { st, key, op, growth, allowed, busy = false }) {
  if (!allowed || !growth?.unified || !ordinary.has(event?.category) || busy || event.recommendSilence
    || op.pendingProactiveTurn !== true || op.forceTestWake || op.isSleeping || op.unansweredProactiveCount
    || op.activeOutboxId || op.pendingPromiseId || op.pendingAlarmId || op.pendingSpecialDayGreetTag
    || st.unread?.length || !/^(?:qq:|wechat:)?private:\d+$/.test(key)) return false;
  return true;
}

// A scheduler preview must not cancel, create or acknowledge a delivery.
export function previewOwnerShare(event, opts) {
  return canOffer(event, opts) ? opts.growth.offerShare?.(opts.key, opts.now) : null;
}

export function chooseOwnerShare(event, opts) {
  const { st, key, op, growth, now } = opts;
  cancelHeartShare(st);
  // If scheduled, use the exact same card (including an explicit null).
  const card = Object.hasOwn(opts, 'card')
    ? canOffer(event, opts) && opts.card : previewOwnerShare(event, opts);
  if (!card?.prompt) return event;
  pending.set(st, {
    key, op, card, growth, at: now, incoming: st.lastIncomingAt, wake: st.wakeConfig?.lastWakeAt,
    delivered: [], confirmed: false,
  });
  return {
    category: 'life_share', label: card.source === 'shared' ? '共同心愿' : '自己的想法',
    summary: '当前私聊中的一条可选灵感。双方都没有履行义务。', circadian: event.circadian,
    angleGuide: card.prompt,
    secondaryGuide: '只聊这一件，不催促，不创建提醒，不把自己的愿望说成对方许下的承诺。拿不准就安静结束。',
  };
}

// Capture the turn before entering the send queue. Recheck each bubble, since
// a cancellation or a new owner message can arrive while an earlier send waits.
export function captureHeartSend(st, key, messages, getCfg) {
  const t = st && pending.get(st);
  if (!t || t.key !== key || t.ended || (st.lastWakeReason && st.lastWakeReason !== 'proactiveCheck')) return null;
  const batch = messages.map(String);
  const unsafe = batch.some(m => isMisattributedShare(m, t.card.source));
  let acknowledged = 0;
  return {
    check() {
      const now = Date.now();
      const cfg = getCfg()?.socialV2;
      // Other batches may have been acknowledged since this one was enqueued.
      const content = t.delivered.join('') + batch.slice(acknowledged).join('');
      if (unsafe || isMisattributedShare(content, t.card.source)
        || t.invalid || pending.get(st) !== t || t.incoming !== st.lastIncomingAt
        || t.wake !== st.wakeConfig?.lastWakeAt || st.unread?.length || t.op.isSleeping
        || (st.lastWakeReason && st.lastWakeReason !== 'proactiveCheck')
        || (!t.delivered.length && !t.op.pendingProactiveTurn)
        || now < t.at || now - t.at >= windowMs || cfg?.enabled === false || cfg?.memoryV2?.enabled === false
        || cfg?.proactive?.ownerPrivateEnabled !== true
        || !(t.confirmed ? t.growth.canContinueShare?.(key, t.card, now) : t.growth.validateShare?.(key, t.card, now))) {
        t.invalid = true;
        throw new Error('本次心愿分享已失效或可能误认约定，已停止发送');
      }
    },
    // Only a successful transport acknowledgement can move the wish clock.
    // A failed local write must never turn a successful send into a retry.
    delivered(raw, visible, id) {
      try {
        const now = Date.now();
        const list = (receipts.get(st) || []).filter(r => now - r.at < windowMs).slice(-31);
        list.push({ key, at: now, id: id == null ? '' : String(id), raw: String(raw).trim() });
        receipts.set(st, list);
        if (pending.get(st) !== t || t.invalid || t.incoming !== st.lastIncomingAt) return;
        acknowledged++;
        t.delivered.push(String(visible ?? raw).trim());
        if (!t.confirmed) t.confirmed = t.growth.acknowledgeShare(key, t.card, t.delivered, now) === true;
      } catch { t.invalid = true; }
    },
  };
}

// Preserve the visible history without feeding the bot's own proposal back
// through the extractor that creates or completes real commitments.
export function takeShareReceipt(st, key, text, id, now) {
  const list = receipts.get(st);
  if (!list) return false;
  const i = list.findIndex(r => r.key === key && r.at <= now && now - r.at < windowMs
    && (r.id && id != null ? r.id === String(id) : r.raw === String(text).trim()));
  if (i < 0) return false;
  list.splice(i, 1);
  if (!list.length) receipts.delete(st);
  return true;
}

// Called only after route authentication. Use the bound live conversation,
// never the shared owner timer or flags supplied in a tool request.
export function isHeartShareSession(ctx, key, token) {
  const sessions = ctx.socialV2?.conversations;
  if (!token || !sessions) return false;
  const bound = ctx.resolveAgentTokenIdentity?.(token)?.key || ctx.canonicalV2Key?.(key) || key;
  const st = sessions.get(bound);
  // Older QQ sessions can still have a bare key. Never alias a WeChat ID.
  if (!/^(?:qq:)?private:\d+$/.test(bound)) return isHeartShareTurn(st, bound);
  const alias = bound.startsWith('qq:') ? bound.slice(3) : 'qq:' + bound;
  const current = st || sessions.get(alias);
  return isHeartShareTurn(current, bound) || isHeartShareTurn(current, alias);
}
