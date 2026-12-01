import { fetchFeed, parseFeedXml } from './feed-utils.mjs';
import { upsertPodcastFromFeed } from './routes/podcasts.mjs';

const DEFAULT_BATCH_SIZE = 8;

/**
 * Batched RSS poller for Cloudflare Workers Cron Triggers (`scheduled()`).
 * Polls at most `batchSize` stale feeds per invocation to stay comfortably
 * within Workers subrequest & CPU budgets while keeping Supabase Free active.
 */
export async function pollFeeds(db, { batchSize = DEFAULT_BATCH_SIZE, fetchFeedFn = fetchFeed, rand = Math.random } = {}) {
  const result = await db.query(`
    SELECT id, feed_url, error_count FROM podcasts
    WHERE last_fetched IS NULL OR last_fetched < NOW() - INTERVAL '25 minutes'
    ORDER BY last_fetched ASC NULLS FIRST
    LIMIT $1
  `, [batchSize]);

  const feeds = result.rows;
  if (feeds.length === 0) return { checked: 0, updated: 0, failed: 0 };

  let updated = 0;
  let failed = 0;

  for (const feed of feeds) {
    if (feed.error_count >= 5 && rand() > 0.1) continue;

    try {
      const { xml, finalUrl, redirected } = await fetchFeedFn(feed.feed_url);
      const parsed = parseFeedXml(xml);
      const canonicalUrl = parsed.itunesNewFeedUrl || (redirected ? finalUrl : feed.feed_url);
      await upsertPodcastFromFeed(db, canonicalUrl, parsed);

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

  return { checked: feeds.length, updated, failed };
}
