// KRPSA's own rating for matches in Korea: domestic live fire and Action Air.
// Results live in one CSV per discipline (data/local/live.csv, data/local/air.csv),
// one row per shooter per match, so a match is added by appending rows.
//
// Method, per discipline and division:
// - Only matches from 2026 on count (KRPSA decision, 2026-12-05).
// - Everyone starts at 1000.
// - Each match compares every pair of shooters in the division. The actual score
//   of a pair follows the gap in match percentage: equal = 0.5, a gap of 20
//   points or more = 1 or 0, linear in between. The expected score is the usual
//   Elo curve. A shooter's change is K × the average of (actual − expected).
// - K is 32, or 48 for a shooter's first 3 rated matches so newcomers settle
//   quickly. Level II matches count 1.5×.
// - DQ rows are left out of the calculation (neither gain nor loss).
// - A division with a single shooter at a match changes nothing.
// - Listed once a shooter has 2 rated matches in the division (live-fire
//   matches are infrequent), or at once after a rated Level II match in Action
//   Air, where Level II matches are held. Hidden after 730 days without a match
//   (counted from the newest match in the file).
// - Visiting shooters (region other than KOR) are rated, so they still count as
//   opponents, but only KOR or blank-region shooters are listed.
// - The same person is followed across matches by shooter_id and by name: rows
//   that share either one are one shooter, which joins name spellings under one
//   member number and a mistyped member number under one name.
// - Shooters named in hidden.txt (by shooter_id) are rated as usual but left
//   out of the published tables.
import { readFile } from 'node:fs/promises';

export const LOCAL_DISCIPLINES = [
  { key: 'live', file: 'live.csv', listAtLevel: null },
  { key: 'air', file: 'air.csv', listAtLevel: 2 },
];
export const RULES = {
  firstDate: '2026-01-01',
  start: 1000,
  k: 32,
  provisionalK: 48,
  provisionalMatches: 3,
  levelWeight: { 1: 1, 2: 1.5 },
  marginPoints: 20,
  minMatches: 2,
  inactiveDays: 730,
  homeRegion: 'KOR',
};
const COLUMNS = ['date', 'match', 'level', 'division', 'shooter_id', 'name', 'percent', 'dq', 'region'];
const REQUIRED = ['date', 'match', 'level', 'division', 'name', 'percent'];

// Small RFC 4180 reader: quoted fields, doubled quotes, CRLF, and Excel's BOM.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^﻿/, '');
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { field += '"'; index++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += char;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

// CSV text → validated result rows. Errors name the line so a hand edit is easy to fix.
export function readResults(text, label = 'results') {
  const [header, ...lines] = parseCsv(text);
  if (!header) return [];
  const names = header.map((cell) => cell.trim().toLowerCase());
  for (const column of REQUIRED) {
    if (!names.includes(column)) throw new Error(`${label}: missing column "${column}"`);
  }
  for (const column of names) {
    if (!COLUMNS.includes(column)) throw new Error(`${label}: unknown column "${column}"`);
  }
  return lines.map((cells, index) => {
    const line = index + 2;
    const value = (column) => (cells[names.indexOf(column)] ?? '').trim();
    const fail = (message) => { throw new Error(`${label} line ${line}: ${message}`); };
    const date = value('date');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) fail(`date must be YYYY-MM-DD, got "${date}"`);
    if (date < RULES.firstDate) fail(`${date} is before ${RULES.firstDate}, when the domestic rankings start`);
    const level = Number(value('level'));
    if (!Object.hasOwn(RULES.levelWeight, level)) fail(`level must be 1 or 2, got "${value('level')}"`);
    const dq = /^(1|y|yes|dq|true)$/i.test(value('dq'));
    const percentText = value('percent').replace(/%$/, '');
    const percent = Number(percentText);
    if (!dq && (percentText === '' || !Number.isFinite(percent) || percent < 0 || percent > 100)) fail(`percent must be 0–100, got "${value('percent')}"`);
    const match = value('match');
    const division = value('division');
    const name = value('name').replace(/\s+/g, ' ');
    if (!match || !division || !name) fail('match, division and name are required');
    if (match.length > 120 || division.length > 40 || name.length > 80) fail('a field is too long');
    const shooterId = value('shooter_id');
    const region = value('region').toUpperCase();
    if (region && !/^[A-Z]{3}$/.test(region)) fail(`region must be a 3-letter code such as KOR, got "${value('region')}"`);
    return { date, match, level, division, shooterId, name, percent: dq ? null : percent, dq, region };
  });
}

// The same person across matches: rows sharing a shooter_id or a name (ignoring
// case, spaces and hyphens) are one shooter. Union-find over both keys.
const nameKey = (name) => `name:${name.toLowerCase().replace(/[\s-]+/g, '')}`;
function identities(rows) {
  const parent = new Map();
  const find = (key) => {
    if (!parent.has(key)) parent.set(key, key);
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(key) !== root) { const next = parent.get(key); parent.set(key, root); key = next; }
    return root;
  };
  for (const row of rows) {
    const name = find(nameKey(row.name));
    if (row.shooterId) {
      const id = find(`id:${row.shooterId}`);
      if (id !== name) parent.set(id, name);
    }
  }
  return { of: (row) => find(nameKey(row.name)), ofId: (id) => find(`id:${id}`) };
}
const expected = (rating, other) => 1 / (1 + 10 ** ((other - rating) / 400));
const actual = (percent, other) => Math.min(1, Math.max(0, 0.5 + (percent - other) / (2 * RULES.marginPoints)));
const DAY = 86_400_000;

export function rateDiscipline(rows, { listAtLevel = null, hidden = [] } = {}) {
  const matches = new Map();
  for (const row of rows) {
    const key = `${row.date}\u0000${row.match}`;
    if (!matches.has(key)) matches.set(key, { date: row.date, match: row.match, level: row.level, rows: [] });
    const match = matches.get(key);
    if (match.level !== row.level) throw new Error(`${row.date} ${row.match}: level differs between rows`);
    match.rows.push(row);
  }
  const ordered = [...matches.values()].sort((left, right) => left.date.localeCompare(right.date) || left.match.localeCompare(right.match));
  const { of: identity, ofId } = identities(rows);
  const hiddenIds = new Set(hidden.map(ofId));
  const divisions = new Map();
  for (const match of ordered) {
    const byDivision = new Map();
    for (const row of match.rows) {
      if (!byDivision.has(row.division)) byDivision.set(row.division, new Map());
      const entrants = byDivision.get(row.division);
      const id = identity(row);
      if (entrants.has(id)) {
        const other = entrants.get(id).name;
        const who = other === row.name ? row.name : `${other} and ${row.name} (linked by name or shooter_id)`;
        throw new Error(`${match.date} ${match.match}: ${who} appears twice in ${row.division}`);
      }
      entrants.set(id, row);
    }
    for (const [divisionName, entrants] of byDivision) {
      if (!divisions.has(divisionName)) divisions.set(divisionName, new Map());
      const shooters = divisions.get(divisionName);
      const rated = [...entrants].filter(([, row]) => !row.dq);
      for (const [id, row] of entrants) {
        const shooter = shooters.get(id) ?? { name: row.name, hidden: hiddenIds.has(id), region: '', rating: RULES.start, matches: 0, last: null, change: 0, topLevel: 0 };
        shooter.name = row.name;
        if (row.region) shooter.region = row.region;
        shooters.set(id, shooter);
      }
      if (rated.length < 2) continue;
      const before = new Map(rated.map(([id]) => [id, shooters.get(id).rating]));
      const changes = rated.map(([id, row]) => {
        let sum = 0;
        for (const [otherId, other] of rated) {
          if (otherId === id) continue;
          sum += actual(row.percent, other.percent) - expected(before.get(id), before.get(otherId));
        }
        const shooter = shooters.get(id);
        const k = (shooter.matches < RULES.provisionalMatches ? RULES.provisionalK : RULES.k) * RULES.levelWeight[match.level];
        return [id, (k * sum) / (rated.length - 1)];
      });
      for (const [id, change] of changes) {
        const shooter = shooters.get(id);
        shooter.rating += change;
        shooter.matches += 1;
        shooter.last = match.date;
        shooter.change = change;
        shooter.topLevel = Math.max(shooter.topLevel, match.level);
      }
    }
  }
  const newest = ordered.at(-1)?.date ?? null;
  const cutoff = newest ? Date.parse(`${newest}T00:00:00Z`) - RULES.inactiveDays * DAY : 0;
  const home = (shooter) => !shooter.hidden && (!shooter.region || shooter.region === RULES.homeRegion);
  const qualifies = (shooter) => shooter.matches >= RULES.minMatches || (listAtLevel !== null && shooter.topLevel >= listAtLevel);
  const result = [];
  for (const [name, shooters] of divisions) {
    const listed = [...shooters.values()]
      .filter((shooter) => home(shooter) && qualifies(shooter) && Date.parse(`${shooter.last}T00:00:00Z`) >= cutoff)
      .sort((left, right) => right.rating - left.rating || left.name.localeCompare(right.name));
    const rows = listed.map((shooter, index) => ({
      place: index + 1,
      name: shooter.name,
      rating: Math.round(shooter.rating),
      matches: shooter.matches,
      lastMatch: shooter.last,
      change: Math.round(shooter.change),
    }));
    // Only exactly equal ratings share a place; two that merely round alike keep their order.
    for (let index = 1; index < rows.length; index++) {
      if (listed[index].rating === listed[index - 1].rating) rows[index].place = rows[index - 1].place;
    }
    const pending = [...shooters.values()].filter((shooter) => home(shooter) && shooter.matches > 0 && !qualifies(shooter)).length;
    if (rows.length || pending) result.push({ name, rows, pending });
  }
  result.sort((left, right) => right.rows.length - left.rows.length || left.name.localeCompare(right.name));
  return { matchCount: ordered.length, newestMatch: newest, divisions: result };
}

// hidden.txt: one shooter_id per line; # starts a comment.
export const readHidden = (text) => text.split(/\r?\n/).map((line) => line.replace(/#.*/, '').trim()).filter(Boolean);

export async function readLocalRatings(directory) {
  const ratings = {};
  let hidden = [];
  try { hidden = readHidden(await readFile(`${directory}/hidden.txt`, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const discipline of LOCAL_DISCIPLINES) {
    let text = '';
    try { text = await readFile(`${directory}/${discipline.file}`, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    ratings[discipline.key] = { ...rateDiscipline(readResults(text, discipline.file), { ...discipline, hidden }), listAtLevel: discipline.listAtLevel };
  }
  return ratings;
}
