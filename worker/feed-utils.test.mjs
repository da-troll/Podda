import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeedXml, normalizeAudioUrl, extractEnclosure, parseDuration } from './feed-utils.mjs';
import { pollFeeds } from './poller.mjs';

test('normalizeAudioUrl handles BBC ppg:enclosureSecure, /proto/http/, protocol-relative //, and http://', () => {
  const legacy = 'http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0pkv1z5.mp3';
  const secure = 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3';
  assert.equal(normalizeAudioUrl(legacy, secure), secure);
  assert.equal(normalizeAudioUrl(legacy), secure);
  assert.equal(normalizeAudioUrl(legacy.replace('http://', 'https://')), secure);
  assert.equal(normalizeAudioUrl('//cdn.example.com/ep1.mp3'), 'https://cdn.example.com/ep1.mp3');
  assert.equal(normalizeAudioUrl('http://example.com/episodes/proto/http/ep1.mp3'), 'https://example.com/episodes/proto/http/ep1.mp3');
  assert.equal(normalizeAudioUrl(null), null);
});

test('parseFeedXml parses BBC RSS with ppg:enclosureSecure and single-item channels', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:ppg="http://bbc.co.uk/2009/01/ppgRss" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
      <channel>
        <title>In Our Time</title>
        <itunes:author>BBC Radio 4</itunes:author>
        <itunes:new-feed-url>https://podcasts.files.bbci.co.uk/b006qykl.rss</itunes:new-feed-url>
        <itunes:image href="http://ichef.bbci.co.uk/images/ic/3000x3000/p0p8dsw0.jpg"/>
        <item>
          <title>Archive: The Cell</title>
          <itunes:duration>2635</itunes:duration>
          <enclosure url="http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0pkv1z5.mp3" length="42160000" type="audio/mpeg"/>
          <ppg:enclosureSecure url="https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3" length="42160000" type="audio/mpeg"/>
          <guid isPermaLink="false">urn:bbc:podcast:p0pkv1j3</guid>
        </item>
      </channel>
    </rss>`;

  const feed = parseFeedXml(xml);
  assert.equal(feed.title, 'In Our Time');
  assert.equal(feed.itunesAuthor, 'BBC Radio 4');
  assert.equal(feed.itunesNewFeedUrl, 'https://podcasts.files.bbci.co.uk/b006qykl.rss');
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].guid, 'urn:bbc:podcast:p0pkv1j3');
  assert.equal(parseDuration(feed.items[0].itunesDuration), 2635);
  assert.deepEqual(extractEnclosure(feed.items[0]), {
    url: 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3',
    type: 'audio/mpeg',
    length: '42160000',
  });
});

test('parseFeedXml + extractEnclosure falls back to media:content when enclosure is absent', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <title>Media Feed</title>
        <item>
          <title>Ep 1</title>
          <media:content url="http://cdn.example.com/ep1.mp3" fileSize="12345" type="audio/mpeg" medium="audio"/>
          <guid>ep-1</guid>
        </item>
      </channel>
    </rss>`;
  const feed = parseFeedXml(xml);
  assert.deepEqual(extractEnclosure(feed.items[0]), {
    url: 'https://cdn.example.com/ep1.mp3',
    type: 'audio/mpeg',
    length: '12345',
  });
});

test('pollFeeds respects batchSize LIMIT and skips backed-off feeds', async () => {
  const queries = [];
  const fakeDb = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM podcasts')) {
        return {
          rows: [
            { id: 1, feed_url: 'https://a.example/rss', error_count: 0 },
            { id: 2, feed_url: 'https://broken.example/rss', error_count: 6 },
          ],
        };
      }
      if (sql.includes('INSERT INTO podcasts')) return { rows: [{ id: 1 }] };
      return { rows: [{ inserted: true }] };
    },
  };

  const stats = await pollFeeds(fakeDb, {
    batchSize: 8,
    rand: () => 0.5, // skips feed 2 (error_count >= 5)
    fetchFeedFn: async (url) => ({
      xml: `<rss version="2.0"><channel><title>A</title><item><title>E1</title><guid>g1</guid><enclosure url="https://cdn.a/e1.mp3" type="audio/mpeg"/></item></channel></rss>`,
      finalUrl: url,
      redirected: false,
    }),
  });

  assert.equal(queries.find((q) => q.sql.includes('LIMIT')).params[0], 8);
  assert.deepEqual(stats, { checked: 2, updated: 1, unchanged: 0, failed: 0 });
});

test('fetchFeed sends conditional headers and reports a 304 (HIVE-1959)', async () => {
  const { fetchFeed } = await import('./feed-utils.mjs');
  let headers;
  const res304 = await fetchFeed('https://f.example.com/a', 1000, async (_u, init) => { headers = init.headers; return new Response(null, { status: 304 }); }, { etag: '"abc"', lastModified: 'Wed, 02 Dec 2026 10:00:00 GMT' });
  assert.deepEqual(res304, { notModified: true });
  assert.equal(headers['If-None-Match'], '"abc"');
  assert.equal(headers['If-Modified-Since'], 'Wed, 02 Dec 2026 10:00:00 GMT');

  const res200 = await fetchFeed('https://f.example.com/a', 1000, async (_u, init) => { headers = init.headers; return new Response('<rss/>', { status: 200, headers: { ETag: '"v2"', 'Last-Modified': 'Thu, 03 Dec 2026 10:00:00 GMT' } }); });
  assert.equal(headers['If-None-Match'], undefined);
  assert.equal(res200.etag, '"v2"');
  assert.equal(res200.lastModified, 'Thu, 03 Dec 2026 10:00:00 GMT');
});

test('isDbUnavailableError: connection classes yes, query errors no', async () => {
  const { isDbUnavailableError } = await import('./db.mjs');
  assert.ok(isDbUnavailableError(new Error('Connection terminated unexpectedly')));
  assert.ok(isDbUnavailableError(Object.assign(new Error('x'), { code: '08006' })));
  assert.ok(isDbUnavailableError(Object.assign(new Error('x'), { code: '53300' })));
  assert.ok(isDbUnavailableError(Object.assign(new Error('x'), { code: '57P01' })));
  assert.ok(!isDbUnavailableError(Object.assign(new Error('syntax error'), { code: '42601' })));
  assert.ok(!isDbUnavailableError(Object.assign(new Error('duplicate key'), { code: '23505' })));
});
