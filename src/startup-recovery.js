// @ts-check
import { evaluateDueReminders, getBeijingDateTimeParts, normalizeReminderDate, normalizeReminderTime } from './reminders.js';

const DEFAULT_MISSED_REMINDER_GRACE_MS = 24 * 3600_000;
const interruptedStatuses = new Set(['running', 'queued', 'in_progress', 'interrupted', 'interrupted_on_restart']);

// 仅用于兼容上游显式恢复接口。生产桥接选择只读分支，不能从诊断页面触发此操作。
function recoverLegacyRecords(reminderStore, remoteTaskRunner, nowMs, graceMs) {
  const recoveredMissedReminders = [];
  const expiredStaleReminders = [];
  const interruptedTasks = [];

  // 1) 扫描挂起提醒
  if (reminderStore && typeof reminderStore.list === 'function') {
    const items = reminderStore.list() || [];
    for (const r of items) {
      if (!r || r.enabled === false || r.completed === true) continue;
      const fireAt = Number(r.nextFireAt ?? r.fireAt ?? 0);
      if (!Number.isFinite(fireAt) || fireAt <= 0 || fireAt > nowMs) continue;
      const overdueMs = nowMs - fireAt;
      if (overdueMs <= graceMs) {
        recoveredMissedReminders.push({
          id: String(r.id || ''),
          key: String(r.key || r.sessionKey || ''),
          message: String(r.message || '').slice(0, 80),
          overdueSec: Math.round(overdueMs / 1000),
        });
      } else if (String(r.scheduleType || r.type || '').toLowerCase() === 'once') {
        expiredStaleReminders.push(String(r.id || ''));
        if (typeof reminderStore.remove === 'function') {
          try { reminderStore.remove(r.id); } catch {}
        } else if (typeof reminderStore.disable === 'function') {
          try { reminderStore.disable(r.id); } catch {}
        }
      }
    }
  }

  // 2) 扫描未完成孤儿任务
  if (remoteTaskRunner) {
    const tasks = typeof remoteTaskRunner.listTasks === 'function'
      ? (remoteTaskRunner.listTasks() || [])
      : (Array.isArray(remoteTaskRunner.tasks) ? remoteTaskRunner.tasks : []);
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue;
      const st = String(task.status || '').toLowerCase();
      if (st === 'running' || st === 'queued' || st === 'in_progress') {
        interruptedTasks.push({
          id: String(task.id || task.taskId || ''),
          originKey: String(task.originKey || ''),
          prevStatus: st,
        });
        if (typeof remoteTaskRunner.markInterrupted === 'function') {
          try { remoteTaskRunner.markInterrupted(task.id || task.taskId, 'interrupted_on_restart'); } catch {}
        } else {
          task.status = 'interrupted_on_restart';
          task.interruptedAt = nowMs;
        }
      }
    }
  }
  return { recoveredMissedReminders, expiredStaleRemindersCount: expiredStaleReminders.length, interruptedTasks, ok: true };
}

// 每条周期提醒只观察最近一期。正常调度仍有机会触发的提醒不算漏发。
function missedOccurrence(r, nowMs) {
  if (!r?.enabled || !['once', 'daily', 'weekdays'].includes(r.scheduleType)) return 0;
  const time = normalizeReminderTime(r.time);
  if (!time || evaluateDueReminders([r], nowMs).dueItems.length) return 0;
  const once = r.scheduleType === 'once';
  // 周一早晨还未到点时最近一期工作日落在上周五。
  for (let offset = 0; offset <= (once ? 0 : 3); offset++) {
    const day = getBeijingDateTimeParts(nowMs - offset * 86_400_000);
    if (r.scheduleType === 'weekdays' && (day.weekday === 0 || day.weekday === 6)) continue;
    const date = once ? normalizeReminderDate(r.date) : day.dateStr;
    if (!date) return 0;
    const at = Date.parse(date + 'T' + time + ':00+08:00');
    if (at > nowMs) continue;
    if (r.createdAt >= at + 60_000 || r.lastTriggeredDate === date || r.lastTriggeredAt >= at) return 0;
    return at;
  }
  return 0;
}

// list() 会尝试写盘，getStatusSnapshot() 会修剪历史。投影不可用时不回退到这些接口。
function inspectStartupRecords(reminderStore, remoteTaskRunner, nowMs, graceMs) {
  const recoveredMissedReminders = [];
  const interruptedTasks = [];
  let expiredStaleRemindersCount = 0;
  let ok = true;
  if (reminderStore) {
    try {
      const reminders = reminderStore.getStartupAuditSnapshot?.();
      if (!Array.isArray(reminders)) ok = false;
      else for (const r of reminders) {
        const at = missedOccurrence(r, nowMs);
        if (!at) continue;
        const overdueMs = nowMs - at;
        if (overdueMs <= graceMs) recoveredMissedReminders.push({ overdueSec: Math.round(overdueMs / 1000) });
        else if (r.scheduleType === 'once') expiredStaleRemindersCount++;
      }
    } catch { ok = false; }
  }
  if (remoteTaskRunner) {
    try {
      const statuses = remoteTaskRunner.getStartupAuditSnapshot?.();
      if (!Array.isArray(statuses)) ok = false;
      else for (const status of statuses) {
        if (interruptedStatuses.has(status)) interruptedTasks.push({ prevStatus: status });
      }
    } catch { ok = false; }
  }
  return { recoveredMissedReminders, expiredStaleRemindersCount, interruptedTasks, ok };
}

export function runStartupRecoveryAudit({
  readOnly = false,
  reminderStore = null,
  remoteTaskRunner = null,
  sqliteMemory = null,
  nowMs = Date.now(),
  missedReminderGraceMs = DEFAULT_MISSED_REMINDER_GRACE_MS,
  log = () => {},
} = {}) {
  const graceMs = Math.max(60_000, Number(missedReminderGraceMs) || DEFAULT_MISSED_REMINDER_GRACE_MS);
  const records = readOnly
    ? inspectStartupRecords(reminderStore, remoteTaskRunner, nowMs, graceMs)
    : recoverLegacyRecords(reminderStore, remoteTaskRunner, nowMs, graceMs);

  // 3) SQLite 启动自检
  let sqliteHealth = null;
  if (sqliteMemory && typeof sqliteMemory.runMaintenance === 'function') {
    try {
      sqliteHealth = sqliteMemory.runMaintenance();
    } catch (err) {
      sqliteHealth = { ok: false, integrityOk: false, error: String(err?.message ?? err) };
    }
  }

  const { recoveredMissedReminders, expiredStaleRemindersCount, interruptedTasks } = records;
  if (!records.ok) log('[startup-recovery] 部分启动审计数据不可用，未尝试修改提醒或任务。');
  if (recoveredMissedReminders.length || expiredStaleRemindersCount || interruptedTasks.length) {
    log(
      (readOnly ? '[startup-recovery] 只读统计，未补发或修改记录。' : '[startup-recovery] 启动恢复检查完成。')
      + `可能错过的提醒 ${recoveredMissedReminders.length} 条，过期单次提醒 ${expiredStaleRemindersCount} 条，`
      + `未完成或已中断的任务记录 ${interruptedTasks.length} 条`,
    );
  }
  return {
    ...records,
    checkedAt: nowMs,
    ok: records.ok && (sqliteHealth ? Boolean(sqliteHealth.ok) : true),
    sqliteHealth,
  };
}
