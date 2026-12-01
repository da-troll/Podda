import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

export function createFeedbackRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.post('/', async (c) => {
    const { topic, details } = await c.req.json().catch(() => ({}));
    if (!topic?.trim() || !details?.trim()) {
      return c.json({ error: 'topic and details are required' }, 400);
    }
    try {
      await c.get('db').query(
        'INSERT INTO feedback (user_id, topic, details) VALUES ($1, $2, $3)',
        [c.get('auth').userId, topic.trim(), details.trim()],
      );
      return c.json({ ok: true });
    } catch (err) {
      console.error('[feedback] Submit error:', err.message);
      return c.json({ error: 'Failed to submit feedback' }, 500);
    }
  });

  return app;
}
