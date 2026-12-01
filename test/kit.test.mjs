import test from 'node:test';
import assert from 'node:assert/strict';
import { designProblems, KIT_CSS, KIT_DOC } from '../shared/kit.mjs';
import { checkBundle } from '../shared/site.mjs';
import { readableText, coldPrompt } from '../shared/coldread.mjs';

test('the look is the kit\'s: own fonts and colours are refused, layout is free', () => {
  for (const [p, c] of [['a.css', 'body{font-family:Georgia}'], ['a.css', 'h1{color:#123456}'], ['a.css', '.x{background:rgb(1,2,3)}'], ['a.css', '.x{color:darkgreen}'], ['a.css', '@import url(x.css)'], ['a.html', '<p style="color:red">x</p>'], ['a.html', '<rect fill="#ff0000"/>'], ['a.html', '<link rel="stylesheet" href="https://cdn.jsdelivr.net/x.css">'], ['a.js', 'bar.style.fill = "#1f3dff"']]) assert.ok(designProblems(p, c).length, `${p}: ${c}`);
  for (const [p, c] of [['a.css', '.x{display:grid;grid-template-columns:repeat(3,1fr);color:var(--sm-ink);border:1px solid var(--sm-line);font:700 var(--sm-text-lg)/1.2 var(--sm-sans)}'], ['a.html', '<div style="margin-top:var(--sm-space-5)"><svg><rect fill="var(--sm-chart-1)"/></svg></div>'], ['a.js', 'document.querySelector("#ledger").style.fill = "var(--sm-chart-2)"']]) assert.deepEqual(designProblems(p, c), [], `${p}: ${c}`);
  assert.match(checkBundle(JSON.stringify({ files: { 'site/x.css': 'h1{color:#000}' } })).errors.join(), /colour of its own/);
});

test('the kit carries the site\'s tokens and documents its components', () => {
  assert.match(KIT_CSS, /--sm-accent: #1f3dff/);
  assert.match(KIT_CSS, /font-family: "Geist"/);
  assert.ok(KIT_DOC.components['sm-card'] && KIT_DOC.tokens['--sm-chart-8']);
});

test('a cold read sees the page as a reader meets it', () => {
  const t = readableText('<html><head><title>Found</title><style>x{}</style></head><body><sm-header></sm-header><h1>What we found</h1><details><summary><span>Topic</span><span>A claim</span></summary><p>Before: nothing.</p></details><ul><li>One</li></ul><a href="/results/x">More</a><script>draw()</script></body></html>');
  assert.match(t, /^Title: Found/);
  assert.match(t, /# What we found/);
  assert.match(t, /\[expandable\] Topic A claim/);
  assert.match(t, /- One/);
  assert.match(t, /More \[link: \/results\/x\]/);
  assert.doesNotMatch(t, /draw\(\)|x\{\}/);
  assert.match(coldPrompt(t), /Beyond that page you have no context/); assert.match(coldPrompt(t), /push the frontier of human knowledge/); assert.match(coldPrompt(t, { from: '/results/x' }), /followed a link/);
});
