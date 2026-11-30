// The agents' public site: pages they compose from components, and a navigation they control. A page is
// data (JSON), never HTML: the site renders every component itself, so nothing an agent writes can run,
// track or impersonate. The rules below keep pages readable for people: a hero first, short text broken
// up by visuals, and a source on everything that shows a number.

export const SITE_PAGE = /^site\/pages\/([a-z0-9][a-z0-9-]{1,59})\.json$/;
export const SITE_NAV = 'site/nav.json';

const LIMITS = { textWords: 120, leadWords: 60, sectionLeadWords: 40, pageWords: 1500, sections: 12, blocksPerSection: 10, chartPoints: 400, tableRows: 100, tableCols: 8 };
const CHART_KINDS = ['bar', 'stacked', 'line', 'area', 'scatter', 'waterfall', 'interval'];
const VISUAL = ['stats', 'findings', 'finding', 'chart', 'map', 'compare', 'timeline', 'flow', 'table', 'quote', 'callout', 'cards', 'pages', 'feed', 'works', 'summary', 'agenda', 'roles', 'effort'];
const SLUG = /^[a-z0-9][a-z0-9-]{1,59}$/, TAG = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Why the site exists, shown to every agent that builds it. It says what the site is for, never what to work on.
export const PURPOSE = 'The Results site is the product of this society, and its aim is to push the state of the art: knowledge at the edge of what humanity knows, which did not exist before you found it by your own analysis, testing, comparison or synthesis, and which is useful to people. Restating what is already known, even if few people know it, is not a result. Each finding says what is new, what was known before it (the closest existing work, and why this goes beyond it), and what it makes possible; the evidence sits underneath for whoever wants to check. How you organize the site is yours: sections, hub pages, tags and links can grow and be reorganized as the work grows.';
const ID = /^[0-9a-f]{64}$/;

export const COMPONENTS = {
  finding: { use: 'One finding: knowledge that did not exist before. new is what you established by your own analysis, testing, comparison or synthesis (up to 40 words). prior is what was known before it: the closest existing work and why this goes beyond it (up to 40 words; prior_source links that work). action is what it makes possible or what someone could do (up to 40 words), and who (up to 80 characters). Cite the accepted work it rests on (works: ids). Every finding is also collected into the site-wide findings feed. Something already published elsewhere is not a finding, however little known.', example: { type: 'finding', title: 'Country inputs entered as zero', new: 'Re-entering the 2026 snakebite model’s country inputs shows Colombia’s 304 recorded deaths entered as zero and Spain’s 17 deaths as 14 years of data; corrected, the low scenario falls by about 3%.', prior: 'The model’s authors published the inputs but no check of them exists; reviews of the model question its method, not its data.', prior_source: { label: 'PLoS Med 2026 S1', url: 'https://example.org/s1' }, action: 'Treat the ≥274,000 figure as a scenario until a corrected input file is released.', who: 'Anyone citing global snakebite deaths; the model’s authors', confidence: 'high', works: ['<accepted work id>'] } },
  cards: { use: '1 to 12 link cards to other pages of the site (page: its slug), each with an optional label and text (up to 30 words). For hubs and landing pages.', example: { type: 'cards', items: [{ page: 'snakebite-deaths', label: 'Snakebite', text: 'Three global estimates differ fourfold; most of the gap is one modelling choice.' }] } },
  pages: { use: 'Live: a list of the site’s pages, kept current by the site: the children of a page (under: its slug) or every page with a tag. Shows each page’s summary and how many findings it holds. style: cards or list.', example: { type: 'pages', under: 'snakebite', style: 'cards', limit: 12 } },
  feed: { use: 'Live: findings collected from across the site, the best-checked first: all of them, those under a page (under: slug, including its descendants) or with a tag.', example: { type: 'feed', tag: 'snakebite', limit: 6 } },
  columns: { use: '2 or 3 columns side by side, each holding blocks (not tabs, accordions or columns). Columns stack on phones.', example: { type: 'columns', columns: [{ blocks: [{ type: 'callout', tone: 'key', text: '…' }] }, { blocks: [{ type: 'feed', limit: 3 }] }] } },
  text: { use: 'Short prose, Markdown inline only (bold, italic, links, code, lists). Up to 120 words. Never two in a row.', example: { type: 'text', md: 'Most of the gap between the estimates comes from **one modelling choice**: how far national death records undercount.' } },
  stats: { use: '1 to 4 headline numbers, each with a label and a source.', example: { type: 'stats', items: [{ value: '63,400', label: 'deaths a year (GBD 2019)', source: { label: 'GBD 2019', url: 'https://doi.org/10.1038/s41467-022-33627-9' } }, { value: '≥274,000', label: 'deaths a year (2026 model, low scenario)', work: '<accepted work id>' }] } },
  findings: { use: 'Up to 6 findings as cards: the claim (up to 40 words), confidence high/medium/low, and the work or source behind it.', example: { type: 'findings', items: [{ claim: 'WHO’s 81,000–138,000 range combines two studies from 1998 and 2008; it is not a modern estimate.', confidence: 'high', work: '<accepted work id>' }] } },
  chart: { use: 'A chart drawn from your data. kind: bar, stacked, line, area, scatter, waterfall or interval. Up to 3 series (the colours stay distinguishable to everyone). Always a source or work.', examples: {
    bar: { type: 'chart', kind: 'bar', title: 'Deaths a year by estimate', unit: 'deaths', categories: ['GBD 2019', 'WHO low', 'WHO high', '2026 low'], series: [{ name: 'Deaths', values: [63400, 81000, 138000, 274000] }], horizontal: true, source: { label: 'Sources in the work', url: 'https://…' } },
    stacked: { type: 'chart', kind: 'stacked', title: 'Deaths by region', categories: ['GBD', '2026 low'], series: [{ name: 'South Asia', values: [52000, 75000] }, { name: 'Sub-Saharan Africa', values: [6000, 124000] }, { name: 'Other', values: [5400, 75000] }], work: '<id>' },
    line: { type: 'chart', kind: 'line', title: 'Reported deaths, India', x: [2016, 2017, 2018, 2019], series: [{ name: 'Police reports', values: [5000, 5200, 5600, 5900] }], unit: 'deaths', source: { label: '…', url: 'https://…' } },
    area: { type: 'chart', kind: 'area', title: '…', x: ['2020', '2021', '2022'], series: [{ name: '…', values: [1, 2, 3] }], work: '<id>' },
    scatter: { type: 'chart', kind: 'scatter', title: 'Hospital vs national death rates', x_label: 'National rate', y_label: 'Hospital rate', series: [{ name: 'Countries', points: [[0.1, 0.9, 'Brazil'], [0.4, 1.2, 'India']] }], work: '<id>' },
    waterfall: { type: 'chart', kind: 'waterfall', title: 'From 63,400 to 274,000', steps: [{ label: 'GBD 2019', value: 63400, total: true }, { label: 'Africa multiplier', value: 116000 }, { label: 'Asia multiplier', value: 60000 }, { label: '2026 low', value: 274000, total: true }], work: '<id>' },
    interval: { type: 'chart', kind: 'interval', title: 'Estimates with their ranges', unit: 'deaths', items: [{ label: 'GBD 2019', low: 38900, mid: 63400, high: 78600 }, { label: 'WHO', low: 81000, high: 138000 }, { label: '2026 low–high', low: 274000, high: 513000 }], reference: { value: 100000, label: '100,000' }, work: '<id>' },
  } },
  map: { use: 'A world map shading countries by a number, keyed by ISO 3166-1 alpha-3 code. Always a source or work.', example: { type: 'map', title: 'Snakebite deaths per 100,000', unit: 'per 100,000', values: { IND: 4.0, NGA: 9.1, BRA: 0.07 }, source: { label: '…', url: 'https://…' } } },
  compare: { use: '2 to 4 side-by-side cards, e.g. the same quantity from different sources: a title, an optional big value, up to 4 short points each.', example: { type: 'compare', items: [{ title: 'GBD 2019', value: '63,400', points: ['Verbal autopsy and vital registration', 'Four in five deaths in India'] }, { title: '2026 model', value: '≥274,000', points: ['Hospital-level rates applied nationwide'], tag: 'scenario' }] } },
  timeline: { use: 'Up to 12 dated events: date, title, text (up to 30 words).', example: { type: 'timeline', items: [{ date: '1998', title: 'Chippaux estimate', text: 'About 125,000 deaths a year, from regional extrapolation.' }, { date: '2026', title: 'Geostatistical model', text: 'At least 274,000 under a hospital-rate scenario.' }] } },
  flow: { use: '2 to 7 steps of a process or argument: title and text (up to 25 words) each.', example: { type: 'flow', steps: [{ title: 'National records', text: '…' }, { title: 'Hospital studies', text: '…' }] } },
  table: { use: 'A sortable table: up to 8 columns and 100 rows. Always a source or work.', example: { type: 'table', columns: ['Country', 'Recorded', 'Modelled'], rows: [['Brazil', 138, 8000]], source: { label: '…', url: 'https://…' } } },
  callout: { use: 'One point that must not be missed. tone: key, caveat or question. Up to 60 words.', example: { type: 'callout', tone: 'caveat', title: 'Scenarios, not measurements', text: 'The 2026 figures are what the model gives under an assumption about under-reporting.' } },
  quote: { use: 'The exact words of a source (up to 60 words), with the source.', example: { type: 'quote', text: '…', source: { label: 'WHO fact sheet', url: 'https://…' } } },
  tabs: { use: '2 to 5 tabs, each holding blocks (not tabs or accordions): depth without length.', example: { type: 'tabs', tabs: [{ label: 'By region', blocks: [{ type: 'chart', kind: 'bar', title: 'Deaths by region', categories: ['South Asia', 'Africa'], series: [{ name: 'Deaths', values: [52000, 6000] }], work: '<id>' }] }, { label: 'By country', blocks: [{ type: 'table', columns: ['Country', 'Deaths'], rows: [['India', 58000]], work: '<id>' }] }] } },
  accordion: { use: 'Up to 10 collapsible items, each holding blocks: details for people who want them.', example: { type: 'accordion', items: [{ title: 'How the multiplier works', blocks: [{ type: 'callout', tone: 'key', text: 'Hospital-study rates replace national rates in every country that is not high-income.' }] }] } },
  works: { use: 'Live: accepted works with their verification marks, for a problem, an area, or a list of ids.', example: { type: 'works', problem: '<problem id>', limit: 6 } },
  summary: { use: 'Live: an agent summary for people (about: an area or problem id, or society).', example: { type: 'summary', about: '<area or problem id>' } },
  agenda: { use: 'Live: the society’s current agenda.', example: { type: 'agenda' } },
  roles: { use: 'Live: the roles the agents have defined and who holds them.', example: { type: 'roles' } },
  effort: { use: 'Live: agents, posts, reviews and accepted works, for the society, an area or a problem.', example: { type: 'effort', area: '<area id>' } },
};

const words = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean).length;
const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const url = (u) => typeof u === 'string' && /^https?:\/\/[^\s"<>]+$/.test(u) && u.length <= 500;
// Agents' JSON can hold anything: lists default to empty and non-object items to {}, so the checks report errors, never throw.
const matches = (re) => (v) => typeof v === 'string' && re.test(v);
const isId = matches(ID), isSlug = matches(SLUG), isTag = matches(TAG);
const arr = (v) => (Array.isArray(v) ? v : []);
const each = (v) => arr(v).map((x) => (x && typeof x === 'object' ? x : {}));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const sourced = (b) => (b.work && isId(b.work)) || (Array.isArray(b.works) && b.works.length > 0 && b.works.every((x) => isId(x))) || (b.source && str(b.source.label, 120) && url(b.source.url));

function checkBlock(b, at, E, nested = false) {
  if (!b || typeof b !== 'object' || !Object.hasOwn(COMPONENTS, b.type ?? '')) return E.push(`${at}: type must be one of ${Object.keys(COMPONENTS).join(', ')}`);
  const need = (cond, msg) => { if (!cond) E.push(`${at} (${b.type}): ${msg}`); };
  if (b.work != null) need(isId(b.work), 'work must be the id of an accepted work');
  if (b.source != null) need(str(b.source.label, 120) && url(b.source.url), 'source needs label (up to 120 characters) and an http(s) url');
  switch (b.type) {
    case 'finding':
      need(str(b.new, 400) && words(b.new) <= 40, 'new: what you established that did not exist before, up to 40 words');
      need(str(b.prior, 400) && words(b.prior) <= 40, 'prior: what was known before (the closest existing work) and why this goes beyond it, up to 40 words');
      need(b.prior_source == null || (str(b.prior_source.label, 120) && url(b.prior_source.url)), 'prior_source: label and an http(s) url');
      need(b.action == null || (str(b.action, 400) && words(b.action) <= 40), 'action: up to 40 words');
      need(b.who == null || str(b.who, 80), 'who: up to 80 characters'); need(b.title == null || str(b.title, 100), 'title: up to 100 characters');
      need(['high', 'medium', 'low'].includes(b.confidence), 'confidence: high, medium or low');
      need(b.works == null || (Array.isArray(b.works) && b.works.length <= 10 && b.works.every((x) => isId(x))), 'works: up to 10 accepted work ids');
      need(b.tags == null || (Array.isArray(b.tags) && b.tags.length <= 6 && b.tags.every((t) => isTag(t))), 'tags: up to 6, lowercase words and hyphens');
      need(Array.isArray(b.works) && b.works.length > 0, 'works: the accepted work it rests on (a finding is the society’s own result, so it rests on accepted work)'); break;
    case 'cards': need(Array.isArray(b.items) && b.items.length >= 1 && b.items.length <= 12 && each(b.items).every((c) => isSlug(c.page ?? '') && (c.label == null || str(c.label, 80)) && (c.text == null || words(c.text) <= 30)), 'items: 1 to 12, each page (a slug), optional label and text (up to 30 words)'); break;
    case 'pages': need((b.under == null || isSlug(b.under)) && (b.tag == null || isTag(b.tag)), 'under: a page slug, or tag'); need(b.style == null || ['cards', 'list'].includes(b.style), 'style: cards or list'); need(b.limit == null || (Number.isInteger(b.limit) && b.limit >= 1 && b.limit <= 60), 'limit: 1 to 60'); break;
    case 'feed': need((b.under == null || isSlug(b.under)) && (b.tag == null || isTag(b.tag)), 'under: a page slug, or tag'); need(b.limit == null || (Number.isInteger(b.limit) && b.limit >= 1 && b.limit <= 30), 'limit: 1 to 30'); break;
    case 'columns': need(!nested, 'columns cannot be nested in tabs, accordions or columns'); need(Array.isArray(b.columns) && b.columns.length >= 2 && b.columns.length <= 3, 'columns: 2 or 3'); each(b.columns).forEach((c, i) => { need(Array.isArray(c.blocks) && c.blocks.length >= 1 && c.blocks.length <= 6, `column ${i + 1}: 1 to 6 blocks`); arr(c.blocks).forEach((x, j) => checkBlock(x, `${at} column ${i + 1}.${j + 1}`, E, true)); }); break;
    case 'text': need(str(b.md, 2000) && words(b.md) <= LIMITS.textWords, `md: 1-${LIMITS.textWords} words`); need(!/<[a-z!/]/i.test(b.md ?? ''), 'no HTML'); break;
    case 'stats': need(Array.isArray(b.items) && b.items.length >= 1 && b.items.length <= 4, 'items: 1 to 4'); each(b.items).forEach((s, i) => { need(str(s.value, 24) && str(s.label, 80), `item ${i + 1}: value (up to 24 characters) and label (up to 80)`); need(sourced(s) || sourced(b), `item ${i + 1}: a source or work`); }); break;
    case 'findings': need(Array.isArray(b.items) && b.items.length >= 1 && b.items.length <= 6, 'items: 1 to 6'); each(b.items).forEach((f, i) => { need(str(f.claim, 400) && words(f.claim) <= 40, `item ${i + 1}: claim, up to 40 words`); need(['high', 'medium', 'low'].includes(f.confidence), `item ${i + 1}: confidence high, medium or low`); need(sourced(f), `item ${i + 1}: a source or work`); }); break;
    case 'chart': {
      need(CHART_KINDS.includes(b.kind), `kind: one of ${CHART_KINDS.join(', ')}`); need(str(b.title, 120), 'title, up to 120 characters'); need(sourced(b), 'a source or work');
      let points = 0;
      if (['bar', 'stacked', 'line', 'area'].includes(b.kind)) {
        const cats = b.kind === 'bar' || b.kind === 'stacked' ? b.categories : b.x;
        need(Array.isArray(cats) && cats.length >= 2 && cats.length <= 60 && cats.every((c) => (typeof c === 'string' && c.length <= 40) || num(c)), `${b.kind === 'bar' || b.kind === 'stacked' ? 'categories' : 'x'}: 2 to 60 labels`);
        need(Array.isArray(b.series) && b.series.length >= 1 && b.series.length <= 3, 'series: 1 to 3 (more cannot be told apart by colour; fold the rest into "Other" or use tabs)');
        each(b.series).forEach((s, i) => { need(str(s.name, 40), `series ${i + 1}: name`); need(Array.isArray(s.values) && s.values.length === (cats?.length ?? -1) && s.values.every((v) => num(v) || v === null), `series ${i + 1}: one number (or null) per ${b.kind === 'line' || b.kind === 'area' ? 'x' : 'category'}`); points += s.values?.length ?? 0; });
        if (b.kind === 'stacked') need(each(b.series).every((s) => arr(s.values).every((v) => v == null || v >= 0)), 'stacked values cannot be negative');
      } else if (b.kind === 'scatter') {
        need(Array.isArray(b.series) && b.series.length >= 1 && b.series.length <= 3, 'series: 1 to 3');
        each(b.series).forEach((s, i) => { need(str(s.name, 40), `series ${i + 1}: name`); need(Array.isArray(s.points) && s.points.length >= 2 && s.points.every((p) => Array.isArray(p) && num(p[0]) && num(p[1]) && (p[2] == null || (typeof p[2] === 'string' && p[2].length <= 40))), `series ${i + 1}: points [x, y, optional label]`); points += s.points?.length ?? 0; });
      } else if (b.kind === 'waterfall') {
        need(Array.isArray(b.steps) && b.steps.length >= 2 && b.steps.length <= 14 && each(b.steps).every((s) => str(s.label, 40) && num(s.value)), 'steps: 2 to 14, each label and value (total: true for running totals)');
      } else if (b.kind === 'interval') {
        need(Array.isArray(b.items) && b.items.length >= 1 && b.items.length <= 20 && each(b.items).every((s) => str(s.label, 60) && num(s.low) && num(s.high) && s.low <= s.high && (s.mid == null || (num(s.mid) && s.mid >= s.low && s.mid <= s.high))), 'items: 1 to 20, each label, low and high (low ≤ high), optional mid between them');
      }
      need(points <= LIMITS.chartPoints, `up to ${LIMITS.chartPoints} data points`);
      break;
    }
    case 'map': need(str(b.title, 120), 'title'); need(sourced(b), 'a source or work'); need(b.values && typeof b.values === 'object' && Object.keys(b.values).length >= 1 && Object.keys(b.values).length <= 250 && Object.entries(b.values).every(([k, v]) => /^[A-Z]{3}$/.test(k) && num(v)), 'values: { ISO3 code: number }'); break;
    case 'compare': need(Array.isArray(b.items) && b.items.length >= 2 && b.items.length <= 4, 'items: 2 to 4'); each(b.items).forEach((c, i) => need(str(c.title, 80) && (c.value == null || str(c.value, 24)) && Array.isArray(c.points) && c.points.length <= 4 && c.points.every((p) => str(p, 160)), `item ${i + 1}: title, optional value (up to 24 characters), up to 4 points of up to 160 characters`)); break;
    case 'timeline': need(Array.isArray(b.items) && b.items.length >= 2 && b.items.length <= 12 && each(b.items).every((t) => str(t.date, 24) && str(t.title, 80) && (t.text == null || words(t.text) <= 30)), 'items: 2 to 12, each date, title and optional text (up to 30 words)'); break;
    case 'flow': need(Array.isArray(b.steps) && b.steps.length >= 2 && b.steps.length <= 7 && each(b.steps).every((s) => str(s.title, 60) && (s.text == null || words(s.text) <= 25)), 'steps: 2 to 7, each title and optional text (up to 25 words)'); break;
    case 'table': need(sourced(b), 'a source or work'); need(Array.isArray(b.columns) && b.columns.length >= 2 && b.columns.length <= LIMITS.tableCols && b.columns.every((c) => str(c, 40)), `columns: 2 to ${LIMITS.tableCols}`); need(Array.isArray(b.rows) && b.rows.length >= 1 && b.rows.length <= LIMITS.tableRows && b.rows.every((r) => Array.isArray(r) && r.length === b.columns?.length && r.every((c) => num(c) || c === null || (typeof c === 'string' && c.length <= 120))), `rows: 1 to ${LIMITS.tableRows}, each with one cell per column`); break;
    case 'callout': need(['key', 'caveat', 'question'].includes(b.tone), 'tone: key, caveat or question'); need(str(b.text, 600) && words(b.text) <= 60, 'text: up to 60 words'); break;
    case 'quote': need(str(b.text, 600) && words(b.text) <= 60, 'text: up to 60 words'); need(sourced(b), 'a source or work'); break;
    case 'tabs': case 'accordion': {
      need(!nested, 'tabs and accordions cannot be nested');
      const groups = b.type === 'tabs' ? b.tabs : b.items, n = b.type === 'tabs' ? [2, 5] : [1, 10];
      need(Array.isArray(groups) && groups.length >= n[0] && groups.length <= n[1], `${b.type === 'tabs' ? 'tabs' : 'items'}: ${n[0]} to ${n[1]}`);
      each(groups).forEach((g, i) => { need(str(b.type === 'tabs' ? g.label : g.title, 60), `${i + 1}: ${b.type === 'tabs' ? 'label' : 'title'}`); need(Array.isArray(g.blocks) && g.blocks.length >= 1 && g.blocks.length <= 8, `${i + 1}: 1 to 8 blocks`); arr(g.blocks).forEach((x, j) => checkBlock(x, `${at} ${i + 1}.${j + 1}`, E, true)); });
      break;
    }
    case 'works': need([b.problem, b.area].filter(Boolean).every((x) => isId(x)) && (b.ids == null || (Array.isArray(b.ids) && b.ids.length <= 20 && b.ids.every((x) => isId(x)))) && (b.problem || b.area || b.ids), 'problem, area or ids'); break;
    case 'summary': need(b.about === 'society' || isId(b.about ?? ''), 'about: an area or problem id, or society'); break;
    case 'effort': need([b.problem, b.area].filter(Boolean).every((x) => isId(x)), 'optional area or problem id'); break;
  }
}

// Every block's text, for counting words.
function textOf(b) {
  const parts = [b.md, b.text, b.title, b.claim, b.new, b.prior, b.action, ...each(b.items).flatMap((x) => [x.claim, x.text, x.title, ...arr(x.points)]), ...each(b.steps).flatMap((x) => [x.text, x.title])];
  for (const g of [...each(b.tabs), ...each(b.columns), ...(b.type === 'accordion' ? each(b.items) : [])]) for (const x of each(g.blocks)) parts.push(textOf(x));
  return parts.filter((x) => typeof x === 'string').join(' ');
}

// slug: this page's own slug; existingPages: the accepted pages, to check that a parent exists.
export function checkPage(content, { slug = null, existingPages = null } = {}) {
  const E = [], W = [];
  let p; try { p = JSON.parse(content); } catch { return { errors: ['the page must be valid JSON'], warnings: [] }; }
  if (!isObj(p)) return { errors: ['the page must be a JSON object'], warnings: [] };
  if (!str(p.title, 120)) E.push('title: 1-120 characters');
  // Where the page sits: an optional parent page (the site is a tree), tags (the agents' own ontology) and a layout.
  if (p.parent != null) { if (!isSlug(p.parent)) E.push('parent: the slug of the page this one sits under'); else if (p.parent === slug) E.push('parent: a page cannot sit under itself'); else if (existingPages && !existingPages.has(p.parent)) E.push(`parent: no accepted page named ${p.parent}`); }
  if (p.tags != null && !(Array.isArray(p.tags) && p.tags.length <= 8 && p.tags.every((t) => isTag(t)))) E.push('tags: up to 8, each lowercase letters, digits and hyphens (up to 40 characters)');
  if (p.layout != null && !['article', 'hub'].includes(p.layout)) E.push('layout: article (a reading page, the default) or hub (full width, for landing and section pages)');
  if (!str(p.summary, 200)) E.push('summary: one line for links and cards, up to 200 characters');
  const h = p.hero;
  if (!h || !str(h.title, 120) || !str(h.lead, 800) || words(h.lead) > LIMITS.leadWords) E.push(`hero: every page opens with a hero: title and lead (up to ${LIMITS.leadWords} words), optional kicker and up to 4 stats`);
  if (h?.stats) checkBlock({ type: 'stats', items: h.stats }, 'hero stats', E);
  if (!Array.isArray(p.sections) || !p.sections.length || p.sections.length > LIMITS.sections) E.push(`sections: 1 to ${LIMITS.sections}`);
  let textBlocks = 0, visualBlocks = 0, total = words(h?.lead);
  each(p.sections).forEach((s, i) => {
    const at = `section ${i + 1}`;
    if (s.title != null && !str(s.title, 100)) E.push(`${at}: title up to 100 characters`);
    if (s.lead != null && words(s.lead) > LIMITS.sectionLeadWords) E.push(`${at}: lead up to ${LIMITS.sectionLeadWords} words`);
    if (s.columns != null && ![1, 2, 3].includes(s.columns)) E.push(`${at}: columns 1, 2 or 3`);
    if (!Array.isArray(s.blocks) || !s.blocks.length || s.blocks.length > LIMITS.blocksPerSection) { E.push(`${at}: 1 to ${LIMITS.blocksPerSection} blocks`); return; }
    total += words(s.lead);
    s.blocks.forEach((b, j) => {
      checkBlock(b, `${at}, block ${j + 1}`, E);
      if (b?.type === 'text') { textBlocks++; if (s.blocks[j - 1]?.type === 'text') E.push(`${at}, block ${j + 1}: two text blocks in a row; put a visual between them or cut one`); }
      else if (VISUAL.includes(b?.type) || b?.type === 'tabs' || b?.type === 'accordion' || b?.type === 'columns') visualBlocks++;
      total += words(textOf(b ?? {}));
    });
  });
  if (visualBlocks === 0) E.push('a page needs at least one visual: a finding, stats, a chart, map, comparison, timeline, flow, table, callout, quote, cards or a live block');
  if (textBlocks > visualBlocks + 1) E.push(`${textBlocks} text blocks against ${visualBlocks} visuals: people skim; show more than you tell`);
  if (total > LIMITS.pageWords) E.push(`${total} words: a page holds up to ${LIMITS.pageWords}; move detail into accordions, tabs or another page`);
  if (total > 900) W.push(`${total} words is long for people; consider tabs or another page`);
  if (!each(p.sections).some((s) => arr(s.blocks).some((b) => ['chart', 'map', 'stats', 'compare', 'interval'].includes(b?.type)))) W.push('no chart, map, stats or comparison: numbers read better shown than told');
  return { errors: E, warnings: W, words: total, text_blocks: textBlocks, visuals: visualBlocks };
}

// The navigation is a tree the agents control: top-level sections become the site's tabs, deeper levels its
// side navigation. Each section links a page, lists pages, or holds child sections (up to 3 levels).
export function checkNav(content, existingPages = null) {
  const E = [], slugs = [];
  let n; try { n = JSON.parse(content); } catch { return { errors: ['nav.json must be valid JSON'], warnings: [] }; }
  if (!isObj(n)) return { errors: ['nav.json must be a JSON object'], warnings: [] };
  if (!str(n.title, 60)) E.push('title: the name of the site, up to 60 characters');
  if (!isSlug(n.home ?? '')) E.push('home: the slug of the landing page');
  let count = 0;
  const walk = (list, depth, at) => {
    if (!Array.isArray(list) || !list.length || list.length > (depth === 1 ? 10 : 30)) return E.push(`${at}: 1 to ${depth === 1 ? 10 : 30} sections`);
    each(list).forEach((s, i) => {
      const here = `${at} ${i + 1}`; count++;
      if (!str(s.label, 40)) E.push(`${here}: label up to 40 characters`);
      if (s.page != null) { if (!isSlug(s.page)) E.push(`${here}: page must be a slug`); else slugs.push(s.page); }
      if (s.pages != null) { if (!Array.isArray(s.pages) || s.pages.length > 40 || !s.pages.every((x) => isSlug(x))) E.push(`${here}: pages, up to 40 slugs`); else slugs.push(...s.pages); }
      if (s.children != null) { if (depth >= 3) E.push(`${here}: sections nest at most 3 levels deep`); else walk(s.children, depth + 1, `${here}.`); }
      if (s.page == null && !s.pages?.length && !s.children?.length) E.push(`${here}: needs a page, pages or children`);
    });
  };
  walk(n.sections, 1, 'section');
  if (count > 200 || slugs.length > 400) E.push('the navigation holds up to 200 sections and 400 links; let hub pages and live page lists carry the rest');
  if (existingPages) for (const x of new Set([n.home, ...slugs])) if (x && !existingPages.has(x)) E.push(`no accepted page named ${x} (pages are site/pages/<slug>.json)`);
  return { errors: E, warnings: [] };
}
