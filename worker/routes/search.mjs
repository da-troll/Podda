import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

export function createSearchRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/', async (c) => {
    const q = c.req.query('q');
    if (!q || q.trim().length < 2) {
      return c.json({ error: 'Search query too short' }, 400);
    }
    try {
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=podcast&limit=20`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);

      const data = await response.json();
      const results = (data.results || [])
        .map((r) => ({
          name: r.collectionName,
          artist: r.artistName,
          artworkUrl: r.artworkUrl600 || r.artworkUrl100,
          feedUrl: r.feedUrl,
          genre: r.primaryGenreName,
          trackCount: r.trackCount,
        }))
        .filter((r) => r.feedUrl);
      return c.json(results);
    } catch (err) {
      console.error('[search] iTunes error:', err.message);
      return c.json({ error: 'Search failed' }, 500);
    }
  });

  return app;
}
