import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePlatformKey } from './platform-key.js';

const MAX_BYTES = 10 * 1024 * 1024;
const formats = 'html pdf docx xlsx pptx csv txt md png jpg jpeg webp gif mp3 wav mp4';
const allowed = new Set(formats.split(' '));
const secret = /(?:rtk_[a-f0-9]{24,}|AQ\.[\w-]{24,}|AIza[\w-]{25,}|gh[pousr]_[\w-]{24,}|github_pat_[\w-]{22,}|sk-[\w-]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

export const fileInstructions = [
  '管理员要在当前 QQ 会话收到成品附件。当前目录为本次专用临时工作区，out 子目录已建好。',
  '请实际生成、验证并仅把一个可直接使用的成品放在 out 目录。脚本和中间文件留在 out 外。网页做成完全独立、离线可用的单个 HTML。',
  '附件最大 10 MiB，文件名只用中文、字母、数字、空格、下划线、短横线和一个扩展名。可选扩展名为 ' + formats + '。',
  '不要读取其他目录或聊天记录，不要包含私密信息，不要自行发送。完成后由系统上传，最终只回复简短状态，不贴源码或路径。',
].join('\n');

export function createDeliveryWorkspace() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-delivery-'));
  const out = path.join(cwd, 'out');
  fs.mkdirSync(out, { mode: 0o700 });
  const dir = fs.statSync(out);
  return { cwd, out, dir };
}

// Never accept a model-supplied path, URL or recipient. Snapshot one regular file
// and send its bytes so OneBot needs no access to the bot user's filesystem.
async function snapshot({ out, dir }) {
  const current = await fs.promises.lstat(out);
  if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino) return;
  const files = await fs.promises.readdir(out);
  if (files.length !== 1) return;
  const [name] = files;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}\.[a-z0-9]+$/iu.test(name)
      || !allowed.has(path.extname(name).slice(1).toLowerCase())) return;
  const file = path.join(out, name);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_BYTES) return;
    if (process.platform === 'linux' && await fs.promises.readlink('/proc/self/fd/' + fd.fd) !== file) return;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if ((await fd.stat()).size !== stat.size) return;
    return { name, bytes };
  } finally {
    await fd.close();
  }
}

export async function deliverTaskFile(task, bot, redact, canSend) {
  const target = parsePlatformKey(task.originKey);
  if (!target || task.platform !== 'qq' || (target.explicit && target.platform !== 'qq')
      || (target.kind === 'private' && task.userId !== target.id)) throw new Error('不能向该会话发送附件');
  const file = await snapshot(task.delivery).catch(() => null);
  if (!file) throw new Error('未得到可发送的成品。请指定一个支持的文件格式，单文件不超过 10 MiB。');
  const { name, bytes } = file;
  const content = bytes.toString('utf8');
  if (secret.test(name) || secret.test(content) || redact(name) !== name || redact(content) !== content) {
    throw new Error('附件疑似含有敏感信息，已拦截');
  }
  if (task.turnState.aborted || !canSend()) throw new Error('附件发送已取消');
  const group = target.kind === 'group';
  try {
    await bot.call(group ? 'upload_group_file' : 'upload_private_file', {
      [group ? 'group_id' : 'user_id']: Number(target.id), name, file: 'base64://' + bytes.toString('base64'),
    }, { timeoutMs: 60000 });
  } catch {
    throw new Error('QQ 未确认文件上传，请先查看原会话并检查好友关系或群文件权限。为避免重复发送，未自动重试。');
  }
  return name;
}
