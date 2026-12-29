/**
 * AGY 生图工作室 —— 官方生图白名单与多维防烧钱限流守卫 (src/imagegen-guard.js)
 *
 * 统一保护聊天生图通道（包括 Flow / AGY CLI / Codex 多引擎兜底）：
 * 1. 会话白名单（allowGroups / allowPrivate）与管理员（ownerQQ / 微信管理员）私聊+群内豁免；
 * 2. 单会话冷却（秒）、单会话每小时滚动上限（张）、全局每日上限（北京时间自然日）；
 * 3. 单群单人每日默认上限 + 每群精确到成员每日限额（`群号:QQ号=每日张数`，支持 `*` 通配与 `0` 禁用）；
 * 4. 原子预占与失败无损回滚：生图 API 报错/超时或未实际发往协议端时，冷却、会话、全局及成员配额全部自动回滚。
 */

import crypto from 'node:crypto';
import { getBeijingParts } from './agy-daily-schedule.js';
import { parsePlatformKey } from './platform-key.js';
import { isCodexDrawRequest } from './flow-options.js';

export const DEFAULT_IMAGEGEN_GUARD_CONFIG = Object.freeze({
  whitelistEnabled: false,
  ownerExempt: true,
  allowGroups: Object.freeze([]),
  allowPrivate: Object.freeze([]),
  sessionCooldownSec: 0,
  sessionHourlyLimit: 0,
  globalDailyLimit: 0,
  groupMemberDailyLimit: 0,
  perGroupUserLimits: '',
});

const IMAGE_INTENT_HINT_RE = /画|生图|生成.*(?:图|画)|自拍|写真|照片|立绘|头像|穿搭|改图|重绘|换装|image|draw|(?:nano[\s_-]*banana|nb|纳米香蕉)[\s_-]*(?:2[\s_-]*lite|2\.1|3)(?!\d)/i;

function clampInt(raw, min, max, fallback = 0) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 规范化群聊或私聊白名单 ID 列表（兼容纯数字 ID、`group:123456`、`qq:group:123456`、`wechat:group:xxx`）。
 */
export function normalizeImagegenAllowList(raw, expectedKind = 'group') {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[\r\n,，、;\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item ?? '').replace(/[\0\u0001-\u001f\u007f]+/g, '').trim();
    if (!s) continue;
    if (s === '*') {
      if (!seen.has('*')) {
        seen.add('*');
        out.push('*');
      }
      continue;
    }
    const parsed = parsePlatformKey(s);
    let norm = s;
    if (parsed) {
      if (parsed.kind !== expectedKind) continue;
      norm = !parsed.platform || parsed.platform === 'qq' ? String(parsed.id) : `${parsed.platform}:${parsed.kind}:${parsed.id}`;
    } else {
      const mPlatShort = /^(qq|wechat):(\S+)$/i.exec(s);
      if (mPlatShort) {
        const plat = mPlatShort[1].toLowerCase();
        const idPart = mPlatShort[2];
        norm = plat === 'qq' ? idPart : `${plat}:${expectedKind}:${idPart}`;
      }
    }
    const dedupKey = norm.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(norm);
    if (out.length >= 500) break;
  }
  return out;
}

/**
 * 规范化多行「每群精确到 QQ 号每日限额」规则文本（保留可读注释与换行，剔除控制字符）。
 */
export function sanitizePerGroupUserLimitsText(raw, fallback = '') {
  if (raw === undefined || raw === null) return String(fallback || '');
  return String(raw)
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .slice(0, 500)
    .join('\n')
    .slice(0, 24_000);
}

/**
 * 规范化生图白名单与限流配置（兼容嵌套 `raw.imagegenGuard` 或扁平字段合并）。
 */
export function normalizeImagegenGuardConfig(raw = {}, prev = DEFAULT_IMAGEGEN_GUARD_CONFIG) {
  const baseSrc = prev && typeof prev === 'object' && !Array.isArray(prev)
    ? (prev.imagegenGuard && typeof prev.imagegenGuard === 'object' ? prev.imagegenGuard : prev)
    : DEFAULT_IMAGEGEN_GUARD_CONFIG;
  const top = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const nested = top.imagegenGuard && typeof top.imagegenGuard === 'object' && !Array.isArray(top.imagegenGuard)
    ? top.imagegenGuard
    : {};
  const pick = (k, legacy = k) => {
    if (nested[k] !== undefined) return nested[k];
    if (nested[legacy] !== undefined) return nested[legacy];
    return top[k] !== undefined ? top[k] : top[legacy];
  };

  const whitelistEnabled = pick('whitelistEnabled') !== undefined
    ? Boolean(pick('whitelistEnabled'))
    : Boolean(baseSrc.whitelistEnabled ?? DEFAULT_IMAGEGEN_GUARD_CONFIG.whitelistEnabled);
  const ownerExempt = pick('ownerExempt') !== undefined
    ? pick('ownerExempt') !== false
    : (baseSrc.ownerExempt !== undefined ? baseSrc.ownerExempt !== false : true);
  const allowGroups = pick('allowGroups') !== undefined
    ? normalizeImagegenAllowList(pick('allowGroups'), 'group')
    : normalizeImagegenAllowList(baseSrc.allowGroups ?? [], 'group');
  const allowPrivate = pick('allowPrivate') !== undefined
    ? normalizeImagegenAllowList(pick('allowPrivate'), 'private')
    : normalizeImagegenAllowList(baseSrc.allowPrivate ?? [], 'private');

  const sessionCooldownSec = clampInt(
    pick('sessionCooldownSec', 'cooldownSec'),
    0,
    3600,
    clampInt(baseSrc.sessionCooldownSec ?? baseSrc.cooldownSec, 0, 3600, 0),
  );
  const sessionHourlyLimit = clampInt(
    pick('sessionHourlyLimit', 'maxPerHourPerSession'),
    0,
    200,
    clampInt(baseSrc.sessionHourlyLimit ?? baseSrc.maxPerHourPerSession, 0, 200, 0),
  );
  const globalDailyLimit = clampInt(
    pick('globalDailyLimit', 'maxPerDayGlobal'),
    0,
    1000,
    clampInt(baseSrc.globalDailyLimit ?? baseSrc.maxPerDayGlobal, 0, 1000, 0),
  );
  const groupMemberDailyLimit = clampInt(
    pick('groupMemberDailyLimit'),
    0,
    1000,
    clampInt(baseSrc.groupMemberDailyLimit, 0, 1000, 0),
  );
  const perGroupUserLimits = pick('perGroupUserLimits') !== undefined
    ? sanitizePerGroupUserLimitsText(pick('perGroupUserLimits'), '')
    : sanitizePerGroupUserLimitsText(baseSrc.perGroupUserLimits, '');

  return {
    whitelistEnabled,
    ownerExempt,
    allowGroups,
    allowPrivate,
    sessionCooldownSec,
    sessionHourlyLimit,
    globalDailyLimit,
    groupMemberDailyLimit,
    perGroupUserLimits,
  };
}

function normalizeRuleGroupKey(rawGroup) {
  const g = String(rawGroup ?? '').trim();
  if (!g) return '';
  if (g === '*') return '*';
  const parsed = parsePlatformKey(g);
  if (parsed && parsed.kind === 'group') {
    return !parsed.platform || parsed.platform === 'qq' ? String(parsed.id) : `${parsed.platform}:group:${parsed.id}`;
  }
  const mShort = /^(qq|wechat):(\S+)$/i.exec(g);
  if (mShort) {
    const plat = mShort[1].toLowerCase();
    return plat === 'qq' ? mShort[2] : `${plat}:group:${mShort[2]}`;
  }
  return g;
}

function normalizeRuleUserKey(rawUser) {
  const u = String(rawUser ?? '').trim();
  if (!u) return '';
  if (u === '*') return '*';
  const parsed = parsePlatformKey(u);
  if (parsed && parsed.kind === 'private') return String(parsed.id);
  return u;
}

/**
 * 解析 `群号:QQ号=每日张数` 规则列表（忽略空行与 `#` 开头注释行）。
 */
export function parsePerGroupUserLimits(rawText = '') {
  const lines = String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const exactGroupUser = new Map();
  const exactGroupWildcard = new Map();
  const wildcardGroupExactUser = new Map();
  const rules = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx].trim();
    if (!rawLine || rawLine.startsWith('#')) continue;
    const cleanLine = rawLine.replace(/\s+#.*$/, '').trim();
    const eqIdx = cleanLine.lastIndexOf('=');
    if (eqIdx <= 0) continue;
    const lhs = cleanLine.slice(0, eqIdx).trim();
    const rhs = cleanLine.slice(eqIdx + 1).trim();
    if (!/^\d+$/.test(rhs)) continue;
    const limit = clampInt(Number(rhs), 0, 1000, 0);

    const colonIdx = lhs.lastIndexOf(':');
    if (colonIdx <= 0) continue;
    const groupKey = normalizeRuleGroupKey(lhs.slice(0, colonIdx));
    const userKey = normalizeRuleUserKey(lhs.slice(colonIdx + 1));
    if (!groupKey || !userKey) continue;

    const gLower = groupKey.toLowerCase();
    const uLower = userKey.toLowerCase();
    rules.push({ line: idx + 1, groupKey, userKey, limit });

    if (gLower !== '*' && uLower !== '*') {
      exactGroupUser.set(`${gLower}::${uLower}`, limit);
    } else if (gLower !== '*' && uLower === '*') {
      exactGroupWildcard.set(gLower, limit);
    } else if (gLower === '*' && uLower !== '*') {
      wildcardGroupExactUser.set(uLower, limit);
    }
  }

  return {
    rules,
    exactGroupUser,
    exactGroupWildcard,
    wildcardGroupExactUser,
  };
}

/**
 * 按 4 级优先级计算群成员单日生图配额：
 * 1. `精确群号:精确QQ号`
 * 2. `精确群号:*`
 * 3. `*:精确QQ号`
 * 4. `groupMemberDailyLimit`（0 表示不限制；而精确规则填 0 表示禁止该成员在该群生图）
 */
export function resolveGroupMemberDailyLimit({
  guardCfg = DEFAULT_IMAGEGEN_GUARD_CONFIG,
  parsedRules = null,
  groupId = '',
  platform = 'qq',
  userId = '',
} = {}) {
  const rulesObj = parsedRules || parsePerGroupUserLimits(guardCfg?.perGroupUserLimits || '');
  const rawGid = String(groupId ?? '').trim();
  const rawUid = String(userId ?? '').trim();
  const plat = String(platform || 'qq').toLowerCase();
  const groupCandidates = [];
  if (rawGid) {
    if (plat !== 'qq') groupCandidates.push(`${plat}:group:${rawGid}`.toLowerCase());
    groupCandidates.push(rawGid.toLowerCase());
    groupCandidates.push(`${plat}:group:${rawGid}`.toLowerCase());
  }
  const uLower = rawUid.toLowerCase();

  if (uLower) {
    for (const gk of groupCandidates) {
      const k = `${gk}::${uLower}`;
      if (rulesObj.exactGroupUser.has(k)) {
        const lim = rulesObj.exactGroupUser.get(k);
        return { matched: true, priority: 1, source: 'exact_group_user', limit: lim, forbidden: lim === 0, unlimited: false };
      }
    }
  }
  for (const gk of groupCandidates) {
    if (rulesObj.exactGroupWildcard.has(gk)) {
      const lim = rulesObj.exactGroupWildcard.get(gk);
      return { matched: true, priority: 2, source: 'exact_group_wildcard', limit: lim, forbidden: lim === 0, unlimited: false };
    }
  }
  if (uLower && rulesObj.wildcardGroupExactUser.has(uLower)) {
    const lim = rulesObj.wildcardGroupExactUser.get(uLower);
    return { matched: true, priority: 3, source: 'wildcard_group_user', limit: lim, forbidden: lim === 0, unlimited: false };
  }

  const fallback = clampInt(guardCfg?.groupMemberDailyLimit, 0, 1000, 0);
  return {
    matched: false,
    priority: 4,
    source: 'default_group_member_limit',
    limit: fallback,
    forbidden: false,
    unlimited: fallback <= 0,
  };
}

function resolveSessionDescriptor(sessionKey, fallbackPlatform = 'qq') {
  const parsed = parsePlatformKey(sessionKey);
  if (parsed) {
    const platform = parsed.platform || fallbackPlatform;
    const canonicalKey = platform === 'qq'
      ? `${parsed.kind}:${parsed.id}`
      : `${platform}:${parsed.kind}:${parsed.id}`;
    return {
      ok: true,
      platform,
      kind: parsed.kind,
      id: String(parsed.id),
      canonicalKey,
    };
  }
  return {
    ok: false,
    platform: String(fallbackPlatform || 'qq').toLowerCase(),
    kind: '',
    id: '',
    canonicalKey: String(sessionKey || '').trim(),
  };
}

function checkIsOwnerAccount({ cfg = {}, platform = 'qq', userId = '' } = {}) {
  const uid = String(userId ?? '').trim();
  if (!uid) return false;
  const plat = String(platform || 'qq').toLowerCase();
  if (plat === 'wechat') {
    const wxOwners = [
      cfg?.wechat?.ownerWechatId,
      cfg?.wechat?.ownerId,
      cfg?.wechatDual?.ownerId,
      cfg?.wechatDual?.ownerWechatId,
    ].map((x) => String(x ?? '').trim()).filter(Boolean);
    return wxOwners.includes(uid);
  }
  const ownerQq = String(cfg?.ownerQQ ?? '').trim();
  return Boolean(ownerQq && uid === ownerQq);
}

// null means no direct attachment. An ordinary text instruction can still
// reference a separate picture. A caption alone must not authorize an edit.
export function qqInlineImageIntent(m) {
  if (!m || !Array.isArray(m.media) || !m.media.some(item => item?.kind === 'image')
    || m.quotedMessageId || m.quoteTargetIsSelf) return null;
  if (m.isSelf || m.recalled || m.kind || (m.atOther && !m.atSelf) || !m.userId || !m.messageId
    || m.hasForward || m.forwardIds?.length || m.hasMedia === false) return false;
  // The QQ intake already keeps just the sender's text segments for video
  // requests. Names, card titles, transcripts and vision tags are not input.
  const raw = m.videoRequestText ?? m.plain;
  if (typeof raw !== 'string' || !raw || raw.length > 3000) return false;
  const text = raw.normalize('NFKC')
    .replace(/\[图片\]|https?:\/\/\S+|^\s*>[^\n]*|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|\x60[^\x60]*\x60/gmi, ' ')
    .replace(/\s+/g, '')
    .replace(/^(?:不要用|别用|不用)(?:codex|gpt(?:-image)?|flow)[,、。]/i, '')
    // Remove only a complete trailing preservation constraint. The remaining
    // sentence must authorize the edit independently. Never trim a cancellation.
    .replace(/[,。](?:请)?(?:不要|别|请勿)(?:(?:改动?|改变|动|变动)(?:原图的?)?(?:构图|背景|人物五官|五官|其他部分|其它部分)|画人(?:物)?)[。!]?$/, '');
  const veto = /(?:不要|别|不需要|不必|不许|不用|禁止|取消|停止|不是让|不想|无需|请勿)(?:再|继续|给我|帮我|替我|帮忙|去|重新){0,5}(?:把|将|让|[改修变换画绘动]|重绘|生成|生图|出图|P图|高清|超分|放大|增强|提[高升])/i;
  const cancel = /(?:^|[,。!、])(?:算了|取消|停止|不用了|不要了|不需要了)(?:吧|啦)?(?:$|[,。!、])/;
  const discuss = /只[看问]|请问|怎么|怎样|如何|为什么|为啥|谁|是否|是不是|啥|什么|教我|教程|识别|描述|分析|解释|提示词|看(?:一下|[看下图这])|画[的了得]|变成了|生成的|比以前|[他她人]说|转述|例如|示例/;
  if (!text || veto.test(text) || cancel.test(text) || discuss.test(text)) return false;
  // A short vocative or retry preface may precede the actual instruction.
  const body = text.replace(/^[^,。!?、:]{1,12}[,、:](?=(?:请|麻烦|帮我|给我))/, '')
    .replace(/^(?:这[张幅个]?(?:图片?|照片)|原图)[,、:]?/, '').replace(/^你/, '');
  const enhance = /(?:高清化|超分(?:辨率)?(?:重建)?|放大)(?!镜|了|后|过|的)|(?:修复|提高|提升|增强|改善|还原)[^,。!?]{0,20}(?:清晰度|分辨率|画质|细节)|(?:变得?|弄|调)清晰/;
  if (/^(?:高清化|超分|放大|修复|提高|提升|增强)/.test(body) && enhance.test(body)) return true;
  const imperative = /^(?:请|麻烦|劳烦|拜托|帮[我忙]|给我|能不能|可以帮|能否帮|可不可以|把|将|让|按|照着|参考|用|换成|改成|修一下|改一下|去掉|抠图|上色|(?:再|重新)?(?:画(?!面|风|质)|绘制|改图|重绘|修图|换装|生图|生成|出图))/;
  const transform = /(?:改|换|调|转|做|弄|P)(?:成|为)|(?<!不)变(?:成|为|得|大|小|亮|暗|白|黑|胖|瘦|红|蓝|绿|暖|冷)|改图|修图|重绘|重画|换装|换(?:个|一下)?背景|(?:改|修|调|P)一下|去掉|抠图|上色|加(?:上|一?个)|画(?!面|风|质)|绘制|生成|生图|出图|做一?个表情包/i;
  if (imperative.test(body) || isCodexDrawRequest(raw)) {
    return transform.test(body) || enhance.test(body);
  }
  return /^(?:的?(?:背景|颜色|色调|发色)(?:换|改|调)成.+|变成.+[吧呀呗])$/.test(body);
}

// Media on quoted messages includes the quoted author's attachments. An
// inline edit requires a direct image and a current, unambiguous message ID.
export function currentQqInlineImageRequest(st, id, nowMs = Date.now()) {
  const matches = m => m && String(m.messageId ?? '').trim() === id;
  const unread = Array.isArray(st?.unread) ? st.unread.filter(matches) : [];
  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages.filter(matches) : [];
  const hit = unread[0] ?? recent[0];
  if (!qqInlineImageIntent(hit) || [...unread, ...recent].some(m =>
    m.recalled || m.isSelf || String(m.userId) !== String(hit.userId) || m.seq !== hit.seq)) return null;
  const task = st?._activeImageTask;
  if (!task) return unread.includes(hit) ? hit : null;
  if (!(task.expiresAt > nowMs) || !Array.isArray(task.requesterUserIds)
    || !task.requesterUserIds.some(uid => String(uid) === String(hit.userId))) return null;
  if (Array.isArray(task.requestMessageIds)) {
    return task.requestMessageIds.some(mid => String(mid) === id) ? hit : null;
  }
  return unread.includes(hit) ? hit : null;
}

/**
 * Bind quotas to the inbound request. The delivery target, reference image
 * author and any user IDs supplied by a tool are not caller credentials.
 */
export function resolveTurnImageCallerContext({
  st = null,
  cfg = {},
  sessionKey = '',
  isOwnerSession = false,
  isOwnerUserFn = null,
  requestMessageId = null,
  referenceMessageIds = [],
  verifiedDeliveryMessage = null,
  nowMs = Date.now(),
} = {}) {
  const desc = resolveSessionDescriptor(sessionKey);
  const caller = (userId, source) => ({
    userId,
    source,
    isOwner: Boolean(userId && (
      (desc.kind === 'private' && isOwnerSession)
      || (typeof isOwnerUserFn === 'function' && isOwnerUserFn(userId, desc.platform))
      || checkIsOwnerAccount({ cfg, platform: desc.platform, userId })
    )),
  });
  const requestedId = String(requestMessageId ?? '').trim();
  const refs = new Set(Array.isArray(referenceMessageIds) ? referenceMessageIds.map(id => String(id).trim()) : []);
  if (desc.ok && desc.platform === 'qq' && requestedId && refs.has(requestedId)) {
    const inline = currentQqInlineImageRequest(st, requestedId, nowMs);
    if (!inline || (desc.kind === 'private' && String(inline.userId) !== desc.id)) {
      return caller('', 'invalid_request_message');
    }
    return caller(String(inline.userId), desc.kind === 'private' ? 'private_peer' : 'request_message');
  }
  if (desc.kind === 'private') return caller(desc.id, 'private_peer');
  if (desc.kind !== 'group') return caller('', 'unknown');

  const uid = (m) => String(m?.userId ?? m?.senderId ?? '').trim();
  const mid = (m) => String(m?.messageId ?? '').trim();
  const inbound = (list) => Array.isArray(list)
    ? list.filter((m) => m && !m.isSelf && !m.recalled && uid(m)) : [];
  const unread = inbound(st?.unread);
  const recent = inbound(st?.recentMessages);
  const task = st?._activeImageTask;
  const active = new Set(task?.expiresAt > nowMs && Array.isArray(task.requesterUserIds)
    ? task.requesterUserIds.map((id) => String(id ?? '').trim()).filter(Boolean) : []);
  const imageIntent = (m) => {
    const text = String(m?.imageRequestPlain ?? m?.plain ?? m?.text ?? '');
    // Only a host-verified, live resend instruction can stand in for a draw
    // request when identifying the caller for delivery of an existing file.
    return m === verifiedDeliveryMessage || IMAGE_INTENT_HINT_RE.test(text) || isCodexDrawRequest(text);
  };
  if (requestedId) {
    const hit = unread.findLast((m) => mid(m) === requestedId)
      || recent.findLast((m) => mid(m) === requestedId);
    // A busy chat can add new unread messages while the current task runs.
    // Only a live, server-issued task can identify an earlier requester.
    const current = active.size ? active.has(uid(hit))
      : unread.length ? unread.includes(hit) : recent.slice(-5).includes(hit);
    if (!hit || !current || (refs.has(requestedId) && !imageIntent(hit))) {
      return caller('', 'invalid_request_message');
    }
    const result = caller(uid(hit), 'request_message');
    // In particular, a stale owner photo or unrelated owner comment cannot
    // confer an exemption just because the tool quoted its message ID.
    if (result.isOwner && !active.size && (!imageIntent(hit) || (!unread.length && hit !== recent.at(-1)))) {
      return caller('', 'invalid_request_message');
    }
    return result;
  }

  if (active.size === 1) return caller([...active][0], 'image_task');
  if (active.size > 1) return caller('', 'ambiguous_request');
  const pool = unread.length ? unread : recent.slice(-1);
  const senders = new Set(pool.filter((m) => !refs.has(mid(m)) && imageIntent(m)).map(uid));
  if (senders.size === 1) {
    const result = caller([...senders][0], 'image_intent');
    // A reference list supplied by the tool must not prune another requester
    // from the batch just to make the owner look like the only candidate.
    if (result.isOwner && pool.some((m) => uid(m) !== result.userId && imageIntent(m))) {
      return caller('', 'ambiguous_request');
    }
    return result;
  }
  if (senders.size > 1) return caller('', 'ambiguous_request');
  // A single current speaker is a reasonable fallback for short prompts,
  // but without a verified image request it must never grant owner privileges.
  const speakers = new Set(unread.filter((m) => !refs.has(mid(m))).map(uid));
  if (speakers.size === 1) {
    const result = caller([...speakers][0], 'unread_speaker');
    if (!result.isOwner) return result;
  }
  return caller('', 'unknown');
}

/**
 * 判断指定会话在当前生图白名单设置下是否允许生图。
 */
export function isSessionWhitelistedForImagegen(guardCfg = DEFAULT_IMAGEGEN_GUARD_CONFIG, {
  sessionKey = '',
  cfg = {},
  callerUserId = '',
  isOwner = false,
} = {}) {
  const normCfg = normalizeImagegenGuardConfig(guardCfg);
  const desc = resolveSessionDescriptor(sessionKey);
  const effectiveOwner = Boolean(
    isOwner
    || checkIsOwnerAccount({ cfg, platform: desc.platform, userId: callerUserId || (desc.kind === 'private' ? desc.id : '') }),
  );
  if (effectiveOwner && normCfg.ownerExempt) {
    return { allowed: true, exemptedByOwner: true, reason: '' };
  }
  if (!normCfg.whitelistEnabled) {
    return { allowed: true, exemptedByOwner: false, reason: '' };
  }
  if (!desc.ok || (desc.kind !== 'group' && desc.kind !== 'private')) {
    return { allowed: false, exemptedByOwner: false, reason: '当前会话不在生图白名单内' };
  }

  const list = desc.kind === 'group' ? normCfg.allowGroups : normCfg.allowPrivate;
  const targetCandidates = new Set([
    '*',
    desc.id.toLowerCase(),
    `${desc.kind}:${desc.id}`.toLowerCase(),
    `${desc.platform}:${desc.kind}:${desc.id}`.toLowerCase(),
    `${desc.platform}:${desc.id}`.toLowerCase(),
  ]);
  const hit = list.some((entry) => targetCandidates.has(String(entry || '').trim().toLowerCase()));
  if (hit) {
    return { allowed: true, exemptedByOwner: false, reason: '' };
  }
  return {
    allowed: false,
    exemptedByOwner: false,
    reason: desc.kind === 'group'
      ? `生图白名单拦截：当前群聊 (${desc.id}) 未列入允许生图的群聊白名单。请勿再次调用生图工具重试，改用纯文字自然回复即可。`
      : `生图白名单拦截：当前私聊 (${desc.id}) 未列入允许生图的好友白名单。请勿再次调用生图工具重试，改用纯文字自然回复即可。`,
  };
}

function getBeijingDateKey(nowMs) {
  const p = getBeijingParts(nowMs);
  return p?.dateStr || new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

function secondsUntilNextBeijingMidnight(nowMs) {
  const p = getBeijingParts(nowMs);
  if (!p) return 3600;
  const passedSec = (Number(p.hour) || 0) * 3600 + (Number(p.minute) || 0) * 60 + (Number(p.second) || 0);
  return Math.max(1, 86_400 - passedSec);
}

/**
 * 创建带原子预占与失败无损回滚的生图白名单与限流状态机。
 */
export function createImagegenGuard({
  getConfig = () => DEFAULT_IMAGEGEN_GUARD_CONFIG,
  getRootCfg = () => ({}),
  nowFn = () => Date.now(),
} = {}) {
  const sessionTokens = new Map();
  const globalDailyTokens = new Map();
  const memberDailyTokens = new Map();

  function pruneOldRecords(nowMs, activeDayKey) {
    const hourCutoff = nowMs - 3_600_000;
    for (const [sk, list] of sessionTokens.entries()) {
      const kept = list.filter((t) => !t.rolledBack && (nowMs - t.at) < 3_600_000 && t.at >= hourCutoff);
      if (kept.length > 0) sessionTokens.set(sk, kept);
      else sessionTokens.delete(sk);
    }
    for (const dk of [...globalDailyTokens.keys()]) {
      if (dk !== activeDayKey) globalDailyTokens.delete(dk);
    }
    for (const mk of [...memberDailyTokens.keys()]) {
      if (!mk.startsWith(`${activeDayKey}::`)) memberDailyTokens.delete(mk);
    }
  }

  function evaluateInternal({
    sessionKey = '',
    callerUserId = '',
    isOwner = false,
    commit = true,
    nowMs = undefined,
  } = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const guardCfg = normalizeImagegenGuardConfig(getConfig?.() || DEFAULT_IMAGEGEN_GUARD_CONFIG);
    const rootCfg = getRootCfg?.() || {};
    const desc = resolveSessionDescriptor(sessionKey);
    const sk = desc.canonicalKey || String(sessionKey || '').trim();
    const uid = String(callerUserId ?? '').trim() || (desc.kind === 'private' ? desc.id : '');
    const effectiveOwner = Boolean(
      isOwner
      || checkIsOwnerAccount({ cfg: rootCfg, platform: desc.platform, userId: uid }),
    );
    const dayKey = getBeijingDateKey(now);
    pruneOldRecords(now, dayKey);

    if (effectiveOwner && guardCfg.ownerExempt) {
      return {
        allowed: true,
        exemptedByOwner: true,
        status: 200,
        code: 'owner_exempt',
        error: '',
        retryAfterSeconds: 0,
        reservation: null,
      };
    }

    // 1. 生图白名单门控
    const wl = isSessionWhitelistedForImagegen(guardCfg, {
      sessionKey: sk,
      cfg: rootCfg,
      callerUserId: uid,
      isOwner: effectiveOwner,
    });
    if (!wl.allowed) {
      return {
        allowed: false,
        exemptedByOwner: false,
        status: 403,
        code: 'whitelist_denied',
        error: wl.reason,
        retryAfterSeconds: 0,
        reservation: null,
      };
    }

    // 2. 群成员精确禁令 (`=0`) 与单群单人每日上限先行校验（被明确禁用的群友直接 403）
    let memberKey = '';
    let memberLimitInfo = null;
    if (desc.kind === 'group') {
      const parsedRules = parsePerGroupUserLimits(guardCfg.perGroupUserLimits);
      if (!uid && (guardCfg.groupMemberDailyLimit > 0 || parsedRules.rules.some(({ groupKey }) =>
        groupKey === '*' || groupKey === desc.id || groupKey === `${desc.platform}:group:${desc.id}`))) {
        return {
          allowed: false, exemptedByOwner: false, status: 403,
          code: 'image_requester_required',
          error: '群成员生图配额已启用，无法确认请求成员。请用本次生图指令的消息 ID 明确请求人。',
          retryAfterSeconds: 0, reservation: null,
        };
      }
      memberLimitInfo = resolveGroupMemberDailyLimit({
        guardCfg,
        parsedRules,
        groupId: desc.id,
        platform: desc.platform,
        userId: uid,
      });
      if (memberLimitInfo.forbidden) {
        return {
          allowed: false,
          exemptedByOwner: false,
          status: 403,
          code: 'group_member_forbidden',
          error: `生图配额限制：当前群成员 (${uid || '未知'}) 在本群的每日生图配额已设为 0（禁止生图）。请勿再次调用生图工具重试，改用纯文字回复即可。`,
          retryAfterSeconds: 0,
          reservation: null,
        };
      }
      if (!memberLimitInfo.unlimited && uid) {
        const gNorm = desc.platform === 'qq' ? desc.id : `${desc.platform}:group:${desc.id}`;
        memberKey = `${dayKey}::${gNorm.toLowerCase()}::${uid.toLowerCase()}`;
        const curMemberList = (memberDailyTokens.get(memberKey) || []).filter((t) => !t.rolledBack);
        if (curMemberList.length >= memberLimitInfo.limit) {
          const retrySec = secondsUntilNextBeijingMidnight(now);
          return {
            allowed: false,
            exemptedByOwner: false,
            status: 429,
            code: 'group_member_daily_limit',
            error: `生图限流：成员 (${uid}) 今日在本群已达生图上限（${memberLimitInfo.limit} 张/日）。请勿再次调用生图工具重试，改用纯文字说明即可。`,
            retryAfterSeconds: retrySec,
            reservation: null,
          };
        }
      }
    }

    // 3. 单会话冷却（秒）
    const sessList = (sessionTokens.get(sk) || []).filter((t) => !t.rolledBack);
    if (guardCfg.sessionCooldownSec > 0 && sessList.length > 0) {
      const latestAt = sessList[sessList.length - 1].at;
      const cooldownMs = guardCfg.sessionCooldownSec * 1000;
      const elapsed = now - latestAt;
      if (elapsed < cooldownMs) {
        const retrySec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
        return {
          allowed: false,
          exemptedByOwner: false,
          status: 429,
          code: 'session_cooldown',
          error: `生图冷却中：当前会话两次生图需间隔 ${guardCfg.sessionCooldownSec} 秒（还需等待约 ${retrySec} 秒）。请勿在本轮重复调用生图工具，直接用文字回复即可。`,
          retryAfterSeconds: retrySec,
          reservation: null,
        };
      }
    }

    // 4. 单会话每小时上限（张）
    if (guardCfg.sessionHourlyLimit > 0) {
      const withinHour = sessList.filter((t) => (now - t.at) < 3_600_000);
      if (withinHour.length >= guardCfg.sessionHourlyLimit) {
        const oldestAt = withinHour[0].at;
        const retrySec = Math.max(1, Math.ceil((3_600_000 - (now - oldestAt)) / 1000));
        return {
          allowed: false,
          exemptedByOwner: false,
          status: 429,
          code: 'session_hourly_limit',
          error: `生图限流：当前会话最近 1 小时生图已达上限（${guardCfg.sessionHourlyLimit} 张/小时，约 ${retrySec} 秒后释放名额）。请勿再次调用生图工具重试，改用纯文字回复即可。`,
          retryAfterSeconds: retrySec,
          reservation: null,
        };
      }
    }

    // 5. 全局每日上限（张）
    const globalList = (globalDailyTokens.get(dayKey) || []).filter((t) => !t.rolledBack);
    if (guardCfg.globalDailyLimit > 0 && globalList.length >= guardCfg.globalDailyLimit) {
      const retrySec = secondsUntilNextBeijingMidnight(now);
      return {
        allowed: false,
        exemptedByOwner: false,
        status: 429,
        code: 'global_daily_limit',
        error: `生图限流：今日全局生图总张数已达上限（${guardCfg.globalDailyLimit} 张/日）。请勿再次调用生图工具重试，改用纯文字回复即可。`,
        retryAfterSeconds: retrySec,
        reservation: null,
      };
    }

    if (!commit) {
      return {
        allowed: true,
        exemptedByOwner: false,
        status: 200,
        code: 'ok',
        error: '',
        retryAfterSeconds: 0,
        reservation: null,
      };
    }

    const tokenObj = {
      id: `ig_${crypto.randomBytes(6).toString('hex')}`,
      at: now,
      sessionKey: sk,
      dayKey,
      memberKey,
      rolledBack: false,
    };
    const nextSess = [...sessList, tokenObj];
    sessionTokens.set(sk, nextSess);
    globalDailyTokens.set(dayKey, [...globalList, tokenObj]);
    if (memberKey) {
      const curM = (memberDailyTokens.get(memberKey) || []).filter((t) => !t.rolledBack);
      memberDailyTokens.set(memberKey, [...curM, tokenObj]);
    }

    return {
      allowed: true,
      exemptedByOwner: false,
      status: 200,
      code: 'ok',
      error: '',
      retryAfterSeconds: 0,
      reservation: tokenObj,
    };
  }

  function reserve(opts = {}) {
    return evaluateInternal({ ...opts, commit: true });
  }

  function check(opts = {}) {
    return evaluateInternal({ ...opts, commit: false });
  }

  function rollback(reservation) {
    if (!reservation || typeof reservation !== 'object' || reservation.rolledBack) return false;
    reservation.rolledBack = true;
    const { sessionKey: sk, dayKey, memberKey } = reservation;
    if (sk && sessionTokens.has(sk)) {
      const kept = sessionTokens.get(sk).filter((t) => t !== reservation && !t.rolledBack);
      if (kept.length > 0) sessionTokens.set(sk, kept);
      else sessionTokens.delete(sk);
    }
    if (dayKey && globalDailyTokens.has(dayKey)) {
      const kept = globalDailyTokens.get(dayKey).filter((t) => t !== reservation && !t.rolledBack);
      if (kept.length > 0) globalDailyTokens.set(dayKey, kept);
      else globalDailyTokens.delete(dayKey);
    }
    if (memberKey && memberDailyTokens.has(memberKey)) {
      const kept = memberDailyTokens.get(memberKey).filter((t) => t !== reservation && !t.rolledBack);
      if (kept.length > 0) memberDailyTokens.set(memberKey, kept);
      else memberDailyTokens.delete(memberKey);
    }
    return true;
  }

  function isSessionWhitelisted(opts = {}) {
    const guardCfg = normalizeImagegenGuardConfig(getConfig?.() || DEFAULT_IMAGEGEN_GUARD_CONFIG);
    const rootCfg = getRootCfg?.() || {};
    return isSessionWhitelistedForImagegen(guardCfg, {
      cfg: rootCfg,
      ...opts,
    });
  }

  function resetAll() {
    sessionTokens.clear();
    globalDailyTokens.clear();
    memberDailyTokens.clear();
  }

  function getStats(nowMs = undefined) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const dayKey = getBeijingDateKey(now);
    pruneOldRecords(now, dayKey);
    const globalUsedToday = (globalDailyTokens.get(dayKey) || []).filter((t) => !t.rolledBack).length;
    return {
      dayKey,
      globalUsedToday,
      activeSessions: sessionTokens.size,
      activeMemberBuckets: memberDailyTokens.size,
    };
  }

  return {
    check,
    reserve,
    rollback,
    isSessionWhitelisted,
    resetAll,
    getStats,
  };
}
