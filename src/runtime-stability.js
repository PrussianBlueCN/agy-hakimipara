// @ts-check
/**
 * P5-6 生产环境长期挂机稳定性内核 (src/runtime-stability.js)
 *
 * 为 7×24 长期挂机提供三大基础设施：
 * 1. SQLite 自动维护（runSqliteMaintenance）：PRAGMA quick_check + WAL 截断检查点；
 * 2. 内存增长趋势与事件循环延迟监控（createMemoryAndLoopMonitor）：RSS / Heap 趋势采样与异常预警；
 * 3. 崩溃现场与运行状态一键脱敏诊断快照（buildSanitizedDiagnosticBundle）：剥离令牌/密钥/本机路径。
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * 执行 SQLite 完整性自检与 WAL 截断检查点，防止长期挂机后 .sqlite-wal 无限制膨胀。
 */
export function runSqliteMaintenance(db) {
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, integrityOk: false, error: 'invalid_db' };
  }
  const startedAt = Date.now();
  try {
    const qcRows = db.prepare('PRAGMA quick_check').all();
    const integrityOk = Array.isArray(qcRows) && qcRows.length === 1
      && String(Object.values(qcRows[0] || {})[0] || '').toLowerCase() === 'ok';
    let walBusy = 0;
    let walLog = 0;
    let walCheckpointed = 0;
    let walCheckpointOk = false;
    try {
      const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (cp && typeof cp === 'object') {
        walBusy = Number(cp.busy) || 0;
        walLog = Number(cp.log) || 0;
        walCheckpointed = Number(cp.checkpointed) || 0;
        walCheckpointOk = cp.busy === 0 && walLog >= 0 && walCheckpointed >= 0;
      }
    } catch {}
    return {
      ok: integrityOk,
      integrityOk,
      walBusy,
      walLog,
      walCheckpointed,
      walCheckpointOk,
      durationMs: Date.now() - startedAt,
      checkedAt: Date.now(),
    };
  } catch (err) {
    return {
      ok: false,
      integrityOk: false,
      error: String(err?.message ?? err).slice(0, 200),
      durationMs: Date.now() - startedAt,
      checkedAt: Date.now(),
    };
  }
}

/**
 * 内存增长趋势与事件循环延迟监控器。
 */
export function createMemoryAndLoopMonitor({
  maxSamples = 60,
  heapGrowthWarnMiB = 64,
  eventLoopP95WarnMs = 120,
} = {}) {
  const cap = Math.max(5, Math.min(360, Math.round(Number(maxSamples) || 60)));
  const warnMiB = Math.max(8, Number(heapGrowthWarnMiB) || 64);
  const loopWarnMs = Math.max(10, Number(eventLoopP95WarnMs) || 120);
  /** @type {Array<{ ts: number, rssMiB: number, heapUsedMiB: number, externalMiB: number, eventLoopP95Ms: number }>} */
  const samples = [];
  let histogram = null;
  try {
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
  } catch {}

  function sampleNow(overrideMem = null) {
    const mem = overrideMem || process.memoryUsage();
    const toMiB = (b) => Number(((Number(b) || 0) / (1024 * 1024)).toFixed(2));
    let p95Ms = 0;
    if (histogram) {
      p95Ms = Number((Number(histogram.percentile(95) || 0) / 1e6).toFixed(2));
      try { histogram.reset(); } catch {}
    }
    const item = {
      ts: Date.now(),
      rssMiB: toMiB(mem.rss),
      heapUsedMiB: toMiB(mem.heapUsed),
      externalMiB: toMiB(mem.external),
      eventLoopP95Ms: p95Ms,
    };
    samples.push(item);
    if (samples.length > cap) samples.splice(0, samples.length - cap);
    return item;
  }

  function getHealthSummary() {
    if (samples.length === 0) sampleNow();
    const first = samples[0];
    const latest = samples[samples.length - 1];
    const heapGrowthMiB = Number((latest.heapUsedMiB - first.heapUsedMiB).toFixed(2));
    const rssGrowthMiB = Number((latest.rssMiB - first.rssMiB).toFixed(2));
    const warnings = [];
    if (heapGrowthMiB >= warnMiB) warnings.push(`heap_growth_high:+${heapGrowthMiB}MiB`);
    if (latest.eventLoopP95Ms >= loopWarnMs) warnings.push(`event_loop_lag:${latest.eventLoopP95Ms}ms`);
    return {
      status: warnings.length > 0 ? 'warn' : 'ok',
      sampleCount: samples.length,
      latest,
      heapGrowthMiB,
      rssGrowthMiB,
      warnings,
      recentSamples: samples.slice(-12),
    };
  }

  function stop() {
    try { histogram?.disable?.(); } catch {}
  }

  return { sampleNow, getHealthSummary, stop };
}

// 诊断包可被复制到外部。只投影明确的统计字段，禁止透传任意嵌套对象。
function metrics(source, fields) {
  const result = {};
  for (const k of fields) {
    const val = source?.[k];
    if (Number.isFinite(val)) result[k] = val;
  }
  return result;
}

function memorySample(item) {
  return metrics(item, ['ts', 'rssMiB', 'heapUsedMiB', 'externalMiB', 'eventLoopP95Ms']);
}

// 错误原文可能含有路径、会话号和用户输入。仅保留固定错误类别及脱敏标记。
function errorSummary(value) {
  const text = String(value ?? '');
  const code = text.match(/\b(?:SQLITE_(?:BUSY|LOCKED|CORRUPT|FULL|CANTOPEN|IOERR)|EACCES|ENOENT|ENOSPC|ETIMEDOUT|ECONNRESET|EPERM|invalid_db|closed)\b/)?.[0];
  const tags = [];
  if (code) tags.push(code);
  if (/(?:sk-|ghp_|AIza|bearer\s|token|api[_-]?key|password|cookie|secret)/i.test(text)) tags.push('[REDACTED_KEY]');
  if (/[\\/]/.test(text)) tags.push('[REDACTED_PATH]');
  return tags.join(' ') || '[REDACTED]';
}

function databaseSummary(health) {
  if (!health) return null;
  return {
    ok: health.ok === true,
    integrityOk: health.integrityOk === true,
    ...metrics(health, ['walBusy', 'walLog', 'walCheckpointed', 'durationMs', 'checkedAt']),
    ...(typeof health.walCheckpointOk === 'boolean' && { walCheckpointOk: health.walCheckpointOk }),
    ...(health.error && { error: errorSummary(health.error) }),
  };
}

function pluginSummary(stats) {
  if (!stats) return null;
  const active = stats.enabledCount ?? stats.activePlugins ?? stats.loadedCount ?? stats.active;
  const rejected = stats.diagnostics?.workQuota?.rejected ?? stats.throttledCount ?? stats.quotaRejected ?? stats.busyCount;
  const out = metrics(stats, ['total', 'errorTotal']);
  if (Number.isFinite(active)) out.activePlugins = active;
  if (Number.isFinite(rejected)) out.throttledCount = rejected;
  return Object.keys(out).length ? out : null;
}

function startupSummary(report) {
  if (!report) return null;
  return {
    ok: report.ok === true,
    ...metrics(report, ['checkedAt', 'expiredStaleRemindersCount']),
    recoveredMissedRemindersCount: Array.isArray(report.recoveredMissedReminders) ? report.recoveredMissedReminders.length : 0,
    interruptedTasksCount: Array.isArray(report.interruptedTasks) ? report.interruptedTasks.length : 0,
    sqliteHealth: databaseSummary(report.sqliteHealth),
  };
}

/** 生成允许导出的诊断统计。 */
export function buildSanitizedDiagnosticBundle({
  version = '',
  uptimeSec = Math.round(process.uptime()),
  memoryHealth = null,
  sqliteHealth = null,
  queueStats = null,
  pluginStats = null,
  silenceJudgeStats = null,
  startupRecovery = null,
  softErrorCount = 0,
  recentErrors = [],
} = {}) {
  const stages = ['social-v2-persistence.load', 'persistence.sqlite', 'fetch', 'sqlite', 'runtime'];
  const cleanErrors = (Array.isArray(recentErrors) ? recentErrors : [])
    .slice(-20)
    .map(e => {
      const stage = e?.domain ?? e?.stage;
      const ts = e?.at ?? e?.ts;
      return {
        ts: Number.isFinite(ts) ? ts : 0,
        stage: stages.includes(stage) ? stage : 'other',
        message: errorSummary(typeof e === 'string' ? e : e?.message || e?.error),
      };
    });
  const warnings = Array.isArray(memoryHealth?.warnings)
    ? memoryHealth.warnings.filter(w => typeof w === 'string' && /^(?:heap_growth_high:\+\d+(?:\.\d+)?MiB|event_loop_lag:\d+(?:\.\d+)?ms)$/.test(w))
    : [];
  const lane = ['pending', 'running', 'completed', 'failed'];

  return {
    diagnosticSchema: 1,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    version: typeof version === 'string' && /^v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[.-]?\d+)?$/.test(version) ? version : '',
    uptimeSec: Math.max(0, Math.round(Number(uptimeSec) || 0)),
    memoryHealth: memoryHealth ? {
      ...metrics(memoryHealth, ['sampleCount', 'heapGrowthMiB', 'rssGrowthMiB']),
      status: ['ok', 'warn'].includes(memoryHealth.status) ? memoryHealth.status : 'unknown',
      latest: memoryHealth.latest ? memorySample(memoryHealth.latest) : null,
      warnings,
      recentSamples: Array.isArray(memoryHealth.recentSamples) ? memoryHealth.recentSamples.slice(-12).map(memorySample) : [],
    } : null,
    sqliteHealth: databaseSummary(sqliteHealth),
    queueStats: queueStats ? {
      fast: metrics(queueStats.fast, lane), slow: metrics(queueStats.slow, lane),
      ...metrics(queueStats, ['sessionRows']),
    } : null,
    pluginStats: pluginSummary(pluginStats),
    silenceJudgeStats: silenceJudgeStats ? {
      mode: ['active', 'shadow', 'off'].includes(silenceJudgeStats.mode) ? silenceJudgeStats.mode : 'unknown',
      ...metrics(silenceJudgeStats, ['threshold', 'totalEvaluated', 'directBypassed', 'wouldSkip', 'actuallyBlocked',
        'passed', 'skipRatePct', 'estimatedSavedTokens', 'llmEvaluated', 'llmOverrides', 'llmFallbacks']),
    } : null,
    startupRecovery: startupSummary(startupRecovery),
    softErrorCount: Number.isFinite(softErrorCount) ? softErrorCount : 0,
    recentErrors: cleanErrors,
  };
}

/**
 * 7x24 长期挂机定时维护调度器：
 * - 默认每 5 分钟采样内存与事件循环延迟；
 * - 默认每 6 小时执行一次 SQLite quick_check + WAL checkpoint；
 * - 所有定时器均 unref()，绝不阻塞测试或进程退出。
 */
export function createStabilityMaintenanceScheduler({
  memoryMonitor = null,
  sqliteMemory = null,
  sampleIntervalMs = 5 * 60_000,
  maintenanceIntervalMs = 6 * 3600_000,
  log = () => {},
} = {}) {
  let sampleTimer = null;
  let maintTimer = null;
  let lastMaintenance = null;

  function runMaintenanceNow() {
    if (typeof sqliteMemory?.runMaintenance !== 'function') return null;
    try {
      lastMaintenance = sqliteMemory.runMaintenance();
      if (lastMaintenance && !lastMaintenance.ok) {
        log(`[stability] ⚠️ SQLite 定期自检异常: ${lastMaintenance.error || 'integrity_failed'}`);
      }
      return lastMaintenance;
    } catch (err) {
      lastMaintenance = { ok: false, integrityOk: false, error: String(err?.message ?? err), checkedAt: Date.now() };
      return lastMaintenance;
    }
  }

  function start() {
    if (!sampleTimer && memoryMonitor && sampleIntervalMs > 0) {
      sampleTimer = setInterval(() => {
        try { memoryMonitor.sampleNow(); } catch {}
      }, Math.max(10_000, Number(sampleIntervalMs) || 300_000));
      sampleTimer.unref?.();
    }
    if (!maintTimer && sqliteMemory && maintenanceIntervalMs > 0) {
      maintTimer = setInterval(() => {
        runMaintenanceNow();
      }, Math.max(60_000, Number(maintenanceIntervalMs) || 6 * 3600_000));
      maintTimer.unref?.();
    }
  }

  function stop() {
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = null; }
    if (maintTimer) { clearInterval(maintTimer); maintTimer = null; }
    try { memoryMonitor?.stop?.(); } catch {}
  }

  return {
    start,
    stop,
    runMaintenanceNow,
    getLastMaintenance: () => lastMaintenance,
  };
}
