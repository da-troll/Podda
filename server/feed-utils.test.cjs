const test = require('node:test');
const assert = require('node:assert');
const { createFeedParser, normalizeAudioUrl, extractEnclosure } = require('./feed-utils.cjs');

test('normalizeAudioUrl prefers explicit HTTPS secureUrl (BBC ppg:enclosureSecure)', () => {
  const legacy = 'http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0pkv1z5.mp3';
  const secure = 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3';
  assert.strictEqual(normalizeAudioUrl(legacy, secure), secure);
});

test('normalizeAudioUrl upgrades BBC mediaselector http + /proto/http/ when secureUrl is absent', () => {
  const legacy = 'http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0pkv1z5.mp3';
  const expected = 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3';
  assert.strictEqual(normalizeAudioUrl(legacy), expected);
  assert.strictEqual(normalizeAudioUrl(legacy.replace('http://', 'https://')), expected);
});

test('normalizeAudioUrl upgrades plain http:// enclosures without altering unrelated paths', () => {
  assert.strictEqual(
    normalizeAudioUrl('http://example.com/episodes/proto/http/ep1.mp3'),
    'https://example.com/episodes/proto/http/ep1.mp3'
  );
  assert.strictEqual(
    normalizeAudioUrl('https://cdn.example.com/audio.mp3'),
    'https://cdn.example.com/audio.mp3'
  );
  assert.strictEqual(
    normalizeAudioUrl('//cdn.example.com/protocol-relative.mp3'),
    'https://cdn.example.com/protocol-relative.mp3'
  );
  assert.strictEqual(normalizeAudioUrl(null), null);
  assert.strictEqual(normalizeAudioUrl(''), null);
});

test('extractEnclosure falls back to media:content when enclosure is missing', async () => {
  const parser = createFeedParser();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <title>Media Content Feed</title>
        <item>
          <title>Episode 1</title>
          <media:content url="http://cdn.example.com/ep1.mp3" fileSize="12345" type="audio/mpeg" medium="audio"/>
          <guid>ep-1</guid>
        </item>
      </channel>
    </rss>`;
  const feed = await parser.parseString(xml);
  assert.deepStrictEqual(extractEnclosure(feed.items[0]), {
    url: 'https://cdn.example.com/ep1.mp3',
    type: 'audio/mpeg',
    length: '12345',
  });
});

test('createFeedParser extracts BBC ppg:enclosureSecure from RSS XML', async () => {
  const parser = createFeedParser();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:ppg="http://bbc.co.uk/2009/01/ppgRss">
      <channel>
        <title>In Our Time</title>
        <item>
          <title>Archive: The Cell</title>
          <enclosure url="http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0pkv1z5.mp3" length="42160000" type="audio/mpeg"/>
          <ppg:enclosureSecure url="https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3" length="42160000" type="audio/mpeg"/>
          <guid>urn:bbc:podcast:p0pkv1j3</guid>
        </item>
      </channel>
    </rss>`;
  const feed = await parser.parseString(xml);
  const item = feed.items[0];
  assert.strictEqual(
    normalizeAudioUrl(item.enclosure?.url, item.ppgEnclosureSecure?.$?.url),
    'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0pkv1z5.mp3'
  );
});
