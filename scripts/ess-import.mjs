// Adds one ESS match export (.ess: a zip of JSON files) to data/local/live.csv
// or data/local/air.csv.
//
//   npm run import-ess -- path/to/match.ess            add the match
//   npm run import-ess -- path/to/match.ess --replace  re-import a corrected export
//
// Only what the ranking needs leaves the export: date, match name, level,
// division, name, division match percentage and DQ. Contact details, birth
// dates and other personal fields in shooters.json are never read out. The
// IPSC member id is kept only as a short one-way hash, enough to link the same
// shooter across matches without publishing the id itself.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { readResults } from './local-elo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const NEEDED = ['match.json', 'shooters.json', 'results.json'];
const HEADER = 'date,match,level,division,shooter_id,name,percent,dq';

// Minimal zip reader (stored and deflate entries), enough for ESS exports.
export function readZip(buffer) {
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new Error('not a zip file (is this an .ess export?)');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let entry = 0; entry < count; entry++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (!NEEDED.includes(name)) continue;
    if (size > MAX_ENTRY_BYTES) throw new Error(`${name} is too large`);
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`damaged zip entry ${name}`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + compressed);
    if (method === 0) files[name] = data;
    else if (method === 8) files[name] = inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
    else throw new Error(`${name} uses an unsupported zip method ${method}`);
  }
  return files;
}

// ESS stores names as typed at registration ("kyungmun", "TAEHYUN"); show
// all-lower or all-upper Latin words in title case and leave anything else.
export function tidyName(given, family) {
  const word = (part) => (/^[A-Za-z]+$/.test(part) && (part === part.toLowerCase() || part === part.toUpperCase())
    ? part[0].toUpperCase() + part.slice(1).toLowerCase()
    : part);
  const tidy = (value) => String(value ?? '').trim().split(/\s+/).map((piece) => piece.split('-').map(word).join('-')).join(' ');
  return `${tidy(given)} ${tidy(family)}`.replace(/\s+/g, ' ').trim();
}

export const shooterKey = (memberId) => (memberId ? createHash('sha256').update(`krpsa-ranking:${String(memberId).trim().toUpperCase()}`).digest('hex').slice(0, 12) : '');

function discipline(match) {
  const type = `${match.firearmType?.name ?? ''} ${match.firearmType?.abbrev ?? ''}`;
  if (/action air|\bAAH\b/i.test(type)) return 'air';
  if (/^\s*handgun\b/i.test(type) || /\bHG\b/.test(type)) return 'live';
  throw new Error(`unsupported firearm type "${type.trim()}": only handgun and Action Air matches are ranked`);
}

// Parsed export files → { discipline, rows } in the results CSV shape.
export function essToRows(files) {
  const parse = (name) => {
    if (!files[name]) throw new Error(`export has no ${name}`);
    return JSON.parse(Buffer.from(files[name]).toString('utf8'));
  };
  const match = parse('match.json');
  const shooters = new Map(parse('shooters.json').map((shooter) => [shooter.shooterId, shooter]));
  const results = parse('results.json');
  const date = String(match.dateStart ?? '').slice(0, 10);
  const title = String(match.title ?? '').replace(/\s*\[Imported[^\]]*\]\s*$/i, '').trim();
  const level = Number(match.level);
  const base = (shooter) => ({
    date, match: title, level,
    division: String(shooter.division?.name ?? '').replace(/^Air\s+/i, '').trim(),
    shooter_id: shooterKey(shooter.ipscMemberId),
    name: tidyName(shooter.givenName, shooter.familyName),
  });
  const rows = [];
  const seen = new Set();
  for (const result of results.overall ?? []) {
    const shooter = shooters.get(result.shooter);
    if (!shooter) throw new Error(`results name unknown shooter ${result.shooter}`);
    seen.add(result.shooter);
    rows.push({ ...base(shooter), percent: Math.round(result.percentage * 10_000) / 10_000, dq: '' });
  }
  for (const shooter of shooters.values()) {
    if (seen.has(shooter.shooterId) || shooter.absentAt) continue;
    if (shooter.disqualify || shooter.disqualifiedAt) rows.push({ ...base(shooter), percent: '', dq: 'DQ' });
  }
  return { discipline: discipline(match), date, match: title, level, rows };
}

const csvField = (value) => {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const toCsvLine = (row) => HEADER.split(',').map((column) => csvField(row[column] ?? '')).join(',');

// Existing CSV text + imported match → new CSV text. Refuses a second copy of
// the same match unless replace is set, so an accidental re-run changes nothing.
export function mergeMatch(existing, imported, { replace = false } = {}) {
  const lines = existing.replace(/^﻿/, '').split(/\r?\n/).filter((line) => line.trim() !== '');
  if (!lines.length) lines.push(HEADER);
  if (lines[0].trim().toLowerCase() !== HEADER) throw new Error(`unexpected header: ${lines[0]}`);
  const current = readResults(lines.join('\n'));
  const same = (row) => row.date === imported.date && row.match === imported.match;
  if (current.some(same) && !replace) throw new Error(`${imported.date} ${imported.match} is already in the file (use --replace to re-import it)`);
  const kept = [lines[0], ...lines.slice(1).filter((_, index) => !same(current[index]))];
  const text = `${[...kept, ...imported.rows.map(toCsvLine)].join('\n')}\n`;
  readResults(text);
  return text;
}

async function main(args) {
  const file = args.find((arg) => !arg.startsWith('--'));
  if (!file) throw new Error('usage: npm run import-ess -- path/to/match.ess [--replace]');
  const imported = essToRows(readZip(await readFile(file)));
  const target = path.join(ROOT, 'data', 'local', `${imported.discipline}.csv`);
  let existing = '';
  try { existing = await readFile(target, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(target, mergeMatch(existing, imported, { replace: args.includes('--replace') }));
  const dq = imported.rows.filter((row) => row.dq).length;
  console.log(`${path.relative(ROOT, target)}: ${imported.date} ${imported.match} (Level ${imported.level}), ${imported.rows.length - dq} results, ${dq} DQ`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(`Import failed: ${error.message}`); process.exitCode = 1; });
}
