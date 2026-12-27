/**
 * 角色 × 对话伙伴 (`role_name × peer_key`) 组合隔离的第一人称羁绊印象与猫猫手账日记
 * (src/memory/role-bond-diary.js)
 *
 * 设计要点（借鉴 agy-soul 组合隔离第一人称日记并融合 SQLite 猫的记忆）：
 * 1. 严格按 `role_name` 物理隔离：切到 `Gemineko` 时只召回 Gemineko 视角下对主人的印象、专属称呼与手账，
 *    绝不串入 `双子星猫` 或 `天台黑猫` 的私人昵称与口吻；切回原卡时原羁绊手账完好如初。
 * 2. 主人跨端归一：主人 QQ 私聊、微信私聊与桌面萌宠 (`desktop:pet`) 统一归一到 `peer_key = "owner"`，
 *    其他私聊用 `user:<平台>:<用户>`，群内只用 `group:<平台>:<群号>:<发言人>`，不回读无群来源的旧记录。
 * 3. 零额外 LLM 调用：对话满 N 轮（默认 10 轮）自动附带一行轻量手账提示，支持模型在回复末尾顺手附带
 *    隐藏标签 `[手账: ...]` / `[羁绊印象: ...]` / `[专属称呼: ...]`（出站管线自动剥离不外泄并落库），
 *    同时支持控制台可视化增删改查与 IDE `soul-card-cli.mjs diary` 命令管理。
 */
import { SENSITIVE_RE } from '../sensitive.js';
import { parsePlatformKey } from '../platform-key.js';

const ROLE_DIARY_TAG_RE = /[\[【]\s*(手账|角色手账|角色日记|羁绊印象|专属称呼|diary|impression)\s*[:：]\s*([^\]】\r\n]{2,280})\s*[\]】]/gi;

export function extractRoleBondDiaryTags(rawText) {
  const src = String(rawText ?? '');
  if (!src || (!src.includes('[') && !src.includes('【'))) return [];
  const out = [];
  ROLE_DIARY_TAG_RE.lastIndex = 0;
  let m;
  while ((m = ROLE_DIARY_TAG_RE.exec(src)) !== null) {
    const rawKind = String(m[1] || '').trim().toLowerCase();
    const val = String(m[2] || '').replace(/\s+/g, ' ').trim();
    if (!val || SENSITIVE_RE.test(val)) continue;
    let kind = 'diary';
    if (rawKind === '羁绊印象' || rawKind === 'impression') kind = 'impression';
    else if (rawKind === '专属称呼') kind = 'nickname';
    out.push({ kind, text: val.slice(0, kind === 'nickname' ? 32 : 260) });
    if (out.length >= 4) break;
  }
  return out;
}

export function stripRoleBondDiaryTags(rawText) {
  const src = String(rawText ?? '');
  if (!src || (!src.includes('[') && !src.includes('【'))) return src;
  ROLE_DIARY_TAG_RE.lastIndex = 0;
  return src.replace(ROLE_DIARY_TAG_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

function cleanRoleKey(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  return name.length <= 40 && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) ? name : '';
}

// 只接受完整标识，不从昵称或混合字符串里截取数字。微信旧私聊仍可使用原始 wxid。
function partyId(raw, platform) {
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return '';
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const id = String(raw).trim();
  if (/^\d{1,24}$/.test(id)) return id.replace(/^0+/, '');
  return platform === 'wechat' && /^wxid_[A-Za-z0-9_-]{1,60}$/.test(id) ? id : '';
}

// 管理端按精确键操作。旧版 scope:* 记录只供管理员显式访问，不映射到任何成员。
export function normalizeRoleBondPeerKey(raw) {
  if (typeof raw !== 'string') return '';
  const pk = raw.trim();
  if (!pk || pk.length > 80) return '';
  if (pk === 'owner') return pk;
  const dm = /^user:(qq|wechat):([^:\s]+)$/.exec(pk);
  if (dm && partyId(dm[2], dm[1]) === dm[2]) return pk;
  if (/^group:(?:qq|wechat):[1-9]\d{0,23}:[1-9]\d{0,23}$/.test(pk)) return pk;
  if (/^scope:(?:(?:qq|wechat):)?group:[1-9]\d{0,23}$/.test(pk)) return pk;
  return '';
}

export function createRoleBondDiaryMethods({
  db,
  isClosed = () => false,
  getRoleName = null,
  resolveOwnerQq = () => '',
  resolveOwnerWechatId = () => '',
  sanitizeDisplayName = (s, n = 30) => String(s ?? '').trim().slice(0, n),
}) {
  function resolveRoleBondPeerKey({
    peerKey,
    scope,
    userId,
    ownerInterop = null,
  } = {}) {
    const explicit = normalizeRoleBondPeerKey(peerKey);
    if (scope === undefined && userId === undefined) return explicit;
    const sc = typeof scope === 'string' ? scope.trim() : '';
    const scoped = pk => (peerKey === undefined || explicit === pk) ? pk : '';
    if (/^desktop:pet$/i.test(sc)) return scoped('owner');

    const session = parsePlatformKey(sc);
    // 微信早期有原始 wxid 和超出 JS 安全整数范围的私聊键，按原始字符串处理。
    const legacyWx = !session && /^wechat:private:([^:\s]+)$/.exec(sc);
    if (!session && !legacyWx) return '';
    const platform = legacyWx ? 'wechat' : (session.platform || 'qq');
    // 必须先按群分流，即使发言人是主人，也绝不使用私聊或其他群的键。
    if (session?.kind === 'group') {
      const uid = partyId(userId);
      return uid ? scoped(`group:${platform}:${session.id}:${uid}`) : '';
    }
    const id = legacyWx ? partyId(legacyWx[1], 'wechat') : session.id;
    if (!id) return '';
    if (userId != null && userId !== '' && partyId(userId, platform) !== id) return '';
    const owner = platform === 'wechat'
      ? resolveOwnerWechatId() || ownerInterop?.ownerWechatId
      : resolveOwnerQq() || ownerInterop?.ownerQq;
    return scoped(partyId(owner, platform) === id ? 'owner' : `user:${platform}:${id}`);
  }

  function resolveEffectiveRoleName(roleName = '', scope = '') {
    if (roleName) return cleanRoleKey(roleName);
    if (typeof getRoleName === 'function') {
      return cleanRoleKey(getRoleName(scope));
    }
    return '';
  }

  function formatBondRow(row) {
    if (!row) return null;
    return {
      roleName: row.role_name,
      peerKey: row.peer_key,
      peerName: row.peer_name || '',
      impression: row.impression || '',
      sharedNickname: row.shared_nickname || '',
      turnCount: Number(row.turn_count) || 0,
      lastDiaryTurn: Number(row.last_diary_turn) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function formatDiaryRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      roleName: row.role_name,
      peerKey: row.peer_key,
      peerName: row.peer_name || '',
      mood: row.mood || '',
      entry: row.entry || '',
      source: row.source || 'chat_tag',
      createdAt: Number(row.created_at) || 0,
    };
  }

  function getRoleBond({ roleName = '', peerKey, scope, userId, ownerInterop = null } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    if (!pk) return null;
    const row = db.prepareCached(`
      SELECT * FROM role_persona_bonds WHERE role_name = ? AND peer_key = ?
    `).get(rn, pk);
    return formatBondRow(row);
  }

  // 管理端可省略对象列出所有档案；会话一旦传入，就必须同时锁定角色和对象。
  // 无效筛选条件不能退化成无条件查询。
  function roleFilter({ roleName, peerKey, scope, userId, ownerInterop }) {
    const session = scope !== undefined || userId !== undefined;
    const rn = session ? resolveEffectiveRoleName(roleName, scope) : cleanRoleKey(roleName);
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    if ((session || roleName) && !rn) return null;
    if ((session || peerKey !== undefined) && !pk) return null;
    const parts = [], args = [];
    if (rn) { parts.push('role_name = ?'); args.push(rn); }
    if (pk) { parts.push('peer_key = ?'); args.push(pk); }
    return { clause: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', args };
  }

  function listRoleBonds(options = {}) {
    if (isClosed()) return [];
    const filter = roleFilter(options);
    if (!filter) return [];
    const lim = Math.min(100, Math.max(1, Number(options.limit) || 30));
    const rows = db.prepareCached(`
      SELECT * FROM role_persona_bonds${filter.clause} ORDER BY updated_at DESC LIMIT ?
    `).all(...filter.args, lim);
    return rows.map(formatBondRow).filter(Boolean);
  }

  function upsertRoleBond({
    roleName = '',
    peerKey,
    scope,
    userId,
    ownerInterop = null,
    peerName = undefined,
    impression = undefined,
    sharedNickname = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    if (!pk) return null;
    const ts = Number(nowMs) || Date.now();
    const prev = db.prepareCached(`
      SELECT * FROM role_persona_bonds WHERE role_name = ? AND peer_key = ?
    `).get(rn, pk);

    const nextPeerName = peerName !== undefined
      ? sanitizeDisplayName(peerName, 32)
      : (prev?.peer_name || (pk === 'owner' ? '主人' : ''));
    const cleanImp = impression !== undefined
      ? String(impression ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
      : (prev?.impression || '');
    if (cleanImp && SENSITIVE_RE.test(cleanImp)) {
      throw new Error('羁绊印象包含疑似敏感路径或凭据片段，已拒绝写入');
    }
    const cleanNick = sharedNickname !== undefined
      ? sanitizeDisplayName(sharedNickname, 32)
      : (prev?.shared_nickname || '');

    db.prepareCached(`
      INSERT INTO role_persona_bonds (
        role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(role_name, peer_key) DO UPDATE SET
        peer_name = excluded.peer_name,
        impression = excluded.impression,
        shared_nickname = excluded.shared_nickname,
        updated_at = excluded.updated_at
    `).run(
      rn,
      pk,
      nextPeerName,
      cleanImp,
      cleanNick,
      Number(prev?.turn_count) || 0,
      Number(prev?.last_diary_turn) || 0,
      ts,
    );

    return getRoleBond({ roleName: rn, peerKey: pk });
  }

  function noteRoleBondTurn({
    roleName = '',
    peerKey,
    scope,
    userId,
    ownerInterop = null,
    peerName = '',
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    if (!pk) return null;
    const ts = Number(nowMs) || Date.now();
    const cleanPeer = sanitizeDisplayName(peerName, 32) || (pk === 'owner' ? '主人' : '');

    db.prepareCached(`
      INSERT INTO role_persona_bonds (
        role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
      ) VALUES (?, ?, ?, '', '', 1, 0, ?)
      ON CONFLICT(role_name, peer_key) DO UPDATE SET
        turn_count = role_persona_bonds.turn_count + 1,
        peer_name = CASE WHEN excluded.peer_name <> '' THEN excluded.peer_name ELSE role_persona_bonds.peer_name END,
        updated_at = excluded.updated_at
    `).run(rn, pk, cleanPeer, ts);

    return getRoleBond({ roleName: rn, peerKey: pk });
  }

  function addRoleDiaryEntry({
    roleName = '',
    peerKey,
    scope,
    userId,
    ownerInterop = null,
    peerName = '',
    mood = '',
    entry = '',
    source = 'chat_tag',
    resetTurnCounter = true,
    maxEntriesPerPair = 40,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return null;
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return null;
    const pk = resolveRoleBondPeerKey({ peerKey, scope, userId, ownerInterop });
    if (!pk) return null;
    const cleanEntry = String(entry ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
    if (!cleanEntry) return null;
    if (SENSITIVE_RE.test(cleanEntry)) {
      throw new Error('手账内容包含疑似敏感路径或凭据片段，已拒绝写入');
    }
    const ts = Number(nowMs) || Date.now();
    const cleanPeer = sanitizeDisplayName(peerName, 32) || (pk === 'owner' ? '主人' : '');
    const cleanMood = String(mood ?? '').trim().slice(0, 24);
    const cleanSource = String(source || 'chat_tag').trim().slice(0, 24);

    // 若与最近一条完全一致，跳过重复落库但刷新 last_diary_turn
    const latest = db.prepareCached(`
      SELECT * FROM role_persona_diaries
      WHERE role_name = ? AND peer_key = ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(rn, pk);

    let insertedId = latest?.id ? Number(latest.id) : 0;
    if (!latest || latest.entry !== cleanEntry) {
      const ins = db.prepareCached(`
        INSERT INTO role_persona_diaries (role_name, peer_key, peer_name, mood, entry, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(rn, pk, cleanPeer, cleanMood, cleanEntry, cleanSource, ts);
      insertedId = Number(ins.lastInsertRowid);

      const cap = Math.max(5, Math.min(200, Number(maxEntriesPerPair) || 40));
      db.prepareCached(`
        DELETE FROM role_persona_diaries
        WHERE role_name = ? AND peer_key = ?
          AND id NOT IN (
            SELECT id FROM role_persona_diaries
            WHERE role_name = ? AND peer_key = ?
            ORDER BY created_at DESC, id DESC LIMIT ?
          )
      `).run(rn, pk, rn, pk, cap);
    }

    if (resetTurnCounter) {
      db.prepareCached(`
        INSERT INTO role_persona_bonds (
          role_name, peer_key, peer_name, impression, shared_nickname, turn_count, last_diary_turn, updated_at
        ) VALUES (?, ?, ?, '', '', 0, 0, ?)
        ON CONFLICT(role_name, peer_key) DO UPDATE SET
          last_diary_turn = role_persona_bonds.turn_count,
          peer_name = CASE WHEN excluded.peer_name <> '' THEN excluded.peer_name ELSE role_persona_bonds.peer_name END,
          updated_at = excluded.updated_at
      `).run(rn, pk, cleanPeer, ts);
    }

    const saved = db.prepareCached(`SELECT * FROM role_persona_diaries WHERE id = ?`).get(insertedId);
    return formatDiaryRow(saved);
  }

  function listRoleDiaries(options = {}) {
    if (isClosed()) return [];
    const filter = roleFilter(options);
    if (!filter) return [];
    const lim = Math.min(100, Math.max(1, Number(options.limit) || 20));
    const rows = db.prepareCached(`
      SELECT * FROM role_persona_diaries${filter.clause} ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...filter.args, lim);
    return rows.map(formatDiaryRow).filter(Boolean);
  }

  function deleteRoleDiaryEntry(id, options = {}) {
    if (isClosed()) return { deleted: false };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { deleted: false };
    const rn = resolveEffectiveRoleName(options.roleName, options.scope);
    const pk = resolveRoleBondPeerKey(options);
    if (!rn || !pk) return { deleted: false };
    const res = db.prepareCached(`
      DELETE FROM role_persona_diaries WHERE id = ? AND role_name = ? AND peer_key = ?
    `).run(numId, rn, pk);
    return { deleted: Number(res.changes) > 0 };
  }

  function applyRoleBondTagsForSession(scope, rawTextOrTags, {
    roleName = '',
    peerKey,
    userId = '',
    peerName = '',
    ownerInterop = null,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return { applied: 0 };
    const tags = Array.isArray(rawTextOrTags) ? rawTextOrTags : extractRoleBondDiaryTags(rawTextOrTags);
    if (!tags.length) return { applied: 0 };
    const rn = resolveEffectiveRoleName(roleName, scope);
    const pk = resolveRoleBondPeerKey({ scope, userId, peerKey, ownerInterop });
    if (!rn || !pk) return { applied: 0 };

    let applied = 0;
    const target = { roleName: rn, peerKey: pk, peerName: peerName || undefined, nowMs };
    for (const tag of tags) {
      if (!tag || !tag.text) continue;
      try {
        let saved;
        if (tag.kind === 'impression') {
          saved = upsertRoleBond({ ...target, impression: tag.text });
        } else if (tag.kind === 'nickname') {
          saved = upsertRoleBond({ ...target, sharedNickname: tag.text });
        } else {
          saved = addRoleDiaryEntry({ ...target, entry: tag.text, source: 'chat_tag' });
        }
        if (saved) applied += 1;
      } catch {}
    }
    return { applied, roleName: rn };
  }

  function buildRoleBondPromptLines({
    roleName = '',
    peerKey,
    scope = '',
    userId = '',
    ownerInterop = null,
    diaryReminderEveryTurns = 10,
    diaryLimit = 2,
    query = '',
    onlyRelevant = false,
    thinShell = false,
  } = {}) {
    if (isClosed()) return [];
    const rn = resolveEffectiveRoleName(roleName, scope);
    if (!rn) return [];
    const pk = resolveRoleBondPeerKey({ scope, userId, peerKey, ownerInterop });
    if (!pk) return [];
    const bond = getRoleBond({ roleName: rn, peerKey: pk });
    const maxDiaries = Math.max(1, Math.min(6, Math.trunc(Number(diaryLimit) || 2)));
    const fetchLimit = onlyRelevant ? Math.max(4, maxDiaries * 2) : maxDiaries;
    let diaries = listRoleDiaries({ roleName: rn, peerKey: pk, limit: fetchLimit });
    if (onlyRelevant && diaries.length > 0) {
      const q = String(query || '').trim().toLowerCase();
      const qBigrams = new Set((q.match(/[\u4e00-\u9fff]{2}/g) || []).concat(q.match(/[a-z0-9_]{2,}/g) || []));
      diaries = qBigrams.size > 0
        ? diaries.filter((d) => {
            const txt = String(d?.entry || '').toLowerCase();
            for (const tok of qBigrams) {
              if (txt.includes(tok)) return true;
            }
            return false;
          }).slice(0, maxDiaries)
        : [];
    } else {
      diaries = diaries.slice(0, maxDiaries);
    }

    const out = [];
    if (bond?.sharedNickname || bond?.impression) {
      const nickPart = bond.sharedNickname ? `专属称呼「${bond.sharedNickname}」` : '';
      const showImpression = Boolean(bond.impression) && (!onlyRelevant || !bond.sharedNickname || diaries.length > 0 || /印象|怎么看|评价|我们|关系/.test(String(query || '')));
      const impPart = showImpression ? bond.impression.slice(0, 130) : '';
      if (nickPart || impPart) {
        out.push(`- [我(${rn})眼中的Ta] ${[nickPart, impPart].filter(Boolean).join(' · ')}`);
      }
    }
    if (diaries.length > 0) {
      const snippets = diaries.map((d) => d.entry.slice(0, 90)).join(' / ');
      out.push(`- [我(${rn})的专属手账] ${snippets}`);
    }

    const every = Math.max(4, Number(diaryReminderEveryTurns) || 10);
    const turnsSinceDiary = bond ? Math.max(0, bond.turnCount - bond.lastDiaryTurn) : 0;
    if (turnsSinceDiary >= every) {
      if (pk.startsWith('group:')) {
        out.push(`- [手账小提醒] 已与本群当前发言人新聊 ${turnsSinceDiary} 轮，若恰好回复且有值得记下的本群互动，可在末尾附 [手账: 一句话日记]，无需专门发言。`);
      } else {
        out.push(thinShell
          ? `- [手账小提醒] 已新聊 ${turnsSinceDiary} 轮，若有值得记下的默契可在末尾附 [手账: 一句话日记]`
          : `- [手账小提醒] 你以「${rn}」身份已与对方新聊了 ${turnsSinceDiary} 轮；若本轮有值得记下的小默契，可在回复最末尾附隐藏标签 [手账: 第一人称一句话日记] 或 [羁绊印象: 我眼中的Ta]（发送前自动剥离存入长期记忆）`);
      }
    }
    return out;
  }

  return {
    resolveRoleBondPeerKey,
    getRoleBond,
    listRoleBonds,
    upsertRoleBond,
    noteRoleBondTurn,
    addRoleDiaryEntry,
    listRoleDiaries,
    deleteRoleDiaryEntry,
    applyRoleBondTagsForSession,
    buildRoleBondPromptLines,
  };
}
