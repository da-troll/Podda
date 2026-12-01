import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

export function createHistoryRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/', async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit'), 10) || 50, 200);
    const offset = parseInt(c.req.query('offset'), 10) || 0;
    const filter = c.req.query('filter');

    let where = 'lp.user_id = $1 AND lp.position > 0';
    if (filter === 'completed') where += ' AND lp.completed = true';
    else if (filter === 'in-progress') where += ' AND lp.completed = false';

    try {
      const result = await c.get('db').query(`
        SELECT e.*,
          p.title AS podcast_title,
          p.artwork_url AS podcast_artwork_url,
          p.author AS podcast_author,
          lp.position AS listen_position,
          lp.completed AS listen_completed,
          lp.updated_at AS progress_updated_at,
          lp.played_at,
          lp.play_count,
          lp.completed_at
        FROM listen_progress lp
        JOIN episodes e ON e.id = lp.episode_id
        JOIN podcasts p ON p.id = e.podcast_id
        WHERE ${where}
        ORDER BY lp.updated_at DESC
        LIMIT $2 OFFSET $3
      `, [c.get('auth').userId, limit, offset]);
      return c.json(result.rows);
    } catch (err) {
      console.error('[history] Error:', err.message);
      return c.json({ error: 'Failed to fetch history' }, 500);
    }
  });

  app.post('/:episodeId/mark-played', async (c) => {
    const episodeId = parseInt(c.req.param('episodeId'), 10);
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const ep = await db.query('SELECT duration FROM episodes WHERE id = $1', [episodeId]);
      const duration = ep.rows[0]?.duration || 0;

      await db.transaction(async (client) => {
        await client.query(`
          INSERT INTO listen_progress (user_id, episode_id, position, completed, completed_at, updated_at)
          VALUES ($1, $2, $3, true, NOW(), NOW())
          ON CONFLICT (user_id, episode_id) DO UPDATE SET
            completed = true,
            completed_at = COALESCE(listen_progress.completed_at, NOW()),
            updated_at = NOW()
        `, [userId, episodeId, duration]);

        await client.query('DELETE FROM queue WHERE user_id = $1 AND episode_id = $2', [userId, episodeId]);
      });
      return c.json({ ok: true });
    } catch (err) {
      console.error('[history] mark-played error:', err.message);
      return c.json({ error: 'Failed to mark as played' }, 500);
    }
  });

  app.post('/:episodeId/mark-unplayed', async (c) => {
    const episodeId = parseInt(c.req.param('episodeId'), 10);
    try {
      await c.get('db').query(`
        UPDATE listen_progress
        SET position = 0, completed = false, completed_at = NULL, updated_at = NOW()
        WHERE user_id = $1 AND episode_id = $2
      `, [c.get('auth').userId, episodeId]);
      return c.json({ ok: true });
    } catch (err) {
      console.error('[history] mark-unplayed error:', err.message);
      return c.json({ error: 'Failed to mark as unplayed' }, 500);
    }
  });

  return app;
}
