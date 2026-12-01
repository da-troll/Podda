import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

function isCompleted(position, duration) {
  if (!duration || duration <= 0) return false;
  const remaining = duration - position;
  return remaining <= 300 || (position / duration) >= 0.98;
}

export function createPlayerRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/in-progress', async (c) => {
    try {
      const result = await c.get('db').query(`
        SELECT e.*,
          p.title AS podcast_title,
          p.artwork_url AS podcast_artwork_url,
          lp.position AS listen_position,
          lp.completed AS listen_completed,
          lp.updated_at AS progress_updated_at,
          lp.play_count
        FROM listen_progress lp
        JOIN episodes e ON e.id = lp.episode_id
        JOIN podcasts p ON p.id = e.podcast_id
        WHERE lp.user_id = $1 AND lp.completed = false AND lp.position > 0
        ORDER BY lp.updated_at DESC
        LIMIT 20
      `, [c.get('auth').userId]);
      return c.json(result.rows);
    } catch {
      return c.json({ error: 'Failed to fetch in-progress episodes' }, 500);
    }
  });

  app.put('/:episodeId', async (c) => {
    const episodeId = parseInt(c.req.param('episodeId'), 10);
    const { position, completed, isNewSession } = await c.req.json().catch(() => ({}));
    if (position == null && completed == null) {
      return c.json({ error: 'position or completed required' }, 400);
    }

    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const ep = await db.query('SELECT duration FROM episodes WHERE id = $1', [episodeId]);
      const duration = ep.rows[0]?.duration || 0;
      const pos = position ?? 0;
      const isComplete = completed === true || isCompleted(pos, duration);

      const existing = await db.query(
        'SELECT completed, play_count FROM listen_progress WHERE user_id = $1 AND episode_id = $2',
        [userId, episodeId],
      );
      const wasCompleted = existing.rows[0]?.completed === true;
      const currentPlayCount = existing.rows[0]?.play_count || 0;
      const resetCompletion = wasCompleted && !isComplete && pos < (duration * 0.1);
      const newPlayCount = isNewSession ? currentPlayCount + 1 : currentPlayCount;

      await db.query(`
        INSERT INTO listen_progress (user_id, episode_id, position, completed, updated_at, played_at, play_count, completed_at)
        VALUES ($1, $2, $3, $4, NOW(), ${isNewSession ? 'NOW()' : 'NULL'}, $5, ${isComplete ? 'NOW()' : 'NULL'})
        ON CONFLICT (user_id, episode_id) DO UPDATE SET
          position = $3,
          completed = $4,
          updated_at = NOW(),
          played_at = ${isNewSession ? 'NOW()' : 'listen_progress.played_at'},
          play_count = $5,
          completed_at = CASE
            WHEN $4 = true AND listen_progress.completed_at IS NULL THEN NOW()
            WHEN $4 = false THEN NULL
            ELSE listen_progress.completed_at
          END
      `, [userId, episodeId, pos, resetCompletion ? false : isComplete, newPlayCount]);

      if (isComplete) {
        await db.query('DELETE FROM queue WHERE user_id = $1 AND episode_id = $2', [userId, episodeId]);
      }
      return c.json({ ok: true, completed: resetCompletion ? false : isComplete });
    } catch (err) {
      console.error('[progress] Save error:', err.message);
      return c.json({ error: 'Failed to save progress' }, 500);
    }
  });

  // navigator.sendBeacon sends POST on page unload
  app.post('/:episodeId', async (c) => {
    const episodeId = parseInt(c.req.param('episodeId'), 10);
    const { position, completed } = await c.req.json().catch(() => ({}));
    if (position == null && completed == null) return c.json({ ok: true });
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      await db.query(`
        INSERT INTO listen_progress (user_id, episode_id, position, completed, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (user_id, episode_id) DO UPDATE SET position = $3, updated_at = NOW()
      `, [userId, episodeId, position ?? 0, completed === true]);
      return c.json({ ok: true });
    } catch {
      return c.json({ error: 'Failed to save progress' }, 500);
    }
  });

  return app;
}
