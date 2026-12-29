// Private, single-writer latch. No timers, HTTP release route, or login data.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { home as defaultHome } from './mcp.mjs';

const allowed = new Set(['account_flagged', 'verification_required']);
const uncertain = { code: 'verification_required' };

function inspect(home) {
  try {
    if (!path.isAbsolute(home) || !fs.lstatSync(home).isDirectory()) return uncertain;
    const file = path.join(home, 'hakimi-review-hold');
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return {file, code: ''};
    if (!stat.isFile() || stat.nlink !== 1) return uncertain;
    // A crash during the exclusive write can leave a short or empty marker.
    const raw = stat.size <= 64 ? fs.readFileSync(file, 'utf8').trim() : '';
    return {file, stat, code: allowed.has(raw) ? raw : uncertain.code};
  } catch {
    return uncertain;
  }
}

function syncDirectory(home) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(home, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function createReviewHold(home) {
  const initial = inspect(home);
  let code = initial.code;
  let durable = Boolean(initial.stat);
  return {
    get paused() { return Boolean(code); },
    get code() { return code; },
    async hold(reason) {
      if (!allowed.has(reason)) return false;
      if (code) return durable;
      code = reason; // Never unlock this process, even on a full or read-only disk.
      try {
        const fd = fs.openSync(initial.file, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, code + '\n');
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        syncDirectory(home);
        durable = true;
      } catch { return false; }
      return true;
    },
  };
}

function offline() {
  // Missing systemd, unknown units, and transitions are not proof of a stop.
  for (const unit of ['hakimi-flow.socket', 'hakimi-flow.service']) {
    const lines = execFileSync('/usr/bin/systemctl',
      ['show', '--property=LoadState,ActiveState', unit], {
        encoding: 'utf8', timeout: 3000, stdio: ['ignore','pipe','ignore'],
        env: {LANG: 'C', PATH: '/usr/bin:/bin'},
      }).trim().split(/\r?\n/);
    if (!lines.includes('ActiveState=inactive') ||
        !lines.some(s => s === 'LoadState=loaded' || s === 'LoadState=masked')) return false;
  }
  return !fs.lstatSync('/run/hakimi-flow/bridge.sock', {throwIfNoEntry: false});
}

function acknowledge(home) {
  const before = inspect(home);
  if (!before.stat || !offline()) return false;
  const after = inspect(home);
  if (!after.stat || after.stat.ino !== before.stat.ino || after.stat.dev !== before.stat.dev ||
      after.stat.ctimeMs !== before.stat.ctimeMs || after.code !== before.code) return false;
  fs.unlinkSync(after.file);
  syncDirectory(home);
  return !inspect(home).code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, extra] = process.argv.slice(2);
  if (extra !== undefined || !['--status','--acknowledge-reviewed'].includes(action)) {
    console.error('Usage: review-hold.mjs --status | --acknowledge-reviewed');
    process.exitCode = 2;
  } else {
    let ok = action === '--status';
    if (!ok) {
      try { ok = acknowledge(defaultHome); } catch { ok = false; }
      if (!ok) process.exitCode = 1;
    }
    const {paused, code} = createReviewHold(defaultHome);
    console.log(JSON.stringify({ok, paused, code}));
  }
}
