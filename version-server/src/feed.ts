import { betaCandidates, betaFetchedAt, betaSnapshot } from './beta.js';
import {
  agentVersion, COMMIT_SHA, currentOverrides, releasesFetchedAt, stableCandidates, type UpdateCandidate,
} from './registry.js';
import { normalize, parse } from './semver.js';

// GET /v2/update: the feed a host-side updater installs releases from by itself.

const CHANNELS = ['stable', 'beta'] as const;
export type Channel = (typeof CHANNELS)[number];
const MAX_VERSION_LEN = 64;

export interface UpdateFeed {
  schema: 2;
  channel: Channel;
  checkedAt: string;
  candidates: UpdateCandidate[];
  agent: { version: string | null };
}

export type FeedAnswer = { status: 200; body: UpdateFeed } | { status: 400; body: { error: string } };

/** The answer to /v2/update for its query string. */
export function updateFeed(query: URLSearchParams): FeedAnswer {
  const channel = query.get('channel');
  if (!CHANNELS.includes(channel as Channel)) {
    return { status: 400, body: { error: 'channel must be stable or beta' } };
  }
  const v = query.get('v');
  if (!v || v.length > MAX_VERSION_LEN || !parse(normalize(v))) {
    return { status: 400, body: { error: 'missing or invalid v, expected a version like 1.24.0' } };
  }
  const commit = query.get('commit');
  if (commit !== null && !COMMIT_SHA.test(commit)) {
    return { status: 400, body: { error: 'invalid commit, expected 40 hex characters' } };
  }
  const agent = { version: agentVersion() };
  if (channel === 'beta') {
    const holds = currentOverrides()?.betaHolds ?? new Map();
    return {
      status: 200,
      body: { schema: 2, channel, checkedAt: betaFetchedAt(), candidates: betaCandidates(commit, holds), agent },
    };
  }
  return {
    status: 200,
    body: { schema: 2, channel: 'stable', checkedAt: releasesFetchedAt(), candidates: stableCandidates(v), agent },
  };
}

/** What /health shows about the feed. */
export function feedSnapshot(): {
  newestStable: { version: string; held: boolean } | null;
  holds: number; agentHolds: number; betaHolds: number; agent: string | null;
  beta: ReturnType<typeof betaSnapshot>;
} {
  const o = currentOverrides();
  const newest = stableCandidates('0.0.0').at(-1);
  return {
    newestStable: newest ? { version: newest.version, held: newest.held } : null,
    holds: o?.holds.size ?? 0,
    agentHolds: o?.agentHolds.size ?? 0,
    betaHolds: o?.betaHolds.size ?? 0,
    agent: agentVersion(),
    beta: betaSnapshot(),
  };
}
