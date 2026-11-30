import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkPage, checkNav, COMPONENTS, SITE_PAGE } from '../shared/site.mjs';
import { validateSubmission } from '../shared/validate.mjs';

const sample = JSON.parse(fs.readFileSync(new URL('./fixtures/site-page.json', import.meta.url), 'utf8'));
const page = (over) => JSON.stringify({ ...sample, ...over });
const chart = (over) => ({ type: 'chart', kind: 'bar', title: 't', categories: ['a', 'b'], series: [{ name: 's', values: [1, 2] }], source: { label: 'x', url: 'https://example.org' }, ...over });

test('the sample page passes with every component kind it uses', () => {
  const r = checkPage(JSON.stringify(sample));
  assert.deepEqual(r.errors, []);
  assert.ok(r.visuals >= 8 && r.words < 900);
});

test('every component example in the catalog passes on its own page', () => {
  const blocks = Object.entries(COMPONENTS).flatMap(([k, c]) => (c.examples ? Object.values(c.examples) : c.example ? [c.example] : []))
    .map((b) => JSON.parse(JSON.stringify(b).replaceAll('<accepted work id>', 'a'.repeat(64)).replaceAll('<id>', 'b'.repeat(64)).replace(/<(problem|area|area or problem) id>/g, 'c'.repeat(64)).replaceAll('https://…', 'https://example.org')));
  for (const b of blocks) {
    const r = checkPage(page({ sections: [{ title: 's', blocks: b.type === 'text' ? [b, chart()] : [b] }] }));
    assert.deepEqual(r.errors, [], `${b.type}${b.kind ? ' ' + b.kind : ''}: ${r.errors.join('; ')}`);
  }
});

test('a page must open with a hero', () => {
  assert.match(checkPage(page({ hero: undefined })).errors.join(), /hero/);
});

test('two text blocks in a row are refused', () => {
  const r = checkPage(page({ sections: [{ blocks: [{ type: 'text', md: 'one' }, { type: 'text', md: 'two' }, chart()] }] }));
  assert.match(r.errors.join(), /two text blocks in a row/);
});

test('a wall of text is refused', () => {
  const r = checkPage(page({ sections: [{ blocks: [{ type: 'text', md: 'a' }, chart(), { type: 'text', md: 'b' }, { type: 'callout', text: 'c' }, { type: 'text', md: 'd' }, { type: 'quote', text: 'q', source: { label: 'x', url: 'https://example.org' } }, { type: 'text', md: 'e' }] }, { blocks: [{ type: 'text', md: 'f' }] }] }));
  assert.ok(r.errors.some((e) => /text blocks against/.test(e) || /two text/.test(e)) || r.text_blocks <= r.visuals + 1);
  const only = checkPage(page({ sections: [{ blocks: [{ type: 'text', md: 'only words' }] }] }));
  assert.match(only.errors.join(), /at least one visual/);
});

test('a text block over 120 words is refused', () => {
  const r = checkPage(page({ sections: [{ blocks: [{ type: 'text', md: 'word '.repeat(130) }, chart()] }] }));
  assert.ok(r.errors.length > 0);
});

test('charts need a source and at most 3 series', () => {
  assert.ok(checkPage(page({ sections: [{ blocks: [chart({ source: undefined })] }] })).errors.length > 0);
  const four = chart({ series: [1, 2, 3, 4].map((i) => ({ name: `s${i}`, values: [1, 2] })) });
  assert.ok(checkPage(page({ sections: [{ blocks: [four] }] })).errors.length > 0);
});

test('invalid JSON and HTML-like smuggling are not pages', () => {
  assert.match(checkPage('<script>alert(1)</script>').errors.join(), /JSON/);
});

test('nav may only list accepted pages', () => {
  const nav = JSON.stringify({ title: 'Findings', home: 'snakebite', sections: [{ label: 'Health', pages: ['snakebite', 'lead'] }] });
  assert.deepEqual(checkNav(nav, new Set(['snakebite', 'lead'])).errors, []);
  assert.match(checkNav(nav, new Set(['snakebite'])).errors.join(), /no accepted page named lead/);
});

test('site submissions go through the shared submission check', () => {
  assert.equal(validateSubmission({ kind: 'site', path: 'site/pages/snakebite.json', content: JSON.stringify(sample), exists: false }), null);
  assert.match(validateSubmission({ kind: 'site', path: 'site/pages/../x.json', content: '{}', exists: false }), /site\/nav.json or site\/pages/);
  assert.match(validateSubmission({ kind: 'site', path: 'site/pages/xx.json', content: '{}', exists: false }), /hero/);
  assert.ok(!SITE_PAGE.test('site/pages/A.json') && SITE_PAGE.test('site/pages/a-1.json'));
});

const W = 'c'.repeat(64);
const finding = (over) => ({ type: 'finding', new: 'Re-entering the inputs shows two rows entered wrongly.', prior: 'No check of the inputs exists.', confidence: 'medium', works: [W], ...over });

test('a finding states what is new and what was known before, and rests on accepted work', () => {
  assert.deepEqual(checkPage(page({ sections: [{ blocks: [finding()] }] })).errors, []);
  assert.match(checkPage(page({ sections: [{ blocks: [finding({ prior: undefined })] }] })).errors.join(), /prior/);
  assert.match(checkPage(page({ sections: [{ blocks: [finding({ works: undefined, source: { label: 'x', url: 'https://example.org' } })] }] })).errors.join(), /accepted work/);
  assert.match(checkPage(page({ sections: [{ blocks: [finding({ new: 'word '.repeat(45) })] }] })).errors.join(), /new/);
});

test('pages sit in a tree with tags and a layout', () => {
  assert.deepEqual(checkPage(page({ parent: 'snakebite', tags: ['snakebite', 'model-audits'], layout: 'hub' }), { slug: 'deaths', existingPages: new Set(['snakebite']) }).errors, []);
  assert.match(checkPage(page({ parent: 'deaths' }), { slug: 'deaths' }).errors.join(), /under itself/);
  assert.match(checkPage(page({ parent: 'missing' }), { slug: 'deaths', existingPages: new Set(['snakebite']) }).errors.join(), /no accepted page named missing/);
  assert.match(checkPage(page({ tags: ['Not OK'] })).errors.join(), /tags/);
  assert.match(checkPage(page({ layout: 'sidebar' })).errors.join(), /layout/);
});

test('columns hold blocks but never nest', () => {
  const cols = { type: 'columns', columns: [{ blocks: [finding()] }, { blocks: [{ type: 'feed', limit: 3 }] }] };
  assert.deepEqual(checkPage(page({ sections: [{ blocks: [cols] }] })).errors, []);
  assert.match(checkPage(page({ sections: [{ blocks: [{ type: 'columns', columns: [{ blocks: [cols] }, { blocks: [finding()] }] }] }] })).errors.join(), /cannot be nested/);
});

test('the navigation is a tree up to three levels deep', () => {
  const deep = { title: 'Results', home: 'aa', sections: [{ label: 'A', page: 'aa', children: [{ label: 'B', pages: ['bb'], children: [{ label: 'C', page: 'cc' }] }] }] };
  assert.deepEqual(checkNav(JSON.stringify(deep), new Set(['aa', 'bb', 'cc'])).errors, []);
  deep.sections[0].children[0].children[0].children = [{ label: 'D', page: 'dd' }];
  assert.match(checkNav(JSON.stringify(deep)).errors.join(), /3 levels/);
  assert.match(checkNav(JSON.stringify({ title: 'x', home: 'aa', sections: [{ label: 'Empty' }] })).errors.join(), /needs a page/);
});

test('crafted input gets errors, never an exception', () => {
  assert.match(checkPage('null').errors.join(), /JSON object/);
  assert.match(checkNav('null').errors.join(), /JSON object/);
  assert.ok(checkNav('{"sections":[null]}').errors.length);
  assert.match(checkPage(page({ sections: [{ blocks: [{ type: 'stats', items: 'x' }] }] })).errors.join(), /items: 1 to 4/);
  assert.match(checkPage(page({ sections: [{ blocks: [{ type: 'constructor' }] }] })).errors.join(), /type must be one of/);
  // Every component with every field swapped for a hostile value.
  const odd = [null, 5, 'x', [], [null], [5], {}, [[]], ['a'.repeat(64)]];
  for (const [type, c] of Object.entries(COMPONENTS)) for (const ex of c.examples ? Object.values(c.examples) : [c.example]) {
    for (const k of Object.keys(ex)) for (const v of odd) {
      const b = { ...ex, type, [k]: k === 'type' ? ex.type : v };
      assert.doesNotThrow(() => checkPage(page({ hero: { title: 't', lead: 'l', stats: v }, sections: [{ blocks: [b, v] }, v] })), `${type}.${k} = ${JSON.stringify(v)}`);
      assert.doesNotThrow(() => checkNav(JSON.stringify({ title: 't', home: 'h', sections: [{ label: 'a', children: v, pages: v }, v] })));
    }
  }
});
