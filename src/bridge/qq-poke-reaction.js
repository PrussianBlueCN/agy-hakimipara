import { AFFECTION_MAX, AFFECTION_MIN, resolveAffectionStage } from '../affection-system.js';
import { classifyMood } from '../companion-state.js';
import { parsePlatformKey } from '../platform-key.js';

// 单人时分别给出静默和发言的百分比，余量留给回拍。
function byStage(stage) {
  switch (stage) {
    case 'dislike': return [80, 2];
    case 'familiar': return [35, 15];
    case 'close':
    case 'intimate':
    case 'yearning': return [25, 20];
    default: return [55, 10];
  }
}

const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

export function pokeReactionProbabilities({ stage, multiple = false, mood } = {}) {
  let [silent, reply] = multiple ? [80, 20] : byStage(stage);
  const { valence, arousal, social } = mood ?? {};
  if (within(valence, -100, 100) && within(arousal, 0, 100)
    && (social === undefined || within(social, 0, 1))) {
    const { key } = classifyMood(valence, arousal);
    // 疲惫优先于开心。心情和精力只调整一次，避免两项叠加放大。
    if (social < 0.3 || ['sleepy', 'annoyed', 'down', 'gloomy'].includes(key)) {
      silent += 15;
      reply = Math.max(0, reply - 5);
    } else if (key === 'ecstatic' && (social === undefined || social >= 0.5)) {
      silent -= 10;
      reply += 3;
    }
  }
  if (multiple) return { silent, back: 0, reply: 100 - silent };
  return { silent, back: 100 - silent - reply, reply };
}

function readStage(sqliteMemory, cfg, groupId, userId) {
  if (cfg?.socialV2?.memoryV2?.enabled === false || cfg?.socialV2?.affection?.enabled === false) return 'normal';
  try {
    if (sqliteMemory?.getAffectionConfig?.()?.enabled === false) return 'normal';
    // 只取本群已有行，保留用户设置的好感同步策略。缺档案时不沿用旧接口的默认 20 分。
    const score = sqliteMemory?.getMemberAffinity?.(groupId, userId, null);
    if (within(score, AFFECTION_MIN, AFFECTION_MAX)) return resolveAffectionStage(score).key;
  } catch {}
  return 'normal';
}

function readMood(ctx, cfg, now) {
  if (cfg?.companion?.moodEnabled === false || !Number.isSafeInteger(now) || now < 0) return null;
  try {
    const mood = ctx?.companionState?.peekMood?.(now);
    return mood?.enabled === true ? mood : null;
  } catch { return null; }
}

// 由调用方筛出同一批面向机器人的纯拍事件；这里只抽一次，既不发消息也不更新好感。
export function choosePokeReaction({ ctx, key, st, senderIds, now = Date.now(), rng = Math.random } = {}) {
  const target = typeof key === 'string' && parsePlatformKey(key);
  if (target?.platform !== 'qq' || target.kind !== 'group' || target.key !== key
    || !(Array.isArray(senderIds) || senderIds instanceof Set)) return 'silent';
  try {
    if ((st?.key != null && st.key !== key) || (st?.sessionKey != null && st.sessionKey !== key)
      || (st?.groupId != null && String(st.groupId) !== target.id)) return 'silent';
    const current = ctx?.socialV2?.conversations?.get?.(key);
    if (current && st && current !== st) return 'silent';
    const ids = new Set();
    const self = String(ctx?.getSelfUserId?.() ?? '').trim();
    for (const id of senderIds) {
      if ((typeof id !== 'string' && typeof id !== 'number') || !/^[1-9]\d*$/.test(id)
        || !Number.isSafeInteger(Number(id)) || String(id) === self) return 'silent';
      ids.add(String(id));
    }
    if (!ids.size) return 'silent';
    const cfg = ctx?.getCfg?.() ?? ctx?.cfg;
    const multiple = ids.size > 1;
    const stage = multiple ? undefined : readStage(ctx?.sqliteMemory, cfg, target.id, ids.values().next().value);
    const { silent, back } = pokeReactionProbabilities({ stage, multiple, mood: readMood(ctx, cfg, now) });
    const draw = rng();
    if (!Number.isFinite(draw) || draw < 0 || draw >= 1 || draw < silent / 100) return 'silent';
    return draw < (silent + back) / 100 ? 'back' : 'reply';
  } catch { return 'silent'; }
}
