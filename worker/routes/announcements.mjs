import { Hono } from 'hono';
import { requireAuth, requireAdmin } from '../auth.mjs';

const VALID_TYPES = ['info', 'warning', 'success'];

export function createAnnouncementRoutes() {
  const app = new Hono();

  app.get('/', requireAuth, async (c) => {
    try {
      const result = await c.get('db').query(
        `SELECT a.id, a.title, a.body, a.type, a.starts_at, a.expires_at, a.created_at
         FROM announcements a
         WHERE a.starts_at <= NOW()
           AND (a.expires_at IS NULL OR a.expires_at > NOW())
           AND a.id NOT IN (
             SELECT announcement_id FROM announcement_dismissals WHERE user_id = $1
           )
         ORDER BY a.created_at DESC`,
        [c.get('auth').userId],
      );
      return c.json(result.rows);
    } catch (err) {
      console.error('[announcements] Fetch error:', err.message);
      return c.json({ error: 'Failed to fetch announcements' }, 500);
    }
  });

  app.get('/all', requireAdmin, async (c) => {
    try {
      const result = await c.get('db').query(
        `SELECT a.id, a.title, a.body, a.type, a.starts_at, a.expires_at, a.created_at,
                u.username AS created_by_username
         FROM announcements a
         LEFT JOIN users u ON a.created_by = u.id
         ORDER BY a.created_at DESC
         LIMIT 50`,
      );
      return c.json(result.rows);
    } catch (err) {
      console.error('[announcements] Fetch all error:', err.message);
      return c.json({ error: 'Failed to fetch announcements' }, 500);
    }
  });

  app.post('/', requireAdmin, async (c) => {
    const { title, body, type, expires_at } = await c.req.json().catch(() => ({}));
    if (!title?.trim() || title.trim().length > 200) {
      return c.json({ error: 'Title is required (max 200 characters)' }, 400);
    }
    if (body && body.length > 1000) {
      return c.json({ error: 'Body must be under 1000 characters' }, 400);
    }
    const announcementType = VALID_TYPES.includes(type) ? type : 'info';

    let expiresAt = null;
    if (expires_at) {
      const parsed = new Date(expires_at);
      if (Number.isNaN(parsed.getTime()) || parsed <= new Date()) {
        return c.json({ error: 'expires_at must be a valid future date' }, 400);
      }
      expiresAt = parsed.toISOString();
    }

    const createdBy = c.get('auth')?.userId || null;
    try {
      const result = await c.get('db').query(
        `INSERT INTO announcements (title, body, type, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, title, body, type, starts_at, expires_at, created_at`,
        [title.trim(), body?.trim() || null, announcementType, expiresAt, createdBy],
      );
      return c.json(result.rows[0], 201);
    } catch (err) {
      console.error('[announcements] Create error:', err.message);
      return c.json({ error: 'Failed to create announcement' }, 500);
    }
  });

  app.delete('/:id', requireAdmin, async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    if (Number.isNaN(id)) return c.json({ error: 'Invalid announcement ID' }, 400);
    try {
      const result = await c.get('db').query('DELETE FROM announcements WHERE id = $1 RETURNING id', [id]);
      if (result.rows.length === 0) return c.json({ error: 'Announcement not found' }, 404);
      return c.json({ ok: true });
    } catch (err) {
      console.error('[announcements] Delete error:', err.message);
      return c.json({ error: 'Failed to delete announcement' }, 500);
    }
  });

  app.post('/:id/dismiss', requireAuth, async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    if (Number.isNaN(id)) return c.json({ error: 'Invalid announcement ID' }, 400);
    try {
      await c.get('db').query(
        `INSERT INTO announcement_dismissals (user_id, announcement_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [c.get('auth').userId, id],
      );
      return c.json({ ok: true });
    } catch (err) {
      console.error('[announcements] Dismiss error:', err.message);
      return c.json({ error: 'Failed to dismiss announcement' }, 500);
    }
  });

  return app;
}
