import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');

test('START HERE leads to the theory course first, then the Action Air starter course', async () => {
  const home = await read('index.html');
  const start = home.slice(home.indexOf('training-intro--start'), home.indexOf('class="training-steps"'));
  assert.match(start, /href="theory\/" class="start-card start-card--primary"[\s\S]*IPSC 입문 이론 과정[\s\S]*IPSC에 입문하기 위해 익혀야 하는 기초 이론 과정입니다\./);
  assert.match(start, /href="#contact" class="start-card"[\s\S]*Action Air[\s\S]*처음 시작하는 분들을 위한 입문\s+코스입니다\./);
  const app = await read('app.js');
  for (const key of ['startHereLead', 'theoryCourseTitle', 'theoryCourseBody', 'theoryCourseCta', 'airTrainingBody', 'airTrainingCta']) {
    assert.match(start, new RegExp(`data-i18n="${key}"`));
    assert.match(app, new RegExp(`\\b${key}:`), `${key} has English copy`);
  }
});

test('the published theory course points at its address on ipsckorea.co.kr', async () => {
  const course = await read('theory/index.html');
  assert.match(course, /<meta property="og:url" content="https:\/\/ipsckorea\.co\.kr\/theory\/">/);
  assert.doesNotMatch(course, /mlskdude\.github\.io/);
});
