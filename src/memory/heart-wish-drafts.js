import { canonicalScope } from './growth-store.js';
import { mentionsBlockedInterest } from './personality-growth.js';
import { addDream, canAddDream, completeWish, listWishes } from './heart-wishes.js';
import { extractWishClue, isWishVeto, matchWishClues } from './heart-wish-clues.js';
import { buildWishPrompt, parseWishResult } from './heart-wish-text.js';

const day = ms => Math.floor((ms + 28_800_000) / 86_400_000);
const validTime = x => Number.isSafeInteger(x) && x > 0 && x < 8.64e15;
const validOrigin = (sentAt, at) => validTime(sentAt) && sentAt <= at + 5_000 && at - sentAt < 600_000;
const sentDay = r => day(r.sentAt ?? r.at);
const maxRefs = 32;
const fingerprint = clue => clue.detail.split('、').sort().join('、');

// Keep only references to existing, accepted direct events. No transcript,
// account identifier, prompt or failed draft is copied into the growth record.
function references(h, now) {
  const rows = h.wishDraft?.refs;
  return Array.isArray(rows) ? rows.slice(-maxRefs).filter(r =>
    Number.isSafeInteger(r?.id) && r.id > 0 && validTime(r.at) && r.at <= now
    && validOrigin(r.sentAt ?? r.at, r.at) && day(now) - sentDay(r) < 30) : [];
}

function alreadyTried(h, now) {
  const at = h.wishDraft?.attemptedAt;
  return at != null && (!validTime(at) || day(at) >= day(now));
}

export function discardWishClues(s) {
  if (s?.heart?.wishDraft) s.heart.wishDraft.refs = [];
}

export function createWishDrafts({ db, store, config, resolveOwnerQq, isClosed, wishRuntime: runtime, log }) {
  let pending, running;
  const clock = () => runtime.now?.() ?? Date.now();
  const dynamic = scope => typeof runtime?.run === 'function' && typeof scope === 'string'
    && /^qq:private:[1-9]\d{4,23}$/.test(canonicalScope(scope))
    && canonicalScope(scope) === 'qq:private:' + resolveOwnerQq();

  function allowed(key, s, now) {
    return !isClosed() && dynamic(key) && validTime(now) && s?.enabled === true
      && s.heart && s.heart.enabled !== false && !(s.quietUntil > now)
      && config(s).enabled !== false && runtime.enabled(key) === true;
  }

  function cancel(scope) {
    const key = scope && canonicalScope(scope);
    if (pending && (!key || key === pending.key)) {
      clearTimeout(pending.timer);
      pending = null;
    }
    if (running && (!key || key === running.key)) running.controller.abort();
  }

  function beforeInput(s, scope, text) {
    if (dynamic(scope) && isWishVeto(text)) {
      cancel(scope);
      discardWishClues(s);
    }
  }

  function retract(scope, messageId) {
    if (!dynamic(scope) || !/^-?\d{1,24}$/.test(messageId)) return false;
    const s = store.read(scope, clock());
    const h = s?.heart;
    if (!h) return false;
    const state = h.wishDraft;
    const used = Array.isArray(state?.refs) && state.refs.some(r => r?.msg === messageId);
    const links = Array.isArray(h.wishSources) ? h.wishSources : [];
    const derived = listWishes(h).filter(w => w.origin === 'helium-low' && links.some(r =>
      r?.wishId === w.id && r.createdAt === w.createdAt && Array.isArray(r.messages) && r.messages.includes(messageId)));
    if (!used && !derived.length) return false;
    if (used) {
      if (running?.messages.includes(messageId)) cancel(scope);
      state.refs = state.refs.filter(r => r?.msg !== messageId);
    }
    // A late OneBot recall invalidates just this derived idea. Never touch
    // the same-topic shared invitation, the promises table or usage clocks.
    for (const w of derived) completeWish(h, w.id);
    store.save(scope, s);
    return true;
  }

  // Verify both the evidence flag and the exact QQ author/scope again at
  // dispatch and commit. A purge, expiry or edited event invalidates the turn.
  function resolve(key, ref, blocked) {
    const row = db.prepareCached(
      "SELECT text FROM raw_events WHERE id=? AND created_at=? AND group_id='private' "
      + 'AND scope IN (?,?) AND user_id=? AND is_self=0 AND habit_evidence=1',
    ).get(ref.id, ref.at, key, key.slice(3), key.slice('qq:private:'.length));
    if (!row || isWishVeto(row.text) || mentionsBlockedInterest(row.text, blocked)) return null;
    return extractWishClue(row.text);
  }

  function select(key, s, ticket, now) {
    if (!allowed(key, s, now)) return null;
    const h = s.heart, rows = references(h, now);
    const last = rows.at(-1);
    if (!last || last.id !== ticket.id || last.at !== ticket.at) return null;
    const resolved = rows.map(ref => ({ ref, old: resolve(key, ref, s.blocked) }));
    // Several messages can arrive in one pause. A repeated or unrelated
    // last message must not displace an earlier eligible pair.
    while (resolved.length) {
      const { ref, old } = resolved.pop();
      if (ref.id < ticket.firstQueuedId || ticket.at - ref.at >= 600_000) break;
      if (!old || s.blocked.includes(old.topic)) continue;
      const candidate = pair(s, ref, old, resolved, now);
      if (candidate) return candidate;
    }
    return null;
  }

  function pair(s, last, latest, prior, now) {
    const h = s.heart;
    // Replaying a rejected pair tomorrow (even in the opposite order) is
    // not new material. Compare the locally extracted details, not raw text.
    if (prior.some(({ old }) => old && fingerprint(old) === fingerprint(latest))) return null;
    for (const { ref, old } of prior.toReversed()) {
      if (ref.id >= last.id || sentDay(ref) >= sentDay(last)) continue;
      if (!old || s.blocked.includes(old.topic)) continue;
      const topic = matchWishClues(old, latest);
      if (!topic || s.blocked.includes(topic) || !canAddDream(h, topic, now)) continue;
      const existing = listWishes(h).filter(w => w.source !== 'legacy' && !s.blocked.includes(w.topic))
        .slice(-12).map(w => w.text);
      const data = { topic, clues: [old.detail, latest.detail], existing };
      const prompt = buildWishPrompt(data);
      if (prompt) return { data, prompt, first: ref.id, second: last.id,
        messages: [ref.msg, last.msg].filter(Boolean) };
    }
    return null;
  }

  const failed = () => log?.('[memory] 本次心愿构思已跳过，未自动重试。');
  function schedule(ticket, delay) {
    clearTimeout(pending?.timer);
    pending = ticket;
    ticket.timer = setTimeout(() => void dispatch(ticket).catch(failed), delay);
    ticket.timer.unref?.();
  }

  async function dispatch(ticket) {
    if (pending !== ticket || isClosed()) return;
    pending = null;
    const { key } = ticket;
    const now = clock();
    if (!validTime(now) || now < ticket.at || now - ticket.at >= 600_000 || !dynamic(key)) return;
    const s = store.read(key, now);
    if (!s?.heart || alreadyTried(s.heart, now) || !allowed(key, s, now)) return;
    if (running || runtime.busy?.(key)) {
      if (++ticket.deferrals <= 8) schedule(ticket, 60_000);
      return;
    }
    const candidate = select(key, s, ticket, now);
    if (!candidate) return;
    // Reserve BEFORE leaving the synchronous SQLite section. Reboots, invalid
    // answers, a timeout or a deliberate null must not buy another attempt.
    s.heart.wishDraft.attemptedAt = now;
    store.save(key, s);
    const controller = new AbortController();
    running = { key, controller, messages: candidate.messages };
    try {
      const response = await runtime.run({ scope: key, prompt: candidate.prompt, signal: controller.signal });
      const done = clock();
      if (controller.signal.aborted || isClosed() || !validTime(done) || done < now || done - now >= 120_000) return;
      const text = parseWishResult(response, candidate.data);
      if (!text) return;
      // Never write the old snapshot back over a concurrent chat or command.
      const fresh = store.read(key, done);
      if (fresh?.heart?.wishDraft?.attemptedAt !== now) return;
      const match = select(key, fresh, ticket, done);
      if (!match || match.first !== candidate.first || match.second !== candidate.second || match.prompt !== candidate.prompt) return;
      const wish = addDream(fresh.heart, { topic: match.data.topic, text }, done);
      if (!wish) return;
      if (match.messages.length) {
        const sources = Array.isArray(fresh.heart.wishSources) ? fresh.heart.wishSources : [];
        fresh.heart.wishSources = [...sources, { wishId: wish.id, createdAt: done, messages: match.messages }].slice(-3);
      }
      discardWishClues(fresh);
      store.save(key, fresh);
    } finally {
      running = null;
    }
  }

  function observe(s, scope, text, at, event) {
    // Use the OneBot send date for the two-day test. Dispatch and daily
    // spending limits always use our local clock, even for a delayed event.
    const { id, msg: sourceMessageId, sentAt } = event ?? {};
    if (!dynamic(scope) || !Number.isSafeInteger(id) || id <= 0 || !validTime(at) || !validOrigin(sentAt, at)) return;
    const key = canonicalScope(scope);
    const h = s.heart;
    if (!allowed(key, s, at) || isWishVeto(text) || mentionsBlockedInterest(text, s.blocked)) return;
    const clue = extractWishClue(text);
    if (!clue || s.blocked.includes(clue.topic)) return;
    const refs = references(h, at);
    const msg = String(sourceMessageId ?? '');
    const identified = /^-?\d{1,24}$/.test(msg);
    if (refs.some(r => r.id === id || (identified && r.msg === msg))) return;
    const earlier = refs.some(r => sentDay(r) < day(sentAt));
    refs.push({ id, at, ...(sentAt !== at ? { sentAt } : {}), ...(identified ? { msg } : {}) });
    h.wishDraft = { refs: refs.slice(-maxRefs), attemptedAt: h.wishDraft?.attemptedAt };
    if (earlier && !alreadyTried(h, at)) {
      const firstQueuedId = pending?.key === key ? pending.firstQueuedId : id;
      schedule({ key, id, at, firstQueuedId, deferrals: 0 }, runtime.delayMs ?? 60_000);
    }
  }

  return { dynamic, cancel, beforeInput, observe, retract };
}
