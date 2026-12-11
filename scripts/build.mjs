import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { isAlias, parseDocument, visit } from 'yaml';
import { displayName, profileUrl, readSnapshot, refreshRanking } from './ipscelo.mjs';
import { readLocalRatings, RULES as LOCAL_RULES } from './local-elo.mjs';

export const LATEST_START = '<!-- latest-announcements:start -->';
export const LATEST_END = '<!-- latest-announcements:end -->';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIELDS = new Set(['title', 'titleEn', 'date', 'summary', 'summaryEn', 'category', 'categoryEn', 'slug', 'draft']);

const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false });
// Do not permit executable schemes, embedded data, or protocol-relative URLs.
markdown.validateLink = (url) => !/^[\s\u0000-\u0020]*\/\//.test(url)
  && !/[\u0000-\u0020\\]/.test(url)
  && (!/^[a-z][a-z\d+.-]*:/i.test(url) || /^(?:https?:|mailto:)/i.test(url));

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function translation(ko, en = ko) {
  return `data-ko="${escapeHtml(ko)}" data-en="${escapeHtml(en)}"`;
}

function fail(file, message) {
  throw new Error(`${file}: ${message}`);
}

function requiredText(data, key, file, maxLength = 300) {
  if (typeof data[key] !== 'string' || !data[key].trim() || data[key].length > maxLength) {
    fail(file, `${key} must be a nonempty string of at most ${maxLength} characters`);
  }
  return data[key].trim();
}

function renderBodies(body, filename) {
  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const codeLines = new Set();
  // Markdown's source maps distinguish actual dividers from examples in code.
  for (const token of markdown.parse(normalized, {})) {
    if (['fence', 'code_block'].includes(token.type) && token.map) {
      for (let line = token.map[0]; line < token.map[1]; line++) codeLines.add(line);
    }
  }
  const dividers = [];
  for (const [line, text] of lines.entries()) {
    if (codeLines.has(line)) continue;
    const marker = text.match(/^ {0,3}<!--\s*lang:\s*([^\s>]+)\s*-->[ \t]*$/);
    if (!marker) continue;
    if (marker[1] !== 'en') fail(filename, 'unsupported body language marker; use <!-- lang:en -->');
    dividers.push(line);
  }
  if (dividers.length > 1) fail(filename, 'use only one <!-- lang:en --> body divider');
  if (!dividers.length) return { html: markdown.render(normalized), htmlEn: null };
  const korean = lines.slice(0, dividers[0]).join('\n');
  const english = lines.slice(dividers[0] + 1).join('\n');
  if (!korean.trim() || !english.trim()) fail(filename, 'both Korean and English Markdown bodies must be nonempty when using <!-- lang:en -->');
  return { html: markdown.render(korean), htmlEn: markdown.render(english) };
}

export function parseAnnouncement(source, filename) {
  const match = source.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) fail(filename, 'start with YAML front matter between --- lines');
  const document = parseDocument(match[1], { schema: 'core', uniqueKeys: true });
  if (document.errors.length || document.warnings.length) {
    fail(filename, `invalid YAML: ${(document.errors[0] || document.warnings[0]).message}`);
  }
  visit(document, (_key, node) => {
    if (isAlias(node)) fail(filename, 'YAML aliases are not supported');
  });
  const data = document.toJS({ maxAliasCount: 0 });
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(filename, 'front matter must be a mapping');
  for (const key of Object.keys(data)) {
    if (!FIELDS.has(key)) fail(filename, `unknown metadata field ${key}`);
  }
  const title = requiredText(data, 'title', filename, 180);
  const summary = requiredText(data, 'summary', filename);
  const date = requiredText(data, 'date', filename, 10);
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    fail(filename, 'date must be a real calendar date in YYYY-MM-DD format');
  }
  const slug = data.slug ?? path.basename(filename, '.md').replace(/^\d{4}-\d{2}-\d{2}-/, '');
  if (typeof slug !== 'string' || slug.length > 100 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    fail(filename, 'slug (or filename) must contain lowercase letters, numbers and single hyphens only');
  }
  if (data.draft !== undefined && typeof data.draft !== 'boolean') fail(filename, 'draft must be true or false');
  const optionalText = (key, fallback) => data[key] === undefined ? fallback : requiredText(data, key, filename);
  const category = optionalText('category', '안내');
  const body = match[2];
  if (!body.trim()) fail(filename, 'Markdown body must not be empty');
  return {
    title, summary, date, slug, category,
    titleEn: optionalText('titleEn', title),
    summaryEn: optionalText('summaryEn', summary),
    categoryEn: optionalText('categoryEn', category === '안내' ? 'Notice' : category),
    draft: data.draft ?? false,
    ...renderBodies(body, filename),
  };
}

export async function readAnnouncements(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const filenames = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')
    && !/^(?:readme|template)\.md$/i.test(entry.name) && !entry.name.startsWith('_'))
    .map((entry) => entry.name).sort();
  const announcements = await Promise.all(filenames.map(async (name) => parseAnnouncement(await readFile(path.join(directory, name), 'utf8'), name)));
  const slugs = new Set();
  for (const announcement of announcements) {
    if (slugs.has(announcement.slug)) fail(directory, `duplicate slug: ${announcement.slug}`);
    slugs.add(announcement.slug);
  }
  return announcements.filter((announcement) => !announcement.draft)
    .sort((left, right) => right.date.localeCompare(left.date) || left.slug.localeCompare(right.slug));
}

export function renderList(announcements, { prefix = '', latest = false } = {}) {
  if (!announcements.length) {
    return `<div class="announcement-empty"><span class="announcement-empty-mark" aria-hidden="true">↗</span><p ${translation('등록된 공지사항이 없습니다.', 'No announcements yet.')}>등록된 공지사항이 없습니다.</p><span ${translation('새로운 협회 소식을 이곳에서 전해 드립니다.', 'Association news will appear here.')}>새로운 협회 소식을 이곳에서 전해 드립니다.</span></div>`;
  }
  const heading = latest ? 'h3' : 'h2';
  return `<ol class="announcement-list${latest ? ' announcement-list--latest' : ''}">\n${announcements.map((announcement) => `<li><a class="announcement-card" href="${prefix}${announcement.slug}/"><div class="announcement-meta"><time datetime="${announcement.date}">${announcement.date.replaceAll('-', '.')}</time><span class="announcement-category" ${translation(announcement.category, announcement.categoryEn)}>${escapeHtml(announcement.category)}</span></div><div class="announcement-copy"><${heading} class="announcement-title" ${translation(announcement.title, announcement.titleEn)}>${escapeHtml(announcement.title)}</${heading}><p class="announcement-summary" ${translation(announcement.summary, announcement.summaryEn)}>${escapeHtml(announcement.summary)}</p></div><span class="announcement-arrow" aria-hidden="true">↗</span></a></li>`).join('\n')}\n</ol>`;
}

export function injectLatest(homepage, announcements) {
  const start = homepage.indexOf(LATEST_START);
  const end = homepage.indexOf(LATEST_END);
  if (start === -1 || end < start || homepage.indexOf(LATEST_START, start + 1) !== -1 || homepage.indexOf(LATEST_END, end + 1) !== -1) {
    throw new Error('index.html must contain exactly one ordered pair of latest-announcements markers');
  }
  return `${homepage.slice(0, start + LATEST_START.length)}\n${renderList(announcements.slice(0, 3), { prefix: 'announcements/', latest: true })}\n${homepage.slice(end)}`;
}

function sharedMarkup(homepage, tag, rootPrefix, current = 'announcements/') {
  const markup = homepage.match(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`))?.[0];
  if (!markup) throw new Error(`index.html must contain a shared ${tag}`);
  return markup.replace(/<[a-z][^>]*>/gi, (element) => {
    const isBackTop = /class="[^"]*\bback-top\b/.test(element);
    const isCurrent = element.match(/\bhref="(?:\.\/)?([^"#]*)"/)?.[1]?.replace(/\/?$/, '/') === current;
    let rewritten = element.replace(/\b(href|src)="([^"]*)"/g, (_match, attribute, url) => {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url) || !url || (isBackTop && url === '#')) return `${attribute}="${url}"`;
      const relative = url === '#' ? '' : url.replace(/^\/?(?:\.\/)?/, '');
      return `${attribute}="${rootPrefix}${relative}"`;
    });
    if (isCurrent) rewritten = rewritten.replace(/>$/, ' aria-current="page">');
    return rewritten;
  });
}

function pageDocument({ homepage, rootPrefix, title, titleEn, description, descriptionEn = description, content, current = 'announcements/', stylesheet = '', bodyClass = 'announcement-page', script = '' }) {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><meta name="theme-color" content="#111317"><link rel="icon" type="image/png" href="${rootPrefix}assets/krpsa-logo.png"><link rel="stylesheet" href="${rootPrefix}style.css"><link rel="stylesheet" href="${rootPrefix}announcements.css">${stylesheet ? `<link rel="stylesheet" href="${rootPrefix}${stylesheet}">` : ''}<script src="${rootPrefix}app.js" defer></script>${script ? `<script src="${rootPrefix}${script}" defer></script>` : ''}</head>
<body class="${bodyClass}" data-title-ko="${escapeHtml(title)}" data-title-en="${escapeHtml(titleEn)}" data-description-ko="${escapeHtml(description)}" data-description-en="${escapeHtml(descriptionEn)}">
<a href="#main" class="skip" data-i18n="skip">본문으로 이동</a>
${sharedMarkup(homepage, 'header', rootPrefix, current)}
<main id="main">${content}</main>
${sharedMarkup(homepage, 'footer', rootPrefix, current)}
</body></html>\n`;
}

function listPage(homepage, announcements) {
  return pageDocument({
    homepage, rootPrefix: '../', title: '공지사항 — KRPSA', titleEn: 'Announcements — KRPSA',
    description: 'KRPSA의 교육, 입회 및 협회 소식을 확인하세요.',
    descriptionEn: 'Explore KRPSA training, membership and association announcements.',
    content: `<section class="announcement-hero"><div class="wrap"><a class="announcement-back" href="../" ${translation('← 홈으로', '← Back to home')}>← 홈으로</a><span class="section-label">KRPSA NEWSROOM</span><h1 ${translation('협회의 소식.\n다음 도전의 시작.', 'Association news.\nYour next chapter.')}>협회의 소식.\n다음 도전의 시작.</h1><p ${translation('교육 안내부터 협회 소식까지, KRPSA의 새로운 이야기를 만나보세요.', 'Training updates and association news, all in one place.')}>교육 안내부터 협회 소식까지, KRPSA의 새로운 이야기를 만나보세요.</p></div></section><section class="announcement-index wrap" aria-labelledby="all-announcements"><div class="announcement-index-heading"><h2 id="all-announcements" ${translation('전체 공지사항', 'All announcements')}>전체 공지사항</h2><span ${translation(`총 ${announcements.length}개`, `${announcements.length} announcement${announcements.length === 1 ? '' : 's'}`)}>총 ${announcements.length}개</span></div>${renderList(announcements)}<div class="announcement-contact"><div><span class="section-label">LET’S CONNECT</span><h2 ${translation('궁금한 점이 있으신가요?', 'Have a question?')}>궁금한 점이 있으신가요?</h2><p ${translation('교육과 입회는 카카오톡 ipsckorea로 문의해 주세요.', 'For training and membership, contact ipsckorea on KakaoTalk.')}>교육과 입회는 카카오톡 ipsckorea로 문의해 주세요.</p></div><a class="inline-link" href="../#contact" ${translation('협회 문의 ↗', 'Contact KRPSA ↗')}>협회 문의 ↗</a></div></section>`,
  });
}

function detailPage(homepage, announcement, announcements) {
  const index = announcements.indexOf(announcement);
  const newer = announcements[index - 1];
  const older = announcements[index + 1];
  const adjacent = (item, ko, en) => item ? `<a href="../${item.slug}/"><span ${translation(ko, en)}>${ko}</span><strong ${translation(item.title, item.titleEn)}>${escapeHtml(item.title)}</strong></a>` : '<span aria-hidden="true"></span>';
  const body = `<div class="announcement-prose" data-announcement-language="ko" lang="ko">${announcement.html}</div>`;
  const englishBody = announcement.htmlEn
    ? `<div class="announcement-prose" data-announcement-language="en" lang="en" hidden>${announcement.htmlEn}</div>`
    : '';
  const fallback = announcement.htmlEn
    ? ''
    : '<p class="announcement-language-note" data-announcement-fallback lang="en" hidden>An English translation is not available for this announcement. The original Korean text is shown below.</p>';
  return pageDocument({
    homepage, rootPrefix: '../../', title: `${announcement.title} — KRPSA`, titleEn: `${announcement.titleEn} — KRPSA`, description: announcement.summary, descriptionEn: announcement.summaryEn,
    content: `<article class="announcement-article wrap"><a class="announcement-back" href="../" ${translation('← 전체 공지사항', '← All announcements')}>← 전체 공지사항</a><header class="announcement-article-header"><div class="announcement-meta"><span class="announcement-category" ${translation(announcement.category, announcement.categoryEn)}>${escapeHtml(announcement.category)}</span><time datetime="${announcement.date}">${announcement.date.replaceAll('-', '.')}</time></div><h1 ${translation(announcement.title, announcement.titleEn)}>${escapeHtml(announcement.title)}</h1><p class="announcement-deck" ${translation(announcement.summary, announcement.summaryEn)}>${escapeHtml(announcement.summary)}</p></header>${fallback}${body}${englishBody}<nav class="announcement-adjacent" aria-label="공지사항 탐색" data-aria-ko="공지사항 탐색" data-aria-en="Announcement navigation">${adjacent(newer, '← 이전 글', '← Previous announcement')}${adjacent(older, '다음 글 →', 'Next announcement →')}</nav><a class="button announcement-all-button" href="../" ${translation('전체 공지사항 보기 →', 'View all announcements →')}>전체 공지사항 보기 →</a></article>`,
  });
}

function koreaDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '.');
}

// Korean page labels for the ipscelo handgun divisions; English keeps ipscelo's own names.
const DIVISION_LABELS = {
  4: '프로덕션', 5: '프로덕션 옵틱스', 1: '오픈', 39: '옵틱스', 2: '스탠다드', 3: '클래식', 6: '리볼버',
};
const divisionLabel = (division) => [
  `${DIVISION_LABELS[division.id] ?? division.name} 디비전`,
  `${division.name} Division`,
];
// Local results name divisions in English as ESS does; the page shows Korean.
const DIVISION_NAMES_KO = {
  production: '프로덕션', 'production optics': '프로덕션 옵틱스', open: '오픈', optics: '옵틱스',
  standard: '스탠다드', classic: '클래식', revolver: '리볼버',
};
const localDivisionLabel = (name) => [
  `${DIVISION_NAMES_KO[name.toLowerCase()] ?? name} 디비전`,
  `${name} Division`,
];
const slug = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'division';
const signed = (value) => (value > 0 ? `+${value}` : value < 0 ? `−${Math.abs(value)}` : '0');
const changeCell = (value) => (Number.isInteger(value)
  ? `<td class="num ranking-change${value > 0 ? ' is-up' : value < 0 ? ' is-down' : ''}">${signed(value)}</td>`
  : '<td class="num ranking-change">–</td>');
const changeHeader = () => `<th scope="col" class="num" ${translation('최근 변동', 'Last change')}>최근 변동</th>`;

const LOCAL_COPY = {
  local: {
    title: ['실탄 국내 랭킹', 'Domestic live-fire ranking'],
    intro: ['국내 공식 실탄 매치 결과로 계산한 KRPSA 자체 ELO 레이팅입니다.', 'KRPSA’s own Elo rating, calculated from the results of official live-fire matches in Korea.'],
    soonTitle: ['실탄 국내 랭킹을 준비하고 있습니다.', 'The domestic live-fire ranking is on its way.'],
    soon: ['국내 공식 실탄 매치 결과로 KRPSA 자체 레이팅을 이곳에 공개할 예정입니다. 국내 매치에 꾸준히 참가할수록 순위가 쌓입니다.', 'KRPSA will publish its own rating here, based on the results of official live-fire matches in Korea. The more local matches you shoot, the more your ranking builds.'],
  },
  air: {
    title: ['액션에어 랭킹', 'Action Air ranking'],
    intro: ['KRPSA 공식 액션에어 매치 결과로 계산한 KRPSA 자체 ELO 레이팅입니다.', 'KRPSA’s own Elo rating, calculated from the results of official KRPSA Action Air matches.'],
    soonTitle: ['액션에어 랭킹을 준비하고 있습니다.', 'The Action Air ranking is on its way.'],
    soon: ['KRPSA 공식 액션에어 매치 결과로 KRPSA 자체 레이팅을 이곳에 공개할 예정입니다. 국내 매치에 꾸준히 참가할수록 순위가 쌓입니다.', 'KRPSA will publish its own rating here, based on the results of official KRPSA Action Air matches. The more local matches you shoot, the more your ranking builds.'],
  },
};

function localPanel(key, data) {
  const copy = LOCAL_COPY[key];
  const text = ([ko, en], tag, attributes = '') => `<${tag}${attributes} ${translation(ko, en)}>${escapeHtml(ko)}</${tag}>`;
  const open = `<div class="ranking-panel" id="panel-${key}" role="tabpanel" aria-labelledby="tab-${key}">`;
  const divisions = (data?.divisions ?? []).filter((division) => division.rows.length);
  if (!divisions.length) {
    return `${open}<div class="ranking-soon"><span class="section-label">COMING SOON</span>${text(copy.soonTitle, 'h2')}${text(copy.soon, 'p')}</div></div>`;
  }
  const id = (division) => `${key}-division-${slug(division.name)}`;
  const chips = divisions.map((division) => `<a href="#${id(division)}">${text(localDivisionLabel(division.name), 'span')}<small ${translation(`${division.rows.length}명`, `${division.rows.length}`)}>${division.rows.length}명</small></a>`).join('');
  const tables = divisions.map((division) => {
    const countKo = `등재 ${division.rows.length}명${division.pending ? ` · 등재 대기 ${division.pending}명` : ''}`;
    const countEn = `${division.rows.length} listed${division.pending ? ` · ${division.pending} pending` : ''}`;
    return `<section class="ranking-division" id="${id(division)}" aria-labelledby="${id(division)}-title"><div class="ranking-division-heading">${text(localDivisionLabel(division.name), 'h3', ` id="${id(division)}-title"`)}<span ${translation(countKo, countEn)}>${countKo}</span></div><div class="ranking-table-wrap"><table class="ranking-table"><thead><tr><th scope="col" ${translation('순위', 'Rank')}>순위</th><th scope="col" ${translation('이름', 'Name')}>이름</th><th scope="col" class="num" ${translation('ELO 레이팅', 'Elo rating')}>ELO 레이팅</th>${changeHeader()}<th scope="col" class="num ranking-optional" ${translation('참가 매치', 'Matches')}>참가 매치</th><th scope="col" class="num ranking-optional" ${translation('최근 참가', 'Last match')}>최근 참가</th></tr></thead><tbody>${division.rows.map((row) => `<tr${row.place <= 3 ? ` class="ranking-podium ranking-podium--${row.place}"` : ''}><td class="ranking-place">${row.place}</td><td class="ranking-name">${escapeHtml(row.name)}</td><td class="num ranking-rating">${row.rating.toLocaleString('en-US')}</td>${changeCell(row.change)}<td class="num ranking-optional">${row.matches}</td><td class="num ranking-optional">${row.lastMatch.replaceAll('-', '.')}</td></tr>`).join('')}</tbody></table></div></section>`;
  }).join('');
  const through = data.newestMatch.replaceAll('-', '.');
  const updatedKo = `${through} 매치까지 반영 · 매치 ${data.matchCount}회`;
  const updatedEn = `Matches through ${through} · ${data.matchCount} matches`;
  const level2 = String(LOCAL_RULES.levelWeight[2]);
  const since = LOCAL_RULES.firstDate.slice(0, 4);
  const listKo = data.listAtLevel
    ? `한 디비전에서 ${LOCAL_RULES.minMatches}회 이상 참가하거나 레벨 ${data.listAtLevel} 매치에 한 번 참가하면 순위에 오릅니다.`
    : `한 디비전에서 ${LOCAL_RULES.minMatches}회 이상 참가하면 순위에 오릅니다.`;
  const listEn = data.listAtLevel
    ? `Shooters appear in the ranking after ${LOCAL_RULES.minMatches} matches in a division, or after a single Level ${'I'.repeat(data.listAtLevel)} match.`
    : `Shooters appear in the ranking after ${LOCAL_RULES.minMatches} matches in a division.`;
  const methodKo = `${since}년 매치부터 반영합니다. ELO는 순위만이 아니라 상대의 실력까지 따지는 레이팅입니다. 모든 선수는 ${LOCAL_RULES.start}점에서 시작하고, 매치마다 같은 디비전 선수끼리 매치 퍼센트를 비교해 점수가 오르내립니다. 레이팅이 높은 선수를 앞서면 많이 오르고, 낮은 선수에게 뒤지면 많이 내려갑니다. 레벨 2 매치는 ${level2}배로 반영됩니다. ${listKo}`;
  const methodEn = `Matches from ${since} on are counted. Elo is a rating that weighs not just where you finish but how strong the shooters you beat are. Everyone starts at ${LOCAL_RULES.start}, and at each match shooters in the same division are compared on match percentage. Beating a higher-rated shooter gains more; finishing behind a lower-rated one costs more. Level II matches count ${level2}×. ${listEn}`;
  const correctionsKo = '결과 정정이나 이 페이지에서 본인 기록 게시를 희망하지 않을 경우 Regional Director에게 요청 바랍니다.';
  const correctionsEn = 'For corrections, or if you would rather not have your results shown on this page, please ask the Regional Director.';
  return `${open}<div class="ranking-intro"><div>${text(copy.title, 'h2')}${text(copy.intro, 'p')}</div><span class="ranking-updated" ${translation(updatedKo, updatedEn)}>${escapeHtml(updatedKo)}</span></div><nav class="ranking-divisions" aria-label="디비전" data-aria-ko="디비전" data-aria-en="Divisions">${chips}</nav>${tables}<aside class="ranking-notes"><div><span class="section-label">HOW IT WORKS</span><p ${translation(methodKo, methodEn)}>${escapeHtml(methodKo)}</p></div><div><span class="section-label">CORRECTIONS</span><p ${translation(correctionsKo, correctionsEn)}>${escapeHtml(correctionsKo)}</p></div></aside></div>`;
}

export function rankingPage(homepage, snapshot, local = {}) {
  const divisions = snapshot.divisions.filter((division) => division.rows.length);
  const updated = koreaDate(snapshot.fetchedAt);
  const eloRun = snapshot.lastElo ? koreaDate(snapshot.lastElo * 1000) : null;
  const number = (value) => value.toLocaleString('en-US');
  const chips = divisions.map((division) => `<a href="#division-${division.id}"><span ${translation(...divisionLabel(division))}>${escapeHtml(divisionLabel(division)[0])}</span><small ${translation(`${division.rows.length}명`, `${division.rows.length}`)}>${division.rows.length}명</small></a>`).join('');
  const tables = divisions.map((division) => `<section class="ranking-division" id="division-${division.id}" aria-labelledby="division-${division.id}-title"><div class="ranking-division-heading"><h3 id="division-${division.id}-title" ${translation(...divisionLabel(division))}>${escapeHtml(divisionLabel(division)[0])}</h3><span ${translation(`한국 선수 ${division.rows.length}명`, `${division.rows.length} Korean shooter${division.rows.length === 1 ? '' : 's'}`)}>한국 선수 ${division.rows.length}명</span></div><div class="ranking-table-wrap"><table class="ranking-table"><thead><tr><th scope="col" ${translation('순위', 'Rank')}>순위</th><th scope="col" ${translation('이름', 'Name')}>이름</th><th scope="col" class="num" ${translation('ELO 레이팅', 'Elo rating')}>ELO 레이팅</th>${changeHeader()}<th scope="col" class="num ranking-optional" ${translation('세계 순위', 'World rank')}>세계 순위</th><th scope="col" class="num ranking-optional" ${translation('국제대회 출전 횟수', 'International matches')}>국제대회 출전 횟수</th><th scope="col"><span class="visually-hidden" ${translation('ipscelo 프로필', 'ipscelo profile')}>ipscelo 프로필</span></th></tr></thead><tbody>${division.rows.map((row) => `<tr${row.place <= 3 ? ` class="ranking-podium ranking-podium--${row.place}"` : ''}><td class="ranking-place">${row.place}</td><td class="ranking-name">${escapeHtml(displayName(row))}</td><td class="num ranking-rating">${number(row.rating)}</td>${changeCell(row.change)}<td class="num ranking-optional">${number(row.worldRank)}</td><td class="num ranking-optional">${row.matches}</td><td class="ranking-link"><a href="${escapeHtml(profileUrl(row, division.id))}" target="_blank" rel="noopener" aria-label="${escapeHtml(displayName(row))} ipscelo profile"><span class="ranking-link-label">ipscelo </span>↗</a></td></tr>`).join('')}</tbody></table></div></section>`).join('');
  const empty = `<div class="announcement-empty"><span class="announcement-empty-mark" aria-hidden="true">↗</span><p ${translation('랭킹 데이터를 준비하고 있습니다.', 'The ranking is being prepared.')}>랭킹 데이터를 준비하고 있습니다.</p></div>`;
  const updatedKo = [updated && `${updated} 갱신`, eloRun && `ipscelo 계산 ${eloRun}`].filter(Boolean).join(' · ');
  const updatedEn = [updated && `Updated ${updated}`, eloRun && `ipscelo run ${eloRun}`].filter(Boolean).join(' · ');
  return pageDocument({
    homepage, rootPrefix: '../', current: 'ranking/', stylesheet: 'ranking.css', bodyClass: 'announcement-page ranking-page', script: 'ranking.js',
    title: '한국 슈터 랭킹 — KRPSA', titleEn: 'Korea Shooter Ranking — KRPSA',
    description: 'IPSC 국제대회와 국내 매치 성적으로 계산한 한국 실용사격 선수 랭킹입니다.',
    descriptionEn: 'Korean practical shooters ranked on IPSC international matches and matches in Korea.',
    content: `<section class="announcement-hero ranking-hero"><div class="wrap"><a class="announcement-back" href="../" ${translation('← 홈으로', '← Back to home')}>← 홈으로</a><span class="section-label">KOREA SHOOTER RANKING</span><h1 ${translation('한국 슈터 랭킹.\n세계에서, 그리고 국내에서.', 'Korea Shooter Ranking.\nAbroad and at home.')}>한국 슈터 랭킹.\n세계에서, 그리고 국내에서.</h1><p ${translation('IPSC 국제대회와 국내 매치에서 쌓은 한국 선수들의 기록을 디비전별로 소개합니다.', 'Korean shooters, division by division, rated on their results at IPSC international matches and at matches in Korea.')}>IPSC 국제대회와 국내 매치에서 쌓은 한국 선수들의 기록을 디비전별로 소개합니다.</p></div></section>
<section class="ranking wrap" aria-label="랭킹" data-aria-ko="랭킹" data-aria-en="Ranking"><div class="ranking-tabs" role="tablist" aria-label="종목" data-aria-ko="종목" data-aria-en="Discipline"><button type="button" role="tab" id="tab-live" aria-controls="panel-live" aria-selected="true" ${translation('실탄 국제', 'International')}>실탄 국제</button><button type="button" role="tab" id="tab-local" aria-controls="panel-local" aria-selected="false" tabindex="-1" ${translation('실탄 국내', 'Domestic')}>실탄 국내</button><button type="button" role="tab" id="tab-air" aria-controls="panel-air" aria-selected="false" tabindex="-1" ${translation('액션에어', 'Action Air')}>액션에어</button></div>
<div class="ranking-panel" id="panel-live" role="tabpanel" aria-labelledby="tab-live"><div class="ranking-intro"><div><h2 ${translation('실탄 국제 랭킹', 'International live-fire ranking')}>실탄 국제 랭킹</h2><p ${translation('IPSC 레벨 3 이상의 국제 대회 성적을 취득한 대한민국 선수의 국제 ELO 레이팅입니다.', 'International Elo ratings of Korean shooters with results at IPSC Level III and higher matches.')}>IPSC 레벨 3 이상의 국제 대회 성적을 취득한 대한민국 선수의 국제 ELO 레이팅입니다.</p></div>${updatedKo ? `<span class="ranking-updated" ${translation(updatedKo, updatedEn)}>${escapeHtml(updatedKo)}</span>` : ''}</div>${divisions.length ? `<nav class="ranking-divisions" aria-label="디비전" data-aria-ko="디비전" data-aria-en="Divisions">${chips}</nav>${tables}` : empty}
<aside class="ranking-notes"><div><span class="section-label">DATA</span><p ${translation('IPSCELO.COM과의 협업을 통해 계산된 레이팅입니다. IPSC 레벨 3 이상의 국제 대회 결과만 반영되며, 한 디비전에서 최소 3회 이상의 유효한 대회 참가 및 성적 기록이 있어야 등재됩니다. 레벨 4 또는 레벨 5 대회에 참가할 경우 즉시 레이팅이 반영됩니다. 한국 선수가 없는 디비전은 표시되지 않습니다.', 'Ratings calculated in collaboration with ipscelo.com. Only IPSC Level III and higher international matches count, and a shooter needs valid results from at least three matches in a division to be listed. A shooter who competes at a Level IV or Level V match is rated right away. Divisions with no Korean shooters are not shown.')}>IPSCELO.COM과의 협업을 통해 계산된 레이팅입니다. IPSC 레벨 3 이상의 국제 대회 결과만 반영되며, 한 디비전에서 최소 3회 이상의 유효한 대회 참가 및 성적 기록이 있어야 등재됩니다. 레벨 4 또는 레벨 5 대회에 참가할 경우 즉시 레이팅이 반영됩니다. 한국 선수가 없는 디비전은 표시되지 않습니다.</p><a class="inline-link" href="https://ipscelo.com/" target="_blank" rel="noopener">ipscelo.com ↗</a></div><div><span class="section-label">CORRECTIONS</span><p ${translation('이름·결과 정정은 matchresults@ipscelo.com 으로 문의. 이 페이지에서 본인 기록 게시를 희망하지 않을 경우 Regional Director에게 요청 바랍니다.', 'For corrections to a name or result, contact matchresults@ipscelo.com. If you would rather not have your results shown on this page, please ask the Regional Director.')}>이름·결과 정정은 matchresults@ipscelo.com 으로 문의. 이 페이지에서 본인 기록 게시를 희망하지 않을 경우 Regional Director에게 요청 바랍니다.</p><a class="inline-link" href="mailto:matchresults@ipscelo.com">matchresults@ipscelo.com ↗</a></div></aside></div>
${localPanel('local', local.live)}
${localPanel('air', local.air)}</section>`,
  });
}

// Stylesheets and scripts get a content hash in their URL so a browser or CDN
// never pairs a new page with an older cached file (Pages caches for 10 minutes).
const VERSIONED_ASSETS = ['style.css', 'announcements.css', 'ranking.css', 'app.js', 'ranking.js', 'reel.js'];

async function assetVersions(root) {
  const versions = {};
  for (const name of VERSIONED_ASSETS) {
    try { versions[name] = createHash('sha256').update(await readFile(path.join(root, name))).digest('hex').slice(0, 10); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return versions;
}

export function versionAssets(html, versions) {
  return html.replace(/((?:href|src)=")((?:\.\.\/)*)([a-z-]+\.(?:css|js))"/g,
    (match, attribute, prefix, name) => (versions[name] ? `${attribute}${prefix}${name}?v=${versions[name]}"` : match));
}

async function loadRanking(root) {
  const fallback = await readSnapshot(path.join(root, 'data', 'ipscelo-korea.json'));
  if (process.env.IPSCELO_REFRESH !== '1') return fallback;
  const { snapshot, how } = await refreshRanking({ fallback });
  console.log(`Korea ranking: ${how}`);
  return snapshot;
}

export async function buildSite(root = ROOT) {
  const homepage = await readFile(path.join(root, 'index.html'), 'utf8');
  const announcements = await readAnnouncements(path.join(root, 'announcements'));
  // Validate all content and templates before replacing the previous build.
  const home = injectLatest(homepage, announcements);
  const list = listPage(homepage, announcements);
  const details = announcements.map((announcement) => [announcement.slug, detailPage(homepage, announcement, announcements)]);
  const ranking = await loadRanking(root);
  const local = await readLocalRatings(path.join(root, 'data', 'local'));
  const rankingHtml = rankingPage(homepage, ranking, local);
  const versions = await assetVersions(root);
  const stamp = (html) => versionAssets(html, versions);
  const dist = path.join(root, 'dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(path.join(dist, 'announcements'), { recursive: true });
  await mkdir(path.join(dist, 'ranking'), { recursive: true });
  await mkdir(path.join(dist, 'data'), { recursive: true });
  await Promise.all(['assets', 'style.css', 'announcements.css', 'app.js', 'reel.js'].map((name) => cp(path.join(root, name), path.join(dist, name), { recursive: true })));
  // theory/ is the online theory course, built elsewhere and published as is.
  for (const name of ['ranking.css', 'ranking.js', 'theory']) {
    try { await cp(path.join(root, name), path.join(dist, name), { recursive: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // Preserve a custom GitHub Pages domain and other existing public metadata.
  for (const name of ['CNAME', 'robots.txt', 'favicon.ico']) {
    try { await cp(path.join(root, name), path.join(dist, name)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await writeFile(path.join(dist, '.nojekyll'), '');
  await writeFile(path.join(dist, 'index.html'), stamp(home));
  await writeFile(path.join(dist, 'announcements', 'index.html'), stamp(list));
  await writeFile(path.join(dist, 'ranking', 'index.html'), stamp(rankingHtml));
  // The next deploy compares against this copy, so unchanged data costs ipscelo no ranking requests.
  await writeFile(path.join(dist, 'data', 'ipscelo-korea.json'), `${JSON.stringify(ranking, null, 2)}\n`);
  for (const [slug, html] of details) {
    await mkdir(path.join(dist, 'announcements', slug), { recursive: true });
    await writeFile(path.join(dist, 'announcements', slug, 'index.html'), stamp(html));
  }
  return { count: announcements.length, dist };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await buildSite();
    console.log(`Built ${result.count} announcements and the homepage in ${result.dist}`);
  } catch (error) {
    console.error(`Build failed: ${error.message}`);
    process.exitCode = 1;
  }
}
