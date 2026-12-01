const crypto = require('crypto');
const RSSParser = require('rss-parser');

function createFeedParser() {
  return new RSSParser({
    customFields: {
      feed: [
        ['itunes:author', 'itunesAuthor'],
        ['itunes:image', 'itunesImage'],
        ['itunes:new-feed-url', 'itunesNewFeedUrl'],
      ],
      item: [
        ['itunes:duration', 'itunesDuration'],
        ['itunes:image', 'itunesImage'],
        ['itunes:episode', 'itunesEpisode'],
        ['ppg:enclosureSecure', 'ppgEnclosureSecure'],
        ['media:content', 'mediaContent'],
      ],
    },
  });
}

// Prefer an explicit HTTPS enclosure (e.g. BBC's <ppg:enclosureSecure>),
// normalize protocol-relative // URLs, upgrade BBC mediaselector /proto/http/
// paths to /proto/https/, and upgrade plain http:// audio URLs to https:// so
// Android WebView / HTTPS browsers don't block playback as mixed content.
function normalizeAudioUrl(url, secureUrl) {
  const candidate = (typeof secureUrl === 'string' && /^https:\/\//i.test(secureUrl.trim()))
    ? secureUrl.trim()
    : (typeof url === 'string' ? url.trim() : '');
  if (!candidate) return null;

  let normalized = candidate.startsWith('//')
    ? `https:${candidate}`
    : candidate.replace(/^http:\/\//i, 'https://');
  if (/^https:\/\/open\.live\.bbc\.co\.uk\/mediaselector\//i.test(normalized)) {
    normalized = normalized.replace(/\/proto\/http\//i, '/proto/https/');
  }
  return normalized;
}

// Extract the best audio enclosure (url, type, length) from a parsed RSS item,
// falling back to <media:content> when <enclosure> is missing.
function extractEnclosure(item) {
  const secureUrl = item.ppgEnclosureSecure?.$?.url || item.ppgEnclosureSecure?.url || null;
  if (item.enclosure?.url || secureUrl) {
    const url = normalizeAudioUrl(item.enclosure?.url, secureUrl);
    if (url) {
      return {
        url,
        type: item.enclosure?.type || item.ppgEnclosureSecure?.$?.type || 'audio/mpeg',
        length: item.enclosure?.length || item.ppgEnclosureSecure?.$?.length || null,
      };
    }
  }

  const rawMedia = item.mediaContent;
  const mediaList = Array.isArray(rawMedia) ? rawMedia : (rawMedia ? [rawMedia] : []);
  const audioMedia = mediaList.find((m) => {
    const attrs = m?.$ || m;
    if (!attrs?.url) return false;
    return attrs.medium === 'audio'
      || /^audio\//i.test(attrs.type || '')
      || /\.(mp3|m4a|ogg|opus|aac)(\?|$)/i.test(attrs.url);
  });
  if (audioMedia) {
    const attrs = audioMedia.$ || audioMedia;
    const url = normalizeAudioUrl(attrs.url);
    if (url) {
      return {
        url,
        type: attrs.type || 'audio/mpeg',
        length: attrs.fileSize || attrs.length || null,
      };
    }
  }

  return null;
}

// Parse iTunes duration (HH:MM:SS, MM:SS, or raw seconds) to integer seconds
function parseDuration(raw) {
  if (!raw) return null;
  const str = String(raw).trim();

  // Already seconds
  if (/^\d+$/.test(str)) return parseInt(str, 10);

  const parts = str.split(':').map(Number);
  if (parts.some(isNaN)) return null;

  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

// Generate a deterministic GUID fallback when <guid> is missing
function fallbackGuid(item) {
  const source = item.enclosure?.url || `${item.pubDate || ''}|${item.title || ''}`;
  return 'gen-' + crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
}

// Fetch RSS with timeout and redirect handling
async function fetchFeed(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Podda/1.0 (podcast aggregator)',
      },
    });

    const finalUrl = res.url; // after redirects
    const xml = await res.text();
    return { xml, finalUrl, redirected: finalUrl !== url };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { parseDuration, fallbackGuid, fetchFeed, createFeedParser, normalizeAudioUrl, extractEnclosure };
