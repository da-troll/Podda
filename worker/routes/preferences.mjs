import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

export function createPreferencesRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/', async (c) => {
    try {
      const result = await c.get('db').query(
        'SELECT channel_sort AS "channelSort", channel_hide_completed AS "channelHideCompleted", remember_scroll AS "rememberScroll" FROM users WHERE id = $1',
        [c.get('auth').userId],
      );
      if (!result.rows[0]) return c.json({ error: 'User not found' }, 404);
      return c.json(result.rows[0]);
    } catch {
      return c.json({ error: 'Failed to load preferences' }, 500);
    }
  });

  app.put('/', async (c) => {
    const { channelSort, channelHideCompleted, rememberScroll } = await c.req.json().catch(() => ({}));
    if (
      !['newest', 'oldest'].includes(channelSort) ||
      typeof channelHideCompleted !== 'boolean' ||
      (rememberScroll !== undefined && typeof rememberScroll !== 'boolean')
    ) {
      return c.json({ error: 'Invalid preferences' }, 400);
    }
    try {
      const result = await c.get('db').query(
        'UPDATE users SET channel_sort = $2, channel_hide_completed = $3, remember_scroll = COALESCE($4, remember_scroll) WHERE id = $1 RETURNING channel_sort AS "channelSort", channel_hide_completed AS "channelHideCompleted", remember_scroll AS "rememberScroll"',
        [c.get('auth').userId, channelSort, channelHideCompleted, rememberScroll ?? null],
      );
      if (!result.rows[0]) return c.json({ error: 'User not found' }, 404);
      return c.json(result.rows[0]);
    } catch {
      return c.json({ error: 'Failed to save preferences' }, 500);
    }
  });

  return app;
}
