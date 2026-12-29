// GET /v2/update and the unchanged v1 answer. Releases and workflow runs are passed in and fetch fails,
// so nothing reaches GitHub. The tests share the registry's state and run in order.
import { before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { log } from './log.js';
import { lookup, parseOverrides, refresh, type GithubRelease } from './registry.js';
import { refreshBeta, type GithubWorkflowRun } from './beta.js';
import { updateFeed, type UpdateFeed } from './feed.js';

const AGENT = [{ name: 'bulwark-linux-amd64' }, { name: 'bulwark-linux-arm64' }];
const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}T12:00:00Z`;
function rel(v: string, published: string, extra: Partial<GithubRelease> = {}): GithubRelease {
  return {
    tag_name: `v${v}`, name: `Bulwark ${v}`, html_url: `https://example.org/releases/v${v}`,
    published_at: published, draft: false, prerelease: false, ...extra,
  };
}
const RELEASES: GithubRelease[] = [
  rel('1.20.0', day(1)),
  rel('1.21.0', day(2)),
  rel('1.22.0', day(3)),
  rel('1.22.1', day(4)), // security
  rel('1.23.0', day(5)),
  rel('1.24.0-beta.1', day(6), { prerelease: true, assets: AGENT }),
  rel('1.24.0', day(7)),
  rel('1.24.1', day(8)),
  rel('1.25.0-rc.1', day(9)), // a pre-release by its tag alone
];
const releases = async () => RELEASES;
const GHSA = 'GHSA-24w9-8r42-8jwm';
const base = { severities: { '1.22.1': { severity: 'security', advisory: GHSA } } };
const H = (hours: number, at: string) => new Date(Date.parse(at) + hours * 3600_000).toISOString();

function feed(q: Record<string, string>): UpdateFeed {
  const answer = updateFeed(new URLSearchParams(q));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as UpdateFeed;
}
const versions = (f: UpdateFeed) => f.candidates.map((c) => c.version);

before(() => {
  mock.method(globalThis, 'fetch', async () => { throw new Error('no network in tests'); });
  for (const level of ['info', 'warn', 'error'] as const) mock.method(log, level, () => {});
});

test('the v1 answer is byte for byte what it was before the feed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00.000Z') });
  const pre = (v: string): GithubRelease => rel(v, '2026-11-01T00:00:00Z', { prerelease: true });
  const v1Releases = ['1.0.0', '1.4.9', '1.4.10', '1.5.0', '1.6.0'].map((v) => rel(v, '2026-11-01T00:00:00Z'));
  v1Releases.splice(4, 0, pre('1.6.0-beta.1'));
  v1Releases[5].assets = AGENT;
  const text = JSON.stringify({
    minimumSupported: '1.1.0',
    severities: { '1.4.10': { severity: 'security', advisory: 'GHSA-4356-876g-rfmh' }, '1.4.9': { severity: 'deprecated' } },
    holds: { '1.6.0': { reason: 'must not change v1' } },
    autoInstallDelayHours: 1,
  });
  await refresh({ releases: async () => v1Releases, overridesText: () => text });
  const at = '"checkedAt":"2026-12-01T10:00:00.000Z"}';
  const expected: Record<string, string> = {
    '1.0.0': `{"schema":1,"current":"1.0.0","latest":"1.6.0","updateAvailable":true,"severity":"deprecated","url":"https://example.org/releases/v1.6.0","advisory":null,${at}`,
    '1.4.9': `{"schema":1,"current":"1.4.9","latest":"1.6.0","updateAvailable":true,"severity":"deprecated","url":"https://example.org/releases/v1.6.0","advisory":null,${at}`,
    '1.4.10': `{"schema":1,"current":"1.4.10","latest":"1.6.0","updateAvailable":true,"severity":"normal","url":"https://example.org/releases/v1.6.0","advisory":null,${at}`,
    '1.5.0': `{"schema":1,"current":"1.5.0","latest":"1.6.0","updateAvailable":true,"severity":"normal","url":"https://example.org/releases/v1.6.0","advisory":null,${at}`,
    'v1.6.0': `{"schema":1,"current":"1.6.0","latest":"1.6.0","updateAvailable":false,"severity":"none","url":null,"advisory":null,${at}`,
    '1.6.0-beta.1': `{"schema":1,"current":"1.6.0-beta.1","latest":"1.6.0","updateAvailable":true,"severity":"normal","url":"https://example.org/releases/v1.6.0","advisory":null,${at}`,
    '9.9.9': `{"schema":1,"current":"9.9.9","latest":"1.6.0","updateAvailable":false,"severity":"none","url":null,"advisory":null,${at}`,
    'nope': `{"schema":1,"current":"nope","latest":"1.6.0","updateAvailable":false,"severity":"unknown","url":null,"advisory":null,${at}`,
  };
  for (const [v, body] of Object.entries(expected)) assert.equal(JSON.stringify(lookup(v)), body, v);
});

test('stable lists the releases above v oldest first, without pre-releases, each after the default 48 hours', async () => {
  await refresh({ releases, overridesText: () => JSON.stringify({}) });
  const f = feed({ channel: 'stable', v: '1.23.0' });
  assert.equal(f.schema, 2);
  assert.equal(f.channel, 'stable');
  assert.deepEqual(f.candidates, [
    { version: '1.24.0', commit: null, releasedAt: '2026-11-07T12:00:00.000Z', severity: 'normal', advisory: null, held: false, autoInstallAfter: '2026-11-09T12:00:00.000Z' },
    { version: '1.24.1', commit: null, releasedAt: '2026-11-08T12:00:00.000Z', severity: 'normal', advisory: null, held: false, autoInstallAfter: '2026-11-10T12:00:00.000Z' },
  ]);
  // From a beta of 1.24.0 the stable 1.24.0 is the next step; no pre-release ever shows.
  assert.deepEqual(versions(feed({ channel: 'stable', v: '1.24.0-beta.1' })), ['1.24.0', '1.24.1']);
  assert.ok(!versions(feed({ channel: 'stable', v: '0.1.0' })).some((v) => v.includes('-')));
  assert.deepEqual(versions(feed({ channel: 'stable', v: '1.24.1' })), []);
  // A well-formed version no release has: everything above it.
  assert.deepEqual(versions(feed({ channel: 'stable', v: '1.22.5' })), ['1.23.0', '1.24.0', '1.24.1']);
});

test('a security release and every release after it skip the delay for an install behind it', async () => {
  await refresh({ releases, overridesText: () => JSON.stringify({ ...base, autoInstallDelayHours: 12 }) });
  const behind = feed({ channel: 'stable', v: '1.21.0' }).candidates;
  assert.deepEqual(behind.map((c) => [c.version, c.severity, c.autoInstallAfter === c.releasedAt]), [
    ['1.22.0', 'normal', false],
    ['1.22.1', 'security', true],
    ['1.23.0', 'normal', true],
    ['1.24.0', 'normal', true],
    ['1.24.1', 'normal', true],
  ]);
  assert.equal(behind[0].autoInstallAfter, H(12, day(3)));
  assert.equal(behind[1].advisory, GHSA);
  // Past the security release, the delay is back.
  const past = feed({ channel: 'stable', v: '1.22.1' }).candidates;
  assert.ok(past.every((c) => c.autoInstallAfter === H(12, c.releasedAt)));
});

test('a held release is listed as held, also before it is published, and a hold lifts', async () => {
  const holds = { '1.24.0': { reason: 'migration bug' }, '1.30.0': {} };
  await refresh({ releases, overridesText: () => JSON.stringify({ ...base, holds }) });
  const f = feed({ channel: 'stable', v: '1.23.0' });
  assert.deepEqual(f.candidates.map((c) => [c.version, c.held]), [['1.24.0', true], ['1.24.1', false]]);
  assert.ok(!JSON.stringify(f).includes('migration bug'), 'the reason reached the client');
  await refresh({ releases, overridesText: () => JSON.stringify(base) });
  assert.equal(feed({ channel: 'stable', v: '1.23.0' }).candidates[0].held, false);
});

test('a hold applies at the next refresh even while GitHub is down', async () => {
  await refresh({ releases, overridesText: () => JSON.stringify(base) });
  const down = async (): Promise<GithubRelease[]> => { throw new Error('GitHub releases HTTP 503'); };
  await refresh({ releases: down, overridesText: () => JSON.stringify({ ...base, holds: { '1.24.1': {} } }) });
  assert.equal(feed({ channel: 'stable', v: '1.24.0' }).candidates[0].held, true);
});

test('a removed flag is gone at the next refresh even while GitHub is down', async () => {
  const down = async (): Promise<GithubRelease[]> => { throw new Error('GitHub releases HTTP 503'); };
  const flagged = { severities: { '1.24.0': { severity: 'security', advisory: GHSA }, '1.24.1': { severity: 'deprecated' } } };
  await refresh({ releases: async () => RELEASES.map((r) => ({ ...r, assets: AGENT })), overridesText: () => JSON.stringify(flagged) });
  const before = feed({ channel: 'stable', v: '1.23.0' });
  assert.deepEqual(before.candidates.map((c) => [c.version, c.severity]), [['1.24.0', 'security']]);
  assert.equal(before.agent.version, '1.24.0');
  await refresh({ releases: down, overridesText: () => JSON.stringify({ severities: {} }) });
  const after = feed({ channel: 'stable', v: '1.23.0' });
  assert.deepEqual(after.candidates.map((c) => [c.version, c.severity, c.advisory, c.autoInstallAfter]), [
    ['1.24.0', 'normal', null, H(48, day(7))], ['1.24.1', 'normal', null, H(48, day(8))],
  ]);
  assert.equal(after.agent.version, '1.24.1');
});

test('the agent version is the newest stable, unheld release with both binaries', async () => {
  const text = (extra: object) => JSON.stringify({ ...base, ...extra });
  // Today: no release has them (only a beta does), so there is no agent.
  await refresh({ releases, overridesText: () => text({}) });
  assert.equal(feed({ channel: 'stable', v: '1.0.0' }).agent.version, null);

  const withAgent = RELEASES.map((r) => (['v1.23.0', 'v1.24.0'].includes(r.tag_name) ? { ...r, assets: AGENT } : r));
  withAgent.push(rel('1.24.2', day(10), { assets: [AGENT[0]] })); // only one of the two
  await refresh({ releases: async () => withAgent, overridesText: () => text({}) });
  assert.equal(feed({ channel: 'stable', v: '1.0.0' }).agent.version, '1.24.0');
  await refresh({ releases: async () => withAgent, overridesText: () => text({ holds: { '1.24.0': {} } }) });
  assert.equal(feed({ channel: 'beta', v: '1.0.0' }).agent.version, '1.23.0');
  await refresh({ releases: async () => withAgent, overridesText: () => text({ agentHolds: { '1.24.0': {}, '1.23.0': {} } }) });
  assert.equal(feed({ channel: 'stable', v: '1.0.0' }).agent.version, null);
  await refresh({ releases, overridesText: () => text({}) });
});

const sha = (n: number) => n.toString(16).padStart(40, 'a');
function run(n: number, extra: Partial<GithubWorkflowRun> = {}): GithubWorkflowRun {
  return {
    run_number: n, head_sha: sha(n), head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success',
    updated_at: `2026-12-0${n % 9 + 1}T08:00:00Z`, ...extra,
  };
}

test('beta lists the builds of main after the given commit, oldest first, and only the newest for an unknown one', async () => {
  // The API answers newest first; a branch build or a failed one never shows.
  await refreshBeta(async () => [run(103), run(102, { head_branch: 'feature' }), run(101), run(100, { conclusion: 'failure' }), run(99), run(8)]);
  const after99 = feed({ channel: 'beta', v: '1.24.0', commit: sha(99) });
  assert.equal(after99.channel, 'beta');
  assert.deepEqual(after99.candidates.map((c) => [c.version, c.commit]), [['0.0.0-main.101', sha(101)], ['0.0.0-main.103', sha(103)]]);
  const c = after99.candidates[1];
  assert.equal(c.releasedAt, '2026-12-05T08:00:00.000Z');
  assert.equal(c.autoInstallAfter, c.releasedAt);
  assert.equal(c.severity, 'normal');
  assert.equal(c.held, false);
  // Run 8 sorts before run 99 by number, not as text.
  assert.deepEqual(versions(feed({ channel: 'beta', v: '1.24.0', commit: sha(8) })), ['0.0.0-main.99', '0.0.0-main.101', '0.0.0-main.103']);
  assert.deepEqual(versions(feed({ channel: 'beta', v: '1.24.0', commit: 'f'.repeat(40) })), ['0.0.0-main.103']);
  assert.deepEqual(versions(feed({ channel: 'beta', v: '1.24.0' })), ['0.0.0-main.103']);
  assert.deepEqual(versions(feed({ channel: 'beta', v: '1.24.0', commit: sha(103).toUpperCase() })), []);
  // A failed poll keeps the builds read before.
  await refreshBeta(async () => { throw new Error('GitHub workflow runs HTTP 403'); });
  assert.deepEqual(versions(feed({ channel: 'beta', v: '1.24.0' })), ['0.0.0-main.103']);
});

test('a beta hold marks the build of that commit', async () => {
  await refresh({ releases, overridesText: () => JSON.stringify({ ...base, betaHolds: { [sha(103).toUpperCase()]: { reason: 'broken login' } } }) });
  assert.deepEqual(feed({ channel: 'beta', v: '1.24.0', commit: sha(99) }).candidates.map((c) => c.held), [false, true]);
});

test('a bad channel, version or commit gets 400 with a JSON error', () => {
  const bad: Array<Record<string, string>> = [
    {}, { v: '1.24.0' }, { channel: 'nightly', v: '1.24.0' }, { channel: 'Stable', v: '1.24.0' },
    { channel: 'stable' }, { channel: 'stable', v: '' }, { channel: 'stable', v: '1.24' }, { channel: 'stable', v: 'latest' },
    { channel: 'stable', v: `1.0.0-${'x'.repeat(64)}` },
    { channel: 'beta', v: '1.24.0', commit: 'abc123' }, { channel: 'beta', v: '1.24.0', commit: `${sha(1)}0` },
    { channel: 'beta', v: '1.24.0', commit: 'g'.repeat(40) }, { channel: 'beta', v: '1.24.0', commit: '' },
  ];
  for (const q of bad) {
    const answer = updateFeed(new URLSearchParams(q));
    assert.equal(answer.status, 400, JSON.stringify(q));
    assert.equal(typeof (answer.body as { error: string }).error, 'string');
  }
  assert.equal(updateFeed(new URLSearchParams({ channel: 'stable', v: 'v1.24.0' })).status, 200);
});

test('malformed new overrides keys are refused', () => {
  const broken: object[] = [
    { autoInstallDelayHours: -1 }, { autoInstallDelayHours: '48' }, { autoInstallDelayHours: 1e9 },
    { holds: [] }, { holds: { 'v1.24.0': {} } }, { holds: { '1.24': {} } }, { holds: { '1.24.0': { reason: 1 } } },
    { holds: { '1.24.0': { reson: 'typo' } } }, { holds: { '1.24.0': 'yes' } },
    { agentHolds: { latest: {} } }, { betaHolds: { abc: {} } },
    { betaHolds: { [sha(1)]: {}, [sha(1).toUpperCase()]: {} } },
  ];
  for (const o of broken) assert.throws(() => parseOverrides(JSON.stringify(o)), JSON.stringify(o));
  const ok = parseOverrides(JSON.stringify({ autoInstallDelayHours: 0, holds: { '1.24.0': {} }, betaHolds: { [sha(1)]: { reason: 'x' } } }));
  assert.equal(ok.autoInstallDelayHours, 0);
  assert.equal(parseOverrides('{}').autoInstallDelayHours, 48);
});
