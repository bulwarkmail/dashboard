import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from './env.js';
import { log } from './log.js';
import { compare, normalize, parse, type ParsedVersion } from './semver.js';

export type Severity = 'normal' | 'security' | 'deprecated';

export interface VersionEntry {
  version: string;          // normalized semver, no leading "v"
  released: string | null;  // ISO timestamp from GitHub published_at
  url: string | null;       // GitHub release html_url
  title: string | null;     // GitHub release name
  severity: Severity;
  advisory: string | null;  // GHSA identifier when severity = security
  prerelease: boolean;      // GitHub prerelease flag or a "-beta.N"-style tag
  agentAssets: boolean;     // the release has both host agent binaries attached
}

/** A release kept back from automatic installs; the reason is for us and never sent to clients. */
export interface Hold {
  reason: string | null;
}

/** The checked content of overrides.json. */
export interface Overrides {
  minimumSupported: string | null;
  severities: Map<string, { severity: Severity; advisory: string | null }>;
  /** How long after its release a stable version may install itself, unless a security fix is due. */
  autoInstallDelayHours: number;
  /** Stable versions that no updater installs. */
  holds: Map<string, Hold>;
  /** Versions whose host agent is not offered. */
  agentHolds: Map<string, Hold>;
  /** Beta builds, by full commit sha (lowercase), that no updater installs. */
  betaHolds: Map<string, Hold>;
}

/** False for a version known only from overrides.json: withdrawn, or not published yet. Nobody can install it. */
function isPublished(e: VersionEntry): boolean {
  return e.released !== null && e.url !== null;
}

interface Registry {
  fetchedAt: string;
  latest: string | null;
  minimumSupported: string | null;
  entries: Map<string, VersionEntry>;
}

const OVERRIDES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'overrides.json',
);

const SEVERITIES: ReadonlySet<string> = new Set<Severity>(['normal', 'security', 'deprecated']);
const GHSA_ID = /^GHSA(-[0-9a-z]{4}){3}$/;
// The keys the file may hold; any other key (a misspelt one) makes it invalid.
const FILE_KEYS: ReadonlySet<string> = new Set([
  '_doc', 'minimumSupported', 'severities', 'autoInstallDelayHours', 'holds', 'agentHolds', 'betaHolds',
]);
const ENTRY_KEYS: ReadonlySet<string> = new Set(['severity', 'advisory']);
const HOLD_KEYS: ReadonlySet<string> = new Set(['reason']);
export const DEFAULT_AUTO_INSTALL_DELAY_HOURS = 48;
/** The longest delay overrides.json may set: a year. */
const MAX_AUTO_INSTALL_DELAY_HOURS = 24 * 365;
export const COMMIT_SHA = /^[0-9a-f]{40}$/i;
/** The host agent binaries a release must carry before its agent is offered. */
export const AGENT_ASSETS = ['bulwark-linux-amd64', 'bulwark-linux-arm64'] as const;

// Why the answers don't come from overrides.json's current content: the file is missing, can't be
// read or is invalid, or it is valid but the registry has not been rebuilt with it, because GitHub's
// release list could not be fetched since.
type OverridesProblem = 'missing' | 'unreadable' | 'invalid' | 'releases-unavailable';

let current: Registry = empty();
// The last overrides that were valid; null until the first file was read.
let overrides: Overrides | null = null;
// What reading the file found last; null when it was valid.
let fileProblem: Exclude<OverridesProblem, 'releases-unavailable'> | null = null;
// The overrides `current` was built with.
let builtWith: Overrides | null = null;

function empty(): Registry {
  return {
    fetchedAt: new Date(0).toISOString(),
    latest: null,
    minimumSupported: null,
    entries: new Map(),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The first key named twice in one object of a JSON text (JSON.parse keeps only the last), or null.
 * `text` must be valid JSON.
 */
function keyNamedTwice(text: string): string | null {
  // One entry per open object (its keys) or array (null).
  const open: Array<Set<string> | null> = [];
  let keyNext = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const keys = open[open.length - 1];
      if (keys && keyNext) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (keys.has(key)) return key;
        keys.add(key);
        keyNext = false;
      }
      i = j;
    } else if (c === '{') {
      open.push(new Set());
      keyNext = true;
    } else if (c === '[') {
      open.push(null);
      keyNext = false;
    } else if (c === '}' || c === ']') {
      open.pop();
      keyNext = false;
    } else if (c === ',') {
      keyNext = open[open.length - 1] != null;
    } else if (c === ':') {
      keyNext = false;
    }
  }
  return null;
}

/**
 * Turns the text of overrides.json into overrides. Throws with the reason when the text is no JSON
 * object, names a key twice in one object, holds a key other than `_doc`, `minimumSupported` and
 * `severities`, `minimumSupported` is no version, or an entry is malformed: its key is no version,
 * it holds a key other than `severity` and `advisory`, its severity is not one of normal, security,
 * deprecated, or its advisory no comma-separated list of GHSA ids. `autoInstallDelayHours` must be a
 * number of hours from 0 to a year. `holds` and `agentHolds` are keyed by version, `betaHolds` by a
 * full 40-character commit sha; each entry is an object with at most a `reason` string.
 */
export function parseOverrides(text: string): Overrides {
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) throw new Error('the file holds no JSON object');
  const twice = keyNamedTwice(text);
  if (twice !== null) throw new Error(`key named twice: ${JSON.stringify(twice).slice(0, 40)}`);
  const unknownKey = Object.keys(parsed).find((key) => !FILE_KEYS.has(key));
  if (unknownKey !== undefined) throw new Error(`unknown key ${JSON.stringify(unknownKey).slice(0, 40)}`);
  const { minimumSupported, severities } = parsed;
  if (minimumSupported !== undefined && (typeof minimumSupported !== 'string' || !parse(normalize(minimumSupported)))) {
    throw new Error('minimumSupported is not a version');
  }
  if (severities !== undefined && !isObject(severities)) throw new Error('severities is not an object');
  const out: Overrides['severities'] = new Map();
  for (const [version, entry] of Object.entries(severities ?? {})) {
    const at = `severities[${JSON.stringify(version).slice(0, 40)}]`;
    if (!parse(version) || version !== normalize(version)) throw new Error(`${at}: the key is not a version`);
    if (!isObject(entry)) throw new Error(`${at} is not an object`);
    const unknownEntryKey = Object.keys(entry).find((key) => !ENTRY_KEYS.has(key));
    if (unknownEntryKey !== undefined) throw new Error(`${at}: unknown key ${JSON.stringify(unknownEntryKey).slice(0, 40)}`);
    if (typeof entry.severity !== 'string' || !SEVERITIES.has(entry.severity)) {
      throw new Error(`${at}.severity is not one of normal, security, deprecated`);
    }
    const { advisory } = entry;
    if (advisory !== undefined && advisory !== null
      && (typeof advisory !== 'string' || !advisory.split(',').every((id) => GHSA_ID.test(id.trim())))) {
      throw new Error(`${at}.advisory is not a list of GHSA ids`);
    }
    out.set(version, { severity: entry.severity as Severity, advisory: typeof advisory === 'string' ? advisory : null });
  }
  const { autoInstallDelayHours } = parsed;
  if (autoInstallDelayHours !== undefined && (typeof autoInstallDelayHours !== 'number'
    || !Number.isFinite(autoInstallDelayHours) || autoInstallDelayHours < 0
    || autoInstallDelayHours > MAX_AUTO_INSTALL_DELAY_HOURS)) {
    throw new Error(`autoInstallDelayHours is not a number of hours from 0 to ${MAX_AUTO_INSTALL_DELAY_HOURS}`);
  }
  const isVersionKey = (key: string) => parse(key) !== null && key === normalize(key);
  return {
    minimumSupported: typeof minimumSupported === 'string' ? normalize(minimumSupported) : null,
    severities: out,
    autoInstallDelayHours: autoInstallDelayHours ?? DEFAULT_AUTO_INSTALL_DELAY_HOURS,
    holds: parseHolds('holds', parsed.holds, isVersionKey, 'a version'),
    agentHolds: parseHolds('agentHolds', parsed.agentHolds, isVersionKey, 'a version'),
    betaHolds: parseHolds('betaHolds', parsed.betaHolds, (key) => COMMIT_SHA.test(key), 'a 40-character commit sha'),
  };
}

function parseHolds(name: string, value: unknown, validKey: (key: string) => boolean, keyKind: string): Map<string, Hold> {
  if (value === undefined) return new Map();
  if (!isObject(value)) throw new Error(`${name} is not an object`);
  const out = new Map<string, Hold>();
  for (const [key, entry] of Object.entries(value)) {
    const at = `${name}[${JSON.stringify(key).slice(0, 48)}]`;
    if (!validKey(key)) throw new Error(`${at}: the key is not ${keyKind}`);
    if (!isObject(entry)) throw new Error(`${at} is not an object`);
    const unknownEntryKey = Object.keys(entry).find((k) => !HOLD_KEYS.has(k));
    if (unknownEntryKey !== undefined) throw new Error(`${at}: unknown key ${JSON.stringify(unknownEntryKey).slice(0, 40)}`);
    if (entry.reason !== undefined && typeof entry.reason !== 'string') throw new Error(`${at}.reason is not a string`);
    const normalizedKey = key.toLowerCase();
    if (out.has(normalizedKey)) throw new Error(`${at}: named twice`);
    out.set(normalizedKey, { reason: entry.reason ?? null });
  }
  return out;
}

function keepPrevious(problem: OverridesProblem, reason: string, previous: Overrides | null): Overrides {
  log.error(`overrides.${problem}`, {
    path: OVERRIDES_PATH,
    err: reason,
    using: previous ? 'the overrides loaded before' : 'nothing',
  });
  if (!previous) throw new Error(`overrides file ${problem}: ${reason}`);
  return previous;
}

/**
 * The overrides to use after reading overrides.json. `text` is the file's content, or null when the
 * file does not exist. A missing or broken file keeps `previous`; with nothing loaded before (at
 * start) it throws, and the server does not start.
 */
export function nextOverrides(text: string | null, previous: Overrides | null): Overrides {
  if (text === null) return keepPrevious('missing', 'the file does not exist', previous);
  try {
    return parseOverrides(text);
  } catch (err) {
    return keepPrevious('invalid', err instanceof Error ? err.message : String(err), previous);
  }
}

/** The file's text, or null when it does not exist. Throws when it exists but can't be read. */
function readOverridesFile(): string | null {
  try {
    return fs.readFileSync(OVERRIDES_PATH, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** The overrides to use, and why they are not the file's current content (null when they are). */
function loadOverrides(read: () => string | null, previous: Overrides | null): {
  used: Overrides; problem: Exclude<OverridesProblem, 'releases-unavailable'> | null;
} {
  let text: string | null;
  try {
    text = read();
  } catch (err) {
    return { used: keepPrevious('unreadable', err instanceof Error ? err.message : String(err), previous), problem: 'unreadable' };
  }
  const used = nextOverrides(text, previous);
  // parseOverrides() always returns a new object, so getting `previous` back means the file was not taken.
  return { used, problem: used === previous ? (text === null ? 'missing' : 'invalid') : null };
}

export interface GithubRelease {
  tag_name: string;
  name: string | null;
  html_url: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
  assets?: Array<{ name: string }>;
}

async function fetchReleases(): Promise<GithubRelease[]> {
  const url = `https://api.github.com/repos/${env.githubRepo}/releases?per_page=100`;
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'bulwark-version-server',
    'x-github-api-version': '2022-11-28',
  };
  if (env.githubToken) headers.authorization = `Bearer ${env.githubToken}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GitHub releases HTTP ${res.status}`);
  }
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error('GitHub releases payload not array');
  return body as GithubRelease[];
}

/** Where refresh() reads from. Tests pass their own; the server uses GitHub and overrides.json. */
export interface RefreshSources {
  releases?: () => Promise<GithubRelease[]>;
  /** The text of overrides.json, or null when it does not exist. */
  overridesText?: () => string | null;
}

export async function refresh(sources: RefreshSources = {}): Promise<void> {
  const { releases: getReleases = fetchReleases, overridesText = readOverridesFile } = sources;
  // Read before GitHub is asked, so a broken file stops the start even when GitHub is down.
  const { used, problem } = loadOverrides(overridesText, overrides);
  overrides = used;
  fileProblem = problem;
  const sevMap = used.severities;

  let releases: GithubRelease[];
  try {
    releases = await getReleases();
  } catch (err) {
    log.error('refresh.github_failed', {
      err: err instanceof Error ? err.message : String(err),
    });
    return; // keep previous registry on failure
  }

  const entries = new Map<string, VersionEntry>();
  for (const r of releases) {
    if (r.draft) continue;
    const version = normalize(r.tag_name);
    const parsed = parse(version);
    if (!parsed) continue;
    const override = sevMap.get(version);
    entries.set(version, {
      version,
      released: r.published_at,
      url: r.html_url,
      title: r.name,
      severity: override?.severity ?? 'normal',
      advisory: override?.advisory ?? null,
      prerelease: r.prerelease || parsed.pre !== null,
      agentAssets: AGENT_ASSETS.every((name) => (r.assets ?? []).some((a) => a.name === name)),
    });
  }

  // Apply override-only entries (e.g. retroactively flagging a yanked version
  // even if its GitHub release was deleted).
  for (const [version, override] of sevMap) {
    if (entries.has(version)) continue;
    const parsed = parse(version);
    if (!parsed) continue;
    entries.set(version, {
      version,
      released: null,
      url: null,
      title: null,
      severity: override.severity,
      advisory: override.advisory,
      prerelease: parsed.pre !== null,
      agentAssets: false,
    });
  }

  // Latest = highest published non-prerelease version that isn't flagged deprecated.
  let latest: string | null = null;
  for (const e of entries.values()) {
    if (e.severity === 'deprecated' || e.prerelease || !isPublished(e)) continue;
    const p = parse(e.version);
    if (!p) continue;
    if (!latest || compare(p, parse(latest)!) > 0) latest = e.version;
  }

  const { minimumSupported } = used;

  current = {
    fetchedAt: new Date().toISOString(),
    latest,
    minimumSupported,
    entries,
  };
  builtWith = used;

  log.info('registry.refreshed', {
    versions: entries.size,
    latest,
    minimumSupported,
  });
}

export interface LookupResult {
  schema: 1;
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  severity: Severity | 'none' | 'unknown';
  url: string | null;
  advisory: string | null;
  checkedAt: string;
}

type Flag = { severity: Severity; advisory: string | null };

const advisoryIds = (advisory: string | null) => (advisory ?? '').split(',').map((id) => id.trim()).filter(Boolean);

/**
 * What a security release has for `running`: its advisories without those a flagged release of the
 * running version's own line (same major and minor), up to that version, names as well. 1.22.4 has
 * the fix of 1.25.2, though 1.25.2 is newer. Null when nothing is left: the release is then no
 * security update for `running`. A flag without advisories always counts.
 */
function newFor(running: ParsedVersion, flags: Iterable<[string, Flag]>): (flag: Flag) => Flag | null {
  const fixed = new Set<string>();
  for (const [version, flag] of flags) {
    const p = parse(version);
    if (!p || flag.severity !== 'security' || p.major !== running.major || p.minor !== running.minor) continue;
    if (compare(p, running) <= 0) for (const id of advisoryIds(flag.advisory)) fixed.add(id);
  }
  return ({ severity, advisory }) => {
    if (severity !== 'security') return null;
    const ids = advisoryIds(advisory);
    const left = ids.filter((id) => !fixed.has(id));
    if (ids.length > 0 && left.length === 0) return null;
    return { severity, advisory: left.length > 0 ? left.join(', ') : advisory };
  };
}

// Decision logic:
//   - current below minimumSupported     → "deprecated"
//   - current itself flagged deprecated  → "deprecated"
//   - any newer version with severity=security  → "security", unless the running
//     version's own line has the same fixes (newFor). The url is the newest
//     security release: an older one may lack the fixes that came after it.
//   - any newer version (normal)         → "normal" (point url at latest)
//   - else                               → "none"
//
// A version known only from overrides.json is never offered. The fixes of a
// security release without a release on GitHub count once a published version
// above it has them; the url is that version's then.
//
// Pre-releases (betas) are never offered as updates, not even to someone
// already running a beta: the beta channel updates itself. A beta install is
// told to update once a stable release above it ships (1.11.0 > 1.11.0-beta.2).
//
// Unknown current version returns severity="unknown" and updateAvailable=false
// so dev/fork builds don't get a scary banner.
export function lookup(currentRaw: string): LookupResult {
  const currentNormalized = normalize(currentRaw);
  const currentParsed = parse(currentNormalized);
  const reg = current;
  const checkedAt = reg.fetchedAt;

  if (!currentParsed) {
    return {
      schema: 1,
      current: currentNormalized,
      latest: reg.latest,
      updateAvailable: false,
      severity: 'unknown',
      url: null,
      advisory: null,
      checkedAt,
    };
  }

  // Deprecation: by minimum-supported floor.
  if (reg.minimumSupported) {
    const min = parse(reg.minimumSupported);
    if (min && compare(currentParsed, min) < 0) {
      const target = reg.entries.get(reg.latest ?? '');
      return {
        schema: 1,
        current: currentNormalized,
        latest: reg.latest,
        updateAvailable: true,
        severity: 'deprecated',
        url: target?.url ?? null,
        advisory: null,
        checkedAt,
      };
    }
  }

  // Deprecation: by explicit override on the running version.
  const selfEntry = reg.entries.get(currentNormalized);
  if (selfEntry?.severity === 'deprecated') {
    const target = reg.entries.get(reg.latest ?? '');
    return {
      schema: 1,
      current: currentNormalized,
      latest: reg.latest,
      updateAvailable: true,
      severity: 'deprecated',
      url: target?.url ?? null,
      advisory: null,
      checkedAt,
    };
  }

  // Find newer entries. What is above the newest published release can't be installed.
  const target = reg.entries.get(reg.latest ?? '');
  const targetAt = target && parse(target.version);
  let newestSecurity: VersionEntry | null = null;
  // The newest security release, also when it has nothing new for this version itself.
  let newestFlagged: VersionEntry | null = null;
  let newestNormal: VersionEntry | null = null;
  const forThis = newFor(currentParsed, reg.entries);
  for (const e of reg.entries.values()) {
    const p = parse(e.version);
    if (!p) continue;
    if (compare(p, currentParsed) <= 0 || !targetAt || compare(p, targetAt) > 0) continue;
    if (e.severity === 'deprecated' || e.prerelease) continue;
    if (e.severity === 'security' && isPublished(e) && (!newestFlagged || compare(p, parse(newestFlagged.version)!) > 0)) newestFlagged = e;
    if (forThis(e)) {
      if (!newestSecurity || compare(p, parse(newestSecurity.version)!) > 0) {
        newestSecurity = e;
      }
    } else if (isPublished(e)) {
      if (!newestNormal || compare(p, parse(newestNormal.version)!) > 0) {
        newestNormal = e;
      }
    }
  }

  if (newestSecurity) {
    // Published and flagged itself, else the release that came after it.
    const linked = newestFlagged && compare(parse(newestFlagged.version)!, parse(newestSecurity.version)!) >= 0 ? newestFlagged : target;
    return {
      schema: 1,
      current: currentNormalized,
      latest: reg.latest,
      updateAvailable: true,
      severity: 'security',
      url: linked?.url ?? null,
      advisory: forThis(newestSecurity)?.advisory ?? null,
      checkedAt,
    };
  }
  if (newestNormal) {
    return {
      schema: 1,
      current: currentNormalized,
      latest: reg.latest,
      updateAvailable: true,
      severity: 'normal',
      url: newestNormal.url,
      advisory: null,
      checkedAt,
    };
  }
  return {
    schema: 1,
    current: currentNormalized,
    latest: reg.latest,
    updateAvailable: false,
    severity: 'none',
    url: null,
    advisory: null,
    checkedAt,
  };
}

/**
 * What /health shows. `overridesStale` is true while the answers don't come from overrides.json's
 * current content, and `overridesProblem` says why: the file is missing, unreadable or invalid, or
 * it is valid but GitHub's release list could not be fetched since (`releases-unavailable`). The
 * details are in the log, never the file's content.
 */
export function snapshot(): {
  fetchedAt: string; latest: string | null; minimumSupported: string | null; count: number;
  overridesStale: boolean; overridesProblem: OverridesProblem | null;
} {
  const problem: OverridesProblem | null = fileProblem ?? (builtWith !== overrides ? 'releases-unavailable' : null);
  return {
    fetchedAt: current.fetchedAt,
    latest: current.latest,
    minimumSupported: current.minimumSupported,
    count: current.entries.size,
    overridesStale: problem !== null,
    overridesProblem: problem,
  };
}

/** The overrides last read from a valid overrides.json; null before the first one. */
export function currentOverrides(): Overrides | null {
  return overrides;
}

export interface UpdateCandidate {
  version: string;
  commit: string | null;
  releasedAt: string;
  severity: 'normal' | 'security';
  advisory: string | null;
  held: boolean;
  autoInstallAfter: string;
}

/** The most candidates one answer lists: the newest ones. */
export const MAX_CANDIDATES = 50;

/**
 * Stable releases newer than `fromRaw`, oldest first, the newest MAX_CANDIDATES of them. Pre-releases,
 * deprecated releases and versions known only from overrides.json (no published release) never show.
 * Each release may install itself `autoInstallDelayHours` after it was published, at once when it or a
 * release between `fromRaw` and it is a security release with something new for `fromRaw`. Holds, delay and security flags come from
 * the last valid overrides.json, so a hold works even while GitHub can't be reached. `fromRaw` must
 * parse.
 */
export function stableCandidates(fromRaw: string): UpdateCandidate[] {
  const from = parse(normalize(fromRaw));
  if (!from) throw new Error('not a version');
  const o = overrides;
  const delayMs = (o?.autoInstallDelayHours ?? DEFAULT_AUTO_INSTALL_DELAY_HOURS) * 3600 * 1000;
  const newer = [...current.entries.values()]
    .filter((e) => !e.prerelease && isPublished(e))
    .map((e) => ({ e, p: parse(e.version)! }))
    .filter(({ p }) => compare(p, from) > 0)
    .sort((a, b) => compare(a.p, b.p));
  const out: UpdateCandidate[] = [];
  const forThis = newFor(from, o?.severities ?? []);
  let securityOnTheWay = false;
  for (const { e } of newer) {
    const flag = o?.severities.get(e.version);
    const severity = flag?.severity ?? 'normal';
    if (severity === 'deprecated') continue;
    const released = Date.parse(e.released!);
    if (!Number.isFinite(released)) continue;
    const security = forThis({ severity, advisory: flag?.advisory ?? null });
    if (security) securityOnTheWay = true;
    out.push({
      version: e.version,
      commit: null,
      releasedAt: new Date(released).toISOString(),
      severity: security ? 'security' : 'normal',
      advisory: security?.advisory ?? null,
      held: o?.holds.has(e.version) ?? false,
      autoInstallAfter: new Date(securityOnTheWay ? released : released + delayMs).toISOString(),
    });
  }
  return out.slice(-MAX_CANDIDATES);
}

/**
 * The newest stable release whose host agent can be installed: not a pre-release, not deprecated, not
 * held in `holds` or `agentHolds`, and with both AGENT_ASSETS attached. Null when there is none.
 */
export function agentVersion(): string | null {
  const o = overrides;
  let best: VersionEntry | null = null;
  for (const e of current.entries.values()) {
    if (e.prerelease || !e.agentAssets) continue;
    if (o?.severities.get(e.version)?.severity === 'deprecated') continue;
    if (o?.holds.has(e.version) || o?.agentHolds.has(e.version)) continue;
    if (!best || compare(parse(e.version)!, parse(best.version)!) > 0) best = e;
  }
  return best?.version ?? null;
}

/** When the stable list was last read from GitHub. */
export function releasesFetchedAt(): string {
  return current.fetchedAt;
}
