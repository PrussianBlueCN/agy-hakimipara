// @ts-check
import { parsePlatformKey } from '../platform-key.js';
import { classifyPlanTimeline, DEFAULT_PLAN_AGE_DAYS, isPlanClosed } from './plan-timeline.js';
import { matchesPlanTopic } from './plan-topic.js';
/**
 * P5-2 长期记忆 3.0 智能增强模块 (src/memory/memory-v3-intelligence.js)
 *
 * 补齐“像长期相处的朋友一样记住你”的四项关键能力：
 * 1. 记忆置信度分级（confirmed / inferred / joke）：防止玩笑整活覆盖本人确认事实；
 * 2. 时间线分期（past / present / future_plan）：区分过往经历、当前状态与未来计划；
 * 3. 主动回忆提示（buildProactiveMemoryRecallHint）：在合适时机与语境下自然提起过往计划（严格隐私隔离）；
 * 4. 记忆冲突主动确认（buildConflictConfirmationHint）：新旧矛盾且置信度接近时引导自然向本人核实。
 */

const JOKE_OR_IRONY_RE = /开玩笑|逗你玩|骗你的|假的啦|别当真|吹牛|反串|狗头|\[\/?doge\]|瞎编|胡说八道|整活|玩梗/i;
// 原话和归纳正文分别判断。归纳模型有时会省掉原话里的「听说」。
const HEARSAY_RE = /听(?:说(?!唱)|闻|(?:别人|人家|人|群友|朋友|同学|同事|他们|大家)说)|据(?:说|传|称)|传(?:闻|言)|网传|有人说|小道消息|未经证实|道听途说|转述|传出来的|\b(?:reportedly|rumou?red|i heard)\b/i;
const UNCERTAIN_INFER_RE = /大概|(?<!尽|不)可能|好像|也许|或许|说不定|没准|估计|猜的|我猜|猜测|推测|推断|不确定|不太确定|大概率|八成是|多半是|貌似|似乎|疑似|看样子|\b(?:maybe|perhaps|probably|i guess)\b/i;

function confidenceText(value) {
  return String(value || '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
}

// 仅供待核实项的精确去重。不改写事实、不替换人名或否定词，也不把相似句视为同一件事。
const REPORT_MARKERS = new RegExp(`(?:${HEARSAY_RE.source}|${UNCERTAIN_INFER_RE.source})`, 'gi');
export function normalizeClaimContent(value) {
  const text = confidenceText(value);
  return text.replace(REPORT_MARKERS, '').replace(/^[\s,:、]+/, '').trim() || text;
}

export const MEMORY_CONFIDENCE_LEVELS = Object.freeze({
  CONFIRMED: 'confirmed',
  INFERRED: 'inferred',
  JOKE: 'joke',
});

export const MEMORY_TIMELINE_PHASES = Object.freeze({
  PAST: 'past',
  PRESENT: 'present',
  FUTURE_PLAN: 'future_plan',
});

/**
 * 评估一条记忆或原始语录的置信度等级与权重。
 * @returns {{ level: 'confirmed' | 'inferred' | 'joke', score: number, canOverrideConfirmed: boolean }}
 */
export function classifyMemoryConfidence(content = '', quote = '', { isDirectSelfReport = true } = {}) {
  const evidence = [confidenceText(content), confidenceText(quote)].filter(Boolean);
  if (!evidence.length) return { level: 'inferred', score: 0.5, canOverrideConfirmed: false };
  if (evidence.some(s => JOKE_OR_IRONY_RE.test(s.replace(/(?:不是在?|并非在?|没(?:有)?(?:在|跟你)?)开玩笑/g, '')))) {
    return { level: 'joke', score: 0.25, canOverrideConfirmed: false };
  }
  if (!isDirectSelfReport || evidence.some(s => HEARSAY_RE.test(s) || UNCERTAIN_INFER_RE.test(s))) {
    return { level: 'inferred', score: 0.65, canOverrideConfirmed: false };
  }
  return { level: 'confirmed', score: 1.0, canOverrideConfirmed: true };
}

export { classifyPlanTimeline as classifyTimelinePhase };

// 私聊的默认 owner_uid 可能只是收信人。转述、第三方行程和附件名称不能用作本人的计划或结论。
const THIRD_PARTY = /别人|人家|(?:帮|替|给).{1,8}(?:问|查|看|搜)|(?<!其|吉)[他她]|我(?:的|家)?(?:哥|姐|弟|妹|爸|妈|儿子|女儿|对象|老婆|老公|舍友|领导)|朋友|同学|同事|家人|队友|室友|同桌|同伴|群友们|(?:小|阿|老)\p{Script=Han}{1,3}(?:说|问|提到|想|打算|准备|要|去)|你(?:们|的|去|想|会|准备|打算)/u;
const METADATA = /^[/.!。]|https?:\/\/|[@\[\]「」『』“”"]|转发|引用/iu;
const DISMISS = /(?:不想|别|不要|不必|不用|无需|禁止)(?:再|继续)?(?:问|提|聊|谈)|换个话题|就此打住|先放一边|说别的|到此为止/;
export function isPersonalPlanText(text) {
  const line = confidenceText(text);
  return Boolean(line) && !METADATA.test(line) && !THIRD_PARTY.test(line)
    && classifyMemoryConfidence(line).level === 'confirmed';
}

// 回访只信本轮已验证的本人原话。普通召回的 query、hooks、昵称等可能来自其他群友。
export function canDiscussOwnPlan(text) {
  if (typeof text !== 'string' || text.length > 600 || /[\r\n]/.test(text)) return false;
  return isPersonalPlanText(text) && !DISMISS.test(text)
    && classifyPlanTimeline(text).phase !== 'past'
    && !text.split(/[，,；;。！？!?]/u).some(isPlanClosed);
}

/** 私聊仅限原会话。QQ 群里重提本人的公开计划时可以跨群，但绝不附带原群细节。 */
export function buildProactiveMemoryRecallHint({
  facts = [], currentScope = '', isPrivateSession = false, currentTurn = null,
  nowMs = Date.now(), minCooldownDays = DEFAULT_PLAN_AGE_DAYS,
} = {}) {
  const session = parsePlatformKey(currentScope);
  const uid = currentTurn?.userId;
  if (!session || session.key !== currentScope || (session.platform && session.platform !== 'qq')
    || (session.kind === 'private') !== isPrivateSession
    || typeof uid !== 'string' || !/^[1-9]\d{0,23}$/.test(uid)
    || (isPrivateSession && session.id !== uid) || !Number.isFinite(nowMs)
    || !Array.isArray(facts) || !facts.length || !canDiscussOwnPlan(currentTurn?.text)) return null;
  const minAgeMs = Math.max(1, Number(minCooldownDays) || DEFAULT_PLAN_AGE_DAYS) * 86_400_000;
  let best = null;
  for (const fact of facts) {
    if (!fact || typeof fact.content !== 'string' || fact.ownerUid !== uid
      || (isPrivateSession ? !['dm', 'private'].includes(fact.visibility) : fact.visibility !== 'public')
      || fact.archived || fact.noInject || fact.no_inject || fact.topic_blocked || fact.superseded_by
      || (fact.confidenceLevel && fact.confidenceLevel !== 'confirmed')) continue;
    const source = parsePlatformKey(fact.scope);
    if (!source || source.key !== fact.scope || (source.platform && source.platform !== 'qq')
      || source.kind !== session.kind || (isPrivateSession && source.id !== uid)) continue;
    const touched = Number(fact.lastRecalledAt || fact.updatedAt || fact.createdAt);
    if (!Number.isFinite(touched) || touched <= 0 || nowMs - touched < minAgeMs
      || (fact.createdAt != null && (!Number.isFinite(fact.createdAt) || fact.createdAt > touched || fact.createdAt <= 0))) continue;
    if (!isPersonalPlanText(fact.content) || (fact.quote && !isPersonalPlanText(fact.quote))
      || classifyPlanTimeline(fact.content, fact.quote).phase !== 'future_plan'
      || !matchesPlanTopic(fact.content, currentTurn.text)) continue;
    // 外群的归纳与原话即使都在谈未来，也可能指向两件不同的事。
    if (source.id !== session.id && fact.quote && !matchesPlanTopic(fact.content, fact.quote)) continue;
    // 同一条发言若同时匹配多条安排，不替用户挑一条追问。
    if (best && best.id !== fact.id) return null;
    best = fact;
  }
  if (!best) return null;
  if (best.scope !== session.bareKey && best.scope !== 'qq:' + session.bareKey) {
    return {
      factId: best.id,
      phase: 'future_plan',
      hint: '[主动回忆提示] 仅围绕本人这句刚提到的计划，若还没说进展可顺口关心一句。不要提起消息来源或补充本轮未说的细节。',
    };
  }
  const snippet = best.content.replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    factId: best.id,
    phase: 'future_plan',
    hint: `[主动回忆提示] 本轮发言人曾提过「${snippet}」。仅当本人正在聊这项计划且还没说进展时，可顺口关心一句。`,
  };
}

/**
 * 新旧记忆冲突且置信度接近时，生成温和的确认提示，避免静默误覆盖。
 */
export function buildConflictConfirmationHint(conflict = null) {
  if (!conflict || typeof conflict !== 'object') return '';
  const oldTxt = String(conflict.oldContent || '').trim().slice(0, 60);
  const newTxt = String(conflict.newContent || '').trim().slice(0, 60);
  if (!oldTxt || !newTxt || oldTxt === newTxt) return '';
  // 不能把截断后的片段当作全部证据。推测走单独的中性核实流程。
  if (!classifyMemoryConfidence(conflict.oldContent, conflict.oldQuote).canOverrideConfirmed
    || !classifyMemoryConfidence(conflict.newContent, conflict.newQuote).canOverrideConfirmed) return '';
  return `[记忆核实提示] 之前记得是「${oldTxt}」，但刚才又提到「${newTxt}」；如果语境合适，可自然确认一下现在以哪个为准。`;
}
