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
