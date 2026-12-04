import { fetchFeed, parseFeedXml, contentHash } from './feed-utils.mjs';
import { upsertPodcastFromFeed } from './routes/podcasts.mjs';
import { ensureFeedCacheColumns } from './db.mjs';

const DEFAULT_BATCH_SIZE = 8;

/**
 * Batched RSS poller for Cloudflare Workers Cron Triggers (`scheduled()`).
 * Polls at most `batchSize` stale feeds per invocation to stay comfortably
 * within Workers subrequest & CPU budgets while keeping Supabase Free active.
 *
 * Query budget (HIVE-1959, Hyperdrive daily cap): per feed, a 304 or an
 * unchanged body costs ONE query; a changed body costs 1 + ceil(items/500)
 * (+1 if the feed URL moved). poller.test.mjs pins this.
 */
export async function pollFeeds(db, { batchSize = DEFAULT_BATCH_SIZE, fetchFeedFn = fetchFeed, rand = Math.random } = {}) {
  await ensureFeedCacheColumns(db);

  const result = await db.query(`
    SELECT id, feed_url, error_count, last_build_date, http_etag, http_last_modified, content_hash FROM podcasts
    WHERE last_fetched IS NULL OR last_fetched < NOW() - INTERVAL '25 minutes'
    ORDER BY last_fetched ASC NULLS FIRST
    LIMIT $1
  `, [batchSize]);

  const feeds = result.rows;
  if (feeds.length === 0) return { checked: 0, updated: 0, unchanged: 0, failed: 0 };

  let updated = 0;
  let unchanged = 0;
  let failed = 0;

  for (const feed of feeds) {
    if (feed.error_count >= 5 && rand() > 0.1) continue;

    try {
      const res = await fetchFeedFn(feed.feed_url, undefined, undefined, {
        etag: feed.http_etag,
        lastModified: feed.http_last_modified,
      });

      if (res.notModified) {
        await db.query('UPDATE podcasts SET last_fetched = NOW(), error_count = 0 WHERE id = $1', [feed.id]);
        unchanged++;
        continue;
      }

      const hash = contentHash(res.xml);
      const parsed = parseFeedXml(res.xml);
      const buildDate = parsed.lastBuildDate ? new Date(parsed.lastBuildDate) : null;
      const sameBuild = buildDate && !isNaN(buildDate) && feed.last_build_date
        && new Date(feed.last_build_date).getTime() === buildDate.getTime();
      const canonicalUrl = parsed.itunesNewFeedUrl || (res.redirected ? res.finalUrl : feed.feed_url);

      if ((hash === feed.content_hash || sameBuild) && canonicalUrl === feed.feed_url) {
        await db.query(
          `UPDATE podcasts SET last_fetched = NOW(), error_count = 0,
             http_etag = $2, http_last_modified = $3, content_hash = $4 WHERE id = $1`,
          [feed.id, res.etag || null, res.lastModified || null, hash],
        );
        unchanged++;
        continue;
      }

      await upsertPodcastFromFeed(db, canonicalUrl, parsed, { etag: res.etag, lastModified: res.lastModified, hash });

      if (canonicalUrl !== feed.feed_url) {
        await db.query('UPDATE podcasts SET feed_url = $1 WHERE id = $2', [canonicalUrl, feed.id]);
      }
      updated++;
    } catch (err) {
      failed++;
      console.error(`[poller] Failed to fetch ${feed.feed_url}:`, err.message);
      await db.query(
        'UPDATE podcasts SET error_count = error_count + 1, last_fetched = NOW() WHERE id = $1',
        [feed.id],
      );
    }
  }

  return { checked: feeds.length, updated, unchanged, failed };
}
