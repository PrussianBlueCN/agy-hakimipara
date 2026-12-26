import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSilenceJudge } from '../src/silence-judge.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';

const silenceHistorySample = { key: 'group:101', reason: 'probability', text: '哈哈' };

test('silence-judge: 明细只保留最近 500 条预审，重启恢复计数与历史，不覆盖新配置', () => {
  let snapshot;
  const judge = createSilenceJudge({ mode: 'active' }, {
    save: value => { snapshot = structuredClone(value); },
    redact: text => text.replaceAll('口令', '***'),
  });
  for (let i = 0; i < 501; i++) judge.evaluate({ ...silenceHistorySample, nowMs: i });
  const text = '口令' + '字'.repeat(101);
  judge.evaluate({ ...silenceHistorySample, text, nowMs: 501 });
  judge.evaluate({ ...silenceHistorySample, isDirect: true, text: '直接唤醒' });
  judge.evaluate({ ...silenceHistorySample, key: 'qq:private:102', text: '私信' });
  judge.updateConfig({ mode: 'off' });
  judge.evaluate({ ...silenceHistorySample, text: '关闭期间' });
  assert.equal(judge.flush(), true);
  assert.doesNotMatch(JSON.stringify(snapshot), /口令|直接唤醒|私信|关闭期间/);
  const restored = createSilenceJudge({ mode: 'shadow', threshold: 0.3 }, { snapshot });
  assert.equal(restored.getConfig().threshold, 0.3);
  const stats = restored.getStats();
  assert.equal(stats.totalEvaluated, 502);
  assert.equal(stats.actuallyBlocked, 501);
  assert.equal(stats.directBypassed, 3);
  assert.equal(stats.recentDecisions.length, 20);
  assert.equal(stats.recentDecisions[0].text.length, 36);
  const history = restored.getHistory();
  assert.equal(history.length, 500);
  assert.equal(history.at(-1).ts, 2);
  assert.equal(history[0].threshold, 0.45);
  assert.equal(history[0].mode, 'active');
  assert.equal(history[0].hasMore, true);
  assert.equal(history[0].text.length, 80);
  assert.equal(restored.getDecisionText(history[0].id), '***' + '字'.repeat(101));
});

test('silence-judge: 保留二审前的规则分与当时阈值，迟到的二审不会复活清空的记录', async () => {
  let snapshot;
  const judge = createSilenceJudge({ mode: 'shadow', threshold: 0.28 }, {
    save: value => { snapshot = structuredClone(value); },
    redact: text => text.replaceAll('口令', '***'),
  });
  const req = { ...silenceHistorySample, text: '明天出发' };
  const review = Promise.withResolvers();
  const first = judge.evaluateAsync({ ...req, llmJudge: () => review.promise });
  // 模拟规则初筛已经落盘，二审返回前用户切到了主动模式。
  assert.equal(judge.flush(), true);
  assert.equal(snapshot.recentDecisions[0].verdict, 'pass');
  judge.updateConfig({ mode: 'active', threshold: 0.45 });
  review.resolve({ speak: false, reason: '无需回复口令' });
  const result = await first;
  assert.equal(result.llmOverride, true);
  assert.equal(result.blocked, false);
  const [row] = judge.getHistory();
  assert.equal(row.score, row.threshold);
  assert.equal(row.mode, 'shadow');
  assert.equal(row.verdict, 'shadow_skip');
  assert.match(row.reason, /无需回复\*\*\*/);
  assert.equal(judge.flush(), true);
  assert.equal(snapshot.recentDecisions[0].verdict, row.verdict);
  assert.equal(snapshot.recentDecisions[0].reason, row.reason);
  assert.doesNotMatch(JSON.stringify(snapshot), /口令/);
  const { promise, resolve } = Promise.withResolvers();
  const pending = judge.evaluateAsync({ ...req, llmJudge: () => promise });
  assert.equal(judge.resetStats(), true);
  resolve({ speak: false });
  await pending;
  judge.flush();
  assert.deepEqual(snapshot.recentDecisions, []);
  assert.equal(snapshot.totalEvaluated, 0);
  assert.equal(judge.getDecisionText(row.id), undefined);
});

test('silence-judge: 明细与全文按需读取，旧摘要兼容，代理无权读取，清空不重写配置', async () => {
  const old = { ...silenceHistorySample, ts: 1, score: 0.03, verdict: 'shadow_skip' };
  const judge = createSilenceJudge({}, { snapshot: { recentDecisions: [old], totalEvaluated: 99 } });
  const text = '<script>示例</script>' + '字'.repeat(120);
  judge.evaluate({ ...silenceHistorySample, text });
  const route = createMemoryV2Routes({ getCfg: () => ({}), silenceJudge: judge });
  async function call(query = '', headers = {}, method = 'GET') {
    let reply;
    await route({ method, headers }, null, new URL('http://localhost/api/silence-judge' + query), {
      readBody: async () => ({ resetStats: true }),
      sendJson: (body, code = 200) => { reply = { body, code }; },
    });
    return reply;
  }
  assert.equal((await call()).body.history, undefined);
  const { history, stats } = (await call('?history=1')).body;
  assert.equal(stats.totalEvaluated, 100);
  assert.equal(history[1].threshold, undefined);
  assert.equal(history[1].text, old.text);
  const query = '?decisionId=' + history[0].id;
  assert.equal((await call(query)).body.text, text);
  for (const path of [query, '?history=1']) {
    assert.equal((await call(path, { 'x-agent-token': 'test' })).code, 403);
    assert.equal((await call(path, { 'x-agent-call': '1' })).code, 403);
  }
  assert.equal((await call('', {}, 'POST')).body.stats.totalEvaluated, 0);
  assert.equal((await call(query)).code, 404);
});
