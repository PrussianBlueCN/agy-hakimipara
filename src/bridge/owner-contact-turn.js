import { claimNextOutboxThought, evaluateLocalZeroTokenProactiveGate } from '../autonomy-v20.js';
import { classifyOwnerProactiveEvent } from '../owner-proactive.js';
import { evaluateOwnerContact } from '../owner-contact-policy.js';
import { previewOwnerShare } from './owner-heart-share.js';

// Bind the selection to a single scheduled owner wake, never to a snapshot,
// log, other conversation or the 6 h clock. Status previews don't bind it.
const turns = new WeakMap();
const contactWindow = 10 * 60_000;
export const isQqOwnerChannel = key => /^(?:qq:)?private:\d+$/.test(key);

function localFact(fact, key) {
  if (!fact || fact.topic_blocked || fact.no_inject || fact.archived || fact.superseded_by) return null;
  if (String(fact.scope || '').replace(/^qq:/, '') !== key.replace(/^qq:/, '')) return null;
  return { content: fact.content };
}

export function privateContactHistory(st) {
  return Array.isArray(st.recentMessages)
    ? st.recentMessages.filter(m => m && !m.heartShare && !m.recalled).slice(-20) : [];
}

export function previewOwnerContact({
  key, st, info, schedule, nowTs, companionSnapshot, dailyScheduleSlot, duePromises,
  upcomingSpecialDays, sqliteMemory, allowMemory, force = false,
}) {
  const { op, lastChat, lastOwnerAt, recentMessages } = info;
  const concreteOnly = isQqOwnerChannel(key) && !force;
  // claimNextOutboxThought clones the outbox. Commit that copy ONLY if the
  // chosen event uses the thought, after all gates pass.
  const claim = claimNextOutboxThought(op.thoughtOutbox, nowTs);
  const claimedThought = claim.claimed;
  const canUseFacts = allowMemory && !duePromises.length && !claimedThought
    && !upcomingSpecialDays.length && nowTs - lastChat >= 110 * 60_000;
  const topic = canUseFacts && concreteOnly && !op.unansweredProactiveCount && lastChat > 0
    ? sqliteMemory?.approvedPrivateTopic?.(key, nowTs) || '' : '';
  const rawFact = canUseFacts && !topic
    ? sqliteMemory?.pickDormantFact?.({ scope: key, minIdleDays: 7, includeDm: true, nowMs: nowTs }) : null;
  const dormantFact = concreteOnly ? localFact(rawFact, key) : rawFact;
  // A recent group or other-platform message can suppress a wake, but
  // should not by itself supply the subject of this QQ private contact.
  const event = classifyOwnerProactiveEvent({
    nowTs, schedule, op, lastChatTime: lastChat, lastOwnerAt, companionSnapshot,
    recentMessages: concreteOnly ? privateContactHistory(st) : recentMessages, busyMessages: recentMessages,
    dailyScheduleSlot, duePromises, upcomingSpecialDays, dormantFact, claimedThought,
    memoryHint: topic ? '本会话已核准的兴趣话题' : '', transientUserState: op.transientUserState, concreteOnly,
  });
  const local = evaluateLocalZeroTokenProactiveGate({
    nowTs, op, candidateEvent: event, duePromises, socialEnergy: companionSnapshot?.mood?.social ?? 0.88, force,
  });
  const heartCard = concreteOnly && local.allowWake && allowMemory && !claimedThought
    ? previewOwnerShare(event, {
      st, key, op: { ...op, pendingProactiveTurn: true }, growth: sqliteMemory?.growth,
      now: nowTs, allowed: true, busy: duePromises.length || upcomingSpecialDays.length
        || companionSnapshot?.circadian?.phase === 'sleeping',
    }) : null;
  const check = { event, topic, dormantFact, heartCard, duePromises, claimedThought };
  const gate = concreteOnly && local.allowWake && !local.highPriority
    ? { ...local, ...evaluateOwnerContact({ op, nowTs, ...check }) } : local;
  const usesClaim = claimedThought && (event.outboxId === claimedThought.id
    || (event.promiseId > 0 && event.promiseId === claimedThought.promiseId));
  return {
    event, topic, dormantFact, heartCard, gate, ordinary: !!gate.ordinary, force,
    claim: usesClaim ? claim : null,
  };
}

export function bindOwnerContact(key, st, op, selection, now) {
  const { ordinary, event, heartCard, topic, dormantFact } = selection;
  const ticket = { ordinary, event, heartCard, topic, dormantFact, key, st, op, at: now, incoming: st.lastIncomingAt };
  turns.set(op, ticket);
  return ticket;
}

export function ownerContact(key, st) {
  const ticket = turns.get(st?.ownerProactive);
  return ticket && ticket.key === key && ticket.st === st ? ticket : null;
}

export function pendingOwnerContact(op) {
  return turns.get(op);
}

export function contactExpired(ticket, now) {
  return now < ticket.at || now - ticket.at >= contactWindow;
}

export function releaseOwnerContact(op) {
  turns.delete(op);
}

// Capture the chosen turn once. Recheck its identity after asynchronous
// extension hooks and in the send queue, even if the session was replaced.
export function ownerWakeGuard(key, reason, { socialV2, cfg, sqliteMemory }) {
  const contact = reason === 'proactiveCheck' ? ownerContact(key, socialV2.conversations?.get?.(key)) : null;
  const validContact = () => !contact?.ordinary || (socialV2.conversations.get(key) === contact.st
    && contactStillCurrent(contact, cfg, sqliteMemory?.growth));
  return { contact, validContact };
}

export function contactStillCurrent(ticket, cfg, growth) {
  const { op, key, st, incoming, heartCard } = ticket;
  const now = Date.now();
  if (turns.get(op) !== ticket || !op.pendingProactiveTurn || op.isSleeping || ticket.invalid
    || st.lastIncomingAt !== incoming || st.unread?.length || contactExpired(ticket, now)) return false;
  if (ticket.event.category === 'memory_echo' || heartCard) {
    if (cfg.socialV2?.memoryV2?.enabled === false) return false;
  }
  if (heartCard && typeof growth?.validateShare === 'function' && !growth.validateShare(key, heartCard, now)) return false;
  return true;
}
