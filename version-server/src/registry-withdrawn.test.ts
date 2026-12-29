// Versions that overrides.json names and GitHub has no release of: withdrawn, or not published yet.
import { before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { log } from './log.js';
import { lookup, refresh, type GithubRelease } from './registry.js';

const A = 'GHSA-4356-876g-rfmh';
const B = 'GHSA-47pm-883h-885r';
const link = (v: string) => `https://example.org/${v}`;
const load = (published: string[], severities: Record<string, object>, minimumSupported?: string) => refresh({
  releases: async (): Promise<GithubRelease[]> => published.map((v) => ({
    tag_name: v, name: v, html_url: link(v), published_at: '2026-01-01T00:00:00Z', draft: false, prerelease: false,
  })),
  overridesText: () => JSON.stringify({ minimumSupported, severities }),
});
const told = (v: string) => {
  const { latest, updateAvailable, severity, url, advisory } = lookup(v);
  return { latest, updateAvailable, severity, url, advisory };
};
const NOTHING = { updateAvailable: false, severity: 'none', url: null, advisory: null };

before(() => {
  mock.method(globalThis, 'fetch', async () => { throw new Error('no network in tests'); });
  for (const level of ['info', 'warn', 'error'] as const) mock.method(log, level, () => {});
});

test('a version without a release is not offered, whatever its flag', async () => {
  for (const flag of [{ severity: 'normal' }, { severity: 'security', advisory: A }]) {
    await load(['1.1.0', '1.2.0'], { '1.2.1': flag });
    assert.deepEqual(told('1.2.0'), { latest: '1.2.0', ...NOTHING }, flag.severity);
    assert.deepEqual(told('1.1.0'), { latest: '1.2.0', updateAvailable: true, severity: 'normal', url: link('1.2.0'), advisory: null }, flag.severity);
  }
});

test('a published security release is announced also when a newer one is not published', async () => {
  await load(['1.1.0', '1.2.0'], { '1.2.0': { severity: 'security', advisory: A }, '1.2.1': { severity: 'security', advisory: B } });
  assert.deepEqual(told('1.1.0'), { latest: '1.2.0', updateAvailable: true, severity: 'security', url: link('1.2.0'), advisory: A });
});

test('the fix of a withdrawn security release is announced with the release above it', async () => {
  await load(['1.2.0', '1.2.2'], { '1.2.1': { severity: 'security', advisory: A } });
  const expected = { latest: '1.2.2', updateAvailable: true, severity: 'security', url: link('1.2.2'), advisory: A };
  assert.deepEqual(told('1.2.0'), expected);
  // Also when an older release is flagged: that one lacks the fix.
  await load(['1.1.0', '1.2.0', '1.2.2'], { '1.2.0': { severity: 'security', advisory: A }, '1.2.1': { severity: 'security', advisory: A } });
  assert.deepEqual(told('1.1.0'), expected);
});

test('whoever runs a withdrawn version is told what the file says of it, with a release to go to', async () => {
  await load(['1.2.0'], { '1.1.5': { severity: 'deprecated' }, '1.2.1': { severity: 'deprecated' } });
  for (const v of ['1.1.5', '1.2.1']) assert.deepEqual(told(v), { latest: '1.2.0', updateAvailable: true, severity: 'deprecated', url: link('1.2.0'), advisory: null }, v);
  await load(['1.2.0'], { '1.3.0': { severity: 'normal' } }, '1.1.0');
  assert.deepEqual(told('1.0.0'), { latest: '1.2.0', updateAvailable: true, severity: 'deprecated', url: link('1.2.0'), advisory: null });
});
