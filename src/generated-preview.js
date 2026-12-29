import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sniffImage } from './media-normalize.js';
import { requestText } from './flow-options.js';
import { sessionSendConfig } from './send-limits.js';
import { captionAlreadySent, captureImageCaptionTurn, selectImageCaption } from './image-caption-policy.js';
import { evaluateContinuationRateLimit, prepareOutboundV2Messages } from './bridge/outbound-reply-pipeline.js';

const receipts = new Map();
const authorizedTasks = new Map();
const wakeOrigins = new WeakMap();
const pendingCallTasks = new Map();
let nextTaskSeq = 1;
export const GENERATED_IMAGE_TASK_TTL_MS = 10 * 60000;
const lifetime = GENERATED_IMAGE_TASK_TTL_MS;
const EXPIRED_TASK_RETENTION_MS = 60 * 60000;

export function normalizeGeneratedTaskSessionKey(rawKey) {
  const s = String(rawKey ?? '').trim();
  if (!s) return '';
  return s.replace(/^qq:(?=(?:group|private):)/i, '');
}

function canonicalDirSafe(dirPath) {
  const clean = path.resolve(String(dirPath || ''));
  try {
    return fs.existsSync(clean) ? fs.realpathSync(clean) : clean;
  } catch {
    return clean;
  }
}

function hasNoUserSymlinkInChain(absFile) {
  try {
    const st = fs.lstatSync(absFile);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return null;
    let cur = path.dirname(absFile);
    for (let depth = 0; depth < 5 && cur; depth += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) break;
      const dst = fs.lstatSync(cur);
      if (dst.isSymbolicLink()) return null;
      cur = parent;
    }
    const realFile = fs.realpathSync(absFile);
    const rst = fs.lstatSync(realFile);
    if (!rst.isFile() || rst.isSymbolicLink() || rst.nlink !== 1) return null;
    if (path.basename(realFile).toLowerCase() !== path.basename(absFile).toLowerCase()) return null;
    return { stat: rst, realFile };
  } catch {
    return null;
  }
}

function regular(file, now, maxBytes = 4 * 1024 * 1024, ttlMs = lifetime) {
  const resolved = hasNoUserSymlinkInChain(path.resolve(String(file || '')));
  if (!resolved) return null;
  const s = resolved.stat;
  return s.size <= maxBytes && now + 1000 >= s.mtimeMs && now - s.mtimeMs <= ttlMs ? s : null;
}

function pruneAuthorizedTasks(now = Date.now()) {
  let total = 0;
  for (const [k, list] of authorizedTasks) {
    const kept = list.filter((t) => now - t.authorizedAt <= EXPIRED_TASK_RETENTION_MS);
    if (kept.length === 0) {
      authorizedTasks.delete(k);
    } else {
      authorizedTasks.set(k, kept.slice(-16));
      total += Math.min(16, kept.length);
    }
  }
  while (total > 256 && authorizedTasks.size > 0) {
    const oldestKey = authorizedTasks.keys().next().value;
    const removed = authorizedTasks.get(oldestKey)?.length || 0;
    authorizedTasks.delete(oldestKey);
    total -= removed;
  }
}

export function authorizeGeneratedImageTask({
  key,
  requesterUserId = '',
  requesterUserIds = [],
  imageOrigins = [],
  conversationId = '',
  files = [],
  now = Date.now(),
  ttlMs = GENERATED_IMAGE_TASK_TTL_MS,
} = {}) {
  const normKey = normalizeGeneratedTaskSessionKey(key);
  if (!normKey) return null;
  pruneAuthorizedTasks(now);
  const reqIds = [...new Set(
    [requesterUserId, ...(Array.isArray(requesterUserIds) ? requesterUserIds : [])]
      .map((u) => String(u ?? '').trim())
      .filter(Boolean),
  )];
  const safeTtl = Number(ttlMs) > 0 ? Math.round(Number(ttlMs)) : GENERATED_IMAGE_TASK_TTL_MS;
  const list = authorizedTasks.get(normKey) || [];
  // A new wake of the very same QQ request must not displace its unsent
  // artifact or extend the original ten-minute recovery window.
  let signature;
  if (Array.isArray(imageOrigins) && imageOrigins.length && /^(group|private):/.test(normKey) && !files?.length &&
      imageOrigins.every(([uid, id]) => reqIds.includes(uid) && /^-?[1-9]\d*$/.test(id)) &&
      reqIds.every(uid => imageOrigins.some(([sender]) => uid === sender))) {
    // Bind pairs, not separate sets. Reordered senders must not gain each
    // other's privileges, nor can a replay supersede a newer request.
    signature = JSON.stringify(imageOrigins.slice().sort());
    const latest = reqIds.map(uid => list.findLast(t => t.requesterSet.has(uid)));
    const last = latest[0];
    if (last && latest.every(t => t === last) && wakeOrigins.get(last) === signature &&
        now >= last.authorizedAt && now < last.expiresAt) return last;
  }
  const fileSet = new Set();
  for (const f of (Array.isArray(files) ? files : [])) {
    const clean = String(f ?? '').trim();
    if (!clean) continue;
    try {
      fileSet.add(fs.existsSync(clean) ? fs.realpathSync(clean) : path.resolve(clean));
    } catch {
      fileSet.add(path.resolve(clean));
    }
  }
  const generatedId = `imgtask_${now}_${nextTaskSeq++}`;
  const task = {
    id: generatedId,
    taskId: generatedId,
    key: normKey,
    requesterSet: new Set(reqIds),
    conversationId: String(conversationId ?? '').trim(),
    authorizedAt: now,
    expiresAt: now + safeTtl,
    ttlMs: safeTtl,
    files: fileSet,
  };
  if (signature) wakeOrigins.set(task, signature);
  list.push(task);
  authorizedTasks.set(normKey, list.slice(-16));
  return task;
}

export function bindGeneratedArtifactToTask(file, key, {
  requesterUserId = '',
  requesterUserIds = [],
  taskId = '',
  now = Date.now(),
} = {}) {
  const normKey = normalizeGeneratedTaskSessionKey(key);
  const cleanFile = String(file ?? '').trim();
  if (!normKey || !cleanFile) return null;
  let realFile = cleanFile;
  try {
    if (fs.existsSync(cleanFile)) realFile = fs.realpathSync(cleanFile);
  } catch {}
  const list = authorizedTasks.get(normKey) || [];
  if (list.length === 0) return null;
  const existing = list.find((t) => t.files.has(realFile));
  if (existing) return existing;
  const activeList = list.filter((t) => now <= t.expiresAt && now + 1000 >= t.authorizedAt);
  if (activeList.length === 0) return null;
  const reqIds = [...new Set([requesterUserId, ...(Array.isArray(requesterUserIds) ? requesterUserIds : [])].map((u) => String(u ?? '').trim()).filter(Boolean))];
  const cleanTid = String(taskId ?? '').trim();
  let targetTask = cleanTid ? (activeList.find((t) => t.id === cleanTid || t.taskId === cleanTid) || null) : null;
  if (!targetTask && reqIds.length > 0) {
    targetTask = activeList.findLast((t) => reqIds.some((uid) => t.requesterSet.has(uid))) || null;
  }
  if (!targetTask) targetTask = activeList[activeList.length - 1];
  targetTask.files.add(realFile);
  const stat = regular(realFile, now, 16 * 1024 * 1024, lifetime);
  if (stat && !receipts.has(realFile)) {
    const effReq = reqIds.length > 0 ? new Set(reqIds) : (targetTask.requesterSet.size > 0 ? new Set(targetTask.requesterSet) : null);
    receipts.set(realFile, {
      key: normKey,
      at: now,
      bound: true,
      dev: stat.dev,
      ctime: stat.ctimeMs,
      ino: stat.ino,
      mtime: stat.mtimeMs,
      size: stat.size,
      taskId: targetTask.id,
      requesterSet: effReq,
    });
    if (receipts.size > 128) receipts.delete(receipts.keys().next().value);
  }
  return targetTask;
}

// A failed studio send may be recovered only by a later, explicit request from
// the same QQ user. The route decides whether the original was definitely unsent.
export function createUndeliveredStudioImages() {
  const pending = new Map();
  const messageIds = new WeakMap();
  const maxBytes = 32 * 1024 * 1024;
  let total = 0;

  function identity({ key, requesterUserId, requestMessageId }) {
    const session = normalizeGeneratedTaskSessionKey(key);
    const uid = String(requesterUserId ?? '').trim();
    const mid = String(requestMessageId ?? '').trim();
    if (!/^(?:group|private):[1-9]\d*$/.test(session) || !/^[1-9]\d*$/.test(uid) ||
        (session.startsWith('private:') && session !== 'private:' + uid)) return null;
    const tasks = authorizedTasks.get(session) || [];
    const task = tasks.findLast(t => t.requesterSet.has(uid));
    // A delayed duplicate of an earlier QQ request cannot claim a newer image.
    const duplicate = tasks.some(t => messageIds.get(t)?.get(uid)?.includes(mid));
    return { session, uid, mid, task, slot: session + ':' + uid, duplicate };
  }

  function drop(slot) {
    const entry = pending.get(slot);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.watch?.signal?.removeEventListener('abort', entry.onRecall);
    total -= entry.bytes.length;
    pending.delete(slot);
  }

  function keep(input = {}) {
    const id = identity(input);
    if (!id?.task || id.duplicate || !/^-?[1-9]\d*$/.test(id.mid)) return false;
    const { session, uid, mid, task, slot } = id;
    const now = Date.now();
    const expires = Math.min(task.expiresAt, task.authorizedAt + lifetime);
    if (now < task.authorizedAt || now >= expires || (input.taskId && input.taskId !== task.id) ||
        messageIds.get(task)?.has(uid)) return false;
    try {
      if (!path.isAbsolute(input.file)) return false;
      const found = hasNoUserSymlinkInChain(input.file);
      if (!found || found.realFile !== path.resolve(input.file)) return false;
      const { realFile, stat } = found;
      const dir = path.dirname(realFile);
      const ext = path.extname(realFile).toLowerCase();
      const receipt = receipts.get(realFile);
      if (path.basename(dir) !== 'codex-out' || path.basename(path.dirname(dir)) !== 'cat-workspace' ||
          !/^\.(?:png|jpe?g|webp)$/.test(ext) || !task.files.has(realFile) ||
          !receipt?.bound || receipt.key !== session || receipt.taskId !== task.id ||
          receipt.requesterSet?.size !== 1 || !receipt.requesterSet.has(uid) ||
          stat.size > maxBytes / 2 || !stat.size) return false;
      const matches = s => s.isFile() && s.nlink === 1 && receipt.dev === s.dev && receipt.ino === s.ino &&
        receipt.ctime === s.ctimeMs && receipt.mtime === s.mtimeMs && receipt.size === s.size;
      if (!matches(stat)) return false;
      const parent = fs.statSync(dir);
      const fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let bytes;
      try {
        if (!matches(fs.fstatSync(fd))) return false;
        bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size || !matches(fs.fstatSync(fd))) return false;
      } finally { fs.closeSync(fd); }
      const info = sniffImage(bytes);
      if (!info || info.format !== ext.slice(1).replace(/^jpg$/, 'jpeg') ||
          info.width * info.height > 16000000 || Date.now() >= expires) return false;
      drop(slot);
      while (total + bytes.length > maxBytes || pending.size >= 64) drop(pending.keys().next().value);
      const seen = messageIds.get(task) || new Map();
      messageIds.set(task, seen.set(uid, [mid]));
      const timer = setTimeout(drop, expires - Date.now(), slot);
      timer.unref();
      const onRecall = () => drop(slot);
      const { watch, seq } = input;
      pending.set(slot, { task, bytes, dir, parent, ext, expires, timer, watch, onRecall, seq, savedAt: now,
        recordDelivery: input.recordDelivery });
      total += bytes.length;
      watch?.signal?.addEventListener('abort', onRecall, { once: true });
      return true;
    } catch { return false; }
  }

  function take(input = {}) {
    const id = identity(input);
    const entry = id && pending.get(id.slot);
    if (!entry || id.duplicate || !/^-?[1-9]\d*$/.test(id.mid)) return null;
    // An old request, even from the same user, cannot claim a later failed delivery.
    if ((entry.seq > 0 && !(Number(input.seq) > entry.seq)) ||
        (input.receivedAt != null && Number(input.receivedAt) < entry.savedAt)) return null;
    const { task, dir, parent, ext, bytes } = entry;
    // Consume before writing. A concurrent resend must never race this one.
    drop(id.slot);
    if (id.task !== task || Date.now() < task.authorizedAt || Date.now() >= entry.expires || entry.watch?.withdrawn()) return null;
    messageIds.get(task).get(id.uid).push(id.mid);
    const file = path.join(dir, 'resend_' + randomUUID() + ext);
    let owned;
    function cleanup() {
      if (!owned) return;
      task.files.delete(file);
      receipts.delete(file);
      try {
        const current = fs.lstatSync(file);
        if (owned.ino === current.ino && owned.dev === current.dev && owned.ctimeMs === current.ctimeMs &&
            fs.realpathSync(file) === file) fs.unlinkSync(file);
      } catch {}
      owned = null;
    }
    try {
      const current = fs.lstatSync(dir);
      if (!current.isDirectory() || fs.realpathSync(dir) !== dir ||
          current.dev !== parent.dev || current.ino !== parent.ino) return null;
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeFileSync(fd, bytes); }
      finally {
        try { owned = fs.fstatSync(fd); } finally { fs.closeSync(fd); }
      }
      const restored = hasNoUserSymlinkInChain(file);
      if (Date.now() >= entry.expires || restored?.realFile !== file ||
          restored.stat.dev !== owned.dev || restored.stat.ino !== owned.ino ||
          restored.stat.size !== bytes.length || restored.stat.ctimeMs !== owned.ctimeMs ||
          bindGeneratedArtifactToTask(file, id.session, { requesterUserId: id.uid, taskId: task.id }) !== task) {
        cleanup();
        return null;
      }
      return { file, cleanup, assertCurrent: entry.watch?.assertCurrent, recordDelivery: entry.recordDelivery };
    } catch { cleanup(); return null; }
  }
  return { keep, take, clear: input => drop(identity(input || {})?.slot) };
}

function extractTaskMeta(meta = {}, now = Date.now()) {
  const activeTask = meta?.activeTask && meta.activeTask.expiresAt >= now ? meta.activeTask : null;
  const validLease = meta?.lease && meta.lease.expiresAt >= now ? meta.lease : null;
  const metaTaskId = String(meta?.taskId || activeTask?.taskId || validLease?.imageTaskId || '').trim();
  const explicitReqIds = [meta?.requesterUserId, ...(Array.isArray(meta?.requesterUserIds) ? meta.requesterUserIds : [])]
    .map((u) => String(u ?? '').trim())
    .filter(Boolean);
  const fallbackReqIds = explicitReqIds.length > 0
    ? explicitReqIds
    : (Array.isArray(activeTask?.requesterUserIds) && activeTask.requesterUserIds.length > 0
      ? activeTask.requesterUserIds
      : (Array.isArray(validLease?.imageGenUserIds) ? validLease.imageGenUserIds : []));
  const reqIds = [...new Set(fallbackReqIds.map((u) => String(u ?? '').trim()).filter(Boolean))];
  return { metaTaskId, reqIds, strictBinding: meta?.strictBinding === true };
}

export function rememberGeneratedCallTask(callKey, meta = {}, now = Date.now()) {
  const cleanKey = String(callKey ?? '').trim();
  if (!cleanKey) return;
  const { metaTaskId, reqIds } = extractTaskMeta(meta, now);
  pendingCallTasks.set(cleanKey, {
    taskId: metaTaskId,
    requesterUserIds: reqIds,
    strictBinding: true,
    at: now,
  });
  while (pendingCallTasks.size > 256) {
    const oldest = pendingCallTasks.keys().next().value;
    pendingCallTasks.delete(oldest);
  }
}

export function takeGeneratedCallTask(callKey) {
  const cleanKey = String(callKey ?? '').trim();
  if (!cleanKey) return null;
  const entry = pendingCallTasks.get(cleanKey) || null;
  if (entry) pendingCallTasks.delete(cleanKey);
  return entry;
}

// Only the native generator's successful tool result may grant a workspace receipt.
export function recordGenerated(root, key, output, now = Date.now(), meta = {}) {
  const normKey = normalizeGeneratedTaskSessionKey(key);
  if (!root || !normKey || typeof output !== 'string') return;
  const dir = path.resolve(root, 'cat-workspace');
  const normalized = output.slice(0, 8192).replace(/\\+/g, '/');
  const candidateFiles = new Set();
  for (const match of normalized.matchAll(/cat-workspace\/([\w.-]+\.(?:png|jpe?g|gif|webp))(?=$|[\s"'<>),\]])/gi)) {
    const file = path.join(dir, match[1]);
    if (normalized.includes(file.replaceAll('\\', '/'))) candidateFiles.add(file);
  }
  for (const match of normalized.matchAll(/([^\0\s"'<>()\[\]]+\/\.gemini\/antigravity[^\/]*\/brain\/[\w-]+\/[\w.-]+\.(?:png|jpe?g|gif|webp))(?=$|[\s"'<>),\]])/gi)) {
    candidateFiles.add(path.resolve(match[1]));
  }
  const { metaTaskId, reqIds, strictBinding } = extractTaskMeta(meta, now);
  const activeList = (authorizedTasks.get(normKey) || [])
    .filter((t) => now <= t.expiresAt && now + 1000 >= t.authorizedAt);
  const distinctActiveRequesters = new Set();
  for (const t of activeList) {
    if (t.requesterSet.size === 0) distinctActiveRequesters.add('*');
    else for (const uid of t.requesterSet) distinctActiveRequesters.add(uid);
  }
  const hasConcurrentMultiUser = distinctActiveRequesters.size > 1;
  let targetTask = null;
  if (metaTaskId) {
    targetTask = activeList.find((t) => t.id === metaTaskId) || null;
  } else if (reqIds.length > 0) {
    targetTask = activeList.findLast((t) => reqIds.some((uid) => t.requesterSet.has(uid)))
      || (!hasConcurrentMultiUser ? activeList.findLast((t) => t.requesterSet.size === 0) : null)
      || null;
  } else if (!strictBinding && activeList.length > 0) {
    targetTask = activeList[activeList.length - 1];
  }
  const effectiveTaskId = targetTask?.id || metaTaskId || '';
  const effectiveReqIds = reqIds.length > 0
    ? reqIds
    : (targetTask?.requesterSet?.size ? [...targetTask.requesterSet] : []);
  for (const file of candidateFiles) {
    try {
      const stat = regular(file, now, 16 * 1024 * 1024, lifetime);
      if (!stat) continue;
      const realFile = fs.realpathSync(file);
      receipts.set(realFile, {
        key: normKey,
        at: now,
        ino: stat.ino,
        mtime: stat.mtimeMs,
        size: stat.size,
        taskId: effectiveTaskId,
        requesterSet: effectiveReqIds.length ? new Set(effectiveReqIds) : null,
        strictUnbound: Boolean((strictBinding || hasConcurrentMultiUser) && !effectiveTaskId && effectiveReqIds.length === 0),
      });
      if (receipts.size > 128) receipts.delete(receipts.keys().next().value);
      if (targetTask) {
        targetTask.files.add(realFile);
      }
    } catch {}
  }
}

export function generatedPreview(file, key, roots, conversation, now = Date.now()) {
  const normKey = normalizeGeneratedTaskSessionKey(key);
  const s = regular(file, now);
  const realFile = s ? fs.realpathSync(file) : '';
  const item = (realFile && receipts.get(realFile)) || receipts.get(file);
  const own = Boolean(realFile && conversation && /^[\w-]+$/.test(conversation) &&
    roots.some((root) => path.dirname(realFile) === canonicalDirSafe(path.resolve(root, conversation))));
  if (!s || !(own || (item && item.key === normKey && now - item.at <= lifetime &&
    item.ino === s.ino && item.mtime === s.mtimeMs))) throw new Error('未找到当前会话近期的生图记录');
  const buf = fs.readFileSync(realFile);
  const info = sniffImage(buf);
  if (!info || !(info.width > 0 && info.height > 0 && info.width * info.height <= 16000000) ||
      path.extname(file).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg') !== info.format) throw new Error('无效图片');
  return { previewOnly: true, mimeType: 'image/' + info.format, data: buf.toString('base64') };
}

export function verifyGeneratedImageResend({
  file = '',
  key = '',
  requesterUserIds = [],
  isOwner = false,
  brainRoots = [],
  conversationId = '',
  now = Date.now(),
} = {}) {
  const normKey = normalizeGeneratedTaskSessionKey(key);
  if (!normKey) {
    return { allowed: false, status: 403, code: 'resend_invalid_session', error: '补发成图拦截：无效的会话标识' };
  }
  const reqIds = [...new Set(
    (Array.isArray(requesterUserIds) ? requesterUserIds : [requesterUserIds])
      .map((u) => String(u ?? '').trim())
      .filter(Boolean),
  )];
  const isGroup = /(?:^|:)group:/i.test(normKey);
  const sessionTasks = authorizedTasks.get(normKey) || [];
  if (sessionTasks.length === 0) {
    return {
      allowed: false,
      status: 403,
      code: 'resend_no_matching_task',
      error: '补发成图拦截：当前会话没有已授权的近期生图任务，无法仅凭补发指令直接投递图片；请先明确描述想要画的内容。',
    };
  }
  const activeTasks = sessionTasks.filter((t) => now <= t.expiresAt && now + 1000 >= t.authorizedAt);
  if (activeTasks.length === 0) {
    return {
      allowed: false,
      status: 403,
      code: 'resend_task_expired',
      error: '补发成图拦截：当前会话关联的生图任务已过期（超过 10 分钟有效期），请重新发起明确的画图请求。',
    };
  }
  const requesterMatched = activeTasks.filter((t) => {
    if (isOwner) return true;
    if (!isGroup && t.requesterSet.size === 0) return true;
    if (reqIds.length === 0 || t.requesterSet.size === 0) return false;
    return reqIds.some((uid) => t.requesterSet.has(uid));
  });
  if (requesterMatched.length === 0) {
    return {
      allowed: false,
      status: 403,
      code: 'resend_requester_mismatch',
      error: '补发成图拦截：仅允许原画图请求者本人要求补发该成图，其他群成员插话不能触发补发。',
    };
  }

  if (!file) {
    return { allowed: true, status: 200, code: 'ok', error: '' };
  }

  const resolvedTarget = hasNoUserSymlinkInChain(path.resolve(String(file || '')));
  if (!resolvedTarget) {
    const existsOnDisk = (() => { try { return fs.existsSync(file); } catch { return false; } })();
    return {
      allowed: false,
      status: 403,
      code: 'resend_unbound_artifact',
      error: existsOnDisk ? '补发成图拦截：目标文件不是有效的成图实体文件。' : '补发成图拦截：未找到待补发的有效成图文件。',
    };
  }
  const { realFile, stat } = resolvedTarget;
  const maxTtl = Math.max(...requesterMatched.map((t) => t.ttlMs || lifetime), lifetime);
  if (now - stat.mtimeMs > maxTtl || now + 2000 < stat.mtimeMs) {
    return {
      allowed: false,
      status: 403,
      code: 'resend_task_expired',
      error: '补发成图拦截：目标成图文件已超过有效期（10 分钟），请重新发起画图请求。',
    };
  }

  const item = receipts.get(realFile) || receipts.get(file);
  const matchedTaskIds = new Set(requesterMatched.map((t) => t.id).filter(Boolean));
  const receiptStatMatches = Boolean(
    item
    && item.key === normKey
    && now - item.at <= maxTtl
    && item.ino === stat.ino
    && item.mtime === stat.mtimeMs,
  );
  if (receiptStatMatches && !isOwner) {
    const taskMismatch = Boolean(item.taskId && !matchedTaskIds.has(item.taskId));
    const requesterMismatch = Boolean(item.requesterSet?.size && !reqIds.some((uid) => item.requesterSet.has(uid)));
    const unboundGroupReceipt = Boolean(item.strictUnbound || (isGroup && !item.taskId && !item.requesterSet?.size));
    if (taskMismatch || requesterMismatch || unboundGroupReceipt) {
      return {
        allowed: false,
        status: 403,
        code: 'resend_unbound_artifact',
        error: '补发成图拦截：目标图片属于同群其他成员或未绑定任务的生图产物，禁止跨用户补发。',
      };
    }
  }
  const receiptBound = Boolean(
    receiptStatMatches
    && (
      isOwner
      || (
        (!item.taskId || matchedTaskIds.has(item.taskId))
        && (!item.requesterSet?.size || reqIds.some((uid) => item.requesterSet.has(uid)))
      )
    ),
  );
  const explicitOwners = sessionTasks.filter((t) => t.files.has(realFile));
  let taskBound = false;
  if (explicitOwners.length > 0) {
    taskBound = explicitOwners.some((t) => requesterMatched.includes(t));
  }

  if (!receiptBound && !taskBound) {
    return {
      allowed: false,
      status: 403,
      code: 'resend_unbound_artifact',
      error: '补发成图拦截：目标图片未绑定到当前会话中对应请求者的已授权生图任务回执，禁止按时间推测补发。',
    };
  }
  return { allowed: true, status: 200, code: 'ok', error: '' };
}

// Snapshot the request before the potentially long generation. Invoke the
// returned function only after the image transport has acknowledged delivery.
export function bindImageCaption(ctx, { canonicalKey, key, kind, id, body, st, agentToken, instruction, resendOnly }) {
  const claim = captureImageCaptionTurn(st, agentToken);
  const currentText = () => requestText(body, st?.unread) || requestText(body, st?.recentMessages);
  const source = instruction ?? currentText();
  const suppressed = { captionSuppressed: true };
  return async () => {
    try {
      if (!claim() || !source || currentText() !== source) return suppressed;
      const caption = selectImageCaption({
        instruction: source, resendOnly: resendOnly || body.resendOnly === true, rawCaption: body.caption,
        kind, hasKnownTokenFragment: ctx.hasKnownTokenFragment,
      });
      if (caption === null) return suppressed;
      if (!caption) return {};
      if (captionAlreadySent(st, caption)) return suppressed;
      const sent = await sendImageCaptionIfAny(ctx, { canonicalKey, key, kind, id, st, rawCaption: caption });
      return sent ? { captionSent: true } : suppressed;
    } catch {
      return suppressed;
    }
  };
}

/** 配文遵守普通出站文字审核。失败不回滚图片，也不把待发文案或错误载荷写到日志。 */
export async function sendImageCaptionIfAny(ctx, { canonicalKey, key, kind, id, st, rawCaption }) {
  if (!rawCaption || typeof ctx.sendMessagesV2 !== 'function') return false;
  try {
    // 图片已送达。静默或权限状态不可用时仅放弃配文，保留成功回执。
    if (ctx.cfg?.socialV2?.enabled === false || ctx.socialV2?.paused || ctx.shouldBlockSilentReply?.(canonicalKey)
        || ctx.v2SessionAllowed?.(canonicalKey) === false || ctx.v2ToolEnabled?.('sendMessage') === false) return false;
    const sendCfg = sessionSendConfig(ctx.cfg, canonicalKey, ctx.isOwnerChatSessionKey);
    const prepared = prepareOutboundV2Messages({
      rawMessages: [rawCaption], st, socialV2Cfg: { ...ctx.cfg?.socialV2, send: sendCfg },
      hasKnownTokenFragment: ctx.hasKnownTokenFragment,
    });
    if (!prepared.ok || prepared.messages.length !== 1 || prepared.messages[0] !== rawCaption) return false;
    const now = Date.now();
    const times = st ? (st.sendTimes ??= []) : [];
    if (!evaluateContinuationRateLimit({
      sendTimes: times, now, maxPerMin: sendCfg.maxSendPerMinute, maxPerHr: sendCfg.maxSendPerHour, requestedCount: 1,
    }).allowed) return false;
    if (kind === 'group') {
      const permission = ctx.botPermissions?.evaluate({
        action: 'sendText', actorRole: 'autonomous', groupId: String(id), sessionKey: canonicalKey, commit: true,
      });
      if (!permission?.allowed) return false;
    }
    times.push(now);
    let sent;
    try {
      sent = await ctx.sendMessagesV2(canonicalKey, prepared.messages, [400]);
      if (!Array.isArray(sent) || !sent.length) return false;
    } finally {
      if (!Array.isArray(sent) || !sent.length) {
        const i = times.lastIndexOf(now);
        if (i >= 0) times.splice(i, 1);
      } else if (times.length > 500) times.splice(0, times.length - 500);
    }
    try {
      await ctx.recordSentMessagesV2?.(canonicalKey, sent);
    } catch {
      ctx.log?.(`[image-caption] 配文已送达，写入消息记录失败 ${key}`);
    }
    return true;
  } catch {
    ctx.log?.(`[image-caption] 配文发送失败 ${key}`);
    return false;
  }
}

export function clearGeneratedImageTasksForTest() {
  receipts.clear();
  authorizedTasks.clear();
  pendingCallTasks.clear();
  nextTaskSeq = 1;
}
