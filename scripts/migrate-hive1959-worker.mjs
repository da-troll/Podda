// One-off (HIVE-1959): add the conditional-fetch columns through the Hyperdrive
// binding, for a box with no DATABASE_URL. Deploy it for one call, then delete it:
//   wrangler deploy -c scripts/migrate-hive1959.toml; wrangler secret put MIGRATE_KEY -c ...
//   curl -H "x-migrate-key: <key>" https://podda-migrate-hive1959.<subdomain>.workers.dev/
//   wrangler delete -c scripts/migrate-hive1959.toml
// (wrangler dev --remote fails here: the Agent Vault proxy breaks workerd's TLS.)
// lock_timeout keeps a blocked ALTER from queueing every podcasts reader behind
// its ACCESS EXCLUSIVE lock.
import { createDb, FEED_CACHE_COLUMNS_SQL } from '../worker/db.mjs';

export default {
  async fetch(req, env) {
    if (!env.MIGRATE_KEY || req.headers.get('x-migrate-key') !== env.MIGRATE_KEY) return new Response('forbidden', { status: 403 });
    const db = createDb(env.HYPERDRIVE.connectionString);
    try {
      await db.transaction(async (client) => {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(FEED_CACHE_COLUMNS_SQL);
      });
      const { rows } = await db.query(`SELECT column_name FROM information_schema.columns
        WHERE table_name = 'podcasts' AND column_name IN ('http_etag', 'http_last_modified', 'content_hash')
        ORDER BY 1`);
      return Response.json({ ok: rows.length === 3, columns: rows.map((r) => r.column_name) });
    } catch (err) {
      return Response.json({ ok: false, error: err.message, code: err.code }, { status: 500 });
    } finally {
      await db.close();
    }
  },
};
