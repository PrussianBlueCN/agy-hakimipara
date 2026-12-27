import { isGroupInterest, isGroupInspiration, isInspirationTopic } from './group-inspiration.js';

const DAY = 86_400_000;
const day = ms => Math.floor((ms + 8 * 3_600_000) / DAY);
const positive = n => Number.isSafeInteger(n) && n > 0;
const fresh = (now, incoming) => positive(now) && positive(incoming) && incoming <= now && now - incoming < DAY;
const keyFor = key => typeof key === 'string' && /^(?:qq:)?group:[1-9]\d{0,23}$/.test(key)
  ? key.startsWith('qq:') ? key : 'qq:' + key
  : '';
const empty = () => ({
  lastHumanAt: 0, lastAttemptFor: 0, claimedAt: 0, claimedTopic: '', pendingEngaged: false,
  lastSentAt: 0, waiting: false, history: [], categories: [],
});

// Only store a fixed catalogue ID and aggregate category/date evidence. Never
// persist the generated sentence, a sender, a message identifier or raw input.
function decode(raw) {
  let s;
  try { s = JSON.parse(raw); } catch { throw new Error('群破冰状态损坏，已停止写入'); }
  if (!s || !['lastHumanAt', 'lastAttemptFor', 'claimedAt', 'lastSentAt']
    .every(k => s[k] === 0 || positive(s[k]))
    || typeof s.waiting !== 'boolean' || typeof s.pendingEngaged !== 'boolean'
    || !Array.isArray(s.history) || !Array.isArray(s.categories)) {
    throw new Error('群破冰状态损坏，已停止写入');
  }
  return {
    lastHumanAt: s.lastHumanAt, lastAttemptFor: s.lastAttemptFor, claimedAt: s.claimedAt,
    lastSentAt: s.lastSentAt, waiting: s.waiting, pendingEngaged: s.pendingEngaged,
    claimedTopic: isInspirationTopic(s.claimedTopic) ? s.claimedTopic : '',
    history: s.history.filter(row => positive(row?.at) && isGroupInspiration(row))
      .map(({ id, topic, source, at, engaged }) => ({ id, topic, source, at, engaged: engaged === true || null })),
    categories: s.categories.filter(pair => Array.isArray(pair) && pair.length === 2
      && isGroupInterest(pair[0]) && Number.isSafeInteger(pair[1])),
  };
}

function trim(s, now) {
  s.history = s.history.filter(x => x.at > now - 30 * DAY);
  s.categories = s.categories.filter(([, d]) => d > day(now) - 7);
}

function mayStart(s, now, incoming) {
  return fresh(now, incoming) && !s.waiting && s.lastHumanAt <= incoming
    && (!s.lastSentAt || day(now) > day(s.lastSentAt));
}

export function createGroupIceStore({ db, isClosed = () => false }) {
  const prepare = sql => db.prepareCached ? db.prepareCached(sql) : db.prepare(sql);
  function read(scope) {
    if (!prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qq_group_ice'").get()) return null;
    const row = prepare('SELECT state FROM qq_group_ice WHERE scope=?').get(scope);
    return row ? decode(row.state) : null;
  }

  // BEGIN IMMEDIATE serializes the test-and-set across connections. Reuse an
  // outer transaction when clearing a growth profile so both changes roll back.
  function change(key, edit) {
    const scope = keyFor(key);
    if (!scope || isClosed()) return false;
    // Earlier node:sqlite builds may lack isTransaction. SAVEPOINT is safe in either context.
    const nested = db.isTransaction !== false;
    let started = false;
    try {
      db.exec(nested ? 'SAVEPOINT group_ice_edit' : 'BEGIN IMMEDIATE');
      started = true;
      const current = read(scope);
      const next = current || empty();
      const accepted = edit(next, current !== null);
      if (accepted) {
        if (!current) db.exec('CREATE TABLE IF NOT EXISTS qq_group_ice (scope TEXT PRIMARY KEY, state TEXT NOT NULL)');
        prepare('INSERT INTO qq_group_ice(scope,state) VALUES(?,?) '
          + 'ON CONFLICT(scope) DO UPDATE SET state=excluded.state').run(scope, JSON.stringify(next));
      }
      db.exec(nested ? 'RELEASE group_ice_edit' : 'COMMIT');
      return accepted;
    } catch (error) {
      if (started) db.exec(nested ? 'ROLLBACK TO group_ice_edit; RELEASE group_ice_edit' : 'ROLLBACK');
      if (db.isTransaction !== true && [5, 6].includes(error?.errcode & 255)) return false;
      throw error;
    }
  }

  function snapshot(key, nowMs = Date.now()) {
    const scope = keyFor(key);
    if (!positive(nowMs)) return { history: [], lastSentAt: 0, lastAttemptFor: 0, recentCategories: [], waiting: false };
    const s = (scope && !isClosed() && read(scope)) || empty();
    trim(s, nowMs);
    const days = new Map();
    for (const [name, d] of s.categories) {
      if (d > day(nowMs)) continue;
      if (!days.has(name)) days.set(name, new Set());
      days.get(name).add(d);
    }
    const recentCategories = [...days].filter(([, d]) => d.size >= 2)
      .sort((a, b) => Math.max(...b[1]) - Math.max(...a[1]) || b[1].size - a[1].size)
      .map(([name]) => name);
    const history = s.history.filter(x => x.at <= nowMs).map(x => ({
      ...x, engaged: x.engaged === true ? true : nowMs - x.at >= DAY ? false : null,
    }));
    return { history, lastSentAt: s.lastSentAt, lastAttemptFor: s.lastAttemptFor, recentCategories, waiting: s.waiting };
  }

  function noteHuman(key, { nowMs, categories = [], engaged = false } = {}) {
    if (!positive(nowMs)) return false;
    return change(key, s => {
      if (nowMs < s.lastHumanAt || nowMs < s.lastSentAt) return false;
      trim(s, nowMs);
      s.lastHumanAt = nowMs;
      s.waiting = false;
      if (engaged === true) {
        if (s.claimedAt && nowMs >= s.claimedAt) s.pendingEngaged = true;
        else if (s.history[0] && nowMs - s.history[0].at < DAY) s.history[0].engaged = true;
      }
      const today = day(nowMs);
      for (const name of Array.isArray(categories) ? categories : []) {
        if (isGroupInterest(name) && !s.categories.some(([n, d]) => name === n && d === today)) {
          s.categories.push([name, today]);
        }
      }
      return true;
    });
  }

  function claim(key, { nowMs, lastIncomingAt, topic = '' } = {}) {
    if (!fresh(nowMs, lastIncomingAt) || (topic !== '' && !isInspirationTopic(topic))) return false;
    return change(key, s => {
      if (!mayStart(s, nowMs, lastIncomingAt) || lastIncomingAt <= s.lastAttemptFor
        || lastIncomingAt < s.claimedAt
        || (lastIncomingAt === s.claimedAt && s.lastHumanAt !== lastIncomingAt)) return false;
      trim(s, nowMs);
      s.lastAttemptFor = lastIncomingAt;
      s.claimedAt = nowMs;
      s.claimedTopic = topic;
      s.pendingEngaged = false;
      return true;
    });
  }

  function canSend(key, { nowMs, lastIncomingAt } = {}) {
    const scope = keyFor(key);
    if (!scope || isClosed() || !fresh(nowMs, lastIncomingAt)) return false;
    const s = read(scope);
    return !!s?.claimedAt && nowMs >= s.claimedAt && s.lastAttemptFor === lastIncomingAt
      && mayStart(s, nowMs, lastIncomingAt);
  }

  function markSent(key, { nowMs, lastIncomingAt, id, topic, source } = {}) {
    if (!positive(nowMs) || !positive(lastIncomingAt) || !isGroupInspiration({ id, topic, source })) return false;
    return change(key, s => {
      if (!s.claimedAt || s.claimedAt > nowMs || s.lastAttemptFor !== lastIncomingAt
        || (s.claimedTopic && s.claimedTopic !== topic)
        || (s.lastSentAt && day(nowMs) <= day(s.lastSentAt))) return false;
      // Delivery is already confirmed. A human may have spoken between the
      // final check and this receipt. Count the send without blocking that turn.
      trim(s, nowMs);
      s.history.unshift({ id, topic, source, at: nowMs, engaged: s.pendingEngaged || null });
      s.lastSentAt = nowMs;
      s.waiting = s.lastHumanAt <= lastIncomingAt;
      cancel(s);
      return true;
    });
  }

  function cancel(s) {
    s.claimedAt = 0;
    s.claimedTopic = '';
    s.pendingEngaged = false;
  }

  function forget(key, category) {
    if (!isGroupInterest(category)) return false;
    return change(key, (s, exists) => {
      if (!exists) return false;
      s.categories = s.categories.filter(([name]) => name !== category);
      // An unlabelled attempt cannot be proven unrelated. Keep the cooldown.
      if (!s.claimedTopic || s.claimedTopic === category) cancel(s);
      return true;
    });
  }

  function clear(key) {
    return change(key, (s, exists) => {
      if (!exists) return false;
      s.history = [];
      s.categories = [];
      cancel(s);
      return true;
    });
  }
  return { snapshot, noteHuman, claim, canSend, markSent, forget, clear };
}
