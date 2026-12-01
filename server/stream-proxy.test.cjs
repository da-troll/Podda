const test = require('node:test');
const assert = require('node:assert');
const {
  signStreamToken,
  verifyStreamToken,
  isPrivateIp,
  assertPublicHttpUrl,
  fetchAudioStream,
} = require('./stream-proxy.cjs');

const SECRET = 'test-secret-key';

test('stream tokens verify for matching episode and reject wrong episode, tampering, and expiry', () => {
  const now = 1_700_000_000_000;
  const token = signStreamToken(42, 7, { secret: SECRET, now, ttlMs: 60_000 });
  assert.strictEqual(verifyStreamToken(token, 42, { secret: SECRET, now: now + 1000 }), true);
  assert.strictEqual(verifyStreamToken(token, 99, { secret: SECRET, now: now + 1000 }), false);
  assert.strictEqual(verifyStreamToken(token, 42, { secret: SECRET, now: now + 60_001 }), false);
  assert.strictEqual(verifyStreamToken(token + 'x', 42, { secret: SECRET, now: now + 1000 }), false);
  assert.strictEqual(verifyStreamToken('', 42, { secret: SECRET, now }), false);
});

test('isPrivateIp blocks loopback, RFC1918, link-local, CGNAT, and IPv6 private ranges', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.5', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3']) {
    assert.strictEqual(isPrivateIp(ip), true, `expected ${ip} to be private`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.0.81', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.strictEqual(isPrivateIp(ip), false, `expected ${ip} to be public`);
  }
});

test('assertPublicHttpUrl rejects non-http protocols, localhost, and private DNS resolutions', async () => {
  await assert.rejects(() => assertPublicHttpUrl('file:///etc/passwd'));
  await assert.rejects(() => assertPublicHttpUrl('http://localhost/audio.mp3'));
  await assert.rejects(() => assertPublicHttpUrl('http://127.0.0.1/audio.mp3'));
  await assert.rejects(() => assertPublicHttpUrl('https://internal.example/ep.mp3', async () => [{ address: '192.168.1.10' }]));
  const ok = await assertPublicHttpUrl('https://cdn.example/ep.mp3', async () => [{ address: '93.184.216.34' }]);
  assert.strictEqual(ok, 'https://cdn.example/ep.mp3');
});

test('fetchAudioStream follows redirects across https->http and falls back to http on TLS failure', async () => {
  const seen = [];
  const publicLookup = async () => [{ address: '93.184.216.34' }];

  // Case 1: https -> 302 -> http CDN
  const res1 = await fetchAudioStream('https://tracker.example/ep.mp3', {
    rangeHeader: 'bytes=0-1023',
    lookup: publicLookup,
    fetchImpl: async (url, init) => {
      seen.push({ url, range: init.headers.Range });
      if (url.startsWith('https://tracker.example/')) {
        return new Response(null, { status: 302, headers: { location: 'http://cdn.example/file.mp3' } });
      }
      return new Response('audio-bytes', { status: 206, headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  assert.strictEqual(res1.status, 206);
  assert.deepStrictEqual(seen, [
    { url: 'https://tracker.example/ep.mp3', range: 'bytes=0-1023' },
    { url: 'http://cdn.example/file.mp3', range: 'bytes=0-1023' },
  ]);

  // Case 2: HTTP-only host where https:// throws a connection/TLS error
  const seen2 = [];
  const res2 = await fetchAudioStream('https://http-only.example/ep.mp3', {
    lookup: publicLookup,
    fetchImpl: async (url) => {
      seen2.push(url);
      if (url.startsWith('https://')) throw new TypeError('fetch failed');
      return new Response('ok', { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  assert.strictEqual(res2.status, 200);
  assert.deepStrictEqual(seen2, ['https://http-only.example/ep.mp3', 'http://http-only.example/ep.mp3']);

  // Case 3: Redirect to private IP is blocked
  await assert.rejects(() => fetchAudioStream('https://tracker.example/ssrf.mp3', {
    lookup: async (host) => (host === 'tracker.example' ? [{ address: '93.184.216.34' }] : [{ address: '169.254.169.254' }]),
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://metadata.internal/latest' } }),
  }), /Blocked/);
});
