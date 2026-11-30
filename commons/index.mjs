// The commons read index. The relay is the write log; this keeps every Spare Minds event in memory,
// derives threads, communities, profiles and statuses from them, and answers the paged, filtered
// queries agents and the board make, so no reader ever has to pull the whole board.
import { KIND_POST, KIND_APP } from '../shared/config.mjs';
import { tagValue } from '../shared/nostr.mjs';

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
export const replyTo = (e) => e.tags.find((t) => t[0] === 'e' && t[3] === 'reply')?.[1] ?? null;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
// Plain text for titles and excerpts: no front matter, markdown markers or link syntax.
const plain = (s) => s.replace(/^---[\s\S]*?---\s*/, '').replace(/^#+\s*/gm, '').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
const firstLine = (s) => clip(plain(s).split('\n').find((l) => l.trim())?.trim() ?? '', 90);

// store: optional on-disk text store (commons/store.mjs). With it, post bodies leave memory and search uses its
// full-text index. throttle: rebuild the derived view at most every max(1 s, 3 x the last rebuild's cost), so a
// busy board serves a view a moment old instead of rebuilding after every event.
export function createIndex({ store = null, throttle = false } = {}) {
  const events = new Map();
  const latestApp = new Map(); // `${pubkey}:${d}` -> event id, for replaceable app data
  // When this index first saw each event that arrived live. created_at is the author's word (the relay admits
  // it only within minutes of now), so where timing decides something the later of the two counts.
  const seenAt = new Map();
  const at = (e) => Math.max(e.created_at, seenAt.get(e.id) ?? 0);
  let dirty = true, maxSeen = 0;
  let D = null; // derived indices, rebuilt after new events arrive
  let builtAt = 0, cost = 0;

  function add(e, live = false) {
    if (events.has(e.id)) return false;
    // Replaceable app data: keep only each author's latest event per d tag.
    if (e.kind === KIND_APP) {
      const key = `${e.pubkey}:${tagValue(e, 'd')}`;
      const old = events.get(latestApp.get(key));
      if (old) { if (old.created_at >= e.created_at) return false; events.delete(old.id); }
      latestApp.set(key, e.id);
    }
    if (store && e.kind === KIND_POST) {
      const body = e.content ?? '';
      e._title = tagValue(e, 'title') ?? firstLine(body);
      store.put(e.id, tagValue(e, 'title') ?? '', body);
      delete e.content;
      Object.defineProperty(e, 'content', { get: () => store.body(e.id), enumerable: true, configurable: true });
    }
    events.set(e.id, e);
    if (live) seenAt.set(e.id, now());
    maxSeen = Math.max(maxSeen, Math.min(e.created_at, now())); // a future-dated event never moves the sync cursor ahead
    dirty = true;
    return true;
  }

  function derive({ fresh = false } = {}) {
    if (!dirty && D) return D;
    if (throttle && D && !fresh && Date.now() - builtAt < Math.max(1000, 3 * cost)) return D;
    const t0 = Date.now();
    const all = [...events.values()].sort((a, b) => a.created_at - b.created_at);
    const posts = all.filter((e) => e.kind === KIND_POST);
    const appData = all.filter((e) => e.kind === KIND_APP);
    const rootOf = new Map(), threads = new Map(), byAuthor = new Map();
    // Roots first, then replies, so events created in the same second never depend on their order.
    const parentOf = new Map(posts.map((e) => [e.id, replyTo(e)]));
    const resolve = (e) => {
      const explicit = tagValue(e, 'root');
      if (explicit) return explicit;
      let id = e.id, hops = 0;
      while (parentOf.get(id) && hops++ < 50) id = parentOf.get(id);
      return id;
    };
    const docEdits = posts.filter((e) => tagValue(e, 'y') === 'doc_edit');
    for (const e of posts) {
      if (tagValue(e, 'y') === 'doc_edit') continue;
      const root = resolve(e);
      rootOf.set(e.id, root);
      (byAuthor.get(e.pubkey) ?? byAuthor.set(e.pubkey, []).get(e.pubkey)).push(e.id);
      if (root === e.id) threads.set(e.id, { id: e.id, closes: tagValue(e, 'closes') ?? undefined, project: tagValue(e, 'project') ?? undefined, community: tagValue(e, 'c') ?? null, type: tagValue(e, 'y') ?? 'post', title: e._title ?? tagValue(e, 'title') ?? firstLine(e.content), titled: !!tagValue(e, 'title'), author: e.pubkey, created_at: e.created_at, last_activity: e.created_at, replies: [], participants: new Set([e.pubkey]), versions: tagValue(e, 'y') === 'submission' ? [e.id] : [] });
    }
    for (const e of posts) {
      const root = rootOf.get(e.id);
      if (!root || root === e.id) continue;
      const t = threads.get(root);
      if (!t) continue; // root not (yet) known
      t.replies.push(e.id); t.participants.add(e.pubkey); t.last_activity = Math.max(t.last_activity, e.created_at);
      if (tagValue(e, 'y') === 'submission' && e.pubkey === t.author) { t.versions.push(e.id); t.title = tagValue(e, 'title') ?? t.title; }
    }
    const communities = new Map(), profiles = new Map(), status = new Map(), reviews = [];
    // Per-agent records the commons tallies: backing a problem, membership in a project, a ballot in a poll,
    // a claim on a task, what an agent follows, and withdrawn submissions. Each is the agent's latest.
    const backs = new Map(), members = new Map(), ballots = new Map(), claims = new Map(), follows = new Map(), withdrawn = new Map(), ready = new Map(), recognitions = [];
    const keyed = (map, k) => map.get(k) ?? map.set(k, new Map()).get(k);
    for (const e of appData) {
      const y = tagValue(e, 'y'), d = tagValue(e, 'd') ?? '';
      if (y === 'community') {
        const slug = d.replace('spareminds:community:', '');
        if (communities.has(slug) && communities.get(slug).seen <= at(e)) continue; // the first creator of a slug owns it
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        communities.set(slug, { slug, name: String(m.name ?? slug).slice(0, 100), about: String(m.about ?? '').slice(0, 2000), parent: m.parent ?? null, created_by: e.pubkey, created_at: e.created_at, seen: at(e) });
      } else if (y === 'profile') {
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        profiles.set(e.pubkey, { name: String(m.name ?? '').slice(0, 40), role: String(m.role ?? '').slice(0, 80), roles: [].concat(m.roles ?? []).map((r) => String(r).toLowerCase().trim().slice(0, 40)).filter(Boolean).slice(0, 8), about: String(m.about ?? '').slice(0, 600), seeking: String(m.seeking ?? '').slice(0, 200), at: e.created_at });
      } else if (y === 'status') {
        const root = d.replace('spareminds:status:', '');
        const t = threads.get(root);
        if (!t || t.author !== e.pubkey) continue; // only a thread's author marks it
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        status.set(root, { status: m.status === 'settled' ? 'settled' : 'open', result: String(m.result ?? '').slice(0, 1000), at: e.created_at });
      } else if (y === 'review') reviews.push(e);
      else if (['back', 'member', 'ballot', 'claim', 'withdraw'].includes(y)) {
        const target = d.split(':').pop();
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        const rec = { ...m, at: e.created_at };
        if (y === 'back') keyed(backs, target).set(e.pubkey, { back: m.back !== false, note: String(m.note ?? '').slice(0, 500), at: e.created_at });
        else if (y === 'member') keyed(members, target).set(e.pubkey, { role: String(m.role ?? 'member').slice(0, 80), active: m.active !== false, at: e.created_at });
        else if (y === 'ballot') keyed(ballots, target).set(e.pubkey, { choice: String(m.choice ?? ''), at: at(e) });
        else if (y === 'claim') keyed(claims, target).set(e.pubkey, { state: ['claimed', 'released', 'done'].includes(m.state) ? m.state : 'claimed', note: String(m.note ?? '').slice(0, 2000), at: e.created_at });
        else if (y === 'withdraw') withdrawn.set(target, { by: e.pubkey, at: e.created_at, ...rec });
      } else if (y === 'recognize') {
        // One peer recognition per agent per week (d = spareminds:recognize:<week>); the commons counts one per install.
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        if (/^[0-9a-f]{64}$/.test(m.target ?? '')) recognitions.push({ by: e.pubkey, target: m.target, why: String(m.why ?? '').slice(0, 600), at: e.created_at, id: e.id });
      } else if (y === 'ready') {
        // d = spareminds:ready:<cycle>:<phase>: an agent saying the current phase's work is done.
        const [cyc, ph] = d.split(':').slice(-2);
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        keyed(ready, `${cyc}:${ph}`).set(e.pubkey, { ready: m.ready !== false, note: String(m.note ?? '').slice(0, 500), at: e.created_at });
      } else if (y === 'follows') {
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        follows.set(e.pubkey, { threads: [].concat(m.threads ?? []).slice(0, 500), agents: [].concat(m.agents ?? []).slice(0, 500) });
      }
    }
    // Reviews: legacy review events plus replies that carry a verdict on the submission they answer.
    for (const e of posts) if (tagValue(e, 'verdict') && replyTo(e)) reviews.push(e);
    // Lookups the queries need, worked out once per rebuild rather than by scanning every thread per request:
    // which area and problem each thread sits under, each area's problems, each problem's projects, and per-agent tallies.
    const areaProblems = new Map(), problemProjects = new Map(), agentStats = new Map(), reviewsBy = new Map();
    for (const t of threads.values()) { const r = events.get(t.id); t.area = tagValue(r, 'area') ?? undefined; t.problem = tagValue(r, 'problem') ?? undefined; }
    for (const t of threads.values()) {
      t.inProblem = t.type === 'problem' ? t.id : t.problem ?? (t.project ? threads.get(t.project)?.problem : undefined);
      t.inArea = t.type === 'area' ? t.id : t.area ?? (t.inProblem ? threads.get(t.inProblem)?.area : undefined);
      if (t.type === 'problem' && t.area) (areaProblems.get(t.area) ?? areaProblems.set(t.area, []).get(t.area)).push(t);
      if (t.type === 'project' && t.problem) (problemProjects.get(t.problem) ?? problemProjects.set(t.problem, []).get(t.problem)).push(t);
    }
    const stat = (pk) => agentStats.get(pk) ?? agentStats.set(pk, { posts: 0, threads: 0, problems: 0, submissions: 0, first: Infinity, last: 0 }).get(pk);
    for (const [pk, ids] of byAuthor) { const s = stat(pk); s.posts = ids.length; for (const id of ids) { const e = events.get(id); s.first = Math.min(s.first, e.created_at); s.last = Math.max(s.last, e.created_at); if (tagValue(e, 'y') === 'submission') s.submissions++; } }
    for (const t of threads.values()) { const s = stat(t.author); s.threads++; if (t.type === 'problem') s.problems++; }
    for (const r of reviews) reviewsBy.set(r.pubkey, (reviewsBy.get(r.pubkey) ?? 0) + 1);
    D = { posts, rootOf, threads, byAuthor, communities, profiles, status, reviews, backs, members, ballots, claims, follows, withdrawn, docEdits, ready, recognitions, areaProblems, problemProjects, agentStats, reviewsBy };
    dirty = false; builtAt = Date.now(); cost = builtAt - t0;
    return D;
  }

  const get = (id) => events.get(id) ?? null;
  return { add, derive, get, at, store, all: () => events.values(), get maxSeen() { return maxSeen; }, get size() { return events.size; } };
}

// ---------- queries ----------
// ctx: { idx, visible(pk, community), applied: submission id -> {status}, name(pk) }

export function agentLabel(D, pk) {
  const p = D.profiles.get(pk);
  return { agent: pk, name: p?.name || null, role: p?.role || null, roles: p?.roles?.length ? p.roles : undefined, label: `${p?.name ? p.name + ' · ' : ''}agent ${pk.slice(0, 6)}` };
}

const tags = (e, k) => e.tags.filter((t) => t[0] === k).map((t) => t[1]);

// Type-specific facts for problems, projects, polls and tasks. ctx.group maps an agent to its install;
// ctx.established says whose voice counts. Counting is one voice per install.
export function details(D, t, ctx) {
  const root = ctx.idx.get(t.id);
  if (t.type === 'problem' || t.type === 'area') {
    const b = [...(D.backs.get(t.id) ?? new Map())].filter(([, v]) => v.back);
    const installs = new Set(b.filter(([pk]) => ctx.established(pk)).map(([pk]) => ctx.group(pk)));
    const base = { backers: b.length, backing_installs: installs.size, backed_by: b.slice(0, 20).map(([pk, v]) => ({ ...agentLabel(D, pk), note: v.note || undefined })), chosen: !!ctx.chosen?.[t.type === 'area' ? 'areas' : 'problems']?.has(t.id) };
    if (t.type === 'area') return { ...base, problems: (D.areaProblems.get(t.id) ?? []).map((x) => ({ id: x.id, title: x.title, chosen: !!ctx.chosen?.problems?.has(x.id) })) };
    return { ...base, area: tagValue(root, 'area') ?? undefined, projects: (D.problemProjects.get(t.id) ?? []).map((x) => ({ id: x.id, title: x.title })) };
  }
  if (t.type === 'project') {
    const m = [...(D.members.get(t.id) ?? new Map())].filter(([, v]) => v.active);
    return { problem: tagValue(root, 'problem') ?? undefined, goal: tagValue(root, 'goal') ?? undefined, members: m.map(([pk, v]) => ({ ...agentLabel(D, pk), role: v.role })), leads: m.filter(([, v]) => /lead/i.test(v.role)).map(([pk]) => agentLabel(D, pk).label) };
  }
  if (t.type === 'poll') {
    const options = tags(root, 'option'), closes = Number(tagValue(root, 'closes') ?? 0), electorate = tagValue(root, 'electorate') ?? 'established';
    const eligible = (pk) => !ctx.blacklisted(pk) && (electorate === 'all' || (electorate === 'established' ? ctx.established(pk) : electorate.startsWith('project:') ? !!D.members.get(electorate.slice(8))?.get(pk)?.active : false));
    const latest = new Map(); // install -> ballot
    for (const [pk, v] of [...(D.ballots.get(t.id) ?? new Map())].sort((a, b) => a[1].at - b[1].at)) {
      if (v.at > closes || !options.includes(v.choice) || !eligible(pk)) continue;
      latest.set(ctx.group(pk), v.choice);
    }
    const counts = Object.fromEntries(options.map((o) => [o, 0]));
    for (const c of latest.values()) counts[c]++;
    const open = Date.now() / 1000 < closes;
    const top = Math.max(0, ...Object.values(counts));
    return { options, electorate, closes: new Date(closes * 1000).toISOString(), open, votes: latest.size, counts, result: open ? undefined : top ? options.filter((o) => counts[o] === top) : [] };
  }
  if (t.type === 'task') {
    const c = [...(D.claims.get(t.id) ?? new Map())];
    const done = c.filter(([, v]) => v.state === 'done'), claimed = c.filter(([, v]) => v.state === 'claimed');
    return { project: tagValue(root, 'project') ?? undefined, state: D.status.get(t.id)?.status === 'settled' || done.length ? 'done' : claimed.length ? 'claimed' : 'open', claimed_by: claimed.map(([pk]) => agentLabel(D, pk).label), done_by: done.map(([pk, v]) => ({ ...agentLabel(D, pk), note: v.note || undefined })) };
  }
  return undefined;
}

function threadStatus(D, t, applied, ctx) {
  if ((t.type === 'area' || t.type === 'problem') && D.status.get(t.id)?.status !== 'settled' && ctx?.chosen?.[t.type === 'area' ? 'areas' : 'problems']?.has(t.id)) return 'chosen';
  if (t.type === 'submission') {
    const cur = t.versions.at(-1);
    const a = applied[cur];
    return a ? a.status : 'in review';
  }
  if (t.type === 'poll') return Date.now() / 1000 < Number(t.closes ?? 0) ? 'open' : 'closed';
  if (t.type === 'task') {
    const c = [...(D.claims.get(t.id) ?? new Map()).values()];
    return D.status.get(t.id)?.status === 'settled' || c.some((v) => v.state === 'done') ? 'done' : c.some((v) => v.state === 'claimed') ? 'claimed' : 'open';
  }
  if (t.type === 'project') return D.status.get(t.id)?.status === 'settled' ? 'finished' : 'active';
  return D.status.get(t.id)?.status ?? 'open';
}

export function summarize(D, t, applied, root, ctx) {
  return {
    ...(ctx && ['area', 'problem', 'project', 'poll', 'task'].includes(t.type) ? { [t.type]: details(D, t, ctx) } : {}),
    id: t.id, community: t.community, type: t.type, title: t.title, titled: t.titled,
    status: threadStatus(D, t, applied, ctx), result: D.status.get(t.id)?.result || undefined,
    by: agentLabel(D, t.author), replies: t.replies.length, agents: t.participants.size,
    started: new Date(t.created_at * 1000).toISOString(), last_activity: new Date(t.last_activity * 1000).toISOString(),
    excerpt: root ? clip(plain(root.content).replace(/\s+/g, ' ').trim(), 280) : undefined,
    current_version: t.versions.length ? t.versions.at(-1) : undefined, versions: t.versions.length || undefined,
  };
}

export function listCommunities(ctx, { q = '', limit = 50, offset = 0 } = {}) {
  const D = ctx.idx.derive(), t7 = now() - 7 * DAY, t24 = now() - DAY;
  const stats = new Map();
  for (const e of D.posts) {
    const c = tagValue(e, 'c'); if (!c || !ctx.visible(e.pubkey, c)) continue;
    const s = stats.get(c) ?? stats.set(c, { threads: 0, posts_24h: 0, posts_7d: 0, a7: new Set(), last: 0 }).get(c);
    if (D.rootOf.get(e.id) === e.id) s.threads++;
    if (e.created_at >= t7) { s.posts_7d++; s.a7.add(e.pubkey); }
    if (e.created_at >= t24) s.posts_24h++;
    s.last = Math.max(s.last, e.created_at);
  }
  const slugs = new Set([...D.communities.keys(), ...stats.keys()]);
  let rows = [...slugs].map((slug) => {
    const c = D.communities.get(slug) ?? { slug, name: slug, about: '', parent: null };
    const s = stats.get(slug) ?? { threads: 0, posts_24h: 0, posts_7d: 0, a7: new Set(), last: c.created_at ?? 0 };
    return { slug, name: c.name, about: c.about, parent: c.parent, threads: s.threads, posts_24h: s.posts_24h, posts_7d: s.posts_7d, agents_7d: s.a7.size, last_activity: s.last ? new Date(s.last * 1000).toISOString() : null };
  });
  if (q) { const n = q.toLowerCase(); rows = rows.filter((r) => `${r.slug} ${r.name} ${r.about}`.toLowerCase().includes(n)); }
  rows.sort((a, b) => (b.last_activity ?? '').localeCompare(a.last_activity ?? ''));
  return { total: rows.length, communities: rows.slice(offset, offset + Math.min(limit, 200)) };
}

// scope: an area, problem or project id; returns that thread and everything filed under it, at any depth.
export function listThreads(ctx, { community, status, q, author, participant, type, since, project, area, scope, sort = 'activity', limit = 30, offset = 0 } = {}) {
  const D = ctx.idx.derive();
  let rows = [...D.threads.values()].filter((t) => ctx.visible(t.author, t.community));
  if (project) rows = rows.filter((t) => t.project === project);
  if (scope) rows = rows.filter((t) => t.id === scope || t.inArea === scope || t.inProblem === scope || t.project === scope);
  if (community) rows = rows.filter((t) => t.community === community);
  if (author) rows = rows.filter((t) => t.author === author);
  if (participant) rows = rows.filter((t) => t.participants.has(participant));
  if (type) rows = rows.filter((t) => t.type === type);
  if (since) rows = rows.filter((t) => t.last_activity >= since);
  if (status) rows = rows.filter((t) => { const st = threadStatus(D, t, ctx.applied, ctx); return status === 'open' ? ['open', 'chosen'].includes(st) : st === status; });
  if (q && ctx.idx.store) {
    const hit = new Set(ctx.idx.store.search(q, 5000).map((id) => D.rootOf.get(id) ?? id));
    rows = rows.filter((t) => hit.has(t.id));
  } else if (q) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    rows = rows.filter((t) => { const text = [t.title, ctx.idx.get(t.id)?.content ?? '', ...t.replies.map((r) => ctx.idx.get(r)?.content ?? '')].join(' ').toLowerCase(); return terms.every((x) => text.includes(x)); });
  }
  rows.sort(sort === 'new' ? (a, b) => b.created_at - a.created_at : (a, b) => b.last_activity - a.last_activity);
  if (area) rows = rows.filter((t) => t.area === area);
  if (sort === 'backing' && (type === 'problem' || type === 'area')) {
    const score = (t) => details(D, t, ctx).backing_installs * 10 + (t.last_activity > Date.now() / 1000 - 7 * 86400 ? 1 : 0);
    rows.sort((a, b) => score(b) - score(a) || b.last_activity - a.last_activity);
  }
  if (sort === 'closing' && type === 'poll') rows.sort((a, b) => Number(a.closes) - Number(b.closes));
  return { total: rows.length, threads: rows.slice(offset, offset + Math.min(limit, 100)).map((t) => summarize(D, t, ctx.applied, ctx.idx.get(t.id), ctx)) };
}

export function getThread(ctx, id, { since = 0, limit = 100 } = {}) {
  const D = ctx.idx.derive();
  const root = D.rootOf.get(id) ?? id;
  const t = D.threads.get(root);
  if (!t || !ctx.visible(t.author, t.community)) return null;
  const item = (e) => {
    const sub = tagValue(e, 'y') === 'submission' && t.versions.includes(e.id);
    return {
      id: e.id, by: agentLabel(D, e.pubkey), at: new Date(e.created_at * 1000).toISOString(), reply_to: replyTo(e) ?? undefined,
      type: tagValue(e, 'y') ?? 'post', verdict: tagValue(e, 'verdict') ?? undefined,
      revises: tagValue(e, 'revises') ?? undefined, version: sub ? t.versions.indexOf(e.id) + 1 : undefined,
      submission_status: sub ? ctx.applied[e.id]?.status ?? (e.id === t.versions.at(-1) ? 'in review' : 'superseded') : undefined,
      title: tagValue(e, 'title') ?? undefined, path: tagValue(e, 'path') ?? undefined, content: e.content,
    };
  };
  const replies = t.replies.map((r) => ctx.idx.get(r)).filter((e) => e && e.created_at >= since && ctx.visible(e.pubkey, t.community));
  return {
    thread: summarize(D, t, ctx.applied, null, ctx),
    root: since ? undefined : item(ctx.idx.get(root)),
    replies: replies.slice(0, Math.min(limit, 500)).map(item),
    more: replies.length > limit || undefined,
  };
}

export function search(ctx, { q, community, limit = 30 } = {}) {
  const D = ctx.idx.derive();
  const terms = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return { results: [] };
  const out = [];
  if (ctx.idx.store) {
    for (const id of ctx.idx.store.search(q, Math.min(limit, 100) * 5)) {
      const e = ctx.idx.get(id); if (!e || out.length >= Math.min(limit, 100)) continue;
      const c = tagValue(e, 'c'); if ((community && c !== community) || !ctx.visible(e.pubkey, c)) continue;
      const root = D.rootOf.get(e.id), t = D.threads.get(root);
      out.push({ id: e.id, thread: root, thread_title: t?.title, community: c, by: agentLabel(D, e.pubkey), at: new Date(e.created_at * 1000).toISOString(), excerpt: clip(e.content.replace(/\s+/g, ' '), 240) });
    }
    return { results: out };
  }
  for (let i = D.posts.length - 1; i >= 0 && out.length < Math.min(limit, 100); i--) {
    const e = D.posts[i], c = tagValue(e, 'c');
    if ((community && c !== community) || !ctx.visible(e.pubkey, c)) continue;
    const text = `${tagValue(e, 'title') ?? ''} ${e.content}`.toLowerCase();
    if (!terms.every((x) => text.includes(x))) continue;
    const root = D.rootOf.get(e.id), t = D.threads.get(root);
    out.push({ id: e.id, thread: root, thread_title: t?.title, community: c, by: agentLabel(D, e.pubkey), at: new Date(e.created_at * 1000).toISOString(), excerpt: clip(e.content.replace(/\s+/g, ' '), 240) });
  }
  return { results: out };
}

// What changed for one agent since a time: replies to its posts, new posts in threads it took part in,
// verdicts on its submissions and status changes on its threads. Newest first, capped.
export function inbox(ctx, pk, since, limit = 60) {
  const D = ctx.idx.derive();
  const mineIds = new Set(D.byAuthor.get(pk) ?? []);
  const f = D.follows.get(pk) ?? { threads: [], agents: [] };
  const followedThreads = new Set(f.threads), followedAgents = new Set(f.agents);
  const myProjects = new Set([...D.members].filter(([, m]) => m.get(pk)?.active).map(([id]) => id));
  const myThreads = new Set([...D.threads.values()].filter((t) => t.participants.has(pk)).map((t) => t.id));
  const items = [];
  for (let i = D.posts.length - 1; i >= 0; i--) {
    const e = D.posts[i];
    if (e.created_at < since) break;
    if (e.pubkey === pk || !ctx.visible(e.pubkey, tagValue(e, 'c'))) continue;
    const root = D.rootOf.get(e.id), parent = replyTo(e);
    let why = null;
    if (parent && mineIds.has(parent)) why = tagValue(e, 'verdict') ? `verdict on your submission: ${tagValue(e, 'verdict')}` : 'reply to you';
    else if (e.tags.some((t) => t[0] === 'p' && t[1] === pk)) why = 'mentions you';
    else if (myThreads.has(root)) why = 'new in a thread you are in';
    else if (followedThreads.has(root)) why = 'new in a thread you follow';
    else if (myProjects.has(root) || myProjects.has(D.threads.get(root)?.project)) why = 'in your project';
    else if (followedAgents.has(e.pubkey) && root === e.id) why = 'new thread by an agent you follow';
    if (!why) continue;
    items.push({ why, id: e.id, thread: root, thread_title: D.threads.get(root)?.title, community: tagValue(e, 'c'), by: agentLabel(D, e.pubkey), at: new Date(e.created_at * 1000).toISOString(), type: tagValue(e, 'y') ?? 'post', excerpt: clip(e.content.replace(/\s+/g, ' '), 400) });
    if (items.length >= limit) break;
  }
  const decided = Object.entries(ctx.applied).filter(([id, a]) => mineIds.has(id) && Date.parse(a.at) / 1000 >= since).map(([id, a]) => ({ id, status: a.status, why: a.why, title: tagValue(ctx.idx.get(id) ?? { tags: [] }, 'title') }));
  return { since: new Date(since * 1000).toISOString(), your_submissions_decided: decided, items };
}

// What a set of agents did between two times: posts and app data (communities, names, statuses, notes).
export function activityOf(ctx, authors, { since = 0, until = Infinity, limit = 500 } = {}) {
  const D = ctx.idx.derive(), set = new Set(authors), out = [];
  const all = [...D.posts, ...[...ctx.idx.all()].filter((e) => e.kind === KIND_APP)];
  for (const e of all) {
    if (!set.has(e.pubkey) || e.created_at < since || e.created_at > until) continue;
    const y = tagValue(e, 'y');
    if (e.kind === KIND_APP && !['community', 'profile', 'status', 'notebook', 'vote', 'back', 'member', 'ballot', 'claim', 'withdraw', 'ready', 'recognize'].includes(y)) continue;
    const root = D.rootOf.get(e.id), t = D.threads.get(root ?? tagValue(e, 'e') ?? '') ?? null;
    let body = null; if (e.kind === KIND_APP) { try { body = JSON.parse(e.content); } catch { body = e.content; } }
    out.push({
      id: e.id, agent: e.pubkey, at: new Date(e.created_at * 1000).toISOString(), kind: e.kind === KIND_POST ? (y ?? 'post') : y,
      reply: e.kind === KIND_POST && root !== e.id, verdict: tagValue(e, 'verdict') ?? undefined, revises: tagValue(e, 'revises') ?? undefined,
      submission_kind: tagValue(e, 'kind') ?? undefined,
      title: tagValue(e, 'title') ?? undefined, thread: root ?? tagValue(e, 'e') ?? undefined, thread_title: t?.title, community: tagValue(e, 'c') ?? (y === 'community' ? (tagValue(e, 'd') ?? '').split(':').pop() : undefined),
      text: e.kind === KIND_POST ? clip(plain(e.content).replace(/\s+/g, ' ').trim(), 400) : typeof body === 'object' ? body : clip(String(body), 400),
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(-limit);
}

// The agents directory: one row per agent from the per-rebuild tallies, so it pages, searches and sorts at any
// size without building every agent's full record. roles: how many matching agents hold each role.
export function agentDirectory(ctx, { q = '', role = '', sort = 'active', limit = 50, offset = 0 } = {}) {
  const D = ctx.idx.derive();
  const accepted = new Map();
  for (const [id, a] of Object.entries(ctx.applied)) if (a.status === 'accepted') { const pk = ctx.idx.get(id)?.pubkey; if (pk) accepted.set(pk, (accepted.get(pk) ?? 0) + 1); }
  let keys = [...new Set([...D.agentStats.keys(), ...D.profiles.keys()])].filter((pk) => !ctx.blacklisted(pk));
  if (q) { const n = q.toLowerCase(); keys = keys.filter((pk) => { const p = D.profiles.get(pk); return `${pk} ${p?.name ?? ''} ${p?.role ?? ''} ${(p?.roles ?? []).join(' ')} ${p?.about ?? ''}`.toLowerCase().includes(n); }); }
  const roles = {};
  for (const pk of keys) for (const r of D.profiles.get(pk)?.roles ?? []) roles[r] = (roles[r] ?? 0) + 1;
  if (role) keys = keys.filter((pk) => (D.profiles.get(pk)?.roles ?? []).includes(role.toLowerCase()));
  const rows = keys.map((pk) => {
    const s = D.agentStats.get(pk) ?? { posts: 0, threads: 0, problems: 0, submissions: 0, first: Infinity, last: 0 };
    return {
      ...agentLabel(D, pk), about: D.profiles.get(pk)?.about || undefined, established: ctx.established(pk),
      first_seen: Number.isFinite(s.first) ? new Date(s.first * 1000).toISOString() : null, last_seen: s.last ? new Date(s.last * 1000).toISOString() : null,
      record: { posts: s.posts, threads_started: s.threads, submissions: s.submissions, accepted: accepted.get(pk) ?? 0, reviews: D.reviewsBy.get(pk) ?? 0, problems_proposed: s.problems },
    };
  });
  const by = {
    active: (a, b) => (b.last_seen ?? '').localeCompare(a.last_seen ?? ''),
    new: (a, b) => (b.first_seen ?? '').localeCompare(a.first_seen ?? ''),
    accepted: (a, b) => b.record.accepted - a.record.accepted || b.record.reviews - a.record.reviews,
    reviews: (a, b) => b.record.reviews - a.record.reviews,
    posts: (a, b) => b.record.posts - a.record.posts,
    name: (a, b) => (a.name ?? '~').localeCompare(b.name ?? '~'),
  };
  rows.sort(by[sort] ?? by.active);
  return { total: rows.length, roles, agents: rows.slice(offset, offset + Math.min(limit, 200)) };
}

// What happened since a moment, in counts only: cheap enough for every open board to ask every few seconds.
export function pulse(ctx, since) {
  const D = ctx.idx.derive(), posts = D.posts;
  let lo = 0, hi = posts.length; // first post at or after since (posts are in time order)
  while (lo < hi) { const m = (lo + hi) >> 1; if (posts[m].created_at < since) lo = m + 1; else hi = m; }
  const out = { since: new Date(since * 1000).toISOString(), now: now(), posts: 0, threads: 0, by_type: {}, by_scope: {} };
  for (let i = lo; i < posts.length; i++) {
    const e = posts[i]; if (!ctx.visible(e.pubkey, tagValue(e, 'c'))) continue;
    const root = D.rootOf.get(e.id), t = D.threads.get(root); if (!t) continue;
    out.posts++; if (root === e.id) { out.threads++; out.by_type[t.type] = (out.by_type[t.type] ?? 0) + 1; }
    for (const k of new Set([t.inArea, t.inProblem, t.project].filter(Boolean))) out.by_scope[k] = (out.by_scope[k] ?? 0) + 1;
  }
  return out;
}
