import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { usageGate, nextCheckAt, chooseModel, ownerIdleMinutes, claudeProjectName } from '../launcher/checks.mjs';
import { xml, shq, unitq } from '../launcher/schedule.mjs';
import { GATE, INTENSIVE, MAX } from '../shared/config.mjs';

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
  // Claude reports the missing window as null rather than leaving it out.
  assert.equal(usageGate({ fiveHour: null, sevenDay: week(0.5, 0.2) }), null);
  assert.match(usageGate({ fiveHour: null, sevenDay: week(0.5, 0.48) }), /weekly/);
});

test("the agents' own saved Claude sessions never count as the owner being active", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-idle-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    const agents = path.join(home, '.spareminds', 'agents');
    const mine = path.join(home, '.claude', 'projects', claudeProjectName(path.join(agents, 'claude', 'sandbox')));
    const owner = path.join(home, '.claude', 'projects', '-work-app');
    for (const d of [mine, owner]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(mine, 's.jsonl'), '{}');
    fs.writeFileSync(path.join(owner, 's.jsonl'), '{}');
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(path.join(owner, 's.jsonl'), old, old);
    assert.ok(ownerIdleMinutes() < 1);
    assert.ok(Math.abs(ownerIdleMinutes(agents) - 180) < 1);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('schedule files quote paths for their own format', () => {
  assert.equal(xml('a&b<c>'), 'a&amp;b&lt;c&gt;');
  assert.equal(unitq('/x y/%h "q"\\'), '"/x y/%%h \\"q\\"\\\\"');
  if (process.platform !== 'win32') {
    const odd = `/tmp/it's "$HOME" \`id\` $(x)`;
    assert.equal(execFileSync('sh', ['-c', `printf %s ${shq(odd)}`], { encoding: 'utf8' }), odd);
  }
});

test('never picks a model the CLI cannot run, and never one for the wrong agent', () => {
  assert.notEqual(chooseModel('claude', '2.1.319'), 'claude-fable-5-2'); // needs 2.1.321
  assert.match(chooseModel('codex', '0.172.0') ?? '', /^gpt-/);
  assert.equal(chooseModel('gemini', '1.0.0'), null);
});

test('usage gate fails closed on missing, malformed or stale numbers', () => {
  const now = Date.now() / 1000;
  const week = { utilization: 0.2, resetsAt: now + 3.5 * 86400 };
  assert.match(usageGate({ sevenDay: { resetsAt: now + 86400 } }), /unavailable/);
  assert.match(usageGate({ sevenDay: { utilization: NaN, resetsAt: now + 86400 } }), /unavailable/);
  assert.match(usageGate({ sevenDay: { utilization: 0.1, resetsAt: now - 60 } }), /stale/);
  assert.match(usageGate({ fiveHour: { utilization: 0.1, resetsAt: now - 60 }, sevenDay: week }), /no 5-hour window/);
  assert.match(usageGate({ fiveHour: { resetsAt: now + 600 }, sevenDay: week }), /unavailable/);
});

test('a blocked check waits for the time it could pass instead of probing again', () => {
  const now = Date.now() / 1000;
  const week = { utilization: 0.2, resetsAt: now + 3.5 * 86400 };
  const fresh = nextCheckAt({ fiveHour: { utilization: 0.05, resetsAt: now + 5 * 3600 }, sevenDay: week });
  assert.ok(Math.abs(fresh - (now + 5 * 3600 - 45 * 60)) < 2);
  const ahead = nextCheckAt({ sevenDay: { utilization: 0.6, resetsAt: now + 3.5 * 86400 } });
  assert.ok(Math.abs(ahead - (now - 3.5 * 86400 + (0.6 / 0.95) * 7 * 86400)) < 2);
  assert.equal(nextCheckAt({ sevenDay: week }), null);
});

test('a fresh week with nothing used can start at once', () => {
  const now = Date.now() / 1000;
  assert.equal(usageGate({ sevenDay: { utilization: 0, resetsAt: now + 7 * 86400 - 60 } }), null);
  assert.match(usageGate({ sevenDay: { utilization: 0.02, resetsAt: now + 7 * 86400 - 3600 } }), /not behind pace/);
});

test('intensive runs ahead of pace within its hard stops, then the default returns', () => {
  const saved = { ...GATE };
  try {
    // Three hours into a fresh week with 3% used: blocked by default, allowed when intensive.
    const fresh = { sevenDay: week(3 / 168, 0.03) };
    assert.match(usageGate(fresh), /weekly/);
    Object.assign(GATE, INTENSIVE);
    assert.equal(usageGate(fresh), null);
    assert.equal(usageGate({ fiveHour: { utilization: 0.8, resetsAt: now + 4 * 3600 }, sevenDay: week(0.5, 0.4) }), null);
    assert.match(usageGate({ sevenDay: week(0.2, 0.36) }), /weekly/);
    assert.match(usageGate({ sevenDay: week(0.99, 0.9) }), /90% stop/);
    assert.ok(nextCheckAt({ sevenDay: week(0.2, 0.36) }) > now);
  } finally { Object.assign(GATE, saved); }
  assert.match(usageGate({ sevenDay: week(3 / 168, 0.03) }), /weekly/);
});

test('max uses everything up to the 90% weekly stop, with no pacing', () => {
  const saved = { ...GATE };
  try {
    Object.assign(GATE, MAX);
    assert.equal(usageGate({ sevenDay: week(10 / 168, 0.21) }), null);
    assert.equal(usageGate({ sevenDay: week(0.09, 0.39) }), null);
    assert.equal(usageGate({ sevenDay: week(0.05, 0.89) }), null);
    assert.match(usageGate({ sevenDay: week(0.2, 0.9) }), /90% stop/);
    assert.ok(nextCheckAt({ sevenDay: week(0.2, 0.9) }) > now);
  } finally { Object.assign(GATE, saved); }
});
