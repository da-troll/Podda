import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

const FIELDS = {
  sort: { column: 'sort', valid: (v) => ['newest', 'oldest', 'shortest', 'longest'].includes(v) },
  hideCompleted: { column: 'hide_completed', valid: (v) => typeof v === 'boolean' },
  rememberScroll: { column: 'remember_scroll', valid: (v) => typeof v === 'boolean' },
};
const SELECT = 'sort, hide_completed AS "hideCompleted", remember_scroll AS "rememberScroll"';
const EMPTY = { sort: null, hideCompleted: null, rememberScroll: null };

function podcastId(c) {
  const id = Number(c.req.param('podcastId'));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function createChannelSettingsRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/:podcastId', async (c) => {
    const id = podcastId(c);
    if (!id) return c.json({ error: 'Invalid podcast' }, 400);
    try {
      const result = await c.get('db').query(
        `SELECT ${SELECT} FROM channel_settings WHERE user_id = $1 AND podcast_id = $2`,
        [c.get('auth').userId, id],
      );
      return c.json(result.rows[0] || EMPTY);
    } catch {
      return c.json({ error: 'Failed to load channel settings' }, 500);
    }
  });

  app.put('/:podcastId', async (c) => {
    const id = podcastId(c);
    if (!id) return c.json({ error: 'Invalid podcast' }, 400);
    const body = await c.req.json().catch(() => ({}));
    const keys = Object.keys(body || {});
    if (!keys.length || keys.some((k) => !Object.hasOwn(FIELDS, k) || (body[k] !== null && !FIELDS[k].valid(body[k])))) {
      return c.json({ error: 'Invalid channel settings' }, 400);
    }
    const columns = keys.map((k) => FIELDS[k].column);
    const values = keys.map((k) => body[k]);
    try {
      const result = await c.get('db').query(
        `INSERT INTO channel_settings (user_id, podcast_id, ${columns.join(', ')})
         VALUES ($1, $2, ${columns.map((_, i) => `$${i + 3}`).join(', ')})
         ON CONFLICT (user_id, podcast_id) DO UPDATE SET ${columns.map((col, i) => `${col} = $${i + 3}`).join(', ')}, updated_at = NOW()
         RETURNING ${SELECT}`,
        [c.get('auth').userId, id, ...values],
      );
      return c.json(result.rows[0]);
    } catch (err) {
      if (err.code === '23503') return c.json({ error: 'Podcast not found' }, 404);
      return c.json({ error: 'Failed to save channel settings' }, 500);
    }
  });

  app.delete('/:podcastId', async (c) => {
    const id = podcastId(c);
    if (!id) return c.json({ error: 'Invalid podcast' }, 400);
    try {
      await c.get('db').query(
        'DELETE FROM channel_settings WHERE user_id = $1 AND podcast_id = $2',
        [c.get('auth').userId, id],
      );
      return c.json(EMPTY);
    } catch {
      return c.json({ error: 'Failed to reset channel settings' }, 500);
    }
  });

  return app;
}
