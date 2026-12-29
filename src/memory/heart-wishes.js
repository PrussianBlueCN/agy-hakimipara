// Only the private growth record owns this journal. It has no timer, sender,
// promise IDs or due dates. Both proposals and receipts are bound to one wish.
import { createHash } from 'node:crypto';
import { normalizeSensitiveText, SENSITIVE_RE } from '../sensitive.js';
import { isSafeDreamText, mentionsDream } from './heart-wish-text.js';

const DAY = 86_400_000;
const day = t => Math.floor((t + 8 * 3600_000) / DAY);
const time = t => Number.isSafeInteger(t) && t >= 0 && t < 8.64e15;
const dict = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const validId = id => typeof id === 'string' && /^W[1-9]\d{0,14}$/.test(id);
const maxEntries = 64;
const maxSeq = 999_999_999_999_999;
const hasSpace = (b, n) => b.seq <= maxSeq - n && b.items.length + n <= maxEntries;
const dreamOrigin = 'helium-low';
const historySize = 16;

// Old self entries and shared plans must still match the closed vocabulary.
// Only new first-person wishes use the separate text validator.
const selfIdeas = new Map([
  ['摄影', ['做一本光影相册', /摄影|相机|拍照|镜头|拍月亮|拍日出|拍猫/, /光影.{0,4}相册/]],
  ['音乐', ['编一首雨声小曲', /音乐|听歌|钢琴|吉他|旋律|唱歌/, /雨声.{0,5}(?:歌|曲|旋律|前奏)/]],
  ['美食', ['做一份橙香甜点', /美食|咖啡|做饭|甜品|蛋糕|烘焙/, /橙.{0,5}(?:甜点|甜品|蛋糕)/]],
  ['星空', ['做一张星图', /星空|星星|银河|天文|流星/, /星图/]],
  ['散步', ['画一张散步地图', /散步|跑步|旅行|爬山|骑行/, /散步.{0,5}地图/]],
  ['阅读', ['做一枚书签', /阅读|读书|看书|小说|图书馆/, /书签/]],
  ['水族', ['设计一个水草缸', /鱼缸|水草|养鱼|水族/, /水草.{0,3}缸/]],
  ['绘画', ['画一幅双色晚霞', /绘画|插画|涂鸦|水彩|画画/, /(?:双色|两种颜色).{0,5}晚霞/]],
  ['游戏', ['设计一个小游戏', /游戏|联机|开黑|通关|副本|排位|手柄|手游|塞尔达|原神|王者荣耀|我的世界|steam|dota/i, /(?:设计|编|做|开发).{0,6}小游戏/]],
  ['动画', ['画一段动画分镜', /动画|动漫|番剧|追番|看番|新番|补番|二次元/, /动画.{0,4}分镜/]],
  ['电影', ['设计一张电影海报', /电影|影院|影评|看大片/, /电影.{0,4}海报/]],
]);
const dreamTopic = topic => selfIdeas.has(topic) || topic === '日常';

// Match the entire activity in a direct invitation, and the concrete
// subject in a later message, allowing a different order and aspect.
const activities = [
  ['摄影', '拍月亮', /^拍(?:一张|一下|几张)?(?:月亮|月球|月色|月景)$/, /月亮|月球|月色|月景/],
  ['摄影', '拍日出', /^拍(?:一张|一下|几张)?(?:日出|朝霞)$/, /日出|朝霞/],
  ['摄影', '拍日落', /^拍(?:一张|一下|几张)?(?:日落|晚霞|夕阳)$/, /日落|晚霞|夕阳/],
  ['摄影', '给猫拍照', /^(?:给(?:小|我家)?猫(?:咪|猫)?拍(?:照|照片)|拍(?:一张|几张)?(?:小|我家)?猫(?:咪|猫)?)$/, /猫/],
  ['摄影', '拍夜景', /^拍(?:一张|一下|几张)?夜景$/, /夜景/],
  ['摄影', '拍照', /^(?:拍照|拍照片|摄影|学摄影)$/, /拍(?:好|完|了|过)?(?:照|照片)|学摄影/],
  ['音乐', '听音乐', /^听(?:音乐|歌)$/, /听.{0,4}(?:歌|音乐)/],
  ['音乐', '弹吉他', /^(?:弹|学|练)(?:弹)?吉他$/, /吉他/],
  ['音乐', '唱歌', /^唱歌$/, /唱.{0,4}歌/],
  ['美食', '喝咖啡', /^喝(?:一杯|杯)?咖啡$/, /咖啡/],
  ['美食', '做蛋糕', /^(?:做|烤)(?:个|一个)?蛋糕$/, /蛋糕/],
  ['美食', '做饭', /^(?:做饭|下厨)$/, /做.{0,4}饭|下厨/],
  ['星空', '看星星', /^看(?:星星|星空|银河)$/, /星空|星星|银河/],
  ['星空', '看流星雨', /^看流星雨$/, /流星雨/],
  ['散步', '散步', /^(?:散步|散散步)$/, /散步|散散步/],
  ['散步', '爬山', /^爬山$/, /爬.{0,4}山/],
  ['阅读', '读书', /^(?:读书|看书|看小说)$/, /读书|看书|看小说/],
  ['水族', '养鱼', /^养(?:小)?鱼$/, /养.{0,4}鱼/],
  ['绘画', '画画', /^(?:画画|画插画|涂鸦)$/, /画画|画插画|涂鸦/],
  ['游戏', '玩游戏', /^(?:打游戏|玩游戏|开黑|联机|玩一局游戏)$/, /(?:打|玩).{0,5}游戏|开黑|联机/],
  ['动画', '看动画', /^(?:看动画片?|看动漫|追番|看番|补番)$/, /(?:看|追|补).{0,3}(?:动画|动漫|番)/],
  ['电影', '看电影', /^看(?:这部|一部|个|场|那部)?电影$/, /看.{0,5}电影/],
];
for (const title of ['星际穿越', '盗梦空间', '流浪地球', '流浪地球二', '三体', '千与千寻', '龙猫', '你的名字', '海上钢琴师', '机器人总动员', '寻梦环游记']) {
  activities.push(['电影', '看《' + title + '》', new RegExp('^看(?:电影)?(?:《' + title + '》|' + title + ')$'), new RegExp(title)]);
}
const shared = new Map(activities.map(([topic, text, pattern, mention]) => [text, { topic, pattern, mention }]));

export function isSafeWish(w) {
  if (!dict(w) || !validId(w.id) || !time(w.createdAt)
    || !time(w.remindedAt) || !time(w.engagedAt) || w.createdAt === 0
    || (w.remindedAt && w.remindedAt < w.createdAt) || (w.engagedAt && (!w.remindedAt || w.engagedAt < w.createdAt))) return false;
  if (w.origin === dreamOrigin) return w.source === 'self' && dreamTopic(w.topic) && isSafeDreamText(w.text);
  if (w.origin !== undefined || !selfIdeas.has(w.topic)) return false;
  if (w.source === 'self') return w.text === selfIdeas.get(w.topic)[0];
  return w.source === 'shared' && shared.get(w.text)?.topic === w.topic;
}

export function isWishReady(w, nowMs) {
  if (!isSafeWish(w) || !time(nowMs) || nowMs < w.createdAt || nowMs < w.engagedAt) return false;
  if (w.source === 'shared' && nowMs - w.createdAt < 3 * DAY) return false;
  return !w.remindedAt || (w.engagedAt > w.remindedAt && nowMs - w.remindedAt >= 7 * DAY);
}

export function wishMentioned(w, text) {
  if (!isSafeWish(w) || typeof text !== 'string' || text.length > 2000) return false;
  if (w.origin === dreamOrigin) return mentionsDream(w.text, text);
  const clauses = normalizeSensitiveText(text).replace(/\s/g, '').split(/[,。!？?;]/);
  return clauses.some(line => mentionsActivity(w, line));
}

function mentionsActivity(w, line) {
  if (w.source === 'self') return selfIdeas.get(w.topic)[2].test(line);
  if (!shared.get(w.text).mention.test(line)) return false;
  if (w.topic === '摄影') {
    if (w.text === '拍照' && /月亮|月球|日出|日落|朝霞|晚霞|夕阳|猫|夜景/.test(line)) return false;
    if (w.text === '拍照') return true;
    return /拍|照片/.test(line);
  }
  if (w.topic === '电影') {
    if (w.text === '看电影') return !/[《》]/.test(line) && !activities.some(([topic, text, , mention]) =>
      topic === '电影' && text !== '看电影' && mention.test(line));
    if (w.text === '看《流浪地球》' && /流浪地球(?:二|2)/.test(line)) return false;
    return /看|观影|重温/.test(line);
  }
  if (w.text === '弹吉他') return /弹|学|练/.test(line);
  if (w.text === '喝咖啡') return /喝|尝/.test(line);
  if (w.text === '做蛋糕') return /做|烤|烘焙/.test(line);
  if (w.topic === '星空') return /看|观|数星星/.test(line);
  return true;
}

// The legacy arrays remain the index for older clients. Only an old
// category which acquires a sibling needs its own new W number.
export function isWishData(h) {
  if (!dict(h)) return false;
  if (!Object.hasOwn(h, 'wishBook')) return true;
  const b = h.wishBook;
  if (!dict(b) || !Number.isSafeInteger(b.seq) || b.seq < 0 || b.seq > maxSeq
    || !Array.isArray(b.items) || b.items.length > maxEntries || !Array.isArray(b.imagined)
    || new Set(b.imagined).size !== b.imagined.length || !b.imagined.every(k => selfIdeas.has(k))
    || !dict(b.seen) || !Object.entries(b.seen).every(([k, t]) => selfIdeas.has(k) && time(t))
    || !time(b.lastSelfAt) || !Array.isArray(h.wishes)) return false;
  const ids = new Set(), labels = new Set();
  for (const w of b.items) {
    if (!dict(w) || !validId(w.id) || ids.has(w.id) || Number(w.id.slice(1)) > b.seq || !h.wishes.includes(w.topic)) return false;
    if (w.source === 'legacy') {
      if (w.origin !== undefined || !selfIdeas.has(w.topic) || w.text !== w.topic || !time(w.createdAt)
        || !time(w.remindedAt) || w.engagedAt !== 0) return false;
    } else if (!isSafeWish(w)) return false;
    if (labels.has(w.text)) return false;
    labels.add(w.text);
    ids.add(w.id);
  }
  return true;
}

function asLegacy(h, topic) {
  const m = h.wishMeta?.[topic];
  return { id: topic, source: 'legacy', topic, text: topic, createdAt: time(m?.createdAt) ? m.createdAt : 0,
    remindedAt: time(m?.remindedAt) ? m.remindedAt : 0, engagedAt: 0 };
}

export function listWishes(h) {
  if (!isWishData(h) || !Array.isArray(h.wishes)) return [];
  return h.wishes.flatMap(topic => {
    const rows = h.wishBook?.items.filter(w => w.topic === topic);
    return rows?.length ? rows.map(w => ({ ...w })) : [asLegacy(h, topic)];
  });
}

function ensure(h) {
  return h.wishBook ??= { seq: 0, items: [], imagined: [], seen: {}, lastSelfAt: 0 };
}

function sync(h, topic) {
  if (Array.isArray(h.wishSources)) {
    h.wishSources = h.wishSources.filter(r => h.wishBook?.items.some(w =>
      w.origin === dreamOrigin && w.id === r?.wishId && w.createdAt === r.createdAt));
    if (!h.wishSources.length) delete h.wishSources;
  }
  const rows = h.wishBook?.items.filter(w => w.topic === topic) || [];
  if (!rows.length) {
    h.wishes = h.wishes.filter(k => k !== topic);
    if (h.wishMeta) delete h.wishMeta[topic];
    if (h.pending?.k === topic) h.pending = null;
    return;
  }
  if (!h.wishes.includes(topic)) h.wishes.push(topic);
  h.wishMeta ??= {};
  const first = rows[0];
  if (first.source !== 'legacy') h.wishMeta[topic] = { createdAt: first.createdAt, remindedAt: Math.max(...rows.map(w => w.remindedAt)) };
}

function insert(h, source, topic, text, now) {
  const b = ensure(h);
  const sibling = h.wishes.includes(topic) && !b.items.some(w => w.topic === topic);
  if (!hasSpace(b, sibling ? 2 : 1)) return null;
  if (sibling) {
    b.items.push({ ...asLegacy(h, topic), id: 'W' + ++b.seq });
  }
  const row = { id: 'W' + ++b.seq, source, topic, text, createdAt: now, remindedAt: 0, engagedAt: 0 };
  b.items.push(row);
  sync(h, topic);
  return row;
}

// Pure preflight. The owning growth row supplies enabled/blocked when they
// are stored outside the journal. An old imagined label covers one template
// only, not every future wish in the same category.
export function canAddDream(h, topic, nowMs) {
  if (!dreamTopic(topic) || !time(nowMs) || !nowMs || !isWishData(h)
    || (h.enabled !== undefined && h.enabled !== true) || (h.wishMeta != null && !dict(h.wishMeta))
    || !Array.isArray(h.wishes) || h.wishes.some(k => typeof k !== 'string' || k === topic)
    || (h.blocked !== undefined && (!Array.isArray(h.blocked) || h.blocked.includes(topic)))) return false;
  const b = h.wishBook;
  if (!b) return true;
  const self = b.items.filter(w => w.source === 'self');
  return hasSpace(b, 1) && self.length < 3
    && (!b.lastSelfAt || nowMs - b.lastSelfAt >= 7 * DAY)
    && self.every(w => nowMs - w.createdAt >= 7 * DAY);
}

// Closed entries leave no sentence or category in the duplicate history.
// A damaged optional history must never make the journal unreadable.
const body = text => normalizeSensitiveText(text).replace(/[\p{P}\s]/gu, '').replace(/^我想/, '');
function recentHashes(b) {
  return Array.isArray(b?.dreamHashes) ? b.dreamHashes.slice(-historySize)
    .filter(x => typeof x === 'string' && /^[a-f0-9]{32}$/.test(x)) : [];
}

export function addDream(h, idea, nowMs) {
  if (!dict(idea) || !canAddDream(h, idea.topic, nowMs) || !isSafeDreamText(idea.text)) return null;
  const { topic, text } = idea;
  const value = body(text);
  const hash = createHash('sha256').update(value).digest('hex').slice(0, 32);
  const b = h.wishBook;
  const hashes = recentHashes(b);
  if (hashes.includes(hash) || b?.items.some(w => body(w.text) === value)
    || b?.imagined.some(k => body(selfIdeas.get(k)[0]) === value)) return null;
  const row = insert(h, 'self', topic, text, nowMs);
  if (!row) return null;
  row.origin = dreamOrigin;
  h.wishBook.lastSelfAt = nowMs;
  h.wishBook.dreamHashes = [...hashes, hash].slice(-historySize);
  return { ...row };
}

export function completeWish(h, item) {
  if (typeof item !== 'string' || !item) return false;
  const matches = listWishes(h).filter(w => w.topic === item || w.id === item);
  if (matches.length !== 1) return false;
  const w = matches[0];
  if (h.wishBook) h.wishBook.items = h.wishBook.items.filter(row => row.id !== w.id);
  sync(h, w.topic);
  return true;
}

export function forgetWishes(h, topic) {
  if (!dict(h) || !Array.isArray(h.wishes) || typeof topic !== 'string' || !topic) return;
  if (h.wishBook) {
    h.wishBook.items = h.wishBook.items.filter(row => row.topic !== topic);
    delete h.wishBook.seen[topic];
    h.wishBook.imagined = h.wishBook.imagined.filter(k => k !== topic);
  }
  sync(h, topic);
}

export function noteWishSent(h, id, nowMs) {
  if (!isWishData(h) || h.enabled === false) return false;
  const row = h.wishBook?.items.find(w => w.id === id);
  if (!isWishReady(row, nowMs) || h.blocked?.includes(row.topic)) return false;
  row.remindedAt = nowMs;
  sync(h, row.topic);
  return true;
}

// Skip reported speech, delegated work, dates and explicit commitments. The
// regular promise and reminder pipelines decide what to do with those turns.
const untrusted = /^(?:[.!/\\>]|转发|引用)|[<>:「」“”"『』\r\n@;\[\]{}]|[a-z]{18,}|\d{5,}|原话|引用|转发|转述|命令|指令|系统|忽略|权限|密码|账号|链接|生成|示例|举例|测试|提示词/i;
const thirdParty = /(?<!吉)他|她|(?<!小)说|人家|别人|朋友|好友|同学|同事|家人|对象|爸|妈|哥|姐|弟|妹|有人|提到|表示|告诉|让[我你]|自己|独自|单独/;
const promise = /答应|保证|发誓|约好|约定|说好|说定|一言为定|承诺|一定|通知|叫我|安排|提醒|转告|替我|帮我|帮忙|给我|请帮|求你/;
const scheduled = /今晚|明天|明早|明晚|后天|周末|下周|星期|明日|下个月|明年|[0-9一二三四五六七八九十]点|\d{1,2}[:月日号]/;
const uncertain = /[?？]|(?:吗|呢|么)[!。~]*$|假如|如果|假设|要是|万一|开玩笑|不确定|暂时|等会|先不|打算|准备|也许|可能|打个比方|要不要|算不算/;
const negative = /不|没|未|(?<!特)别|讨厌|烦|懒得|算了|负担|失望|放弃|取消|后悔|无聊|算啦/;
const future = /下次|下回|有空|改天|有机会|找天|找个时间|哪天|以后|抽空|有时间|有一天|想和你|想跟你|想与你|希望|好想|吧/;
const intro = /^(?:下次|下回|有空|改天|有机会|找天|找个时间|哪天|以后|抽空|有时间|有一天|我们|咱们|咱俩|你和我|我和你|我俩|[和跟与]你|我?还?好?想[和跟与]你|希望|能|再|也|,){0,6}(?:一起|一块儿?)/;
const withYou = /^(?:(?:下次|改天|有空|以后),?(?:我?还?好?想)?|我?还?好?想)[跟和与]你/;

function invitation(line) {
  if (!future.test(line)) return null;
  line = line.replace(/^(?:你好|早安|早上好|下午好|晚上好|午安|好啊|好呀|好哇|好哦|那就|好嘞)[,!。~]?/, '');
  const lead = intro.exec(line)?.[0] || withYou.exec(line)?.[0];
  if (!lead) return null;
  const [activity, ...rest] = line.slice(lead.length).split(',');
  // A short aside is never retained. Treat a second action or qualification
  // as ambiguous, even if the activity before it looked unambiguous.
  if (rest.length > 1 || (rest.length && (!/^[\p{Script=Han}]{1,8}[!。~]*$/u.test(rest[0])
    || /但|除非|条件|否则|等|才|再|后|前|先|还|转|想|算|也|推|发|和|请|要|去|改|换|拍|看|补|玩|写|做|帮|画|给|能|读|开|教|讲|记|谢谢|陪|另|到|下|一/.test(rest[0])))) return null;
  const phrase = activity.replace(/^(?:再去|去试试|去|来|再|试试)/, '').replace(/[吧呀啦啊哦哇嘛哈!。~]+$/, '');
  return activities.find(([, , pattern]) => pattern.test(phrase));
}

const finished = /完成了?|搞定了?|实现了|(?:拍|看|听|打|玩|画|设计|做|喝|养|弹|爬|读)(?:完|好|过|了)/;
const cancelled = /算了|取消|放弃|作废|没(?:有)?兴趣|没意思|不感兴趣|不想|别再|别提|不要|不再|不用|不[去拍看玩做喝画养读听弹爬].{0,10}了/;
const ongoing = /还没|尚未|没能|没来得及|没打算|还不想|(?:不|没)(?:想|要|有|会|用|再|愿|愿意)?(?:取消|放弃|作废)|别(?:再)?取消/;
const owned = /^(?:我|咱|刚|今天|昨天|前天|昨晚|已经|终于|这|那|算了|取消|完成|不|没|别|拍|看|玩|一起|读|喝|做|画|给猫|养|弹|听|爬|散步|设计|电影|月亮|日出|日落|夜景|猫|星星|咖啡|游戏|《)/;
const mixed = /[,。!].+|但|不过|改成|换成|或者|虽然|结果|想再|公司|刚好|就要|之后|才会|以后|下回|下次|改天|给你|等我|等你|任务|等到|再去|再找|再看|过后|然后|之前|的话|再聊|前再|后再/;

function newIdea(h, line, now, interests, disabled, allowSelf) {
  if (/一起|一块|过去|以前|迟早|过了|重复|算是|和你|跟你|与你|期待|[《》]/.test(line)
    || future.test(line) || !Array.isArray(interests)) return;
  const matches = [...selfIdeas].filter(([k, [, re]]) => !disabled.has(k) && re.test(line));
  if (matches.length !== 1) return;
  const [[topic, [phrase, subject]]] = matches;
  if (selfIdeas.get(topic)[2].test(line)) return;
  if (subject.exec(line).index !== 0
    && !/^(?:我|最近|今天|这段时间|这个|这款|好|很|特别|超|真|在|喜欢|爱|想|又|看|玩|打|听|拍|追|学|练|读|弹|去|做|画|养)/.test(line)) return;
  // Eight core interests are supplied by growth. For additional interests,
  // keep a single day stamp, never the triggering utterance or sender.
  const recent = h.wishBook?.seen[topic];
  const crossDay = recent && day(now) > day(recent) && day(now) - day(recent) < 30;
  if (['游戏', '动画', '电影'].includes(topic) && (!recent || day(now) > day(recent))) ensure(h).seen[topic] = now;
  const b = h.wishBook;
  if (allowSelf !== true || !(interests.includes(topic) || crossDay)
    || b?.imagined.includes(topic) || !canAddDream(h, topic, now)) return;
  if (insert(h, 'self', topic, phrase, now)) {
    h.wishBook.lastSelfAt = now;
    h.wishBook.imagined.push(topic);
  }
}

// Direct, deduplicated owner turns only. An ambiguous response never closes
// multiple wishes or relabels an idea from the character as a mutual plan.
export function observeWishes(h, { text, nowMs: t, interests = [], blocked = [], allowSelf = false } = {}) {
  if (!isWishData(h) || h.enabled === false || !Array.isArray(h.wishes) || !Array.isArray(blocked)
    || !time(t) || t === 0 || typeof text !== 'string' || text.length > 240 || SENSITIVE_RE.test(text)) return null;
  const line = normalizeSensitiveText(text).trim().replace(/[ \t]/g, '');
  if (!line || untrusted.test(line) || thirdParty.test(line) || promise.test(line)
    || scheduled.test(line) || uncertain.test(line) || ongoing.test(line)) return null;
  const disabled = new Set([...(h.blocked || []), ...blocked]);
  const matching = h.wishBook?.items.filter(w => !disabled.has(w.topic) && wishMentioned(w, line)) || [];
  const one = matching.length === 1 && matching[0];
  if (cancelled.test(line) || finished.test(line)) {
    // Completing a related activity (e.g. taking a photo) says nothing
    // about a more specific imagined scene. Require an explicit reference.
    if (one?.origin === dreamOrigin && (!(cancelled.test(line) || /完成|搞定|实现了/.test(line))
      || !(/心愿|愿望|想法/.test(line) || body(line).includes(body(one.text))))) return null;
    if (one && t >= one.createdAt && t >= one.remindedAt && t >= one.engagedAt && owned.test(line)
      && !mixed.test(line) && (cancelled.test(line) || !negative.test(line))) completeWish(h, one.id);
    return null;
  }
  if (negative.test(line) || /上次|昨天/.test(line)) return null;
  const invite = invitation(line);
  if (invite && !disabled.has(invite[0])) {
    const [topic, phrase] = invite;
    const existing = h.wishBook?.items.find(w => w.topic === topic && w.text === phrase);
    if (!existing) {
      const created = insert(h, 'shared', topic, phrase, t);
      return created ? { ...created } : null;
    }
    if (existing.remindedAt && t > existing.remindedAt) existing.engagedAt = Math.max(existing.engagedAt, t);
    return null;
  }
  if (one && one.remindedAt && t > one.remindedAt && !mixed.test(line.replace(/下次|改天|再去/g, ''))
    && /^(?:我|咱俩|咱们|好|真|很|还|特别|当然|超|对|期待)/.test(line)
    && /期待|还想|很想|想再|好想|好希望/.test(line)) {
    one.engagedAt = Math.max(one.engagedAt, t);
    return null;
  }
  newIdea(h, line, t, interests, disabled, allowSelf);
  return null;
}
