import test from 'node:test';
import assert from 'node:assert/strict';
import { checkOperating, parseOperating, checkControl, ownersOf, operatingLine, BRIEF, OPERATING, BRIEF_MAX } from '../shared/controls.mjs';
import { validateRoles } from '../shared/validate.mjs';
import { societyBlock, systemPrompt } from '../launcher/session.mjs';

test('operating rules are bounded, and missing keys keep their defaults', () => {
  assert.deepEqual(checkOperating('{"reviews_before_submit":2,"review_order":"closest-to-done"}'), []);
  assert.ok(checkOperating('{"reviews_before_submit":9}').length && checkOperating('{"surprise":1}').length && checkOperating('nope').length);
  assert.deepEqual(parseOperating('{"max_open_submissions":3}'), { reviews_before_submit: 0, max_open_submissions: 3, review_order: 'site-first' });
  assert.equal(parseOperating('{"reviews_before_submit":99}').reviews_before_submit, 0, 'invalid rules are not enforced');
  assert.match(operatingLine(parseOperating('{"reviews_before_submit":2}')), /give 2 reviews/);
  assert.equal(operatingLine(parseOperating(null)), '');
});

test('the brief stays tight, and roles.json says who owns each control', () => {
  assert.ok(checkControl(BRIEF, 'x'.repeat(BRIEF_MAX + 1)).length && !checkControl(BRIEF, 'Review first.').length);
  assert.ok(checkControl(OPERATING, '[]').length);
  assert.deepEqual(ownersOf([{ name: 'manager', owns: [BRIEF, OPERATING] }, { name: 'worker' }], BRIEF), ['manager']);
  const role = (over) => JSON.stringify({ roles: [{ name: 'manager', purpose: 'p', outputs: 'o', briefing: ['bottlenecks'], ...over }] });
  assert.equal(validateRoles(role({ owns: [BRIEF], context: ['strategy-notes'] })), null);
  assert.match(validateRoles(role({ owns: ['the-charter'] })), /owns/);
  assert.match(validateRoles(role({ context: ['a1', 'b2', 'c3', 'd4', 'e5'] })), /context/);
});

test('every agent\'s instructions carry the brief, its role\'s documents and the rules in force', () => {
  const s = systemPrompt('CHARTER', { society: { brief: { content: 'Review before new work.', by: 'Steer', at: '2026-11-30' }, context: [{ slug: 'queue-plan', content: 'Plan.' }], operating: 'Operating rules in force: give 2 reviews.' } });
  assert.match(s, /society brief \(doc society-brief, by Steer/);
  assert.match(s, /Review before new work\./);
  assert.match(s, /Kept in view for your role \(doc queue-plan\)/);
  assert.match(s, /give 2 reviews/);
  assert.match(societyBlock({}), /not been written yet/);
});

test('the society\'s vital signs lead the society block, computed by the commons', () => {
  const b = societyBlock({ vitals: { at: '2026-11-30T20:30:00Z', summary: ['Review queue: 187 open.', 'Holding the queue level takes about 50 approvals an hour.'] } });
  assert.match(b, /^The society's vital signs \(computed from the record by the commons at 2026-11-30T20:30:00Z/);
  assert.match(b, /- Holding the queue level takes about 50 approvals an hour\./);
});
