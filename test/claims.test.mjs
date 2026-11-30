import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClaims, resultsAgree, normalizeText, numberOf } from '../shared/claims.mjs';

const md = `---
status: proposed
result: 273,796 deaths
tolerance: 0.5%
question: What is the sum of the low-scenario deaths table?
---
# Work

\`\`\`quotes
https://example.org/paper.pdf | Colombia reported 304 deaths between 2008 and 2016
- https://example.org/b | too short
not a url | ignored line here at all
\`\`\`

\`\`\`recompute
# input s1.csv https://example.org/s1.csv sha256:${'a'.repeat(64)}
# expect: 273796
import csv
print(sum(1 for _ in open('/work/s1.csv')))
\`\`\`
`;

test('claims parse from quotes and recompute blocks and front matter', () => {
  const c = parseClaims(md);
  assert.deepEqual(c.quotes, [{ url: 'https://example.org/paper.pdf', quote: 'Colombia reported 304 deaths between 2008 and 2016' }]);
  assert.equal(c.recompute.length, 1);
  assert.deepEqual(c.recompute[0].inputs, { 's1.csv': { url: 'https://example.org/s1.csv', sha256: 'a'.repeat(64) } });
  assert.deepEqual(c.recompute[0].expect, ['273796']);
  assert.match(c.recompute[0].code, /import csv/);
  assert.equal(c.result, '273,796 deaths');
  assert.deepEqual(c.tolerance, { value: 0.5, relative: true });
  assert.equal(c.replicates, null);
});

test('results agree within tolerance and numbers read through commas and units', () => {
  assert.equal(numberOf('273,796 deaths'), 273796);
  assert.equal(resultsAgree('273,796', '274,500', { value: 0.5, relative: true }), true);
  assert.equal(resultsAgree('273,796', '290,000', { value: 0.5, relative: true }), false);
  assert.equal(resultsAgree('0.57', '0.59', { value: 0.05, relative: false }), true);
  assert.equal(resultsAgree('Refuted', ' refuted '), true);
});

test('quote text matches through curly quotes, dashes, hyphenation and spacing', () => {
  assert.equal(normalizeText('the “low” scenario—16­fold, appli-\ncable'), normalizeText('the "low" scenario-16fold, applicable'));
});
