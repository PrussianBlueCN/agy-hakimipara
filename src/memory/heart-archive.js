// 仅由成长服务在确认主人私聊或有效群号后调用。旧 JSON 永远只读。
// 离线复核可直接传 node:sqlite 的 DatabaseSync，不依赖机器人或外部服务。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, types } from 'node:util';

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const digest = key => createHash('sha256').update(key).digest('hex');
const invalid = message => Object.assign(new Error(message), { code: 'HEART_ARCHIVE_INVALID' });
const conflict = message => Object.assign(new Error(message), { code: 'HEART_ARCHIVE_CONFLICT' });

function identity(scope) {
  const match = typeof scope === 'string' && /^(?:(qq|wechat):)?(private:\d{5,24}|group:[1-9]\d{0,23})$/.exec(scope);
  if (!match) throw invalid('人格档案会话编号无效。');
  const key = match[1] === 'wechat' ? scope : 'qq:' + match[2];
  return { key, aliases: match[1] === 'wechat' ? [scope] : [key, match[2]], privateChat: match[2].startsWith('private:') };
}

function validateSession(s, aliases) {
  // 与旧内置和 MOD 的最小字段一致，保留旧版尚未引入时间戳的心愿及未知扩展。
  if (!record(s) || typeof s.enabled !== 'boolean' || typeof s.day !== 'string'
    || !(s.hybrid === true || record(s.mood))
    || ![s.today, s.wishes, s.blocked, s.diary, s.events].every(Array.isArray)
    || ![s.topics, s.habits].every(t => record(t) && Object.values(t).every(Array.isArray))) {
    throw invalid('旧心智档案内容异常，已保留原件并停止自动升级。');
  }
  for (const field of ['scope', 'sessionKey']) {
    if (Object.hasOwn(s, field) && !aliases.includes(s[field])) throw conflict('旧心智档案会话不匹配。');
  }
}

function safeSettings(config = {}, archived = false) {
  const out = {};
  // 4.9.10 的总开关仅作为迁移时的条件。明确恢复后不能再用旧文件覆盖单档设置。
  if (archived && Object.hasOwn(config, 'enabled')) {
    if (typeof config.enabled !== 'boolean') throw invalid('旧心智总开关格式异常，已保留原件。');
    out.enabled = config.enabled;
  }
  for (const key of ['hints', 'dreams', 'dndEnabled', 'proactiveMuted']) {
    if (typeof config[key] === 'boolean') out[key] = config[key];
  }
  for (const key of ['dndStartHour', 'dndEndHour']) {
    if (Number.isInteger(config[key]) && config[key] >= 0 && config[key] <= 23) out[key] = config[key];
  }
  const max = config.maxProactivePerDay;
  if (Number.isInteger(max) && max >= 1 && max <= 5) out.maxProactivePerDay = max;
  if (Object.hasOwn(config, 'share')) out.share = false;
  return out;
}

function parseObject(raw) {
  try {
    const value = JSON.parse(raw);
    if (record(value)) return value;
  } catch { /* 不把解析器给出的私聊原文发进日志 */ }
  throw invalid('人格档案无法解析，请离线检查原件。');
}

export function createHeartArchive({ db, stateDir = '', log = () => {} }) {
  const prepare = sql => db.prepareCached ? db.prepareCached(sql) : db.prepare(sql);
  const root = stateDir ? path.resolve(stateDir) : '';
  const modRoots = root ? [root] : [];
  if (root && path.basename(root) === 'state') modRoots.push(path.dirname(root));
  const previews = new Map();
  let settings;
  let reportedConfigError = false;

  function checkUniqueKeys(raw) {
    // JSON.parse 会悄悄保留重名键的最后一个值，迁移不能依赖这个行为。
    let duplicate;
    try {
      duplicate = prepare(`SELECT 1 FROM json_tree(?) WHERE typeof(key)='text'
        GROUP BY parent, key HAVING count(*) > 1 LIMIT 1`).get(raw);
    } catch {
      throw invalid('人格档案结构无法安全核对，已保留原件。');
    }
    if (duplicate) throw conflict('人格档案存在重复字段，请先离线核对。');
  }

  function loadFile(base, ...parts) {
    let file = base;
    let raw;
    try {
      // 只检查数据根下已知的安装目录，不遍历其他插件、历史备份或链接。
      for (const part of parts) {
        file = path.join(file, part);
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() || !(part === parts.at(-1) ? stat.isFile() : stat.isDirectory())) {
          throw invalid('旧心智档案路径异常。');
        }
      }
      raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw invalid('旧心智档案读取失败，请检查文件和目录。');
    }
    const contents = parseObject(raw);
    checkUniqueKeys(raw);
    return contents;
  }

  function builtin() {
    const data = root && loadFile(root, 'hakimi-heart.json');
    if (!data) return { sessions: {} };
    if (!record(data.sessions) || (data.config !== undefined && !record(data.config))) {
      throw invalid('旧内置心智档案结构异常，已保留原件。');
    }
    return data;
  }

  function getLegacyConfig() {
    // 旧配置仅作为本次启动的默认值。只保留白名单字段，不缓存旧会话或反复遍历整份存档。
    if (settings) return { ...settings };
    try {
      settings = safeSettings(builtin().config);
      reportedConfigError = false;
      return { ...settings };
    } catch {
      if (!reportedConfigError) log('[hakimi-heart] 旧设置读取失败，未自动启用功能。');
      reportedConfigError = true;
      return {};
    }
  }

  function fromFiles(id) {
    if (!id.privateChat) return null;
    const { sessions, config } = builtin();
    let session = null;
    function consider(entries) {
      if (!entries) return;
      if (!Object.keys(entries).every(k => /^[a-f0-9]{24}$/.test(k))) throw invalid('旧心智档案索引异常。');
      for (const alias of id.aliases) {
        const hash = digest(alias).slice(0, 24);
        if (!Object.hasOwn(entries, hash)) continue;
        const candidate = entries[hash];
        validateSession(candidate, id.aliases);
        if (session && !isDeepStrictEqual(session, candidate)) {
          throw conflict('同一私聊存在多份不同的旧心智档案，已停止自动升级。');
        }
        session = candidate;
      }
    }
    consider(sessions);
    for (const base of modRoots) {
      for (const dir of ['extensions', 'mods']) {
        consider(loadFile(base, dir, 'hakimi-heart', '.hakimi-cache', 'heart-v1.json'));
      }
    }
    // 可能只有 4.9.5 成长行和一个在创建心智会话之前就关掉的总开关。
    // 只为已有私聊留存此条件，不因配置文件单独创建一份新档案。
    const settings = safeSettings(config, true);
    if (!session && (settings.enabled !== false || current(id, id.key).state === null)) return null;
    return { session, config: settings };
  }

  // revision=0 是首次升级的原件和永久去重标记。仅显式离线恢复可设置待接入的历史版本。
  function ensureTable() {
    db.exec(`CREATE TABLE IF NOT EXISTS heart_upgrade_archive (
      identity TEXT NOT NULL, revision INTEGER NOT NULL, scope TEXT NOT NULL,
      original TEXT, legacy TEXT, created_at INTEGER NOT NULL, pending INTEGER,
      purged INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(identity, revision)
    )`);
  }

  function hasTable() {
    return !!prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='heart_upgrade_archive'").get();
  }

  function snapshot(id, revision, markerOnly = false) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw invalid('备份版本无效。');
    if (!hasTable()) return null;
    // 正常读写只需要去重标记，避免每条消息都取出完整旧档。
    const query = markerOnly
      ? 'SELECT scope,pending FROM heart_upgrade_archive WHERE identity=? AND revision=?'
      : 'SELECT * FROM heart_upgrade_archive WHERE identity=? AND revision=?';
    const row = prepare(query).get(id.key, revision);
    if (row && !id.aliases.includes(row.scope)) throw conflict('备份会话不匹配，已停止操作。');
    return row || null;
  }

  function legacyOf(id, row) {
    if (row.legacy === null) return null;
    const legacy = parseObject(row.legacy);
    if (!id.privateChat || !record(legacy.config)) throw invalid('心智备份格式异常。');
    const config = safeSettings(legacy.config, true);
    const settingsOnly = legacy.session === null && config.enabled === false && row.original !== null;
    if (!settingsOnly) validateSession(legacy.session, id.aliases);
    return { session: legacy.session, config };
  }

  function readLegacy(scope) {
    const id = identity(scope);
    if (!id.privateChat) return null;
    const initial = snapshot(id, 0, true);
    if (initial) {
      if (initial.pending === null) return null;
      const selected = snapshot(id, initial.pending);
      if (!selected?.legacy) throw invalid('待恢复的心智备份缺失。');
      return legacyOf(id, selected);
    }
    const legacy = fromFiles(id);
    previews.set(id.key, digest(JSON.stringify(legacy)));
    return legacy;
  }

  function current(id, scope) {
    const rows = prepare('SELECT scope, state FROM personality_growth WHERE scope IN (?,?)')
      .all(id.aliases[0], id.aliases.at(-1));
    if (rows.length > 1) throw conflict('同一会话的 QQ 旧键和显式键均有成长记录，已停止自动覆盖。');
    return rows[0] || { scope, state: null };
  }

  function saveSnapshot(id, revision, row, legacy) {
    prepare(`INSERT INTO heart_upgrade_archive(identity,revision,scope,original,legacy,created_at)
      VALUES(?,?,?,?,?,?)`).run(id.key, revision, row.scope, row.state, legacy, Date.now());
  }

  // 调用方必须使用同一数据库的同步事务，一般直接用 withWrite。
  function beforeWrite(scope) {
    const id = identity(scope);
    const row = current(id, scope);
    if (row.scope !== scope) throw conflict('请使用已有成长档案的会话键写入。');
    if (row.state !== null) parseObject(row.state);
    const initial = snapshot(id, 0, true);
    if (initial) {
      if (initial.pending !== null) {
        prepare('UPDATE heart_upgrade_archive SET pending=NULL WHERE identity=? AND revision=0').run(id.key);
      }
      return;
    }
    if (row.state !== null) checkUniqueKeys(row.state);
    const legacy = fromFiles(id);
    const raw = JSON.stringify(legacy);
    if (previews.has(id.key) && previews.get(id.key) !== digest(raw)) throw conflict('旧心智档案刚刚发生变化，请重新读取。');
    ensureTable();
    saveSnapshot(id, 0, row, legacy ? raw : null);
  }

  function atomic(fn) {
    db.exec('SAVEPOINT heart_archive_write');
    try {
      const result = fn();
      if (result && typeof result.then === 'function') throw invalid('人格档案事务必须同步执行。');
      db.exec('RELEASE heart_archive_write');
      return result;
    } catch (err) {
      db.exec('ROLLBACK TO heart_archive_write; RELEASE heart_archive_write');
      throw err;
    }
  }

  function withWrite(scope, callback) {
    if (typeof callback !== 'function' || types.isAsyncFunction(callback)) throw invalid('人格档案事务必须使用同步回调。');
    return atomic(() => {
      beforeWrite(scope);
      return callback();
    });
  }

  // 仅供显式级联删除画像的事务调用，当前成长行由该事务删除。保留去重标记，绝不重读旧文件。
  function purge(scope) {
    const id = identity(scope);
    return atomic(() => {
      ensureTable();
      prepare('DELETE FROM heart_upgrade_archive WHERE identity=?').run(id.key);
      prepare(`INSERT INTO heart_upgrade_archive(identity,revision,scope,created_at,purged)
        VALUES(?,0,?,?,1)`).run(id.key, id.key, Date.now());
      previews.delete(id.key);
    });
  }

  function inspect(scope, revision = 0) {
    const id = identity(scope);
    const row = snapshot(id, revision);
    if (!row || row.purged) return null;
    const live = current(id, scope);
    const latest = prepare('SELECT MAX(revision) AS rev FROM heart_upgrade_archive WHERE identity=?').get(id.key);
    return {
      scope: row.scope, original: row.original, legacy: legacyOf(id, row), createdAt: row.created_at,
      current: live.state, currentScope: live.scope, revision, latestRevision: latest.rev,
    };
  }

  // 仅作本机离线运维接口。先 inspect 并核对差异，再显式传入预期现状（含空行 null）。
  function restore(scope, { expectedCurrent, revision = 0, expectedRevision } = {}) {
    return atomic(() => {
      const id = identity(scope);
      const target = inspect(scope, revision);
      if (!target) throw invalid('未找到该会话的指定备份。');
      if (target.current !== expectedCurrent || (expectedRevision !== undefined && target.latestRevision !== expectedRevision)) {
        throw conflict('成长档案已变化或未核对当前值，请先重新检查。');
      }
      if (target.original !== null) parseObject(target.original);
      const pending = snapshot(id, 0, true).pending;
      const previous = pending === null ? null : snapshot(id, pending)?.legacy;
      if (pending !== null && !previous) throw invalid('待恢复的心智备份缺失。');
      const savedRevision = target.latestRevision + 1;
      saveSnapshot(id, savedRevision, { scope: target.currentScope, state: target.current }, previous);
      if (target.current !== null) prepare('DELETE FROM personality_growth WHERE scope=?').run(target.currentScope);
      if (target.original !== null) {
        prepare('INSERT INTO personality_growth(scope,state) VALUES(?,?)').run(target.scope, target.original);
      }
      prepare('UPDATE heart_upgrade_archive SET pending=? WHERE identity=? AND revision=0')
        .run(target.legacy ? revision : null, id.key);
      return { savedRevision, restoredRevision: revision };
    });
  }

  return { readLegacy, getLegacyConfig, beforeWrite, withWrite, inspect, restore, purge };
}
