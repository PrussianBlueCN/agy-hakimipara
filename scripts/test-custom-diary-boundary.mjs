import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-diary-day-'));
  const mem = createSqliteMemoryEngine({ stateDir });
  t.after(() => {
    mem.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return mem;
}

function addBatch(mem, scope, lastHuman, topic) {
  for (let i = 0; i < 8; i++) {
    mem.recordEvent({ scope, userId: '40011', nickname: '小雨',
      text: '第' + (i + 1) + '条讨论' + topic, ts: lastHuman - (7 - i) * 1000 });
  }
  mem.addFact({ scope, content: topic, category: '事件', nowMs: lastHuman });
}

const pages = (mem, scope = 'qq:group:60001') => mem.listWikiPages({ scope, kind: 'diary' });
const bj = text => Date.parse(text + '+08:00');

for (const [humanTime, runTime, day] of [
  ['2026-01-01T00:00:01', '2026-01-01T01:00:00', '2025-12-31'],
  ['2026-03-01T05:59:59', '2026-03-01T06:01:00', '2026-02-28'],
  ['2026-03-01T06:00:00', '2026-03-01T06:01:00', '2026-03-01'],
  ['2026-03-01T23:58:00', '2026-03-02T01:00:00', '2026-03-01'],
]) {
  test('轻量 Wiki 与模型纪要按同一条真人消息归日 ' + humanTime, async t => {
    const mem = fixture(t);
    const nowMs = bj(runTime);
    addBatch(mem, 'group:60001', bj(humanTime), '周末露营带手冲咖啡');
    mem.recordEvent({ scope: 'group:60001', userId: '80001', isSelf: true,
      text: '我记下啦', ts: nowMs - 1 });
    mem.rebuildWikiPages({ nowMs });
    const key = 'diary:group:60001:' + day;
    assert.deepEqual(pages(mem).map(p => p.wikiKey), [key]);
    assert.doesNotMatch(pages(mem)[0].markdown, /llm-diary/);
    const result = await mem.runSleepConsolidationAsync({ nowMs,
      llmConsolidate: async () => ({ summary: '群里商量了露营的时间' }) });
    assert.equal(result.diariesUpdated, 1);
    mem.rebuildWikiPages({ nowMs: nowMs + 10_000 });
    assert.deepEqual(pages(mem).map(p => p.wikiKey), [key]);
    assert.match(pages(mem)[0].markdown, /群里商量了露营的时间/);
    assert.equal(mem.getWatermark('group:60001').lastEventTs, nowMs - 1);
  });
}

test('跨过六点后真人新消息另起一页，群聊和私聊均各自保存', async t => {
  const mem = fixture(t);
  for (const [time, tag] of [['05:59:40', '夜里'], ['06:00:20', '早晨']]) {
    const nowMs = bj('2026-03-01T' + time);
    addBatch(mem, 'group:60001', nowMs, tag + '群聊讨论露营');
    addBatch(mem, 'private:40011', nowMs, tag + '私聊讨论课表');
    const result = await mem.runSleepConsolidationAsync({ nowMs,
      llmConsolidate: async ({ scope }) => ({ summary: tag + (scope === 'group:60001' ? '群聊讨论露营' : '私聊讨论课表') }) });
    assert.equal(result.diariesUpdated, 2);
  }
  for (const scope of ['group:60001', 'private:40011']) {
    const rows = pages(mem, 'qq:' + scope);
    assert.deepEqual(rows.map(r => r.wikiKey).sort(), ['2026-02-28', '2026-03-01'].map(day => 'diary:' + scope + ':' + day));
    for (const row of rows) {
      const isNight = row.wikiKey.endsWith('02-28');
      assert.match(row.markdown, isNight ? /夜里/ : /早晨/);
      assert.doesNotMatch(row.markdown, isNight ? /早晨/ : /夜里/);
      assert.doesNotMatch(row.markdown, scope.startsWith('group:') ? /私聊讨论课表/ : /群聊讨论露营/);
    }
  }
});
