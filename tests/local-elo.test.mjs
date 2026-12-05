import assert from 'node:assert/strict';
import test from 'node:test';
import { rankingPage } from '../scripts/build.mjs';
import { parseCsv, rateDiscipline, readHidden, readResults, RULES } from '../scripts/local-elo.mjs';

const HEADER = 'date,match,level,division,shooter_id,name,percent,dq';
const csv = (...lines) => [HEADER, ...lines].join('\n');
// Three shooters, three matches, always finishing A > B > C.
const threeMatches = csv(
  '2026-01-10,January Local,1,Production,,Alpha,100,',
  '2026-01-10,January Local,1,Production,,Bravo,90,',
  '2026-01-10,January Local,1,Production,,Charlie,70,',
  '2026-02-14,February Local,1,Production,,Alpha,100,',
  '2026-02-14,February Local,1,Production,,Bravo,85,',
  '2026-02-14,February Local,1,Production,,Charlie,75,',
  '2026-03-21,March Local,1,Production,,Alpha,100,',
  '2026-03-21,March Local,1,Production,,Bravo,92,',
  '2026-03-21,March Local,1,Production,,Charlie,60,',
);

test('reads quoted CSV fields, CRLF line ends and an Excel BOM', () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n'), [['a', 'b'], ['x, y', 'say "hi"']]);
});

test('validates result rows and names the offending line', () => {
  const rows = readResults(csv('2026-01-10,Local,1,Production,KOR-12,홍 길동,87.5%,'));
  assert.equal(rows[0].percent, 87.5);
  assert.equal(rows[0].shooterId, 'KOR-12');
  assert.throws(() => readResults(csv('2026-1-10,Local,1,Production,,A,90,')), /line 2: date/);
  assert.throws(() => readResults(csv('2025-12-28,Local,1,Production,,A,90,')), /line 2: 2025-12-28 is before 2026-01-01/);
  assert.throws(() => readResults(csv('2026-01-10,Local,3,Production,,A,90,')), /level must be 1 or 2/);
  assert.throws(() => readResults(csv('2026-01-10,Local,1,Production,,A,120,')), /percent/);
  assert.throws(() => readResults('date,match,level,division,name\n'), /missing column "percent"/);
  assert.equal(readResults(HEADER).length, 0);
  assert.equal(readResults(csv('2026-01-10,Local,1,Production,,A,,DQ'))[0].dq, true);
});

test('ranks consistent finishers in order and lists them after two matches', () => {
  const { divisions, matchCount, newestMatch } = rateDiscipline(readResults(threeMatches));
  assert.equal(matchCount, 3);
  assert.equal(newestMatch, '2026-03-21');
  const [production] = divisions;
  assert.deepEqual(production.rows.map((row) => row.name), ['Alpha', 'Bravo', 'Charlie']);
  assert.ok(production.rows[0].rating > RULES.start && production.rows[2].rating < RULES.start);
  assert.deepEqual(production.rows.map((row) => row.matches), [3, 3, 3]);
  const oneMatch = rateDiscipline(readResults(threeMatches.split('\n').slice(0, 4).join('\n')));
  assert.equal(oneMatch.divisions[0].rows.length, 0);
  assert.equal(oneMatch.divisions[0].pending, 3);
  const twoMatches = rateDiscipline(readResults(threeMatches.split('\n').slice(0, 7).join('\n')));
  assert.equal(twoMatches.divisions[0].rows.length, 3);
});

test('Action Air lists a shooter straight after a Level II match; live fire waits for two matches', () => {
  const rows = readResults(csv('2026-05-10,Korea Open,2,Production,,Alpha,100,', '2026-05-10,Korea Open,2,Production,,Bravo,80,'));
  assert.equal(rateDiscipline(rows, { listAtLevel: 2 }).divisions[0].rows.length, 2);
  assert.equal(rateDiscipline(rows).divisions[0].rows.length, 0);
  const dq = readResults(csv('2026-05-10,Korea Open,2,Production,,Alpha,100,', '2026-05-10,Korea Open,2,Production,,Bravo,,DQ'));
  assert.equal(rateDiscipline(dq, { listAtLevel: 2 }).divisions.length, 0, 'a DQ or lone entry is not rated, so not listed');
});

test('a bigger percentage gap and a Level II match both move ratings further', () => {
  const one = (gap, level = 1) => rateDiscipline(readResults(csv(
    `2026-01-10,M,${level},Open,,A,100,`, `2026-01-10,M,${level},Open,,B,${100 - gap},`,
    `2026-02-10,M2,1,Open,,A,100,`, `2026-02-10,M2,1,Open,,B,${100 - gap},`,
    `2026-03-10,M3,1,Open,,A,100,`, `2026-03-10,M3,1,Open,,B,${100 - gap},`,
  ))).divisions[0].rows[0].rating;
  assert.ok(one(20) > one(5));
  assert.ok(one(20, 2) > one(20, 1));
  assert.equal(one(0), RULES.start);
});

test('DQ rows and lone shooters change nothing; ids keep a renamed shooter together', () => {
  const result = rateDiscipline(readResults(csv(
    '2026-01-10,M1,1,Standard,7,Kim A,100,', '2026-01-10,M1,1,Standard,8,Lee B,80,', '2026-01-10,M1,1,Standard,9,Park C,,DQ',
    '2026-02-10,M2,1,Standard,7,Kim A,100,', '2026-02-10,M2,1,Classic,8,Lee B,100,',
    '2026-03-10,M3,1,Standard,7,Kim Alpha,100,', '2026-03-10,M3,1,Standard,8,Lee B,90,',
    '2026-04-10,M4,1,Standard,7,Kim Alpha,95,', '2026-04-10,M4,1,Standard,8,Lee B,100,',
  )));
  const standard = result.divisions.find((division) => division.name === 'Standard');
  assert.deepEqual(standard.rows.map((row) => [row.name, row.matches]), [['Kim Alpha', 3], ['Lee B', 3]]);
  assert.ok(standard.rows[1].change > 0, 'Lee B gained at the last match');
  assert.equal(result.divisions.find((division) => division.name === 'Classic'), undefined);
});

test('shooters drop off after two years without a match', () => {
  const rows = readResults(threeMatches + '\n' + [
    '2028-06-01,Comeback,1,Production,,Alpha,100,', '2028-06-01,Comeback,1,Production,,Delta,80,',
  ].join('\n'));
  const names = rateDiscipline(rows).divisions[0].rows.map((row) => row.name);
  assert.deepEqual(names, ['Alpha']);
});

test('rejects the same shooter twice in one division of one match', () => {
  assert.throws(() => rateDiscipline(readResults(csv('2026-01-10,M,1,Open,,A,100,', '2026-01-10,M,1,Open,,A,90,'))), /appears twice/);
});

test('ranking page shows local tables when there is data and "coming soon" when there is none', () => {
  const homepage = '<!doctype html><html><head></head><body><header class="header"><nav></nav></header><main></main><footer></footer></body></html>';
  const live = rateDiscipline(readResults(threeMatches.replace(/Alpha/g, '<b>Alpha</b>')));
  const page = rankingPage(homepage, { divisions: [] }, { live, air: rateDiscipline([]) });
  assert.match(page, /id="panel-local"[\s\S]*실탄 국내 랭킹<\/h2>[\s\S]*프로덕션 디비전[\s\S]*&lt;b&gt;Alpha&lt;\/b&gt;/);
  assert.match(page, /2026\.03\.21 매치까지 반영 · 매치 3회/);
  assert.match(page, /id="panel-air"[\s\S]*COMING SOON[\s\S]*액션에어 랭킹을 준비하고 있습니다/);
  assert.doesNotMatch(page, /<b>Alpha/);
});

test('only exactly equal ratings share a place', () => {
  const rows = readResults(csv('2026-05-10,Open L2,2,Standard,,A,100,', '2026-05-10,Open L2,2,Standard,,B,99.5,', '2026-05-10,Open L2,2,Standard,,C,99.5,', '2026-05-10,Open L2,2,Standard,,D,60,'));
  const listed = rateDiscipline(rows, { listAtLevel: 2 }).divisions[0].rows;
  assert.deepEqual(listed.map((row) => [row.name, row.place]), [['A', 1], ['B', 2], ['C', 2], ['D', 4]]);
});

test('one shooter across name spellings under a member id and a mistyped id under one name', () => {
  const rows = readResults(csv(
    '2026-01-10,M1,1,Production,aa,Min Yeon Bak,100,', '2026-01-10,M1,1,Production,bb,Sang Hyun Park,80,',
    '2026-02-10,M2,1,Production,aa,Minyeon Bak,100,', '2026-02-10,M2,1,Production,cc,Sang-Hyun Park,80,',
    '2026-03-10,M3,1,Production,cc,Sanghyun Park,90,', '2026-03-10,M3,1,Production,,Minyeon BAK,100,',
  ));
  const listed = rateDiscipline(rows).divisions[0].rows;
  assert.deepEqual(listed.map((row) => [row.name, row.matches]), [['Minyeon BAK', 3], ['Sanghyun Park', 3]]);
  assert.throws(() => rateDiscipline(readResults(csv('2026-01-10,M,1,Open,aa,Kim A,100,', '2026-01-10,M,1,Open,aa,Kim Alpha,90,'))), /Kim A and Kim Alpha .*appears twice/);
});

test('visiting shooters are rated as opponents but only KOR or blank regions are listed', () => {
  const withRegion = (...lines) => [`${HEADER},region`, ...lines].join('\n');
  const rows = readResults(withRegion(
    '2026-01-10,M1,1,Open,,Alpha,100,,KOR', '2026-01-10,M1,1,Open,,Wang,95,,CHN', '2026-01-10,M1,1,Open,,Bravo,70,,',
    '2026-02-10,M2,1,Open,,Alpha,100,,KOR', '2026-02-10,M2,1,Open,,Wang,95,,CHN', '2026-02-10,M2,1,Open,,Bravo,70,,',
    '2026-03-10,M3,1,Open,,Charlie,60,,kor', '2026-03-10,M3,1,Open,,Delta,60,,USA',
  ));
  const [open] = rateDiscipline(rows).divisions;
  assert.deepEqual(open.rows.map((row) => row.name), ['Alpha', 'Bravo']);
  assert.equal(open.pending, 1, 'Charlie waits for a second match; Delta is not counted');
  assert.throws(() => readResults(withRegion('2026-01-10,M,1,Open,,A,90,,Korea')), /region must be a 3-letter code/);
});

test('hidden shooters still move other ratings but are left out of the table', () => {
  const rows = readResults(csv(
    '2026-01-10,M1,1,Open,aa,Alpha,100,', '2026-01-10,M1,1,Open,bb,Bravo,90,', '2026-01-10,M1,1,Open,,Charlie,60,',
    '2026-02-10,M2,1,Open,aa,Alpha,100,', '2026-02-10,M2,1,Open,,Bravo,90,', '2026-02-10,M2,1,Open,,Charlie,60,',
  ));
  const all = rateDiscipline(rows).divisions[0].rows;
  const hidden = rateDiscipline(rows, { hidden: readHidden('# comment\nbb  # Bravo\n\n') }).divisions[0].rows;
  assert.deepEqual(hidden.map((row) => [row.place, row.name]), [[1, 'Alpha'], [2, 'Charlie']]);
  assert.equal(hidden[0].rating, all[0].rating, 'ratings are the same with or without hiding');
  assert.equal(rateDiscipline(rows, { hidden: ['bb'] }).divisions[0].pending, 0);
});
