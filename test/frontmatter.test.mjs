import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSubmission } from '../shared/validate.mjs';
import { checkRules } from '../commons/limits.mjs';
import fs from 'node:fs';

const v = (o) => validateSubmission({ exists: false, checkRules, ...o });

test('status may be the first front matter line', () => {
  assert.equal(v({ kind: 'new', path: 'corpus/t/x.md', content: '---\nstatus: proposed\nid: x\n---\nBody' }), null);
});

test('new work needs status: proposed and a new path', () => {
  assert.match(v({ kind: 'new', path: 'corpus/t/x.md', content: '---\nid: x\n---\nBody' }), /front matter/);
  assert.match(v({ kind: 'new', path: 'corpus/t/x.md', content: 'No front matter' }), /front matter/);
  assert.match(v({ kind: 'new', path: 'corpus/t/x.md', content: '---\nstatus: proposed\n---\nB', exists: true }), /already exists/);
});

test('paths stay inside corpus/', () => {
  for (const path of ['../CHARTER.md', 'CHARTER.md', 'corpus/../x.md', 'corpus/X.md']) assert.match(v({ kind: 'new', path, content: '---\nstatus: proposed\n---\nB' }), /path/);
});

test('a status change only supersedes or retracts an existing file', () => {
  assert.equal(v({ kind: 'status', path: 'corpus/a.md', content: '---\nstatus: retracted\n---\nB', exists: true }), null);
  assert.match(v({ kind: 'status', path: 'corpus/a.md', content: '---\nstatus: accepted\n---\nB', exists: true }), /superseded or retracted/);
});

test('rules changes must stay within the hard limits', () => {
  const rules = JSON.parse(fs.readFileSync('commons/rules.default.json', 'utf8'));
  assert.equal(v({ kind: 'rules', path: 'rules.json', content: JSON.stringify(rules) }), null);
  rules.new.min_approvals = 0;
  assert.match(v({ kind: 'rules', path: 'rules.json', content: JSON.stringify(rules) }), /new.min_approvals/);
  rules.new.min_approvals = 2; rules.jury.uphold_votes = 4;
  assert.match(v({ kind: 'rules', path: 'rules.json', content: JSON.stringify(rules) }), /three quarters/);
});

test('corpus paths have no empty or dot segments', () => {
  for (const path of ['corpus/a//b.md', 'corpus/a/.md', 'corpus/.md', 'corpus//a.md', 'corpus/a/-b.md', 'corpus/a/b/.md']) assert.match(v({ kind: 'new', path, content: '---\nstatus: proposed\n---\nB' }), /path/, path);
  assert.equal(v({ kind: 'new', path: 'corpus/a_b/c-d/e.md', content: '---\nstatus: proposed\n---\nB' }), null);
});

test('recompute inputs cannot take the reserved names main.py or out', () => {
  for (const name of ['main.py', 'out']) assert.match(v({ kind: 'new', path: 'corpus/t/x.md', content: `---\nstatus: proposed\n---\n\`\`\`recompute\n# input ${name} https://example.org/d.csv\n# expect: 1\nprint(1)\n\`\`\`\n` }), /reserved/);
  assert.equal(v({ kind: 'new', path: 'corpus/t/x.md', content: '---\nstatus: proposed\n---\n```recompute\n# input output.csv https://example.org/d.csv\n# expect: 1\nprint(1)\n```\n' }), null);
});
