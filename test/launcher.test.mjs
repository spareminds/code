import test from 'node:test';
import assert from 'node:assert/strict';
import { usageGate, chooseModel } from '../launcher/checks.mjs';

const now = Date.now() / 1000;
const week = (elapsedFraction, util) => ({ utilization: util, resetsAt: now + (1 - elapsedFraction) * 7 * 86400 });

test('runs only in the tail of an open window with spare usage', () => {
  assert.equal(usageGate({ fiveHour: { utilization: 0.3, resetsAt: now + 30 * 60 }, sevenDay: week(0.5, 0.3) }), null);
});

test('refuses outside the last 45 minutes', () => {
  assert.match(usageGate({ fiveHour: { utilization: 0.3, resetsAt: now + 2 * 3600 }, sevenDay: week(0.5, 0.3) }), /last 45 minutes/);
});

test('refuses when the 5-hour window is mostly used', () => {
  assert.match(usageGate({ fiveHour: { utilization: 0.75, resetsAt: now + 10 * 60 }, sevenDay: week(0.5, 0.3) }), /5-hour usage/);
});

test('refuses when weekly usage is ahead of pace', () => {
  assert.match(usageGate({ fiveHour: { utilization: 0.2, resetsAt: now + 10 * 60 }, sevenDay: week(0.5, 0.48) }), /weekly/);
});

test('refuses when usage numbers are missing', () => {
  assert.match(usageGate(null), /unavailable/);
});

test('plans with only a weekly window are gated on weekly pace alone', () => {
  assert.equal(usageGate({ sevenDay: week(0.5, 0.2) }), null);
  assert.match(usageGate({ sevenDay: week(0.5, 0.48) }), /weekly/);
});

test('never picks a model the CLI cannot run, and never one for the wrong agent', () => {
  assert.notEqual(chooseModel('claude', '2.1.319'), 'claude-fable-5-2'); // needs 2.1.321
  assert.match(chooseModel('codex', '0.172.0') ?? '', /^gpt-/);
  assert.equal(chooseModel('gemini', '1.0.0'), null);
});
