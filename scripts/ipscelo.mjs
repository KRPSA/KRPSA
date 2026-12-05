// Korea ranking data from ipscelo.com, used with the operator's written
// permission (Steffen Burmeister, 2026-12-04). Conditions agreed with him:
// show name, division and rating ranked within Korea, copy the figures
// unchanged, credit and link ipscelo.com, non-commercial use only, send
// corrections to matchresults@ipscelo.com and remove anyone who asks.
// Traffic: at most one check per deploy, and the rankings are fetched only
// when /api/statistics reports a new Elo calculation run.
import { readFile } from 'node:fs/promises';

export const IPSCELO = 'https://ipscelo.com';
export const KOREA_REGION_FILTER = 57;
export const PREVIOUS_URL = 'https://ipsckorea.co.kr/data/ipscelo-korea.json';
// Bumped when the snapshot gains fields, so an older live copy is refetched once.
export const SNAPSHOT_VERSION = 2;
const USER_AGENT = 'ipsckorea.co.kr ranking (+https://ipsckorea.co.kr/ranking/)';

// Handgun divisions as listed by /api/divisions (matchtypeid 1), in the
// site's own show order. Fixed here so a refresh needs no extra request.
export const HANDGUN_DIVISIONS = [
  { id: 4, name: 'Production' },
  { id: 5, name: 'Production Optics' },
  { id: 1, name: 'Open' },
  { id: 39, name: 'Optics' },
  { id: 2, name: 'Standard' },
  { id: 3, name: 'Classic' },
  { id: 6, name: 'Revolver' },
];

const positiveInteger = (value) => Number.isInteger(value) && value > 0;
const shortText = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 80;

export function profileUrl(row, divisionId) {
  return `${IPSCELO}/index?shooterid=${row.shooterId}&divisionid=${divisionId}`;
}

export function displayName(row) {
  // ipscelo shows first name then last name; some entries store the family
  // name in the first-name field, so the order is kept exactly as given.
  return `${row.firstName} ${row.lastName}`.replace(/\s+/g, ' ').trim();
}

// One /api/elorankings response → the few fields the page shows.
export function normalizeRanking(division, response) {
  const rows = Array.isArray(response?.rows) ? response.rows : null;
  if (!rows) throw new Error(`ipscelo ${division.name}: response has no rows array`);
  const normalized = rows
    .filter((row) => (row['regions.regionalpha3'] ?? 'KOR') === 'KOR')
    .map((row) => ({
      place: row.calcrank,
      worldRank: row.rank,
      firstName: row['shooters.firstname'],
      lastName: row['shooters.lastname'],
      rating: row.display_rating,
      matches: row.num_contests,
      // ipscelo's own rating change at the shooter's latest match, copied as is.
      change: row.last_change ?? null,
      shooterId: row['shooters.id'],
    }));
  for (const row of normalized) validateRow(row, division.name);
  normalized.sort((left, right) => left.place - right.place);
  return { id: division.id, name: division.name, rows: normalized };
}

function validateRow(row, label) {
  const ok = positiveInteger(row.place) && positiveInteger(row.worldRank) && positiveInteger(row.shooterId)
    && Number.isInteger(row.rating) && Number.isInteger(row.matches) && row.matches >= 0
    && (row.change === undefined || row.change === null || Number.isInteger(row.change))
    && shortText(row.firstName) && typeof row.lastName === 'string' && row.lastName.length <= 80;
  if (!ok) throw new Error(`ipscelo ${label}: unexpected row ${JSON.stringify(row).slice(0, 200)}`);
}

export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.divisions)) {
    throw new Error('ranking snapshot must have a divisions array');
  }
  const known = new Map(HANDGUN_DIVISIONS.map((division) => [division.id, division.name]));
  for (const division of snapshot.divisions) {
    if (!known.has(division.id) || !Array.isArray(division.rows)) throw new Error(`ranking snapshot: bad division ${division?.id}`);
    for (const row of division.rows) validateRow(row, division.name);
  }
  if (snapshot.fetchedAt !== undefined && Number.isNaN(Date.parse(snapshot.fetchedAt))) {
    throw new Error('ranking snapshot: fetchedAt must be a date');
  }
  return snapshot;
}

// /api/statistics carries "ipscelo_last_elo" (unix seconds); its nesting is
// not documented, so look for the key anywhere in the response.
export function findLastElo(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  if (Object.hasOwn(value, 'ipscelo_last_elo')) {
    const stamp = Number(value.ipscelo_last_elo);
    return Number.isFinite(stamp) && stamp > 0 ? stamp : null;
  }
  for (const child of Object.values(value)) {
    const found = findLastElo(child, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

// Returns the snapshot to publish and a short note on how it was obtained.
// Never throws: any failure falls back to the live copy, then the repo copy.
export async function refreshRanking({ fetchImpl = fetch, fallback, previousUrl = PREVIOUS_URL, now = () => new Date() } = {}) {
  let previous = null;
  try { previous = validateSnapshot(await getJson(fetchImpl, previousUrl)); }
  catch { previous = null; }
  const keep = previous ?? fallback;
  let lastElo = null;
  try {
    lastElo = findLastElo(await getJson(fetchImpl, `${IPSCELO}/api/statistics`));
  } catch (error) {
    return { snapshot: keep, how: `kept previous ranking (statistics unavailable: ${error.message})` };
  }
  if (previous && lastElo !== null && previous.lastElo === lastElo && previous.version === SNAPSHOT_VERSION) {
    return { snapshot: previous, how: 'unchanged since the last ipscelo Elo run' };
  }
  try {
    const divisions = [];
    for (const division of HANDGUN_DIVISIONS) {
      const url = `${IPSCELO}/api/elorankings?divisionid=${division.id}&rfilter=${KOREA_REGION_FILTER}`;
      divisions.push(normalizeRanking(division, await getJson(fetchImpl, url)));
    }
    const snapshot = { version: SNAPSHOT_VERSION, source: `${IPSCELO}/`, lastElo, fetchedAt: now().toISOString(), divisions };
    return { snapshot: validateSnapshot(snapshot), how: `fetched ${divisions.length} divisions` };
  } catch (error) {
    return { snapshot: keep, how: `kept previous ranking (rankings unavailable: ${error.message})` };
  }
}

export async function readSnapshot(file) {
  try { return validateSnapshot(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) {
    if (error.code === 'ENOENT') return { source: `${IPSCELO}/`, lastElo: null, fetchedAt: undefined, divisions: [] };
    throw error;
  }
}
