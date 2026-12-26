import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePlatformKey } from './platform-key.js';

const MAX_BYTES = 10 * 1024 * 1024;
const formats = 'html pdf docx xlsx pptx csv txt md png jpg jpeg webp gif mp3 wav mp4';
const allowed = new Set(formats.split(' '));
const secret = /(?:rtk_[a-f0-9]{24,}|AQ\.[\w-]{24,}|AIza[\w-]{25,}|gh[pousr]_[\w-]{24,}|github_pat_[\w-]{22,}|sk-[\w-]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

// Decide only from the initiator's instruction. A quoted task identifies a
// conversation, but its text and any model response must never authorize a send.
const artifact = /[日周月季年]报|报告|报表|表格|图表|文档|简历|课件|演示文稿|幻灯片|海报|插[画图]|壁纸|头像|图片|图像|思维导图|流程图|统计图|封面|宣传图/;
const sheet = /(?:排班|日志|日程|课程|对照|计划|统计|工作|预算|明细|时间|考勤|进度|数据)表|(?:做|生成|列|整理|给我)一?[张个份]表(?!情)/;
const format = /\b(?:pdf|docx|word|excel|xlsx|pptx?|csv|txt|md|markdown|html|png|jpe?g|webp|gif|report|images?|spreadsheet|slides)\b/i;
const create = /制作|做|生成|绘制|设计|写|整理|汇总|(?:导|输|给)出|创建|新建|准备|想要|需要|(?:出|来|列)一?[张份个]|\b(?:create|make|generate|export|convert|save as)\b/i;
const convert = /(?:转[换化]?|变|改|保存|另存|存|排版|提炼|整理)[成为]|导出|生成一份/;
const transfer = /回传|发(?:给我|给本群|到群里|群里|我|过来|来|一份|附件|文件|送|回)|传给我|以附件|作为附件|作为文件/;
const revision = /(?:补充|增加|追加|添加|加|补|删|调整|替换|修改|改|换|更新|优化)(?:一下|一?[页行列张段条个]|标题|字号|配色|颜色|背景|封面|摘要|图表|目录|一版|成|为|掉)|重做|重画|润色|重新生成|再发一遍|重发/;
const drawing = /^(?:请|帮我|给我|为我|你|能不能|能|可以|麻烦|想要|重新|再|来){0,5}画(?:一?[个只幅张条棵朵座]|下|出|成)|(?:做|生成|出|画)一?张图/;

// Ignore only complete, narrowly identified work constraints when classifying
// delivery. A compound clause that may also forbid sending must stay intact.
const workConstraint = /^(?:也?请|也)?(?:不要|别|勿|禁止|无需|不必|不用)\s*(?:(?:读取|访问|打开|查看)(?:其他|其它|别的|外部|无关|任何(?:其他|外部)?)的?文件(?:或目录)?|(?:修改|改动|覆盖|删除)(?:原|源|原有|原始|已有|现有|其他)的?文件|(?:省略|遗漏)(?:原有的?)?(?:表格|图片|图表))$/u;
const refusal = /(?:勿|不要|不用|无需|不必|不需要|(?<![分区识特类性个])别|禁止|取消|先不|暂不|不想|不许|不准|不再|不是让|(?<!能)不能)[^,。;\n]{0,20}(?:发|传|给|文件|附件|生成|做|导出|制作|图|报|表|文档)|不(?:发|传|回传)|\b(?:no files?|do not send|don't send)\b/i;
const rhetorical = /(?:难道|你以为|谁(?:让|叫)你|我有(?:让|叫)你|何必|能不能不)/u;
const textOnly = /(?:只|仅|直接)(?:要|用|需|给我|发|回|说|贴|输出|回复|返回|告诉我|给)?(?:文字|文本|纯文本|结论|思路|内容|答案|回复|口头)|(?:贴|写|发)在(?:聊天|消息|这里)|(?:文字|正文|文本|回复)就行/;
const textTarget = /(?:文件|下载|图片|附件)的?(?:名|路径|地址|链接)|(?:内容|结论|答案|摘要|文字|文本|运行结果)(?:贴|发|传|给)|(?:用|按)\s*(?:markdown\s*)?表格(?:形式)?(?:回复|回答)/i;
const explain = /怎么|如何|为什么|是什么|什么意思|为何|咋(?:做|写|改|画)|解释|讲(?:讲|一下|下)|说说|说明一下|告诉我|教我|教程|举例|示例|用法|区别|可行吗|进度(?!表)|做好没|在哪[里儿]?|完成了吗|生成(?:好)?了吗|\b(?:explain|how to|why)\b/i;
const operation = /代码|源码|脚本|配置|程序|函数|插件|命令|接口|依赖|编译|调试|修复|重构|部署|数据库|单元测试|跑测试|懒加载|(?:README|SKILL)\.md\b|\b(?:git|ssh|npm|docker|debug|config|code)\b/i;
const inspect = /^(?:请|麻烦|帮我|给我|你|先|再|把){0,5}(?:看|查|分析|读|预览|评价|解读|检查|总结|排查)|(?:查|看|分析|检查)(?:一?下|看|查)?(?:系统|服务器|运行|错误|报错|项目)?(?:日志|磁盘|硬盘|内存|进程)/;
const privateData = /密码|令牌|密钥|私钥|凭据|聊天记录|通讯录|\.env\b|\b(?:(?:access[_ -]?)?token|cookie|password|api[_ -]?key)\b/i;
const otherRecipient = /(?:发送?|传)(?:给(?!我|本群)|到(?!群里|这里|本群|原会话|原聊天)|给我(?:的|朋友|同事|老板|领导))|转发|私发|发邮件/;
const multiple = /打包|[多两二三四五六七八九十2-9][份张个]|分别(?:做|生成|导出)|一[份张个][^,。\n]{1,12}[和及、]一[份张个]/;
const conditional = /要不要|还是(?:发|回|做|给)|先问|确认后|等我|等(?:你|我)?(?:同意|批准|确认)|明天再|(?:如果|假如|比如|假设)(?:我|有人|你|他)?说|(?:我|他|你)(?:刚才|已经|上次)?(?:做|生成|发|写)了/;

export function selectTaskDelivery(text, { explicit = false, previousFile = false } = {}) {
  const raw = String(text ?? '').trim();
  if (explicit === true || /^--file(?:\s|$)/i.test(raw)) return 'file';
  if (!raw) return 'text';
  // Never decide from a truncated request. Its last words may revoke delivery.
  if (raw.length > 8000) return 'ask';
  const normalized = raw.normalize('NFKC')
    .replace(/[^,。;!?\n]+/gu, clause => workConstraint.test(clause.trim()) ? '' : clause)
    .replace(/^[,。;!?\s]+/u, '');
  if (refusal.test(normalized) || textOnly.test(normalized)) return 'text';
  const body = normalized
    .replace(/^[^\S\n]*>[^\n]*/gm, ' ')
    .replace(/https?:\/\/[^\s,。;、]+|[\x60"'“「『][^\x60"'”」』\n]*[\x60"'”」』]/giu, ' ')
    .replace(/[^\S\n]+/g, ' ').trim();
  if (!body || textTarget.test(body) || explain.test(body) || rhetorical.test(body)) return 'text';

  const wantsTransfer = transfer.test(body);
  const hasProduct = artifact.test(body) || sheet.test(body) || format.test(body) || /(?:单页|独立|离线|小)网页/.test(body);
  const isDrawing = drawing.test(body);
  const hasFileHint = wantsTransfer || hasProduct || isDrawing
    || /附件|文件|导出|打包|转格式|换个?格式|整理(?:一下|下)?(?:资料|材料|数据)|整理成/.test(body);
  if (operation.test(body)) return wantsTransfer ? 'ask' : 'text';
  if (inspect.test(body) && !convert.test(body)) return 'text';

  // Delivery is limited to one artifact in the originating QQ conversation.
  // An old file alone does not authorize another upload or select a new format.
  const revising = revision.test(body);
  if (!hasFileHint && !(previousFile === true && revising)) return 'text';
  if (privateData.test(body) || secret.test(raw) || otherRecipient.test(body) || multiple.test(body) || conditional.test(body)) return 'ask';
  if (/转格式|换个?格式/.test(body) && !format.test(body)) return 'ask';
  if (hasProduct && (wantsTransfer || create.test(body) || convert.test(body) || revising)) return 'file';
  if (isDrawing || (previousFile === true && (wantsTransfer || revising))) return 'file';
  if (wantsTransfer && /文件|附件|成品/.test(body)) return 'file';
  return 'ask';
}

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
  const sameDirectory = async () => {
    const current = await fs.promises.lstat(out);
    return current.isDirectory() && current.dev === dir.dev && current.ino === dir.ino;
  };
  if (!await sameDirectory()) return;
  const files = await fs.promises.readdir(out);
  if (files.length !== 1) return;
  const [name] = files;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}\.[a-z0-9]+$/iu.test(name)
      || !allowed.has(path.extname(name).slice(1).toLowerCase())) return;
  const file = path.join(out, name);
  // Windows may not expose O_NOFOLLOW. Reject links on every platform, then
  // verify that the opened descriptor still names the checked regular file.
  const entry = await fs.promises.lstat(file);
  if (!entry.isFile() || entry.nlink !== 1) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino
        || stat.size < 1 || stat.size > MAX_BYTES) return;
    if (process.platform === 'linux' && await fs.promises.readlink('/proc/self/fd/' + fd.fd) !== file) return;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    const final = await fd.stat();
    if (final.nlink !== 1 || final.size !== stat.size || final.mtimeMs !== stat.mtimeMs
        || final.ctimeMs !== stat.ctimeMs || !await sameDirectory()) return;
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
