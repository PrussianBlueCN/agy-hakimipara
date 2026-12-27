import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runStartupRecoveryAudit } from '../src/startup-recovery.js';
import { createBridgeStability } from '../src/bridge/lifecycle-and-whale-wiring.js';
import { createReminderStore } from '../src/reminders.js';
import { createRemoteTaskRunner } from '../src/remote-task-runner.js';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createAgyDailySchedule } from '../src/agy-daily-schedule.js';
import { createSemanticAuxClient } from '../src/semantic-backend.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('=== v4.9.2 重启自恢复校验与 SQLite 自检回归测试 ===');

await test('1. 异常重启自恢复：识别宽限期内错过提醒、归档超 24h 陈旧一次性提醒、标记孤儿运行任务', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-recovery-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
    const now = Date.now();
    const removedIds = [];
    const mockReminderStore = {
      list: () => [
        { id: 'r-recent', key: 'qq:private:1001', scheduleType: 'once', nextFireAt: now - 30 * 60_000, message: '记得喝水' },
        { id: 'r-stale', key: 'qq:private:1001', scheduleType: 'once', nextFireAt: now - 48 * 3600_000, message: '前天的旧提醒' },
        { id: 'r-future', key: 'qq:private:1001', scheduleType: 'daily', nextFireAt: now + 3600_000, message: '未来提醒' },
      ],
      remove: (id) => removedIds.push(id),
    };
    const interruptedIds = [];
    const mockRemoteTaskRunner = {
      listTasks: () => [
        { id: 't-orphan-1', originKey: 'qq:private:1001', status: 'running' },
        { id: 't-done-2', originKey: 'qq:private:1001', status: 'completed' },
      ],
      markInterrupted: (id) => interruptedIds.push(id),
    };

    const res = runStartupRecoveryAudit({
      reminderStore: mockReminderStore,
      remoteTaskRunner: mockRemoteTaskRunner,
      sqliteMemory: mem,
      nowMs: now,
    });

    assert.equal(res.ok, true);
    assert.equal(res.sqliteHealth.ok, true);
    assert.equal(res.recoveredMissedReminders.length, 1);
    assert.equal(res.recoveredMissedReminders[0].id, 'r-recent');
    assert.equal(res.expiredStaleRemindersCount, 1);
    assert.deepEqual(removedIds, ['r-stale']);
    assert.equal(res.interruptedTasks.length, 1);
    assert.deepEqual(interruptedIds, ['t-orphan-1']);
    mem.close();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

await test('2. #318 日程兜底分支传递 fixedBackground 且默认角色名不硬编码“猫猫”，语义归纳注入反破壁红线', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-318-'));
  try {
    const sched = createAgyDailySchedule({
      rootDir: tmpDir,
      getRoleName: () => '',
      getRoleText: () => '',
    });
    sched.updateConfig({ enabled: true, fixedBackground: '星际空间站档案馆管理员' });
    const day = sched.getCurrentSlot(Date.parse('2026-12-27T12:00:00+08:00')).day;
    const joined = JSON.stringify(day.slots || []);
    assert.equal(joined.includes('猫猫'), false, '未配置角色名时日程兜底不得硬编码“猫猫”');
    assert.match(joined, /日常起居空间|日常着装/, '配置 fixedBackground 后 ensureDaySync 兜底应走自定义背景文案');

    const capturedPrompts = [];
    const sem = createSemanticAuxClient({
      getConfig: () => ({ enabled: true, backend: 'openai-compatible', openaiBaseUrl: 'http://127.0.0.1:9999/v1', openaiApiKey: 'test', openaiModel: 'm1' }),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedPrompts.push(String(body.messages?.[0]?.content || ''));
        return {
          ok: true,
          async text() {
            return JSON.stringify({ choices: [{ message: { content: '{"summary":"正常近况","facts":[],"relation":"朋友","aliases":[],"tags":[],"jokes":[],"relations":[]}' } }] });
          },
        };
      },
    });
    await sem.consolidateEventsWithLlm({ scope: 'qq:private:1001', roleName: '林晚', events: [{ userId: '1001', nickname: '小王', text: '今天去看展了' }] });
    await sem.consolidateMemberProfileWithLlm({ groupId: 'private', userId: '1001', nickname: '小王', roleName: '林晚', messages: ['今天去看展了'] });
    assert.equal(capturedPrompts.length, 2);
    assert.match(capturedPrompts[0], /反破壁与反元调试红线/);
    assert.match(capturedPrompts[1], /反破壁与反元调试红线/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

await test('只读审计按北京时间识别漏发、跨零点和工作日，排除仍在调度窗口内的提醒', () => {
  const day = 86400000;
  const nowMs = Date.parse('2026-12-21T08:00:00+08:00'); // 周一
  const once = { scheduleType: 'once', date: '2026-12-21', enabled: true, createdAt: nowMs - 8 * day };
  const audit = (items, opts = {}) => runStartupRecoveryAudit({
    nowMs, readOnly: true, reminderStore: { getStartupAuditSnapshot: () => items.map(r => ({ ...once, ...r })) },
    ...opts,
  });
  const result = audit([
    { time: '07:30' },
    { time: '08:00', date: '2026-12-20' },
    { time: '07:59', date: '2026-12-20' },
    { time: '07:55' }, { time: '08:00' }, { time: '08:01' },
    { time: '07:00', createdAt: nowMs - 2000 },
    { time: '07:00', lastTriggeredDate: once.date },
    { time: '07:00', lastTriggeredAt: nowMs - 1500 },
    { time: '07:00', enabled: false }, { time: '91:61' }, { time: '07:00', date: '2026-02-30' },
    { time: '07:54', scheduleType: 'weekdays' },
    { time: '08:30', scheduleType: 'weekdays' },
    { time: '08:30', scheduleType: 'daily' },
    { time: '08:30', scheduleType: 'daily', lastTriggeredDate: '2026-12-20' },
  ]);
  assert.equal(result.expiredStaleRemindersCount, 1);
  assert.deepEqual(result.recoveredMissedReminders.map(r => r.overdueSec), [1800, 86400, 360, 84600]);
  const midnight = audit([{ time: '23:59' }, { time: '23:57' }], {
    nowMs: Date.parse('2026-12-22T00:03:00+08:00'),
  });
  assert.deepEqual(midnight.recoveredMissedReminders, [{ overdueSec: 360 }]);
  const friday = audit([{ time: '08:30', scheduleType: 'weekdays' }], { missedReminderGraceMs: 4 * day });
  assert.deepEqual(friday.recoveredMissedReminders, [{ overdueSec: 3 * 86400 - 1800 }]);
});

await test('只读审计使用真实存储投影，不补发、不删除、不修剪、不返回会话或任务内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-read-only-audit-'));
  try {
    const nowMs = Date.parse('2026-12-21T08:00:00+08:00');
    const privateKey = 'private:10888', privateText = '模拟私密提醒或任务';
    const filePath = path.join(dir, 'reminders.json'), tasksPath = path.join(dir, 'remote-tasks.json');
    const items = ['2026-12-21', '2026-12-18'].map((date, i) => ({
      id: 'r' + i, key: privateKey, message: privateText, scheduleType: 'once', date, time: '07:30',
      createdAt: nowMs - 864000000,
    }));
    const tasks = Array.from({ length: 35 }, (_, i) => ({
      taskId: 'T' + (i + 1), originKey: privateKey, taskText: privateText,
      createdAt: Date.now(), status: i === 0 ? 'running' : i === 1 ? 'completed' : 'queued',
    }));
    const reminderFile = JSON.stringify({ items }), taskFile = JSON.stringify({ tasks });
    fs.writeFileSync(filePath, reminderFile);
    fs.writeFileSync(tasksPath, taskFile);
    let unexpectedCalls = 0;
    const fail = () => { unexpectedCalls++; throw new Error(privateText); };
    const reminderStore = createReminderStore({ filePath });
    const remoteTaskRunner = createRemoteTaskRunner({ stateDir: dir, sendToQQ: fail, fetchImpl: fail });
    const projection = remoteTaskRunner.getStartupAuditSnapshot();
    assert.equal(projection.length, 34);
    assert.equal(projection[0], 'interrupted');
    const logs = [];
    const inputs = { readOnly: true, nowMs, reminderStore, remoteTaskRunner, log: s => logs.push(s) };
    const result = runStartupRecoveryAudit(inputs);
    assert.deepEqual(runStartupRecoveryAudit(inputs), result);
    assert.equal(result.ok, true);
    assert.deepEqual(result.recoveredMissedReminders, [{ overdueSec: 1800 }]);
    assert.equal(result.expiredStaleRemindersCount, 1);
    assert.equal(result.interruptedTasks.length, 34);
    assert.equal(unexpectedCalls, 0);
    assert.deepEqual(remoteTaskRunner.getStartupAuditSnapshot(), projection);
    const data = JSON.stringify([result, logs, projection, reminderStore.getStartupAuditSnapshot()]);
    for (const word of [privateText, privateKey, 'taskId', 'taskText', 'originKey', 'subject']) assert.equal(data.includes(word), false);
    assert.equal(fs.readFileSync(filePath, 'utf8'), reminderFile);
    assert.equal(fs.readFileSync(tasksPath, 'utf8'), taskFile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('生产启动显式只读，投影缺失或失败时不回退到可能写入的 getter', () => {
  let calls = 0;
  const forbidden = () => { calls++; return []; };
  const runtime = createBridgeStability({ sqliteMemory: { runMaintenance: () => ({ ok: true }), close() {} } });
  try {
    runtime.start({
      reminderStore: { list: forbidden, remove: forbidden, disable: forbidden },
      remoteTaskRunner: {
        getStartupAuditSnapshot() { throw new Error('不得回显'); },
        listTasks: forbidden, getStatusSnapshot: forbidden, markInterrupted: forbidden,
      },
    });
    assert.equal(runtime.startupRecovery.ok, false);
    assert.equal(runtime.startupRecovery.sqliteHealth.ok, true);
    assert.doesNotMatch(JSON.stringify(runtime.startupRecovery), /不得回显/);
    assert.equal(calls, 0);
  } finally { runtime.close(); }
});

console.log(`=== 完成：${passed} 项通过 ===`);
