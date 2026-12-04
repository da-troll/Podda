import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  trimValues: true,
});

function textOf(node) {
  if (node == null) return null;
  if (typeof node === 'string') return node.trim() || null;
  if (typeof node === 'number') return String(node);
  if (typeof node === 'object') {
    if (typeof node['#text'] === 'string') return node['#text'].trim() || null;
    if (typeof node.__cdata === 'string') return node.__cdata.trim() || null;
  }
  return null;
}

function asArray(val) {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

// Parse iTunes duration (HH:MM:SS, MM:SS, or raw seconds) to integer seconds
export function parseDuration(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  const parts = str.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

// Generate a deterministic GUID fallback when <guid> is missing
export function fallbackGuid(item) {
  const source = item.enclosure?.url || `${item.pubDate || ''}|${item.title || ''}`;
  return 'gen-' + crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
}

// Prefer an explicit HTTPS enclosure (e.g. BBC's <ppg:enclosureSecure>),
// normalize protocol-relative // URLs, upgrade BBC mediaselector /proto/http/
// paths to /proto/https/, and upgrade plain http:// audio URLs to https:// so
// Android WebView / HTTPS browsers don't block playback as mixed content.
export function normalizeAudioUrl(url, secureUrl) {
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

// Extract the best audio enclosure (url, type, length) from a normalized RSS item,
// falling back to <media:content> when <enclosure> is missing.
export function extractEnclosure(item) {
  const secureUrl = item.ppgEnclosureSecure?.url || null;
  if (item.enclosure?.url || secureUrl) {
    const url = normalizeAudioUrl(item.enclosure?.url, secureUrl);
    if (url) {
      return {
        url,
        type: item.enclosure?.type || item.ppgEnclosureSecure?.type || 'audio/mpeg',
        length: item.enclosure?.length || item.ppgEnclosureSecure?.length || null,
      };
    }
  }

  const mediaList = asArray(item.mediaContent);
  const audioMedia = mediaList.find((m) => {
    if (!m?.url) return false;
    return m.medium === 'audio'
      || /^audio\//i.test(m.type || '')
      || /\.(mp3|m4a|ogg|opus|aac)(\?|$)/i.test(m.url);
  });
  if (audioMedia) {
    const url = normalizeAudioUrl(audioMedia.url);
    if (url) {
      return {
        url,
        type: audioMedia.type || 'audio/mpeg',
        length: audioMedia.fileSize || audioMedia.length || null,
      };
    }
  }

  return null;
}

function normalizeLink(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  const list = asArray(raw);
  const alt = list.find((l) => l?.['@_rel'] === 'alternate' && l?.['@_href']) || list.find((l) => l?.['@_href']);
  return alt?.['@_href'] || textOf(list[0]);
}

function normalizeImageHref(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw.trim() || null;
  if (typeof raw === 'object') return raw['@_href'] || textOf(raw.url) || null;
  return null;
}

function normalizeEnclosureNode(raw) {
  const node = asArray(raw).find((n) => n?.['@_url']);
  if (!node) return null;
  return {
    url: node['@_url'],
    type: node['@_type'] || null,
    length: node['@_length'] || null,
  };
}

function normalizeMediaContent(raw) {
  return asArray(raw)
    .filter((n) => n && typeof n === 'object' && n['@_url'])
    .map((n) => ({
      url: n['@_url'],
      type: n['@_type'] || null,
      medium: n['@_medium'] || null,
      fileSize: n['@_fileSize'] || n['@_length'] || null,
    }));
}

/**
 * Pure-JS RSS/Atom parser backed by fast-xml-parser (Workers-friendly).
 */
export function parseFeedXml(xml) {
  const doc = xmlParser.parse(xml);
  const channel = doc?.rss?.channel || doc?.['rdf:RDF']?.channel || doc?.feed;
  if (!channel) throw new Error('Invalid RSS/Atom feed');

  const rawItems = asArray(channel.item || doc?.['rdf:RDF']?.item || channel.entry);
  const items = rawItems.map((it) => {
    const rawDesc = textOf(it.description) || textOf(it['content:encoded']) || textOf(it['itunes:summary']) || textOf(it.summary) || textOf(it.content);
    return {
      guid: textOf(it.guid) || textOf(it.id) || null,
      title: textOf(it.title) || 'Untitled Episode',
      description: rawDesc,
      pubDate: textOf(it.pubDate) || textOf(it.published) || textOf(it.updated) || null,
      itunesDuration: textOf(it['itunes:duration']) || null,
      itunesImage: normalizeImageHref(it['itunes:image']),
      enclosure: normalizeEnclosureNode(it.enclosure),
      ppgEnclosureSecure: normalizeEnclosureNode(it['ppg:enclosureSecure']),
      mediaContent: normalizeMediaContent(it['media:content']),
    };
  });

  return {
    title: textOf(channel.title) || 'Untitled Podcast',
    itunesAuthor: textOf(channel['itunes:author']) || textOf(channel['dc:creator']) || textOf(channel.author?.name) || null,
    description: textOf(channel.description) || textOf(channel.subtitle) || textOf(channel['itunes:summary']) || null,
    itunesImage: normalizeImageHref(channel['itunes:image']),
    imageUrl: normalizeImageHref(channel.image),
    link: normalizeLink(channel.link),
    language: textOf(channel.language) || null,
    lastBuildDate: textOf(channel.lastBuildDate) || textOf(channel.updated) || null,
    itunesNewFeedUrl: textOf(channel['itunes:new-feed-url']) || null,
    items,
  };
}

// Fetch RSS with timeout and redirect handling
// validators: the ETag / Last-Modified stored from the previous 200, sent as
// If-None-Match / If-Modified-Since. A 304 returns { notModified: true }.
export async function fetchFeed(url, timeoutMs = 10000, fetchImpl = fetch, validators = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { 'User-Agent': 'Podda/1.0 (podcast aggregator)' };
  if (validators.etag) headers['If-None-Match'] = validators.etag;
  if (validators.lastModified) headers['If-Modified-Since'] = validators.lastModified;

  try {
    const res = await fetchImpl(url, { signal: controller.signal, redirect: 'follow', headers });
    if (res.status === 304) return { notModified: true };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const finalUrl = res.url || url;
    const xml = await res.text();
    return {
      xml,
      finalUrl,
      redirected: finalUrl !== url,
      etag: res.headers?.get?.('etag') || null,
      lastModified: res.headers?.get?.('last-modified') || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function contentHash(xml) {
  return crypto.createHash('sha256').update(xml).digest('hex');
}
