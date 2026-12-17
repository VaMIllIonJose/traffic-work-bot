import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.MONID_API_KEY = 'offline-test';
process.env.MIN_VIDEO_DURATION_SEC = '3';
process.env.MAX_VIDEO_DURATION_SEC = '65';
process.env.IG_PAGES_PER_SCAN = '3';
const { fetchMonidInstagramReels: reels } = await import('../sources/monidScraper.js');

function page(first, count, nextCursor = null) {
  return { nextCursor, reels: Array.from({ length: count }, (_, i) => ({
    id: first + i, url: 'https://example.org/reel/' + (first + i), views: first + i, durationSeconds: 10,
  })) };
}

function fixture(t, outputs) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { input, endpoint } = JSON.parse(init.body);
    assert.equal(endpoint, '/free/instagram/reels');
    assert.equal(input.limit, 12);
    calls.push(input);
    if (!outputs.length) throw new Error('Unexpected request');
    const output = outputs.shift();
    return output === 429 ? new Response('rate limit', { status: 429 }) : Response.json({ output });
  });
  return calls;
}

test('returns more than 12 and passes cursor without changing handle', async t => {
  const calls = fixture(t, [page(1, 12, 'a'), page(13, 12)]);
  const result = await reels('https://www.instagram.com/demo1/reels/', 24);
  assert.equal(result.length, 24);
  assert.equal(result[0].externalId, '24');
  assert.deepEqual(calls, [{ handle: 'demo1', limit: 12 }, { handle: 'demo1', limit: 12, cursor: 'a' }]);
});

test('skip used first page and empty continuation, deduplicate, filter duration', async t => {
  const third = page(12, 6);
  third.reels[2].durationSeconds = 100;
  third.reels.push(third.reels[3]);
  const calls = fixture(t, [page(1, 12, 'start'), page(1, 0, 'next'), third]);
  const result = await reels('@demo2', 12, { accept: e => Number(e.externalId) > 12, minFresh: 3 });
  assert.deepEqual(result.map(e => e.externalId), ['17', '16', '15', '13']);
  assert.equal(calls.length, 3);
});

test('cached pages do not use quota, per-user filtering and concurrent calls are independent', async t => {
  const calls = fixture(t, [page(1, 10, 'a'), page(11, 8, 'b'), page(19, 3)]);
  const [first, second] = await Promise.all([reels('demo3', 12, { minFresh: 3 }), reels('demo3', 12, { minFresh: 3 })]);
  assert.equal(first.length, 10);
  assert.deepEqual(first, second);
  assert.equal(calls.length, 1);
  const options = { maxNewPages: 1, accept: e => Number(e.externalId) > 18 };
  assert.equal((await reels('demo3', 12, options)).length, 0);
  assert.equal((await reels('demo3', 12, options)).length, 3);
  assert.equal(calls.length, 3);
});

test('stop on repeated cursor or cancellation', async t => {
  const calls = fixture(t, [page(1, 2, 'a'), page(2, 2, 'a')]);
  assert.equal((await reels('demo4', 12)).length, 3);
  assert.equal((await reels('other', 12, { shouldStop: () => true })).length, 0);
  assert.equal(calls.length, 2);
});

test('return partial results on 429 and never cache an error', async t => {
  const calls = fixture(t, [page(1, 4, 'a'), 429, page(5, 2)]);
  let warning;
  assert.equal((await reels('demo5', 12, { onPageError: err => { warning = err; } })).length, 4);
  assert.match(warning.message, /429/);
  assert.equal((await reels('demo5', 12)).length, 6);
  assert.equal(calls.length, 3);
});
