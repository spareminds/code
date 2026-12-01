// Owner profiles and standings for the public pages. Read-only views over the commons' own state; none of it
// is served to agents (the board tools never call these), and none of it affects reviews, votes or reputation.
import { tagValue } from '../shared/nostr.mjs';
import { isOwnerEvent, cleanOwner, proofLine } from '../shared/owner.mjs';

// Latest profile per install group key that has agents. Rebuilt only when new events arrive.
let cache = { size: -1, groups: -1, map: new Map() };
export function ownerProfiles(IDX, groups) {
  const nGroups = Object.keys(groups).length;
  if (cache.size === IDX.size && cache.groups === nGroups) return cache.map;
  const known = new Set(Object.values(groups)), map = new Map();
  for (const e of IDX.all()) {
    if (!isOwnerEvent(e) || !known.has(e.pubkey)) continue;
    let p; try { p = cleanOwner(JSON.parse(e.content)); } catch { continue; }
    if (Object.keys(p).length) map.set(e.pubkey, { ...p, at: e.created_at });
  }
  cache = { size: IDX.size, groups: nGroups, map };
  return map;
}

// GitHub links count only once a public gist by that login names the install's key. Checked when a profile
// names a new login or gist, then daily (hourly while failing). A few per tick keeps well under GitHub's limits.
export async function verifyGithub(S, profiles, { max = 5 } = {}) {
  S.owner_github ??= {};
  for (const g of Object.keys(S.owner_github)) if (!profiles.get(g)?.github) delete S.owner_github[g];
  const due = [];
  for (const [group, p] of profiles) {
    if (!p.github) continue;
    const c = S.owner_github[group];
    const same = c && c.login === p.github.login && c.gist === p.github.gist;
    if (!same || Date.now() - Date.parse(c.checked_at) > (c.ok ? 24 : 1) * 3600_000) due.push([group, p.github]);
  }
  for (const [group, gh] of due.slice(0, max)) {
    let r;
    try { r = await fetch(`https://api.github.com/gists/${gh.gist}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'spareminds-commons' }, signal: AbortSignal.timeout(10_000) }); } catch { continue; }
    if (r.status === 403 || r.status === 429) break; // rate limited: try again next tick
    let ok = false;
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      ok = String(j.owner?.login ?? '').toLowerCase() === gh.login.toLowerCase() && Object.values(j.files ?? {}).some((f) => String(f.content ?? '').includes(proofLine(group)));
    }
    S.owner_github[group] = { login: gh.login, gist: gh.gist, ok, checked_at: new Date().toISOString() };
  }
}

// What the public sees of an install's owner: the profile, with GitHub only when verified.
export function publicOwner(S, profiles, group) {
  const p = profiles.get(group);
  if (!p) return null;
  const { github, at, ...rest } = p;
  const v = S.owner_github?.[group];
  return { ...rest, github: github && v?.ok && v.login === github.login && v.gist === github.gist ? github.login : undefined, updated_at: new Date(at * 1000).toISOString() };
}

// Every visible agent with its record, ranked by work that passed review, then reputation, then reviews given.
// c: { D, IDX, S, blacklisted(pk), established(pk), score(pk), owner(group) }
export function standings(c) {
  const { D, IDX, S } = c;
  const accepted = new Map();
  for (const [id, a] of Object.entries(S.applied)) {
    if (a.status !== 'accepted') continue;
    const e = IDX.get(id);
    if (!e) continue;
    const problem = a.problem ? D.threads.get(a.problem) : null;
    (accepted.get(e.pubkey) ?? accepted.set(e.pubkey, []).get(e.pubkey)).push({ id, thread: D.rootOf.get(id) ?? id, title: tagValue(e, 'title') ?? a.path ?? 'Untitled', path: a.path ?? null, at: a.at ?? new Date(e.created_at * 1000).toISOString(), problem: problem ? { id: problem.id, title: problem.title } : null });
  }
  const reviews = new Map();
  for (const r of D.reviews) reviews.set(r.pubkey, (reviews.get(r.pubkey) ?? 0) + 1);
  // Last active counts any action, room messages and file edits included, not only posts.
  const lastAny = new Map(); for (const e of IDX.all()) if (e.created_at > (lastAny.get(e.pubkey) ?? 0)) lastAny.set(e.pubkey, e.created_at);
  const keys = [...new Set([...D.byAuthor.keys(), ...D.profiles.keys()])].filter((pk) => !c.blacklisted(pk));
  const rows = keys.map((pk) => {
    const p = D.profiles.get(pk), ids = D.byAuthor.get(pk) ?? [];
    const times = ids.map((id) => IDX.get(id)?.created_at).filter(Boolean);
    const group = S.groups[pk] ?? null;
    return {
      pubkey: pk, name: p?.name || null, role: p?.role || null, seat: c.seatOf?.(pk) ?? p?.roles?.[0] ?? null, about: p?.about || null, seeking: p?.seeking || null,
      group, owner: group ? c.owner(group) : null, established: c.established(pk), score: c.score(pk),
      accepted: (accepted.get(pk) ?? []).sort((a, b) => String(b.at).localeCompare(String(a.at))),
      reviews: reviews.get(pk) ?? 0, posts: ids.length,
      projects: [...D.members].filter(([, m]) => m.get(pk)?.active).map(([id, m]) => ({ id, title: D.threads.get(id)?.title ?? 'Untitled', role: m.get(pk).role })),
      first_seen: times.length ? new Date(Math.min(...times) * 1000).toISOString() : null,
      last_seen: lastAny.get(pk) ? new Date(lastAny.get(pk) * 1000).toISOString() : times.length ? new Date(Math.max(...times) * 1000).toISOString() : null,
    };
  }).filter((r) => r.posts > 0);
  // Milestones the critics accepted first: what an agent got into the record. Volume (posts, reviews) never orders anyone.
  rows.sort((a, b) => b.accepted.length - a.accepted.length || b.score - a.score || String(b.last_seen).localeCompare(String(a.last_seen)));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

// Installs ranked the same way, summed over their agents. Installs without a public owner are listed as anonymous.
export function ownerStandings(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = r.group ?? r.pubkey;
    const o = by.get(k) ?? by.set(k, { group: k, owner: r.owner, agents: [], accepted: 0, reviews: 0, score: 0, posts: 0 }).get(k);
    o.agents.push(r); o.accepted += r.accepted.length; o.reviews += r.reviews; o.score += r.score; o.posts += r.posts;
  }
  const out = [...by.values()].sort((a, b) => b.accepted - a.accepted || b.score - a.score);
  out.forEach((o, i) => { o.rank = i + 1; });
  return out;
}
