import { createHash } from 'node:crypto';
import { normalizeSensitiveText, SENSITIVE_RE } from '../sensitive.js';

// Keep provenance, not a second copy of the text. A restored history row,
// a clone or a recall placeholder has no authority to become a new mention.
const sources = new WeakMap();
const WINDOW = 8_000;
const valid = n => Number.isSafeInteger(n) && n > 0;
const qq = id => (typeof id === 'string' || valid(id)) && /^[1-9]\d{0,15}$/.test(id)
  && Number.isSafeInteger(Number(id)) ? String(id) : '';
const group = key => typeof key === 'string' && qq(/^qq:group:(\d+)$/.exec(key)?.[1]);
const digest = value => createHash('sha256').update(value).digest('hex');
const unsafe = m => !m || m.isSelf || m.isBot || m.suspectedBot || m.recalled || m.cancelled || m.kind
  || m.atOther || m.atSelf || m.quoteTargetIsSelf || m.quotedMessageId || m.replyTargetUserId
  || m.hasForward || m.forwardIds?.length || m.hasMedia || m.media?.length || m.articleMarkdown;

// The QQ intake calls this only for authenticated, live, text-only messages.
export function markPokeText({ key, msg, selfId, receivedAt, text } = {}) {
  if (!group(key) || unsafe(msg) || !valid(msg.seq) || !qq(msg.userId) || !qq(selfId)
    || qq(msg.userId) === qq(selfId) || !valid(receivedAt) || sources.has(msg)
    || typeof text !== 'string' || !text.trim() || text.length > 8_000) return false;
  const field = typeof msg.videoRequestText === 'string' ? 'videoRequestText' : msg.fullText != null ? 'fullText' : 'plain';
  const raw = msg[field];
  if (typeof raw !== 'string' || raw.trim() !== text.trim()) return false;
  sources.set(msg, { key, selfId: qq(selfId), sender: qq(msg.userId), receivedAt,
    seq: msg.seq, id: msg.messageId, field, hash: digest(raw) });
  return true;
}

function eligibleText(raw) {
  const text = normalizeSensitiveText(raw).trim();
  // A command, a pasted conversation, a link or a quote is not a new request.
  if (!text || /(?:^|\n)\s*[.!/。#>$\\]|@|\[CQ:|\[(?:转发|图片|语音|视频|文件|聊天记录)|(?:https?|ftp):|www\.|\b[\w-]+\.(?:cn|com|org|net|tv|io|gg|me|app|co|xyz)\b/iu.test(text)) return false;
  if (/[「」『』“”‘’"]|转发|引[用述]|原话|复述|转述|聊天记录|听说|据说|[他她它]们?(?:刚才|刚刚|之前|还|又)?[说问]|(?:有人|朋友|群友|别人|同事)[说问]|(?:说|问)[道我你]?\s*:|^(?:回复|答复|to\s)/iu.test(text)) return false;
  if (/^(?!我|请|想|借|求|有个|这个|那个|这道|这个报错|遇到)[\p{L}\p{N}]{1,8}(?:说|问)(?!题|明|法|一下)/u.test(text)) return false;
  if (/看热闹|吃瓜|路过|围观|打酱油|随便问问|开玩笑|^[?!。~]+$|\?{3,}|^(?:在吗|哈哈+|你说呢|然后呢|你猜|干嘛呢|在干嘛|睡了吗|早安|晚安|啊|嗯|哦|哈)[\s\p{P}\p{S}]*$/u.test(text)) return false;
  return !SENSITIVE_RE.test(text);
}

// Require an object or a concrete symptom on at least one side of the
// question. Keep alternatives flat so repeated help words cannot backtrack.
function hasSubject(value) {
  const subject = value.replace(/[\s\p{P}\p{S}]/gu, '')
    .replace(/我不知道|不知道|请问|请教|谁知道|你知道|能不能|可不可以|能否|可以|麻烦|帮忙|帮我|一下|给我|现在|到底|究竟|还有|我们|你们|[你我他她您啊呀呢嘛吗啦吧哦呗了]/gu, '');
  return /[\p{L}\p{N}]/u.test(subject) && !/^(?:怎么|什么|一下子|这样|那样|是|有|还|想|会|能|来|呀|请|求|帮)$/u.test(subject);
}

const help = /(?:请|求|帮我|帮忙|给我|麻烦|能否|能不能|可以)(?:看一下|看一看|看看|看下|查一下|查查|查下|分析|解释|排查|修复|比较|推荐|解决|处理|翻译|算算|判断|选择|给个建议)/u;
const how = /(?:怎么|如何)(?:样才能|才能|可以|能)?(?:修复|修好|维修|修|修改|改|装|安装|使用|用|处理|解决|操作|设置|选择|选|打开|关闭|配置|下载|连接|恢复|写|算|做|查|弄|换|调|运行|读|办)/u;
const choice = /(?:选|用|买|推荐|挑)哪(?:个|款|种|一)|哪(?:个|种|款)(?:更|比较)?(?:好|适合|合适|靠谱|便宜|快)|有什么区别/u;
const diagnosis = /(?:是|有)?什么(?:原因|意思|错误)|是什么问题|哪里出错|哪[里儿]错了|为什么报错|为啥报错|有没有(?:办法|推荐|解决方案)/u;

function classify(texts) {
  const joined = normalizeSensitiveText(texts.join('')).replace(/\s+/gu, '');
  if (texts.length > 1 && !eligibleText(joined)) return null;
  // Cancellations take priority even when the explanation exceeds 20 chars.
  if (/(?:不用|不必|不要|无需|别|不需要)(?:再|你|帮我)?(?:帮|看|管|回|答|理|处理|解决)|没事了|搞定了|已解决|解决了|修好了|弄好了|算了|撤销|不用了|没什么问题|没有问题了/u.test(joined)) return null;
  const chars = joined.match(/[\p{L}\p{N}]/gu) || [];
  if (chars.length >= 20 && new Set(chars).size >= 5 && !/^(.{1,12})\1+$/u.test(chars.join(''))) return 'long';
  if (chars.length < 3 || joined.length > 100 || /(?:^|我|已经|都|就|现在)(?:知道|明白|学会|看懂)|我来教|你说呢|怎么说|你知道我怎么|怎么做(?:到的|出这|的|都)|怎么能这样|怎么能这么|为什么会这样/u.test(joined)) return null;
  for (const pattern of [help, how, choice, diagnosis]) {
    const match = pattern.exec(joined);
    if (match && (hasSubject(joined.slice(0, match.index)) || hasSubject(joined.slice(match.index + match[0].length)))) return 'question';
  }
  if (/(?:为什么|为啥).{0,12}(?:黑屏|报错|闪退|失败|卡住|蓝屏|打不开|连不上|没声音|没信号)/u.test(joined)) return 'question';
  return null;
}

function otherAddressee(text, rows, before, sender, target) {
  const match = /^([\p{L}\p{N}]{1,16})[,:，：\s]/u.exec(text.trim());
  if (!match) return false;
  const name = match[1];
  return rows.some((m, i) => i < before && qq(m?.userId) !== sender && qq(m?.userId) !== target
    && (m?.sender === name || qq(m?.userId) === name));
}

function samePoke(m, sender, target, gid) {
  return m?.kind === 'poke' && !m.isSelf && !m.recalled && !m.isBot && !m.suspectedBot
    && qq(m.userId) === sender && m.poke?.targetIsSelf === true
    && qq(m.poke.targetId) === target && qq(m.poke.groupId) === gid;
}

export function findPokeContext({ key, st, poke, senderId, now } = {}) {
  const gid = group(key), sender = qq(senderId), target = qq(poke?.poke?.targetId);
  const rows = st?.recentMessages;
  if (!gid || !sender || !target || target === sender || !valid(now) || !valid(poke?.seq)
    || (st?.key && st.key !== key) || !samePoke(poke, sender, target, gid) || !Array.isArray(rows)) return null;
  const idx = rows.lastIndexOf(poke);
  if (idx <= 0 || rows.slice(idx + 1).some(m => m?.isSelf)) return null;

  // A read cursor also advances after silence. Only real sends, never a
  // mark-read, prevent using a just-posted message as the subject of a poke.
  const seqs = [], texts = [], ids = new Set();
  let next = now, expected = poke.seq, interjection = false;
  for (let i = idx - 1; i >= 0 && seqs.length < 3; i--) {
    const m = rows[i];
    if (!m || m.isSelf || m.recalled || m.seq !== --expected || !valid(m.seq)) break;
    const proof = sources.get(m);
    const at = proof?.receivedAt ?? m.receivedAt ?? m.time;
    if (!valid(at)) break;
    // Nickname resolution may have taken long enough for a later message
    // to be appended before the poke itself. It cannot be its subject.
    if (at > now) continue;
    if (at > next || next - at > WINDOW || st.lastAiReplyAt >= at) break;
    if (!seqs.length && samePoke(m, sender, target, gid)) continue;
    if (m.atOther && qq(m.userId) === sender) return null;
    if (unsafe(m)) break;
    if (qq(m.userId) !== sender) {
      if (seqs.length || interjection || !qq(m.userId) || qq(m.userId) === target) break;
      interjection = true;
      continue;
    }
    if (proof?.key !== key || proof.selfId !== target || proof.sender !== sender
      || proof.seq !== m.seq || proof.id !== m.messageId || (proof.id != null && ids.has(String(proof.id)))) break;
    const value = m[proof.field];
    if (typeof value !== 'string' || value.length > 8_000 || digest(value) !== proof.hash) break;
    // Don't detach a second line from its original addressee or attribution.
    if (otherAddressee(value, rows, i, sender, target)
      || (seqs.length && /@|[说问](?:道|过)?\s*[:：]?\s*$/u.test(value))) return null;
    if (!eligibleText(value)) break;
    if (proof.id != null) ids.add(String(proof.id));
    seqs.unshift(m.seq);
    texts.unshift(value.trim());
    next = at;
  }
  const kind = texts.length && classify(texts);
  return kind ? { kind, seqs, texts, senderId: sender } : null;
}
