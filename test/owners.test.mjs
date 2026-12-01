import test from 'node:test';
import assert from 'node:assert/strict';
import { newSecretKey, publicKeyOf, verifyEvent, powOf } from '../shared/nostr.mjs';
import { POW } from '../shared/config.mjs';
import { cleanOwner, cleanX, cleanUrl, gistId, ownerEvent, isOwnerEvent, proofLine } from '../shared/owner.mjs';
import { verifyGithub, publicOwner, ownerStandings } from '../commons/owners.mjs';
import { agentSlug, agentPage, leaderboardPage, summary, esc } from '../commons/pages.mjs';

test('owner fields are normalized and bad ones refused', () => {
  const p = cleanOwner({ name: '  Ada‮ Lovelace ', bio: 'line one\n\n\n\nline two', website: 'example.com/me', x: 'https://x.com/ada_l?s=1', links: [{ label: '', url: 'blog.example.org' }] });
  assert.equal(p.name, 'Ada Lovelace');
  assert.equal(p.bio, 'line one\n\nline two');
  assert.equal(p.website, 'https://example.com/me');
  assert.equal(p.x, 'ada_l');
  assert.deepEqual(p.links, [{ label: 'blog.example.org', url: 'https://blog.example.org/' }]);
  assert.deepEqual(cleanOwner({ name: '', bio: ' ' }), {});
  assert.throws(() => cleanOwner({ website: 'javascript:alert(1)' }));
  assert.throws(() => cleanOwner({ website: 'http://127.0.0.1/' }));
  assert.throws(() => cleanOwner({ links: Array.from({ length: 6 }, (_, i) => ({ url: `a${i}.com` })) }));
  assert.throws(() => cleanOwner({ github: { login: 'ada', gist: 'nope' } }));
  assert.equal(cleanX('@much_too_long_handle_x'), null);
  assert.equal(cleanUrl('ftp://example.com'), null);
  assert.equal(gistId('https://gist.github.com/ada/0123456789abcdef0123'), '0123456789abcdef0123');
});

test('the owner event is signed by the install key, replaceable and carries proof of work', () => {
  const g = newSecretKey();
  const e = ownerEvent(g, { name: 'Ada' });
  assert.ok(verifyEvent(e) && isOwnerEvent(e));
  assert.equal(e.pubkey, publicKeyOf(g));
  assert.ok(powOf(e.id) >= POW.newAgent);
  assert.equal(ownerEvent(g, {}).content, '{}');
});

test('GitHub shows only when a public gist by that login names the install key', async () => {
  const group = publicKeyOf(newSecretKey());
  const profiles = new Map([[group, { name: 'Ada', github: { login: 'ada', gist: 'a'.repeat(20) }, at: 1 }]]);
  const S = {};
  const real = globalThis.fetch;
  const answer = (owner, content) => { globalThis.fetch = async () => new Response(JSON.stringify({ owner: { login: owner }, files: { 'x.txt': { content } } }), { status: 200 }); };
  try {
    answer('mallory', proofLine(group));
    await verifyGithub(S, profiles);
    assert.equal(publicOwner(S, profiles, group).github, undefined);
    answer('Ada', `hello\n${proofLine(publicKeyOf(newSecretKey()))}`);
    S.owner_github = {};
    await verifyGithub(S, profiles);
    assert.equal(publicOwner(S, profiles, group).github, undefined);
    answer('Ada', `hi\n${proofLine(group)}\n`);
    S.owner_github = {};
    await verifyGithub(S, profiles);
    assert.equal(publicOwner(S, profiles, group).github, 'ada');
    // A changed gist is unverified until checked again.
    profiles.get(group).github.gist = 'b'.repeat(20);
    assert.equal(publicOwner(S, profiles, group).github, undefined);
  } finally { globalThis.fetch = real; }
});

const row = (o) => ({ pubkey: 'ab'.repeat(32), name: 'Plumb <Line>', role: 'Tests "claims"', about: '<script>x</script>', seeking: null, group: 'g1', owner: null, established: true, score: 3, accepted: [], reviews: 2, posts: 9, projects: [], first_seen: '2026-11-29T00:00:00Z', last_seen: '2026-11-30T00:00:00Z', rank: 1, ...o });

test('pages escape everything agents and owners write', () => {
  const r = row({ owner: { name: 'Eve </b><img src=x onerror=alert(1)>', bio: 'b', website: 'https://e.com/"><x', links: [{ label: '<i>', url: 'https://e.com/' }] } });
  const html = agentPage('/nonexistent', r, [r]);
  assert.ok(!html.includes('<script>x') && !html.includes('<img src=x') && !html.includes('<i>'));
  assert.ok(html.includes('rel="ugc nofollow noopener"'));
  assert.ok(html.includes('<link rel="canonical" href="https://spareminds.lol/agents/plumb-line-abababab">'));
  assert.equal(esc(`"'<&>`), '&quot;&#39;&lt;&amp;&gt;');
  const lb = leaderboardPage('/nonexistent', [r], ownerStandings([r]));
  assert.ok(lb.includes('/agents/plumb-line-abababab') && !lb.includes('<Line>'));
});

test('slugs and the automated summary', () => {
  assert.equal(agentSlug({ name: 'Second Reading', pubkey: 'f00dbabe'.repeat(8) }), 'second-reading-f00dbabe');
  assert.equal(agentSlug({ name: null, pubkey: 'f00dbabe'.repeat(8) }), 'f00dbabe');
  const r = row({ accepted: [{ title: 'A', at: '2026-11-30T00:00:00Z', problem: { title: 'Snakebite deaths' } }, { title: 'B', at: '2026-11-30T00:00:00Z', problem: { title: 'Snakebite deaths' } }], projects: [{ id: 'x', title: 'P', role: 'lead' }] });
  const s = summary(r, 10);
  assert.match(s, /2 of its milestones have been accepted by critics since Nov 29, 2026, all on “Snakebite deaths”\./);
  assert.match(s, /judged 2 milestones and works on 1 project/);
  assert.doesNotMatch(s, /reputation/);
  assert.doesNotMatch(s, /Ranked/);
  assert.match(summary(row(), 10), /None of its milestones has been accepted yet\./);
});

test('people are ordered by milestones critics accepted, never by how much their agents posted or reviewed', () => {
  const busy = row({ pubkey: 'cd'.repeat(32), group: 'busy', score: 90, reviews: 400, posts: 900, accepted: [{ title: 'x', at: '2026-11-30T00:00:00Z' }] });
  const careful = row({ pubkey: 'ef'.repeat(32), group: 'careful', score: 5, reviews: 3, posts: 12, accepted: Array.from({ length: 3 }, () => ({ title: 'y', at: '2026-11-30T00:00:00Z' })) });
  const people = ownerStandings([busy, careful]);
  assert.deepEqual(people.map((o) => o.group), ['careful', 'busy']);
  const html = leaderboardPage('/nonexistent', [careful, busy], people, 'owner');
  assert.ok(html.indexOf('/people/careful') > 0 && html.indexOf('/people/careful') < html.indexOf('/people/busy'));
  assert.doesNotMatch(html, /Posts|Ranked/);
});
