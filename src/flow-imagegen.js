import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { checkFlowBackground, flowPreset, FLOW_ASPECTS } from './flow-options.js';
import { moderationError } from './image-moderation.js';
import { detectRefImageMime } from './ref-image-lib.js';

const MiB = 1024 * 1024;
const MAX_IMAGE = 20 * MiB;
const MAX_RESPONSE = 4 * Math.ceil(MAX_IMAGE / 3) + 4096;
const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function flowError(code, message) {
  return Object.assign(new Error('Google Flow ' + message), { code, retryable: false });
}

function unknown() {
  return flowError('outcome_unknown', '生成结果未确认，已停止，请勿重复提交。');
}

function unavailable(message) {
  return flowError('flow_unavailable', message);
}

function encodeReferences(items) {
  if (!Array.isArray(items) || items.length > 3) throw new Error('最多提供 3 张参考图。');
  let total = 0;
  return items.map(item => {
    const buf = Buffer.isBuffer(item) ? item : item?.buffer;
    if (!detectRefImageMime(buf)) throw new Error('参考图无效，请使用 PNG、JPG 或 WebP。');
    total += buf.length;
    if (buf.length > 10 * MiB || total > MAX_IMAGE) throw new Error('单张参考图不得超过 10 MiB，合计不得超过 20 MiB。');
    return {
      data: buf.toString('base64'),
      label: String(item.label || '').slice(0, 60),
      note: String(item.note || '').slice(0, 240),
    };
  });
}

// The private bridge owns the browser session. Never forward account data or follow URLs.
function submit(socketPath, body, timeoutMs, versioned) {
  if (!path.isAbsolute(socketPath) || socketPath.includes('\0')) throw unavailable('本机服务地址无效');
  return new Promise((resolve, reject) => {
    let connected = false;
    const request = http.request({
      socketPath, path: versioned ? '/image/v2' : '/image', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(timeoutMs),
    }, async response => {
      try {
        const chunks = [];
        let size = 0;
        if (Number(response.headers['content-length']) > MAX_RESPONSE) throw unknown();
        for await (const chunk of response) {
          size += chunk.length;
          if (size > MAX_RESPONSE) throw unknown();
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve({ status: response.statusCode, payload });
      } catch {
        reject(unknown());
      } finally {
        response.destroy();
      }
    });
    request.once('socket', socket => socket.once('connect', () => { connected = true; }));
    request.once('error', error => {
      // A broken connection after submission does not tell us whether Flow already produced an image.
      if (!connected && ['ENOENT', 'ECONNREFUSED', 'EACCES', 'ENOTDIR'].includes(error.code)) {
        reject(unavailable('本机服务不可用'));
      } else {
        reject(unknown());
      }
    });
    request.end(body);
  });
}

function decodeImage(image) {
  if (typeof image !== 'string' || !image || image.length % 4 || image.length > 4 * Math.ceil(MAX_IMAGE / 3)) throw unknown();
  // Buffer.from(base64) silently discards invalid characters; accept only canonical, bare base64.
  const bytes = Buffer.from(image, 'base64');
  if (bytes.length > MAX_IMAGE || bytes.toString('base64') !== image) throw unknown();
  const ext = extensions[detectRefImageMime(bytes)];
  if (!ext || bytes.length < 24) throw unknown();
  if (ext === 'png' && (bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.subarray(-8, -4).toString('ascii') !== 'IEND')) throw unknown();
  if (ext === 'jpg' && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw unknown();
  if (ext === 'webp' && bytes.readUInt32LE(4) + 8 !== bytes.length) throw unknown();
  return { bytes, ext };
}

export async function generateImageWithFlow({
  prompt, model, resolution, referenceImages = [], shape = '1:1 square', transparent = false, outputDir,
  timeoutMs = 100_000, socketPath = process.env.HAKIMI_FLOW_SOCKET || '/run/hakimi-flow/bridge.sock',
}) {
  const start = Date.now();
  const text = String(prompt || '').trim();
  if (!text || text.length > 3000) throw new Error('请输入 1 至 3000 字的画面描述。');
  if (!outputDir) throw new Error('未指定图片输出目录。');
  const references = encodeReferences(referenceImages);
  checkFlowBackground(transparent);
  const aspect = String(shape).trim().split(/\s+/)[0];
  if (!FLOW_ASPECTS.includes(aspect)) throw flowError('invalid_image_options', '不支持该画幅。');
  // Version the endpoint for overrides so an older bridge cannot silently use 2.1.
  const versioned = model !== undefined || resolution !== undefined;
  const preset = flowPreset({model, resolution});
  const body = JSON.stringify({ prompt: text, aspect, references, ...(versioned ? preset : {}) });
  const remaining = Math.floor(timeoutMs - (Date.now() - start));
  if (!Number.isFinite(remaining) || remaining < 1) throw unavailable('提交前等待超时');
  const { status, payload } = await submit(socketPath, body, remaining, versioned);
  if (payload?.ok === false) {
    if (payload.code === 'size_mismatch') throw flowError('size_mismatch', '成图尺寸与请求不符，已保留原图，未重复提交。');
    if (payload.code === 'invalid_preset') throw flowError('invalid_image_options', '不支持所选模型和分辨率组合。');
    if (payload.code === 'moderation_blocked') throw moderationError('Google Flow');
    if (payload.code === 'generation_refused') throw flowError('generation_refused', '拒绝生成图片，已停止，请勿重试。');
    if (payload.code === 'account_flagged' || payload.code === 'verification_required') {
      if (payload.reason === 'review_pending') throw flowError(payload.code, '仍在等待人工检查，本次未提交。请勿重试。');
      throw flowError(payload.code, payload.code === 'account_flagged'
        ? '提示异常活动，已暂停。请检查官方网页，请勿重试。'
        : '需要在官方网页完成验证，已暂停。请勿重试。');
    }
    // A gateway 429, contradictory artifact or new error shape cannot authorize a second provider.
    if ((status === 409 || status === 503) && Object.keys(payload).every(k => ['ok','code','reason'].includes(k))) {
      if (payload.code === 'flow_unavailable' && payload.reason === 'quota') {
        throw Object.assign(unavailable('明确返回限流或额度不足，未生成图片。'), { reason:'quota' });
      }
      if (payload.reason === undefined) {
        if (payload.code === 'settings_unavailable') throw unavailable('未能确认模型或分辨率，尚未提交');
        if (payload.code === 'flow_unavailable') throw unavailable('服务暂不可用，未生成图片。');
      }
    }
  }
  if (status !== 200 || payload?.ok !== true) throw unknown();
  const details = {};
  if (versioned || payload.model !== undefined) {
    if (payload.model !== preset.model || payload.resolution !== preset.resolution ||
        !Number.isSafeInteger(payload.width) || !Number.isSafeInteger(payload.height) ||
        payload.width < 1 || payload.height < 1) throw unknown();
    Object.assign(details, preset, { width:payload.width, height:payload.height });
  }
  const { bytes, ext } = decodeImage(payload.image);
  const outputPath = path.join(outputDir, 'flow_gen_' + randomUUID() + '.' + ext);
  try {
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(outputPath, bytes, { flag: 'wx', mode: 0o600 });
  } catch {
    throw flowError('flow_save_failed', '图片保存失败，请检查服务器磁盘和目录权限，请勿重新生成。');
  }
  return { ok: true, ...details, outputPath, bytes: bytes.length, elapsedMs: Date.now() - start };
}
