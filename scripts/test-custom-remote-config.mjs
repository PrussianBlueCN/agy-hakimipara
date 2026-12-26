import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_REMOTE_TASK_CONFIG,
  extractRemoteTaskModelPrefix,
  normalizeAgyKeywordToCommand,
  normalizeRemoteTaskConfig,
  normalizeRemoteTaskModel,
  parseExtraAllowedIds,
  parseRemoteTaskCommand,
} from '../src/remote-task/command-and-prompt.js';
import { taskSelection } from '../src/remote-task-cli.js';

test('remote tasks default off and old configs cannot opt into ordinary chat triggers', () => {
  assert.deepEqual(normalizeRemoteTaskConfig(), DEFAULT_REMOTE_TASK_CONFIG);
  for (const value of [undefined, null, 1, 'true', true, {}, []]) {
    const cfg = normalizeRemoteTaskConfig({
      enabled: true, allowKeywordTrigger: value, allowChatDispatch: value, smartRouting: value,
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.allowKeywordTrigger, false);
    assert.equal(cfg.allowChatDispatch, false);
    assert.equal(cfg.allowWechat, false);
    assert.equal(cfg.smartRouting, false);
    assert.deepEqual([...parseExtraAllowedIds({ remoteTask: cfg })], []);
    assert.deepEqual(normalizeRemoteTaskConfig(JSON.parse(JSON.stringify(cfg))), cfg);
  }
  assert.equal(normalizeAgyKeywordToCommand('让 AGY 排查日志'), '/agy 排查日志');
  for (const text of ['让 AGY 排查日志', 'AGY 暂停', '把周报改成 PDF', '最近 AGY 怎么样']) {
    assert.equal(parseRemoteTaskCommand(text), null);
  }
});

test('remote task config preserves CLI catalog IDs and supported model effort', () => {
  const ids = ['Provider/Model-x:preview', 'A'.repeat(140), 'gemini-helium', 'model123'];
  for (const model of ids) {
    const cfg = normalizeRemoteTaskConfig({ model, effort: 'high' });
    assert.equal(cfg.model, model);
    assert.equal(cfg.effort, 'high');
    assert.deepEqual(taskSelection({ ids }, cfg.model, cfg.effort), { model, effort: 'high' });
  }
  assert.equal(normalizeRemoteTaskModel('FLASH-Lite'), 'flash_lite');
  assert.equal(normalizeRemoteTaskModel(' GEMINI-4-neon-high '), 'GEMINI-4-neon-high');
  assert.equal(normalizeRemoteTaskConfig({ model: 'gemini-pro-orchestrator', effort: 'high' }).effort, '');
  assert.equal(normalizeRemoteTaskConfig({ effort: 'unknown' }).effort, '');
  for (const id of ['new', 'file', 'MODEL', '-bad', 'a b', 'a'.repeat(141), 'a;b']) {
    assert.equal(normalizeRemoteTaskModel(id), '');
  }
});

test('remote task config preserves existing limits and explicit permissions', () => {
  const cfg = normalizeRemoteTaskConfig({
    enabled: 'true', allowWechat: 'true', smartRouting: false,
    extraAllowedQQs: ['12345', '56789'], bootPrewarm: false,
    archiveConversation: true, streamFirstBubble: false,
    timeoutMs: 6_000_000, sessionReuseMaxAgeMs: 3_000_000_000, routerTimeoutMs: 50_000,
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.allowWechat, false);
  assert.equal(cfg.smartRouting, false);
  assert.deepEqual([...parseExtraAllowedIds({ remoteTask: cfg })], ['12345', '56789']);
  assert.equal(cfg.bootPrewarm, false);
  assert.equal(cfg.archiveConversation, true);
  assert.equal(cfg.streamFirstBubble, false);
  assert.equal(cfg.timeoutMs, 3_600_000);
  assert.equal(cfg.sessionReuseMaxAgeMs, 7 * 86_400_000);
  assert.equal(cfg.routerTimeoutMs, 20_000);
});

test('selecting a conversation never replays the task or sends an implicit prompt', () => {
  const base = { kind: 'dispatch', modelOverride: '', isSlash: true };
  assert.deepEqual(parseRemoteTaskCommand('/agy 新建 整理周报'), {
    ...base, taskText: '整理周报', fresh: true,
  });
  for (const text of ['/agy 继续 T2 改成 PDF', '/agy T2 改成 PDF', '/agy 续派 2 改成 PDF']) {
    assert.deepEqual(parseRemoteTaskCommand(text), { ...base, taskText: '改成 PDF', refTaskId: 'T2' });
  }
  for (const text of ['T2', 'resumeT2', 'resume T2', 'RESUMEt02']) {
    assert.deepEqual(parseRemoteTaskCommand('/agy ' + text), {
      kind: 'resumeSelect', modelOverride: '', isSlash: true, refTaskId: 'T2',
    });
  }
  for (const text of ['继续','resume']) {
    assert.deepEqual(parseRemoteTaskCommand('/agy ' + text), { kind: 'resumeList', isSlash: true });
  }
  for (const text of ['resumeT0','resumeT','resume T1a','resume 0','resumeT2C','继续 换成 PDF','续派 T1a']) {
    assert.equal(parseRemoteTaskCommand('/agy ' + text).kind, 'help');
  }
  assert.equal(parseRemoteTaskCommand('/agy T0').kind, 'help');
});

test('file delivery flag remains in the task for every supported placement of model and session controls', () => {
  const taskText = '--file 做报告\n第二页加表格';
  for (const prefix of ['', '新建 ', '继续 T2 ', 'T2 ']) {
    const cmd = parseRemoteTaskCommand('/agy ' + prefix + taskText);
    assert.equal(cmd.taskText, taskText);
    assert.equal(cmd.modelOverride, '');
    assert.equal(Boolean(cmd.fresh), prefix === '新建 ');
    assert.equal(cmd.refTaskId, prefix.includes('T2') ? 'T2' : undefined);
  }
  for (const [prefix, model] of [
    ['--flash-lite 新建', 'flash_lite'], ['T2 -m Provider/Model-x:low', 'Provider/Model-x:low'],
    ['--model=Vendor/Case-ID:variant 继续 T2', 'Vendor/Case-ID:variant'],
    ['新建 --model model123', 'model123'], ['--gemini-4-neon-high', 'gemini-4-neon-high'],
  ]) {
    const cmd = parseRemoteTaskCommand('/agy ' + prefix + ' ' + taskText);
    assert.equal(cmd.taskText, taskText);
    assert.equal(cmd.modelOverride, model);
  }
  assert.deepEqual(extractRemoteTaskModelPrefix(taskText), { flag: '', next: taskText });
  assert.deepEqual(extractRemoteTaskModelPrefix('--flash ' + taskText), { flag: 'flash', next: taskText });
  assert.equal(parseRemoteTaskCommand('/agy --file').taskText, '--file');
});

test('a missing or invalid explicit model never silently becomes a task on another model', () => {
  for (const text of ['--model', '--model=', '-m', '-m --file 做报告', '--model new 做报告', '--model=invalid! 做报告']) {
    assert.equal(extractRemoteTaskModelPrefix(text).invalid, true);
    for (const prefix of ['/agy ', '/agy 新建 ', '/agy T2 ']) {
      assert.deepEqual(parseRemoteTaskCommand(prefix + text), { kind: 'help', isSlash: true });
    }
  }
});
