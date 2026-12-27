/**
 * 系统健康与长期运行诊断前端视图 (public/views/stability-observability.js)
 * 对应 P5-5 可观测性与 P5-6 长期挂机稳定性监控面板。
 */
(function initStabilityObservabilityView() {
  if (typeof document === 'undefined') return;
  let lastDiagnostics = null;

  function fmtUptime(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${remM}m`;
  }

  function renderStabilityDiagnostics(diag) {
    if (!diag || typeof diag !== 'object') return;
    lastDiagnostics = diag;
    const badge = document.getElementById('ovStabBadge');
    const memEl = document.getElementById('ovStabMem');
    const growthEl = document.getElementById('ovStabGrowth');
    const loopEl = document.getElementById('ovStabLoop');
    const sqlEl = document.getElementById('ovStabSqlite');
    const silEl = document.getElementById('ovStabSilence');
    const plugEl = document.getElementById('ovStabPlugins');
    const upEl = document.getElementById('ovStabUptime');
    const hintEl = document.getElementById('ovStabHint');

    const mh = diag.memoryHealth;
    const latest = mh?.latest;
    const warns = Array.isArray(mh?.warnings) ? [...mh.warnings] : [];
    const sql = diag.sqliteHealth;
    const walIncomplete = sql?.walCheckpointOk === false || sql?.walBusy > 0;
    if (sql?.ok === false) warns.push('SQLite 自检失败');
    else if (walIncomplete) warns.push('WAL 清理未完成');
    if (badge) {
      const ready = mh?.status === 'ok' && sql?.ok === true;
      badge.textContent = warns.length > 0 ? `预警 (${warns.length})` : ready ? '健康' : '待检查';
      badge.style.color = warns.length > 0 ? 'var(--warn, #d97706)' : ready ? 'var(--ok, #16a34a)' : '';
    }
    if (memEl && latest) memEl.textContent = `${latest.rssMiB} / ${latest.heapUsedMiB} MiB`;
    if (growthEl && mh) {
      const sign = mh.heapGrowthMiB >= 0 ? '+' : '';
      growthEl.textContent = `${sign}${mh.heapGrowthMiB} MiB (${mh.sampleCount} 样本)`;
    }
    if (loopEl && latest) loopEl.textContent = `${latest.eventLoopP95Ms} ms`;
    if (sqlEl) {
      if (sql) {
        sqlEl.textContent = !sql.ok ? '自检失败' : walIncomplete ? '自检通过，WAL 清理未完成'
          : sql.walCheckpointOk === true ? '自检通过，WAL 已清理' : '自检通过，WAL 状态未知';
      } else {
        sqlEl.textContent = '待自检';
      }
    }
    if (silEl) {
      const sj = diag.silenceJudgeStats;
      if (sj && typeof sj.totalEvaluated === 'number') {
        silEl.textContent = `${sj.actuallyBlocked || 0} / ${sj.totalEvaluated} (${sj.mode || 'shadow'})`;
      } else {
        silEl.textContent = '—';
      }
    }
    if (plugEl) {
      const ps = diag.pluginStats;
      const active = ps?.activePlugins ?? ps?.loadedCount ?? ps?.active;
      const throttled = ps?.throttledCount ?? ps?.quotaRejected ?? ps?.busyCount;
      const parts = [];
      if (Number.isFinite(active)) parts.push(`${active} 个已启用`);
      if (Number.isFinite(throttled)) parts.push(`累计限流 ${throttled}`);
      plugEl.textContent = parts.join(' · ') || '暂无数据';
    }
    if (upEl) upEl.textContent = fmtUptime(diag.uptimeSec);
    if (hintEl) hintEl.textContent = warns.length ? warns.join('，') : '已刷新诊断统计。';
  }

  async function fetchStabilityDiagnostics(maintain = false) {
    const hintEl = document.getElementById('ovStabHint');
    try {
      const qs = maintain ? '?maintain=1' : '';
      const apiFn = typeof api === 'function' ? api : (typeof window.api === 'function' ? window.api : null);
      const fn = apiFn
        ? (u) => apiFn(u, 'GET')
        : async (u) => (await fetch(u, { credentials: 'same-origin' })).json();
      const res = await fn(`/api/system/stability-diagnostics${qs}`);
      if (res?.ok && res.diagnostics) {
        renderStabilityDiagnostics(res.diagnostics);
        if (maintain && hintEl && !res.diagnostics.sqliteHealth) hintEl.textContent = '暂无 SQLite 自检结果。';
      } else if (hintEl) hintEl.textContent = '未能获取诊断统计。';
    } catch (err) {
      if (hintEl) hintEl.textContent = `获取诊断信息失败：${err?.message || err}`;
    }
  }

  async function loadQuickModels() {
    try {
      const apiFn = typeof api === 'function' ? api : (typeof window.api === 'function' ? window.api : null);
      const fn = apiFn
        ? (u) => apiFn(u, 'GET')
        : async (u) => (await fetch(u, { credentials: 'same-origin' })).json();
      const res = await fn('/api/socialV2/config');
      const fp = res?.config?.fastPath || {};
      const oai = document.getElementById('ovQuickModelOpenai');
      const gem = document.getElementById('ovQuickModelGemini');
      if (oai && !oai.value) oai.value = String(fp.openaiQuickModel || '');
      if (gem && !gem.value) gem.value = String(fp.geminiQuickModel || '');
    } catch {}
  }

  function bindStabilityUi() {
    const drawer = document.getElementById('ovStabilityDiagDrawer');
    if (!drawer || drawer.dataset.bound === '1') return;
    drawer.dataset.bound = '1';
    drawer.addEventListener('toggle', () => {
      if (drawer.open && !lastDiagnostics) {
        void fetchStabilityDiagnostics(false);
        void loadQuickModels();
      }
    });
    document.getElementById('btnOvSaveQuickModels')?.addEventListener('click', async () => {
      const hintEl = document.getElementById('ovStabHint');
      const oaiVal = String(document.getElementById('ovQuickModelOpenai')?.value || '').trim();
      const gemVal = String(document.getElementById('ovQuickModelGemini')?.value || '').trim();
      try {
        const payload = { fastPath: { openaiQuickModel: oaiVal, geminiQuickModel: gemVal } };
        const apiFn = typeof api === 'function' ? api : (typeof window.api === 'function' ? window.api : null);
        const res = apiFn
          ? await apiFn('/api/socialV2/config', 'POST', payload)
          : await (await fetch('/api/socialV2/config', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).json();
        if (res?.ok && hintEl) {
          hintEl.textContent = `✅ 已保存按轮轻量模型配置（OpenAI: ${oaiVal || '关闭'} / Gemini: ${gemVal || '关闭'}）。`;
        }
      } catch (err) {
        if (hintEl) hintEl.textContent = `保存轻量模型失败：${err?.message || err}`;
      }
    });
    document.getElementById('btnOvStabRefresh')?.addEventListener('click', () => {
      void fetchStabilityDiagnostics(false);
    });
    document.getElementById('btnOvStabMaintain')?.addEventListener('click', () => {
      void fetchStabilityDiagnostics(true);
    });
    document.getElementById('btnOvStabCopy')?.addEventListener('click', async () => {
      const hintEl = document.getElementById('ovStabHint');
      if (!lastDiagnostics) await fetchStabilityDiagnostics(false);
      if (!lastDiagnostics) return;
      if (lastDiagnostics.diagnosticSchema !== 1) {
        if (hintEl) hintEl.textContent = '当前服务版本未提供安全的诊断摘要，请先更新服务。';
        return;
      }
      const text = JSON.stringify(lastDiagnostics, null, 2);
      try {
        await navigator.clipboard.writeText(text);
        if (hintEl) hintEl.textContent = `✅ 已复制脱敏诊断包（${text.length} 字符，已剥离密钥与本机路径）。`;
      } catch {
        if (hintEl) hintEl.textContent = `脱敏诊断包已生成（${text.length} 字符），请检查剪贴板权限。`;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindStabilityUi);
  } else {
    bindStabilityUi();
  }
})();
