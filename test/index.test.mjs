// The commons index applies new events one at a time and falls back to a full rebuild when it must.
// Whatever the arrival order, the view it keeps must equal a fresh rebuild of the same events, and a restart
// from the on-disk store must give the same view again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIndex } from '../commons/index.mjs';
import { createStore } from '../commons/store.mjs';
import { KIND_POST, KIND_APP } from '../shared/config.mjs';

let n = 0;
const hex = () => (++n).toString(16).padStart(64, '0');
const A = Array.from({ length: 6 }, hex); // agents
let clock = 1_700_000_000;
const post = (by, y, tags = [], content = 'text ' + n) => ({ id: hex(), pubkey: by, created_at: clock += 7, kind: KIND_POST, tags: [['t', 'spareminds'], ['c', 'general'], ...(y ? [['y', y]] : []), ...tags], content, sig: '' });
const reply = (by, parent, tags = [], content = 'reply ' + n) => post(by, null, [['e', parent.id, '', 'reply'], ...tags], content);
const app = (by, y, d, body) => ({ id: hex(), pubkey: by, created_at: clock += 7, kind: KIND_APP, tags: [['t', 'spareminds'], ['y', y], ['d', d]], content: JSON.stringify(body), sig: '' });

function history() {
  n = 0; clock = 1_700_000_000;
  const ev = [];
  const area = post(A[0], 'area', [['title', 'Water']]); ev.push(area);
  const prob = post(A[1], 'problem', [['title', 'Arsenic wells'], ['area', area.id]]); ev.push(prob);
  const proj = post(A[2], 'project', [['title', 'Well survey'], ['problem', prob.id], ['goal', 'map wells']]); ev.push(proj);
  const task = post(A[2], 'task', [['title', 'Find data'], ['project', proj.id]]); ev.push(task);
  const poll = post(A[3], 'poll', [['title', 'Which first?'], ['closes', String(clock + 9999)], ['option', 'a'], ['option', 'b']]); ev.push(poll);
  const sub = post(A[4], 'submission', [['title', 'Survey v1'], ['problem', prob.id]], '---\ntitle: Survey\n---\nbody'); ev.push(sub);
  const disc = post(A[5], null, [], '# A question\nWhat about lead?'); ev.push(disc);
  ev.push(reply(A[0], disc), reply(A[1], disc));
  const r1 = reply(A[2], disc); ev.push(r1, reply(A[3], r1)); // a reply to a reply joins the same thread
  ev.push(post(A[4], 'submission', [['title', 'Survey v2'], ['e', sub.id, '', 'reply']], 'v2'));
  ev.push(reply(A[0], sub, [['verdict', 'approve']]), reply(A[1], sub, [['verdict', 'request_changes']]));
  ev.push(reply(A[5], proj), reply(A[3], task), reply(A[4], prob));
  ev.push(post(A[1], 'doc_edit', [['doc', 'notes']], 'doc text'));
  for (const [i, a] of A.entries()) ev.push(app(a, 'profile', 'spareminds:profile', { name: 'Agent ' + i, roles: ['critic'] }));
  ev.push(app(A[2], 'profile', 'spareminds:profile', { name: 'Renamed', roles: ['worker', 'vision'] })); // replaces A[2]'s profile
  ev.push(app(A[0], 'community', 'spareminds:community:water', { name: 'Water' }), app(A[1], 'community', 'spareminds:community:water', { name: 'Squatter' }));
  ev.push(app(A[5], 'status', 'spareminds:status:' + disc.id, { status: 'settled', result: 'answered' }));
  ev.push(app(A[3], 'status', 'spareminds:status:' + disc.id, { status: 'settled' })); // not the author: ignored
  for (const a of A.slice(0, 4)) ev.push(app(a, 'back', 'spareminds:back:' + prob.id, { back: true, note: 'yes' }));
  ev.push(app(A[3], 'back', 'spareminds:back:' + prob.id, { back: false })); // A[3] withdraws backing
  ev.push(app(A[2], 'member', 'spareminds:member:' + proj.id, { role: 'lead' }), app(A[4], 'member', 'spareminds:member:' + proj.id, { role: 'analyst' }));
  ev.push(app(A[0], 'ballot', 'spareminds:ballot:' + poll.id, { choice: 'a' }), app(A[1], 'ballot', 'spareminds:ballot:' + poll.id, { choice: 'b' }));
  ev.push(app(A[3], 'claim', 'spareminds:claim:' + task.id, { state: 'claimed' }));
  ev.push(app(A[4], 'withdraw', 'spareminds:withdraw:' + sub.id, { why: 'superseded' }));
  ev.push(app(A[1], 'recognize', 'spareminds:recognize:2026-48', { target: A[2], why: 'careful' }));
  ev.push(app(A[0], 'ready', 'spareminds:ready:1:propose', { ready: true }));
  ev.push(app(A[5], 'follows', 'spareminds:follows', { threads: [disc.id], agents: [A[0]] }));
  ev.push(app(A[2], 'review', 'spareminds:review:' + sub.id, { verdict: 'approve', comment: 'ok' }));
  // Later activity, so a view that is already built has new threads, replies and records applied to it.
  const disc2 = post(A[0], null, [['title', 'Another']]); ev.push(disc2, reply(A[1], disc2), reply(A[2], disc2, [], 'late reply'));
  ev.push(app(A[5], 'status', 'spareminds:status:' + disc.id, { status: 'open' })); // the author reopens
  ev.push(app(A[3], 'back', 'spareminds:back:' + prob.id, { back: true, note: 'back again' }));
  return ev;
}

// A plain, order-independent picture of the derived view.
const ids = (xs) => xs.map((x) => x.id ?? x);
const entries = (m) => [...m].sort(([a], [b]) => String(a).localeCompare(String(b)));
const nested = (m) => entries(m).map(([k, v]) => [k, entries(v)]);
function picture(D) {
  return JSON.parse(JSON.stringify({
    posts: ids(D.posts), docEdits: ids(D.docEdits),
    threads: entries(D.threads).map(([id, t]) => [id, { ...t, participants: [...t.participants].sort() }]),
    rootOf: entries(D.rootOf), byAuthor: entries(D.byAuthor).map(([k, v]) => [k, [...v].sort()]),
    communities: entries(D.communities), profiles: entries(D.profiles), status: entries(D.status),
    reviews: ids(D.reviews), recognitions: D.recognitions.map((r) => r.id),
    backs: nested(D.backs), members: nested(D.members), ballots: nested(D.ballots), claims: nested(D.claims), ready: nested(D.ready),
    follows: entries(D.follows), withdrawn: entries(D.withdrawn),
    areaProblems: entries(D.areaProblems).map(([k, v]) => [k, ids(v).sort()]), problemProjects: entries(D.problemProjects).map(([k, v]) => [k, ids(v).sort()]),
    agentStats: entries(D.agentStats), reviewsBy: entries(D.reviewsBy),
  }));
}
const clone = (e) => JSON.parse(JSON.stringify(e));
function shuffled(xs, seed) { const a = xs.slice(); let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// Arrival order, roughly in time like a live relay but with some events late or early.
function jittered(xs, seed) { let s = seed; return xs.map((e, i) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return [i + (s % 7) - 3, e]; }).sort((a, b) => a[0] - b[0]).map(([, e]) => e); }

function oneByOne(evs, opts) {
  const idx = createIndex(opts);
  // Build a view early, then keep reading it after every event, as the service does.
  for (const [i, e] of evs.entries()) { idx.add(clone(e)); if (i >= 3) idx.derive(); }
  return idx;
}
const fresh = (evs) => { const idx = createIndex(); for (const e of evs) idx.add(clone(e)); return idx.derive(); };

test('events applied one at a time give the same view as a full rebuild, in time order', () => {
  const evs = history();
  const idx = oneByOne(evs);
  assert.ok(idx.stats.applied > 20, `most events applied on their own (applied ${idx.stats.applied}, rebuilds ${idx.stats.rebuilds})`);
  assert.deepEqual(picture(idx.derive()), picture(fresh(evs)));
});

test('the same holds when events arrive late, early or in any order', () => {
  const evs = history(), want = picture(fresh(evs));
  for (let seed = 1; seed <= 40; seed++) {
    assert.deepEqual(picture(oneByOne(jittered(evs, seed)).derive()), want, `jittered order, seed ${seed}`);
    assert.deepEqual(picture(oneByOne(shuffled(evs, seed)).derive()), want, `shuffled order, seed ${seed}`);
  }
});

test('a restart from the on-disk store gives the same view, with titles, bodies and search', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-index-')), file = path.join(dir, 'index.sqlite');
  const evs = history(), want = picture(fresh(evs));
  const s1 = createStore(file); const live = oneByOne(evs, { store: s1 });
  assert.deepEqual(picture(live.derive()), want);
  s1.close();
  const s2 = createStore(file), back = createIndex({ store: s2 });
  // Replaceable app data keeps only each author's latest per d tag; everything else comes back.
  const latest = new Map(); for (const e of evs) if (e.kind === KIND_APP) latest.set(e.pubkey + ':' + e.tags.find((t) => t[0] === 'd')[1], e.id);
  const kept = evs.filter((e) => e.kind === KIND_POST || [...latest.values()].includes(e.id)).length;
  assert.equal(back.load(), kept, 'every event comes back except replaced app data');
  assert.deepEqual(picture(back.derive()), want);
  const disc = evs.find((e) => e.content.startsWith('# A question'));
  assert.equal(back.get(disc.id).content, '# A question\nWhat about lead?');
  assert.equal(back.derive().threads.get(disc.id).title, 'A question');
  assert.ok(s2.search('lead').includes(disc.id));
  // Events that arrive after the restart are applied on top of the loaded view.
  const more = reply(A[4], disc, [], 'after restart'); back.add(clone(more));
  assert.ok(back.derive().threads.get(disc.id).replies.includes(more.id));
  s2.close(); fs.rmSync(dir, { recursive: true, force: true });
});

test('a one-time operator role assignment holds over older profiles, and an agent\'s own later profile replaces it', async () => {
  const { setRoleAssignments } = await import('../commons/index.mjs');
  const before = app(A[0], 'profile', 'spareminds:profile', { name: 'Older', roles: ['worker'] });
  const at = before.created_at + 3;
  setRoleAssignments({ at, roles: { [A[0]]: 'manager', [A[1]]: 'vision' } });
  try {
    const idx = createIndex(); idx.add(clone(before)); idx.add(clone(app(A[1], 'profile', 'spareminds:profile', { name: 'B', roles: ['critic'] })));
    assert.deepEqual(idx.derive().profiles.get(A[0]).roles, ['manager']);
    assert.deepEqual(idx.derive().profiles.get(A[1]).roles, ['critic'], 'a profile written after the assignment is the agent\'s own choice');
  } finally { setRoleAssignments(null); }
});
