import { tokenizeDetailed } from '../bm25-search.js';

// 计划回访只检查本轮原文。普通检索可以依靠历史、别名和二元组，回访要有独立的实词证据。
const filler = new Set((
  '主人 本人 自己 群友 大家 对方 朋友 同事 同学 角色 事情 这件 这个 那个 活动 情况 问题 ' +
  '最近 之前 以后 过去 以前 昨天 今天 明天 后天 今年 明年 去年 年底 月底 这次 下次 周末 ' +
  '想要 打算 计划 准备 决定 想去 出去 将要 即将 参加 报名 需要 可能 已经 一起 开始 ' +
  '安排 完成 结束 取消 工作 学习 复习 场合 地方 时间 好累 一直 希望 还是 然后 这样 ' +
  'want will plan going next year month week day today tomorrow later ready'
).split(' '));
const timeWord = /^(?:[本上下这每今明周第\d一二三四五六七八九十几两半]+个?(?:年|月份?|星期|周|天|日|号|次|点|小时)|(?:周|星期)[一二三四五六日天]|(?:[昨今明后]天?)?(?:早上?|上午|中午|下午|晚上?|夜里))$/u;
const travel = /旅行(?![社箱包装者])|旅游(?![局业])|行程(?!码)|自驾(?:旅行|游)?|之行|之旅|度假|出游/u;
const dismissed = /(?:不(?:想|用|要|再)?|别)再?(?:提|聊|说|问|谈)|(?:改天|以后)再(?:说|聊|谈)|打住/u;
const pivot = /换个话题|改聊|改说|说说|聊聊|谈谈/u;

// 分词有时将「考研」切成单字。「复习」或「计算机」并不能单独说明是在聊考研。
const activities = [
  /考研(?!究)|研究生入学考试/u,
  /搬(?:完|了)?家/u,
  /换(?:了)?工作|跳槽/u,
];

function terms(text) {
  return [...tokenizeDetailed(text).wordTokens].filter(word =>
    !filler.has(word) && !timeWord.test(word) && !/^[你我他她它]/u.test(word)
    && (/^\p{Script=Han}{2,}$/u.test(word) || /^[a-z][a-z0-9_]{2,}$/u.test(word)));
}

// 保留「去」之后的完整目的地，避免把两地的迪士尼混为一谈。
function travelPlace(prefix) {
  const target = prefix.split(/打算|计划|准备|决定|前往|[去从到赴在,。;\n]/u).at(-1).trim().replace(/的$/, '');
  if (terms(target).length) return target;
  // 「三亚」等地名可能切成两个单字。只接受完整、非时间的地名片段。
  return /^\p{Script=Han}{2}$/u.test(target) && !timeWord.test(target) && !filler.has(target)
    && !tokenizeDetailed(target).wordTokens.size ? target : '';
}

function refersToTrip(clause, place) {
  const direction = /(?:去[过完了]?|前往)(.+?)[了啦]?$/u.exec(clause);
  if (direction && direction[1] === place) return true;
  const marker = travel.exec(clause) || /不去了$|我?去过了?$|(?:怎么)?玩(?!具|笑)|回来|返回/u.exec(clause);
  if (!marker) return false;
  // 要求地点与行程词相邻。「杭州人去北京旅行」只会匹配北京。
  return clause.slice(0, marker.index).trim().replace(/(?:这次|那次)?的?刚{0,2}$/u, '').endsWith(place);
}

function multipleTrips(text, first = travel.exec(text)) {
  return first && travel.test(text.slice(first.index + first[0].length));
}

// 转移话题后只保留转折点之后的分句，不拿刚被拒绝的主题去回访。
function activeClauses(text) {
  const parts = text.split(/[。！？!?，,；;\r\n]/u);
  const i = parts.findLastIndex(part => dismissed.test(part) || pivot.test(part));
  return i < 0 ? parts : parts.slice(dismissed.test(parts[i]) ? i + 1 : i);
}

// 后续结案检查可能读取很多条本人消息。地点和实词只解析一次，先排除不含该主题的文本。
// 预筛只能跳过不可能的匹配，不能单独作为回访或结案证据。
export function preparePlanTopic(planText) {
  const plan = typeof planText === 'string' ? planText.normalize('NFKC').trim() : '';
  const none = { matches: () => false, possible: () => false };
  if (!plan) return none;
  const parts = plan.split(/[。!?,;\r\n]|但是?|后来|不过/u);
  if (parts.filter(part => travel.test(part) || activities.some(a => a.test(part))
    || /(?:计划|决定|打算|准备|想去|要去)\p{L}/u.test(part)).length > 1) return none;
  const trip = travel.exec(plan);
  const activity = activities.find(pattern => pattern.test(plan));
  if (trip && activity) return none;

  function matcher(possible, checkClauses) {
    return {
      possible,
      matches(value) {
        if (typeof value !== 'string' || !value.trim()) return false;
        return checkClauses(activeClauses(value.normalize('NFKC').trim()));
      },
    };
  }
  if (activity) {
    return matcher(text => activity.test(text.normalize('NFKC')),
      clauses => clauses.some(clause => activity.test(clause)));
  }
  // “下周去杭州”也不能靠“杭州天气”触发。面试、比赛等动作仍按实词匹配。
  const implicit = /(?:去|前往)(\p{Script=Han}{2,8}?)玩?[。.!]?$/u.exec(plan);
  if (trip || (implicit && !/面试|考试|开会|比赛|出差|参加|上班|演唱会/u.test(implicit[1]))) {
    if (multipleTrips(plan, trip)) return none;
    const place = travelPlace(trip ? plan.slice(0, trip.index) : implicit[1]);
    if (!place) return none;
    // 只给同群联想复用已核对的目的地。本人重提、跨群和结案仍要求完整行程匹配。
    return {
      ...matcher(text => text.normalize('NFKC').includes(place),
        clauses => !multipleTrips(clauses.join('，')) && clauses.some(clause => refersToTrip(clause, place))),
      destination: place,
    };
  }

  // 其余话题要求同一分句重提全部具体词。这里保留分词结果，避免用字符串子串代替分词。
  const body = plan.replace(/^.{0,32}?(?:准备|打算|计划|决定|想要|即将|要去|报名|参加)(?=.)/u, '');
  const required = terms(body);
  if (!required.length) return none;
  return matcher(() => true, clauses => clauses.some(clause => {
    const words = new Set(terms(clause));
    return required.every(word => words.has(word));
  }));
}

export function matchesPlanTopic(planText, currentText) {
  return preparePlanTopic(planText).matches(currentText);
}
