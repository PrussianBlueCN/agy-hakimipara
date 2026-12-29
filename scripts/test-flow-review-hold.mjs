// No real home, systemd, sockets or Google calls. Every CLI runs with stubbed units.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createReviewHold} from '../deploy/flow/review-hold.mjs';

const entry = fileURLToPath(new URL('../deploy/flow/review-hold.mjs', import.meta.url));
const marker = home => path.join(home, 'hakimi-review-hold');

function temp(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(parent, 'hk-flow-hold-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(home)), parent);
    assert.ok(path.basename(home).startsWith('hk-flow-hold-'));
    fs.rmSync(home, {recursive:true, force:true});
  });
  return home;
}

// Run the real CLI parser without interacting with the host's service manager.
function cli(home, args, state = {}) {
  const script = `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    import {pathToFileURL} from 'node:url';
    const state = JSON.parse(process.env.TEST_UNITS);
    const stat = fs.lstatSync;
    fs.lstatSync = (file, opts) => file === '/run/hakimi-flow/bridge.sock'
      ? state.staleSocket : stat(file, opts);
    cp.execFileSync = (file, args) => {
      if (state.error || file !== '/usr/bin/systemctl' || args[0] !== 'show') {
        throw Error('private-failure-canary');
      }
      const unit = args.at(-1);
      if (!['hakimi-flow.socket','hakimi-flow.service'].includes(unit)) throw Error('wrong unit');
      const active = (unit.endsWith('.socket') ? state.socket : state.service) ?? 'inactive';
      return 'LoadState=' + (state.load ?? 'loaded') + '\\nActiveState=' + active + '\\n';
    };
    syncBuiltinESMExports();
    await import(pathToFileURL(process.argv[1]).href);
  `;
  const res = spawnSync(process.execPath, ['--input-type=module','-e',script,entry,...args], {
    env: {...process.env, HOME:home, USERPROFILE:home, FLOW_MCP_HOME:home,
      TEST_UNITS:JSON.stringify(state)}, encoding:'utf8', timeout:10000, windowsHide:true,
  });
  if (res.error) throw res.error;
  assert.doesNotMatch(res.stdout+res.stderr, /private-failure-canary|secret-canary/);
  return {status:res.status, data:res.stdout ? JSON.parse(res.stdout) : null};
}

test('Only explicit review causes can latch the bridge', async t => {
  const home = temp(t);
  const hold = createReviewHold(home);
  assert.equal(hold.paused, false);
  assert.equal(hold.code, '');
  for (const reason of ['outcome_unknown','moderation_blocked','secret-canary',null,{}]) {
    assert.equal(await hold.hold(reason), false);
  }
  assert.equal(hold.paused, false);
  assert.deepEqual(fs.readdirSync(home), []);
});

for (const reason of ['account_flagged','verification_required']) {
  test('The first reason survives restarts and does not expire: '+reason, async t => {
    const home = temp(t);
    const latch = createReviewHold(home);
    const first = latch.hold(reason);
    assert.equal(latch.paused,true);
    assert.equal(await first,true);
    assert.equal(await latch.hold('verification_required'),true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(marker(home)).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(marker(home),'utf8'),reason+'\n');
    fs.utimesSync(marker(home),1,1);
    const next = createReviewHold(home);
    assert.equal(next.paused,true);
    assert.equal(next.code,reason);
    fs.unlinkSync(marker(home));
    assert.equal(next.paused,true, 'removing the file cannot resume a running bridge');
  });
}

test('Missing home, damaged, oversized and non-file markers fail closed', t => {
  const home = temp(t);
  assert.equal(createReviewHold(path.join(home,'absent')).paused,true);
  for (const data of ['', 'secret-canary', 'x'.repeat(1024)]) {
    fs.writeFileSync(marker(home),data);
    assert.equal(createReviewHold(home).code,'verification_required');
  }
  assert.deepEqual(cli(home,['--status']), {
    status:0,data:{ok:true, paused:true, code:'verification_required'},
  });
  fs.unlinkSync(marker(home));
  fs.mkdirSync(marker(home));
  assert.equal(createReviewHold(home).paused,true);
  assert.equal(cli(home,['--acknowledge-reviewed']).status,1);
  assert.ok(fs.lstatSync(marker(home)).isDirectory());
});

test('A failed exclusive write is reported without unpausing or replacing a marker', async t => {
  const home = temp(t);
  const latch = createReviewHold(home);
  fs.writeFileSync(marker(home),'secret-canary');
  assert.equal(await latch.hold('account_flagged'),false);
  assert.equal(latch.paused,true);
  assert.equal(latch.code,'account_flagged');
  assert.equal(fs.readFileSync(marker(home),'utf8'),'secret-canary');
  assert.equal(cli(home,['--status']).data.code,'verification_required');
});

test('Only explicit acknowledgement with both units down can clear the hold', async t => {
  const home = temp(t);
  await createReviewHold(home).hold('account_flagged');
  for (const state of [{socket:'active'}, {service:'active'}, {service:'activating'},
    {socket:'deactivating'}, {load:'not-found'}, {error:true}, {staleSocket:true}]) {
    assert.deepEqual(cli(home,['--acknowledge-reviewed'],state), {
      status:1,data:{ok:false,paused:true,code:'account_flagged'},
    });
  }
  for (const args of [[],['--reset'],['--acknowledge-reviewed','secret-canary']]) {
    assert.equal(cli(home,args).status,2);
    assert.ok(fs.existsSync(marker(home)));
  }
  assert.deepEqual(cli(home,['--acknowledge-reviewed']), {
    status:0,data:{ok:true, paused:false,code:''},
  });
  assert.deepEqual(fs.readdirSync(home),[]);
  assert.equal(createReviewHold(home).paused,false);
});
