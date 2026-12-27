/** 内置哈基米之心。只展示明确选中的档案，切换与关闭时先清除上次的内容。 */
(function initBuiltinHakimiHeartPanel() {
  if (typeof document === 'undefined') return;
  const el = id => document.getElementById(id);
  const fields = {
    hhHints: ['hints', true], hhDreams: ['dreams', true], hhMuted: ['proactiveMuted', false],
    hhDndEnabled: ['dndEnabled', true], hhDndStart: ['dndStartHour', 23],
    hhDndEnd: ['dndEndHour', 7],
  };

  function bind() {
    const drawer = el('memBuiltinHeartDrawer'), select = el('hhProfile');
    if (!drawer || !select || drawer.dataset.bound === '1') return;
    drawer.dataset.bound = '1';
    const save = el('btnHhSave'), msg = el('hhStatusMsg'), diary = el('hhDiary');
    const toggle = el('btnHhToggle'), share = el('hhShare'), wishes = el('hhWishes');
    const shareStatus = el('hhShareStatus');
    if (el('hhMaxDaily')) fields.hhMaxDaily = ['maxProactivePerDay', 1]; // 兼容旧版控制台
    const requestApi = typeof api === 'function' ? api : window.api;
    let generation = 0, editable = '', action = '', shareOn = false, mayEnable = false;
    let original = {};

    function clear() {
      generation++;
      editable = '';
      action = '';
      toggle.disabled = save.disabled = true;
      original = {};
      shareOn = mayEnable = false;
      if (share) { share.disabled = true; share.checked = false; }
      if (shareStatus) shareStatus.textContent = '';
      wishes.replaceChildren();
      toggle.style.display = save.style.display = el('hhPrivateStats').style.display = el('hhPrivateSettings').style.display = 'none';
      diary.textContent = msg.textContent = '';
      for (const id of ['hhMood', 'hhThought', 'hhDream', 'hhWishes']) el(id).textContent = '—';
      for (const [id, [, fallback]] of Object.entries(fields)) {
        if (typeof fallback === 'boolean') el(id).checked = false;
        else el(id).value = '';
      }
    }

    function showWishes(st, id, request) {
      const list = st?.wishDetails?.length ? st.wishDetails
        : (st?.wishes || []).map(topic => ({ id: topic, topic, source: 'legacy' }));
      if (!list.length) { wishes.textContent = '暂无'; return; }
      wishes.replaceChildren(...list.map(w => {
        const row = document.createElement('div'), title = document.createElement('span');
        const label = w.source === 'self' ? '机器人自己的想法（未约定）' : w.source === 'shared' ? '共同心愿' : '旧心愿（不主动提起）';
        const ref = /^W[1-9]\d*$/.test(w.id) ? w.id + ' · ' : '';
        title.textContent = ref + label + ' · ' + (w.text || w.topic);
        if (w.source !== 'legacy' && w.remindedAt > 0 && !(w.engagedAt > w.remindedAt)) {
          title.textContent += '（已分享，等你重提）';
        }
        row.className = 'row';
        row.style.cssText = 'gap:8px;flex-wrap:wrap;justify-content:space-between';
        row.append(title);
        const k = w.id || w.topic;
        if (k) {
          const done = document.createElement('button');
          done.type = 'button';
          done.className = 'small';
          done.textContent = '标为完成';
          done.setAttribute('aria-label', '标为完成 · ' + title.textContent);
          done.addEventListener('click', () => {
            if (generation !== request || id !== editable) return;
            const body = { id, action: '完成', k };
            if (Number.isSafeInteger(w.createdAt)) body.wishAt = w.createdAt;
            return write('action', body, '已完成这条心愿。');
          });
          row.append(done);
        }
        return row;
      }));
    }

    async function refresh(notice = '') {
      clear();
      const request = generation, id = select.value;
      el('hhBadge').textContent = '读取中…';
      try {
        const data = await requestApi('/api/hakimi-heart/state' + (id ? '?id=' + encodeURIComponent(id) : ''), 'GET');
        if (request !== generation) return;
        if (!data?.ok || (id && id !== data.id)) throw new Error();
        const selected = data.profiles.find(p => p.id === data.id);
        if (data.id ? (!selected || typeof selected.group !== 'boolean' || selected.group !== data.group) : data.profiles.length) throw new Error();
        select.replaceChildren(...data.profiles.map(p => {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.label + (p.unavailable ? '（不可用）' : p.enabled ? '' : '（未启用）');
          return opt;
        }));
        select.value = data.id || '';
        select.disabled = !data.profiles.length;
        if (selected?.unavailable || data.unavailable) {
          el('hhBadge').textContent = '不可用';
          diary.textContent = '此档案暂时无法安全读取，已保留原档。可选择其他档案。';
          return;
        }
        const st = data.state;
        el('hhBadge').textContent = !selected || !st ? '未开启' : st.enabled ? '已启用' : '已暂停';
        if (!selected) {
          diary.textContent = '暂无可用档案。主人可在私聊发送 /心 开启。';
          return;
        }
        if (selected.group) {
          const list = items => items?.join('、') || '暂无';
          diary.textContent = '仅本群 · 兴趣 ' + list(st?.interests) + ' ｜ 习惯 ' + list(st?.habits) + ' ｜ 已停用 ' + list(st?.blocked);
          return;
        }
        const mood = st?.mood;
        el('hhMood').textContent = (mood?.name || '—') + (mood?.carryoverFrom ? '（承接' + mood.carryoverFrom + '）' : '');
        el('hhThought').textContent = st?.thought || '—';
        el('hhDream').textContent = st?.dream || '暂无';
        showWishes(st, data.id, request);
        diary.textContent = st?.diary?.slice(0, 2).map(d => d.day + ' · ' + d.line).join(' ｜ ')
          || (st ? '暂无心情手记。' : '私聊成长尚未开启。保存设置不会自动建档。');
        el('hhPrivateStats').style.display = 'flex';
        if (!data.config) return;
        if (share) {
          shareOn = share.checked = data.config.share === true;
          mayEnable = st?.enabled === true && selected.enabled === true && data.canEnableShare === true;
          share.disabled = !mayEnable && !shareOn;
          if (shareStatus) {
            shareStatus.textContent = !mayEnable ? '请先开启长期记忆和本私聊成长。'
              : data.ownerContactEnabled === false ? '主人主动联系已关闭。可以先保存许可，当前不会主动分享。'
              : data.config.proactiveMuted || data.config.hints === false ? '当前已静音或关闭灵感提示，暂不分享。' : '';
          }
        }
        for (const [field, [key, fallback]] of Object.entries(fields)) {
          const value = original[key] = data.config[key] ?? fallback;
          if (typeof fallback === 'boolean') el(field).checked = value;
          else el(field).value = String(value);
        }
        editable = data.id;
        action = st?.enabled ? '暂停' : '开启';
        toggle.textContent = action + '本私聊成长';
        el('hhPrivateSettings').style.display = 'flex';
        toggle.style.display = save.style.display = '';
        toggle.disabled = save.disabled = false;
        if (typeof notice === 'string') msg.textContent = notice;
      } catch {
        if (request !== generation) return;
        clear();
        el('hhBadge').textContent = '不可用';
        msg.textContent = '档案读取失败，请刷新或重新选择。';
      }
    }

    async function write(endpoint, body, notice) {
      if (!editable || editable !== select.value || save.disabled || toggle.disabled) return;
      const request = generation;
      toggle.disabled = save.disabled = true;
      try {
        const data = await requestApi('/api/hakimi-heart/' + endpoint, 'POST', body);
        if (request !== generation) return;
        if (!data?.ok) throw new Error();
        if (endpoint === 'action' && el('personalityGrowth')?.open && typeof renderGrowthProfiles === 'function') {
          void renderGrowthProfiles();
        }
        await refresh(notice);
      } catch {
        if (request === generation) msg.textContent = body.action === '完成'
          ? '未能完成这条心愿，请刷新后再试。' : '保存失败，请检查长期记忆是否开启，刷新后重试。';
      } finally {
        if (request === generation) toggle.disabled = save.disabled = false;
      }
    }

    async function submit() {
      if (!editable || editable !== select.value || save.disabled) return;
      const body = { id: editable };
      // 只提交改动项，避免另一个窗口或 /心 关闭主动 之后又被过期页面重新开启。
      if (share && share.checked !== shareOn && (!share.checked || mayEnable)) body.share = share.checked;
      for (const [field, [key, fallback]] of Object.entries(fields)) {
        if (typeof fallback === 'boolean') {
          if (el(field).checked !== original[key]) body[key] = el(field).checked;
        } else {
          if (!el(field).value) { msg.textContent = '请填写免打扰时间。'; return; }
          if (!el(field).reportValidity()) return;
          if (Number(el(field).value) !== original[key]) body[key] = Number(el(field).value);
        }
      }
      await write('settings', body, '已保存哈基米之心设置。');
    }

    drawer.addEventListener('toggle', () => {
      if (drawer.open) return refresh();
      clear();
      el('hhBadge').textContent = '展开查看';
    });
    el('btnHhRefresh').addEventListener('click', refresh);
    select.addEventListener('change', refresh);
    save.addEventListener('click', submit);
    toggle.addEventListener('click', () => write('action', { id: editable, action }, '已' + action + '本私聊成长。'));
    if (drawer.open) void refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
