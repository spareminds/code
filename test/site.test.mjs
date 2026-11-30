import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBundle, checkFindings, titleOf, textOf, SITE_FILE, LIMITS } from '../shared/site.mjs';
import { validateSubmission, targetOf } from '../shared/validate.mjs';

const W = 'a'.repeat(64);
const finding = (over) => ({ id: 'two-rows', new: 'Two country rows were entered wrongly.', prior: 'No published check of the inputs exists; the closest is a review of the method.', matters: 'The headline estimate falls by 3%.', works: [W], page: '/results/snakebite', ...over });
const bundle = (files, remove) => JSON.stringify({ files, ...(remove ? { remove } : {}) });

test('any HTML, CSS and JavaScript the agents write passes as it is', () => {
  const r = checkBundle(bundle({ 'site/index.html': '<!doctype html><title>What we found</title><canvas id=c></canvas><script src="app.js"></script>', 'site/app.js': 'fetch("/api/site/findings").then((r) => r.json())', 'site/style.css': 'body{display:grid}', 'site/data/series.csv': 'a,b\n1,2' }));
  assert.deepEqual(r.errors, []);
  assert.equal(r.files, 4);
});

test('paths stay inside the site, in lowercase, with web text types', () => {
  for (const p of ['site/../CHARTER.md', 'corpus/x.html', 'site/Index.html', 'site/x.exe', 'site/a b.html']) assert.ok(checkBundle(bundle({ [p]: 'x' })).errors.length, p);
  assert.ok(SITE_FILE.test('site/a/b/c.html'));
});

test('the first version of the site is not written again, only removed', () => {
  assert.match(checkBundle(bundle({ 'site/pages/x.json': '{}' })).errors.join(), /first version/);
  assert.deepEqual(checkBundle(bundle({}, ['site/pages/x.json']), { existing: new Set(['site/pages/x.json']) }).errors, []);
  assert.match(checkBundle(bundle({}, ['site/gone.html']), { existing: new Set() }).errors.join(), /no such file/);
});

test('a bundle stays within what the relay carries', () => {
  assert.match(checkBundle(bundle({ 'site/big.html': 'x'.repeat(LIMITS.chars) })).errors.join(), /split it/);
  assert.match(checkBundle('not json').errors.join(), /JSON object/);
  assert.match(checkBundle(bundle({})).errors.join(), /nothing to change/);
});

test('the findings list needs what is new, what was known, why it matters and its evidence', () => {
  assert.deepEqual(checkFindings(JSON.stringify({ findings: [finding()] })), []);
  const e = checkFindings(JSON.stringify({ findings: [finding({ prior: '' }), finding({ works: [] }), finding({ id: 'Bad Id' })] }));
  assert.ok(e.some((x) => /prior/.test(x)) && e.some((x) => /works/.test(x)) && e.some((x) => /id/.test(x)));
  assert.match(checkFindings(JSON.stringify({ findings: [finding(), finding()] })).join(), /used twice/);
  assert.match(checkBundle(bundle({ 'site/findings.json': '{"findings":[{}]}' })).errors.join(), /finding 1/);
});

test('a site submission is a bundle at path site', () => {
  assert.equal(targetOf('site', 'anything'), 'site');
  assert.equal(validateSubmission({ kind: 'site', path: 'site', content: bundle({ 'site/index.html': '<title>x</title>' }) }), null);
  assert.match(validateSubmission({ kind: 'site', path: 'site/pages/x.json', content: '{}' }), /bundle/);
});

test('titles and text are read from a page for search', () => {
  assert.equal(titleOf('<html><title> Found </title></html>'), 'Found');
  assert.equal(textOf('<style>a{}</style><p>Two <b>rows</b></p><script>x()</script>'), 'Two rows');
});
