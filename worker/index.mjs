import { Hono } from 'hono';
import { createDb } from './db.mjs';
import { createIdentityMiddleware, createAuthRoutes } from './auth.mjs';
import { recordClient } from './client-tracker.mjs';
import { pollFeeds } from './poller.mjs';
import { createPodcastRoutes } from './routes/podcasts.mjs';
import { createEpisodeRoutes } from './routes/episodes.mjs';
import { createPlayerRoutes } from './routes/player.mjs';
import { createSearchRoutes } from './routes/search.mjs';
import { createHistoryRoutes } from './routes/history.mjs';
import { createPlaylistRoutes } from './routes/playlists.mjs';
import { createFeedbackRoutes } from './routes/feedback.mjs';
import { createAnnouncementRoutes } from './routes/announcements.mjs';
import { createPreferencesRoutes } from './routes/preferences.mjs';
import { createChannelSettingsRoutes } from './routes/channel-settings.mjs';
import { createScrollRoutes } from './routes/scroll.mjs';
import { createDevicesRoutes } from './routes/devices.mjs';

export function createApp({
  createDbFn = createDb,
  verifyBearerFn,
  exchangeCodeFn,
  verifyIdTokenFn,
  fetchAudioStreamFn,
} = {}) {
  const app = new Hono();

  // Per-request DB lifecycle (Hyperdrive in production, DATABASE_URL in local dev)
  app.use('/api/*', async (c, next) => {
    const connStr = c.env?.HYPERDRIVE?.connectionString || c.env?.DATABASE_URL;
    const db = createDbFn(connStr);
    c.set('db', db);
    try {
      await next();
    } finally {
      await db.close();
    }
  });

  // Identity resolution (Authentik mobile Bearer JWT or Worker-signed web session cookie)
  app.use('/api/*', createIdentityMiddleware({ verifyBearerFn }));

  // Client version tracking (HIVE-1180; throttled to 1 write/60s per device)
  app.use('/api/*', async (c, next) => {
    await next();
    const auth = c.get('auth');
    if (auth?.userId) {
      await recordClient(c.get('db'), c.req.raw.headers, auth);
    }
  });

  // API routes
  app.route('/api/auth', createAuthRoutes({ exchangeCodeFn, verifyIdTokenFn }));
  app.route('/api/admin/devices', createDevicesRoutes());
  app.route('/api/preferences', createPreferencesRoutes());
  app.route('/api/channel-settings', createChannelSettingsRoutes());
  app.route('/api/scroll', createScrollRoutes());
  app.route('/api/podcasts', createPodcastRoutes());
  app.route('/api/episodes', createEpisodeRoutes({ fetchAudioStreamFn }));
  app.route('/api/progress', createPlayerRoutes());
  app.route('/api/search', createSearchRoutes());
  app.route('/api/history', createHistoryRoutes());
  app.route('/api/playlists', createPlaylistRoutes());
  app.route('/api/feedback', createFeedbackRoutes());
  app.route('/api/announcements', createAnnouncementRoutes());

  // Static SPA fallback via Workers Assets
  app.all('*', (c) => {
    if (c.env?.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
    return c.json({ error: 'Not found' }, 404);
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_event, env, ctx) {
    const connStr = env?.HYPERDRIVE?.connectionString || env?.DATABASE_URL;
    const db = createDb(connStr);
    const run = (async () => {
      try {
        const stats = await pollFeeds(db);
        console.log(`[poller] Cron complete: checked=${stats.checked} updated=${stats.updated} failed=${stats.failed}`);
      } catch (err) {
        console.error('[poller] Cron error:', err.message);
      } finally {
        await db.close();
      }
    })();
    if (ctx?.waitUntil) ctx.waitUntil(run);
    else await run;
  },
};
