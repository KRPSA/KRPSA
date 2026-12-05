import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSite, LATEST_END, LATEST_START, rankingPage } from '../scripts/build.mjs';
import { findLastElo, HANDGUN_DIVISIONS, normalizeRanking, refreshRanking, SNAPSHOT_VERSION, validateSnapshot } from '../scripts/ipscelo.mjs';

// Two rows in the exact shape /api/elorankings returned on 2026-12-04 (trimmed).
const apiRow = (overrides) => ({
  id: 1, divisionid: 4, rank: 1978, num_contests: 3, display_rating: 1639, max_rating: 1639, last_change: 83, calcrank: 1,
  'shooters.id': 39073, 'shooters.firstname': 'Seunghwan', 'shooters.lastname': 'Oh',
  'shooters.profile_text': 'Swan', 'shooters.ig': 'https://www.instagram.com/x',
  'regions.regionalpha3': 'KOR', 'categories.name': 'Overall', ...overrides,
});
const apiResponse = { total: 2, rows: [
  apiRow({ rank: 3189, calcrank: 2, display_rating: 1448, 'shooters.id': 25435, 'shooters.firstname': 'Kim', 'shooters.lastname': 'Tae Wuk', 'categories.name': 'Senior' }),
  apiRow({}),
] };
const production = HANDGUN_DIVISIONS.find((division) => division.id === 4);

test('normalizes an ipscelo ranking to the agreed fields only, sorted by Korean place', () => {
  const division = normalizeRanking(production, apiResponse);
  assert.deepEqual(division.rows.map((row) => row.place), [1, 2]);
  assert.deepEqual(Object.keys(division.rows[0]).sort(), ['change', 'firstName', 'lastName', 'matches', 'place', 'rating', 'shooterId', 'worldRank']);
  assert.equal(division.rows[1].change, 83);
  assert.equal(normalizeRanking(production, { rows: [apiRow({ last_change: null })] }).rows[0].change, null);
  assert.throws(() => normalizeRanking(production, { rows: [apiRow({ last_change: 'x' })] }), /unexpected row/);
  assert.equal(division.rows[1].firstName, 'Kim');
  assert.throws(() => normalizeRanking(production, { rows: [apiRow({ calcrank: 'x' })] }), /unexpected row/);
  assert.throws(() => normalizeRanking(production, {}), /no rows/);
});

test('finds the last Elo run timestamp wherever statistics nests it', () => {
  assert.equal(findLastElo({ ipscelo_last_elo: '1764800000' }), 1764800000);
  assert.equal(findLastElo([{ rows: [{ ipscelo_last_elo: 1764800000 }] }]), 1764800000);
  assert.equal(findLastElo({ other: 1 }), null);
});

function fakeFetch(routes, calls) {
  return async (url) => {
    calls.push(url);
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body };
  };
}
const statsUrl = 'https://ipscelo.com/api/statistics';
const previousUrl = 'https://example.test/data/ipscelo-korea.json';
const fallback = { source: 'x', lastElo: null, divisions: [] };

test('reuses the live copy and makes no ranking requests when the Elo run is unchanged', async () => {
  const previous = validateSnapshot({ version: SNAPSHOT_VERSION, lastElo: 100, fetchedAt: '2026-12-01T00:00:00Z', divisions: [normalizeRanking(production, apiResponse)] });
  const calls = [];
  const result = await refreshRanking({ fetchImpl: fakeFetch({ [previousUrl]: previous, [statsUrl]: { ipscelo_last_elo: 100 } }, calls), fallback, previousUrl });
  assert.equal(result.snapshot, previous);
  assert.deepEqual(calls, [previousUrl, statsUrl]);
});

test('refetches once when the live copy predates the current snapshot format', async () => {
  const previous = { lastElo: 100, fetchedAt: '2026-12-01T00:00:00Z', divisions: [] };
  const routes = { [previousUrl]: previous, [statsUrl]: { ipscelo_last_elo: 100 } };
  for (const division of HANDGUN_DIVISIONS) routes[`https://ipscelo.com/api/elorankings?divisionid=${division.id}&rfilter=57`] = division.id === 4 ? apiResponse : { total: 0, rows: [] };
  const calls = [];
  const result = await refreshRanking({ fetchImpl: fakeFetch(routes, calls), fallback, previousUrl });
  assert.equal(calls.filter((url) => url.includes('elorankings')).length, HANDGUN_DIVISIONS.length);
  assert.equal(result.snapshot.version, SNAPSHOT_VERSION);
  assert.equal(result.snapshot.divisions.find((division) => division.id === 4).rows[0].change, 83);
});

test('fetches every handgun division with the Korea filter after a new Elo run', async () => {
  const routes = { [statsUrl]: { ipscelo_last_elo: 200 } };
  for (const division of HANDGUN_DIVISIONS) routes[`https://ipscelo.com/api/elorankings?divisionid=${division.id}&rfilter=57`] = division.id === 4 ? apiResponse : { total: 0, rows: [] };
  const calls = [];
  const result = await refreshRanking({ fetchImpl: fakeFetch(routes, calls), fallback, previousUrl, now: () => new Date('2026-12-04T00:00:00Z') });
  assert.equal(calls.filter((url) => url.includes('elorankings')).length, HANDGUN_DIVISIONS.length);
  assert.ok(calls.every((url) => !url.includes('elorankings') || url.endsWith('&rfilter=57')));
  assert.equal(result.snapshot.lastElo, 200);
  assert.equal(result.snapshot.divisions.find((division) => division.id === 4).rows.length, 2);
});

test('keeps the previous ranking when ipscelo is unreachable', async () => {
  const calls = [];
  const result = await refreshRanking({ fetchImpl: fakeFetch({ [statsUrl]: new Error('offline') }, calls), fallback, previousUrl });
  assert.equal(result.snapshot, fallback);
  assert.match(result.how, /kept previous/);
});

test('renders the ranking page with escaped names, profile links and the agreed notices', () => {
  const homepage = `<!doctype html><html><body><header class="header"><nav><a href="#training">Training</a><a href="ranking/">Ranking</a><a href="announcements/">News</a></nav></header><main>${LATEST_START}${LATEST_END}</main><footer><a class="brand" href="#">Home</a></footer></body></html>`;
  const division = normalizeRanking(production, { rows: [apiRow({ 'shooters.lastname': '<b>Oh</b>' })] });
  const html = rankingPage(homepage, { lastElo: 1764800000, fetchedAt: '2026-12-04T06:00:00Z', divisions: [division, { id: 1, name: 'Open', rows: [] }] });
  assert.match(html, /href="\.\.\/ranking\/" aria-current="page"/);
  assert.doesNotMatch(html, /href="\.\.\/announcements\/" aria-current/);
  assert.match(html, /Seunghwan &lt;b&gt;Oh&lt;\/b&gt;/);
  assert.match(html, /https:\/\/ipscelo\.com\/index\?shooterid=39073&amp;divisionid=4/);
  assert.doesNotMatch(html, /id="division-1"/);
  assert.match(html, /matchresults@ipscelo\.com/);
  assert.match(html, /2026\.12\.04 갱신/);
  assert.doesNotMatch(html, /instagram|Senior|Overall/);
});

test('the build writes the ranking page and its data copy without network access', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'krpsa-ranking-'));
  try {
    await mkdir(path.join(root, 'announcements'));
    await mkdir(path.join(root, 'assets'));
    await mkdir(path.join(root, 'data'));
    await Promise.all(['style.css', 'announcements.css', 'app.js', 'reel.js'].map((name) => writeFile(path.join(root, name), '')));
    await writeFile(path.join(root, 'index.html'), `<!doctype html><html><body><header class="header"><nav><a href="ranking/">Ranking</a></nav></header><main>${LATEST_START}${LATEST_END}</main><footer></footer></body></html>`);
    await writeFile(path.join(root, 'data', 'ipscelo-korea.json'), JSON.stringify({ lastElo: null, fetchedAt: '2026-12-04T06:00:00Z', divisions: [normalizeRanking(production, apiResponse)] }));
    const previous = process.env.IPSCELO_REFRESH;
    delete process.env.IPSCELO_REFRESH;
    try { await buildSite(root); } finally { if (previous !== undefined) process.env.IPSCELO_REFRESH = previous; }
    const page = await readFile(path.join(root, 'dist', 'ranking', 'index.html'), 'utf8');
    const data = JSON.parse(await readFile(path.join(root, 'dist', 'data', 'ipscelo-korea.json'), 'utf8'));
    assert.match(page, /Kim Tae Wuk/);
    assert.equal(data.divisions[0].rows.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the repository snapshot is valid', async () => {
  validateSnapshot(JSON.parse(await readFile(new URL('../data/ipscelo-korea.json', import.meta.url), 'utf8')));
});

test('the ranking page has international, domestic and Action Air tabs', () => {
  const html = rankingPage('<header class="header"><nav><a href="ranking/">Ranking</a></nav></header><footer></footer>', { lastElo: null, divisions: [] });
  for (const id of ['live', 'local', 'air']) {
    assert.match(html, new RegExp(`id="tab-${id}" aria-controls="panel-${id}"`));
    assert.match(html, new RegExp(`id="panel-${id}" role="tabpanel"`));
  }
});

test('asset URLs carry a content hash and the hero crest is not markup', async () => {
  const { versionAssets } = await import('../scripts/build.mjs');
  const html = '<link rel="stylesheet" href="../ranking.css"><script src="../app.js" defer></script><img src="../assets/krpsa-logo.png"><a href="https://example.com/x.js">';
  const out = versionAssets(html, { 'ranking.css': 'abc1234567', 'app.js': 'def7654321' });
  assert.match(out, /href="\.\.\/ranking\.css\?v=abc1234567"/);
  assert.match(out, /src="\.\.\/app\.js\?v=def7654321"/);
  assert.match(out, /src="\.\.\/assets\/krpsa-logo\.png"/);
  assert.match(out, /href="https:\/\/example\.com\/x\.js"/);
  const page = rankingPage('<!doctype html><html><head></head><body><header class="header"><nav></nav></header><main></main><footer></footer></body></html>', { divisions: [] });
  assert.doesNotMatch(page, /ranking-hero-logo|<img[^>]*krpsa-logo/);
});
