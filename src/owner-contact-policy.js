// 主人 QQ 私聊的普通主动联系。只保存最近两轮首次成功发送的时间，
// 不复制选题、群消息、提醒内容或接收人的身份。
const GAP = 6 * 3_600_000;
const WINDOW = 24 * 3_600_000;
const ordinary = new Set(['special_day', 'follow_up', 'life_share', 'memory_echo',
  'long_absence_miss', 'circadian_care']);
const exempt = new Set(['due_promise', 'ownerEventAlarm', 'ownerMorningAlarm']);
const nonempty = v => typeof v === 'string' && !!v.trim();

// 老版快照只存日志。只接受调度器自己的 QQ 成功回执，不能用聊天时间、
// 开始检查、沉默或闹钟日志反推已发。一旦有新字段，空数组也不再回填。
const oldSent = /^\[\d\d:\d\d\] [^\n\r[\]]{1,100} \[(?:生日纪念日与节令祝福|未完话头与状态回访|作息节律与三餐关怀|猫猫日常与冲浪分享|记忆回响与旧事惦记|久别想念与粘人撒娇|共同心愿|自己的想法)\] -> 模型决定在QQ主动搭话并已发送（连续未回复 \d+\/\d+，买账度 \d+%）$/u;
function previousTimes(op) {
  if (Array.isArray(op?.ordinaryContactTimes)) return op.ordinaryContactTimes;
  if (Array.isArray(op?.recentProactiveEvents) && op.recentProactiveEvents.length) {
    return op.recentProactiveEvents.filter(e => ordinary.has(e?.category)).map(e => e.ts);
  }
  if (!Array.isArray(op?.logs)) return [];
  const times = [];
  let testAt = 0;
  for (const line of op.logs.slice(-60)) {
    if (!nonempty(line?.text) || !Number.isSafeInteger(line.ts)) continue;
    // 旧版控制台手动唤醒的回执和自然唤醒相同，只有前一条唤醒日志标明来源。
    if (line.text.endsWith(' -> 手动立即唤醒模型在QQ思考是否搭话')) {
      testAt = line.ts;
      continue;
    }
    if (/唤醒模型在QQ思考是否搭话$|唤醒模型思考一次是否主动联系$| -> 模型思考后决定保持沉默/.test(line.text)) {
      testAt = 0;
    }
    if (!oldSent.test(line.text)) continue;
    const manual = testAt > 0 && line.ts >= testAt && line.ts - testAt < 600_000;
    if (!manual && !/手动|测试/.test(line.text)) times.push(line.ts);
    testAt = 0;
  }
  return times;
}

export function normalizeContactTimes(op, nowTs = Date.now()) {
  const times = previousTimes(op).filter(t => Number.isSafeInteger(t) && t > 0 && t <= nowTs && t > nowTs - WINDOW);
  return [...new Set(times)].sort((a, b) => a - b).slice(-2);
}

// 由发送回执消费 pendingProactiveTurn 时调用一次。分泡、没有收到回执、
// 或者刚选到候选内容，都不能推动时钟。
export function recordContactSent(op, nowTs, eventCategory) {
  const times = normalizeContactTimes(op, nowTs);
  if (op?.forceTestWake || !ordinary.has(eventCategory) || !Number.isSafeInteger(nowTs) || nowTs <= 0
      || times.at(-1) === nowTs) return times;
  return [...times, nowTs].slice(-2);
}

function hasSubject({ event, topic, dormantFact, claimedThought, heartCard }) {
  if (!event || event.recommendSilence || event.category === 'busy_guard') return false;
  if (event.outboxId) return event.outboxId === claimedThought?.id && nonempty(claimedThought.title);
  if (event.category === 'special_day') return nonempty(event.specialDayGreetTag);
  if (event.category === 'follow_up') return nonempty(event.summary);
  if (nonempty(heartCard?.prompt)) return true;
  if (event.category === 'life_share') return event.realActivity === true;
  if (event.category === 'memory_echo') return nonempty(topic) || nonempty(dormantFact?.content);
  return false;
}

export function evaluateOwnerContact(input = {}) {
  const { op, nowTs = Date.now(), force, event, duePromises } = input;
  if (force === true || exempt.has(event?.category) || (Array.isArray(duePromises) && duePromises.length)) {
    return { allowWake: true, gate: 'exempt', reason: '手动检查、闹钟或到期约定', ordinary: false, nextAt: 0 };
  }
  const times = normalizeContactTimes(op, nowTs);
  const gapEnd = times.length ? times.at(-1) + GAP : 0;
  const limitEnd = times.length === 2 ? times[0] + WINDOW : 0;
  const nextAt = Math.max(gapEnd, limitEnd);
  if (nextAt > nowTs) {
    const limited = limitEnd >= gapEnd;
    return {
      allowWake: false, ordinary: true, nextAt,
      gate: limited ? 'contact_limit' : 'contact_gap',
      reason: limited ? '过去 24 小时已主动联系两轮' : '距上次主动联系不足 6 小时',
    };
  }
  if (!hasSubject(input)) {
    return { allowWake: false, gate: 'no_topic', reason: '暂无具体话题，保持安静', ordinary: true, nextAt: 0 };
  }
  return { allowWake: true, gate: 'pass', reason: '有可选话题', ordinary: true, nextAt: 0 };
}
