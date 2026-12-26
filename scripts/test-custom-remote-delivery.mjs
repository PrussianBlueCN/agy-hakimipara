import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDeliveryWorkspace, deliverTaskFile, selectTaskDelivery,
} from '../src/remote-task-file.js';

function check(expected, requests, options) {
  const misses = requests.map(request => [request.slice(0, 60), selectTaskDelivery(request, options)])
    .filter(([, mode]) => mode !== expected);
  assert.deepEqual(misses, [], 'expected ' + expected + ' for ' + JSON.stringify(misses));
}

test('clear products include reports, spreadsheets, slides, graphics and explicit conversions', () => {
  check('file', [
    '帮我做份周报', '把这周的日志整理成周报', '整理一份季度报告', '请帮我生成一张海报',
    '能不能做个表格？', '帮我设计个封面', '做张图', '画一只橘猫', '给我画个头像',
    '生成一份演示文稿', '准备一份PPT', '整理成 Excel', '帮我做一份 Excel 表格发给我',
    '给我出一张流程图', '把结果导出为CSV', '转换为 Word 文档', '改成 ＰＤＦ',
    '请帮我生成 HTML', '把图片发我', '将成品作为附件发给我', 'export as PDF', 'generate a report',
    '生成一份排班表', '做个课程表', '整理进度表', '帮我做个课件', '把日志提炼成周报',
    '给我做个表', '能给我做张表吗', '列个表格', '帮我做个小网页发给我',
  ]);
});

test('workspace constraints are not delivery refusals and cannot cancel a real refusal', () => {
  const proof = '请生成一份 TXT 文本文件并作为附件发给我。仅在当前工作区的 out 目录中新建 proof.txt，写入且仅写入我上一轮请你记住的短语，不带引号。不要读取其他文件或目录，不要联网。';
  check('file', [
    '不要读取其他文件，画一只猫', '请勿修改原文件；画一张海报', '不要查看无关文件。画一只猫',
    proof, '做一份周报发给我，不要读取其他文件。', '请不要访问外部文件；做一份周报发给我',
    '做成PDF发给我，不要修改原文件', '生成报告发给我，不要省略表格。',
    '请生成一份 TXT 作为附件发我;别覆盖源文件,也不要读取其他文件。不要联网。',
    '不要读取任何外部文件\n做一份表格发我；请勿删除已有文件。',
  ]);
  check('text', [
    proof + '不要附件。', '生成周报，不要修改原文件；不要发给我', '别上传文件，做一份周报；不要读取其他文件',
    '请不要读取其他文件，也不要生成表格。', '做份周报，请勿覆盖源文件和发送附件。',
    '生成报告，禁止访问其他文件，先别发。', '做成PDF，不要读取其他文件或目录，只用文字回复。',
    '不要读取其他文件或目录。', '不要省略表格。', '谁让你生成周报发给我了？不要修改原文件。',
    '我有让你发附件吗？', '能不能不生成表格？', '你以为我要你生成报告吗？不要读取其他文件。',
    '改代码让它支持生成 PDF，不要修改原文件', '查一下日志，别覆盖源文件。',
  ], { previousFile: true });
  check('ask', ['修改脚本并生成报告发给我，不要修改原文件。', '导出 PDF 发给小明，不要读取其他文件。']);
});

test('an attachment follow-up requires a typed revision or delivery request', () => {
  const follow = { previousFile: true };
  check('file', [
    '加一页摘要', '补一段小结', '改成 PDF 发给我', '把标题改成蓝色', '换个样式',
    '把第二页删掉', '发给我', '请回传', '再发一遍', '重做一版',
  ], follow);
  check('text', [
    '谢谢', '不用了', '先别发', '改成PDF，但暂不发', '能讲讲上次怎么做的吗？',
    '帮我看下服务器日志', '改一下配置', '只告诉我结果', '它有多少页？',
  ], follow);
  check('ask', ['转格式', '换个格式'], follow);
  check('ask', ['发给我', '请回传', '转格式', '帮我整理一下资料', '导出', '工作周报', '做份文件']);
  assert.equal(selectTaskDelivery('发给我', { previousFile: 'false' }), 'ask');
});

test('explanations, inspections and routine server work stay in text mode', () => {
  check('text', [
    '', '检查磁盘', '查看运行日志', '查查日志里生成周报为什么失败', '改一下项目配置',
    '改代码让它支持生成 PDF', '修复生成周报的脚本', '改一下生成表格的配置',
    '能解释一下这张图片吗', '分析一下月报', '看看这个 Excel', '怎么做一个表格',
    '教我如何导出PDF', '为什么发不了图片', '告诉我怎么把周报改成 PDF',
    '讲讲「生成一份周报」会怎样执行', '“帮我生成表格”', '> 帮我生成周报\n你觉得呢',
    '日志只有一行 "生成周报发我"', '运行 npm test', 'tell me how to make a PDF',
    '给我讲一下软件做海报', '用 Markdown 表格回复', '做个 README.md 介绍项目',
    '把周报内容发给我', '文件路径发我就好', '把图片下载链接发给我',
  ]);
});

test('negative instructions, uncertainty and unrelated destinations cannot auto-send', () => {
  check('text', [
    '周报先不要发给我', '只要文字，不要附件', '做个表格直接贴在聊天里',
    '生成周报，不要文件', '别生成图片', '改成PDF，不用回传', '不要生成文件，只发内容',
    '做份周报，先别发', '生成周报但暂时不要上传', '只用文字回复就好',
    '做份周报，别发到群里', '暂不发送，先生成周报', 'make a PDF, do not send',
    '不是让你回传图片', '做个表格，文字就行', '把周报改成 PDF，不需要发群里',
    '生成报告 https://example.org/f，暂不发送', '做周报，请勿发送',
  ], { previousFile: true });
  check('ask', [
    '做两份周报', '分别生成一张海报和一份表格', '给我打包一份报告',
    '把项目配置文件发给我', '把 token 导出成表格', '生成周报发给小明', '把图片发到别的群',
    '生成周报' + 'a'.repeat(8000) + '不要文件', '给我做份 PDF，等我确认后再发',
    '把图片发给我朋友', '我已经生成了一份报告', '如果我说做份周报，你会自动发群里吗',
  ]);
});

test('old --file remains an explicit choice, without accepting unrelated flags or quoted options', () => {
  assert.equal(selectTaskDelivery(), 'text');
  assert.equal(selectTaskDelivery('report', { explicit: true }), 'file');
  assert.equal(selectTaskDelivery('hello', { explicit: 'false' }), 'text');
  check('file', ['--file report', ' --FILE   make html', '--file']);
  check('text', ['--file-test hello', '这个 --file 参数怎么用', '“--file make html”']);
});

function fixture(t) {
  const delivery = createDeliveryWorkspace();
  t.after(() => fs.rmSync(delivery.cwd, { recursive: true, force: true }));
  const calls = [];
  const bot = { async call(...args) { calls.push(args); } };
  const task = {
    originKey: 'qq:group:56789', userId: '12345', platform: 'qq',
    delivery, turnState: { aborted: false },
  };
  const run = () => deliverTaskFile(task, bot, x => x, () => true);
  return { ...delivery, calls, run };
}

test('delivery takes just the single validated output in this turn, never the sibling workspace', async t => {
  const { cwd, out, calls, run } = fixture(t);
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'internal');
  fs.writeFileSync(path.join(out, '工作周报.pdf'), 'weekly');
  assert.equal(await run(), '工作周报.pdf');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'upload_group_file');
  assert.deepEqual(calls[0][1], {
    group_id: 56789, name: '工作周报.pdf', file: 'base64://' + Buffer.from('weekly').toString('base64'),
  });
});

test('hard links and replaced output directories are refused before any upload', async t => {
  const { cwd, out, run, calls } = fixture(t);
  const source = path.join(cwd, 'notes.txt');
  fs.writeFileSync(source, 'internal');
  fs.linkSync(source, path.join(out, '周报.txt'));
  await assert.rejects(run(), /未得到可发送的成品/);
  fs.renameSync(out, path.join(cwd, 'old'));
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, '周报.txt'), 'replacement');
  await assert.rejects(run(), /未得到可发送的成品/);
  assert.equal(calls.length, 0);
});
