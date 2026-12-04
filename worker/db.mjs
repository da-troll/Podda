import { Client } from 'pg';

/**
 * Per-request PostgreSQL client wrapper safe for Cloudflare Workers + Hyperdrive.
 * Connects lazily on first query/transaction and must be closed at request end.
 */
// HIVE-1959: errors that mean "the database cannot be reached" (connect failure,
// dropped connection, Hyperdrive daily cap, Postgres class 08/53/57P0x), as
// opposed to a bad query. index.mjs turns these into a 503, not a generic 500.
const UNAVAILABLE_MESSAGE = /connection terminated|terminating connection|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout expired|connection (refused|closed|reset)|too many connections|Hyperdrive|query limit/i;
export function isDbUnavailableError(err) {
  if (!err) return false;
  if (err.dbUnavailable) return true;
  const code = typeof err.code === 'string' ? err.code : '';
  if (/^(08|53)/.test(code) || /^57P0[1-3]$/.test(code)) return true;
  return UNAVAILABLE_MESSAGE.test(err.message || '');
}

export function createDb(connectionString) {
  let client = null;
  let connected = false;
  let unavailable = false;

  function mark(err) {
    if (isDbUnavailableError(err)) {
      unavailable = true;
      err.dbUnavailable = true;
    }
    return err;
  }

  async function ensureConnected() {
    if (!client) {
      if (!connectionString) {
        unavailable = true;
        throw Object.assign(new Error('Database connection string is not configured'), { dbUnavailable: true });
      }
      client = new Client({ connectionString });
    }
    if (!connected) {
      try {
        await client.connect();
      } catch (err) {
        client = null; // a failed pg Client cannot be reused
        err.dbUnavailable = true;
        unavailable = true;
        throw err;
      }
      connected = true;
    }
    return client;
  }

  return {
    get unavailable() { return unavailable; },
    async query(text, params) {
      const c = await ensureConnected();
      try {
        return await c.query(text, params);
      } catch (err) {
        throw mark(err);
      }
    },
    async transaction(fn) {
      const c = await ensureConnected();
      await c.query('BEGIN');
      try {
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw mark(err);
      }
    },
    async close() {
      if (client && connected) {
        connected = false;
        await client.end().catch(() => {});
      }
      client = null;
    },
  };
}

// HIVE-1959 conditional-fetch state per podcast. Also applied at runtime by
// ensureFeedCacheColumns (before any podcasts write) because the Worker has no
// migration step of its own.
export const FEED_CACHE_COLUMNS_SQL = `
  ALTER TABLE podcasts
    ADD COLUMN IF NOT EXISTS http_etag TEXT,
    ADD COLUMN IF NOT EXISTS http_last_modified TEXT,
    ADD COLUMN IF NOT EXISTS content_hash TEXT
`;

// Once per isolate; stays false after a failure so the next caller retries.
let feedCacheColumnsReady = false;
export function resetFeedCacheColumnsFlag() { feedCacheColumnsReady = false; }
export async function ensureFeedCacheColumns(db) {
  if (feedCacheColumnsReady) return;
  await db.query(FEED_CACHE_COLUMNS_SQL);
  feedCacheColumnsReady = true;
}

/**
 * Idempotent database schema + data migrations.
 * Run once during deployment/migration via `node scripts/init-db.mjs`.
 */
export async function initDB(db) {
  await db.transaction(async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password_hash VARCHAR(255),
        display_name VARCHAR(100),
        first_name VARCHAR(100),
        last_name VARCHAR(100),
        email VARCHAR(255) UNIQUE,
        is_admin BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name VARCHAR(100)`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name VARCHAR(100)`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(255) UNIQUE`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS authentik_uid VARCHAR(255) UNIQUE`);
    await client.query(`ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS channel_sort VARCHAR(10) NOT NULL DEFAULT 'newest'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS channel_hide_completed BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS remember_scroll BOOLEAN NOT NULL DEFAULT FALSE`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS podcasts (
        id SERIAL PRIMARY KEY,
        feed_url TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        description TEXT,
        artwork_url TEXT,
        link TEXT,
        language VARCHAR(10),
        last_fetched TIMESTAMPTZ,
        last_build_date TIMESTAMPTZ,
        error_count INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(FEED_CACHE_COLUMNS_SQL);

    await client.query(`
      CREATE TABLE IF NOT EXISTS episodes (
        id SERIAL PRIMARY KEY,
        podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        audio_url TEXT NOT NULL,
        audio_type VARCHAR(50),
        audio_length BIGINT,
        duration INTEGER,
        pub_date TIMESTAMPTZ,
        artwork_url TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(podcast_id, guid)
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_podcast_pubdate ON episodes(podcast_id, pub_date DESC);
    `);

    // Upgrade legacy HTTP audio URLs (and BBC mediaselector /proto/http/ URLs) to HTTPS.
    await client.query(`
      UPDATE episodes
      SET audio_url = REPLACE(REGEXP_REPLACE(audio_url, '^http://', 'https://', 'i'), '/proto/http/', '/proto/https/')
      WHERE audio_url ~* '^https?://open\\.live\\.bbc\\.co\\.uk/mediaselector/.*/proto/http/'
    `);
    await client.query(`
      UPDATE episodes
      SET audio_url = REGEXP_REPLACE(audio_url, '^http://', 'https://', 'i')
      WHERE audio_url ~* '^http://'
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
        subscribed_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, podcast_id)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS listen_progress (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        completed BOOLEAN DEFAULT FALSE,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        played_at TIMESTAMPTZ,
        play_count INTEGER DEFAULT 0,
        completed_at TIMESTAMPTZ,
        UNIQUE(user_id, episode_id)
      );
      CREATE INDEX IF NOT EXISTS idx_progress_user ON listen_progress(user_id);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS queue (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        added_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, episode_id)
      );
      CREATE INDEX IF NOT EXISTS idx_queue_user_position ON queue(user_id, position);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS playlists (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        is_smart BOOLEAN DEFAULT FALSE,
        rules JSONB,
        sort_order VARCHAR(20) DEFAULT 'manual',
        auto_remove_completed BOOLEAN DEFAULT TRUE,
        remember_scroll BOOLEAN,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_playlists_user ON playlists(user_id);
    `);
    await client.query(`ALTER TABLE playlists ADD COLUMN IF NOT EXISTS remember_scroll BOOLEAN`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS playlist_episodes (
        id SERIAL PRIMARY KEY,
        playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        added_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(playlist_id, episode_id)
      );
      CREATE INDEX IF NOT EXISTS idx_playlist_episodes_order ON playlist_episodes(playlist_id, position);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS feedback (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        topic TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at DESC);
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS announcements (
        id SERIAL PRIMARY KEY,
        title VARCHAR(200) NOT NULL,
        body VARCHAR(1000),
        type VARCHAR(20) DEFAULT 'info',
        starts_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS announcement_dismissals (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
        dismissed_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, announcement_id)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS channel_settings (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        podcast_id INTEGER NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
        sort VARCHAR(10),
        hide_completed BOOLEAN,
        remember_scroll BOOLEAN,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, podcast_id)
      );
      CREATE TABLE IF NOT EXISTS scroll_positions (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        scope VARCHAR(10) NOT NULL,
        target_id INTEGER NOT NULL,
        sort VARCHAR(10) NOT NULL,
        episode_id INTEGER NOT NULL,
        anchor_index INTEGER NOT NULL DEFAULT 0,
        offset_px INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, scope, target_id, sort)
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS client_devices (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id VARCHAR(64) NOT NULL,
        platform VARCHAR(20) NOT NULL,
        app_version VARCHAR(20),
        web_version VARCHAR(20),
        user_agent VARCHAR(300),
        update_check_at TIMESTAMPTZ,
        update_check_result VARCHAR(20),
        update_check_detail VARCHAR(200),
        first_seen TIMESTAMPTZ DEFAULT NOW(),
        last_seen TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (user_id, device_id)
      );
    `);
  });
}
