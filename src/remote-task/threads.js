import {
  cleanRoutingText, normalizeSessionKeyForRouting, normalizeTaskIdToken,
} from '../remote-task-routing.js';

export function ownsTask(task, key, uid) {
  return Boolean(task && uid && normalizeSessionKeyForRouting(task.originKey) === normalizeSessionKeyForRouting(key)
    && String(task.userId || '') === String(uid));
}

// The public number identifies a thread. Queue entries and cancellation handles
// use private turn numbers and cannot be looked up as public thread numbers.
export function scopedThreads(records, key, userId, maxAgeMs, now = Date.now()) {
  const all = new Map();
  for (const t of records) {
    if (!ownsTask(t, key, userId)) continue;
    const id = normalizeTaskIdToken(t.dialogId);
    if (!id) continue;
    if (!all.has(id)) all.set(id, { id, live: [], last: t, head: null });
    const row = all.get(id);
    row.last = t;
    if (t.status === 'running') row.live.push(t);
    // A queued or failed continuation does not replace the latest good parent.
    if (t.archiveConversation || t.status === 'interrupted' || t.phase === 'queued') continue;
    const live = t.status === 'running';
    const recent = now - Number(t.finishedAt || t.lastActivityAt || t.createdAt) <= maxAgeMs;
    if (t.conversationId && (live || (recent && t.status === 'completed'))) row.head = t;
    else if (live && !row.head && !t.parentTaskId) row.head = t;
  }
  return [...all.values()].reverse().sort((a, b) => b.last.createdAt - a.last.createdAt);
}

export function describeThread(row, label) {
  const title = cleanRoutingText(row.last.subject || row.last.taskText, 42);
  const date = new Date(row.last.createdAt).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const state = row.live.length > 1 ? '运行中，另有 ' + (row.live.length - 1) + ' 轮排队'
    : label(row.live[0] || row.last);
  const last = cleanRoutingText(row.last.taskText, 42);
  const detail = row.last.parentTaskId && last && last !== title ? '\n最近要求 · ' + last : '';
  return row.id + ' · ' + title + detail + '\n' + date + ' · ' + state;
}

export function reuseFromThread(row) {
  const p = row.head;
  return {
    taskId: p.taskId, rootTaskId: p.rootTaskId, conversationId: p.conversationId,
    pendingParentTaskId: p.conversationId ? '' : p.taskId,
    subject: p.subject, model: p.model, taintReasons: [...p.taintReasons],
  };
}

export function describeTaskHelp(prefix = '/agy', count = 4) {
  const hint = prefix === '/agy' ? '/agyhelp' : prefix + ' 帮助';
  return [
    (prefix === '/agy' ? 'QQ' : 'AGY') + ' 派活指令速查',
    '新开用命令，接着做就引用。普通聊天不派活。',
    '',
    '【新开与续接】',
    '新建周报 → ' + prefix + ' 做一份周报',
    '继续修改 → 引用周报回执或结果说「加个封面」',
    '找回对话 → ' + prefix + ' resume',
    '最近最多 ' + count + ' 段对话，每段一条，引用哪条就接哪条。',
    '只找 T1 → ' + prefix + ' resumeT1（不重跑）',
    '直接修改 → ' + prefix + ' T1 换成 PDF',
    'T1 是周报的对话号，改多少次都不变。忙时补充会排队。',
    '',
    '【进度与确认】',
    '看进度 → ' + prefix + ' 状态  或  ' + prefix + ' 状态 T1',
    '停止 → ' + prefix + ' 取消 T1  或引用任务回复「取消」',
    '确认 → /答 D1 1（选问题 D1 的第 1 项）',
    '',
    '【文件与模型】',
    '做周报、表格等成品会自动发回原聊天，群里可见。',
    '查日志、改代码只回文字，拿不准时先问。',
    '明确要文件 → ' + prefix + ' --file 做一份日历',
    '每轮限 1 个文件，最大 10 MiB。',
    '临时换模型 → ' + prefix + ' --pro 检查代码',
    '也可用 --flash、--flash_lite 或 --model 模型ID。',
    '再看本表 → ' + hint,
  ].join('\n');
}
