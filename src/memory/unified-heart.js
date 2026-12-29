import { createHash } from 'node:crypto';
import { createGrowthStore, canonicalScope } from './growth-store.js';
import { createHeartArchive } from './heart-archive.js';
import { createWishDrafts, discardWishClues } from './heart-wish-drafts.js';
import { createGroupIceStore } from './group-ice-store.js';
import { pickHeartShare, confirmHeartShare, canFinishShare } from './heart-sharing.js';
import { createPersonalityGrowth, groupScope } from './personality-growth.js';
import { normalizeBuiltinHeartConfig } from './hakimi-heart-core.js';
import { heartAfterReply, heartCommand, heartView, heartWake, observeHeart, syncHeart } from './heart-persona.js';

const settingsKey = 'unified-heart-config-v1';
const profileId = scope => createHash('sha256').update(canonicalScope(scope)).digest('hex').slice(0, 24);
const privateActions = new Set(['状态', '日记', '梦境', '心愿', '成长', '完成', '放下', '平复']);
const unavailable = '这份成长档案暂时无法安全读取或写入，已保留原档。请检查备份或同名档案。';
const noAccess = '仅支持当前主人私聊或已授权群聊。';

function dnd(item, current, update) {
  const range = /^(\d{1,2})[-–到至~:](\d{1,2})$/.exec(item);
  let cfg = current;
  if (item === '开' || item === '关') cfg = update({ dndEnabled: item === '开' });
  else if (range && +range[1] < 24 && +range[2] < 24) {
    cfg = update({ dndEnabled: true, dndStartHour: +range[1], dndEndHour: +range[2] });
  } else if (item) return '用法 /心 免打扰 23-7、开、关';
  return cfg.dndEnabled ? '深夜免打扰已开启（' + cfg.dndStartHour + ':00 - ' + cfg.dndEndHour + ':00）。'
    : '深夜免打扰已关闭。';
}

// This is the only production writer. The old standalone JSON engine is
// never instantiated. Reads project legacy data without implicitly opting in.
export function createUnifiedHeart(options) {
  const { db, isClosed, resolveOwnerQq, resolveOwnerWechatId, writeAudit, log } = options;
  const archive = createHeartArchive(options);
  const owners = () => ['qq:private:' + resolveOwnerQq(), 'wechat:private:' + resolveOwnerWechatId()]
    .filter(k => /^(?:qq|wechat):private:[1-9]\d{4,23}$/.test(k));
  const mine = scope => typeof scope === 'string' && owners().includes(canonicalScope(scope));
  const ice = createGroupIceStore({ db, isClosed });
  const store = createGrowthStore(db, { archive, owners, ice });
  const drafts = createWishDrafts({ ...options, store, config });
  const shareConfig = (scope, s) => ({ ...config(s), dynamicWishes: drafts.dynamic(scope) });
  const knownErrors = new Set();
  function report(error) {
    const kind = error?.code === 'HEART_ARCHIVE_CONFLICT' ? '同名或版本冲突' : '无法安全读取或写入';
    if (knownErrors.has(kind)) return;
    knownErrors.add(kind);
    log('[memory] 成长档案' + kind + '，保留原始记录，普通记忆继续工作。');
  }
  function safe(fn, fallback) {
    return (...args) => {
      if (!isClosed()) {
        try { return fn(...args); } catch (error) { report(error); }
      }
      return typeof fallback === 'function' ? fallback() : fallback;
    };
  }
  // The owner contact timer is independent. A shared QQ/WeChat schedule must
  // never grant permission to share a wish from the other private profile.
  const issued = new WeakMap();
  let revision = 0;
  function config(s) {
    const row = db.prepareCached('SELECT meta_value FROM memory_kv_meta WHERE meta_key=?').get(settingsKey);
    const input = row ? JSON.parse(row.meta_value) : archive.getLegacyConfig();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('心智设置无效');
    return { ...normalizeBuiltinHeartConfig(input), share: s?.heart?.shareOptIn === true };
  }
  function updateConfig(patch = {}, { id } = {}) {
    if (isClosed()) throw new Error('记忆库已关闭');
    const scope = id && owners().find(k => profileId(k) === id);
    if (id && !scope) throw new Error('找不到主人私聊档案');
    const s = scope ? store.read(scope) : null;
    const cfg = normalizeBuiltinHeartConfig({ ...patch, share: false }, config());
    if (typeof patch.share === 'boolean' && s?.heart && (s.enabled || !patch.share)
      && !!s.heart.shareOptIn !== patch.share) {
      s.heart.shareOptIn = patch.share;
      store.save(scope, s);
    }
    if (Object.keys(patch).some(k => k !== 'share')) {
      db.prepareCached('INSERT INTO memory_kv_meta(meta_key,meta_value,updated_at) VALUES(?,?,?) '
        + 'ON CONFLICT(meta_key) DO UPDATE SET meta_value=excluded.meta_value, updated_at=excluded.updated_at')
        .run(settingsKey, JSON.stringify(cfg), Date.now());
      if (cfg.enabled === false) {
        drafts.cancel();
        for (const key of owners().filter(drafts.dynamic)) {
          const profile = store.read(key);
          if (!profile?.heart?.wishDraft?.refs?.length) continue;
          discardWishClues(profile);
          store.save(key, profile);
        }
      }
    }
    revision++;
    return { ...cfg, share: s?.heart?.shareOptIn === true };
  }

  function offerShare(scope, now = Date.now()) {
    if (!mine(scope)) return null;
    const s = store.read(scope, now);
    if (!s?.enabled || s.heart?.shareOptIn !== true) return null;
    const card = pickHeartShare(s, shareConfig(scope, s), now);
    if (!card) return null;
    issued.set(card, { scope, revision, at: now });
    return Object.freeze(card);
  }
  function validateShare(scope, card, now = Date.now()) {
    const ticket = issued.get(card);
    if (!ticket || ticket.delivered || ticket.scope !== scope || ticket.revision !== revision || !mine(scope)
      || now < ticket.at || now - ticket.at >= 600_000) return false;
    const s = store.read(scope, now);
    if (!s?.enabled || s.heart?.shareOptIn !== true) return false;
    const current = pickHeartShare(s, shareConfig(scope, s), now);
    return !!current && ['source', 'id', 'topic', 'text'].every(k => current[k] === card[k]);
  }
  function acknowledgeShare(scope, card, messages, now = Date.now()) {
    if (!validateShare(scope, card, now)) return false;
    const s = store.read(scope, now);
    if (!confirmHeartShare(s, card, messages, now)) return false;
    store.save(scope, s);
    issued.get(card).delivered = true;
    return true;
  }
  function canContinueShare(scope, card, now = Date.now()) {
    const ticket = issued.get(card);
    if (!ticket?.delivered || ticket.scope !== scope || ticket.revision !== revision || !mine(scope)
      || now < ticket.at || now - ticket.at >= 600_000) return false;
    const s = store.read(scope, now);
    return s?.enabled === true && canFinishShare(s, shareConfig(scope, s), card, now);
  }
  const base = createPersonalityGrowth({
    ...options, store,
    heart: {
      beforeInput: drafts.beforeInput,
      observe(s, text, t, scope, event) {
        observeHeart(s, text, t, shareConfig(scope, s));
        try { drafts.observe(s, scope, text, t, event); }
        catch { log?.('[memory] 已跳过心愿线索，保留正常成长。'); }
      },
      sync(s, action, item, t) {
        if (['暂停', '断开', '撤销', '停用', '恢复'].includes(action)) discardWishClues(s);
        return syncHeart(s, action, item, t);
      },
      report,
    },
  });

  function command(scope, action = '', item = '', t = Date.now()) {
    if (typeof scope !== 'string') return noAccess;
    if (groupScope(scope)) return base.command(scope, action, item, t);
    if (!mine(scope)) return noAccess;
    if (action === '免打扰') return dnd(item, config(), updateConfig);
    if (action === '开启主动' || action === '关闭主动') {
      const enable = action === '开启主动';
      if (enable && !store.read(scope, t)?.enabled) return '本私聊成长尚未启用，请先发送 /心 开启。';
      const cfg = updateConfig({ share: enable }, { id: profileId(scope) });
      if (!enable) return '已关闭本私聊的主动分享，原有主动联系设置保持不变。';
      if (!cfg.share) return '主动分享尚未启用，请先开启本私聊成长。';
      return '已允许本私聊分享灵感和心愿，仅在主人主动搭话开启后生效，24 小时内最多一次。'
        + (cfg.proactiveMuted || !cfg.hints ? '当前全局静音或相处提示已关闭，请在控制台检查。' : '');
    }
    if (['暂停', '断开', '清空', '撤销', '停用', '完成', '放下'].includes(action)) {
      revision++;
      drafts.cancel(scope);
    }
    if (!action) action = '状态';
    if (!privateActions.has(action)) return base.command(scope, action, item, t);
    const s = store.read(scope, t);
    if (!s) return '尚未开启。发送 /心 开启 可在本私聊积累成长。';
    const message = heartCommand(s, action, item, t, config());
    if (!message) return '没有找到对应的心愿。';
    if (action === '平复' || (['完成', '放下'].includes(action) && message.startsWith('已' + action))) {
      if (action !== '平复') discardWishClues(s);
      store.save(scope, s);
      writeAudit('growth_change', 'growth', scope, '', action, t);
    }
    return message;
  }

  function onBeforeWake(ctx = {}) {
    const { sessionKey: scope, nowMs: now = Date.now() } = ctx;
    const off = { active: false, extraPrompt: '' };
    if (ctx.isOwnerSession !== true || !mine(scope)) return off;
    const s = store.read(scope, now);
    if (!s?.enabled) return off;
    const before = JSON.stringify(s);
    const extraPrompt = heartWake(s, { ...ctx, quiet: ctx.quiet || s.quietUntil > now }, now, config());
    if (before !== JSON.stringify(s)) store.save(scope, s);
    return { active: true, extraPrompt };
  }
  function onAfterReply({ sessionKey: scope, messages, nowMs: now = Date.now() } = {}) {
    if (!mine(scope)) return false;
    const s = store.read(scope, now);
    if (!heartAfterReply(s, messages, now)) return false;
    store.save(scope, s);
    return true;
  }

  // Resolve IDs anew on every request. A stale ID must never select another
  // account after a settings change or a profile deletion.
  function choices() {
    const groups = store.scopes().map(x => canonicalScope(x.scope)).filter(groupScope);
    return [...new Set([...owners(), ...groups])].map(scope => {
      const group = groupScope(scope);
      const platform = scope.startsWith('wechat:') ? '微信' : 'QQ';
      const id = profileId(scope);
      const key = scope.split(':').at(-1);
      const tail = key.length > 4 && groups.filter(x => x.endsWith(key.slice(-4))).length === 1
        ? '尾号 ' + key.slice(-4) : '档案 ' + id.slice(0, 8);
      const label = platform + (group ? ' 群聊 · ' + tail : ' 主人私聊');
      return { scope, id, group, label };
    });
  }
  function stateFor(scope, now) {
    if (groupScope(scope)) {
      const v = base.snapshot(scope, now);
      if (!v) return null;
      const { enabled, interests, habits, blocked, evidence, count, tone } = v;
      return { enabled, interests, habits, blocked, evidence, count, tone };
    }
    if (!mine(scope)) return null;
    const s = store.read(scope, now);
    return s ? heartView(s, now, config()) : null;
  }
  function getUiSnapshot({ id = '', nowMs = Date.now() } = {}) {
    const list = choices();
    const selected = id === '' ? list[0] : list.find(p => p.id === id);
    if (id && !selected) return { ok: false, error: '找不到所选档案。' };
    const profiles = list.map(({ scope, ...p }) => {
      try { return { ...p, enabled: base.snapshot(scope, nowMs)?.enabled === true }; }
      catch (error) { report(error); return { ...p, enabled: false, unavailable: true }; }
    });
    const group = selected?.group === true;
    const result = {
      ok: true, builtin: true, unified: true, group, profiles, keys: profiles.map(p => p.id),
      id: selected?.id || '', activeCount: profiles.filter(p => p.enabled).length, state: null,
    };
    if (!selected) return result;
    const profile = profiles.find(p => p.id === selected.id);
    if (!profile.unavailable) {
      try {
        const state = stateFor(selected.scope, nowMs);
        return { ...result, state, ...(!group ? { config: config(store.read(selected.scope, nowMs)) } : {}) };
      } catch (error) {
        report(error);
        profile.unavailable = true;
      }
    }
    return { ...result, unavailable: true };
  }
  function performUiAction({ id, action, k = '', nowMs = Date.now() } = {}) {
    const target = choices().find(p => p.id === id);
    const denied = { ok: false, changed: false };
    if (!target || typeof k !== 'string') return denied;
    const { scope, group } = target;
    const allowed = ['暂停', '开启', '撤销', '停用', '恢复', '清空'];
    if (!group) allowed.push('平复', '完成');
    if (!allowed.includes(action) || (action === '清空' && k !== '确认')) return denied;
    const before = stateFor(scope, nowMs);
    if (!before && action !== '开启') return denied;
    const message = command(scope, action, k, nowMs);
    const state = stateFor(scope, nowMs);
    return { ok: true, state, message, changed: JSON.stringify(before) !== JSON.stringify(state) };
  }

  const growth = {
    unified: true, ice,
    observe: safe(base.observe), command: safe(command, unavailable), snapshot: safe(base.snapshot, null),
    profiles: safe(base.profiles, () => []), hint: safe(base.hint, ''), preview: safe(base.preview, null),
    rankTopics: safe(base.rankTopics, () => []), consumeTopic: safe(base.consumeTopic),
    isSessionEnabled: safe(scope => mine(scope) && store.read(scope)?.enabled === true, false),
    onBeforeWake: safe(onBeforeWake, () => ({ active: false, extraPrompt: '' })),
    onAfterReply: safe(onAfterReply, false),
    retractWishClue: safe(drafts.retract, false),
    offerShare: safe(offerShare, null), validateShare: safe(validateShare, false),
    acknowledgeShare: safe(acknowledgeShare, false), canContinueShare: safe(canContinueShare, false),
    getUiSnapshot: safe(getUiSnapshot, () => ({ ok: false, error: unavailable })),
    performUiAction: safe(performUiAction, () => ({ ok: false, changed: false, error: unavailable })),
    updateConfig,
  };
  return {
    growth,
    purgePrivateHeart(scope) {
      drafts.cancel(scope);
      store.purgePrivateHeart(scope);
    },
    closeWishDrafts: () => drafts.cancel(),
  };
}
