import { Hono } from 'hono';
import { requireAdmin } from '../auth.mjs';

export function createDevicesRoutes() {
  const app = new Hono();

  app.get('/', requireAdmin, async (c) => {
    try {
      const result = await c.get('db').query(`
        SELECT u.username, u.display_name AS "displayName", d.device_id AS "deviceId", d.platform,
          d.app_version AS "appVersion", d.web_version AS "webVersion", d.user_agent AS "userAgent",
          d.update_check_at AS "updateCheckAt", d.update_check_result AS "updateCheckResult",
          d.update_check_detail AS "updateCheckDetail", d.first_seen AS "firstSeen", d.last_seen AS "lastSeen"
        FROM client_devices d JOIN users u ON u.id = d.user_id
        ORDER BY u.username, d.last_seen DESC
      `);
      return c.json(result.rows);
    } catch (err) {
      console.error('[devices] list error:', err.message);
      return c.json({ error: 'Failed to load devices' }, 500);
    }
  });

  return app;
}
