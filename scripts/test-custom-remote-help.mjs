import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteTaskRunner, parseRemoteTaskCommand } from '../src/remote-task-runner.js';
import { createPriorityCommands } from '../src/bridge/priority-commands.js';

test('QQ /agyhelp and /agy 帮助 show the same local guide without starting or linking a task', async () => {
  const cfg = { ownerQQ: '11111', remoteTask: { enabled: true, extraAllowedIds: '22222', resumeCount: 3 } };
  const sent = [];
  let calls = 0;
  const nope = () => { calls++; throw Error('must not call a backend'); };
  const runner = createRemoteTaskRunner({
    getCfg: () => cfg, executeAgyCliTurnFn: nope, executeClientLsTurnFn: nope, createStandbyCascadeFn: nope,
    sendToQQ: async (key, msg, options) => {
      const mid = String(71000 + sent.length);
      sent.push({ key, msg, options, mid });
      options.onSentMessageId?.(mid);
      return { message_id: mid };
    },
  });
  const intake = createPriorityCommands({ remoteTaskRunner: runner, handleAdminSlashCommand: () => false });
  let messageId = 300;
  async function post(text, kind = 'private', uid = '11111', quote) {
    const id = kind === 'group' ? '33333' : uid;
    const event = { post_type: 'message', message_type: kind, message_id: ++messageId, user_id: uid, self_id: '99999',
      ...(kind === 'group' ? { group_id: id } : {}),
      message: [...(quote ? [{ type: 'reply', data: { id: quote } }] : []), { type: 'text', data: { text } }] };
    return intake({ kind, id, event, cfg, prep: { key: 'qq:' + kind + ':' + id, incomingChannel: 'qq', plainContent: text,
      isOwner: uid === cfg.ownerQQ, quotedMessageId: quote, quoteTargetIsSelf: Boolean(quote) } });
  }
  for (const [kind, uid] of [['private', '11111'], ['group', '22222']]) {
    const before = sent.length;
    for (const cmd of ['/agyhelp', '/agy 帮助', '/agy help', ' /AGYHELP ']) {
      assert.equal(await post(cmd, kind, uid), true);
      const { msg, key, options } = sent.at(-1);
      assert.equal(options.ai, false);
      assert.equal(key, 'qq:' + kind + ':' + (kind === 'group' ? '33333' : uid));
      assert.equal(msg, sent[before].msg);
      for (const text of ['新建','最近最多 3 段','引用','/agy resumeT1','/agy T1','/agy 状态','/agy 取消',
        '/答 D1 1','普通聊天','10 MiB','--file','--model','/agyhelp']) assert.ok(msg.includes(text), text);
      assert.doesNotMatch(msg, /\/mt|rtk_|11111|22222|33333|99999|\|[- |]*\|/);
    }
    assert.equal(sent.length, before + 4);
    await post('谢谢', kind, uid, sent.at(-1).mid);
    assert.equal(sent.length, before + 4);
  }
  cfg.remoteTask.resumeCount = 5;
  await post('/agyhelp');
  assert.match(sent.at(-1).msg, /最近最多 5 段/);
  const n = sent.length;
  for (const raw of ['我记得 /agyhelp', '/agyhelpxxx', '/agyhelper', '/agyhelp 做周报']) {
    assert.equal(parseRemoteTaskCommand(raw), null);
    await post(raw);
  }
  await post('/agyhelp', 'group', '44444');
  cfg.remoteTask.enabled = false;
  await post('/agyhelp');
  assert.equal(sent.length, n);
  assert.equal(runner.getStatusSnapshot().tasks.length, 0);
  assert.equal(calls, 0);
});
