import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { essToRows, mergeMatch, readZip, shooterKey, tidyName, Unsupported } from '../scripts/ess-import.mjs';
import { readResults } from '../scripts/local-elo.mjs';

// Tiny zip writer so the tests need no fixture file: one entry deflated, the rest stored.
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  Object.entries(entries).forEach(([name, text], index) => {
    const raw = Buffer.from(text);
    const method = index === 0 ? 8 : 0;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(method, 10);
    head.writeUInt32LE(data.length, 20); head.writeUInt32LE(raw.length, 24); head.writeUInt16LE(nameBytes.length, 28); head.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(head, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const shooter = (id, given, family, division, extra = {}) => ({
  shooterId: id, givenName: given, familyName: family, division: { name: division },
  ipscMemberId: `KOR${id}`, email: `private${id}@example.com`, phone: '010-0000-0000', birthDate: '1990-01-01',
  region: 'KOR', absentAt: null, disqualify: null, disqualifiedAt: null, ...extra,
});
const exportFiles = (type = { name: 'Action Air Handgun', abbrev: 'AAH' }, date = '2026-09-21 00:00:00') => ({
  'match.json': JSON.stringify({ title: 'Test Match [Imported 2026-09-20 09:21:49]', dateStart: date, level: '2', firearmType: type }),
  'shooters.json': JSON.stringify([
    shooter(1, 'kyungmun', 'nam', 'Air Production'),
    shooter(2, 'SEUNG-JAE', 'LEE', 'Air Production'),
    shooter(3, 'Jeong Woo', 'Eun', 'Air Production', { disqualify: { stage: 1 }, disqualifiedAt: '2026-09-21 01:13:12' }),
    shooter(4, 'No', 'Show', 'Air Production', { absentAt: '2026-09-21 00:00:00' }),
    shooter(5, 'JaeBeom', 'Kim', 'Air Standard', { region: 'PRK' }),
    shooter(6, 'Wei', 'Wang', 'Air Standard', { region: 'CHN' }),
  ]),
  'results.json': JSON.stringify({ overall: [
    { shooter: 2, division: 'AAP', percentage: 100 },
    { shooter: 1, division: 'AAP', percentage: 74.123449 },
    { shooter: 5, division: 'AAS', percentage: 100 },
    { shooter: 6, division: 'AAS', percentage: 88.5 },
  ] }),
  'scores.json': '[]',
});

test('reads stored and deflated zip entries and skips files the import does not need', () => {
  const files = readZip(zip(exportFiles()));
  assert.deepEqual(Object.keys(files).sort(), ['match.json', 'results.json', 'shooters.json']);
  assert.match(files['match.json'].toString(), /Test Match/);
  assert.throws(() => readZip(Buffer.from('not a zip')), /not a zip/);
});

test('turns an ESS export into result rows without any contact details', () => {
  const imported = essToRows(readZip(zip(exportFiles())));
  assert.equal(imported.discipline, 'air');
  assert.equal(imported.match, 'Test Match');
  assert.deepEqual(imported.rows.map((row) => [row.division, row.name, row.percent, row.dq, row.region]), [
    ['Production', 'Seung-Jae Lee', 100, '', 'KOR'],
    ['Production', 'Kyungmun Nam', 74.1234, '', 'KOR'],
    ['Standard', 'JaeBeom Kim', 100, '', 'KOR'],
    ['Standard', 'Wei Wang', 88.5, '', 'CHN'],
    ['Production', 'Jeong Woo Eun', '', 'DQ', 'KOR'],
  ]);
  const text = JSON.stringify(imported);
  assert.doesNotMatch(text, /example\.com|010-|1990-01-01|KOR1/);
  assert.equal(imported.rows[1].shooter_id, shooterKey('KOR1'));
  assert.equal(essToRows(readZip(zip(exportFiles({ name: 'Handgun', abbrev: 'HDG' })))).discipline, 'live');
  assert.throws(() => essToRows(readZip(zip(exportFiles({ name: 'Action Air PCC', abbrev: 'AAP' })))), /not ranked/);
  assert.throws(() => essToRows(readZip(zip(exportFiles({ name: 'Rifle', abbrev: 'RF' })))), /not ranked/);
  assert.throws(() => essToRows(readZip(zip(exportFiles(undefined, '2025-12-28 00:00:00')))), (error) => error instanceof Unsupported && /before 2026/.test(error.message));
});

test('tidies only all-lower or all-upper Latin names', () => {
  assert.equal(tidyName('kyungmun', 'nam'), 'Kyungmun Nam');
  assert.equal(tidyName('SEUNG-JAE', 'LEE'), 'Seung-Jae Lee');
  assert.equal(tidyName('JinHyuk', 'Lee'), 'JinHyuk Lee');
  assert.equal(tidyName('길동', '홍'), '길동 홍');
});

test('appends a match once, refuses a duplicate, and replaces it on request', () => {
  const imported = essToRows(readZip(zip(exportFiles())));
  const first = mergeMatch('', imported);
  assert.equal(readResults(first).length, 5);
  assert.throws(() => mergeMatch(first, imported), /already in the file/);
  const corrected = { ...imported, rows: imported.rows.slice(0, 2) };
  assert.equal(readResults(mergeMatch(first, corrected, { replace: true })).length, 2);
  const other = { ...imported, match: 'Other Match', rows: imported.rows.map((row) => ({ ...row, match: 'Other Match' })) };
  assert.equal(readResults(mergeMatch(first, other)).length, 10);
});
