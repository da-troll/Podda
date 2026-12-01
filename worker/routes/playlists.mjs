import { Hono } from 'hono';
import { requireAuth } from '../auth.mjs';

function buildSmartWhere(rules, userId) {
  const conditions = [];
  const params = [userId];
  let p = 2;

  if (rules.podcasts && rules.podcasts.length > 0) {
    conditions.push(`e.podcast_id = ANY($${p})`);
    params.push(rules.podcasts);
    p++;
  }
  if (rules.exclude_podcasts && rules.exclude_podcasts.length > 0) {
    conditions.push(`e.podcast_id != ALL($${p})`);
    params.push(rules.exclude_podcasts);
    p++;
  }
  if ((!rules.podcasts || rules.podcasts.length === 0) && (!rules.exclude_podcasts || rules.exclude_podcasts.length === 0)) {
    conditions.push(`EXISTS (SELECT 1 FROM subscriptions s WHERE s.podcast_id = e.podcast_id AND s.user_id = $1)`);
  }

  if (rules.status && rules.status !== 'any') {
    if (rules.status === 'unplayed') {
      conditions.push(`(lp.id IS NULL OR (lp.position = 0 AND lp.completed = false))`);
    } else if (rules.status === 'in-progress') {
      conditions.push(`(lp.position > 0 AND lp.completed = false)`);
    } else if (rules.status === 'played') {
      conditions.push(`lp.completed = true`);
    }
  }

  if (rules.released_after && rules.released_after !== 'any') {
    const intervalMap = {
      '24h': '24 hours',
      '3d': '3 days',
      '7d': '7 days',
      '14d': '14 days',
      '30d': '30 days',
    };
    const interval = intervalMap[rules.released_after];
    if (interval) {
      conditions.push(`e.pub_date >= NOW() - INTERVAL '${interval}'`);
    }
  }

  if (rules.duration_min != null) {
    conditions.push(`e.duration >= $${p}`);
    params.push(rules.duration_min);
    p++;
  }
  if (rules.duration_max != null) {
    conditions.push(`e.duration <= $${p}`);
    params.push(rules.duration_max);
    p++;
  }

  return {
    where: conditions.length > 0 ? conditions.join(' AND ') : 'true',
    params,
  };
}

function getSortClause(sortOrder, isSmart) {
  if (!isSmart && sortOrder === 'manual') return 'pe.position ASC';
  if (sortOrder === 'newest') return 'e.pub_date DESC NULLS LAST';
  if (sortOrder === 'oldest') return 'e.pub_date ASC NULLS LAST';
  if (sortOrder === 'shortest') return 'e.duration ASC NULLS LAST';
  if (sortOrder === 'longest') return 'e.duration DESC NULLS LAST';
  return 'e.pub_date DESC NULLS LAST';
}

export function createPlaylistRoutes() {
  const app = new Hono();
  app.use('*', requireAuth);

  app.get('/', async (c) => {
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const plResult = await db.query('SELECT * FROM playlists WHERE user_id = $1 ORDER BY updated_at DESC', [userId]);
      const playlists = [];
      for (const pl of plResult.rows) {
        let count = 0;
        let duration = 0;
        if (pl.is_smart && pl.rules) {
          const { where, params } = buildSmartWhere(pl.rules, userId);
          const completedFilter = pl.auto_remove_completed ? 'AND COALESCE(lp.completed, false) = false' : '';
          const stats = await db.query(`
            SELECT COUNT(*)::int AS cnt, COALESCE(SUM(e.duration), 0)::int AS dur
            FROM episodes e
            LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
            WHERE ${where} ${completedFilter}
          `, params);
          count = stats.rows[0].cnt;
          duration = stats.rows[0].dur;
        } else {
          const completedFilter = pl.auto_remove_completed ? 'AND COALESCE(lp.completed, false) = false' : '';
          const stats = await db.query(`
            SELECT COUNT(*)::int AS cnt, COALESCE(SUM(e.duration), 0)::int AS dur
            FROM playlist_episodes pe
            JOIN episodes e ON e.id = pe.episode_id
            LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
            WHERE pe.playlist_id = $2 ${completedFilter}
          `, [userId, pl.id]);
          count = stats.rows[0].cnt;
          duration = stats.rows[0].dur;
        }
        playlists.push({ ...pl, episode_count: count, total_duration: duration });
      }
      return c.json(playlists);
    } catch (err) {
      console.error('[playlists] List error:', err.message);
      return c.json({ error: 'Failed to fetch playlists' }, 500);
    }
  });

  app.post('/', async (c) => {
    const { name, is_smart, rules, sort_order, auto_remove_completed } = await c.req.json().catch(() => ({}));
    if (!name || !name.trim()) return c.json({ error: 'Name is required' }, 400);
    const effectiveSort = sort_order || (is_smart ? 'newest' : 'manual');
    try {
      const result = await c.get('db').query(`
        INSERT INTO playlists (user_id, name, is_smart, rules, sort_order, auto_remove_completed)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `, [
        c.get('auth').userId,
        name.trim(),
        is_smart || false,
        rules ? JSON.stringify(rules) : null,
        effectiveSort,
        auto_remove_completed !== false,
      ]);
      return c.json(result.rows[0]);
    } catch (err) {
      console.error('[playlists] Create error:', err.message);
      return c.json({ error: 'Failed to create playlist' }, 500);
    }
  });

  app.put('/:id', async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    const body = await c.req.json().catch(() => ({}));
    const { name, rules, sort_order, auto_remove_completed } = body;
    const hasRememberScroll = Object.hasOwn(body, 'remember_scroll');
    if (hasRememberScroll && body.remember_scroll !== null && typeof body.remember_scroll !== 'boolean') {
      return c.json({ error: 'Invalid remember_scroll' }, 400);
    }
    try {
      const result = await c.get('db').query(`
        UPDATE playlists
        SET name = COALESCE($3, name),
            rules = COALESCE($4, rules),
            sort_order = COALESCE($5, sort_order),
            auto_remove_completed = COALESCE($6, auto_remove_completed),
            remember_scroll = CASE WHEN $7 THEN $8::boolean ELSE remember_scroll END,
            updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        RETURNING *
      `, [id, c.get('auth').userId, name?.trim() || null, rules ? JSON.stringify(rules) : null, sort_order || null, auto_remove_completed, hasRememberScroll, hasRememberScroll ? body.remember_scroll : null]);
      if (result.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      return c.json(result.rows[0]);
    } catch (err) {
      console.error('[playlists] Update error:', err.message);
      return c.json({ error: 'Failed to update playlist' }, 500);
    }
  });

  app.delete('/:id', async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    try {
      const result = await c.get('db').query(
        'DELETE FROM playlists WHERE id = $1 AND user_id = $2 RETURNING id',
        [id, c.get('auth').userId],
      );
      if (result.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      return c.json({ ok: true });
    } catch (err) {
      console.error('[playlists] Delete error:', err.message);
      return c.json({ error: 'Failed to delete playlist' }, 500);
    }
  });

  app.get('/:id/episodes', async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const pl = await db.query('SELECT * FROM playlists WHERE id = $1 AND user_id = $2', [id, userId]);
      if (pl.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      const playlist = pl.rows[0];
      const orderClause = getSortClause(playlist.sort_order, playlist.is_smart);
      const completedFilter = playlist.auto_remove_completed ? 'AND COALESCE(lp.completed, false) = false' : '';

      let result;
      if (playlist.is_smart && playlist.rules) {
        const { where, params } = buildSmartWhere(playlist.rules, userId);
        result = await db.query(`
          SELECT e.*,
            p.title AS podcast_title,
            p.artwork_url AS podcast_artwork_url,
            p.author AS podcast_author,
            lp.position AS listen_position,
            lp.completed AS listen_completed,
            lp.updated_at AS progress_updated_at
          FROM episodes e
          JOIN podcasts p ON p.id = e.podcast_id
          LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
          WHERE ${where} ${completedFilter}
          ORDER BY ${orderClause}
        `, params);
      } else {
        result = await db.query(`
          SELECT e.*,
            p.title AS podcast_title,
            p.artwork_url AS podcast_artwork_url,
            p.author AS podcast_author,
            lp.position AS listen_position,
            lp.completed AS listen_completed,
            lp.updated_at AS progress_updated_at,
            pe.position AS playlist_position
          FROM playlist_episodes pe
          JOIN episodes e ON e.id = pe.episode_id
          JOIN podcasts p ON p.id = e.podcast_id
          LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $2
          WHERE pe.playlist_id = $1
            ${completedFilter}
          ORDER BY ${orderClause}
        `, [id, userId]);
      }
      return c.json({ playlist, episodes: result.rows });
    } catch (err) {
      console.error('[playlists] Episodes error:', err.message);
      return c.json({ error: 'Failed to fetch playlist episodes' }, 500);
    }
  });

  app.post('/:id/episodes', async (c) => {
    const id = parseInt(c.req.param('id'), 10);
    const { episode_ids } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(episode_ids) || episode_ids.length === 0) {
      return c.json({ error: 'episode_ids array required' }, 400);
    }
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const pl = await db.query('SELECT id, is_smart FROM playlists WHERE id = $1 AND user_id = $2', [id, userId]);
      if (pl.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      if (pl.rows[0].is_smart) return c.json({ error: 'Cannot add episodes to smart playlists' }, 400);

      const maxPos = await db.query('SELECT COALESCE(MAX(position), -1) AS max_pos FROM playlist_episodes WHERE playlist_id = $1', [id]);
      let pos = maxPos.rows[0].max_pos + 1;
      const added = [];
      for (const epId of episode_ids) {
        try {
          await db.query(
            `INSERT INTO playlist_episodes (playlist_id, episode_id, position) VALUES ($1, $2, $3) ON CONFLICT (playlist_id, episode_id) DO NOTHING`,
            [id, epId, pos],
          );
          added.push(epId);
          pos++;
        } catch { /* skip invalid episode IDs */ }
      }
      await db.query('UPDATE playlists SET updated_at = NOW() WHERE id = $1', [id]);
      return c.json({ ok: true, added: added.length });
    } catch (err) {
      console.error('[playlists] Add episodes error:', err.message);
      return c.json({ error: 'Failed to add episodes' }, 500);
    }
  });

  app.delete('/:id/episodes/:episodeId', async (c) => {
    const playlistId = parseInt(c.req.param('id'), 10);
    const episodeId = parseInt(c.req.param('episodeId'), 10);
    const db = c.get('db');
    try {
      const pl = await db.query('SELECT id FROM playlists WHERE id = $1 AND user_id = $2', [playlistId, c.get('auth').userId]);
      if (pl.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      await db.query('DELETE FROM playlist_episodes WHERE playlist_id = $1 AND episode_id = $2', [playlistId, episodeId]);
      await db.query('UPDATE playlists SET updated_at = NOW() WHERE id = $1', [playlistId]);
      return c.json({ ok: true });
    } catch (err) {
      console.error('[playlists] Remove episode error:', err.message);
      return c.json({ error: 'Failed to remove episode' }, 500);
    }
  });

  app.put('/:id/reorder', async (c) => {
    const playlistId = parseInt(c.req.param('id'), 10);
    const { episode_ids } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(episode_ids)) return c.json({ error: 'episode_ids array required' }, 400);
    const db = c.get('db');
    try {
      const pl = await db.query('SELECT id, is_smart FROM playlists WHERE id = $1 AND user_id = $2', [playlistId, c.get('auth').userId]);
      if (pl.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      if (pl.rows[0].is_smart) return c.json({ error: 'Cannot reorder smart playlists' }, 400);

      await db.transaction(async (client) => {
        for (let i = 0; i < episode_ids.length; i++) {
          await client.query(
            'UPDATE playlist_episodes SET position = $1 WHERE playlist_id = $2 AND episode_id = $3',
            [i, playlistId, episode_ids[i]],
          );
        }
        await client.query('UPDATE playlists SET updated_at = NOW() WHERE id = $1', [playlistId]);
      });
      return c.json({ ok: true });
    } catch (err) {
      console.error('[playlists] Reorder error:', err.message);
      return c.json({ error: 'Failed to reorder playlist' }, 500);
    }
  });

  app.post('/:id/queue', async (c) => {
    const playlistId = parseInt(c.req.param('id'), 10);
    const { mode } = await c.req.json().catch(() => ({}));
    if (!['next', 'last'].includes(mode)) return c.json({ error: 'mode must be "next" or "last"' }, 400);
    const db = c.get('db');
    const userId = c.get('auth').userId;
    try {
      const pl = await db.query('SELECT * FROM playlists WHERE id = $1 AND user_id = $2', [playlistId, userId]);
      if (pl.rows.length === 0) return c.json({ error: 'Playlist not found' }, 404);
      const playlist = pl.rows[0];
      const orderClause = getSortClause(playlist.sort_order, playlist.is_smart);
      const completedFilter = playlist.auto_remove_completed ? 'AND COALESCE(lp.completed, false) = false' : '';

      let episodes;
      if (playlist.is_smart && playlist.rules) {
        const { where, params } = buildSmartWhere(playlist.rules, userId);
        episodes = await db.query(`
          SELECT e.id AS episode_id
          FROM episodes e
          LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $1
          WHERE ${where} ${completedFilter}
          ORDER BY ${orderClause}
        `, params);
      } else {
        episodes = await db.query(`
          SELECT pe.episode_id
          FROM playlist_episodes pe
          JOIN episodes e ON e.id = pe.episode_id
          LEFT JOIN listen_progress lp ON lp.episode_id = e.id AND lp.user_id = $2
          WHERE pe.playlist_id = $1 ${completedFilter}
          ORDER BY ${orderClause}
        `, [playlistId, userId]);
      }

      if (episodes.rows.length === 0) return c.json({ ok: true, added: 0 });
      const episodeIds = episodes.rows.map((r) => r.episode_id);

      await db.transaction(async (client) => {
        if (mode === 'last') {
          const maxPos = await client.query('SELECT COALESCE(MAX(position), -1) AS max_pos FROM queue WHERE user_id = $1', [userId]);
          let pos = maxPos.rows[0].max_pos + 1;
          for (const epId of episodeIds) {
            await client.query(
              `INSERT INTO queue (user_id, episode_id, position) VALUES ($1, $2, $3) ON CONFLICT (user_id, episode_id) DO NOTHING`,
              [userId, epId, pos],
            );
            pos++;
          }
        } else {
          await client.query('UPDATE queue SET position = position + $2 WHERE user_id = $1 AND position > 0', [userId, episodeIds.length]);
          for (let i = 0; i < episodeIds.length; i++) {
            await client.query(
              `INSERT INTO queue (user_id, episode_id, position) VALUES ($1, $2, $3) ON CONFLICT (user_id, episode_id) DO UPDATE SET position = $3`,
              [userId, episodeIds[i], i + 1],
            );
          }
        }
      });
      return c.json({ ok: true, added: episodeIds.length });
    } catch (err) {
      console.error('[playlists] Queue inject error:', err.message);
      return c.json({ error: 'Failed to add to queue' }, 500);
    }
  });

  return app;
}
