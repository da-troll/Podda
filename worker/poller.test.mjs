// HIVE-1959: the Hyperdrive daily query cap ran out every morning because a poll
// cost one query per feed item. These tests pin the per-poll query budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pollFeeds } from './poller.mjs';
import { resetFeedCacheColumnsFlag } from './db.mjs';
import { contentHash } from './feed-utils.mjs';

function feedXml(n, { buildDate = 'Thu, 03 Dec 2026 10:00:00 GMT' } = {}) {
  const items = Array.from({ length: n }, (_, i) => `
    <item><title>Ep ${i}</title><guid>g-${i}</guid>
      <enclosure url="https://cdn.example.com/${i}.mp3" type="audio/mpeg" length="1000"/>
      <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate></item>`).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Show</title>
    <lastBuildDate>${buildDate}</lastBuildDate>${items}</channel></rss>`;
}

function countingDb(podcast) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      if (sql.includes('FROM podcasts') && sql.includes('LIMIT')) return { rows: podcast ? [podcast] : [] };
      if (sql.includes('INSERT INTO podcasts')) return { rows: [{ id: 1 }] };
      if (sql.includes('INSERT INTO episodes')) return { rows: params[1].map(() => ({ inserted: true })) };
      return { rows: [] };
    },
  };
}

const basePodcast = {
  id: 1, feed_url: 'https://feeds.example.com/show.xml', error_count: 0,
  last_build_date: null, http_etag: null, http_last_modified: null, content_hash: null,
};

// Queries spent on a run's fixed cost: the schema ensure (first run per isolate) + the stale SELECT.
async function poll(podcast, fetchFeedFn) {
  resetFeedCacheColumnsFlag();
  const db = countingDb(podcast);
  const stats = await pollFeeds(db, { fetchFeedFn });
  return { db, stats, perFeed: db.queries.length - 2 };
}

test('budget: a changed feed costs 1 + ceil(items/500) queries, never one per item', async () => {
  for (const n of [1, 50, 499, 500, 501, 1200, 2600]) {
    const xml = feedXml(n);
    const { perFeed, stats, db } = await poll(basePodcast, async () => ({ xml, finalUrl: basePodcast.feed_url, redirected: false, etag: '"v1"' }));
    assert.equal(stats.updated, 1, `n=${n}`);
    assert.equal(perFeed, 1 + Math.ceil(n / 500), `n=${n}: ${db.queries.join(' | ')}`);
    assert.ok(perFeed <= 7, `n=${n}: ${perFeed} queries for one feed`);
  }
});

test('budget: a 304 costs one query and sends the stored validators', async () => {
  let sent;
  const podcast = { ...basePodcast, http_etag: '"v1"', http_last_modified: 'Wed, 02 Dec 2026 10:00:00 GMT' };
  const { perFeed, stats } = await poll(podcast, async (_url, _t, _f, validators) => { sent = validators; return { notModified: true }; });
  assert.deepEqual(sent, { etag: '"v1"', lastModified: 'Wed, 02 Dec 2026 10:00:00 GMT' });
  assert.equal(stats.unchanged, 1);
  assert.equal(perFeed, 1);
});

test('budget: a 200 with an unchanged body hash costs one query (no episode upsert)', async () => {
  const xml = feedXml(1200);
  const podcast = { ...basePodcast, content_hash: contentHash(xml) };
  const { perFeed, stats, db } = await poll(podcast, async () => ({ xml, finalUrl: podcast.feed_url, redirected: false }));
  assert.equal(stats.unchanged, 1);
  assert.equal(perFeed, 1);
  assert.ok(!db.queries.some((q) => q.includes('INSERT')), db.queries.join(' | '));
});

test('budget: a 200 with the same lastBuildDate skips the upsert even if the bytes differ', async () => {
  const xml = feedXml(300) + '<!-- ad token 123 -->';
  const podcast = { ...basePodcast, content_hash: 'old', last_build_date: new Date('Thu, 03 Dec 2026 10:00:00 GMT') };
  const { perFeed, stats } = await poll(podcast, async () => ({ xml, finalUrl: podcast.feed_url, redirected: false }));
  assert.equal(stats.unchanged, 1);
  assert.equal(perFeed, 1);
});

test('control: a changed hash AND a new lastBuildDate does run the upsert', async () => {
  const xml = feedXml(10, { buildDate: 'Fri, 04 Dec 2026 10:00:00 GMT' });
  const podcast = { ...basePodcast, content_hash: 'old', last_build_date: new Date('Thu, 03 Dec 2026 10:00:00 GMT') };
  const { stats, db } = await poll(podcast, async () => ({ xml, finalUrl: podcast.feed_url, redirected: false }));
  assert.equal(stats.updated, 1);
  assert.ok(db.queries.some((q) => q.startsWith('INSERT INTO episodes')), db.queries.join(' | '));
});

test('a whole run of 8 changed 1200-item feeds stays within 2 + 8 * 4 queries', async () => {
  resetFeedCacheColumnsFlag();
  const feeds = Array.from({ length: 8 }, (_, i) => ({ ...basePodcast, id: i + 1, feed_url: `https://f.example.com/${i}` }));
  const queries = [];
  const db = {
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('LIMIT')) return { rows: feeds };
      if (sql.includes('INSERT INTO podcasts')) return { rows: [{ id: 1 }] };
      if (sql.includes('INSERT INTO episodes')) return { rows: params[1].map(() => ({ inserted: true })) };
      return { rows: [] };
    },
  };
  const xml = feedXml(1200);
  await pollFeeds(db, { fetchFeedFn: async (url) => ({ xml, finalUrl: url, redirected: false }) });
  assert.ok(queries.length <= 2 + 8 * 4, `${queries.length} queries`);
});

test('schema ensure runs once per isolate, and again after a failure', async () => {
  resetFeedCacheColumnsFlag();
  const seen = [];
  let failAlter = true;
  const db = {
    async query(sql) {
      seen.push(sql);
      if (sql.includes('ALTER TABLE') && failAlter) throw new Error('permission denied');
      return { rows: [] };
    },
  };
  await assert.rejects(pollFeeds(db, {}), /permission denied/);
  failAlter = false;
  await pollFeeds(db, {});
  await pollFeeds(db, {});
  assert.equal(seen.filter((q) => q.includes('ALTER TABLE')).length, 2);
});

test('a route upsert (subscribe/refresh) ensures the cache columns before writing', async () => {
  const { upsertPodcastFromFeed } = await import('./routes/podcasts.mjs');
  resetFeedCacheColumnsFlag();
  const seen = [];
  const db = {
    async query(sql, params) {
      seen.push(sql.trim().split(/\s+/).slice(0, 2).join(' '));
      if (sql.includes('INSERT INTO podcasts')) return { rows: [{ id: 1 }] };
      if (sql.includes('INSERT INTO episodes')) return { rows: params[1].map(() => ({ inserted: true })) };
      return { rows: [] };
    },
  };
  const { parseFeedXml } = await import('./feed-utils.mjs');
  await upsertPodcastFromFeed(db, 'https://f.example.com/x', parseFeedXml(feedXml(2)));
  assert.deepEqual(seen.slice(0, 2), ['ALTER TABLE', 'INSERT INTO']);
});
