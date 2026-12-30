// Needs a real Postgres, like public-version-panel.test.ts (skipped unless
// ROLLUP_TEST_PG=1, PG_PORT pointing at a throwaway Postgres): runs the Grafana
// panels' own SQL against made-up rows. Run this file on its own when
// ROLLUP_TEST_PG=1: the Postgres-backed test files share one database.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

process.env.POSTGRES_TELEMETRY_PASSWORD ??= 'test';

const { pool, migrate } = await import('./db.js');

const withPg = process.env.ROLLUP_TEST_PG === '1';
const skip = !withPg && 'set ROLLUP_TEST_PG=1 and point PG_PORT at a throwaway Postgres';

interface Panel { title: string; targets?: { rawSql?: string }[] }
function panelSql(dashboard: string, title: string): string {
  const file = new URL(`../../grafana/dashboards/${dashboard}.json`, import.meta.url);
  const panel = (JSON.parse(readFileSync(file, 'utf8')) as { panels: Panel[] }).panels.find((p) => p.title === title);
  assert.ok(panel?.targets?.[0]?.rawSql, `${dashboard} has no panel "${title}"`);
  return panel.targets[0].rawSql;
}

after(async () => {
  if (withPg) await pool.end();
});

test('with Postgres: an error seen in beta does not count as new again in later betas or stable, and latest version picks stable over beta', { skip }, async () => {
  await migrate();
  await pool.query('TRUNCATE error_counts');

  const insertError = (version: string, fingerprint: string, name: string, message: string | null) => pool.query(
    `INSERT INTO error_counts (instance_id, day, fingerprint, version, name, frames, count_bucket, days, message)
     VALUES ($1, current_date, $2, $3, $4, '[{"path":"/_next/static/chunks/a.js","line":1,"col":1,"debug_id":null}]'::jsonb, '1', 1, $5)`,
    [crypto.randomUUID(), fingerprint, version, name, message],
  );

  // Same error across beta.1, beta.2, beta.10, stable and +desktop; plus an unreadable legacy version.
  await insertError('1.2.3-beta.1', '0000000000000001', 'TypeError', 'serverFail');
  await insertError('1.2.3-beta.2', '0000000000000002', 'TypeError', 'serverFail');
  await insertError('1.2.3-beta.10', '0000000000000003', 'TypeError', 'serverFail');
  await insertError('1.2.3', '0000000000000004', 'TypeError', 'serverFail');
  await insertError('1.2.3+desktop', '0000000000000005', 'TypeError', 'serverFail');
  await insertError('legacy-build', '0000000000000006', 'RangeError', 'http:500');

  const newErrors = (await pool.query<{ version: string; new_errors: string | number }>(
    panelSql('telemetry-errors', 'New errors per version'),
  )).rows;
  const byVersion = new Map(newErrors.map((r) => [r.version, Number(r.new_errors)]));
  assert.equal(byVersion.get('1.2.3-beta.1'), 1, 'first beta should get the new error');
  assert.equal(byVersion.get('1.2.3-beta.2'), 0, 'later beta should not recount the error as new');
  assert.equal(byVersion.get('1.2.3-beta.10'), 0, 'beta.10 should not recount the error as new');
  assert.equal(byVersion.get('1.2.3'), 0, 'stable should not recount an error already seen in beta');
  assert.equal(byVersion.get('1.2.3+desktop'), 0, 'desktop build should not recount the error as new');
  assert.deepEqual(newErrors.map((r) => r.version), [
    '1.2.3', '1.2.3+desktop', '1.2.3-beta.10', '1.2.3-beta.2', '1.2.3-beta.1', 'legacy-build',
  ]);

  // Latest-version panels pick 1.2.3 deterministically, never a beta.
  const latest = (await pool.query<{ version: string }>(
    panelSql('telemetry-errors', 'Latest version with error counts'),
  )).rows[0]?.version;
  assert.equal(latest, '1.2.3');

  const top = (await pool.query<{ fingerprint: string }>(
    panelSql('telemetry-errors', 'Top errors in the latest version (last 7 days)'),
  )).rows;
  assert.deepEqual(top.map((r) => r.fingerprint), ['0000000000000004']);

  // With only betas present, numeric beta ordering picks beta.10 over beta.2.
  await pool.query("DELETE FROM error_counts WHERE version IN ('1.2.3', '1.2.3+desktop')");
  const latestBeta = (await pool.query<{ version: string }>(
    panelSql('telemetry-errors', 'Latest version with error counts'),
  )).rows[0]?.version;
  assert.equal(latestBeta, '1.2.3-beta.10');
  const topBeta = (await pool.query<{ fingerprint: string }>(
    panelSql('telemetry-errors', 'Top errors in the latest version (last 7 days)'),
  )).rows;
  assert.deepEqual(topBeta.map((r) => r.fingerprint), ['0000000000000003']);
});

test('with Postgres: 7-day and 30-day adoption and error panels cover exactly 7 and 30 calendar days', { skip }, async () => {
  await migrate();
  await pool.query('TRUNCATE heartbeats, instance_meta, instance_arrivals, error_counts');

  const insertHeartbeat = async (dayExpr: string, opts: { version: string; platform: string; os: string; accounts: string; calendar: boolean }) => {
    const id = crypto.randomUUID();
    const payload = {
      schema: '1', instance_id: id, ts: '2026-11-01T00:00:00.000Z', version: opts.version, build: 'release',
      platform: opts.platform, node_version: '24.1.0', os_family: opts.os, stalwart_version: '0.16.27',
      features: { calendar: opts.calendar, contacts: false, files: false, extensions: false, oauth_enabled: false, smime_enabled: false },
      counts: { accounts: opts.accounts, accounts_active_7d: '1', extensions_installed: 0, themes_installed: 0 },
      uptime_days: 1,
    };
    await pool.query(`INSERT INTO heartbeats (instance_id, day, payload) VALUES ($1, ${dayExpr}, $2::jsonb)`, [id, JSON.stringify(payload)]);
    await pool.query(`INSERT INTO instance_meta (instance_id, first_seen, last_seen, days_seen) VALUES ($1, ${dayExpr}, ${dayExpr}, 1)`, [id]);
    await pool.query(`INSERT INTO instance_arrivals (instance_id, first_day) VALUES ($1, current_date - 40)`, [id]);
  };

  // Public dashboard panels use (now() - interval '1 hour')::date as their inclusive end date.
  const pubEnd = "(now() - interval '1 hour')::date";
  await insertHeartbeat(`${pubEnd} - 30`, { version: '1.18.0', platform: 'k8s', os: 'windows', accounts: '201+', calendar: false });
  await insertHeartbeat(`${pubEnd} - 29`, { version: '1.19.0', platform: 'unknown', os: 'darwin', accounts: '51-200', calendar: false });
  await insertHeartbeat(`${pubEnd} - 7`, { version: '1.20.0', platform: 'docker', os: 'linux', accounts: '11-50', calendar: false });
  await insertHeartbeat(`${pubEnd} - 7`, { version: '1.20.0', platform: 'docker', os: 'linux', accounts: '11-50', calendar: false });
  await insertHeartbeat(`${pubEnd} - 6`, { version: '1.21.0', platform: 'bare', os: 'linux', accounts: '2-5', calendar: true });
  await insertHeartbeat(`${pubEnd} - 6`, { version: '1.21.0', platform: 'bare', os: 'linux', accounts: '2-5', calendar: true });

  const pub30 = Number((await pool.query<{ value: string }>(panelSql('public-adoption', 'Active instances (last 30 days)'))).rows[0].value);
  assert.equal(pub30, 5, 'public 30-day active count included day -30');

  const pubMix = (await pool.query<Record<string, string>>(panelSql('public-adoption', 'Platform mix (last 7 days)'))).rows[0];
  assert.equal(Number(pubMix.docker), 0, 'public 7-day platform mix included day -7');
  assert.equal(Number(pubMix.bare), 2);

  const pubVersions = (await pool.query<{ version: string }>(panelSql('public-adoption', 'Version distribution (latest snapshot per instance, last 7 days)'))).rows.map((r) => r.version);
  assert.deepEqual(pubVersions, ['1.21.0'], 'public 7-day version distribution included day -7');

  // Self-hosted dashboard panels use current_date as their inclusive end date.
  await pool.query('TRUNCATE heartbeats, instance_meta, instance_arrivals');
  await insertHeartbeat('current_date - 30', { version: '1.18.0', platform: 'k8s', os: 'windows', accounts: '201+', calendar: false });
  await insertHeartbeat('current_date - 29', { version: '1.19.0', platform: 'unknown', os: 'darwin', accounts: '51-200', calendar: false });
  await insertHeartbeat('current_date - 7', { version: '1.20.0', platform: 'docker', os: 'darwin', accounts: '11-50', calendar: false });
  await insertHeartbeat('current_date - 6', { version: '1.21.0', platform: 'bare', os: 'linux', accounts: '2-5', calendar: true });

  assert.equal(Number((await pool.query<{ value: string }>(panelSql('self-hosted-adoption', 'Active instances (last 7d)'))).rows[0].value), 1, 'self-hosted 7d active included day -7');
  assert.equal(Number((await pool.query<{ value: string }>(panelSql('self-hosted-adoption', 'Active instances (last 30d)'))).rows[0].value), 3, 'self-hosted 30d active included day -30');
  assert.equal(Number((await pool.query<{ value: string }>(panelSql('self-hosted-adoption', 'New instances (last 7d)'))).rows[0].value), 1, 'self-hosted 7d new included day -7');

  const shPlatform = (await pool.query<Record<string, string>>(panelSql('self-hosted-adoption', 'Platform mix (last 7d)'))).rows[0];
  assert.equal(Number(shPlatform.docker), 0, 'self-hosted 7d platform mix included day -7');
  assert.equal(Number(shPlatform.bare), 1);

  const shOs = (await pool.query<Record<string, string>>(panelSql('self-hosted-adoption', 'OS family (last 7d)'))).rows[0];
  assert.equal(Number(shOs.darwin), 0, 'self-hosted 7d OS family included day -7');
  assert.equal(Number(shOs.linux), 1);

  const shBuckets = new Map((await pool.query<{ bucket: string; instances: string }>(panelSql('self-hosted-adoption', 'Account-count buckets (last 7d)'))).rows.map((r) => [r.bucket, Number(r.instances)]));
  assert.equal(shBuckets.get('11-50'), 0, 'self-hosted 7d account buckets included day -7');
  assert.equal(shBuckets.get('2-5'), 1);

  const shVersions = (await pool.query<{ version: string }>(panelSql('self-hosted-adoption', 'Version distribution (latest snapshot per instance, last 7d)'))).rows.map((r) => r.version);
  assert.deepEqual(shVersions, ['1.21.0'], 'self-hosted 7d version distribution included day -7');

  const shFeatures = new Map((await pool.query<{ feature: string; pct: number }>(panelSql('self-hosted-adoption', 'Feature adoption (% of active instances, last 7d)'))).rows.map((r) => [r.feature, Number(r.pct)]));
  assert.equal(shFeatures.get('calendar'), 1, 'self-hosted 7d feature adoption included day -7');

  // Telemetry error panels.
  const insertErr = (dayExpr: string, fp: string) => pool.query(
    `INSERT INTO error_counts (instance_id, day, fingerprint, version, name, frames, count_bucket, days, message)
     VALUES ($1, ${dayExpr}, $2, '1.21.0', 'TypeError', '[]'::jsonb, '1', 1, 'serverFail')`,
    [crypto.randomUUID(), fp],
  );
  await insertErr('current_date - 30', '0000000000000030');
  await insertErr('current_date - 29', '0000000000000029');
  await insertErr('current_date - 7', '0000000000000007');
  await insertErr('current_date - 6', '0000000000000006');

  assert.equal(Number((await pool.query<{ value: string }>(panelSql('telemetry-errors', 'Instances sending error counts (last 7d)'))).rows[0].value), 1, 'errors 7d senders included day -7');
  const top7 = (await pool.query<{ fingerprint: string }>(panelSql('telemetry-errors', 'Top errors in the latest version (last 7 days)'))).rows.map((r) => r.fingerprint);
  assert.deepEqual(top7, ['0000000000000006'], 'errors 7d top list included day -7');
  const err30 = (await pool.query<{ fingerprint: string }>(panelSql('telemetry-errors', 'Instances per error (last 30 days)'))).rows.map((r) => r.fingerprint).sort();
  assert.deepEqual(err30, ['0000000000000006', '0000000000000007', '0000000000000029'], 'errors 30d list included day -30');
});
