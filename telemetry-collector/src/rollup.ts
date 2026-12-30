import { pool } from './db.js';
import { env } from './env.js';
import { log } from './log.js';

// Daily job:
// 1. Compute aggregate counts for each finished UTC day in the heartbeats
//    table: the days without a row in daily_rollups, the days marked dirty
//    by a promoted deferred heartbeat, and the last two finished days again,
//    since heartbeats for yesterday still arrive today. The day still going
//    on gets no row; older rows stay as they are unless promoted rows land
//    under them.
// 2. Update instance_meta first/last/days_seen.
// 3. Delete heartbeats older than retentionDays, and instance_meta rows of
//    instances last seen before then. Past the window only daily_rollups
//    remain (no per-instance grain). Deferred heartbeats go after
//    PENDING_RETENTION_DAYS, an id's first day (instance_arrivals) with the
//    last of its rows.

/** How many finished days each run computes again. */
const RECOMPUTED_DAYS = 2;

/** How many days a deferred heartbeat waits in pending_heartbeats at most. */
const PENDING_RETENTION_DAYS = 7;

export async function runRollup(now = Date.now()): Promise<void> {
  const runId = (await pool.query(
    `INSERT INTO collector_runs (job) VALUES ('rollup') RETURNING id`,
  )).rows[0].id as number;

  let processed = 0;
  let firstError: string | null = null;
  try {
    const today = new Date(now).toISOString().slice(0, 10);
    const recomputeFrom = new Date(now - RECOMPUTED_DAYS * 86_400_000).toISOString().slice(0, 10);
    // The day as text: the driver would turn a date into a local-time Date.
    const days = await pool.query<{ day: string }>(
      `SELECT DISTINCT to_char(day, 'YYYY-MM-DD') AS day FROM heartbeats
       WHERE day < $1
         AND (day >= $2 OR day NOT IN (SELECT day FROM daily_rollups WHERE dirty = 0))
       ORDER BY day`,
      [today, recomputeFrom],
    );
    for (const row of days.rows) {
      try {
        await rollupDay(row.day);
        processed++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!firstError) firstError = `${row.day}: ${msg}`;
        log.warn('rollup.day_failed', { day: row.day, err: msg });
      }
    }

    await pool.query(`
      INSERT INTO instance_meta (instance_id, first_seen, last_seen, days_seen)
      SELECT instance_id, MIN(day), MAX(day), COUNT(DISTINCT day)
      FROM heartbeats
      WHERE COALESCE(payload->>'build', '') NOT LIKE 'desktop.%'
      GROUP BY instance_id
      ON CONFLICT (instance_id) DO UPDATE SET
        first_seen = LEAST(instance_meta.first_seen, EXCLUDED.first_seen),
        last_seen  = GREATEST(instance_meta.last_seen, EXCLUDED.last_seen),
        days_seen  = GREATEST(instance_meta.days_seen, EXCLUDED.days_seen)
    `);

    const cutoff = new Date(now - env.retentionDays * 86_400_000)
      .toISOString().slice(0, 10);
    const del = await pool.query(`DELETE FROM heartbeats WHERE day < $1`, [cutoff]);
    log.info('rollup.deleted_raw', { cutoff, rows: del.rowCount });
    // Error counts (schema 2) keep the same window.
    const delErrors = await pool.query(`DELETE FROM error_counts WHERE day < $1`, [cutoff]);
    await pool.query(`DELETE FROM error_forwards WHERE day < $1`, [cutoff]);
    await pool.query(`DELETE FROM error_instant_forwards WHERE day < $1`, [cutoff]);
    log.info('rollup.deleted_error_counts', { cutoff, rows: delErrors.rowCount });
    await pool.query(`DELETE FROM new_instance_counts WHERE day < $1`, [cutoff]);
    const pendingDays = Math.min(PENDING_RETENTION_DAYS, env.retentionDays);
    const pendingCutoff = new Date(now - pendingDays * 86_400_000).toISOString().slice(0, 10);
    await pool.query(`DELETE FROM pending_heartbeats WHERE day < $1`, [pendingCutoff]);
    await pool.query(`DELETE FROM error_forward_senders WHERE day < $1`, [cutoff]);
    // Instances not seen within the retention window lose their row too, so
    // no instance_id is kept past it. The same statement adds how many went to
    // expired_instances, so the "instances ever seen" total doesn't drop.
    const delMeta = await pool.query<{ deleted: number }>(
      `WITH gone AS (DELETE FROM instance_meta WHERE last_seen < $1 RETURNING 1),
            n AS (SELECT count(*)::int AS deleted FROM gone),
            counted AS (
              INSERT INTO expired_instances (day, count)
              SELECT current_date, deleted FROM n WHERE deleted > 0
              ON CONFLICT (day) DO UPDATE SET count = expired_instances.count + EXCLUDED.count
            )
       SELECT deleted FROM n`,
      [cutoff],
    );
    log.info('rollup.deleted_instance_meta', { cutoff, rows: delMeta.rows[0]?.deleted ?? 0 });
    // An id with nothing left loses its first day too.
    await pool.query(
      `DELETE FROM instance_arrivals a
        WHERE NOT EXISTS (SELECT 1 FROM heartbeats h WHERE h.instance_id = a.instance_id)
          AND NOT EXISTS (SELECT 1 FROM instance_meta m WHERE m.instance_id = a.instance_id)
          AND NOT EXISTS (SELECT 1 FROM error_counts e WHERE e.instance_id = a.instance_id)`,
    );
  } catch (e) {
    firstError = e instanceof Error ? e.message : String(e);
    log.error('rollup.aborted', { err: firstError });
  } finally {
    await pool.query(
      `UPDATE collector_runs SET finished_at = now(), rows_processed = $2, error = $3 WHERE id = $1`,
      [runId, processed, firstError],
    );
    log.info('rollup.done', { processed });
  }
}

async function rollupDay(day: string): Promise<void> {
  const r = await pool.query<{
    active_instances: number;
    by_platform: Record<string, number>;
    by_version: Record<string, number>;
    by_os_family: Record<string, number>;
    feature_adoption: Record<string, number>;
    account_buckets: Record<string, number>;
    dirty: number | null;
    raw_rows: number;
  }>(
    `WITH src AS (
       SELECT payload FROM heartbeats WHERE day = $1
     ),
     base AS (
       SELECT
         (payload->>'platform')           AS platform,
         (payload->>'version')            AS version,
         (payload->>'os_family')          AS os_family,
         (payload->'features')            AS features,
         (payload->'counts'->>'accounts') AS accounts_bucket,
         (COALESCE(payload->>'build', '') LIKE 'desktop.%') AS desktop
       FROM src
     ),
     -- A desktop app is one person, and in instance mode reports no features or
     -- accounts of its own. Only the platform mix counts it.
     server_base AS (SELECT * FROM base WHERE NOT desktop)
     SELECT
       (SELECT count(*) FROM server_base)::int AS active_instances,
       (SELECT jsonb_object_agg(platform, c) FROM (SELECT platform, count(*) AS c FROM base GROUP BY platform) x)         AS by_platform,
       (SELECT jsonb_object_agg(version,  c) FROM (SELECT version,  count(*) AS c FROM server_base GROUP BY version)  x)         AS by_version,
       (SELECT jsonb_object_agg(os_family,c) FROM (SELECT os_family,count(*) AS c FROM server_base GROUP BY os_family) x)        AS by_os_family,
       (SELECT jsonb_object_agg(k, c)
          FROM (
            SELECT k, count(*) FILTER (WHERE (features ->> k)::boolean) AS c
            FROM server_base, jsonb_object_keys(features) k
            GROUP BY k
          ) x)                                                                                                            AS feature_adoption,
       (SELECT jsonb_object_agg(accounts_bucket, c) FROM (SELECT accounts_bucket, count(*) AS c FROM server_base GROUP BY accounts_bucket) x) AS account_buckets,
       (SELECT dirty FROM daily_rollups WHERE day = $1) AS dirty,
       (SELECT count(*) FROM src)::int AS raw_rows`,
    [day],
  );
  const row = r.rows[0];
  await pool.query(
    `INSERT INTO daily_rollups (day, active_instances, by_platform, by_version, by_os_family, feature_adoption, account_buckets)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (day) DO UPDATE SET
       active_instances = EXCLUDED.active_instances,
       by_platform      = EXCLUDED.by_platform,
       by_version       = EXCLUDED.by_version,
       by_os_family     = EXCLUDED.by_os_family,
       feature_adoption = EXCLUDED.feature_adoption,
       account_buckets  = EXCLUDED.account_buckets,
       dirty            = CASE WHEN daily_rollups.dirty = $8 THEN 0 ELSE daily_rollups.dirty END,
       computed_at      = now()`,
    [
      day,
      row.active_instances ?? 0,
      row.by_platform ?? {},
      row.by_version ?? {},
      row.by_os_family ?? {},
      row.feature_adoption ?? {},
      row.account_buckets ?? {},
      row.dirty ?? 0,
    ],
  );
  // If a deferred heartbeat was promoted between our SELECT and INSERT before
  // a daily_rollups row existed for this day, its UPDATE touched 0 rows.
  await pool.query(
    `UPDATE daily_rollups SET dirty = dirty + 1
      WHERE day = $1 AND dirty = 0
        AND (SELECT count(*) FROM heartbeats WHERE day = $1) > $2`,
    [day, row.raw_rows ?? 0],
  );
}
