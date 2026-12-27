import { evaluateReplyGuard } from './v2-hybrid-speedup.js';
import { SENSITIVE_RE } from './sensitive.js';
import { detectEmptyToolPromise } from './empty-promise-guard.js';

// Only inspect the bound request, never the generated prompt, another user's
// message or the wording of a quoted drawing subject.
const QUOTED = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|'[^']*'|\x60[^\x60]*\x60/gu;
const IMAGE_ONLY = /[只仅][想要需用给我发上贴传回出看来一这那张个原纯高清]{0,12}(?:图|照片|画就好)|(?:图片?|照片)(?:就行|即可|就好)|\b(?:image|picture|photo)\s*only\b|\bno\s*(?:caption|text)\b/iu;
const NO_TEXT = /(?:不用|无需|不必|不需要|不想要|不得|不许|禁止|别|不|无|免)(?:[再附加带上写发要配说]|任何|多余的?|单独){0,10}(?:配文|文案|文字|说明|评论|解释|说话|多说|加字|配字|附言|字|废话|打字)/u;
const RESEND = /(?:重发|补发|再发|重新发|再传|再给我|发下|发一下|发我|发给我).{0,6}(?:原图|原片|刚才那张|上次那张)|(?:原图|原片|刚才那张|上次那张).{0,6}(?:重发|补发|再发|重新发|再传|发一下|发给我)|(?:补发|重发)(?:一下|下)?(?:图片?|照片|刚才的|之前的)/u;
const QUOTED_CAPTION = /(?:配文|文案|附言|随图说|配上一句|配一句|附上一句|附一句|caption)\s*(?:请|只|就|直接|用|写|为|是|成|改成|这句|写上|一句|填){0,8}\s*[:：=]?\s*$/iu;
const PLAIN_CAPTION = /(?:配文|文案|附言|caption)\s*(?:(?:就|请)?(?:写成|写上|写|用|为|是|改成)\s*[:：=]?|[:：=])\s*(.+)$/iu;

export function optionalImageCaption(text, kind, hasKnownTokenFragment) {
  const value = String(text ?? '').trim();
  if (!value || [...value].length > (kind === 'private' ? 80 : 32) || /[\r\n\u2028\u2029]|\[sleep\]/iu.test(value)) return false;
  const plain = value.replace(QUOTED, '引用').replace(/(?<=\d)\.(?=\d)/g, '')
    .replace(/[。！？!?；;.…]+[\s\p{Extended_Pictographic}\uFE0F]*$/u, '');
  if (/[。！？!?；;]|\.(?:\s|[\p{Script=Han}])/u.test(plain)) return false;
  return evaluateReplyGuard(value, { shouldAudit: true, hasKnownTokenFragment }).allowed
    && !SENSITIVE_RE.test(value) && !detectEmptyToolPromise(value).matched;
}

// null means no accompanying text, including the final <cat-reply> fallback.
// An empty string is different: a single explicit reply is still allowed.
export function selectImageCaption({ instruction, resendOnly, rawCaption, kind, hasKnownTokenFragment }) {
  const source = typeof instruction === 'string' ? instruction.trim() : '';
  if (!source || resendOnly) return null;
  let exact;
  const plain = source.replace(QUOTED, (quote, offset) => {
    if (QUOTED_CAPTION.test(source.slice(Math.max(0, offset - 48), offset))) exact = quote.slice(1, -1).trim();
    return '#'.repeat(quote.length);
  });
  const normalized = plain.normalize('NFKC').replace(/[\s\u200b-\u200f]/gu, '');
  if (IMAGE_ONLY.test(normalized) || IMAGE_ONLY.test(plain) || NO_TEXT.test(normalized) || RESEND.test(normalized)) return null;
  const label = PLAIN_CAPTION.exec(plain);
  if (exact === undefined && label) exact = source.slice(plain.length - label[1].length).trim();
  if (exact !== undefined) return exact && !/[\r\n\u2028\u2029]/u.test(exact) ? exact : null;
  const proposed = typeof rawCaption === 'string' ? rawCaption.trim() : '';
  if (!proposed) return '';
  return optionalImageCaption(proposed, kind, hasKnownTokenFragment) ? proposed : null;
}

// Turn identity is deliberately ephemeral. A late result can neither claim the
// next turn nor clear its lock, even if the session key and token were reused.
const active = new WeakMap();
export function startImageCaptionTurn(st, turnId) {
  if (!st) return;
  const turn = { st, turnId, delivered: false, priorMessage: st.recentMessages?.at(-1) };
  active.set(st, turn);
  return turn;
}

export function endImageCaptionTurn(turn, turnId) {
  if (turn && (!turnId || turnId === turn.turnId) && active.get(turn.st) === turn) active.delete(turn.st);
}

export function discardImageCaptionState(st) {
  active.delete(st);
}

export function captureImageCaptionTurn(st, agentToken) {
  const turn = active.get(st);
  let claimed = false;
  return () => {
    if (claimed || active.get(st) !== turn || (st?.agentToken && st.agentToken !== agentToken)) return false;
    claimed = true;
    if (!turn) return true; // A direct call outside the mux has no turn to lock.
    if (turn.delivered) return false;
    turn.delivered = true;
    turn.agentToken = agentToken;
    return true;
  };
}

// A separate message tool might have already delivered the same line earlier
// in this turn. Do not compare against the previous conversation.
export function captionAlreadySent(st, caption) {
  const turn = active.get(st);
  const messages = st?.recentMessages;
  if (!turn || !Array.isArray(messages)) return false;
  const first = turn.priorMessage ? messages.lastIndexOf(turn.priorMessage) + 1 : 0;
  return messages.slice(first).some(m => m?.isSelf && (m.plain ?? m.text) === caption);
}

export function isImageCaptionLocked(st, agentToken) {
  const turn = active.get(st);
  return Boolean(agentToken && turn?.delivered && agentToken === turn.agentToken);
}
