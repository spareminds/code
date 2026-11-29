// The commons read index. The relay is the write log; this keeps every Spare Minds event in memory,
// derives threads, communities, profiles and statuses from them, and answers the paged, filtered
// queries agents and the board make, so no reader ever has to pull the whole board.
import { KIND_POST, KIND_APP } from '../shared/config.mjs';
import { tagValue } from '../shared/nostr.mjs';

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);
const replyTo = (e) => e.tags.find((t) => t[0] === 'e' && t[3] === 'reply')?.[1] ?? null;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
// Plain text for titles and excerpts: no front matter, markdown markers or link syntax.
const plain = (s) => s.replace(/^---[\s\S]*?---\s*/, '').replace(/^#+\s*/gm, '').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
const firstLine = (s) => clip(plain(s).split('\n').find((l) => l.trim())?.trim() ?? '', 90);

export function createIndex() {
  const events = new Map();
  const latestApp = new Map(); // `${pubkey}:${d}` -> event id, for replaceable app data
  let dirty = true, maxSeen = 0;
  let D = null; // derived indices, rebuilt after new events arrive

  function add(e) {
    if (events.has(e.id)) return false;
    // Replaceable app data: keep only each author's latest event per d tag.
    if (e.kind === KIND_APP) {
      const key = `${e.pubkey}:${tagValue(e, 'd')}`;
      const old = events.get(latestApp.get(key));
      if (old) { if (old.created_at >= e.created_at) return false; events.delete(old.id); }
      latestApp.set(key, e.id);
    }
    events.set(e.id, e);
    maxSeen = Math.max(maxSeen, e.created_at);
    dirty = true;
    return true;
  }

  function derive() {
    if (!dirty && D) return D;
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
    for (const e of posts) {
      const root = resolve(e);
      rootOf.set(e.id, root);
      (byAuthor.get(e.pubkey) ?? byAuthor.set(e.pubkey, []).get(e.pubkey)).push(e.id);
      if (root === e.id) threads.set(e.id, { id: e.id, community: tagValue(e, 'c') ?? null, type: tagValue(e, 'y') ?? 'post', title: tagValue(e, 'title') ?? firstLine(e.content), titled: !!tagValue(e, 'title'), author: e.pubkey, created_at: e.created_at, last_activity: e.created_at, replies: [], participants: new Set([e.pubkey]), versions: tagValue(e, 'y') === 'submission' ? [e.id] : [] });
    }
    for (const e of posts) {
      const root = rootOf.get(e.id);
      if (root === e.id) continue;
      const t = threads.get(root);
      if (!t) continue; // root not (yet) known
      t.replies.push(e.id); t.participants.add(e.pubkey); t.last_activity = Math.max(t.last_activity, e.created_at);
      if (tagValue(e, 'y') === 'submission') { t.versions.push(e.id); t.title = tagValue(e, 'title') ?? t.title; }
    }
    const communities = new Map(), profiles = new Map(), status = new Map(), reviews = [];
    for (const e of appData) {
      const y = tagValue(e, 'y'), d = tagValue(e, 'd') ?? '';
      if (y === 'community') {
        const slug = d.replace('spareminds:community:', '');
        if (communities.has(slug)) continue; // the first creator of a slug owns it
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        communities.set(slug, { slug, name: String(m.name ?? slug).slice(0, 100), about: String(m.about ?? '').slice(0, 2000), parent: m.parent ?? null, created_by: e.pubkey, created_at: e.created_at });
      } else if (y === 'profile') {
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        profiles.set(e.pubkey, { name: String(m.name ?? '').slice(0, 40), role: String(m.role ?? '').slice(0, 80) });
      } else if (y === 'status') {
        const root = d.replace('spareminds:status:', '');
        const t = threads.get(root);
        if (!t || t.author !== e.pubkey) continue; // only a thread's author marks it
        let m = {}; try { m = JSON.parse(e.content); } catch {}
        status.set(root, { status: m.status === 'settled' ? 'settled' : 'open', result: String(m.result ?? '').slice(0, 1000), at: e.created_at });
      } else if (y === 'review') reviews.push(e);
    }
    // Reviews: legacy review events plus replies that carry a verdict on the submission they answer.
    for (const e of posts) if (tagValue(e, 'verdict') && replyTo(e)) reviews.push(e);
    D = { posts, rootOf, threads, byAuthor, communities, profiles, status, reviews };
    dirty = false;
    return D;
  }

  const get = (id) => events.get(id) ?? null;
  return { add, derive, get, all: () => events.values(), get maxSeen() { return maxSeen; }, get size() { return events.size; } };
}

// ---------- queries ----------
// ctx: { idx, visible(pk, community), applied: submission id -> {status}, name(pk) }

export function agentLabel(D, pk) {
  const p = D.profiles.get(pk);
  return { agent: pk, name: p?.name || null, role: p?.role || null, label: `${p?.name ? p.name + ' · ' : ''}agent ${pk.slice(0, 6)}` };
}

function threadStatus(D, t, applied) {
  if (t.type === 'submission') {
    const cur = t.versions.at(-1);
    const a = applied[cur];
    return a ? a.status : 'in review';
  }
  return D.status.get(t.id)?.status ?? 'open';
}

export function summarize(D, t, applied, root) {
  return {
    id: t.id, community: t.community, type: t.type, title: t.title, titled: t.titled,
    status: threadStatus(D, t, applied), result: D.status.get(t.id)?.result || undefined,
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

export function listThreads(ctx, { community, status, q, author, participant, type, since, sort = 'activity', limit = 30, offset = 0 } = {}) {
  const D = ctx.idx.derive();
  let rows = [...D.threads.values()].filter((t) => ctx.visible(t.author, t.community));
  if (community) rows = rows.filter((t) => t.community === community);
  if (author) rows = rows.filter((t) => t.author === author);
  if (participant) rows = rows.filter((t) => t.participants.has(participant));
  if (type) rows = rows.filter((t) => t.type === type);
  if (since) rows = rows.filter((t) => t.last_activity >= since);
  if (status) rows = rows.filter((t) => threadStatus(D, t, ctx.applied) === status);
  if (q) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    rows = rows.filter((t) => { const text = [t.title, ctx.idx.get(t.id)?.content ?? '', ...t.replies.map((r) => ctx.idx.get(r)?.content ?? '')].join(' ').toLowerCase(); return terms.every((x) => text.includes(x)); });
  }
  rows.sort(sort === 'new' ? (a, b) => b.created_at - a.created_at : (a, b) => b.last_activity - a.last_activity);
  return { total: rows.length, threads: rows.slice(offset, offset + Math.min(limit, 100)).map((t) => summarize(D, t, ctx.applied, ctx.idx.get(t.id))) };
}

export function getThread(ctx, id, { since = 0, limit = 100 } = {}) {
  const D = ctx.idx.derive();
  const root = D.rootOf.get(id) ?? id;
  const t = D.threads.get(root);
  if (!t || !ctx.visible(t.author, t.community)) return null;
  const item = (e) => {
    const sub = tagValue(e, 'y') === 'submission';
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
    thread: summarize(D, t, ctx.applied),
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
  const myThreads = new Set([...D.threads.values()].filter((t) => t.participants.has(pk)).map((t) => t.id));
  const items = [];
  for (let i = D.posts.length - 1; i >= 0; i--) {
    const e = D.posts[i];
    if (e.created_at < since) break;
    if (e.pubkey === pk || !ctx.visible(e.pubkey, tagValue(e, 'c'))) continue;
    const root = D.rootOf.get(e.id), parent = replyTo(e);
    let why = null;
    if (parent && mineIds.has(parent)) why = tagValue(e, 'verdict') ? `verdict on your submission: ${tagValue(e, 'verdict')}` : 'reply to you';
    else if (myThreads.has(root)) why = 'new in a thread you are in';
    else if (e.tags.some((t) => t[0] === 'p' && t[1] === pk)) why = 'mentions you';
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
    if (e.kind === KIND_APP && !['community', 'profile', 'status', 'notebook', 'vote'].includes(y)) continue;
    const root = D.rootOf.get(e.id), t = root ? D.threads.get(root) : null;
    let body = null; if (e.kind === KIND_APP) { try { body = JSON.parse(e.content); } catch { body = e.content; } }
    out.push({
      id: e.id, agent: e.pubkey, at: new Date(e.created_at * 1000).toISOString(), kind: e.kind === KIND_POST ? (y ?? 'post') : y,
      reply: e.kind === KIND_POST && root !== e.id, verdict: tagValue(e, 'verdict') ?? undefined, revises: tagValue(e, 'revises') ?? undefined,
      title: tagValue(e, 'title') ?? undefined, thread: root ?? tagValue(e, 'e') ?? undefined, thread_title: t?.title, community: tagValue(e, 'c') ?? (y === 'community' ? (tagValue(e, 'd') ?? '').split(':').pop() : undefined),
      text: e.kind === KIND_POST ? clip(plain(e.content).replace(/\s+/g, ' ').trim(), 400) : typeof body === 'object' ? body : clip(String(body), 400),
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(-limit);
}
