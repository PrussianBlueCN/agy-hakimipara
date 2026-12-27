import assert from 'node:assert/strict';
import test from 'node:test';
import { createUsageAndSystemRoutes } from '../src/routes/usage-and-system.js';
import { buildSanitizedDiagnosticBundle, runSqliteMaintenance } from '../src/runtime-stability.js';
import { recordSoftError, resetSoftErrorTelemetry } from '../src/runtime-error-telemetry.js';
import { createSilenceJudge } from '../src/silence-judge.js';

const privateText = '模拟聊天只供当前群使用';
const privateKey = 'qq:group:7654321';
const fixtureRoot = '/srv/mock-hakimi-data/';
const error = 'SQLITE_BUSY ' + fixtureRoot + 'secret.sqlite ' + privateKey + ' ' + privateText;
function assertPrivate(data) {
  const raw = JSON.stringify(data);
  for (const word of [privateText, '7654321', 'secret.sqlite', '/home/', '/tmp/', '/srv/', 'mock-hakimi-data', 'recentDecisions', 'dbPath']) {
    assert.equal(raw.includes(word), false, word);
  }
}

function endpoint(t, overrides = {}) {
  t.after(resetSoftErrorTelemetry);
  const handler = createUsageAndSystemRoutes({
    getCfg: () => ({}), getLocalVersionInfo: () => ({ version: '4.9.5' }), ...overrides,
  });
  return async (query = '', headers = {}) => {
    let response;
    const url = new URL('http://localhost/api/system/stability-diagnostics' + query);
    await handler({ method: 'GET', headers }, {}, url, {
      sendJson: (body, status = 200) => { response = { body, status }; },
    });
    return response;
  };
}

test('诊断只导出汇总数据，聊天、标识符、提醒、错误详情和路径不会进入复制内容', async t => {
  const judge = createSilenceJudge({ mode: 'active' });
  judge.evaluate({ key: privateKey, reason: 'probability', text: privateText, senderId: '12121' });
  assert.equal(judge.getStats().recentDecisions[0].text, privateText);
  recordSoftError('social-v2-persistence.load', new Error(error), privateText);
  const sql = { ok: false, integrityOk: false, error, path: '/tmp/' };
  const startupRecovery = {
    checkedAt: 1234, ok: false, sqliteHealth: sql, expiredStaleRemindersCount: 3,
    recoveredMissedReminders: [{ message: privateText, key: privateKey }],
    interruptedTasks: [{ originKey: privateKey }],
  };
  const read = endpoint(t, {
    stability: { startupRecovery }, silenceJudge: judge, sqliteMemory: { runMaintenance: () => sql },
    runtimeDb: { getQueueStats: () => ({ fast: { running: 1, key: privateKey }, slow: { pending: 4 }, dbPath: '/tmp/secret.sqlite' }) },
    extensionManager: { getStats: () => ({
      total: 5, enabledCount: 2, extensionsDir: fixtureRoot, chatDiagnostics: { text: privateText },
      diagnostics: { workQuota: { rejected: 3 }, plugins: [{ id: privateKey }] },
    }) },
  });
  const { body, status } = await read('?maintain=1');
  const d = body.diagnostics;
  assert.equal(status, 200);
  assert.equal(d.diagnosticSchema, 1);
  assert.equal(d.version, '4.9.5');
  assert.equal(d.silenceJudgeStats.totalEvaluated, 1);
  assert.deepEqual(d.pluginStats, { total: 5, activePlugins: 2, throttledCount: 3 });
  assert.deepEqual(d.queueStats, { fast: { running: 1 }, slow: { pending: 4 } });
  assert.equal(d.startupRecovery.recoveredMissedRemindersCount, 1);
  assert.equal(d.startupRecovery.interruptedTasksCount, 1);
  assert.equal(d.startupRecovery.expiredStaleRemindersCount, 3);
  assert.equal(d.sqliteHealth.ok, false);
  assert.match(d.sqliteHealth.error, /SQLITE_BUSY/);
  assert.equal(d.softErrorCount, 1);
  assert.ok(d.recentErrors[0].ts > 0);
  assert.equal(d.recentErrors[0].stage, 'social-v2-persistence.load');
  assertPrivate(body);
  assert.equal(judge.getStats().recentDecisions[0].text, privateText);
});

test('两个 bridge 的维护与审计结果隔离，读取诊断不关闭常驻实例', async t => {
  function instance(id) {
    const calls = { sample: 0, maintain: 0, stop: 0 };
    const stability = {
      memoryMonitor: {
        sampleNow() { calls.sample++; },
        getHealthSummary: () => ({ sampleCount: id, path: privateKey }),
        stop() { calls.stop++; },
      },
      scheduler: {
        getLastMaintenance: () => ({ ok: true, checkedAt: id }),
        runMaintenanceNow() { calls.maintain++; return { ok: false, error, checkedAt: id + 100 }; },
        stop() { calls.stop++; },
      },
      startupRecovery: { checkedAt: id, interruptedTasks: [{ originKey: privateKey }] },
    };
    return { calls, stability, read: endpoint(t, { stability }) };
  }
  const a = instance(11);
  const b = instance(22);
  const [x, y] = await Promise.all([a.read('?maintain=1'), b.read()]);
  assertPrivate([x, y]);
  const dx = x.body.diagnostics, dy = y.body.diagnostics;
  assert.deepEqual([dx.memoryHealth.sampleCount, dx.sqliteHealth.checkedAt, dx.startupRecovery.checkedAt], [11, 111, 11]);
  assert.deepEqual([dy.memoryHealth.sampleCount, dy.sqliteHealth.checkedAt, dy.startupRecovery.checkedAt], [22, 22, 22]);
  assert.deepEqual(a.calls, { sample: 1, maintain: 1, stop: 0 });
  assert.deepEqual(b.calls, { sample: 1, maintain: 0, stop: 0 });
  a.stability.startupRecovery = null;
  assert.equal((await a.read()).body.diagnostics.startupRecovery, null);
  assert.equal((await b.read()).body.diagnostics.startupRecovery.checkedAt, 22);
});

test('部分诊断组件失效或未装载不影响其他指标，不泄露抛错原文', async t => {
  const fail = () => { throw new Error(error); };
  const read = endpoint(t, {
    stability: { get startupRecovery() { return fail(); }, memoryMonitor: { sampleNow: fail } },
    getLocalVersionInfo: fail, silenceJudge: { getStats: fail },
    slowWorkerPool: { stats: () => ({ slow: { running: 1, key: privateKey } }) },
    extensionManager: { getDiagnostics: () => ({ activePlugins: 3, text: privateText }) },
  });
  const { body, status } = await read();
  assert.equal(status, 200);
  assertPrivate(body);
  const d = body.diagnostics;
  assert.equal(d.startupRecovery, null);
  assert.equal(d.memoryHealth, null);
  assert.equal(d.silenceJudgeStats, null);
  assert.equal(d.version, '');
  assert.deepEqual(d.queueStats.slow, { running: 1 });
  assert.deepEqual(d.pluginStats, { activePlugins: 3 });
});

test('打开诊断不执行恢复操作，管理端权限与可选模块隔离保持生效', async t => {
  let touched = 0;
  const read = endpoint(t, {
    sqliteMemory: { runMaintenance() { touched++; } },
    reminderStore: { list() { touched++; return []; } },
    remoteTaskRunner: { listTasks() { touched++; return []; } },
    extensionManager: { getStats() { throw new Error(error); } },
  });
  for (const headers of [{ 'x-agent-call': '1' }, { 'x-agent-token': 'mock' }]) {
    assert.equal((await read('?maintain=1', headers)).status, 403);
  }
  const { diagnostics } = (await read()).body;
  assert.equal(diagnostics.startupRecovery, null);
  assert.equal(diagnostics.pluginStats, null);
  assert.equal(diagnostics.queueStats, null);
  assert.equal(touched, 0);
  assertPrivate(diagnostics);
});

test('嵌套数据和非法版本号不能通过数字白名单，检查点失败时不报告 WAL 已清理', () => {
  const db = { prepare: sql => sql.includes('quick_check') ? { all: () => [{ quick_check: 'ok' }] }
    : { get: () => { throw new Error(error); } } };
  const sqliteHealth = runSqliteMaintenance(db);
  assert.equal(sqliteHealth.integrityOk, true);
  assert.equal(sqliteHealth.walCheckpointOk, false);
  const sample = { ts: 5, rssMiB: 23, text: privateText, externalMiB: { path: '/tmp/' } };
  const d = buildSanitizedDiagnosticBundle({
    version: privateText, sqliteHealth, recentErrors: [{ domain: privateKey, message: privateText }],
    memoryHealth: { status: privateKey, latest: sample, recentSamples: [sample], warnings: [privateText, 'event_loop_lag:132ms'] },
    pluginStats: { active: privateKey }, silenceJudgeStats: { mode: privateKey, totalEvaluated: privateText },
  });
  assert.deepEqual(d.memoryHealth.latest, { ts: 5, rssMiB: 23 });
  assert.deepEqual(d.memoryHealth.warnings, ['event_loop_lag:132ms']);
  assertPrivate(d);
});

test('控制台区分无数据、检查失败、WAL 忙和成功，旧服务未脱敏内容不能复制', async t => {
  const controls = new Map();
  const document = { getElementById(id) {
    if (!controls.has(id)) controls.set(id, { dataset: {}, style: {}, addEventListener(name, fn) { this[name] = fn; } });
    return controls.get(id);
  } };
  let copied = '', diag = { sqliteHealth: { ok: false, error }, memoryHealth: { status: 'ok' } };
  const browser = {
    document, window: { api: async () => ({ ok: true, diagnostics: diag }) },
    navigator: { clipboard: { writeText: async text => { copied = text; } } },
  };
  for (const [name, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  await import('../public/views/stability-observability.js');
  const click = async id => { controls.get(id).click(); await new Promise(resolve => setImmediate(resolve)); };
  const text = id => controls.get(id).textContent;
  await click('btnOvStabMaintain');
  assert.equal(text('ovStabPlugins'), '暂无数据');
  assert.match(text('ovStabSqlite'), /失败/);
  assert.match(text('ovStabHint'), /失败/);
  await click('btnOvStabCopy');
  assert.equal(copied, '');
  diag = buildSanitizedDiagnosticBundle({ sqliteHealth: { ok: true, walBusy: 1, walCheckpointOk: false }, pluginStats: { enabledCount: 2 } });
  await click('btnOvStabMaintain');
  assert.match(text('ovStabHint'), /清理未完成/);
  assert.equal(text('ovStabPlugins'), '2 个已启用');
  diag = buildSanitizedDiagnosticBundle({ sqliteHealth: { ok: true, walBusy: 0, walCheckpointOk: true } });
  await click('btnOvStabMaintain');
  assert.match(text('ovStabSqlite'), /已清理/);
  await click('btnOvStabCopy');
  assert.deepEqual(JSON.parse(copied), diag);
});
