import fs from 'node:fs';
import path from 'node:path';
import {
  checkPluginUpdate, compareVersions, DEFAULT_BRANCH, DEFAULT_GITHUB_REPO, INSTALL_META_FILE,
  readResponseBytesWithIdleTimeout, requiresManualMerge, runCommandAsync,
} from '../self-updater.js';

// Known public upstream commit integrated into this build. Never compare with a
// private HEAD, a guessed version tag, or a repository supplied by a chat.
const INTEGRATED_UPSTREAM = '81a0d5a2a5c79731dd115b13242119cf49400e04';
const REPO = DEFAULT_GITHUB_REPO.toLowerCase();
const SHA = /^[0-9a-f]{40}$/i;

export function isCustomUpdateRoot(root, readJsonSafe) {
  if (fs.existsSync(path.join(root, '.git'))) return requiresManualMerge(root);
  return readJsonSafe(path.join(root, INSTALL_META_FILE), null)?.branch === 'custom';
}

export async function integratedUpstreamBase(root, run = runCommandAsync) {
  if (!fs.existsSync(path.join(root, '.git'))) return INTEGRATED_UPSTREAM;
  const git = (...args) => run('git', args, { cwd: root, timeoutMs: 3000 });
  const url = await git('remote', 'get-url', 'upstream');
  const slug = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(url.stdout.trim())?.[1]?.toLowerCase();
  if (url.status !== 0 || slug !== REPO) return INTEGRATED_UPSTREAM;
  const base = await git('merge-base', 'HEAD', 'refs/remotes/upstream/main');
  const sha = base.stdout.trim().toLowerCase();
  if (base.status !== 0 || !SHA.test(sha) || sha === INTEGRATED_UPSTREAM) return INTEGRATED_UPSTREAM;
  // A stale remote tracking ref must not move the known baseline backwards.
  const ancestry = await git('merge-base', '--is-ancestor', INTEGRATED_UPSTREAM, sha);
  return ancestry.status === 0 ? sha : INTEGRATED_UPSTREAM;
}

function stableVersion(raw) {
  const match = /^v?(\d{1,9}\.\d{1,9}\.\d{1,9})(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i.exec(String(raw ?? '').trim());
  if (!match || match[1].split('.').some(n => /^0\d/.test(n))) return '';
  return match[1];
}

function alreadyNotified(state, version, key) {
  if (state?.pendingStable === key || state?.lastNotifiedKey === key) return true;
  const previous = stableVersion(state?.stableByRepo?.[REPO]);
  if (previous && compareVersions(previous, version) >= 0) return true;
  // Legacy records had only stable:<version> and/or lastNotifiedVersion.
  const oldKey = String(state?.lastNotifiedKey ?? '');
  if (state?.lastNotifiedChannel === 'beta' || oldKey.startsWith('beta:')) return false;
  const scoped = /^stable:([^@]+)@(.+)$/.exec(oldKey);
  if (String(state?.lastNotifiedRepo || scoped?.[1] || REPO).toLowerCase() !== REPO) return false;
  const legacy = stableVersion(state?.lastNotifiedVersion || scoped?.[2] || oldKey.replace(/^stable:/, ''));
  return !!legacy && compareVersions(legacy, version) >= 0;
}

function safeSubject(message) {
  const subject = String(message ?? '').slice(0, 512).split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\[CQ:[^\]]*\]/gi, '')
    .replace(/[\[\]@]/g, '').replace(/\s+/g, ' ').trim();
  if (/^merge\b|:\/\/|www\.|github\.com|[\w.-]+\/[\w.-]+|一键.*(?:更新|升级)|npm\s+run/i.test(subject)) return '';
  return Array.from(subject).slice(0, 72).join('');
}

// The compare call is optional, happens only for unseen stable updates and is
// bounded because GitHub may include file patches. Never use response URLs.
async function compareInfo(fetchImpl, base, head) {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/compare/${base}...${head}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-hakimipara-updater' },
      signal: AbortSignal.timeout(7000),
    });
    if (res.status === 404 || res.status === 422) return null;
    if (!res.ok) return {};
    const { buffer } = await readResponseBytesWithIdleTimeout(res, {
      maxBytes: 3 * 1024 * 1024, idleTimeoutMs: 4000, maxTotalMs: 7000,
    });
    const data = JSON.parse(buffer.toString('utf8'));
    if (data.status !== 'ahead' || data.merge_base_commit?.sha !== base
      || !Array.isArray(data.commits) || data.commits.at(-1)?.sha !== head) return null;
    return data;
  } catch { return {}; } // Rate limits/timeouts can fall back to the checked upstream commit.
}

async function buildNotice(root, remote, from, version, fetchImpl) {
  const head = remote.commitSha.toLowerCase();
  let base = await integratedUpstreamBase(root);
  if (base === head || head === INTEGRATED_UPSTREAM) return '';
  let info = await compareInfo(fetchImpl, base, head);
  if (!info && base !== INTEGRATED_UPSTREAM) {
    base = INTEGRATED_UPSTREAM;
    info = await compareInfo(fetchImpl, base, head);
  }
  if (!info) return '';
  const titles = [...new Set((info.commits || []).slice().reverse()
    .map(c => safeSubject(c?.commit?.message)).filter(s => s && !/^chore\(release\)/i.test(s)))];
  const count = Number.isSafeInteger(info.total_commits) && info.total_commits > 0 ? info.total_commits : 0;
  const summary = titles.length ? titles.slice(0, 3) : [safeSubject(remote.commitMessage) || '上游已更新，具体改动见下方对比。'];
  return [
    `AGY 哈基米有新稳定版 v${version}（当前 v${from}）`,
    `更新摘要${count ? `（共 ${count} 次提交）` : ''}`,
    ...summary.map(title => `• ${title}`),
    '查看上游改动',
    `https://github.com/${DEFAULT_GITHUB_REPO}/compare/${base}...${head}`,
    'custom 分支已保护。请在服务器仓库运行 npm run update:preview 预览冲突，审核后手动合并。',
  ].join('\n');
}

export function createStableUpdateNotice({
  stateFile, getCfg, getBot, canMessage, readJsonSafe, atomicWriteJson, log,
  fetchImpl, checkUpdate = checkPluginUpdate,
}) {
  let running;
  function recipient() {
    const cfg = getCfg();
    if (typeof cfg?.ownerQQ !== 'string' && typeof cfg?.ownerQQ !== 'number') return 0;
    const id = String(cfg?.ownerQQ ?? '').trim();
    if (cfg?.updater?.notifyOwnerQQ !== true || !/^[1-9]\d{4,14}$/.test(id) || !canMessage(id)) return 0;
    return Number(id);
  }
  async function poll(root) {
    const bot = getBot();
    const owner = recipient();
    if (!owner || !bot?.isConnected || typeof bot.call !== 'function') return;
    const res = await checkUpdate({
      codeRoot: root, repo: DEFAULT_GITHUB_REPO, channel: 'stable', branch: DEFAULT_BRANCH, fetchImpl,
    });
    const remote = res?.remote;
    const version = stableVersion(remote?.version);
    const from = String(res?.local?.version ?? '').replace(/^v/i, '').split('+')[0];
    if (!res?.ok || !res.hasUpdate || !res.versionBump || res.branchExists === false || res.channel !== 'stable'
      || remote?.channel !== 'stable' || remote.branch !== DEFAULT_BRANCH || String(remote.repo).toLowerCase() !== REPO
      || typeof remote.commitSha !== 'string' || !SHA.test(remote.commitSha) || !version
      || !/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[a-z\d.-]{1,40})?$/i.test(from)
      || compareVersions(version, from) <= 0) return;

    const key = `stable:${REPO}@${version}`;
    const state = () => readJsonSafe(stateFile, {}, fs.existsSync(stateFile));
    if (alreadyNotified(state(), version, key)) return;
    const message = await buildNotice(root, remote, from, version, fetchImpl);
    if (!message || recipient() !== owner || getBot() !== bot || !bot.isConnected) return;
    const prev = state();
    if (alreadyNotified(prev, version, key)) return;

    // Reserve durably before OneBot. A lost receipt (including a restart during
    // delivery) cannot safely be retried. Explicit rejection releases the key.
    atomicWriteJson(stateFile, { ...prev, pendingStable: key });
    try {
      await bot.call('send_private_msg', { user_id: owner, message, auto_escape: true }, { timeoutMs: 15000 });
    } catch (error) {
      if (error?._notSentOverWs || error?.name === 'OneBotApiError') {
        atomicWriteJson(stateFile, prev);
        log('[updater] 主人私聊未发出，下次检查重试');
      } else {
        log('[updater] 主人私聊回执不明，已停止重复提醒');
      }
      return;
    }
    atomicWriteJson(stateFile, {
      ...prev, pendingStable: undefined, lastNotifiedKey: key, lastNotifiedRepo: REPO,
      lastNotifiedChannel: 'stable', lastNotifiedVersion: version,
      stableByRepo: { ...prev?.stableByRepo, [REPO]: version },
      remoteShortSha: remote.commitSha.slice(0, 7), notifiedAt: Date.now(),
    });
    log(`[updater] 已向主人 QQ 私聊提醒上游稳定版 v${version}`);
  }
  return function notify(root) {
    if (!running) running = poll(root).catch(() => log('[updater] 稳定版检查未完成，下次定时检查继续'))
      .finally(() => { running = undefined; });
    return running;
  };
}
