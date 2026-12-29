// 时间线和回访共用此门槛。按实际经过的 24 小时计算，跨过午夜不提前触发。
export const DEFAULT_PLAN_AGE_DAYS = 1;

const HISTORY = /以前|曾经|去年|前年|上个?月|上周|上次|昨天|前天|小时候|那时候|早年|当初|原本|本来|原来|之前|过去曾|去过|住过|旅行过|打算过|计划过/;
const QUESTION = /\?|吗|么[!。]*$|是不是|有没有|要不要|该不该|会不会|能不能|是否|何时|什么时候|几时|怎么才|怎么办|了没/;
const HYPOTHETICAL = /如果|假如|假设|要是|万一|除非|差点|险些|几乎|可能|也许|考虑要不要/;
const FUTURE_TIME = /明天|后天|下周|下星期|下个?月|明年|下半年|过几天|下次|年底|(?<!上)周末/;
// “旅行”“面试”单独不足以证明有安排，需要明确意图或时间与活动同时出现。
const INTENT = /(?:准备|打算|计划|决定|即将|将要|要去|想去|筹备|报名了?)(?![好了表书单性中的是过]|工作|阶段|流程|方案|安排|截止|取消|放弃|结束)[\p{L}\p{N}]|(?:正在|开始)备考/u;
const ACTIVITY = /出发|出行|出差|参加|出国|去|搬家|换工作|旅行|旅游|面试|考试|考研|考公|比赛|动身|开学|入职|结婚/;
const NEGATED = /(?:没(?:有)?|不(?:再|是)?|并非|从未|无|暂未)(?:任何)?(?:打算|计划|准备|要去|想去|决定|报名)|不去|(?<!还)没去|没有.{1,12}的计划/;

const ABANDONED = /不再(?:打算|计划|准备|想去|去|考虑)|(?:决定不|确定不|不准备|不打算)(?:去|考|搬|参加|做)|(?:不(?:想|会再)?|没法再)(?:去|考|搬|参加|做|换).{0,12}了(?:$|[!。])|告吹|泡汤|作罢|落空|黄了/;
const FELL_THROUGH = /(?:最后|最终|后来|结果)(?:我)?(?:还是)?没(?:有)?去|(?<!还)没(?:有)?去成|无疾而终|(?:就|还是)?算了吧?[!。]*$/;
const CANCELLED = /(?:已(?:经)?|刚刚?|正式|被|决定)(?:取消|放弃|终止|搁置)|(?:取消|放弃|终止|搁置)(?:了|啦|.{1,18}了$|[!。]*$)/;
const RESULT_VERB = /结束|完成|收官|告一段落|回来|毕业|搬家|换工作|上岸|通过|考上|入职|去过|面试完|考完研?|搬完家?|去完|玩完|做完|交付/;
const RESULT_END = /(?:结束|完成|没通过|没考上|被拒|落榜|回来|回到家|面试完|考完研?|搬完家?|去完|玩完|做完|交付|毕业|上岸)了?[呀啦咯啊呢]?[!。]*$/;
const ALREADY_TRAVELLED = /(?:早就|已经|上周|去年|昨天)去了|回来(?:已经|都|有|快)?[一二两三四五六七八九十半几多\d]+个?(?:星期|月|周|天|年)了/;
// 即将完成、否定结果或某一步完成都不代表整个计划已结束。
const NOT_DONE = /(?:没(?:有)?|并非|未|不是|别|不要|不).{0,10}(?:取消|放弃|终止|搁置|结束|完成|回来|毕业|面试完|考完|搬完|去完|上岸)|不是不去|还没(?:通过|考上)|(?:取消|放弃|完成)不了/;
const NOT_YET = /(?:快要?|即将|将要|准备|打算|考虑|想|要)(?:再|就|被|真的|正式)?(?:取消|放弃|终止|结束|完成|回来|毕业|面试完|考完|搬完|去完|上岸|换工作|搬家|入职)|计划(?:换工作|搬家|入职)|等我|回来再|结束后|完成后/;
const ONLY_STEP = /准备工作|报名(?:已|已经)?完成/;

function hasOutcome(clause) {
  if (NOT_DONE.test(clause) || NOT_YET.test(clause) || ONLY_STEP.test(clause)) return false;
  // 即使提到未来日期，取消的是下月的行程，本次取消本身仍是已经发生的事。
  if (ABANDONED.test(clause) || FELL_THROUGH.test(clause) || CANCELLED.test(clause)) return true;
  if (FUTURE_TIME.test(clause)) return false;
  if (RESULT_END.test(clause) || ALREADY_TRAVELLED.test(clause)) return true;
  const verb = RESULT_VERB.exec(clause);
  if (!verb) return false;
  const before = clause.slice(0, verb.index);
  const after = clause.slice(verb.index + verb[0].length);
  return /(?:已(?:经)?|刚刚?|早就|终于|正式|顺利|总算)(?:在.{1,6})?$/.test(before) || /^[了啦咯]/.test(after);
}

// 顺序处理转折和重新安排。“原来想去，后来取消了”和“取消了，明年准备再去”
// 的最终状态相反。只有明确的新计划或结案证据才改变先前的状态。
function timelineEvidence(value) {
  const text = String(value ?? '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
  const parts = text.split(/(?<=[?。!;\n])|,|但是?|不过|(?=后来)|可是|然而|而是|(?=(?:现在|今年|明年|最近)(?:重新|还|又|再)?(?:计划|准备|打算|决定|想去))/u);
  let state = '';
  for (const part of parts) {
    const clause = part.trim();
    if (!clause) continue;
    if (QUESTION.test(clause) || HYPOTHETICAL.test(clause)) {
      state ||= 'unknown';
      continue;
    }
    if (hasOutcome(clause)) {
      state = 'closed';
    } else if (HISTORY.test(clause)) {
      state ||= 'past';
    } else if (NEGATED.test(clause)) {
      state ||= 'unknown';
    } else if (INTENT.test(clause) || (FUTURE_TIME.test(clause) && ACTIVITY.test(clause))) {
      state = 'future_plan';
    }
  }
  return state;
}

export function isPlanClosed(text) {
  return timelineEvidence(text) === 'closed';
}

// 引文可以否决归纳错误，但不能单凭一段引文把普通爱好升级为未来安排。
export function classifyPlanTimeline(content = '', quote = '') {
  const body = timelineEvidence(content);
  const evidence = timelineEvidence(quote);
  if (body === 'future_plan' && (!evidence || evidence === 'future_plan')) {
    return { phase: 'future_plan', followUpAfterDays: DEFAULT_PLAN_AGE_DAYS };
  }
  const past = [body, evidence].some(value => value === 'past' || value === 'closed');
  return { phase: past ? 'past' : 'present', followUpAfterDays: 0 };
}
