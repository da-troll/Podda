import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';
import { parseDuration, fallbackGuid, fetchFeed, parseFeedXml, extractEnclosure } from '../feed-utils.mjs';

const toHttps = (url) => (url ? url.replace(/^http:\/\//i, 'https://') : null);

export async function upsertPodcastFromFeed(db, feedUrl, feed) {
  const artwork = toHttps(feed.itunesImage || feed.imageUrl || null);

  const podResult = await db.query(`
    INSERT INTO podcasts (feed_url, title, author, description, artwork_url, link, language, last_fetched, last_build_date)
    VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)
    ON CONFLICT (feed_url) DO UPDATE SET
      title = EXCLUDED.title,
      author = EXCLUDED.author,
      description = EXCLUDED.description,
      artwork_url = EXCLUDED.artwork_url,
      link = EXCLUDED.link,
      language = EXCLUDED.language,
      last_fetched = NOW(),
      last_build_date = EXCLUDED.last_build_date,
      error_count = 0
    RETURNING id
  `, [
    feedUrl,
    feed.title || 'Untitled Podcast',
    feed.itunesAuthor || null,
    feed.description || null,
    artwork,
    feed.link || null,
    feed.language || null,
    feed.lastBuildDate ? new Date(feed.lastBuildDate) : null,
  ]);

  const podcastId = podResult.rows[0].id;
  const items = feed.items || [];
  let newCount = 0;

  for (const item of items) {
    const enclosure = extractEnclosure(item);
    if (!enclosure) continue;

    const guid = item.guid || fallbackGuid(item);
    const epArtwork = toHttps(item.itunesImage || null);

    try {
      const result = await db.query(`
        INSERT INTO episodes (podcast_id, guid, title, description, audio_url, audio_type, audio_length, duration, pub_date, artwork_url)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (podcast_id, guid) DO UPDATE SET
          audio_url = EXCLUDED.audio_url
        WHERE episodes.audio_url IS DISTINCT FROM EXCLUDED.audio_url
        RETURNING (xmax = 0) AS inserted
      `, [
        podcastId,
        guid,
        item.title || 'Untitled Episode',
        item.description || null,
        enclosure.url,
        enclosure.type || 'audio/mpeg',
        enclosure.length ? parseInt(enclosure.length, 10) : null,
        parseDuration(item.itunesDuration),
        item.pubDate ? new Date(item.pubDate) : null,
        epArtwork,
      ]);
      if (result.rows[0]?.inserted) newCount++;
    } catch (err) {
      console.error(`[podcasts] Episode upsert error (${guid}):`, err.message);
    }
  }

  return { podcastId, totalEpisodes: items.length, newEpisodes: newCount };
}

export function createPodcastRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/by-feed', async (c) => {
    const url = c.req.query('url');
    if (!url) return c.json({ error: 'url required' }, 400);
    try {
      const result = await c.get('db').query(
        `SELECT p.id FROM podcasts p
         JOIN subscriptions s ON s.podcast_id = p.id
         WHERE s.user_id = $1 AND p.feed_url = $2`,
        [c.get('auth').userId, url],
      );
      if (!result.rows[0]) return c.json({ error: 'not found' }, 404);
      return c.json({ id: result.rows[0].id });
    } catch {
      return c.json({ error: 'Failed to lookup podcast' }, 500);
    }
  });

  app.get('/', async (c) => {
    try {
      const result = await c.get('db').query(`
        SELECT p.*, s.subscribed_at,
          (SELECT COUNT(*) FROM episodes e WHERE e.podcast_id = p.id) AS episode_count,
          (SELECT COUNT(*) FROM episodes e
            JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1 AND lp.completed = true
            WHERE e.podcast_id = p.id
          ) AS completed_count
        FROM podcasts p
        JOIN subscriptions s ON s.podcast_id = p.id
        WHERE s.user_id = $1
        ORDER BY p.title ASC
      `, [c.get('auth').userId]);
      return c.json(result.rows);
    } catch (err) {
      console.error('[podcasts] List error:', err.message);
      return c.json({ error: 'Failed to fetch podcasts' }, 500);
    }
  });

  app.post('/subscribe', async (c) => {
    const { feedUrl } = await c.req.json().catch(() => ({}));
    if (!feedUrl) return c.json({ error: 'feedUrl required' }, 400);
    const db = c.get('db');
    try {
      const { xml, finalUrl, redirected } = await fetchFeed(feedUrl);
      const feed = parseFeedXml(xml);
      const canonicalUrl = feed.itunesNewFeedUrl || (redirected ? finalUrl : feedUrl);
      const { podcastId, newEpisodes } = await upsertPodcastFromFeed(db, canonicalUrl, feed);

      if (canonicalUrl !== feedUrl) {
        await db.query('UPDATE podcasts SET feed_url = $1 WHERE id = $2', [canonicalUrl, podcastId]);
      }

      await db.query(
        `INSERT INTO subscriptions (user_id, podcast_id) VALUES ($1, $2) ON CONFLICT (user_id, podcast_id) DO NOTHING`,
        [c.get('auth').userId, podcastId],
      );

      const podcast = (await db.query('SELECT * FROM podcasts WHERE id = $1', [podcastId])).rows[0];
      return c.json({ podcast, newEpisodes });
    } catch (err) {
      console.error('[podcasts] Subscribe error:', err.message);
      return c.json({ error: `Failed to subscribe: ${err.message}` }, 500);
    }
  });

  app.post('/fetch', async (c) => {
    const { feedUrl } = await c.req.json().catch(() => ({}));
    if (!feedUrl) return c.json({ error: 'feedUrl required' }, 400);
    const db = c.get('db');
    try {
      const existing = await db.query('SELECT id FROM podcasts WHERE feed_url = $1', [feedUrl]);
      if (existing.rows[0]) return c.json({ id: existing.rows[0].id });

      const { xml, finalUrl, redirected } = await fetchFeed(feedUrl);
      const feed = parseFeedXml(xml);
      const canonicalUrl = feed.itunesNewFeedUrl || (redirected ? finalUrl : feedUrl);
      const { podcastId } = await upsertPodcastFromFeed(db, canonicalUrl, feed);
      return c.json({ id: podcastId });
    } catch (err) {
      console.error('[podcasts] Fetch error:', err.message);
      return c.json({ error: `Failed to fetch podcast: ${err.message}` }, 500);
    }
  });

  app.post('/import-opml', async (c) => {
    const { opml } = await c.req.json().catch(() => ({}));
    if (!opml) return c.json({ error: 'OPML XML required' }, 400);

    const urlRegex = /xmlUrl=["']([^"']+)["']/gi;
    const urls = [];
    let match;
    while ((match = urlRegex.exec(opml)) !== null) {
      urls.push(match[1].replace(/&amp;/g, '&'));
    }
    if (urls.length === 0) return c.json({ error: 'No feed URLs found in OPML' }, 400);

    const db = c.get('db');
    const results = { total: urls.length, success: 0, failed: 0, errors: [] };
    for (const url of urls) {
      try {
        const { xml, finalUrl, redirected } = await fetchFeed(url);
        const feed = parseFeedXml(xml);
        const canonicalUrl = feed.itunesNewFeedUrl || (redirected ? finalUrl : url);
        const { podcastId } = await upsertPodcastFromFeed(db, canonicalUrl, feed);
        await db.query(
          `INSERT INTO subscriptions (user_id, podcast_id) VALUES ($1, $2) ON CONFLICT (user_id, podcast_id) DO NOTHING`,
          [c.get('auth').userId, podcastId],
        );
        results.success++;
      } catch (err) {
        results.failed++;
        results.errors.push({ url, error: err.message });
      }
    }
    return c.json(results);
  });

  app.get('/:id', async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    if (Number.isNaN(id)) return c.json({ error: 'invalid id' }, 400);
    try {
      const result = await c.get('db').query(`
        SELECT p.*,
          (SELECT COUNT(*) FROM episodes e WHERE e.podcast_id = p.id)::int AS episode_count,
          EXISTS(SELECT 1 FROM subscriptions s WHERE s.user_id = $1 AND s.podcast_id = p.id) AS is_subscribed
        FROM podcasts p WHERE p.id = $2
      `, [c.get('auth').userId, id]);
      if (!result.rows[0]) return c.json({ error: 'Podcast not found' }, 404);
      return c.json(result.rows[0]);
    } catch {
      return c.json({ error: 'Failed to fetch podcast' }, 500);
    }
  });

  app.delete('/:id/unsubscribe', async (c) => {
    try {
      await c.get('db').query(
        'DELETE FROM subscriptions WHERE user_id = $1 AND podcast_id = $2',
        [c.get('auth').userId, parseInt(c.req.param('id'), 10)],
      );
      return c.json({ ok: true });
    } catch {
      return c.json({ error: 'Failed to unsubscribe' }, 500);
    }
  });

  app.post('/:id/refresh', async (c) => {
    const db = c.get('db');
    try {
      const podResult = await db.query('SELECT feed_url FROM podcasts WHERE id = $1', [parseInt(c.req.param('id'), 10)]);
      if (!podResult.rows[0]) return c.json({ error: 'Podcast not found' }, 404);

      const { xml, finalUrl, redirected } = await fetchFeed(podResult.rows[0].feed_url);
      const feed = parseFeedXml(xml);
      const canonicalUrl = feed.itunesNewFeedUrl || (redirected ? finalUrl : podResult.rows[0].feed_url);
      const result = await upsertPodcastFromFeed(db, canonicalUrl, feed);
      return c.json(result);
    } catch (err) {
      console.error('[podcasts] Refresh error:', err.message);
      return c.json({ error: `Refresh failed: ${err.message}` }, 500);
    }
  });

  return app;
}
