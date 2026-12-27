#!/usr/bin/env node
// 离线单档案恢复。默认只报告非敏感元数据，不会创建数据库或枚举其他会话。
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createHeartArchive } from '../src/memory/heart-archive.js';
import { decodeGrowth } from '../src/memory/growth-store.js';
import { mergeHeart } from '../src/memory/heart-persona.js';

const usage = [
  '只读核对单个会话，默认查看首次升级前的版本 0。',
  'node scripts/heart-profile-backup.mjs --db <数据库文件> --scope <会话键> [--revision N]',
  '确认已停机并检查目标版本后，在同一命令中明确指定 --revision N，再追加以下参数。',
  '--restore --expect <刚才输出的 fingerprint> --confirm-stopped',
  '恢复前的状态保存在 savedRevision。要撤回恢复，先用该版本重新核对，再用新指纹恢复。',
].join('\n');

class Refusal extends Error {}

function options() {
  let parsed;
  try {
    const str = { type: 'string' }, flag = { type: 'boolean' };
    parsed = parseArgs({
      options: { db: str, scope: str, revision: str, restore: flag, expect: str, 'confirm-stopped': flag },
      tokens: true,
    });
  } catch { throw new Refusal(usage); }
  const { db, scope, revision, restore, expect, 'confirm-stopped': stopped } = parsed.values;
  if (!db || !scope || parsed.tokens.length !== Object.keys(parsed.values).length) throw new Refusal(usage);
  const n = Number(revision ?? 0);
  if (!Number.isSafeInteger(n) || n < 0 || (revision !== undefined && String(n) !== revision)) {
    throw new Refusal('请指定非负整数版本号。');
  }
  if (restore ? !stopped || revision === undefined || !/^[a-f0-9]{64}$/.test(expect || '') : stopped || expect !== undefined) {
    throw new Refusal(usage);
  }
  if (!lstatSync(db, { throwIfNoEntry: false })?.isFile()) throw new Refusal('请指定已存在的数据库文件。');
  return { file: realpathSync(db), scope, revision: n, restore, expect };
}

function run({ file, scope, revision, restore, expect }) {
  // mode=rw 在检查文件到实际打开的间隙也禁止新建空库。
  const url = pathToFileURL(file);
  url.searchParams.set('mode', restore ? 'rw' : 'ro');
  const db = new DatabaseSync(url.href, { readOnly: !restore });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    db.exec(restore ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const archive = createHeartArchive({ db });
    const row = archive.inspect(scope, revision);
    if (!row) throw new Refusal('此会话没有该版本的可恢复备份。');
    const original = row.original === null ? null : decodeGrowth(row.original);
    // 仅用副本预演恢复后第一次私聊读取，防止原始 JSON 可解析、合并后却无法使用。
    if (row.scope.includes('private:')) {
      const preview = mergeHeart(original, row.legacy?.session, Date.now(), row.legacy?.config);
      if (preview) decodeGrowth(JSON.stringify(preview));
    }
    const pending = archive.readLegacy(scope);
    // 同时绑定目标、当前状态和最新版本。恢复到相同原文也会使旧指纹作废。
    const fingerprint = createHash('sha256').update(JSON.stringify([file, scope, row, pending])).digest('hex');
    if (!restore) {
      return {
        revision, latestRevision: row.latestRevision, createdAt: new Date(row.createdAt).toISOString(),
        hasOriginal: row.original !== null, hasLegacy: !!row.legacy, hasCurrent: row.current !== null,
        hasPendingLegacy: !!pending, fingerprint,
      };
    }
    if (expect !== fingerprint) throw new Refusal('档案或版本与先前核对结果不一致，请重新检查。');
    const result = archive.restore(scope, {
      revision, expectedRevision: row.latestRevision, expectedCurrent: row.current,
    });
    const restored = archive.inspect(scope, revision);
    const saved = archive.inspect(scope, result.savedRevision);
    if (restored?.current !== row.original || saved?.original !== row.current ||
        JSON.stringify(archive.readLegacy(scope)) !== JSON.stringify(row.legacy) ||
        JSON.stringify(saved.legacy) !== JSON.stringify(pending)) {
      throw new Refusal('恢复校验失败，已撤销本次操作。');
    }
    db.exec('COMMIT');
    return result;
  } finally {
    // 只读检查以及失败路径在关闭连接时回滚整个事务。
    db.close();
  }
}

try {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else console.log(JSON.stringify(run(options())));
} catch (err) {
  // 原始异常可能含有私聊内容、路径或会话编号。
  console.error(err instanceof Refusal ? err.message : '无法安全核对或恢复，请检查数据库、档案格式与停机状态。');
  process.exitCode = 1;
}
