const { Router } = require('express');
const { Readable } = require('stream');
const db = require('../db.cjs');
const { requireAuth } = require('../auth.cjs');
const { signStreamToken, verifyStreamToken, fetchAudioStream } = require('../stream-proxy.cjs');

const router = Router();

// Paginated channel episodes: sort and filter before pagination.
router.get('/podcast/:podcastId', requireAuth, async (req, res) => {
  let query;
  try {
    const podcastId = Number(req.params.podcastId);
    if (!Number.isSafeInteger(podcastId) || podcastId <= 0) throw new Error('Invalid podcast');
    query = require('../channel-query.cjs').channelQuery(req.query, req.session.userId, podcastId);
  } catch (err) { return res.status(400).json({ error: err.message }); }
  try {
    const { cte, where, params, limit, offset } = query;
    const result = await db.query(`${cte} SELECT * FROM ranked WHERE ${where} ORDER BY channel_rank LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    const count = await db.query(`${cte} SELECT COUNT(*) FROM ranked WHERE ${where}`, params);
    res.json({ episodes: result.rows.map(({ channel_rank, ...episode }) => episode), total: Number(count.rows[0].count) });
  } catch (err) {
    console.error('[episodes] List error:', err.message);
    res.status(500).json({ error: 'Failed to fetch episodes' });
  }
});

// Index of an episode in the filtered channel view, for scroll restore. When the
// episode is filtered out (or gone), this is where the next visible one sits.
router.get('/podcast/:podcastId/locate', requireAuth, async (req, res) => {
  let query, episodeId;
  try {
    const podcastId = Number(req.params.podcastId);
    episodeId = Number(req.query.episode);
    if (!Number.isSafeInteger(podcastId) || podcastId <= 0) throw new Error('Invalid podcast');
    if (!Number.isSafeInteger(episodeId) || episodeId <= 0) throw new Error('Invalid episode');
    query = require('../channel-query.cjs').channelQuery(req.query, req.session.userId, podcastId);
  } catch (err) { return res.status(400).json({ error: err.message }); }
  try {
    const { cte, where, params } = query;
    const anchor = `$${params.length + 1}`;
    const result = await db.query(
      `${cte} SELECT COUNT(*) FILTER (WHERE channel_rank < (SELECT channel_rank FROM ranked WHERE id = ${anchor})) AS index,
         bool_or(id = ${anchor}) AS found
       FROM ranked WHERE ${where}`,
      [...params, episodeId],
    );
    res.json({ index: Number(result.rows[0].index), found: !!result.rows[0].found });
  } catch (err) {
    console.error('[episodes] Locate error:', err.message);
    res.status(500).json({ error: 'Failed to locate episode' });
  }
});

// GET /api/episodes/recent — recent episodes across all subscriptions
router.get('/recent', requireAuth, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);

  try {
    const result = await db.query(`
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
    `, [req.session.userId, limit]);

    res.json(result.rows);
  } catch (err) {
    console.error('[episodes] Recent error:', err.message);
    res.status(500).json({ error: 'Failed to fetch recent episodes' });
  }
});

// POST /api/episodes/:id/stream-token — issue a short-lived signed token for fallback audio streaming
router.post('/:id/stream-token', requireAuth, async (req, res) => {
  const episodeId = parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) {
    return res.status(400).json({ error: 'Invalid episode id' });
  }
  try {
    const result = await db.query('SELECT id FROM episodes WHERE id = $1', [episodeId]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Episode not found' });
    const token = signStreamToken(episodeId, req.session.userId);
    res.json({ token });
  } catch (err) {
    console.error('[episodes] Stream token error:', err.message);
    res.status(500).json({ error: 'Failed to issue stream token' });
  }
});

// GET /api/episodes/:id/stream — on-error fallback proxy for HTTP-only / mixed-redirect audio hosts
router.get('/:id/stream', async (req, res) => {
  const episodeId = parseInt(req.params.id, 10);
  if (!Number.isSafeInteger(episodeId) || episodeId <= 0) {
    return res.status(400).json({ error: 'Invalid episode id' });
  }
  const hasSession = !!req.session?.userId;
  const hasToken = verifyStreamToken(req.query.token, episodeId);
  if (!hasSession && !hasToken) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const result = await db.query('SELECT audio_url, audio_type FROM episodes WHERE id = $1', [episodeId]);
    const ep = result.rows[0];
    if (!ep?.audio_url) return res.status(404).json({ error: 'Episode not found' });

    const upstream = await fetchAudioStream(ep.audio_url, {
      rangeHeader: req.get('range'),
      signal: controller.signal,
    });

    if (!upstream.ok && upstream.status !== 206) {
      upstream.body?.cancel?.().catch(() => {});
      return res.status(502).json({ error: `Upstream audio error (${upstream.status})` });
    }

    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || ep.audio_type || 'audio/mpeg');
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) return res.end();
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.end(); });
    stream.pipe(res);
  } catch (err) {
    if (controller.signal.aborted) return;
    console.error(`[episodes] Stream proxy error (${episodeId}):`, err.message);
    if (!res.headersSent) res.status(502).json({ error: 'Failed to stream episode audio' });
  }
});

// GET /api/episodes/:id — single episode detail
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const result = await db.query(`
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
    `, [req.session.userId, parseInt(req.params.id)]);

    if (!result.rows[0]) return res.status(404).json({ error: 'Episode not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch episode' });
  }
});

module.exports = router;
