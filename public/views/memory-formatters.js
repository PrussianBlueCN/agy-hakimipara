/**
 * 长期记忆视图纯格式化、作用域解析与画像归并辅助函数 (public/views/memory-formatters.js)
 *
 * 从 public/views/memory.js 拆分出来，保持全部全局函数名不变以兼容现有调用与 VM 测试。
 */
function resolveAffectionStageUi(rawScore) {
  const s = Math.min(100, Math.max(-20, Math.round((Number(rawScore) || 0) * 10) / 10));
  if (s < 0) return AFF_UI_STAGES[0];
  if (s < 20) return AFF_UI_STAGES[1];
  if (s < 40) return AFF_UI_STAGES[2];
  if (s < 60) return AFF_UI_STAGES[3];
  if (s < 80) return AFF_UI_STAGES[4];
  return AFF_UI_STAGES[5];
}
function computeAffBarPctUi(rawScore) {
  const s = Math.min(100, Math.max(-20, Number(rawScore) || 0));
  return Math.min(100, Math.max(0, Math.round(((s + 20) / 120) * 1000) / 10));
}
function renderAffectionBadgeHtml(rawScore, locked = false, showScore = true, familiarity) {
  const s = Math.min(100, Math.max(-20, Math.round((Number(rawScore) || 0) * 10) / 10));
  const st = resolveAffectionStageUi(s);
  const lockStr = locked ? ' 🔒' : '';
  const scoreStr = showScore ? ` ${s}` : '';
  const quality = Number.isFinite(familiarity);
  const familiar = quality
    ? ` <span class="mem-cat-pill" title="按有效互动累计，独立于好感">熟悉度 ${Math.min(100, Math.max(0, Math.round(familiarity * 10) / 10))}</span>`
    : '';
  return `<span style="display:inline-flex;align-items:center;gap:3px;padding:1px 8px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap;flex-shrink:0;line-height:1.35;background:${st.color}20;color:${st.color};border:1px solid ${st.color}48">${st.icon} ${quality ? '好感' : esc(st.label)}${esc(scoreStr)}${lockStr}</span>${familiar}`;
}

const MEM_RELATIONSHIP_KINDS = new Map(Object.entries({
  activity: '日常互动', manual: '手动调整', lock: '锁定', unlock: '解除锁定',
  kindness: '善意', support: '帮助与支持', respect: '尊重边界', hurt: '冒犯',
  escalation: '冲突升级', apology: '道歉', kept_promise: '守约', broken_promise: '失约',
  shared_experience: '共同经历', banter: '玩笑', ambiguous: '含义不明', neutral: '普通交流',
}));
function formatMemQualityEvent(quality) {
  const kind = MEM_RELATIONSHIP_KINDS.get(quality?.kind) || '关系事件';
  const status = quality?.status === 'applied' ? '已记录' : quality?.status === 'limited' ? '已限幅'
    : quality?.status === 'skipped' ? '未计分' : '';
  return [kind, status].filter(Boolean).join(' · ');
}
function formatMemQualityChanges(quality) {
  const changes = [];
  const unchanged = [];
  for (const [field, label] of [['affinity', '好感'], ['familiarity', '熟悉度'], ['trust', '信任'], ['intimacy', '亲密']]) {
    const before = quality?.before?.[field];
    const after = quality?.after?.[field];
    if (!Number.isFinite(before) || !Number.isFinite(after)) continue;
    const requested = quality?.requested?.[field];
    const adjusted = Number.isFinite(requested) && requested !== Math.round((after - before) * 10) / 10;
    const note = adjusted ? `（原评 ${requested > 0 ? '+' : ''}${requested}）` : '';
    if (before === after) unchanged.push(`${label} ${after}${note}`);
    else changes.push(`${label} ${before} → ${after}${note}`);
  }
  return [...changes, ...unchanged].join(' · ');
}
// 只展示质量事件的结构化字段，旧流水的自由文本不作为新流水的兜底。
function renderMemQualityLogHtml(lg, showName = false) {
  const q = lg.quality;
  const name = showName ? `<b>${esc(lg.nickname || lg.userId)}</b> · ` : '';
  const scope = formatMemScopeOption(normalizeMemGroupId(lg.groupId || lg.scope));
  const reasons = Array.isArray(q?.reasons) ? q.reasons.filter((s) => typeof s === 'string' && s.trim()) : [];
  const note = [formatMemTime(lg.createdAt), scope, ...new Set(reasons)].filter(Boolean).join(' · ');
  return `<div class="mem-event-row"><div style="flex:1;min-width:0">
    <div>${name}<strong>${esc(formatMemQualityEvent(q))}</strong></div>
    <div>${esc(formatMemQualityChanges(q))}</div>
    <div class="meta">${esc(note)}</div>
  </div></div>`;
}
// 白名单使用会话键，画像与好感度接口使用 group_id。只接受已知键格式。
function normalizeMemGroupId(value) {
  const s = String(value ?? '').trim().toLowerCase();
  const match = /^(?:(qq|wechat):)?(?:group:)?(\d+)$/.exec(s)
    || /^(?:(qq|wechat):)?(private)(?::[^:\s]+)?$/.exec(s);
  return match ? (match[1] === 'wechat' ? 'wechat:' : '') + match[2] : '';
}
function isMemWechat(p) {
  const gid = String(p?.groupId || p?.scope || '').trim();
  return gid ? /^wechat:/i.test(gid) : p?.platform === 'wechat';
}
const isMemPrivate = (gid) => normalizeMemGroupId(gid).endsWith('private');
function memAvatarUid(uid, profile) {
  const qq = String(profile?.linkedIdentity?.qq ?? '').trim();
  if (/^\d{5,12}$/.test(qq)) return qq;
  return isMemWechat(profile) ? '' : String(uid ?? '').trim();
}
function cleanDisplayName(s) {
  return String(s || '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFFD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function cleanRealNick(s) {
  const c = cleanDisplayName(s);
  return c === '私聊' ? '' : c;
}
function memDisplayTitle(p) {
  return cleanDisplayName(p?.remark) || cleanRealNick(p?.nickname) || cleanRealNick(p?.qqNickname) || String(p?.userId || '').trim();
}
function memScopeKey(p) {
  const gid = normalizeMemGroupId(p?.groupId) || String(p?.groupId || '');
  if (gid === 'wechat:private') return `wechat:private:${p.userId}`;
  if (gid === 'private') return `private:${p.userId}`;
  if (gid.toLowerCase().startsWith('wechat:')) return `wechat:group:${gid.slice('wechat:'.length)}`;
  return `group:${gid}`;
}
function memScopeLabel(p, names = (typeof memUiState !== 'undefined' ? memUiState.overview?.groupNames : undefined)) {
  if (p?._mergedScopeLabel) return p._mergedScopeLabel;
  return formatMemScopeOption(normalizeMemGroupId(p?.groupId), names, p?.groupName || p?.name);
}
function memScopeSummary(rows, names) {
  const scopes = [...new Map(rows.map((p) => [normalizeMemGroupId(p.groupId), p])).values()];
  if (scopes.length < 2) return '';
  const privates = scopes.filter((p) => isMemPrivate(p.groupId));
  const groups = scopes.filter((p) => !isMemPrivate(p.groupId));
  const labels = privates.map((p) => memScopeLabel(p, names));
  if (groups.length === 1) labels.push(memScopeLabel(groups[0], names));
  if (groups.length > 1) {
    const wc = groups.filter(isMemWechat).length;
    if (wc < groups.length) labels.push(`${groups.length - wc} 个 QQ 群`);
    if (wc) labels.push(`${wc} 个微信群`);
  }
  return labels.join(' + ');
}
function formatMemTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '未知';
  try {
    return new Date(n).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '未知';
  }
}
function profileKey(p) {
  return `${String(p?.groupId || '')}:${String(p?.userId || '')}`;
}
function mergeProfilesByUser(rows, preferPrivate = false) {
  const groupsMap = new Map();
  for (const p of rows) {
    const rawUid = String(p?.userId || '').trim();
    const isWc = isMemWechat(p);
    const lnk = p?.linkedIdentity;
    const uidKey = lnk?.qq && lnk.wechat
      ? `link:${lnk.qq}:${lnk.wechat}`
      : (rawUid ? `${isWc ? 'wc' : 'qq'}:${rawUid}` : profileKey(p));
    if (!groupsMap.has(uidKey)) groupsMap.set(uidKey, []);
    groupsMap.get(uidKey).push(p);
  }
  const merged = [];
  for (const arr of groupsMap.values()) {
    if (arr.length === 1) {
      merged.push(arr[0]);
      continue;
    }
    const primary = [...arr].sort((a, b) => {
      const aPriv = isMemPrivate(a.groupId) ? 1 : 0;
      const bPriv = isMemPrivate(b.groupId) ? 1 : 0;
      if (aPriv !== bPriv) return preferPrivate ? bPriv - aPriv : aPriv - bPriv;
      const aHasSum = String(a.summary || '').trim() ? 1 : 0;
      const bHasSum = String(b.summary || '').trim() ? 1 : 0;
      if (aHasSum !== bHasSum) return bHasSum - aHasSum;
      return (Number(b.msgCount) || 0) - (Number(a.msgCount) || 0);
    })[0];
    const samePlatformArr = arr.filter((x) => isMemWechat(x) === isMemWechat(primary));
    const privItem = samePlatformArr.find((x) => isMemPrivate(x.groupId)) || null;
    const pickFirst = (fn) => samePlatformArr.map(fn).find(Boolean) || '';
    merged.push({
      ...primary,
      nickname: cleanRealNick(primary.nickname) || pickFirst((x) => cleanRealNick(x.nickname)) || pickFirst((x) => cleanRealNick(x.qqNickname)) || primary.userId,
      qqNickname: pickFirst((x) => cleanRealNick(x.qqNickname)) || primary.qqNickname || '',
      remark: pickFirst((x) => cleanDisplayName(x.remark)) || '',
      summary: String(primary.summary || '').trim(),
      relation: String(primary.relation || '').trim(),
      tags: Array.isArray(primary.tags) ? [...primary.tags] : [],
      aliases: Array.isArray(primary.aliases) ? [...primary.aliases] : [],
      jokes: Array.isArray(primary.jokes) ? [...primary.jokes] : [],
      archivedJokes: Array.isArray(primary.archivedJokes) ? [...primary.archivedJokes] : [],
      dmNickname: cleanRealNick(privItem?.dmNickname) || pickFirst((x) => cleanRealNick(x.dmNickname)),
      dmRelation: String(privItem?.dmRelation || '').trim() || pickFirst((x) => String(x.dmRelation || '').trim()),
      dmSummary: String(privItem?.dmSummary || '').trim() || pickFirst((x) => String(x.dmSummary || '').trim()),
      isFriend: samePlatformArr.some((x) => x.isFriend),
      hasDm: samePlatformArr.some((x) => x.hasDm),
      factCount: arr.reduce((mx, x) => Math.max(mx, Number(x.factCount) || 0), 0),
      msgCount: arr.reduce((sum, x) => sum + (Number(x.msgCount) || 0), 0),
      interactionCount: arr.reduce((sum, x) => sum + (Number(x.interactionCount) || 0), 0),
      affinity: Number(primary.affinity) || 0,
      affinityLocked: Boolean(primary.affinityLocked),
      lastSeenAt: arr.reduce((mx, x) => Math.max(mx, Number(x.lastSeenAt) || 0), 0),
      updatedAt: arr.reduce((mx, x) => Math.max(mx, Number(x.updatedAt) || 0), 0),
      _mergedScopeLabel: memScopeSummary(arr),
      _scopes: arr.map((x) => ({ groupId: x.groupId, groupName: x.groupName || '', isFriend: Boolean(x.isFriend), platform: isMemWechat(x) ? 'wechat' : 'qq' })),
    });
  }
  return merged;
}
