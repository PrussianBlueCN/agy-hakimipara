import { normalizeSensitiveText } from '../sensitive.js';
import { date, isInDndWindow } from './hakimi-heart-engine.js';
import { heartView, isHeartData } from './heart-persona.js';
import { isWishReady, listWishes, noteWishSent, wishMentioned } from './heart-wishes.js';

const DAY = 86_400_000;
const compact = text => normalizeSensitiveText(text).replace(/[\p{P}\p{Z}\p{C}\p{S}]/gu, '');

// Only use these authored ideas with a stable interest in this private profile.
// Require two details to match a paraphrase. A topic word alone is not delivery.
const ideas = [
  ['摄影', '如果只留一扇亮着的窗，夜景会不会更像电影？', /窗/, /夜景|电影/],
  ['音乐', '想给雨声配一段只有三个音的前奏。', /雨声|下雨/, /前奏|三个音/],
  ['美食', '热可可里加一点橙皮，会不会有冬天的味道？', /可可/, /橙皮|橘皮/],
  ['星空', '如果可以重画星座，我想在天上连出一只小猫。', /星座|星星/, /猫/],
  ['散步', '要是地图只标出长椅和树荫，散步的路线会变成什么样？', /地图|路线/, /长椅|树荫/],
  ['阅读', '想做一张能记住上个章节最后一句话的书签。', /书签/, /一句|章节/],
  ['水族', '如果把水草当成森林，小鱼会不会也有自己的林间小路？', /水草/, /森林|林间/],
  ['绘画', '只用两种颜色画晚霞，你会挑哪两种？', /晚霞|夕阳/, /两种|双色/],
].map(([topic, text, a, b]) => ({ id: 'idea/' + topic + '/1', source: 'idea', topic, text, a, b }));

const obligation = /答应|答應|承诺|承諾|许诺|约定|約定|约好|说定|说好(?!看|玩|吃|听|笑|奇|像)|保证过|发过誓|一言为定|拉[勾钩]|同意过|同意了|答复过|立过约|you(?:had|ve)?promised|we(?:had)?agreed/i;
const pressure = /欠(?:着|了|给)?我|兑现|履[约行]|失约|守约|赴约|违约|到期|别忘|提醒[你您]|催[你您]|该还|记得要|必须|不许反悔|不准反悔|帮你记着|准时叫你|明早叫你|youoweme/i;
const ownerAttribution = /(?:你|您|主人|咱们|我们|咱俩|我俩)(?:以前|之前|上次|前几天|曾经|原来|还|不是|明明|也|早就|一直|当时|都|和我|跟我|对我|在群里){0,5}(?:说过|提过|提议|提到过|提的|说想|说要|说的|商量过|聊过|计划过|许过|的心愿|的愿望)/;
const pastIdea = /(?:上次|之前|当时|曾经|原来|记得)(?:你|您|主人|我们|咱俩|咱们)(?:说|提|想|要)|(?:你|您|主人|我们|咱俩|咱们)(?:上次|以前|之前|曾经|一直|早就)(?:说|提|想|要|打算)|共同的?(?:心愿|愿望|想法)|yousaidyouwanted/i;
const attributedWish = /(?:你|您|主人|我们|咱们|咱俩|我俩)(?:一直|早就|也|都|很|之前|本来|原来|还|曾经|不是|一起){0,5}(?:想(?!不想|起|到|象)|期待|希望)/;
const claimedOath = /(?:你|您|主人|我们|咱们|咱俩|我俩).{0,12}(?:保证|保證|发誓|發誓|起誓|立誓|许下(?:过)?诺言|许下(?:过)?誓言|打过包票|打包票)/;

const statedPromise = /(?:你|您|主人|咱们|我们).{0,8}(?:说|說|讲)(?:过|過|了|好)?(?:你|您|一定|肯定|到时|要|会|會){1,4}(?:帮|帮忙|给|陪|替|带|负责|兑现|跟我|和我)|yousaidyou(?:would|d)/i;

// This check is scoped to an active heart suggestion, never to ordinary replies,
// genuine appointments, reminders, or unrelated private or group conversations.
export function isMisattributedShare(text, source) {
  if (!['shared', 'self', 'idea'].includes(source)) return false;
  const line = compact(text);
  if (source === 'self' && (line.includes('我想我想') || attributedWish.test(line))) return true;
  if (obligation.test(line) || pressure.test(line) || statedPromise.test(line) || claimedOath.test(line)) return true;
  return source !== 'shared' && (ownerAttribution.test(line) || pastIdea.test(line));
}

function suggestion({ id, source, topic, text, origin }) {
  const lead = source === 'shared'
    ? '你和对方聊过一个共同心愿，有空可以问问对方还有没有兴致。'
    : source === 'self'
      ? '这是你自己新萌生的愿望。只用第一人称提出设想，别说是对方提过、想做或同意的事。'
      : '这是你自己的生活灵感。只当作想象，不编造成真实经历或对方的愿望。';
  const sentence = origin === 'helium-low' ? '下面已是完整的一句话，直接用原句即可。' : '';
  const prompt = '【本轮私聊可选话题】' + lead + sentence + '「' + text + '」' +
    '双方都没有因此作出承诺。只聊这一个想法，不催促，不创建提醒、任务或约定。若不合适，保持沉默。';
  return { id, source, topic, text, prompt, ...(origin && { origin }) };
}

function activeRow(s, t) {
  if (!Number.isSafeInteger(t) || t <= 0 || t > 8.64e15 - DAY || s?.enabled !== true || s.group
      || !isHeartData(s.heart) || !Array.isArray(s.blocked)
      || !s.evidence || !Array.isArray(s.history) || s.quietUntil > t) return false;
  const h = s.heart;
  return h.enabled !== false && !(h.quietUntil > t);
}

function hasRoom(s, t) {
  if (!activeRow(s, t)) return false;
  const h = s.heart;
  return !(h.proactiveDay === date(t) && h.proactiveCount > 0) && (!h.shareAt || t - h.shareAt >= DAY);
}

function sharingProfile(s, config, nowMs) {
  if (config?.share !== true || config.proactiveMuted || config.enabled === false || config.hints === false
      || isInDndWindow(nowMs, config) || (s.heart.hintAt && nowMs - s.heart.hintAt < 600_000)) return null;
  const v = heartView(s, nowMs, config);
  return v.enabled && !v.sleeping && !['低落', '委屈'].includes(v.mood.name) ? v : null;
}

function eligibleIdeas(s, profile, wishes, t) {
  const held = new Set([...s.heart.wishes, ...wishes.map(w => w.topic)]);
  return ideas.filter(i => profile.interests.includes(i.topic) && !held.has(i.topic)
    && !s.blocked.includes(i.topic) && (!s.heart.ideaSentAt?.[i.id] || t - s.heart.ideaSentAt[i.id] >= 30 * DAY));
}

// The scheduler owns the time slot, scope/owner validation and delivery identity.
// Previewing, dropping or regenerating the prompt must never consume a reminder.
export function pickHeartShare(s, config, nowMs) {
  if (!hasRoom(s, nowMs)) return null;
  const profile = sharingProfile(s, config, nowMs);
  if (!profile) return null;
  const wishes = profile.wishDetails;
  const shared = new Set(wishes.filter(w => w.source === 'shared').map(w => w.topic));
  const ready = wishes.filter(w => isWishReady(w, nowMs) && !s.blocked.includes(w.topic)
    && (w.source === 'shared' || w.source === 'self' && !shared.has(w.topic)));
  ready.sort((a, b) => Number(a.source !== 'shared') - Number(b.source !== 'shared')
    || (a.remindedAt || a.createdAt) - (b.remindedAt || b.createdAt));
  if (ready.length) return suggestion(ready[0]);
  // An empty generation or an unanswered wish is never an invitation to
  // fill the same slot with one of the old fixed examples.
  if (config.dynamicWishes === true) return null;
  const pool = eligibleIdeas(s, profile, wishes, nowMs);
  const day = Math.floor((nowMs + 28_800_000) / DAY);
  return pool.length ? suggestion(pool[day % pool.length]) : null;
}

function same(a, b) {
  return a.id === b.id && a.source === b.source && a.topic === b.topic && a.text === b.text && a.origin === b.origin;
}

// The first acknowledged bubble has already used the slot. For the remainder
// of the same batch, recheck all other gates and the original receipt identity.
export function canFinishShare(s, config, candidate, nowMs) {
  if (!candidate || !activeRow(s, nowMs) || s.blocked.includes(candidate.topic)) return false;
  const h = s.heart;
  if (!h.shareAt || nowMs < h.shareAt || nowMs - h.shareAt >= 600_000
      || h.last?.kind !== 'share' || h.last.at !== h.shareAt || h.last.k !== candidate.topic) return false;
  const profile = sharingProfile(s, config, nowMs);
  if (!profile) return false;
  if (candidate.source === 'idea') {
    return config.dynamicWishes !== true && ideas.some(i => same(i, candidate)) && profile.interests.includes(candidate.topic)
      && !h.wishes.includes(candidate.topic) && h.ideaSentAt?.[candidate.id] === h.shareAt;
  }
  return ['shared', 'self'].includes(candidate.source)
    && profile.wishDetails.some(w => same(w, candidate) && w.remindedAt === h.shareAt);
}

// Call only with actual outbound text for this exact turn. Persist on true.
// Do not advance the diary, consume a dream, or re-read any other chat here.
export function confirmHeartShare(s, candidate, messages, nowMs) {
  if (!candidate || !Array.isArray(messages) || !hasRoom(s, nowMs) || s.blocked.includes(candidate.topic)) return false;
  const line = messages.filter(x => typeof x === 'string').join('\n').trim();
  if (!line || compact(line) === candidate.topic || isMisattributedShare(line, candidate.source)) return false;
  const h = s.heart;
  const wishes = listWishes(h);
  if (candidate.source === 'idea') {
    const idea = eligibleIdeas(s, heartView(s, nowMs), wishes, nowMs).find(i => same(i, candidate));
    const normalized = compact(line);
    if (!idea || !idea.a.test(normalized) || !idea.b.test(normalized)) return false;
    h.ideaSentAt = { ...h.ideaSentAt, [idea.id]: nowMs };
  } else {
    const wish = wishes.find(w => same(w, candidate));
    if (!wish || !isWishReady(wish, nowMs) || !wishMentioned(wish, line)
        || !noteWishSent(h, wish.id, nowMs)) return false;
  }
  h.shareAt = nowMs;
  h.proactiveDay = date(nowMs);
  h.proactiveCount = 1;
  h.last = { k: candidate.topic, kind: 'share', at: nowMs };
  return true;
}
