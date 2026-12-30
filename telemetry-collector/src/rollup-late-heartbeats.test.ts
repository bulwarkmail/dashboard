// Needs a real Postgres: the question is what the rollup's own SQL does with days that already have
// a row, and a mocked pool can't answer that. Skipped unless ROLLUP_TEST_PG=1. To run it:
//
//   docker run -d --rm --name rollup-test-pg -e POSTGRES_PASSWORD=test -e POSTGRES_USER=telemetry \
//     -e POSTGRES_DB=telemetry -p 127.0.0.1:<port>:5432 postgres:16-alpine
//   ROLLUP_TEST_PG=1 PG_PORT=<port> POSTGRES_TELEMETRY_PASSWORD=test node --import tsx --test src/rollup-late-heartbeats.test.ts
//   docker rm -f -v rollup-test-pg
//
// Run it with TZ=UTC and with TZ=Europe/Berlin: the driver reads a `date` column back as a
// JavaScript Date at local midnight.
//
// daily_rollups is the only table kept past the retention window, so each day's row has to hold
// every instance that reported on that day, also the ones that reported after the job first ran.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const enabled = process.env.ROLLUP_TEST_PG === '1';
process.env.POSTGRES_TELEMETRY_PASSWORD ??= 'test';

const { pool, migrate } = await import('./db.js');
const { env } = await import('./env.js');
const { log } = await import('./log.js');
const { promoteInstance, storeHeartbeat } = await import('./heartbeat.js');
const { promotePending } = await import('./pending.js');
const { runRollup } = await import('./rollup.js');
const { validate } = await import('./validate.js');

const utcDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

async function heartbeats(day: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const payload = {
      schema: '1', instance_id: crypto.randomUUID(), ts: `${day}T00:00:00.000Z`, version: '1.21.1', build: 'release', platform: 'docker',
      node_version: '24.1.0', os_family: 'linux', stalwart_version: '0.16.27',
      features: { calendar: true, contacts: true, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
      counts: { accounts: '2-5', accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
      uptime_days: 3,
    };
    await pool.query('INSERT INTO heartbeats (instance_id, day, payload) VALUES ($1, $2, $3::jsonb)', [payload.instance_id, day, JSON.stringify(payload)]);
  }
}

async function rolledUp(day: string): Promise<number | null> {
  const { rows } = await pool.query<{ active_instances: number }>('SELECT active_instances FROM daily_rollups WHERE day = $1', [day]);
  return rows[0]?.active_instances ?? null;
}

before(async () => {
  if (!enabled) return;
  await migrate();
  await pool.query('TRUNCATE heartbeats, daily_rollups, instance_meta, expired_instances');
});

after(async () => {
  await pool.end();
});

test('a day that is still going on gets no final row, and a finished day counts everyone who reported on it', { skip: !enabled && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres' }, async () => {
  const today = utcDay();
  const yesterday = utcDay(-1);
  const lastWeek = utcDay(-7);
  await heartbeats(lastWeek, 2);
  await heartbeats(yesterday, 3);
  await heartbeats(today, 3);
  await runRollup();
  assert.equal(await rolledUp(lastWeek), 2);
  assert.equal(await rolledUp(yesterday), 3);

  // More instances report: two for today, and one whose heartbeat for yesterday came in late
  // (its clock, or a queue on the way).
  await heartbeats(today, 2);
  await heartbeats(yesterday, 1);
  await runRollup();
  assert.equal(await rolledUp(yesterday), 4, 'yesterday keeps the count from the first run');
  const todayRow = await rolledUp(today);
  assert.ok(todayRow === null || todayRow === 5, `today is rolled up as ${todayRow} while 5 instances reported`);

  // The next day's run (simulated by moving every row one day back) settles what was "today".
  await pool.query("UPDATE heartbeats SET day = day - 1, payload = jsonb_set(payload, '{ts}', to_jsonb(to_char(day - 1, 'YYYY-MM-DD') || 'T00:00:00.000Z'))");
  await pool.query('DELETE FROM daily_rollups WHERE day = $1', [today]);
  await pool.query('UPDATE daily_rollups SET day = day - 1');
  await runRollup();
  assert.equal(await rolledUp(yesterday), 5, 'the day that ended has every instance that reported on it');
  // An old day is not recomputed again and again: its row is as it was.
  assert.equal(await rolledUp(utcDay(-8)), 2);
});

test('a day in the future gets no row', { skip: !enabled && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres' }, async () => {
  // Rows an older collector stored under a day the caller named.
  await heartbeats(utcDay(1), 2);
  await heartbeats('2099-01-01', 1);
  await runRollup();
  assert.equal(await rolledUp(utcDay(1)), null);
  assert.equal(await rolledUp('2099-01-01'), null);
  assert.equal(await rolledUp(utcDay()), null);
});

test('deferred heartbeats promoted days later still update that day\'s permanent rollup', { skip: !enabled && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres' }, async (t) => {
  await pool.query('TRUNCATE heartbeats, daily_rollups, instance_meta, expired_instances, pending_heartbeats, new_instance_counts, instance_arrivals');
  const savedMax = env.maxNewInstancesPerDay;
  env.maxNewInstancesPerDay = 1;
  t.after(() => { env.maxNewInstancesPerDay = savedMax; });
  t.mock.method(log, 'warn', () => {});
  t.mock.method(log, 'info', () => {});

  const DAY = 86_400_000;
  const monday = utcDay(-10);
  const at = (offsetDays: number) => Date.parse(`${monday}T12:00:00Z`) + offsetDays * DAY;
  const send = (offsetDays: number) => storeHeartbeat(validate({
    schema: '1', instance_id: crypto.randomUUID(), ts: new Date(at(offsetDays)).toISOString(),
    version: '1.21.1', build: 'release', platform: 'docker',
    node_version: '24.1.0', os_family: 'linux', stalwart_version: '0.16.27',
    features: { calendar: true, contacts: true, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
    counts: { accounts: '2-5', accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
    uptime_days: 3,
  }, at(offsetDays))!, at(offsetDays));

  // Monday: 1 stored immediately, 2 deferred past the daily limit of 1.
  assert.equal(await send(0), 'stored');
  assert.equal(await send(0), 'deferred');
  assert.equal(await send(0), 'deferred');
  // Tuesday: Monday is rolled up with 1 instance.
  await runRollup(at(1));
  assert.equal(await rolledUp(monday), 1);

  // Wednesday: promotion budget admits the first waiting row; rollup updates Monday to 2.
  assert.equal(await promotePending(at(2)), 1);
  await runRollup(at(2));
  assert.equal(await rolledUp(monday), 2);

  // Thursday (3 days after Monday, outside the 2-day window): budget admits the second waiting row.
  assert.equal(await promotePending(at(3)), 1);
  // A heartbeat for Thursday itself stays out of daily_rollups while Thursday is still going on.
  assert.equal(await send(3), 'stored');
  await runRollup(at(3));
  assert.equal(await rolledUp(monday), 3, 'Monday\'s rollup missed the row promoted on Thursday');
  assert.equal(await rolledUp(new Date(at(3)).toISOString().slice(0, 10)), null, 'today was rolled up before it finished');
  const dirty = (await pool.query<{ dirty: number }>('SELECT dirty FROM daily_rollups WHERE day = $1', [monday])).rows[0]?.dirty;
  assert.equal(dirty, 0, 'Monday stayed dirty after recomputation');
});

test('pending heartbeats past the retention window do not overwrite an already-counted day', { skip: !enabled && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres' }, async (t) => {
  await pool.query('TRUNCATE heartbeats, daily_rollups, instance_meta, expired_instances, pending_heartbeats, new_instance_counts, instance_arrivals');
  const savedRetention = env.retentionDays;
  const savedMax = env.maxNewInstancesPerDay;
  env.retentionDays = 5;
  env.maxNewInstancesPerDay = 5;
  t.after(() => {
    env.retentionDays = savedRetention;
    env.maxNewInstancesPerDay = savedMax;
  });
  t.mock.method(log, 'warn', () => {});
  t.mock.method(log, 'info', () => {});

  const DAY = 86_400_000;
  const day0 = '2026-11-01';
  const at = (offsetDays: number) => Date.parse(`${day0}T12:00:00Z`) + offsetDays * DAY;
  const send = () => storeHeartbeat(validate({
    schema: '1', instance_id: crypto.randomUUID(), ts: new Date(at(0)).toISOString(),
    version: '1.21.1', build: 'release', platform: 'docker',
    node_version: '24.1.0', os_family: 'linux', stalwart_version: '0.16.27',
    features: { calendar: true, contacts: true, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
    counts: { accounts: '2-5', accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
    uptime_days: 3,
  }, at(0))!, at(0));

  for (let i = 0; i < 5; i++) assert.equal(await send(), 'stored');
  assert.equal(await send(), 'deferred');

  await runRollup(at(1));
  assert.equal(await rolledUp(day0), 5);

  // Six days later (past retentionDays=5), day0's raw heartbeats are pruned.
  await runRollup(at(6));
  const rawAfter = Number((await pool.query('SELECT count(*) FROM heartbeats WHERE day = $1', [day0])).rows[0].count);
  assert.equal(rawAfter, 0);

  // Even if a stale pending row for day0 is still present (e.g. before rollup
  // purged pending_heartbeats after downtime), promoting it must not re-insert
  // raw heartbeats or dirty and overwrite day0's historical total.
  const staleId = crypto.randomUUID();
  const staleHb = {
    schema: '1', instance_id: staleId, ts: `${day0}T00:00:00.000Z`, version: '1.21.1',
    build: 'release', platform: 'docker', node_version: '24.1.0', os_family: 'linux',
    stalwart_version: '0.16.27',
    features: { calendar: true, contacts: false, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
    counts: { accounts: '2-5', accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
    uptime_days: 1,
  };
  await pool.query(
    'INSERT INTO pending_heartbeats (instance_id, day, heartbeat) VALUES ($1, $2, $3::jsonb)',
    [staleId, day0, JSON.stringify(staleHb)],
  );

  const promoted = await promotePending(at(6));
  await runRollup(at(7));
  assert.equal(await rolledUp(day0), 5, 'expired pending row overwrote day0 historical rollup');
  assert.equal(promoted, 0);
  const leftover = Number((await pool.query('SELECT count(*) FROM pending_heartbeats WHERE day = $1', [day0])).rows[0].count);
  assert.equal(leftover, 0, 'expired pending row was not cleaned up');
});

test('a deferred heartbeat promoted during a day\'s first rollup is still counted', { skip: !enabled && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres' }, async (t) => {
  await pool.query('TRUNCATE heartbeats, daily_rollups, instance_meta, expired_instances, pending_heartbeats, new_instance_counts, instance_arrivals');
  t.mock.method(log, 'info', () => {});

  const day = '2026-11-05';
  const id1 = crypto.randomUUID();
  const id2 = crypto.randomUUID();
  const make = (id: string) => ({
    schema: '1', instance_id: id, ts: `${day}T00:00:00.000Z`, version: '1.21.1',
    build: 'release', platform: 'docker', node_version: '24.1.0', os_family: 'linux',
    stalwart_version: '0.16.27',
    features: { calendar: true, contacts: false, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
    counts: { accounts: '2-5', accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
    uptime_days: 3,
  });
  await pool.query('INSERT INTO heartbeats (instance_id, day, payload) VALUES ($1, $2, $3::jsonb)', [id1, day, JSON.stringify(make(id1))]);
  await pool.query('INSERT INTO pending_heartbeats (instance_id, day, heartbeat) VALUES ($1, $2, $3::jsonb)', [id2, day, JSON.stringify(make(id2))]);

  // Simulate promotePending promoting id2 for `day` right after rollupDay's
  // SELECT snapshot and before its INSERT commits the first daily_rollups row.
  const runAt = Date.parse('2026-11-10T12:00:00Z');
  const origQuery = pool.query.bind(pool);
  let injected = false;
  pool.query = (async (sql: unknown, params?: unknown) => {
    if (!injected && typeof sql === 'string' && sql.includes('INSERT INTO daily_rollups')) {
      injected = true;
      await promoteInstance(id2, runAt);
    }
    return origQuery(sql as never, params as never);
  }) as typeof pool.query;
  t.after(() => { pool.query = origQuery; });

  await runRollup(runAt);
  pool.query = origQuery;

  // Next day's rollup must still see day as dirty and pick up id2.
  await runRollup(Date.parse('2026-11-11T12:00:00Z'));
  assert.equal(await rolledUp(day), 2, 'heartbeat promoted during first rollup was missed permanently');
  const dirty = (await pool.query<{ dirty: number }>('SELECT dirty FROM daily_rollups WHERE day = $1', [day])).rows[0]?.dirty;
  assert.equal(dirty, 0);
});
