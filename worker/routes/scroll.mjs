import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

const SORTS = ['manual', 'newest', 'oldest', 'shortest', 'longest'];
const int = (v, min) => (Number.isSafeInteger(v) && v >= min ? v : null);

function key(c, body) {
  const scope = c.req.param('scope');
  const targetId = int(Number(c.req.param('targetId')), 1);
  const sort = c.req.method === 'GET' ? c.req.query('sort') : body?.sort;
  if (!['podcast', 'playlist'].includes(scope) || !targetId || !SORTS.includes(sort)) return null;
  return [c.get('auth').userId, scope, targetId, sort];
}

export function createScrollRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/:scope/:targetId', async (c) => {
    const k = key(c);
    if (!k) return c.json({ error: 'Invalid scroll key' }, 400);
    try {
      const result = await c.get('db').query(
        'SELECT episode_id AS "episodeId", anchor_index AS "index", offset_px AS "offset" FROM scroll_positions WHERE user_id = $1 AND scope = $2 AND target_id = $3 AND sort = $4',
        k,
      );
      return c.json(result.rows[0] || null);
    } catch {
      return c.json({ error: 'Failed to load scroll position' }, 500);
    }
  });

  app.put('/:scope/:targetId', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const k = key(c, body);
    const { episodeId, index, offset } = body || {};
    if (!k || !int(episodeId, 1) || int(index, 0) === null || !Number.isSafeInteger(offset) || Math.abs(offset) > 1e6) {
      return c.json({ error: 'Invalid scroll position' }, 400);
    }
    try {
      await c.get('db').query(
        `INSERT INTO scroll_positions (user_id, scope, target_id, sort, episode_id, anchor_index, offset_px)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, scope, target_id, sort) DO UPDATE
         SET episode_id = $5, anchor_index = $6, offset_px = $7, updated_at = NOW()`,
        [...k, episodeId, index, offset],
      );
      return c.json({ ok: true });
    } catch {
      return c.json({ error: 'Failed to save scroll position' }, 500);
    }
  });

  return app;
}
