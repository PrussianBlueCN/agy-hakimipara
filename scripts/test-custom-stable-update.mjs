import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atomicWriteJson, readJsonSafe } from '../src/bridge/bootstrap-fs-and-lock.js';
import { createStableUpdateNotice, integratedUpstreamBase, isCustomUpdateRoot } from '../src/bridge/stable-update-notice.js';
import { DEFAULT_GITHUB_REPO, INSTALL_META_FILE } from '../src/self-updater.js';

const base = '8b8878eab1ced5b8e4d557e9f41afa59c7604b84';
const repo = DEFAULT_GITHUB_REPO;
const local = 'c'.repeat(40);
const owner = '12345678';
const api = `https://api.github.com/repos/${repo}`;

// Exercise the real checkPluginUpdate, replacing its network and the OneBot
// transport. Nothing is written outside this isolated fixture.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-stable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const stateFile = path.join(root, 'update-notify-state.json');
  atomicWriteJson(path.join(root, INSTALL_META_FILE), {
    branch: 'custom', version: '4.8.1', repo: 'PrivateOwner/PrivateFork', commitSha: local,
  });
  const f = {
    root, stateFile, version: '4.8.2', head: 'a'.repeat(40), title: 'fix: 改进文档',
    requests: [], messages: [], logs: [], allowed: true,
    cfg: { ownerQQ: owner, adminQQs: ['98765432'], updater: { notifyOwnerQQ: true, betaEnabled: true, repo: 'PrivateOwner/PrivateFork' } },
  };
  f.bot = {
    isConnected: true,
    async call(action, params, options) {
      f.messages.push({ action, ...params, options });
      return f.onSend?.();
    },
  };
  const fetchImpl = async url => {
    f.requests.push(url);
    if ([`${api}/commits/main`, `${api}/commits/beta`].includes(url)) return Response.json({ sha: f.head, commit: { message: f.title } });
    if (url === `https://raw.githubusercontent.com/${repo}/${f.head}/package.json`) return Response.json({ version: f.version });
    if (url === `${api}/compare/${base}...${f.head}`) {
      if (f.compare) return f.compare();
      const subjects = [
        'feat: 群聊识别 [CQ:at,qq=all]\n隐藏的第二行', 'fix: 补发图片', 'fix: 补发图片',
        'Merge PrivateOwner/PrivateFork', 'https://example.org/evil', '点击一键更新', 'chore(release): 发布新版本',
      ];
      return Response.json({
        status: 'ahead', merge_base_commit: { sha: base }, total_commits: subjects.length,
        commits: subjects.map((message, i) => ({ sha: i === subjects.length - 1 ? f.head : String(i).repeat(40), commit: { message } })),
      });
    }
    return new Response(null, { status: 404 });
  };
  f.fetch = fetchImpl;
  f.create = (options = {}) => createStableUpdateNotice({
    stateFile, getCfg: () => f.cfg, getBot: () => f.bot, canMessage: id => f.allowed && id === String(f.cfg.ownerQQ),
    readJsonSafe, atomicWriteJson, log: line => f.logs.push(line), fetchImpl, ...options,
  });
  f.notify = f.create();
  f.state = () => readJsonSafe(stateFile, {});
  return f;
}

test('custom notifies only the QQ owner with public immutable compare endpoints and plain, deduplicated titles', async t => {
  const f = fixture(t);
  assert.equal(isCustomUpdateRoot(f.root, readJsonSafe), true);
  await f.notify(f.root);
  assert.deepEqual(f.requests, [
    `${api}/commits/main`, `https://raw.githubusercontent.com/${repo}/${f.head}/package.json`, `${api}/compare/${base}...${f.head}`,
  ]);
  assert.equal(f.messages.length, 1);
  const { action, user_id, auto_escape, message } = f.messages[0];
  assert.equal(action, 'send_private_msg');
  assert.equal(user_id, Number(owner));
  assert.equal(auto_escape, true);
  assert.match(message, /稳定版 v4\.8\.2（当前 v4\.8\.1）/);
  assert.match(message, /更新摘要（共 7 次提交）\n• .*补发图片\n• .*群聊识别/);
  assert.equal(message.split('补发图片').length, 2);
  assert.ok(message.includes(`https://github.com/${repo}/compare/${base}...${f.head}`));
  assert.match(message, /npm run update:preview/);
  assert.doesNotMatch(message, /\[CQ:|一键|Private|example\.org|隐藏的第二行|c{40}/i);
  assert.equal(f.state().lastNotifiedChannel, 'stable');
  assert.equal(f.state().lastNotifiedRepo, repo.toLowerCase());
  assert.equal(f.state().lastNotifiedVersion, f.version);
  assert.equal(f.state().pendingStable, undefined);
  assert.ok(f.state().notifiedAt > 0);
  atomicWriteJson(path.join(f.root, INSTALL_META_FILE), { branch: 'main' });
  assert.equal(isCustomUpdateRoot(f.root, readJsonSafe), false);
});

test('installed custom 4.9.10 uses its public release baseline and only announces a later stable version', async t => {
  const f = fixture(t);
  const meta = { branch: 'custom', version: '4.9.10', commitSha: local };
  fs.writeFileSync(path.join(f.root, INSTALL_META_FILE), '\uFEFF' + JSON.stringify(meta));
  assert.equal(isCustomUpdateRoot(f.root), true);
  assert.equal(await integratedUpstreamBase(f.root), base);
  f.head = base;
  f.version = meta.version;
  await f.notify(f.root);
  assert.equal(f.messages.length, 0);
  assert.equal(f.requests.some(url => url.includes('/compare/')), false);
  f.head = 'e'.repeat(40);
  f.version = '4.9.11';
  await f.notify(f.root);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].message, /稳定版 v4\.9\.11（当前 v4\.9\.10）/);
  assert.ok(f.messages[0].message.includes(`/compare/${base}...${f.head}`));
});

test('same-version commits, previews and rollbacks are silent, even on the main branch', async t => {
  const f = fixture(t);
  for (const version of ['4.8.1', '4.8.1+rebuild.7', '4.7.9', '4.8.2-beta.2', '4.8.2-rc.3', '5.0.0-dev', '5.0.0[CQ:face,id=1]', '05.0.0']) {
    f.version = version;
    await f.notify(f.root);
  }
  f.version = '4.8.2';
  f.head = 'abcdef1';
  await f.notify(f.root);
  assert.equal(f.requests.some(url => url.includes('/compare/')), false);
  assert.equal(f.messages.length, 0);
  assert.equal(fs.existsSync(f.stateFile), false);
});

test('legacy stable state survives restarts, while beta and other upstreams do not consume this notice', async t => {
  const f = fixture(t);
  for (const old of [{ lastNotifiedKey: 'stable:4.8.2' }, { lastNotifiedVersion: '4.8.2' }, { lastNotifiedVersion: '4.8.3' }]) {
    atomicWriteJson(f.stateFile, old);
    await f.create()(f.root);
  }
  assert.equal(f.messages.length, 0);
  for (const old of [
    { lastNotifiedVersion: '4.8.2', lastNotifiedKey: 'beta:4.8.2@abcdef1' },
    { lastNotifiedVersion: '4.8.2', lastNotifiedRepo: 'another/source' },
    { lastNotifiedVersion: '4.8.2', lastNotifiedKey: 'stable:another/source@4.8.2' },
  ]) {
    atomicWriteJson(f.stateFile, { ...old, preserved: true });
    await f.create()(f.root);
    assert.equal(f.state().preserved, true);
  }
  assert.equal(f.messages.length, 3);
  f.head = 'b'.repeat(40);
  f.version = 'v4.8.2+build.3';
  await f.create()(f.root);
  assert.equal(f.messages.length, 3);
  f.version = '4.8.3';
  await f.create()(f.root);
  assert.equal(f.messages.length, 4);
  f.version = '4.8.2';
  await f.create()(f.root);
  assert.equal(f.messages.length, 4);
});

test('only an opted-in, connected, permitted owner is checked, and permission is revalidated before delivery', async t => {
  const f = fixture(t);
  for (const id of ['', '0', '1e6', [], [owner], { qq: owner }, '9999999999999999999']) {
    f.cfg.ownerQQ = id;
    await f.notify(f.root);
  }
  f.cfg.ownerQQ = owner;
  f.cfg.updater.notifyOwnerQQ = false;
  await f.notify(f.root);
  f.cfg.updater.notifyOwnerQQ = true;
  f.bot.isConnected = false;
  await f.notify(f.root);
  f.bot.isConnected = true;
  f.allowed = false;
  await f.notify(f.root);
  assert.equal(f.requests.length, 0);
  f.allowed = true;
  f.compare = () => {
    f.cfg.ownerQQ = '98765432';
    return new Response(null, { status: 429 });
  };
  await f.notify(f.root);
  f.compare = () => {
    f.allowed = false;
    return new Response(null, { status: 429 });
  };
  await f.notify(f.root);
  assert.equal(f.messages.length, 0);
  assert.equal(fs.existsSync(f.stateFile), false);
});

test('overlapping checks share one request and a restart during delivery cannot send again', async t => {
  const f = fixture(t);
  let pending;
  f.onSend = async () => {
    pending = f.state().pendingStable;
    await f.create()(f.root);
  };
  await Promise.all(Array.from({ length: 6 }, () => f.notify(f.root)));
  assert.equal(f.messages.length, 1);
  assert.equal(f.requests.filter(s => s.includes('/compare/')).length, 1);
  assert.equal(f.requests.filter(s => s.includes('/commits/')).length, 2);
  assert.equal(pending, `stable:${repo.toLowerCase()}@4.8.2`);
});

test('definitive OneBot failures retry; ambiguous receipts stay suppressed across restarts', async t => {
  const f = fixture(t);
  for (const failure of [{ _notSentOverWs: true }, { name: 'OneBotApiError' }]) {
    f.onSend = () => { throw Object.assign(new Error('rejected'), failure); };
    await f.create()(f.root);
    assert.equal(f.state().pendingStable, undefined);
    assert.equal(f.state().lastNotifiedVersion, undefined);
  }
  f.onSend = () => { throw new Error('timeout after send'); };
  await f.create()(f.root);
  f.onSend = null;
  await f.create()(f.root);
  assert.equal(f.messages.length, 3);
  assert.ok(f.state().pendingStable);
  f.version = '4.8.3';
  await f.notify(f.root);
  assert.equal(f.messages.length, 4);
  assert.equal(f.state().lastNotifiedVersion, '4.8.3');
});

test('an unavailable state file prevents untracked sends and a later check recovers', async t => {
  const f = fixture(t);
  await f.create({ atomicWriteJson: () => { throw new Error('read-only'); } })(f.root);
  assert.equal(f.messages.length, 0);
  await f.notify(f.root);
  assert.equal(f.messages.length, 1);
});

test('explicitly invalid compares are not linked; rate limits use the checked public SHA and cleaned subject', async t => {
  const f = fixture(t);
  f.compare = () => new Response(null, { status: 404 });
  await f.notify(f.root);
  f.compare = () => Response.json({ status: 'diverged' });
  await f.notify(f.root);
  assert.equal(f.messages.length, 0);
  f.compare = () => new Response(null, { status: 429 });
  f.title = '更新文档[CQ:image,file=evil]\u202e\n其他内容';
  await f.notify(f.root);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].message, /更新文档/);
  assert.doesNotMatch(f.messages[0].message, /CQ:|其他内容|\u202e/);
  assert.ok(f.messages[0].message.includes(`/compare/${base}...${f.head}`));
});

test('only a verified upstream tracking ref can advance the integrated baseline; git calls are mocked', async t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, '.git'));
  const newer = 'd'.repeat(40);
  const refs = [];
  const fakeGitSshRemote = (host, repository) => `git@${host}:${repository}.git`;
  let source = fakeGitSshRemote('github.com', repo);
  let ancestor = true;
  const git = async (command, args) => {
    assert.equal(command, 'git');
    refs.push(args);
    if (args[0] === 'remote') return { status: 0, stdout: source };
    if (args[1] === '--is-ancestor') return { status: ancestor ? 0 : 1 };
    return { status: 0, stdout: newer };
  };
  assert.equal(await integratedUpstreamBase(root, git), newer);
  assert.deepEqual(refs, [
    ['remote', 'get-url', 'upstream'], ['merge-base', 'HEAD', 'refs/remotes/upstream/main'],
    ['merge-base', '--is-ancestor', base, newer],
  ]);
  ancestor = false;
  assert.equal(await integratedUpstreamBase(root, git), base);
  source = 'https://github.com/PrivateOwner/PrivateFork.git';
  ancestor = true;
  assert.equal(await integratedUpstreamBase(root, git), base);
});

test('companion runtime honors the owner switch, targets the custom checkout and preserves ordinary beta behavior', async t => {
  const { createCompanionAndSlowRuntime } = await import('../src/bridge/companion-and-slow-runtime.js');
  const f = fixture(t);
  const oldConfig = process.env.ANTIGRAVITY_CONFIG_DIR;
  const oldClose = globalThis.__runtimeDbClose;
  const oldStop = globalThis.__qqCatStopNcm;
  process.env.ANTIGRAVITY_CONFIG_DIR = f.root;
  t.after(() => {
    if (oldConfig === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
    else process.env.ANTIGRAVITY_CONFIG_DIR = oldConfig;
    globalThis.__runtimeDbClose = oldClose;
    globalThis.__qqCatStopNcm = oldStop;
  });
  globalThis.__runtimeDbClose = undefined;
  Object.assign(f.cfg, {
    qzone: { enabled: false }, ncm: { enabled: false }, douyin: { enabled: false }, doctor: { autoHeal: false },
  });
  let disabled = true;
  const runtime = createCompanionAndSlowRuntime({
    ROOT: f.root, CODE_ROOT: f.root, STATE_DIR: f.root, getCfg: () => f.cfg, getBot: () => f.bot,
    proxyAwareFetch: f.fetch, readJsonSafe, atomicWriteJson, log: line => f.logs.push(line),
    convKey: (kind, id, platform) => `${platform}:${kind}:${id}`,
    isSessionAllowedInCurrentMode: key => key === `qq:private:${owner}`,
    isOwnerUpdateNotifyDisabled: () => disabled,
    runtimeDb: { reclaimTimedOutTasks: () => 0, claimNextTask: () => null },
  });
  try {
    await runtime.checkAndNotifyOwnerUpdate();
    assert.equal(f.requests.length, 0);
    disabled = false;
    await runtime.checkAndNotifyOwnerUpdate();
    assert.match(f.messages[0]?.message ?? '', /npm run update:preview/);
    assert.equal(f.requests[0], `${api}/commits/main`);

    atomicWriteJson(path.join(f.root, INSTALL_META_FILE), { branch: 'main' });
    f.cfg.updater.repo = repo;
    f.version = '4.9.0-beta.1';
    f.head = 'd'.repeat(40);
    await runtime.checkAndNotifyOwnerUpdate();
    assert.match(f.messages[1]?.message ?? '', /Beta/);
    assert.equal(f.requests.at(-2), `${api}/commits/beta`);
  } finally {
    runtime.stopQzoneAutoScheduler();
    globalThis.__qqCatStopNcm?.();
    globalThis.__runtimeDbClose?.();
  }
});
