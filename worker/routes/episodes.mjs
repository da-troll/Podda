import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';
import { channelQuery } from '../channel-query.mjs';
import { signStreamToken, verifyStreamToken, fetchAudioStream } from '../stream-proxy.mjs';

export function createEpisodeRoutes({ fetchAudioStreamFn = fetchAudioStream } = {}) {
  const app = new Hono();

  app.get('/podcast/:podcastId', requireAuth, async (c) => {
    let query;
    try {
      const podcastId = Number(c.req.param('podcastId'));
      if (!Number.isSafeInteger(podcastId) || podcastId <= 0) throw new Error('Invalid podcast');
      query = channelQuery(c.req.query(), c.get('auth').userId, podcastId);
    } catch (err) {
      return c.json({ error: err.message }, 400);
    }
    const db = c.get('db');
    try {
      const { cte, where, params, limit, offset } = query;
      const result = await db.query(
        `${cte} SELECT * FROM ranked WHERE ${where} ORDER BY channel_rank LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      const count = await db.query(`${cte} SELECT COUNT(*) FROM ranked WHERE ${where}`, params);
      return c.json({
        episodes: result.rows.map(({ channel_rank, ...episode }) => episode),
        total: Number(count.rows[0].count),
      });
    } catch (err) {
      console.error('[episodes] List error:', err.message);
      return c.json({ error: 'Failed to fetch episodes' }, 500);
    }
  });

  app.get('/podcast/:podcastId/locate', requireAuth, async (c) => {
    let query;
    let episodeId;
    try {
      const podcastId = Number(c.req.param('podcastId'));
      episodeId = Number(c.req.query('episode'));
      if (!Number.isSafeInteger(podcastId) || podcastId <= 0) throw new Error('Invalid podcast');
      if (!Number.isSafeInteger(episodeId) || episodeId <= 0) throw new Error('Invalid episode');
      query = channelQuery(c.req.query(), c.get('auth').userId, podcastId);
    } catch (err) {
      return c.json({ error: err.message }, 400);
    }
    try {
      const { cte, where, params } = query;
      const anchor = `$${params.length + 1}`;
      const result = await c.get('db').query(
        `${cte} SELECT COUNT(*) FILTER (WHERE channel_rank < (SELECT channel_rank FROM ranked WHERE id = ${anchor})) AS index,
           bool_or(id = ${anchor}) AS found
         FROM ranked WHERE ${where}`,
        [...params, episodeId],
      );
      return c.json({ index: Number(result.rows[0].index), found: !!result.rows[0].found });
    } catch (err) {
      console.error('[episodes] Locate error:', err.message);
      return c.json({ error: 'Failed to locate episode' }, 500);
    }
  });

  app.get('/recent', requireAuth, async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit'), 10) || 50, 200);
    try {
      const result = await c.get('db').query(`
        SELECT e.*,
          p.title AS podcast_title,
          p.artwork_url AS podcast_artwork_url,
          p.author AS podcast_author,
          lp.position AS listen_position,
          lp.completed AS listen_completed
        FROM episodes e
        JOIN subscriptions s ON s.podcast_id = e.podcast_id AND s.user_id = $1
        JOIN podcasts p ON p.id = e.podcast_id
        LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
        ORDER BY e.pub_date DESC NULLS LAST
        LIMIT $2
      `, [c.get('auth').userId, limit]);
      return c.json(result.rows);
    } catch (err) {
      console.error('[episodes] Recent error:', err.message);
      return c.json({ error: 'Failed to fetch recent episodes' }, 500);
    }
  });

  // POST /api/episodes/:id/stream-token — issue a short-lived signed token for fallback audio streaming
  app.post('/:id/stream-token', requireAuth, async (c) => {
    const episodeId = parseInt(c.req.param('id'), 10);
    if (!Number.isSafeInteger(episodeId) || episodeId <= 0) {
      return c.json({ error: 'Invalid episode id' }, 400);
    }
    try {
      const result = await c.get('db').query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
      if (!result.rows[0]) return c.json({ error: 'Episode not found' }, 404);
      const token = signStreamToken(episodeId, c.get('auth').userId, { secret: c.env.SESSION_SECRET });
      return c.json({ token });
    } catch (err) {
      console.error('[episodes] Stream token error:', err.message);
      return c.json({ error: 'Failed to issue stream token' }, 500);
    }
  });

  // GET /api/episodes/:id/stream — Workers-native streaming fallback proxy for HTTP-only / mixed-redirect audio
  app.get('/:id/stream', async (c) => {
    const episodeId = parseInt(c.req.param('id'), 10);
    if (!Number.isSafeInteger(episodeId) || episodeId <= 0) {
      return c.json({ error: 'Invalid episode id' }, 400);
    }
    const hasSession = !!c.get('auth')?.userId;
    const hasToken = verifyStreamToken(c.req.query('token'), episodeId, { secret: c.env.SESSION_SECRET });
    if (!hasSession && !hasToken) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    try {
      const result = await c.get('db').query('SELECT audio_url, audio_type FROM episodes WHERE id = $1', [episodeId]);
      const ep = result.rows[0];
      if (!ep?.audio_url) return c.json({ error: 'Episode not found' }, 404);

      const upstream = await fetchAudioStreamFn(ep.audio_url, {
        rangeHeader: c.req.header('range'),
        signal: c.req.raw.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        upstream.body?.cancel?.().catch(() => {});
        return c.json({ error: `Upstream audio error (${upstream.status})` }, 502);
      }

      const headers = new Headers();
      headers.set('Content-Type', upstream.headers.get('content-type') || ep.audio_type || 'audio/mpeg');
      headers.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      headers.set('Cache-Control', 'private, no-store');
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) headers.set('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) headers.set('Content-Range', contentRange);

      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (err) {
      console.error(`[episodes] Stream proxy error (${episodeId}):`, err.message);
      return c.json({ error: 'Failed to stream episode audio' }, 502);
    }
  });

  app.get('/:id', requireAuth, async (c) => {
    try {
      const result = await c.get('db').query(`
        SELECT e.*,
          p.title AS podcast_title,
          p.artwork_url AS podcast_artwork_url,
          p.author AS podcast_author,
          lp.position AS listen_position,
          lp.completed AS listen_completed
        FROM episodes e
        JOIN podcasts p ON p.id = e.podcast_id
        LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
        WHERE e.id = $2
      `, [c.get('auth').userId, parseInt(c.req.param('id'), 10)]);
      if (!result.rows[0]) return c.json({ error: 'Episode not found' }, 404);
      return c.json(result.rows[0]);
    } catch {
      return c.json({ error: 'Failed to fetch episode' }, 500);
    }
  });

  return app;
}
