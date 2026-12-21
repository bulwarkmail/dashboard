import { env } from './env.js';
import { log } from './log.js';
import type { Hold, UpdateCandidate } from './registry.js';

// Beta builds for the host updater: each successful push run of the webmail's docker-publish.yml on
// main published an image of that commit. They carry no version of their own, so each gets
// 0.0.0-main.<run number>, valid semver that sorts by run number.

export interface BetaBuild {
  runNumber: number;
  commit: string;
  releasedAt: string;
}

export interface GithubWorkflowRun {
  run_number: number;
  head_sha: string;
  head_branch: string | null;
  event: string;
  status: string | null;
  conclusion: string | null;
  updated_at: string;
}

const WORKFLOW = 'docker-publish.yml';
const SHA = /^[0-9a-f]{40}$/;

let builds: BetaBuild[] = []; // oldest first
let fetchedAt = new Date(0).toISOString();
let lastError: string | null = null;

async function fetchRuns(): Promise<GithubWorkflowRun[]> {
  const url = `https://api.github.com/repos/${env.githubRepo}/actions/workflows/${WORKFLOW}/runs`
    + '?branch=main&status=success&event=push&per_page=20';
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'bulwark-version-server',
    'x-github-api-version': '2022-11-28',
  };
  if (env.githubToken) headers.authorization = `Bearer ${env.githubToken}`;

  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GitHub workflow runs HTTP ${res.status}`);
  const body = (await res.json()) as { workflow_runs?: unknown };
  if (!Array.isArray(body?.workflow_runs)) throw new Error('GitHub workflow runs payload has no workflow_runs');
  return body.workflow_runs as GithubWorkflowRun[];
}

/** Reads the newest successful builds of main. A failed read keeps the builds read before. */
export async function refreshBeta(runs: () => Promise<GithubWorkflowRun[]> = fetchRuns): Promise<void> {
  let list: GithubWorkflowRun[];
  try {
    list = await runs();
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    log.error('beta.github_failed', { err: lastError });
    return;
  }
  const byRun = new Map<number, BetaBuild>();
  for (const r of list) {
    // The query already filters these; checked again so a changed API can't slip a branch build in.
    if (r.head_branch !== 'main' || r.event !== 'push' || r.conclusion !== 'success') continue;
    if (!Number.isSafeInteger(r.run_number) || r.run_number < 1) continue;
    const sha = typeof r.head_sha === 'string' ? r.head_sha.toLowerCase() : '';
    const at = Date.parse(r.updated_at);
    if (!SHA.test(sha) || !Number.isFinite(at)) continue;
    byRun.set(r.run_number, { runNumber: r.run_number, commit: sha, releasedAt: new Date(at).toISOString() });
  }
  builds = [...byRun.values()].sort((a, b) => a.runNumber - b.runNumber);
  fetchedAt = new Date().toISOString();
  lastError = null;
  log.info('beta.refreshed', { builds: builds.length, newest: builds.at(-1)?.runNumber ?? null });
}

/**
 * Beta builds newer than the one of `commit`, oldest first. Without `commit`, or when it is none of
 * the builds known, only the newest build. Beta builds install at once.
 */
export function betaCandidates(commit: string | null, holds: ReadonlyMap<string, Hold>): UpdateCandidate[] {
  if (builds.length === 0) return [];
  const known = commit ? builds.find((b) => b.commit === commit.toLowerCase()) : undefined;
  const picked = known ? builds.filter((b) => b.runNumber > known.runNumber) : builds.slice(-1);
  return picked.map((b) => ({
    version: `0.0.0-main.${b.runNumber}`,
    commit: b.commit,
    releasedAt: b.releasedAt,
    severity: 'normal',
    advisory: null,
    held: holds.has(b.commit),
    autoInstallAfter: b.releasedAt,
  }));
}

export function betaFetchedAt(): string {
  return fetchedAt;
}

export function betaSnapshot(): { fetchedAt: string; builds: number; newest: string | null; error: string | null } {
  const newest = builds.at(-1);
  return { fetchedAt, builds: builds.length, newest: newest ? `0.0.0-main.${newest.runNumber}` : null, error: lastError };
}
