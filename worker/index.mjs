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

export const DB_UNAVAILABLE = {
  error: "Can't reach data right now. Podda's database is unavailable; try again in a little while.",
  code: 'db_unavailable',
};

// A browser navigation (the OIDC callback, a reload) gets a readable page; API calls get JSON.
function dbUnavailableResponse(c) {
  const headers = { 'Retry-After': '300', 'Cache-Control': 'no-store' };
  if ((c.req.header('Accept') || '').includes('text/html')) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>Podda: can\'t reach data</title>'
      + '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5">'
      + '<h1 style="font-size:1.25rem">Can\'t reach data right now</h1>'
      + '<p>Podda\'s database is unavailable. Your library is safe; try again in a little while.</p>'
      + '<p><a href="/">Try again</a></p></body>',
      { status: 503, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }
  return new Response(JSON.stringify(DB_UNAVAILABLE), {
    status: 503,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

export function createApp({
  createDbFn = createDb,
  verifyBearerFn,
  exchangeCodeFn,
  verifyIdTokenFn,
  fetchAudioStreamFn,
} = {}) {
  const app = new Hono();

  // Per-request DB lifecycle (Hyperdrive in production, DATABASE_URL in local dev).
  // HIVE-1959: when the database was unreachable during this request, any 5xx
  // the route produced (most catch and return a generic 500) becomes a clear 503.
  app.use('/api/*', async (c, next) => {
    const connStr = c.env?.HYPERDRIVE?.connectionString || c.env?.DATABASE_URL;
    const db = createDbFn(connStr);
    c.set('db', db);
    try {
      await next();
    } catch (err) {
      if (!err?.dbUnavailable) throw err;
      c.res = dbUnavailableResponse(c);
      return;
    } finally {
      await db.close();
    }
    if (db.unavailable && c.res.status >= 500) c.res = dbUnavailableResponse(c);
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
        console.log(`[poller] Cron complete: checked=${stats.checked} updated=${stats.updated} unchanged=${stats.unchanged} failed=${stats.failed}`);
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
