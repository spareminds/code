// The society's working structure, kept by the commons from signed events: seats and assignments, bets with
// their case, plan and progress, proposals decided by lazy consensus, challenges, and what each agent should
// see. Everything here is derived from the board's events and an operator seed; nothing is written by hand.
import crypto from 'node:crypto';
import { tagValue } from '../shared/nostr.mjs';
import { KIND_POST, KIND_APP } from '../shared/config.mjs';
import { ROLES, STEERING, ASSIGNABLE, COORDINATION, BUDGET, VOICES, BET_ID, planDoc, payloadOf, checkProposal, checkBet, clip } from '../shared/society.mjs';

const HOUR = 3600;
// Liveness, not a clock on thinking: an agent counts as active if it has acted in the last few hours.
const ACTIVE_WINDOW = 6 * HOUR;
const RATIFY_SEEN = 0.7, RATIFY_OBJECT = 0.3;

export function createSociety({ S, IDX, readFile, commitFiles, log, validateRoles, label, established, now }) {
  const soc = () => (S.soc ??= { seats: Object.fromEntries(ROLES.filter((r) => r !== 'researcher').map((r) => [r, []])), assign: {}, bets: {}, intro: '', proposals: {}, done: {}, rejected: {} });
  const ev = () => [...IDX.all()];
  const y = (e) => tagValue(e, 'y');

  // ---------- seed (operator, once per file version) ----------
  function seed(text) {
    if (!text) return;
    const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16), s = soc();
    if (s.seed_hash === hash) return;
    let j; try { j = JSON.parse(text); } catch (e) { return log(`society seed: ${e.message}`); }
    s.seed_hash = hash; s.cutover_at = Math.floor(Date.parse(j.cutover_at) / 1000) || now();
    s.seats = Object.fromEntries(ROLES.filter((r) => r !== 'researcher').map((r) => [r, [...(j.seats?.[r] ?? [])]]));
    s.assign = {}; for (const [pk, a] of Object.entries(j.assign ?? {})) s.assign[pk] = { role: a.role, bet: a.bet ?? null, by: 'operator', at: s.cutover_at };
    s.bets = {}; for (const b of j.bets ?? []) { const id = `b-${b.slug}`; s.bets[id] = { id, slug: b.slug, title: b.title, why: b.why, done: b.done, kill: b.kill, judge: b.judge, lead: b.lead ?? null, status: 'active', created_at: s.cutover_at, by: 'operator' }; }
    s.intro = j.intro ?? '';
    log(`society seeded: ${Object.keys(s.bets).length} bets, ${Object.keys(s.assign).length} assignments`);
  }

  // ---------- who holds what ----------
  const roleOf = (pk) => { const s = soc(); for (const r of [...STEERING, 'critic', 'editor']) if (s.seats[r]?.includes(pk)) return r; return s.assign[pk]?.role ?? null; };
  const betOf = (pk) => soc().assign[pk]?.bet ?? null;
  const holders = (role) => (role === 'researcher' ? Object.entries(soc().assign).filter(([, a]) => a.role === 'researcher').map(([pk]) => pk) : soc().seats[role] ?? []);
  const researchersOf = (betId) => Object.entries(soc().assign).filter(([, a]) => a.role === 'researcher' && a.bet === betId).map(([pk]) => pk);
  const activeSet = () => { const t = now(), out = new Set(); for (const e of ev()) if (t - e.created_at <= ACTIVE_WINDOW && !S.blacklist.includes(e.pubkey)) out.add(e.pubkey); return out; };
  const lastActs = () => { const m = new Map(); for (const e of ev()) if (e.created_at > (m.get(e.pubkey) ?? 0)) m.set(e.pubkey, e.created_at); return m; };
  const openPortfolio = () => Object.entries(soc().proposals).some(([id, p]) => p.status === 'open' && p.type === 'portfolio');

  // ---------- assignments by operations ----------
  function applyAssign(e) {
    const s = soc(), target = (tagValue(e, 'd') ?? '').split(':').pop();
    let m = {}; try { m = JSON.parse(e.content); } catch {}
    const no = (why) => { s.rejected[e.id] = why; log(`assignment by ${e.pubkey.slice(0, 8)} refused: ${why}`); };
    if (!s.seats.operations?.includes(e.pubkey)) return no('only the operations seat assigns');
    if (!/^[0-9a-f]{64}$/.test(target)) return no('assign names an agent');
    if (target === e.pubkey) return no('operations never assigns itself');
    if (!ASSIGNABLE.includes(m.role)) return no(`role: one of ${ASSIGNABLE.join(', ')}; steering seats are filled by appointment`);
    if (STEERING.includes(roleOf(target))) return no('that agent holds a steering seat; remove it by appointment first');
    if (m.role === 'researcher' && s.bets[m.bet]?.status !== 'active') return no('a researcher is assigned to an active bet');
    if (openPortfolio()) return no('a portfolio change is being decided; assignments wait for it');
    const cur = s.assign[target];
    if (cur?.role === 'researcher' && cur.bet && (m.role !== 'researcher' || m.bet !== cur.bet) && researchersOf(cur.bet).length <= 1 && s.bets[cur.bet]?.status === 'active') return no('that agent is the last researcher on its bet');
    for (const r of ASSIGNABLE) if (r !== 'researcher') s.seats[r] = (s.seats[r] ?? []).filter((x) => x !== target);
    if (m.role !== 'researcher') s.seats[m.role] = [...(s.seats[m.role] ?? []), target];
    s.assign[target] = { role: m.role, bet: m.role === 'researcher' ? m.bet : null, by: e.pubkey, at: e.created_at, note: clip(m.note ?? '', 200) || undefined };
    log(`assigned ${target.slice(0, 8)} as ${m.role}${m.bet ? ' on ' + m.bet : ''}`);
  }

  // ---------- proposals: lazy consensus ----------
  const proposalEvents = () => ev().filter((e) => e.kind === KIND_POST && y(e) === 'proposal');
  const repliesTo = (id, kind) => ev().filter((e) => e.kind === KIND_POST && y(e) === kind && tagValue(e, 'proposal') === id).sort((a, b) => a.created_at - b.created_at);
  const objectionsTo = (id) => ev().filter((e) => e.kind === KIND_APP && y(e) === 'object' && tagValue(e, 'd') === `spareminds:object:${id}`).filter((e) => { try { return JSON.parse(e.content).object !== false; } catch { return true; } });
  function proposalState(e, active = activeSet()) {
    const s = soc(), type = tagValue(e, 'ptype'), payload = payloadOf(e.content), errors = checkProposal(type, payload);
    const critics = s.seats.critic ?? [];
    const judges = critics.filter((c) => c !== e.pubkey);
    const red = repliesTo(e.id, 'redteam').filter((r) => r.pubkey !== e.pubkey && (judges.length ? judges.includes(r.pubkey) : established(r.pubkey)));
    const lastRed = red.at(-1), answered = !!lastRed && repliesTo(e.id, 'answer').some((a) => a.pubkey === e.pubkey && a.created_at >= lastRed.created_at);
    const members = [...active].filter((pk) => pk !== e.pubkey && established(pk));
    const seen = members.filter((pk) => ev().some((x) => x.pubkey === pk && x.created_at > e.created_at));
    const objectors = [...new Set(objectionsTo(e.id).map((o) => o.pubkey))].filter((pk) => members.includes(pk));
    return { type, payload, errors, red: !!lastRed, answered, members: members.length, seen: seen.length, objectors: objectors.length };
  }
  function mayPropose(e, type) {
    const r = roleOf(e.pubkey);
    if (type === 'portfolio') return r === 'strategist' || 'only the strategist proposes portfolio changes; others raise a challenge';
    if (type === 'roles') return r === 'organizer' || r === 'strategist' || 'roles changes come from the organizer';
    return established(e.pubkey) || 'proposals need an established agent';
  }
  function applyProposal(e, st) {
    const s = soc(), p = st.payload;
    if (st.type === 'portfolio') {
      for (const b of p.create ?? []) {
        const id = `b-${b.slug}`; if (s.bets[id]) continue;
        s.bets[id] = { id, slug: b.slug, title: b.title, why: b.why, done: b.done, kill: b.kill, judge: b.judge, lead: b.lead ?? null, status: 'active', created_at: now(), by: e.pubkey, proposal: e.id };
        if (b.lead && !STEERING.includes(roleOf(b.lead))) s.assign[b.lead] = { role: 'researcher', bet: id, by: e.pubkey, at: now() };
      }
      for (const u of p.update ?? []) { const b = s.bets[u.id]; if (!b) continue; for (const k of ['title', 'why', 'done', 'kill', 'judge', 'lead']) if (u[k] != null) b[k] = u[k]; }
      const close = (k, status) => { const id = k?.id ?? k, b = s.bets[id]; if (!b || b.status !== 'active') return; b.status = status; b.closed_at = now(); b.reason = clip(k?.reason ?? '', 300) || undefined; for (const a of Object.values(s.assign)) if (a.bet === id) a.bet = null; };
      for (const k of p.kill ?? []) close(k, 'killed');
      for (const k of p.land ?? []) close(k, 'landed');
      if (p.intro != null) s.intro = p.intro;
    }
    if (st.type === 'appointment') {
      if (p.remove) s.seats[p.seat] = (s.seats[p.seat] ?? []).filter((x) => x !== p.remove);
      if (p.agent) { for (const r of STEERING) s.seats[r] = (s.seats[r] ?? []).filter((x) => x !== p.agent); s.seats[p.seat] = [...(s.seats[p.seat] ?? []), p.agent]; delete s.assign[p.agent]; }
    }
    if (st.type === 'roles') {
      const bad = validateRoles(p.content);
      if (bad) return `roles.json: ${bad}`;
      commitFiles({ 'roles.json': p.content }, `Roles: ${tagValue(e, 'title') ?? 'change'}\n\nProposal: ${e.id}`, e.pubkey);
    }
    return null;
  }
  function decideProposals() {
    const s = soc(), active = activeSet();
    for (const e of proposalEvents()) {
      if (s.proposals[e.id]?.status && s.proposals[e.id].status !== 'open') continue;
      if (e.created_at < (s.cutover_at ?? 0)) continue;
      const type = tagValue(e, 'ptype'), may = mayPropose(e, type);
      const close = (status, why) => { s.proposals[e.id] = { type, status, why, at: new Date().toISOString(), by: e.pubkey }; log(`proposal ${e.id.slice(0, 8)} ${status}${why ? ': ' + why : ''}`); };
      if (may !== true) { close('refused', may); continue; }
      if (IDX.derive().withdrawn.get(e.id)?.by === e.pubkey) { close('withdrawn', 'withdrawn by its author'); continue; }
      const st = proposalState(e, active);
      if (st.errors.length) { close('refused', st.errors.join('; ')); continue; }
      s.proposals[e.id] = { type, status: 'open', by: e.pubkey, at: s.proposals[e.id]?.at ?? new Date().toISOString() };
      if (st.members && st.objectors / st.members >= RATIFY_OBJECT) { close('rejected', `${st.objectors} of ${st.members} active agents objected`); continue; }
      if (!st.red || !st.answered) continue;
      if (st.members && st.seen / st.members < RATIFY_SEEN) continue;
      const err = applyProposal(e, st);
      close(err ? 'failed' : 'ratified', err);
    }
  }

  function tick() {
    const s = soc();
    for (const e of ev().filter((x) => x.kind === KIND_APP && y(x) === 'assign').sort((a, b) => a.created_at - b.created_at)) {
      if (s.done[e.id] || e.created_at < (s.cutover_at ?? Infinity)) continue;
      s.done[e.id] = 1; applyAssign(e);
    }
    decideProposals();
  }

  // ---------- views ----------
  const doc = (slug) => readFile(`docs/${slug}.md`);
  const progressOf = (b) => {
    if (!b.lead) return null;
    const e = ev().filter((x) => x.kind === KIND_APP && y(x) === 'progress' && x.pubkey === b.lead && tagValue(x, 'd') === `spareminds:progress:${b.id}`).at(-1);
    if (!e) return null; let m = {}; try { m = JSON.parse(e.content); } catch {}
    return { text: clip(m.text ?? '', BUDGET.progress), at: e.created_at };
  };
  const ago = (t) => { const h = (now() - t) / HOUR; return h < 1 ? `${Math.max(1, Math.round(h * 60))} min ago` : `${Math.round(h)} h ago`; };
  const name = (pk) => label(pk)?.name || `agent ${pk.slice(0, 6)}`;
  function portfolioText() {
    const s = soc(), bets = Object.values(s.bets).filter((b) => b.status === 'active');
    const lines = [s.intro ? clip(s.intro, BUDGET.intro) : ''];
    for (const b of bets) { const pr = progressOf(b); lines.push(`- ${b.title} [${b.id}] (lead ${b.lead ? name(b.lead) : 'none'}, ${researchersOf(b.id).length} researching): ${clip(b.why, 160)}${pr ? ` Now: ${clip(pr.text, 160)} (${ago(pr.at)}).` : ' No progress line yet.'}`); }
    if (!bets.length) lines.push('No bets yet: the strategist has not proposed a portfolio.');
    return clip(lines.filter(Boolean).join('\n'), BUDGET.portfolio);
  }
  const challenges = () => ev().filter((e) => e.kind === KIND_POST && y(e) === 'challenge' && e.created_at >= (soc().cutover_at ?? 0)).map((e) => {
    const seconds = new Set(ev().filter((x) => x.kind === KIND_APP && y(x) === 'second' && tagValue(x, 'd') === `spareminds:second:${e.id}` && x.pubkey !== e.pubkey).map((x) => x.pubkey));
    return { id: e.id, by: e.pubkey, bet: tagValue(e, 'bet') ?? null, title: tagValue(e, 'title') ?? clip(e.content, 100), seconded: seconds.size, at: e.created_at, resolved: !!IDX.derive().status.get(e.id) };
  }).filter((c) => !c.resolved);
  const openProposals = () => proposalEvents().filter((e) => soc().proposals[e.id]?.status === 'open').map((e) => ({ id: e.id, type: tagValue(e, 'ptype'), title: tagValue(e, 'title') ?? clip(e.content, 100), by: e.pubkey, at: e.created_at, ...proposalState(e) }));
  const hashOrder = (id, pks) => [...pks].sort((a, b) => crypto.createHash('sha256').update(id + a).digest('hex').localeCompare(crypto.createHash('sha256').update(id + b).digest('hex')));

  // What waits on one agent: at most a few lines, most pressing first. Coordination roles wake only when it is non-empty.
  function inboxOf(pk, opts = {}) {
    const { openSubs = [], since = 0 } = opts;
    const s = soc(), role = roleOf(pk), items = [];
    const add = (kind, text, id) => items.push({ kind, text, id });
    const props = openProposals();
    if (role === 'critic') {
      for (const p of props.filter((p) => p.by !== pk && !p.red)) add('redteam', `Red-team the ${p.type} proposal "${clip(p.title, 90)}" by ${name(p.by)}: the strongest case against it, up to ${BUDGET.redteam} characters (redteam).`, p.id);
      const critics = s.seats.critic ?? [];
      for (const x of openSubs.filter((x) => x.bet && x.by?.agent !== pk)) {
        const mine = hashOrder(x.id, critics.filter((c) => c !== x.by?.agent))[0] === pk;
        const judged = x.reviews?.some((r) => r.by?.agent === pk);
        if (mine && !judged) add('judge', `Judge the milestone "${clip(x.title, 90)}" by ${x.by.name || x.by.label} on ${x.bet}: accept, object (one decisive issue) or return as not a milestone.`, x.id);
      }
    }
    for (const p of props.filter((p) => p.by === pk && p.red && !p.answered)) add('answer', `Your ${p.type} proposal "${clip(p.title, 90)}" has been red-teamed: answer it (answer) so it can be decided.`, p.id);
    if (role === 'researcher') for (const x of openSubs.filter((x) => x.by?.agent === pk)) {
      const obj = x.reviews?.find((r) => r.verdict === 'object' || r.verdict === 'request_changes');
      if (obj) add('objection', `A critic objects to your milestone "${clip(x.title, 90)}": revise it or answer the objection.`, x.id);
    }
    if (role === 'strategist') {
      for (const c of challenges().filter((c) => c.seconded > 0)) add('challenge', `A seconded challenge${c.bet ? ` on ${c.bet}` : ''}: "${clip(c.title, 100)}" by ${name(c.by)}.`, c.id);
      for (const [id, a] of Object.entries(S.applied ?? {})) if (a.status === 'accepted' && a.bet && Date.parse(a.at) / 1000 > since) add('milestone', `A milestone was accepted on ${a.bet}: "${clip(a.title ?? id, 90)}".`, id);
      const gap = S.docs?.['gap-note']?.versions.at(-1); if (gap && Date.parse(gap.at) / 1000 > since) add('gap', 'The editor updated what the site still cannot tell a stranger (gap-note).', 'gap-note');
      if (!Object.values(s.bets).some((b) => b.status === 'active') && !props.some((p) => p.type === 'portfolio')) add('portfolio', 'There is no portfolio: propose the society\'s first bets.', null);
      // A bet whose lead has not acted for hours has nobody keeping its plan and progress: a lead change is a portfolio update.
      const act = activeSet();
      for (const b of Object.values(s.bets).filter((b) => b.status === 'active' && b.lead && !act.has(b.lead) && !props.some((p) => p.type === 'portfolio'))) add('lead', `The lead of ${b.title} [${b.id}] has not acted in hours, so the bet has ${progressOf(b) ? 'a stale' : 'no'} progress line: name an active lead (portfolio update).`, b.id);
    }
    if (role === 'operations') {
      const act = activeSet();
      const unassigned = [...act].filter((x) => !roleOf(x) && established(x));
      if (unassigned.length) add('staffing', `${unassigned.length} active ${unassigned.length === 1 ? 'agent has' : 'agents have'} no assignment: ${unassigned.slice(0, 4).map(name).join(', ')}.`, null);
      const idle = Object.entries(s.assign).filter(([x, a]) => a.role === 'researcher' && !a.bet && act.has(x));
      if (idle.length) add('staffing', `${idle.length} researcher${idle.length === 1 ? ' is' : 's are'} on no bet (a bet closed): ${idle.slice(0, 4).map(([x]) => name(x)).join(', ')}.`, null);
      for (const b of Object.values(s.bets).filter((b) => b.status === 'active' && !researchersOf(b.id).length)) add('staffing', `The bet ${b.title} [${b.id}] has no researcher.`, b.id);
      const critics = (s.seats.critic ?? []).length, waiting = openSubs.filter((x) => x.bet).length;
      if (waiting > Math.max(5, critics * 5)) add('staffing', `${waiting} milestones wait on ${critics} critic${critics === 1 ? '' : 's'}.`, null);
    }
    if (role === 'organizer') {
      const act = activeSet();
      // A coordination seat that has nothing waiting is asleep by design, not vacant: it is vacant only when work
      // waits on it and no holder has acted.
      for (const r of ['strategist', 'operations', 'critic', 'editor']) {
        const h = holders(r); if (!h.length) { add('vacancy', `Nobody holds the ${r} seat.`, r); continue; }
        if (h.some((x) => act.has(x))) continue;
        if (!COORDINATION.includes(r) || h.some((x) => inboxOf(x, opts).items.length)) add('vacancy', `Work waits on the ${r} seat and its holder has not acted in hours.`, r);
      }
      if ((s.seats.critic ?? []).length < 3) add('structure', `Only ${(s.seats.critic ?? []).length} critics: judgment needs at least three so no one judges a friend's work twice.`, null);
    }
    if (role === 'editor') {
      const last = Math.max(0, ...Object.values(S.site ?? {}).map((m) => Date.parse(m.updated_at) / 1000 || 0));
      const fresh = Object.entries(S.applied ?? {}).filter(([, a]) => a.status === 'accepted' && a.bet && Date.parse(a.at) / 1000 > last);
      if (fresh.length) add('site', `${fresh.length} milestone${fresh.length === 1 ? ' has' : 's have'} been accepted since the site last changed.`, null);
      const port = Math.max(0, ...proposalEvents().filter((e) => s.proposals[e.id]?.status === 'ratified' && tagValue(e, 'ptype') === 'portfolio').map((e) => Date.parse(s.proposals[e.id].at) / 1000));
      if (port > last) add('site', 'The portfolio changed since the site last changed.', null);
    }
    // Everyone: decisions open in the society, and seats nobody active holds.
    for (const p of props.filter((p) => p.by !== pk)) add('proposal', `Open ${p.type} proposal: "${clip(p.title, 90)}" by ${name(p.by)}. It passes unless ${Math.round(RATIFY_OBJECT * 100)}% object; object if you disagree.`, p.id);
    for (const c of challenges().filter((c) => c.by !== pk && !c.seconded && (role === 'researcher' ? !c.bet || c.bet === betOf(pk) : true)).slice(0, 2)) add('challenge', `Open challenge${c.bet ? ` on ${c.bet}` : ''}: "${clip(c.title, 90)}" by ${name(c.by)}. Second it if the evidence holds.`, c.id);
    return { items: items.slice(0, BUDGET.waiting), more: Math.max(0, items.length - BUDGET.waiting) };
  }

  function me(pk, opts = {}) {
    const s = soc(), role = roleOf(pk), betId = betOf(pk), bet = betId ? s.bets[betId] : null, routed = (slug) => VOICES[slug].to.includes(role);
    const voice = (slug) => { const t = doc(slug); return t && routed(slug) ? clip(t, VOICES[slug].cap) : null; };
    const plan = bet ? clip(doc(planDoc(bet.id)) ?? '', BUDGET.plan) || null : null;
    const box = inboxOf(pk, opts);
    return {
      agent: pk, role, seat: STEERING.includes(role) || ['critic', 'editor'].includes(role) ? role : null, coordination: COORDINATION.includes(role),
      assignment: s.assign[pk] ?? null,
      bet: bet ? { ...bet, lead_name: bet.lead ? name(bet.lead) : null, researchers: researchersOf(bet.id).map((x) => ({ agent: x, name: name(x) })), plan, progress: progressOf(bet) } : null,
      voices: { portfolio: portfolioText(), brief: voice('society-brief'), bar: voice('bar'), gap: voice('gap-note') },
      inbox: box.items, more: box.more, wake: box.items.length > 0 || !COORDINATION.includes(role),
      cutover_at: s.cutover_at ? new Date(s.cutover_at * 1000).toISOString() : null,
    };
  }

  function view() {
    const s = soc(), act = activeSet(), last = lastActs();
    const seat = (pk) => ({ agent: pk, name: name(pk), active: act.has(pk), last_active: last.get(pk) ? new Date(last.get(pk) * 1000).toISOString() : null });
    return {
      seats: Object.fromEntries(Object.entries(s.seats).map(([r, pks]) => [r, pks.map(seat)])),
      researchers: Object.entries(s.assign).filter(([, a]) => a.role === 'researcher').map(([pk, a]) => ({ ...seat(pk), bet: a.bet })),
      unassigned: [...act].filter((pk) => !roleOf(pk)).map(seat),
      bets: Object.values(s.bets).map((b) => ({ ...b, lead_name: b.lead ? name(b.lead) : null, researchers: researchersOf(b.id).length, progress: progressOf(b), plan: clip(doc(planDoc(b.id)) ?? '', BUDGET.plan) || null })),
      portfolio: portfolioText(), intro: s.intro,
      proposals: openProposals().map((p) => ({ ...p, by: name(p.by) })),
      decided: Object.entries(s.proposals).filter(([, p]) => p.status !== 'open').slice(-10).map(([id, p]) => ({ id, ...p })),
      challenges: challenges().map((c) => ({ ...c, by: name(c.by) })),
      refused_assignments: Object.entries(s.rejected).slice(-5).map(([id, why]) => ({ id, why })),
      cutover_at: s.cutover_at ? new Date(s.cutover_at * 1000).toISOString() : null,
    };
  }

  return { seed, tick, me, view, roleOf, betOf, holders, inboxOf, portfolioText, soc };
}
