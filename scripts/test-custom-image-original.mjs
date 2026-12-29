import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  authorizeGeneratedImageTask, bindGeneratedArtifactToTask, clearGeneratedImageTasksForTest,
  createUndeliveredStudioImages, GENERATED_IMAGE_TASK_TTL_MS, verifyGeneratedImageResend,
} from '../src/generated-preview.js';
import { image } from './flow-test-fixture.mjs';

const tiny = Buffer.from(image, 'base64');
function fixture(t, input = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio-resend-')));
  const dir = path.join(root, 'cat-workspace', 'codex-out');
  fs.mkdirSync(dir, { recursive: true });
  const key = input.key || 'qq:group:100';
  const requesterUserId = '101';
  const cache = createUndeliveredStudioImages();
  const original = { key, requesterUserId, requestMessageId: '-42' };
  const retry = { key, requesterUserId, requestMessageId: '46' };
  const task = authorizeGeneratedImageTask({ key, requesterUserId, ...input });
  const write = (name = 'flow_gen_original.png', data = tiny, id = requesterUserId, tid = task.id) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    bindGeneratedArtifactToTask(file, key, { requesterUserId: id, taskId: tid });
    return file;
  };
  t.after(() => {
    cache.clear(original);
    clearGeneratedImageTasksForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { key, root, dir, cache, original, retry, task, write };
}

for (const key of ['qq:group:100', 'private:101']) {
  test('已删除的未送达原图仅能由原请求人明确补发一次 · ' + key, t => {
    const { dir, cache, original, retry, task, write } = fixture(t, { key });
    const file = write();
    assert.ok(cache.keep({ ...original, file, taskId: task.id }));
    assert.equal(cache.keep({ ...original, file }), false);
    fs.unlinkSync(file);
    assert.deepEqual(fs.readdirSync(dir), []);
    for (const patch of [
      { key: 'group:200' }, { key: 'wechat:group:100' }, { requesterUserId: '102' },
      { requesterUserId: '' }, { requestMessageId: '-42' }, { requestMessageId: '' }, { requestMessageId: '0' },
    ]) assert.equal(cache.take({ ...retry, ...patch }), null);
    const out = cache.take({ ...retry, key: key.replace(/^qq:/, '') });
    assert.ok(out);
    assert.notEqual(out.file, file);
    assert.equal(path.dirname(out.file), dir);
    assert.deepEqual(fs.readFileSync(out.file), tiny);
    if (process.platform !== 'win32') assert.equal(fs.statSync(out.file).mode & 0o077, 0);
    assert.equal(verifyGeneratedImageResend({ file: out.file, key, requesterUserIds: ['101'] }).allowed, true);
    assert.equal(verifyGeneratedImageResend({ file: out.file, key, requesterUserIds: ['102'] }).allowed, false);
    assert.ok(task.files.has(out.file));
    assert.equal(cache.take(retry), null);
    assert.equal(cache.keep({ ...original, file: out.file }), false);
    out.cleanup();
    out.cleanup();
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(task.files.has(out.file), false);
  });
}

test('任务授权、明确请求者和原文件凭据缺一不可，不能借用同群其他人的任务', t => {
  const { cache, key, dir, original, task, write } = fixture(t);
  const file = path.join(dir, 'never-bound.png');
  fs.writeFileSync(file, tiny);
  task.files.add(file);
  assert.equal(cache.keep({ ...original, file }), false);
  const good = write();
  for (const patch of [
    { taskId: 'stale' }, { requesterUserId: '' }, { key: 'group:800' }, { key: 'wechat:group:100' },
    { requestMessageId: '' }, { requestMessageId: '0' }, { requesterUserId: '102' },
  ]) assert.equal(cache.keep({ ...original, file: good, ...patch }), false);
  const other = authorizeGeneratedImageTask({ key, requesterUserId: '102' });
  const wrong = write('other.png', tiny, '101', other.id);
  assert.equal(cache.keep({ ...original, file: wrong }), false);
  assert.equal(cache.keep({ ...original, file: wrong, requesterUserId: '102' }), false);
  assert.ok(cache.keep({ ...original, file: good }));
  cache.clear({ key, requesterUserId: '101' });
  assert.equal(cache.take({ ...original, requestMessageId: '22' }), null);
  assert.equal(cache.keep({ ...original, file: good }), false);
});

test('仅接收原工作室目录下格式匹配且绑定后未被改写的图片', t => {
  const { cache, original, write } = fixture(t);
  for (const file of [
    write('../wrong.png'), write('wrong.jpg'), write('invalid.png', Buffer.from('not-an-image')),
  ]) assert.equal(cache.keep({ ...original, file }), false);
  const replaced = write();
  fs.renameSync(replaced, replaced + '.before');
  fs.writeFileSync(replaced, tiny);
  assert.equal(cache.keep({ ...original, file: replaced }), false);
  const changed = write('changed.png');
  fs.appendFileSync(changed, 'changed');
  assert.equal(cache.keep({ ...original, file: changed }), false);
});

test('并发请求按人隔离，新任务取代旧任务而非接手旧文件', t => {
  const { key, cache, original, retry, task, write } = fixture(t);
  const file = write();
  assert.ok(cache.keep({ ...original, file }));
  const other = authorizeGeneratedImageTask({ key, requesterUserId: '102' });
  const otherFile = write('other.png', tiny, '102', other.id);
  assert.ok(cache.keep({ ...original, file: otherFile, requesterUserId: '102', requestMessageId: '50' }));
  authorizeGeneratedImageTask({ key, requesterUserId: '101' });
  assert.equal(cache.take(retry), null);
  assert.equal(cache.keep({ ...original, file: write('late.png', tiny, '101', task.id) }), false);
  const result = cache.take({ ...retry, requesterUserId: '102' });
  assert.ok(result);
  assert.ok(other.files.has(result.file));
  result.cleanup();
});

test('保留期从授权时刻开始，原任务过期、授权清除和超过十分钟均不可取回', t => {
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  for (const ttlMs of [10_000, GENERATED_IMAGE_TASK_TTL_MS * 2, null]) {
    clock = now;
    const { cache, original, retry, write } = fixture(t, { ttlMs });
    const file = write();
    clock += 5000;
    assert.ok(cache.keep({ ...original, file }));
    if (ttlMs) clock = now + Math.min(ttlMs, GENERATED_IMAGE_TASK_TTL_MS);
    else clearGeneratedImageTasksForTest();
    assert.equal(cache.take(retry), null);
  }
});

test('取回前原目录被替换时，不向新目录写入任何内容', t => {
  const { dir, cache, original, retry, write } = fixture(t);
  assert.ok(cache.keep({ ...original, file: write() }));
  fs.renameSync(dir, dir + '-before');
  fs.mkdirSync(dir);
  assert.equal(cache.take(retry), null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('上一任务的请求号和补发号不能取走同一人刚生成的新图', t => {
  const { key, original, retry, cache, write } = fixture(t);
  assert.ok(cache.keep({ ...original, file: write() }));
  cache.take(retry).cleanup();
  const latest = authorizeGeneratedImageTask({ key, requesterUserId: '101' });
  const file = write('new.png', tiny, '101', latest.id);
  assert.ok(cache.keep({ ...original, requestMessageId: '88', file }));
  for (const request of [original, retry]) assert.equal(cache.take(request), null);
  const out = cache.take({ ...retry, requestMessageId: '89' });
  assert.ok(out);
  out.cleanup();
});

test('内存最多保留 32 MiB，优先丢弃最早一份，恢复失败不写入其他路径', t => {
  const { key, cache, write } = fixture(t);
  const padded = Buffer.alloc(11 * 1024 * 1024);
  tiny.copy(padded);
  for (const uid of ['201', '202', '203']) {
    const task = authorizeGeneratedImageTask({ key, requesterUserId: uid });
    const file = write(uid + '.png', padded, uid, task.id);
    assert.ok(cache.keep({ file, key, requesterUserId: uid, requestMessageId: uid + '1' }));
    fs.unlinkSync(file);
  }
  const take = requesterUserId => cache.take({ key, requesterUserId, requestMessageId: requesterUserId + '2' });
  assert.equal(take('201'), null);
  for (const uid of ['202', '203']) {
    const result = take(uid);
    assert.ok(result);
    assert.equal(fs.statSync(result.file).size, padded.length);
    result.cleanup();
  }
});
