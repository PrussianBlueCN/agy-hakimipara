import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const policies = ['api-first', 'api-only', 'account-only', 'account-first'];
const pacific = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function nextPacificMidnight(now) {
  // The next local day can be 23 or 25 hours away.
  let lo = now, hi = now + 26 * 3600000;
  const day = pacific.format(now);
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    if (pacific.format(mid) === day) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function normalizeRouting(raw = {}) {
  const policy = raw?.policy ?? 'api-first';
  const model = String(raw?.model ?? '').trim();
  const dailyLimit = Number(raw?.dailyLimit ?? 0);
  if (!policies.includes(policy)) throw new Error('不支持的额度策略');
  if (model && !/^gemini-[a-z0-9._-]{1,110}$/i.test(model)) throw new Error('请填写 Gemini 模型 ID 或留空');
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0) throw new Error('每日回合上限必须是非负整数');
  return { policy, model, dailyLimit };
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readOptional(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return ''; }
}

export class QuotaRouting {
  #key = '';
  #envKey;
  #file;
  #keyFile;
  #log;
  #protect;
  #stats;
  #generation = 0;

  constructor({ dir, config, log = () => {}, protect = () => {}, envKey = '' } = {}) {
    this.config = normalizeRouting(config);
    this.#envKey = envKey.trim();
    this.#log = log;
    this.#protect = protect;
    if (dir) {
      this.#file = path.join(dir, 'quota-usage.json');
      this.#keyFile = path.join(dir, 'gemini-api.key');
      this.#key = readOptional(this.#keyFile);
      this.#stats = JSON.parse(readOptional(this.#file) || '{}');
    }
    if (this.#envKey) protect(this.#envKey);
    if (this.#key) protect(this.#key);
    this.#roll(Date.now());
  }

  #roll(now) {
    const day = pacific.format(now);
    if (this.#stats?.day !== day) {
      this.#stats = { day, api: 0, account: 0, until: 0, reason: '', last: '' };
    }
    if (this.#stats.until && now >= this.#stats.until) {
      this.#stats.until = 0;
      this.#stats.reason = '';
    }
  }

  #save() {
    if (!this.#file) return;
    try { writePrivate(this.#file, JSON.stringify(this.#stats)); }
    catch { this.#log('[quota] 无法保存用量，重启后可能丢失计数，请检查 state 目录权限'); }
  }

  configure(config, key = '', clear = false) {
    const next = normalizeRouting(config);
    key = String(key || '').trim();
    if (key && (clear || !/^[\x21-\x7e]{10,512}$/.test(key))) throw new Error('请检查 API Key，不能同时填写和清除');
    if (next.policy === 'api-only' && !(key || (!clear && this.#key) || this.#envKey)) {
      throw new Error('仅 API 模式需要先配置 Gemini API Key');
    }
    if (key || clear) {
      if (key) writePrivate(this.#keyFile, key);
      else fs.rmSync(this.#keyFile, { force: true });
      this.#key = key;
      if (key) this.#protect(key);
    }
    if (key || clear || this.config.model !== next.model) {
      this.#generation++;
      this.#stats.until = 0;
      this.#stats.reason = '';
      this.#save();
    }
    this.config = next;
    return next;
  }

  status(accountBlocked = false, now = Date.now()) {
    this.#roll(now);
    const { policy, dailyLimit } = this.config;
    const hasKey = Boolean(this.#key || this.#envKey);
    const capped = dailyLimit > 0 && this.#stats.api >= dailyLimit;
    const apiReady = hasKey && !capped && !this.#stats.until && policy !== 'account-only';
    const accountReady = !accountBlocked && policy !== 'api-only';
    const preferApi = policy === 'api-first' || !accountReady;
    const next = apiReady && preferApi ? 'api' : accountReady ? 'account' : '';
    return {
      ...this.config, ...this.#stats, hasKey, apiReady, accountReady, next,
      keySource: this.#key ? 'file' : this.#envKey ? 'env' : '',
      ...(capped ? { reason: 'limit', until: nextPacificMidnight(now) } : {}),
    };
  }

  // Discovery uses the same isolated child environment without reserving a billable turn.
  modelProbeEnv(base) {
    const env = { ...base, GEMINI_API_KEY: this.#key || this.#envKey };
    delete env.GOOGLE_GEMINI_BASE_URL;
    return env;
  }

  get generation() { return this.#generation; }

  // Reserve a turn synchronously after queueing. A single tool-using turn can issue many HTTP requests.
  begin(channel, now = Date.now()) {
    this.#roll(now);
    if (!['account', 'api'].includes(channel)) throw new Error('无效的推理通道');
    const stats = this.#stats;
    if (stats.last && stats.last !== channel) this.#log('[quota] 主对话切换至 ' + channel);
    stats.last = channel;
    stats[channel]++;
    this.#save();
    const generation = this.#generation;
    const key = channel === 'api' ? this.#key || this.#envKey : '';
    return {
      channel,
      env(base) {
        const env = { ...base };
        delete env.GEMINI_API_KEY;
        if (key) {
          delete env.GOOGLE_GEMINI_BASE_URL;
          env.GEMINI_API_KEY = key;
        }
        return env;
      },
      redact(text) { return key ? text.replaceAll(key, '[REDACTED]') : text; },
      fail: (reason, time = Date.now(), invalid = false, unavailable = false) => {
        if (channel !== 'api' || generation !== this.#generation) return;
        this.#roll(time);
        const daily = !unavailable && /per[ _-]?day|daily|\brpd\b|\btpd\b|每日|每天/i.test(reason);
        const retry = Number(reason.match(/retry(?: in|Delay["': ]+| after)\s*(\d+(?:\.\d+)?)s/i)?.[1]);
        const until = daily && !invalid ? nextPacificMidnight(time) :
          time + (invalid ? 180000 : Math.max(60000, Math.min(3600000, Math.ceil(retry || 0) * 1000)));
        if (until >= this.#stats.until) {
          this.#stats.reason = invalid ? 'auth' : unavailable ? 'unavailable' : daily ? 'daily' : 'rate';
          this.#stats.until = until;
          this.#log('[quota] Gemini API 暂停，原因 ' + this.#stats.reason + '，恢复时间 ' + new Date(until).toISOString());
          this.#save();
        }
      },
    };
  }
}
