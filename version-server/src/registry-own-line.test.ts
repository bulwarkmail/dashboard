// A fix that went into two lines: whoever has it in the older line isn't told to update for it.
import { mock, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lookup, refresh, stableCandidates, type GithubRelease } from './registry.js';

const A = 'GHSA-4356-876g-rfmh';
const B = 'GHSA-47pm-883h-885r';
const VERSIONS = ['1.22.2', '1.22.3', '1.22.4', '1.25.1', '1.25.2', '1.26.0'];
const releases = async (): Promise<GithubRelease[]> => VERSIONS.map((v) => ({
  tag_name: v, name: v, html_url: `https://example.org/${v}`, published_at: '2026-01-01T00:00:00Z', draft: false, prerelease: false,
}));
const load = (severities: Record<string, string | null>) => refresh({
  releases,
  overridesText: () => JSON.stringify({
    severities: Object.fromEntries(Object.entries(severities).map(([v, advisory]) => [v, { severity: 'security', advisory }])),
  }),
});

before(() => {
  mock.method(globalThis, 'fetch', async () => { throw new Error('no network in tests'); });
});

test('a version whose own line has the fix gets an ordinary update', async () => {
  await load({ '1.22.3': A, '1.22.4': B, '1.25.1': A, '1.25.2': B });
  assert.deepEqual([lookup('1.22.4').severity, lookup('1.22.4').url], ['normal', 'https://example.org/1.26.0']);
  assert.ok(stableCandidates('1.22.4').every((c) => c.severity === 'normal' && c.advisory === null && c.autoInstallAfter > c.releasedAt));
  // One fix short, and a line without any of them.
  for (const v of ['1.22.3', '1.22.2', '1.24.0', '1.25.1']) assert.equal(lookup(v).severity, 'security', v);
  assert.equal(stableCandidates('1.22.3').at(-1)!.severity, 'normal');
  assert.equal(stableCandidates('1.22.3').at(-1)!.autoInstallAfter, stableCandidates('1.22.3').at(-1)!.releasedAt);
});

test('a security release with one more fix, or without advisories, still counts', async () => {
  await load({ '1.22.4': A, '1.25.2': `${A}, ${B}` });
  assert.equal(lookup('1.22.4').severity, 'security');
  // And names only that one.
  assert.equal(lookup('1.22.4').advisory, B);
  assert.equal(stableCandidates('1.22.4').find((c) => c.version === '1.25.2')!.advisory, B);
  assert.equal(lookup('1.22.3').advisory, `${A}, ${B}`);
  await load({ '1.22.4': A, '1.25.2': null });
  assert.equal(lookup('1.22.4').severity, 'security');
});

test('the link goes to the newest security release, also when an older one has the missing fix', async () => {
  // 1.22.4 lacks A, the fix of 1.25.1. It has B, but 1.25.1 doesn't.
  await load({ '1.22.4': B, '1.25.1': A, '1.25.2': B });
  assert.deepEqual([lookup('1.22.4').severity, lookup('1.22.4').url], ['security', 'https://example.org/1.25.2']);
  assert.equal(lookup('1.22.4').advisory, A);
  assert.equal(lookup('1.25.1').url, 'https://example.org/1.25.2');
});

test('the shipped file: 1.22.4 has the fixes of 1.25.2, 1.22.3 does not', async () => {
  await refresh({ releases, overridesText: () => fs.readFileSync(new URL('../overrides.json', import.meta.url), 'utf8') });
  for (const v of ['1.22.2', '1.22.3', '1.25.1']) assert.equal(lookup(v).severity, 'security', v);
  assert.notEqual(lookup('1.22.4').advisory, 'GHSA-7jcq-9gcf-7j7m');
});
