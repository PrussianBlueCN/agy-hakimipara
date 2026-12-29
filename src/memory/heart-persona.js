// The caller owns authorization, the transaction and the lifetime of this private growth row.
import { advance, beforeWake, date, fresh, observe, view } from './hakimi-heart-engine.js';
import { completeWish, forgetWishes, isWishData, listWishes, observeWishes } from './heart-wishes.js';

const DAY = 86_400_000;
const topics = ['摄影', '音乐', '美食', '星空', '散步', '阅读', '水族', '绘画'];
const habits = ['俏皮句尾', '睡前道别', '到家报平安', '早安招呼'];
const validDay = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const unique = a => [...new Set(a)];
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const validTime = n => Number.isFinite(n) && Number.isFinite(new Date(n + 28_800_000).getTime());
const strings = a => Array.isArray(a) && a.every(x => typeof x === 'string');

// The SQLite extension does not have its own enabled/blocked/evidence. An
// older journal may predate wishMeta, dreams, carryover and proactive limits.
export function isHeartData(h) {
  return record(h) && validDay(h.day)
    && (h.hybrid === true && h.mood == null || record(h.mood)
      && validTime(h.mood.at) && Number.isFinite(h.mood.v) && Number.isFinite(h.mood.b))
    && strings(h.today) && strings(h.wishes) && isWishData(h)
    && Array.isArray(h.events) && h.events.every(e => validTime(e?.at) && typeof e.why === 'string')
    && [h.diary, h.dreams ?? []].every(a => Array.isArray(a)
      && a.every(x => record(x) && typeof x.day === 'string' && typeof x.line === 'string'))
    && (h.dream == null || typeof h.dream === 'string')
    && (h.dreamDay == null || typeof h.dreamDay === 'string')
    && (h.wishMeta == null || record(h.wishMeta) && Object.values(h.wishMeta).every(record))
    && (h.count === undefined || Number.isSafeInteger(h.count) && h.count >= 0);
}

// Only the auxiliary fields live under heart. The counter is a snapshot for the
// diary when growth.observe has already moved on to the next day.
function saveHeart(s, h) {
  for (const k of ['enabled', 'hybrid', 'host', 'topics', 'habits', 'blocked', 'quietUntil']) delete h[k];
  if (s.day === h.day) h.count = s.count;
  s.heart = h;
}

function archiveDream(h) {
  if (!h.dream) return;
  const day = h.dreamDay || h.day;
  h.dreams ??= [];
  if (!h.dreams.some(d => d.day === day && d.line === h.dream)) {
    h.dreams.unshift({ day, line: h.dream });
  }
}

function forget(h, k, importing = false) {
  h.today = h.today.filter(x => x !== k);
  forgetWishes(h, k);
  if (h.pending?.k === k) h.pending = null;
  if (h.last?.k === k) h.last = null;
  // Old dreams have no topic tags. Do not prompt on a possibly blocked
  // dream, but keep legacy text visible in the owner's journal.
  if (topics.includes(k) && h.dream) {
    h.dreamTold = true;
    if (!importing) {
      archiveDream(h);
      h.dream = '';
    }
  }
}

// A row with heart has already been migrated. Replaying the unmodified source
// file must not undo a subsequent pause, completion, revoke or restore.
export function mergeHeart(s, legacy, t, legacyConfig = {}) {
  if (s == null && legacy == null) return null;
  s ??= { enabled: true, linked: false, evidence: {}, blocked: [], history: [], count: 0 };
  if (s.heart != null) {
    if (!isHeartData(s.heart)) throw new Error('私聊心智档案格式异常，无法合并');
    return s;
  }
  const h = { ...fresh(t), ...structuredClone(legacy || {}) };
  // A legacy file can supply journal entries, never consent for the current account.
  delete h.shareOptIn;
  if (!h.mood && h.hybrid) h.mood = fresh(t).mood;
  h.wishMeta ??= {};
  if ((legacy != null && !record(legacy)) || !isHeartData(h) || typeof h.enabled !== 'boolean' || !strings(h.blocked)
    || ![h.topics, h.habits].every(x => record(x) && Object.values(x).every(Array.isArray))) {
    throw new Error('私聊心智档案格式异常，无法合并');
  }
  if (!legacy && s.day) {
    h.day = s.day;
    h.count = s.count;
    h.today = topics.filter(k => s.evidence[k]?.includes(s.day) && !s.blocked.includes(k));
  }
  archiveDream(h);
  // A pause cancels delivery, but a dated wish remains part of the journal.
  const pending = s.pending;
  s.enabled = s.enabled === true && h.enabled && legacyConfig.enabled !== false;
  if (!s.enabled) {
    s.linked = false;
    delete s.pending;
    s.last = null;
  }
  s.blocked = unique([...s.blocked, ...h.blocked]);
  if (h.quietUntil > (s.quietUntil || 0)) s.quietUntil = h.quietUntil;
  if (!s.day && legacy) {
    s.day = h.day;
    s.count = h.count;
  }
  // In a linked MOD these stamps were only dream fragments. Standalone
  // observations, in contrast, are dated evidence and can be unioned once.
  for (const k of [...topics, ...habits]) {
    const reset = s.history.some(e => ['撤销 ', '停用 ', '恢复 '].some(a => e.why?.startsWith(a + k)));
    if (s.blocked.includes(k) || reset) {
      forget(h, k, true);
      if (s.blocked.includes(k)) {
        delete s.evidence[k];
        if (s.pending?.key === k) delete s.pending;
      }
      continue;
    }
    const dates = (h.topics[k] || h.habits[k] || []).filter(d => validDay(d) && d <= date(t));
    if (!h.hybrid && dates.length) s.evidence[k] = unique([...(s.evidence[k] || []), ...dates]).sort();
  }
  if (pending && t >= pending.at && t - pending.at < 7 * DAY
    && topics.includes(pending.key) && !s.blocked.includes(pending.key)
    && !h.wishes.includes(pending.key)) {
    h.wishes.push(pending.key);
    h.wishMeta[pending.key] = { createdAt: pending.at, remindedAt: 0 };
  }
  h.pending = null;
  saveHeart(s, h);
  return s;
}

function projectDates(s, h, t) {
  h.topics = {};
  h.habits = {};
  const since = date(t - 29 * DAY), today = date(t);
  for (const [names, table] of [[topics, h.topics], [habits, h.habits]]) {
    for (const k of names) {
      if (h.blocked.includes(k)) continue;
      const dates = (s.evidence[k] || []).filter(d => d >= since && d <= today);
      if (dates.length) table[k] = unique(dates).sort();
    }
  }
}

function project(s, t, config) {
  if (!s.heart) mergeHeart(s, null, t);
  const h = { ...fresh(t), ...structuredClone(s.heart), enabled: s.enabled, blocked: [...s.blocked],
    hybrid: false, host: undefined, quietUntil: s.quietUntil || 0 };
  h.mood ??= fresh(t).mood;
  h.wishMeta ??= {};
  h.today = h.today.filter(k => !h.blocked.includes(k));
  for (const k of h.blocked) if (h.wishes.includes(k)) forgetWishes(h, k);
  if (s.day === h.day) h.count = s.count;
  // Growth may already include this morning's first message. Its topics
  // cannot have caused last night's diary or dream.
  const rolled = h.enabled && h.day < date(t);
  projectDates(s, h, rolled ? Date.parse(h.day + 'T12:00:00+08:00') : t);
  advance(h, t, config);
  if (rolled) projectDates(s, h, t);
  if (s.day === h.day) h.count = s.count;
  return h;
}

export function syncHeart(s, action, item, t) {
  if (!s.heart) mergeHeart(s, null, t);
  const h = s.heart;
  if (action === '暂停' || action === '断开') {
    h.pending = null;
    h.last = null;
  }
  if (action === '停用' || action === '撤销') forget(h, item);
  return s;
}

export function observeHeart(s, text, t, config = {}) {
  if (!s?.enabled || typeof text !== 'string' || !text.trim()) return false;
  const h = project(s, t, config);
  // Called only after growth accepts and counts a normal interaction.
  const count = h.count;
  // Preserve the engine's filters, sleep and mood transitions. It must never
  // infer a joint wish from a future-tense keyword such as “下次” on its own.
  observe(h, text, t, config, { suppressWishes: true });
  if (h.count > count) {
    // Direct callers can also hit the engine's revoke branch, which removes
    // the legacy topic. Remove its detail rows in the same update.
    for (const k of h.blocked) if (!s.blocked.includes(k)) forgetWishes(h, k);
    const interests = topics.filter(k => h.topics[k]?.length >= 2 && !h.blocked.includes(k));
    observeWishes(h, { text, nowMs: t, interests, blocked: h.blocked, allowSelf: config.dynamicWishes !== true });
  }
  h.count = count;
  saveHeart(s, h);
  return true;
}

export function heartView(s, t, config = {}) {
  if (!s) return null;
  // Preview a rollover without adopting a legacy row, consuming the dream,
  // or touching the caller's state. Only the next write commits the roll.
  if (!s.heart) s = structuredClone(s);
  const h = project(s, t, config);
  h.host = { blocked: h.blocked, events: s.history,
    samples: (s.samples || []).filter(p => p.at >= t - 7 * DAY && p.at <= t) };
  // The generic thought generator cannot distinguish a legacy note from a
  // shared wish. Its topic suggestions should come only from interests.
  const result = view({ ...h, wishes: [] }, t);
  result.wishes = h.wishes;
  result.wishDetails = listWishes(h);
  result.linked = Boolean(s.linked);
  result.count = s.day === date(t) ? s.count : 0;
  return structuredClone(result);
}

function wishLines(v, detailed) {
  const lines = [];
  for (const [kind, title] of [['shared', '共同心愿'], ['self', '我的想法（未约定）'], ['legacy', '旧心愿（来源未明）']]) {
    const entries = v.wishDetails.filter(w => w.source === kind);
    if (entries.length) lines.push(title + ' · ' + (detailed
      ? entries.map(w => w.id === w.topic ? w.topic : w.id + ' ' + w.text).join('、')
      : unique(entries.map(w => w.topic)).join('、')));
  }
  if (!lines.length) return '心愿 · 暂无';
  if (detailed) {
    const first = v.wishDetails.find(w => w.id !== w.topic) || v.wishDetails[0];
    lines.push('标记完成用 /心 完成 ' + first.id);
    const own = v.wishDetails.find(w => w.source === 'self');
    if (own) lines.push('放下我的想法用 /心 放下 ' + own.id);
  }
  return lines.join('\n');
}

export function heartCommand(s, action, item, t, config = {}) {
  if (!s || !['状态', '日记', '梦境', '心愿', '成长', '完成', '放下', '平复'].includes(action)) return null;
  if (action === '放下' && (!s.heart?.wishBook || typeof item !== 'string' || !/^W[1-9]\d{0,14}$/i.test(item))) return null;
  if (action === '完成' || action === '放下' || action === '平复') {
    const h = project(s, t, config);
    if (action !== '平复') {
      if (/^w\d+$/.test(item)) item = item.toUpperCase();
      const choices = listWishes(h).filter(w => w.id === item || w.topic === item);
      if (action === '放下' && (choices.length !== 1 || choices[0].source !== 'self')) return null;
      if (choices.length > 1) {
        return '同类心愿有多条，请按编号完成。\n' + wishLines({ wishDetails: choices }, true);
      }
      if (!choices.length || !completeWish(h, item)) return null;
      const { topic } = choices[0];
      if (action === '完成') {
        if (s.pending?.key === topic) delete s.pending;
        if (h.pending?.k === topic) h.pending = null;
      }
    } else {
      h.mood = { v: 0, b: 0, at: t };
      h.lastMood = 0;
      h.yesterdayMood = null;
      item = '心情';
    }
    h.events.unshift({ at: t, why: action + ' · ' + item });
    h.events = h.events.slice(0, 40);
    saveHeart(s, h);
    return '已' + action + ' · ' + item;
  }
  const v = heartView(s, t, config);
  switch (action) {
    case '状态':
      return [
        v.enabled ? '哈基米之心已开启' : '哈基米之心已暂停',
        v.sleeping ? '正在休息' : '心情 · ' + v.mood.name +
          (v.mood.carryoverFrom ? '（承接昨日' + v.mood.carryoverFrom + '）' : ''),
        v.thought,
        '兴趣 · ' + (v.interests.join('、') || '积累中'),
        '习惯 · ' + (v.habits.join('、') || '积累中'),
        wishLines(v, false),
        '停用 · ' + (v.blocked.join('、') || '无'),
        v.dream && '梦境 · ' + v.dream,
      ].filter(Boolean).join('\n');
    case '日记':
      return v.diary.slice(0, 3).map(x => x.day + ' ' + x.line).join('\n') || '跨日后整理第一篇手记。';
    case '梦境':
      return v.dream || '今天还没有记住梦。';
    case '心愿':
      return wishLines(v, true);
    case '成长':
      return v.events.slice(0, 8).map(e => date(e.at) + ' ' + e.why).join('\n') || '还没有成长记录。';
  }
}

export function heartWake(s, ctx, t, config = {}) {
  // Owner proactive suggestions have their own delivery receipt. Never let
  // the upstream engine debit the allowance while it is still a proposal.
  if (!s?.enabled || ctx.reason === 'proactiveCheck') return '';
  const h = project(s, t, config);
  // The regular growth hint already owns interests and habits. advance()
  // above used their actual dates to finish the diary and build the dream.
  h.topics = {};
  h.habits = {};
  h.pending = null;
  const result = !ctx.quiet && !ctx.sleeping
    ? beforeWake(h, { ...ctx, config }, t) : null;
  saveHeart(s, h);
  return result?.extraPrompt || '';
}

export function heartAfterReply(s, messages, t) {
  if (!s?.enabled || !s.heart?.pending) return false;
  const h = s.heart;
  const p = h.pending;
  h.pending = null;
  if (t >= p.at && t - p.at < 600_000 && !s.blocked.includes(p.k)
    && Array.isArray(messages) && messages.some(x => String(x || '').includes(p.k))) h.last = p;
  return true;
}
