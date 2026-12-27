import { groundSleepFact } from '../cat-memory-v20.js';
import { classifyMemoryConfidence } from './memory-v3-intelligence.js';

// 只过滤提供给关键词提取器的句子，原始发言仍保留，可供引用和待核实处理。
export function tagSourceTexts(texts) {
  return texts.flatMap(text => String(text ?? '').split(/[。！？；\n]/u))
    .filter(sentence => sentence.trim() && classifyMemoryConfidence(sentence).level !== 'inferred');
}

// 只有多人互动本身可以由在场群友见证。不能只靠模型填了“事件”就认定私人状态。
export function witnessedGroupInteraction({ content, factKey, eventDate, factKind, isPrivate }) {
  if (isPrivate || factKind !== 'episodic' || factKey || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return false;
  const date = new Date(eventDate);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== eventDate) return false;
  return /(?:群友|群里|群内|大家|众人|全群)(?:们)?(?:一起|集体|共同|互相|相约|约定|监督|围观|见证|打趣|调侃|起哄|讨论|组织|投票|庆祝|合影|接龙|聚会)/u.test(content);
}

// 有时模型只输出了自由摘要，根本没有 facts。此时仍检查摘要与最匹配的人类原话，
// 不能把去掉「听说」的改写当作授权。没有明确主体的摘要不自动分配给任何一个人。
export function unverifiedSummary(summary, events, ownerUid = '') {
  const text = String(summary || '').trim();
  if (!text) return false;
  if (classifyMemoryConfidence(text).level === 'inferred') return true;
  return text.split(/[。！？；\n]/u).some(line => {
    if (!line.trim()) return false;
    const { quote } = groundSleepFact(line, events);
    return Boolean(quote && (classifyMemoryConfidence('', quote).level === 'inferred'
      || selfReportFromQuote(quote, events, ownerUid) === false));
  });
}

// 引文由 groundSleepFact 从真人消息中选出。相同引文可能有多人说过，
// 也可能只保留了前 96 字；找不到唯一作者时既不猜身份，也不清理旧候选。
export function selfReportFromQuote(quote, events, ownerUid) {
  const uid = String(ownerUid ?? '').trim();
  if (!quote || !/^[1-9]\d{0,23}$/.test(uid)) return undefined;
  let author = '';
  for (const ev of events) {
    if (!ev || ev.isSelf || ev.is_self || ev.firewallContextOnly) continue;
    const text = String(ev.text ?? ev.plain ?? '').replace(/\s+/g, ' ').trim();
    if (text.slice(0, 96) !== quote) continue;
    const source = String(ev.userId ?? ev.user_id ?? '').trim();
    if (!/^[1-9]\d{0,23}$/.test(source) || (author && source !== author)) return undefined;
    author = source;
  }
  if (!author) return undefined;
  if (author !== uid) return false;
  // 只有明确的第一人称陈述才有资格清掉同一属性的候选。置信度另由 addFact 校验。
  return /^(?:我(?!们)|本人|俺)/u.test(quote) && !/[?？]/.test(quote) ? true : undefined;
}

// 正常夜间归纳与死信重试共用相同的署名校验，重试不能绕过暂存。
export function writeSleepFacts({ scope, events, out, nowMs, addFact, writeAudit }) {
  const privateUid = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(scope)?.[1] || '';
  const batchFacts = [];
  let factsAdded = 0, groundingDropped = 0, withheld = false;
  for (const f of Array.isArray(out?.facts) ? out.facts : []) {
    const check = groundSleepFact(f?.content, events);
    if (!check.ok) {
      groundingDropped += 1;
      writeAudit('ground_reject', 'fact', scope, '', check.reason, nowMs);
      continue;
    }
    const ownerUid = f.ownerUid || privateUid;
    const added = addFact({
      scope, kind: 'llm_sleep', source: 'sleep_llm', category: f.category || '其他',
      factKey: f.factKey || '', ownerUid, visibility: privateUid ? 'dm' : 'public',
      content: f.content, hooks: f.hooks, quote: check.quote, importance: f.importance || 3, nowMs,
      isDirectSelfReport: selfReportFromQuote(check.quote, events, ownerUid),
    });
    if (added.ok && !added.merged) factsAdded += 1;
    if (added.ok && f.content) batchFacts.push(f);
    if (!added.ok) withheld = true;
  }
  // 自由摘要可能改写了未经确认的内容。保留已有摘要，只让本批通过校验的事实进入日记。
  const summary = withheld || unverifiedSummary(out?.summary, events) ? '' : out?.summary;
  return { batchFacts, factsAdded, groundingDropped, summary };
}
