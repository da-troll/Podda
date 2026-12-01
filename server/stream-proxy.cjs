const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');

const STREAM_TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_REDIRECTS = 10;
const CONNECT_TIMEOUT_MS = 15000;

function getSecret(secret) {
  return secret || process.env.SESSION_SECRET || '';
}

function signStreamToken(episodeId, userId, { secret, now = Date.now(), ttlMs = STREAM_TOKEN_TTL_MS } = {}) {
  const key = getSecret(secret);
  if (!key) throw new Error('SESSION_SECRET is not configured');
  const exp = now + ttlMs;
  const payload = `${episodeId}.${userId}.${exp}`;
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyStreamToken(token, expectedEpisodeId, { secret, now = Date.now() } = {}) {
  const key = getSecret(secret);
  if (!key || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [epStr, userStr, expStr, sig] = parts;
  if (Number(epStr) !== Number(expectedEpisodeId)) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < now) return false;
  const payload = `${epStr}.${userStr}.${expStr}`;
  const expectedSig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isPrivateIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw) return true;
  if (raw.startsWith('::ffff:')) {
    return isPrivateIp(raw.slice(7));
  }
  const family = net.isIP(raw);
  if (family === 4) {
    const [a, b] = raw.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    if (raw === '::' || raw === '::1') return true;
    if (/^(fc|fd|fe[89ab]|ff)/i.test(raw)) return true;
    return false;
  }
  return true;
}

async function assertPublicHttpUrl(rawUrl, lookup = dns.lookup) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid audio URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported URL protocol');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked host');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked private IP');
    return parsed.href;
  }
  const records = await lookup(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Host resolution failed');
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error('Blocked private IP');
    }
  }
  return parsed.href;
}

// Fetch an audio URL with manual SSRF-checked redirects.
// If the initial https:// attempt fails at the transport/TLS layer (e.g. an
// HTTP-only podcast host), retry once with http://.
async function fetchAudioStream(rawUrl, { rangeHeader, signal, fetchImpl = fetch, lookup = dns.lookup } = {}) {
  const fetchChain = async (startUrl) => {
    let current = startUrl;
    const headers = {
      'User-Agent': 'Podda/1.0 (podcast player)',
    };
    if (rangeHeader) headers.Range = rangeHeader;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertPublicHttpUrl(current, lookup);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw new Error('Aborted');
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      let res;
      try {
        res = await fetchImpl(current, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        throw err;
      }
      clearTimeout(timer);

      if (res.status >= 300 && res.status < 400) {
        if (signal) signal.removeEventListener('abort', onAbort);
        const location = res.headers.get('location');
        if (!location) return res;
        res.body?.cancel?.().catch(() => {});
        current = new URL(location, current).href;
        continue;
      }
      return res;
    }
    throw new Error('Too many redirects');
  };

  try {
    return await fetchChain(rawUrl);
  } catch (err) {
    if (/^https:\/\//i.test(rawUrl) && !signal?.aborted && !/Blocked|Invalid|Unsupported|Too many redirects/i.test(err.message)) {
      return await fetchChain(rawUrl.replace(/^https:\/\//i, 'http://'));
    }
    throw err;
  }
}

module.exports = {
  signStreamToken,
  verifyStreamToken,
  isPrivateIp,
  assertPublicHttpUrl,
  fetchAudioStream,
};
