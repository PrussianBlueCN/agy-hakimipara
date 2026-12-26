import { parsePlatformKey } from '../platform-key.js';

const TTL_MS = 60_000;
const RETRY_MS = 30_000;
const MAX_GROUPS = 64;
const MAX_REFRESHES = 2;

function qqGroup(key) {
  const parsed = parsePlatformKey(key);
  return parsed?.platform === 'qq' && parsed.kind === 'group' ? parsed : undefined;
}

function rosterIds(list, groupId, selfId) {
  if ((list?.status != null && list.status !== 'ok') || Number(list?.retcode ?? 0) !== 0
    || list?.complete === false || list?.has_more || (list?.group_id != null && String(list.group_id) !== groupId)) return;
  const rows = Array.isArray(list) ? list : list?.data;
  if (!Array.isArray(rows) || !rows.length) return;
  const ids = new Set();
  for (const row of rows) {
    if (row?.group_id != null && String(row.group_id) !== groupId) return;
    if (typeof row?.user_id !== 'number' && typeof row?.user_id !== 'string') return;
    const id = String(row.user_id);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return;
    ids.add(id);
  }
  return ids.has(selfId) ? ids : undefined;
}

// 只跟踪本进程 OneBot 回执。名片、历史发言和外部参数都不作为成员依据。
export function createQzoneGroupMembers({ getBotForKey, getSelfUserId, loadMembers }) {
  const records = new Map();
  let refreshing = 0;

  function invalidateQQGroupMembers(groupId) {
    if (groupId == null) return records.clear();
    const group = qqGroup(groupId) || qqGroup(`qq:group:${groupId}`);
    if (group) records.delete(group.key);
  }

  function recordFor(group, bot, create) {
    const { key, id } = group;
    const selfId = String(getSelfUserId?.() ?? '');
    const peer = bot?.getActivePeerIdentity?.();
    if (!bot || bot.isConnected === false || !/^[1-9]\d*$/.test(selfId)
      || (bot.getActivePeerIdentity && (!peer?.peerId || String(peer.selfId) !== selfId))) {
      records.delete(key);
      return;
    }
    const prev = records.get(key);
    if (prev && prev.bot === bot && prev.selfId === selfId && prev.peerId === peer?.peerId
      && prev.epoch === bot._connectionEpoch && prev.httpEpoch === bot._httpEpoch) return prev;
    records.delete(key);
    if (!create) return;
    // 此闭包同时作为请求去重键。退群、换号或连接切换后，新一轮不能加入旧请求。
    const entry = { bot, selfId, peerId: peer?.peerId, epoch: bot._connectionEpoch, httpEpoch: bot._httpEpoch, retryAt: 0 };
    entry.capture = (result) => {
      try {
        if (records.get(key) !== entry || recordFor(group, getBotForKey(key), false) !== entry) return;
        entry.ids = rosterIds(result, id, selfId);
        entry.ts = Date.now();
      } catch {
        records.delete(key);
      }
    };
    if (records.size >= MAX_GROUPS) records.delete(records.keys().next().value);
    records.set(key, entry);
    return entry;
  }

  function captureQQGroupList(key, bot) {
    const group = qqGroup(key);
    if (!group) return;
    try { return recordFor(group, bot, true)?.capture; }
    catch { records.delete(group.key); }
  }

  async function refreshList(group, entry) {
    refreshing++;
    entry.pending = true;
    entry.retryAt = Date.now() + RETRY_MS;
    try {
      await loadMembers(group.key, group.id, { noCache: true, timeoutMs: 2000 });
    } catch {
      // 失败时本轮不使用见闻，后续有需要时再试。
    } finally {
      entry.pending = false;
      refreshing--;
    }
  }

  function getQQGroupMemberIds(key, { refresh = false } = {}) {
    const group = qqGroup(key);
    if (!group) return;
    try {
      const entry = recordFor(group, getBotForKey(group.key), refresh);
      if (!entry) return;
      const age = Date.now() - entry.ts;
      if (entry.ids && age >= 0 && age < TTL_MS) return new Set(entry.ids);
      if (refresh && !entry.pending && refreshing < MAX_REFRESHES && Date.now() >= entry.retryAt) {
        void refreshList(group, entry);
      }
    } catch {
      records.delete(group.key);
    }
  }

  return { getQQGroupMemberIds, invalidateQQGroupMembers, captureQQGroupList };
}
