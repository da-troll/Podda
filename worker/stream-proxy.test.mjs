import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signStreamToken,
  verifyStreamToken,
  isPrivateIp,
  assertPublicHttpUrl,
  fetchAudioStream,
} from './stream-proxy.mjs';

const SECRET = 'test-secret-key';

test('stream tokens verify for matching episode and reject wrong episode, tampering, and expiry', () => {
  const now = 1_700_000_000_000;
  const token = signStreamToken(42, 7, { secret: SECRET, now, ttlMs: 60_000 });
  assert.equal(verifyStreamToken(token, 42, { secret: SECRET, now: now + 1000 }), true);
  assert.equal(verifyStreamToken(token, 99, { secret: SECRET, now: now + 1000 }), false);
  assert.equal(verifyStreamToken(token, 42, { secret: SECRET, now: now + 60_001 }), false);
  assert.equal(verifyStreamToken(token + 'x', 42, { secret: SECRET, now: now + 1000 }), false);
  assert.equal(verifyStreamToken('', 42, { secret: SECRET, now }), false);
});

test('isPrivateIp blocks private/loopback/link-local ranges and allows public IPs', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.5', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, `expected ${ip} private`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '151.101.0.81', '172.32.0.1']) {
    assert.equal(isPrivateIp(ip), false, `expected ${ip} public`);
  }
});

test('assertPublicHttpUrl rejects non-http protocols, localhost, internal hosts, and private IPs', () => {
  assert.throws(() => assertPublicHttpUrl('file:///etc/passwd'));
  assert.throws(() => assertPublicHttpUrl('http://localhost/audio.mp3'));
  assert.throws(() => assertPublicHttpUrl('http://127.0.0.1/audio.mp3'));
  assert.throws(() => assertPublicHttpUrl('http://metadata.internal/latest'));
  assert.equal(assertPublicHttpUrl('https://cdn.example/ep.mp3'), 'https://cdn.example/ep.mp3');
});

test('fetchAudioStream follows https->http redirects, falls back to http on TLS failure, and blocks SSRF redirects', async () => {
  const seen = [];
  const res1 = await fetchAudioStream('https://tracker.example/ep.mp3', {
    rangeHeader: 'bytes=0-1023',
    fetchImpl: async (url, init) => {
      seen.push({ url, range: init.headers.Range });
      if (url.startsWith('https://tracker.example/')) {
        return new Response(null, { status: 302, headers: { location: 'http://cdn.example/file.mp3' } });
      }
      return new Response('audio-bytes', { status: 206, headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  assert.equal(res1.status, 206);
  assert.deepEqual(seen, [
    { url: 'https://tracker.example/ep.mp3', range: 'bytes=0-1023' },
    { url: 'http://cdn.example/file.mp3', range: 'bytes=0-1023' },
  ]);

  const seen2 = [];
  const res2 = await fetchAudioStream('https://http-only.example/ep.mp3', {
    fetchImpl: async (url) => {
      seen2.push(url);
      if (url.startsWith('https://')) throw new TypeError('fetch failed');
      return new Response('ok', { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(seen2, ['https://http-only.example/ep.mp3', 'http://http-only.example/ep.mp3']);

  await assert.rejects(() => fetchAudioStream('https://tracker.example/ssrf.mp3', {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }),
  }), /Blocked/);
});
