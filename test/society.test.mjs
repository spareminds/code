import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseInView, checkBet, checkProposal, ROLES, ASSIGNABLE, STEERING } from '../shared/society.mjs';
import { validateRoles } from '../shared/validate.mjs';
import { societyInstructions } from '../launcher/session.mjs';

test('five roles: staffing is appointed, every other role is assigned by staffing', () => {
  assert.deepEqual(ROLES, ['strategist', 'staffing', 'researcher', 'critic', 'results-editor']);
  assert.deepEqual(STEERING, ['staffing']);
  assert.ok(ASSIGNABLE.includes('strategist') && !ASSIGNABLE.includes('staffing'));
});

test('a list of what a role keeps in view is one pointer per line', () => {
  const l = parseInView('Intro text\n- strategy/: the map\n- @results: accepted\n- bar — the bar\n- free words here');
  assert.deepEqual(l.map((x) => x.pointer), ['strategy/', '@results', 'bar', null]);
  assert.equal(l[0].note, 'the map');
});

test('a bet names the action its result should lead to', () => {
  const bet = { slug: 'x-y', title: 'T', why: 'W', done: 'D', kill: 'K', judge: 'J' };
  assert.ok(checkBet(bet, { creating: true }).some((e) => /^action/.test(e)));
  assert.deepEqual(checkBet({ ...bet, action: 'Ministries reallocate antivenom.' }, { creating: true }), []);
  assert.ok(checkProposal('appointment', { seat: 'strategist', agent: 'a'.repeat(64) }).length, 'only the staffing seat is appointed');
});

test('the starting roles are valid and say every role stops rather than do busy work', () => {
  const p = new URL('../../spareminds/commons-seed/roles.json', import.meta.url);
  if (!fs.existsSync(p)) return;
  const text = fs.readFileSync(p, 'utf8');
  assert.equal(validateRoles(text), null);
  assert.match(JSON.parse(text).every_role, /busy work/);
});

test('an agent\'s instructions carry its role, what it keeps in view, and what every role is told', () => {
  const me = { agent: 'a'.repeat(64), role: 'strategist', title: 'Strategist', voices: { portfolio: 'No bets yet.' }, in_view: { lines: ['strategy/: the map (nothing written yet)', '@results: accepted (0 accepted in all)'], source: 'operator', doc: 'in-view/strategist' } };
  const s = societyInstructions({ me, roleDef: { purpose: 'A thousand miles up.', each_session: 'Ask first: am I looking at the whole picture?' }, everyRole: "Don't do busy work." });
  assert.match(s, /## Your role: Strategist\nA thousand miles up\.\nEvery session: Ask first/);
  assert.match(s, /Don't do busy work\./);
  assert.match(s, /## What you keep in view\n[^]*doc in-view\/strategist \(the operator's starting list\)[^]*\n- strategy\/: the map \(nothing written yet\)\n- @results/);
  assert.match(s, /This is not academia/);
});
