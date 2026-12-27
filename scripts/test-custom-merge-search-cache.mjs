import assert from 'node:assert/strict';
import test from 'node:test';
import { clearSearchCache, webSearch } from '../src/web-search.js';

function fixture(t) {
  clearSearchCache();
  t.after(clearSearchCache);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { host, pathname, searchParams } = new URL(url);
    const key = [host + pathname, searchParams.get('pageno'), searchParams.get('time_range')].join('|');
    calls.push(key);
    return Response.json({ results: [{ title: key, url: 'https://result.invalid/item' }] });
  });
  const search = async ({ baseUrl = 'https://first.invalid', fallback, ...params } = {}) => {
    const result = await webSearch('same query', {
      root: import.meta.dirname, provider: 'searxng', ...params,
      config: { searxng: { baseUrl, fallback } },
    });
    return result.results[0].title;
  };
  return { search, calls };
}

test('SearXNG keeps pages and time ranges separate, and reuses identical queries', async t => {
  const { search, calls } = fixture(t);
  assert.equal(await search(), 'first.invalid/search|1|');
  assert.equal(await search({ pageno: 2 }), 'first.invalid/search|2|');
  assert.equal(await search({ pageno: 2, timeRange: 'week' }), 'first.invalid/search|2|week');
  assert.equal(await search({ pageno: 2, timeRange: 'month' }), 'first.invalid/search|2|month');
  assert.equal(await search({ pageno: 2, timeRange: 'week' }), 'first.invalid/search|2|week');
  assert.equal(await search({ pageno: 1 }), 'first.invalid/search|1|');
  assert.equal(calls.length, 4);
});

test('SearXNG respects fallback changes and the normal five-minute cache expiry', async t => {
  const { search, calls } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await search({ timeRange: 'week' });
  await search({ timeRange: 'week', fallback: 'bing' });
  now += 299999;
  await search({ timeRange: 'WEEK' });
  assert.equal(calls.length, 2);
  now++;
  await search({ timeRange: 'week' });
  assert.equal(calls.length, 3);
});

test('SearXNG isolates service hosts and paths, including after switching back', async t => {
  const { search, calls } = fixture(t);
  assert.equal(await search(), 'first.invalid/search|1|');
  assert.equal(await search({ baseUrl: 'https://second.invalid' }), 'second.invalid/search|1|');
  assert.equal(await search({ baseUrl: 'https://second.invalid/sub' }), 'second.invalid/sub/search|1|');
  assert.equal(await search({ baseUrl: 'https://first.invalid/' }), 'first.invalid/search|1|');
  assert.equal(calls.length, 3);
  clearSearchCache();
  assert.equal(await search(), 'first.invalid/search|1|');
  assert.equal(calls.length, 4);
});
