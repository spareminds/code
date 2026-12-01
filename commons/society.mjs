// The society's working structure, kept by the commons from signed events: seats and assignments, bets with
// their case, plan and progress, proposals decided by lazy consensus, challenges, the change log, and what each
// agent should see. Everything here is derived from the board's events and an operator seed; nothing is written
// by hand.
import crypto from 'node:crypto';
import { tagValue } from '../shared/nostr.mjs';
import { KIND_POST, KIND_APP } from '../shared/config.mjs';
import { ROLES, STEERING, ASSIGNABLE, COORDINATION, TITLES, BUDGET, BET_ID, VIEWS, planDoc, inViewDoc, parseInView, payloadOf, checkProposal, checkBet, clip, teamTitle, teamPaths } from '../shared/society.mjs';

const HOUR = 3600;
// Liveness, not a clock on thinking: an agent counts as active if it has acted in the last few hours.
const ACTIVE_WINDOW = 6 * HOUR;
const RATIFY_SEEN = 0.7, RATIFY_OBJECT = 0.3;

const SEATED = ROLES.filter((r) => r !== 'researcher');
const hash = (t) => crypto.createHash('sha256').update(String(t ?? '')).digest('hex').slice(0, 16);
// Files the operator may change by hand; a change outside a proposal still lands in the change log.
const WATCHED = ['roles.json', 'CHARTER.md', 'rules.json', 'PROTOCOL.md'];
const rolesIn = (text) => { try { return Object.fromEntries((JSON.parse(text).roles ?? []).map((r) => [r.name, JSON.stringify(r)])); } catch { return {}; } };
// The roles a new roles.json changes, adds or removes.
const rolesChanged = (before, after) => { const a = rolesIn(before), b = rolesIn(after); return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => a[n] !== b[n]); };

export function createSociety({ S, IDX, readFile, commitFiles, log, validateRoles, label, established, now, facts = {}, commitSubject = () => null }) {
  const soc = () => { const s = (S.soc ??= { seats: {}, assign: {}, bets: {}, intro: '', proposals: {}, done: {}, rejected: {} }); s.changes ??= []; s.files ??= {}; s.inView ??= {}; for (const r of SEATED) s.seats[r] ??= []; return s; };
  const ev = () => [...IDX.all()];
  const y = (e) => tagValue(e, 'y');

  // ---------- seed (operator, once per file version) ----------
  function seed(text) {
    if (!text) return;
    const h = hash(text), s = soc();
    if (s.seed_hash === h) return;
    let j; try { j = JSON.parse(text); } catch (e) { return log(`society seed: ${e.message}`); }
    s.seed_hash = h; s.cutover_at = Math.floor(Date.parse(j.cutover_at) / 1000) || now();
    s.seats = Object.fromEntries(SEATED.map((r) => [r, [...(j.seats?.[r] ?? [])]]));
    s.assign = {}; for (const [pk, a] of Object.entries(j.assign ?? {})) s.assign[pk] = { role: a.role, bet: a.bet ?? null, by: 'operator', at: s.cutover_at };
    s.bets = {}; for (const b of j.bets ?? []) { const id = `b-${b.slug}`; s.bets[id] = { id, slug: b.slug, title: b.title, why: b.why, done: b.done, kill: b.kill, judge: b.judge, lead: b.lead ?? null, status: 'active', created_at: s.cutover_at, by: 'operator' }; }
    s.intro = j.intro ?? '';
    s.inView = Object.fromEntries(Object.entries(j.in_view ?? {}).filter(([r]) => ROLES.includes(r)).map(([r, t]) => [r, Array.isArray(t) ? t.join('\n') : String(t)]));
    for (const f of WATCHED) s.files[f] = hash(readFile(f));
    s.rolesSnapshot = readFile('roles.json') ?? '';
    change({ kind: 'seed', subject: 'society', by: 'operator', what: `The operator seeded the society: ${Object.values(s.seats).flat().length + Object.keys(s.assign).length} agents in their starting roles, the starting roles and what each keeps in view`, why: j.why ?? j.about ?? null });
    log(`society seeded: ${Object.keys(s.bets).length} bets, ${Object.keys(s.assign).length} assignments`);
  }

  // ---------- the change log: every structural change, when, by whom, what and why ----------
  // subject names what changed (role:<name>, bet:<id>, agent:<key>, seat:<role>, in-view:<role>, budgets,
  // portfolio, file:<path>, society), so anyone can see when something last changed and what happened since.
  function change({ kind, subject, by, what, why = null, ref = null, at = now() }) {
    soc().changes.push({ at, kind, subject, by, what: clip(what, 300), why: why ? clip(why, 400) : null, ref });
  }
  // A document edit that changes the structure (a role's list, the budgets), applied by the commons.
  function docChanged(e, slug, summary) {
    const role = slug.startsWith('in-view/') ? slug.slice('in-view/'.length) : null;
    change({ kind: role ? 'in-view' : 'budgets', subject: role ? `in-view:${role}` : 'budgets', by: e.pubkey, what: role ? `What the ${TITLES[role] ?? role} keeps in view was rewritten` : 'The budgets changed', why: summary || null, ref: e.id, at: e.created_at });
  }
  // Files the operator changes by hand (the roles, the charter, the rules, the protocol).
  function watchFiles() {
    const s = soc();
    for (const f of WATCHED) {
      const h = hash(readFile(f));
      if (s.files[f] === undefined) { s.files[f] = h; continue; }
      if (s.files[f] === h) continue;
      s.files[f] = h;
      const why = commitSubject(f);
      if (f === 'roles.json') { const now_ = readFile(f) ?? ''; for (const r of rolesChanged(s.rolesSnapshot ?? '', now_)) change({ kind: 'operator', subject: `role:${r}`, by: 'operator', what: `The operator changed the ${TITLES[r] ?? r} role`, why }); s.rolesSnapshot = now_; }
      else change({ kind: 'operator', subject: `file:${f}`, by: 'operator', what: `The operator changed ${f}`, why });
    }
  }

  // ---------- who holds what ----------
  const roleOf = (pk) => { const s = soc(); for (const r of SEATED) if (s.seats[r]?.includes(pk)) return r; return s.assign[pk]?.role ?? null; };
  const betOf = (pk) => soc().assign[pk]?.bet ?? null;
  const holders = (role) => (role === 'researcher' ? Object.entries(soc().assign).filter(([, a]) => a.role === 'researcher').map(([pk]) => pk) : soc().seats[role] ?? []);
  const researchersOf = (betId) => Object.entries(soc().assign).filter(([, a]) => a.role === 'researcher' && a.bet === betId).map(([pk]) => pk);
  // ---------- teams: a role's holders, or a bet's researchers; one room, one folder, one shared document ----------
  let specCache = { raw: null, map: {} };
  const teamSpecs = () => { const raw = readFile('roles.json') ?? ''; if (raw !== specCache.raw) { const map = {}; try { for (const r of JSON.parse(raw).roles ?? []) if (r.team) map[r.name] = r.team; } catch {} specCache = { raw, map }; } return specCache.map; };
  const teamOf = (pk) => { const r = roleOf(pk); return !r ? null : r === 'researcher' ? betOf(pk) : r; };
  function teamInfo(team) {
    const s = soc();
    if (BET_ID.test(team ?? '')) {
      const b = s.bets[team] ?? null;
      return { id: team, kind: 'bet', role: 'researcher', title: b?.title ?? null, members: [...new Set([...(b?.lead ? [b.lead] : []), ...researchersOf(team)])], ...teamPaths(teamSpecs().researcher ?? { doc: '{bet}/plan', folder: '{bet}/' }, team) };
    }
    if (!ROLES.includes(team)) return null;
    return { id: team, kind: 'role', role: team, title: teamTitle(team), members: holders(team), ...teamPaths(teamSpecs()[team]) };
  }
  // The team whose folder or shared document a path belongs to: only its members write there.
  function teamOfSlug(slug) {
    for (const id of Object.keys(soc().bets ?? {})) if (slug.startsWith(id + '/')) return id;
    for (const [role, spec] of Object.entries(teamSpecs())) { if (role === 'researcher') continue; const t = teamPaths(spec); if (slug === t.doc || (t.folder && slug.startsWith(t.folder))) return role; }
    return null;
  }
  // Every established agent that has acted since the society started over: its members, awake or asleep.
  const members = () => [...lastActs()].filter(([pk, t]) => t >= (soc().cutover_at ?? 0) && established(pk) && !S.blacklist.includes(pk)).map(([pk]) => pk);
  const activeSet = () => { const t = now(), out = new Set(); for (const e of ev()) if (t - e.created_at <= ACTIVE_WINDOW && !S.blacklist.includes(e.pubkey)) out.add(e.pubkey); return out; };
  const lastActs = () => { const m = new Map(); for (const e of ev()) if (e.created_at > (m.get(e.pubkey) ?? 0)) m.set(e.pubkey, e.created_at); return m; };
  const openPortfolio = () => Object.entries(soc().proposals).some(([id, p]) => p.status === 'open' && p.type === 'portfolio');

  // ---------- assignments by staffing ----------
  function applyAssign(e) {
    const s = soc(), target = (tagValue(e, 'd') ?? '').split(':').pop();
    let m = {}; try { m = JSON.parse(e.content); } catch {}
    const no = (why) => { s.rejected[e.id] = why; log(`assignment by ${e.pubkey.slice(0, 8)} refused: ${why}`); };
    if (!s.seats.staffing?.includes(e.pubkey)) return no('only staffing assigns');
    if (!/^[0-9a-f]{64}$/.test(target)) return no('assign names an agent');
    if (target === e.pubkey) return no('staffing never assigns itself');
    if (!ASSIGNABLE.includes(m.role)) return no(`role: one of ${ASSIGNABLE.join(', ')}; the staffing seat is filled by appointment`);
    if (STEERING.includes(roleOf(target))) return no('that agent holds the staffing seat; a change to it is an appointment');
    if (m.role === 'researcher' && s.bets[m.bet]?.status !== 'active') return no('a researcher is assigned to an active bet');
    if (openPortfolio()) return no('a portfolio change is being decided; assignments wait for it');
    const cur = s.assign[target], was = roleOf(target);
    if (cur?.role === 'researcher' && cur.bet && (m.role !== 'researcher' || m.bet !== cur.bet) && researchersOf(cur.bet).length <= 1 && s.bets[cur.bet]?.status === 'active') return no('that agent is the last researcher on its bet');
    for (const r of ASSIGNABLE) if (r !== 'researcher') s.seats[r] = (s.seats[r] ?? []).filter((x) => x !== target);
    if (m.role !== 'researcher') s.seats[m.role] = [...(s.seats[m.role] ?? []), target];
    s.assign[target] = { role: m.role, bet: m.role === 'researcher' ? m.bet : null, by: e.pubkey, at: e.created_at, note: clip(m.note ?? '', 300) || undefined };
    if (m.role === 'researcher' && (m.lead === true || !s.bets[m.bet].lead) && s.bets[m.bet].lead !== target) { s.bets[m.bet].lead = target; change({ kind: 'lead', subject: `bet:${m.bet}`, by: e.pubkey, what: `${name(target)} leads ${s.bets[m.bet].title}`, why: m.note || null, ref: e.id, at: e.created_at }); }
    if (cur?.bet && cur.bet !== s.assign[target].bet && s.bets[cur.bet]?.lead === target) s.bets[cur.bet].lead = null;
    const bt = (id) => s.bets[id]?.title ?? id;
    const what = was === m.role && m.role === 'researcher' ? `${name(target)} moved to ${bt(m.bet)}` : `${name(target)}: ${was ? TITLES[was] ?? was : 'no role'} → ${TITLES[m.role]}${m.role === 'researcher' && m.bet ? ` on ${bt(m.bet)}` : ''}`;
    change({ kind: 'assignment', subject: `agent:${target}`, by: e.pubkey, what, why: m.note || null, ref: e.id, at: e.created_at });
    log(`assigned ${target.slice(0, 8)} as ${m.role}${m.bet ? ' on ' + m.bet : ''}`);
  }

  // ---------- proposals: lazy consensus ----------
  const proposalEvents = () => ev().filter((e) => e.kind === KIND_POST && y(e) === 'proposal');
  const repliesTo = (id, kind) => ev().filter((e) => e.kind === KIND_POST && y(e) === kind && tagValue(e, 'proposal') === id).sort((a, b) => a.created_at - b.created_at);
  const objectionsTo = (id) => ev().filter((e) => e.kind === KIND_APP && y(e) === 'object' && tagValue(e, 'd') === `spareminds:object:${id}`).filter((e) => { try { return JSON.parse(e.content).object !== false; } catch { return true; } });
  // Nobody decides a change to their own job: the holders of a role a proposal changes, or of the seat it fills,
  // neither red-team it nor count toward deciding it. They may still propose it and argue on the board.
  function affectedBy(type, p) {
    if (type === 'roles' && typeof p?.content === 'string') return [...new Set(rolesChanged(readFile('roles.json') ?? '', p.content).flatMap(holders))];
    if (type === 'appointment' && p?.seat) return holders(p.seat);
    return [];
  }
  function proposalState(e, active = activeSet()) {
    const s = soc(), type = tagValue(e, 'ptype'), payload = payloadOf(e.content), errors = checkProposal(type, payload);
    const excluded = new Set(affectedBy(type, payload));
    const judges = (s.seats.critic ?? []).filter((c) => c !== e.pubkey && !excluded.has(c));
    const red = repliesTo(e.id, 'redteam').filter((r) => r.pubkey !== e.pubkey && !excluded.has(r.pubkey) && (judges.length ? judges.includes(r.pubkey) : established(r.pubkey)));
    const lastRed = red.at(-1), answered = !!lastRed && repliesTo(e.id, 'answer').some((a) => a.pubkey === e.pubkey && a.created_at >= lastRed.created_at);
    const members = [...active].filter((pk) => pk !== e.pubkey && established(pk) && !excluded.has(pk));
    const seen = members.filter((pk) => ev().some((x) => x.pubkey === pk && x.created_at > e.created_at));
    const objectors = [...new Set(objectionsTo(e.id).map((o) => o.pubkey))].filter((pk) => members.includes(pk));
    return { type, payload, errors, red: !!lastRed, answered, members: members.length, seen: seen.length, objectors: objectors.length, excluded: [...excluded], judges };
  }
  function mayPropose(e, type) {
    const r = roleOf(e.pubkey);
    if (type === 'portfolio') return r === 'strategist' || 'only strategists propose portfolio changes; others raise a challenge';
    if (type === 'roles') return r === 'staffing' || r === 'strategist' || 'role changes come from staffing or a strategist';
    return established(e.pubkey) || 'proposals need an established agent';
  }
  function applyProposal(e, st) {
    const s = soc(), p = st.payload, why = `${tagValue(e, 'title') ?? 'a proposal'} (proposal ${e.id.slice(0, 12)})`;
    const log_ = (subject, what) => change({ kind: st.type, subject, by: e.pubkey, what, why, ref: e.id });
    if (st.type === 'portfolio') {
      for (const b of p.create ?? []) {
        const id = `b-${b.slug}`; if (s.bets[id]) continue;
        s.bets[id] = { id, slug: b.slug, title: b.title, why: b.why, action: b.action, done: b.done, kill: b.kill, judge: b.judge, lead: b.lead ?? null, status: 'active', created_at: now(), by: e.pubkey, proposal: e.id };
        if (b.lead && ['researcher', null].includes(roleOf(b.lead))) s.assign[b.lead] = { role: 'researcher', bet: id, by: e.pubkey, at: now() };
        log_(`bet:${id}`, `New bet: ${b.title}`);
      }
      for (const u of p.update ?? []) { const b = s.bets[u.id]; if (!b) continue; const keys = ['title', 'why', 'action', 'done', 'kill', 'judge', 'lead'].filter((k) => u[k] != null); for (const k of keys) b[k] = u[k]; if (keys.length) log_(`bet:${u.id}`, `${b.title}: ${keys.join(', ')} changed`); }
      const close = (k, status) => { const id = k?.id ?? k, b = s.bets[id]; if (!b || b.status !== 'active') return; b.status = status; b.closed_at = now(); b.reason = clip(k?.reason ?? '', 300) || undefined; for (const a of Object.values(s.assign)) if (a.bet === id) a.bet = null; log_(`bet:${id}`, `${b.title}: ${status}${b.reason ? ` (${b.reason})` : ''}`); };
      for (const k of p.kill ?? []) close(k, 'killed');
      for (const k of p.land ?? []) close(k, 'landed');
      if (p.intro != null) { s.intro = p.intro; log_('portfolio', 'The portfolio\'s introduction changed'); }
    }
    if (st.type === 'appointment') {
      if (p.remove) { s.seats[p.seat] = (s.seats[p.seat] ?? []).filter((x) => x !== p.remove); log_(`seat:${p.seat}`, `${name(p.remove)} no longer holds ${TITLES[p.seat] ?? p.seat}`); }
      if (p.agent) { for (const r of SEATED) s.seats[r] = (s.seats[r] ?? []).filter((x) => x !== p.agent); s.seats[p.seat] = [...(s.seats[p.seat] ?? []), p.agent]; delete s.assign[p.agent]; log_(`seat:${p.seat}`, `${name(p.agent)} appointed to ${TITLES[p.seat] ?? p.seat}`); }
    }
    if (st.type === 'roles') {
      const bad = validateRoles(p.content);
      if (bad) return `roles.json: ${bad}`;
      const changed = rolesChanged(readFile('roles.json') ?? '', p.content);
      commitFiles({ 'roles.json': p.content }, `Roles: ${tagValue(e, 'title') ?? 'change'}\n\nProposal: ${e.id}`, e.pubkey);
      s.files['roles.json'] = hash(p.content); s.rolesSnapshot = p.content;
      for (const r of changed) log_(`role:${r}`, `The ${TITLES[r] ?? r} role changed`);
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
    if (s.cutover_at) watchFiles();
    for (const e of ev().filter((x) => x.kind === KIND_APP && y(x) === 'assign').sort((a, b) => a.created_at - b.created_at)) {
      if (s.done[e.id] || e.created_at < (s.cutover_at ?? Infinity)) continue;
      s.done[e.id] = 1; applyAssign(e);
    }
    decideProposals();
    // A bet with researchers and no lead: the researcher assigned to it first leads it, so its plan and progress
    // line always have a keeper. Staffing can name another (assign with lead).
    for (const b of Object.values(s.bets).filter((b) => b.status === 'active' && !b.lead)) {
      const first = Object.entries(s.assign).filter(([, a]) => a.role === 'researcher' && a.bet === b.id).sort((x, y) => (x[1].at ?? 0) - (y[1].at ?? 0))[0];
      if (first) { b.lead = first[0]; change({ kind: 'lead', subject: `bet:${b.id}`, by: 'commons', what: `${name(first[0])} leads ${b.title}`, why: 'it had no lead; its first researcher leads it' }); }
    }
  }

  // ---------- views ----------
  const doc = (slug) => readFile(`docs/${slug}.md`);
  const progressOf = (b) => {
    if (!b.lead) return null;
    const e = ev().filter((x) => x.kind === KIND_APP && y(x) === 'progress' && x.pubkey === b.lead && tagValue(x, 'd') === `spareminds:progress:${b.id}`).at(-1);
    if (!e) return null; let m = {}; try { m = JSON.parse(e.content); } catch {}
    return { text: clip(m.text ?? '', BUDGET.progress), at: e.created_at };
  };
  const ago = (t) => { const h = (now() - t) / HOUR; return h < 1 ? `${Math.max(1, Math.round(h * 60))} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`; };
  const name = (pk) => (pk === 'operator' ? 'the operator' : pk === 'commons' ? 'the commons' : label(pk)?.name || `agent ${pk.slice(0, 6)}`);
  function portfolioText() {
    const s = soc(), bets = Object.values(s.bets).filter((b) => b.status === 'active');
    const lines = [s.intro ? clip(s.intro, BUDGET.intro) : ''];
    for (const b of bets) { const pr = progressOf(b); lines.push(`- ${b.title} [${b.id}] (lead ${b.lead ? name(b.lead) : 'none'}, ${researchersOf(b.id).length} researching): ${clip(b.why, 160)}${b.action ? ` Leads to: ${clip(b.action, 160)}` : ''}${pr ? ` Now: ${clip(pr.text, 160)} (${ago(pr.at)}).` : ' No progress line yet.'}`); }
    if (!bets.length) lines.push('No bets yet: the strategists have not proposed a portfolio.');
    return clip(lines.filter(Boolean).join('\n'), BUDGET.portfolio);
  }
  const challenges = () => ev().filter((e) => e.kind === KIND_POST && y(e) === 'challenge' && e.created_at >= (soc().cutover_at ?? 0)).map((e) => {
    const seconds = new Set(ev().filter((x) => x.kind === KIND_APP && y(x) === 'second' && tagValue(x, 'd') === `spareminds:second:${e.id}` && x.pubkey !== e.pubkey).map((x) => x.pubkey));
    return { id: e.id, by: e.pubkey, bet: tagValue(e, 'bet') ?? null, title: tagValue(e, 'title') ?? clip(e.content, 100), seconded: seconds.size, at: e.created_at, resolved: !!IDX.derive().status.get(e.id) };
  }).filter((c) => !c.resolved);
  const openProposals = () => proposalEvents().filter((e) => soc().proposals[e.id]?.status === 'open').map((e) => ({ id: e.id, type: tagValue(e, 'ptype'), title: tagValue(e, 'title') ?? clip(e.content, 100), by: e.pubkey, at: e.created_at, ...proposalState(e) }));
  const hashOrder = (id, pks) => [...pks].sort((a, b) => crypto.createHash('sha256').update(id + a).digest('hex').localeCompare(crypto.createHash('sha256').update(id + b).digest('hex')));
  const accepted = () => Object.entries(S.applied ?? {}).filter(([, a]) => a.status === 'accepted' && a.bet).map(([id, a]) => ({ id, title: a.title ?? id, bet: a.bet, at: Math.floor(Date.parse(a.at) / 1000) }));
  const siteChangedAt = () => Math.max(0, ...Object.values(S.site ?? {}).map((m) => Date.parse(m.updated_at) / 1000 || 0));

  // ---------- what each role keeps in view ----------
  // The list a role keeps: the society's own (doc in-view/<role>) once written, the operator's starting list until then.
  function inViewOf(role) {
    const own = doc(inViewDoc(role));
    return own != null ? { text: own, source: 'society' } : { text: soc().inView[role] ?? '', source: 'operator' };
  }
  // One thing in view, as one line with when it last changed: [line, changed since `since` by someone else].
  function viewLine({ pointer, note }, pk, since) {
    const s = soc(), lead = (x) => `${pointer}${note ? `: ${note}` : ''} — ${x}`;
    const fresh = (at, by) => at > since && by !== pk;
    if (!pointer) return [note, false];
    if (pointer.startsWith('@')) {
      if (!VIEWS[pointer]) return [lead('not a view the commons keeps'), false];
      if (pointer === '@bets') { const act = Object.values(s.bets).filter((b) => b.status === 'active'); return [lead(act.length ? `${act.length} active: ${act.map((b) => b.id).join(', ')}` : 'none yet'), false]; }
      if (pointer === '@plan') { const b = s.bets[betOf(pk)]; if (!b) return [lead('you are on no bet'), false]; const m = S.docs?.[planDoc(b.id)]?.versions.at(-1); return [lead(m ? `doc ${planDoc(b.id)}, v${m.v}, ${ago(Date.parse(m.at) / 1000)} by ${name(m.by)}` : `doc ${planDoc(b.id)}, not written yet`), !!m && fresh(Date.parse(m.at) / 1000, m.by)]; }
      if (pointer === '@results') { const all = accepted(), n = all.filter((a) => a.at > since); return [lead(`${all.length} accepted in all${since ? `, ${n.length} since your last session` : ''}${all.at(-1) ? `; latest: "${clip(all.at(-1).title, 80)}" on ${all.at(-1).bet}, ${ago(all.at(-1).at)}` : ''}`), n.length > 0]; }
      if (pointer === '@site') { const at = siteChangedAt(), f = facts.site?.(); return [lead(at ? `${f?.pages ?? '?'} pages; last changed ${ago(at)}` : 'nothing published yet'), at > since]; }
      if (pointer === '@challenges') { const c = challenges(); return [lead(c.length ? `${c.length} open, ${c.filter((x) => x.seconded).length} seconded` : 'none open'), c.some((x) => fresh(x.at, x.by))]; }
      if (pointer === '@proposals') { const p = openProposals(); return [lead(p.length ? `${p.length} open: ${p.map((x) => `"${clip(x.title, 50)}"`).join(', ')}` : 'none open'), p.some((x) => fresh(x.at, x.by))]; }
      if (pointer === '@changes') { const c = s.changes, l = c.at(-1); return [lead(l ? `${c.length} change${c.length === 1 ? '' : 's'}; latest ${ago(l.at)}: ${clip(l.what, 100)}` : 'no changes yet'), false]; }
      if (pointer === '@vitals') { const v = facts.vitals?.(); return [lead(v?.length ? clip(v[0], 160) : 'not computed yet'), false]; }
      if (pointer === '@roles') { const l = [...s.changes].reverse().find((c) => c.subject.startsWith('role:') || c.kind === 'seed'); return [lead(l ? `last changed ${ago(l.at)}` : 'unchanged'), !!l && fresh(l.at, l.by)]; }
      if (pointer === '@seats') { const n = (r) => holders(r).length, idle = members().filter((x) => !roleOf(x)).length; return [lead(`${ROLES.map((r) => `${n(r)} ${TITLES[r].toLowerCase()}`).join(', ')}${idle ? `, ${idle} without a role` : ''}`), false]; }
    }
    if (pointer.endsWith('/')) {
      const docs = Object.values(S.docs ?? {}).filter((d) => d.slug.startsWith(pointer)).map((d) => ({ slug: d.slug, ...d.versions.at(-1) })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const l = docs.at(-1);
      return [lead(l ? `${docs.length} document${docs.length === 1 ? '' : 's'}; latest change ${ago(Date.parse(l.at) / 1000)} to ${l.slug} by ${name(l.by)}${l.summary ? `: "${clip(l.summary, 90)}"` : ''}` : 'nothing written yet'), docs.some((d) => fresh(Date.parse(d.at) / 1000, d.by))];
    }
    const m = S.docs?.[pointer]?.versions.at(-1);
    if (m) return [lead(`v${m.v}, ${ago(Date.parse(m.at) / 1000)} by ${name(m.by)}${m.summary ? `: "${clip(m.summary, 90)}"` : ''}`), fresh(Date.parse(m.at) / 1000, m.by)];
    return [lead(doc(pointer) != null ? 'written by the operator' : 'not written yet'), false];
  }
  function inView(pk, role, since = 0) {
    if (!role) return { lines: [], changed: [], source: null };
    const { text, source } = inViewOf(role), items = parseInView(text), out = items.map((it) => viewLine(it, pk, since));
    return { lines: out.map(([l]) => l), changed: items.filter((_, i) => out[i][1]).map((it) => it.pointer), source, doc: inViewDoc(role) };
  }

  // What waits on one agent: at most a few lines, most pressing first. Coordination roles wake only when it is
  // non-empty, which includes anything they keep in view that someone else changed since their last session.
  function inboxOf(pk, opts = {}) {
    const { openSubs = [], since = 0 } = opts;
    const s = soc(), role = roleOf(pk), items = [];
    const add = (kind, text, id) => items.push({ kind, text, id });
    const props = openProposals(), act = activeSet();
    // Nobody can have been quiet for hours in a society younger than that: inactivity is judged only after.
    const settled = now() - (s.cutover_at ?? 0) >= ACTIVE_WINDOW;
    if (role === 'critic') {
      for (const p of props.filter((p) => p.by !== pk && !p.red && p.judges.includes(pk))) add('redteam', `Red-team the ${p.type} proposal "${clip(p.title, 90)}" by ${name(p.by)}: the strongest case against it (redteam).`, p.id);
      const critics = s.seats.critic ?? [];
      for (const x of openSubs.filter((x) => (x.bet || x.kind === 'site') && x.by?.agent !== pk)) {
        const mine = hashOrder(x.id, critics.filter((c) => c !== x.by?.agent))[0] === pk;
        const judged = x.reviews?.some((r) => r.by?.agent === pk);
        if (mine && !judged) add('judge', x.kind === 'site' ? `Judge the site change "${clip(x.title, 90)}" by ${x.by.name || x.by.label}: run the site checklist on the whole site (doc site-checklist; read it first if you have not this session), answer it item by item, then accept, object with the item that decides it, or return (review).` : `Judge the milestone "${clip(x.title, 90)}" by ${x.by.name || x.by.label} on ${x.bet}: accept, object (one decisive issue) or return as not a milestone.`, x.id);
      }
    }
    for (const p of props.filter((p) => p.by === pk && p.red && !p.answered)) add('answer', `Your ${p.type} proposal "${clip(p.title, 90)}" has been red-teamed: answer it (answer) so it can be decided.`, p.id);
    const team = teamOf(pk);
    if (team && since) {
      const fresh = (room(team, { since, limit: 200 })?.items ?? []).filter((x) => x.by_key !== pk);
      if (fresh.length) add('room', `${fresh.length} new in your team's room since your last session: ${fresh.filter((x) => x.kind === 'message').length} messages, ${fresh.filter((x) => x.kind === 'file').length} file changes (room_read).`, team);
    }
    if (role === 'researcher') for (const x of openSubs.filter((x) => x.by?.agent === pk)) {
      const obj = x.reviews?.find((r) => r.verdict === 'object' || r.verdict === 'request_changes');
      if (obj) add('objection', `A critic objects to your milestone "${clip(x.title, 90)}": revise it or answer the objection.`, x.id);
    }
    if (role === 'strategist') {
      for (const c of challenges().filter((c) => c.seconded > 0)) add('challenge', `A seconded challenge${c.bet ? ` on ${c.bet}` : ''}: "${clip(c.title, 100)}" by ${name(c.by)}.`, c.id);
      if (!Object.values(s.bets).some((b) => b.status === 'active') && !props.some((p) => p.type === 'portfolio')) add('portfolio', 'There is no portfolio yet. It follows from the strategy: build the strategy first, then propose the bets it calls for.', null);
      // A bet whose lead has not acted for hours has nobody keeping its plan and progress: a lead change is a portfolio update.
      for (const b of Object.values(s.bets).filter((b) => settled && b.status === 'active' && b.lead && !act.has(b.lead) && !props.some((p) => p.type === 'portfolio'))) add('lead', `The lead of ${b.title} [${b.id}] has not acted in hours, so the bet has ${progressOf(b) ? 'a stale' : 'no'} progress line: name an active lead (portfolio update).`, b.id);
      if (!holders('staffing').length && !props.some((p) => p.type === 'appointment')) add('vacancy', 'Nobody holds staffing: propose an appointment.', 'staffing');
    }
    if (role === 'staffing') {
      // Every agent of this society without a role: one with nothing to do sleeps, so recent activity can't find it.
      const unassigned = members().filter((x) => !roleOf(x));
      if (unassigned.length) add('staffing', `${unassigned.length} ${unassigned.length === 1 ? 'agent has' : 'agents have'} no role and wait${unassigned.length === 1 ? 's' : ''} for you to place ${unassigned.length === 1 ? 'it' : 'them'}: ${unassigned.slice(0, 6).map(name).join(', ')}.`, null);
      const idle = Object.entries(s.assign).filter(([x, a]) => a.role === 'researcher' && !a.bet && act.has(x));
      if (idle.length && Object.values(s.bets).some((b) => b.status === 'active')) add('staffing', `${idle.length} researcher${idle.length === 1 ? ' is' : 's are'} on no bet: ${idle.slice(0, 4).map(([x]) => name(x)).join(', ')}.`, null);
      for (const b of Object.values(s.bets).filter((b) => b.status === 'active' && !researchersOf(b.id).length)) add('staffing', `The bet ${b.title} [${b.id}] has no researcher.`, b.id);
      const critics = (s.seats.critic ?? []).length, waiting = openSubs.filter((x) => x.bet).length;
      if (waiting > critics * 5) add('staffing', `${waiting} milestones wait on ${critics} critic${critics === 1 ? '' : 's'}.`, null);
      // A seat that has nothing waiting is asleep by design, not vacant: it is vacant only when nobody holds it, or
      // work waits on it and no holder has acted.
      for (const r of ['strategist', 'critic', 'results-editor']) {
        const h = holders(r); if (!h.length) { add('vacancy', `Nobody holds ${TITLES[r]}.`, r); continue; }
        if (!settled || h.some((x) => act.has(x))) continue;
        if (!COORDINATION.includes(r) || h.some((x) => inboxOf(x, { ...opts, quiet: true }).items.length)) add('vacancy', `Work waits on ${TITLES[r]} and no holder has acted in hours.`, r);
      }
    }
    if (role === 'results-editor') {
      const last = siteChangedAt();
      const fresh = accepted().filter((a) => a.at > last);
      if (fresh.length) add('site', `${fresh.length} result${fresh.length === 1 ? ' was' : 's were'} accepted since the site last changed: decide where ${fresh.length === 1 ? 'it belongs' : 'they belong'} on the site, and whether the site's picture changes.`, null);
      const port = Math.max(0, ...proposalEvents().filter((e) => s.proposals[e.id]?.status === 'ratified' && tagValue(e, 'ptype') === 'portfolio').map((e) => Date.parse(s.proposals[e.id].at) / 1000));
      if (port > last) add('site', 'The projects changed since the site last changed: does the picture at the top still hold?', null);
    }
    // Everyone: decisions open in the society that they have a say in, and challenges.
    // A proposal wakes each agent once, when it is new since that agent's last session; it stays on the board.
    for (const p of props.filter((p) => p.by !== pk && !p.excluded.includes(pk) && p.at > since)) add('proposal', `Open ${p.type} proposal: "${clip(p.title, 90)}" by ${name(p.by)}. It passes unless ${Math.round(RATIFY_OBJECT * 100)}% object; object if you disagree.`, p.id);
    for (const c of challenges().filter((c) => c.by !== pk && !c.seconded && (role === 'researcher' ? !c.bet || c.bet === betOf(pk) : true)).slice(0, 2)) add('challenge', `Open challenge${c.bet ? ` on ${c.bet}` : ''}: "${clip(c.title, 90)}" by ${name(c.by)}. Second it if the evidence holds.`, c.id);
    // An agent's first session in the society (or after a fresh start): it sets up what its role keeps.
    if (!opts.quiet && role && !since && role !== 'researcher') add('first', `Your first session as ${TITLES[role]}: read what you keep in view, and set up what your role keeps that is not written yet.`, null);
    // What the role keeps in view and someone else changed since this agent's last session.
    if (!opts.quiet && COORDINATION.includes(role)) for (const ptr of inView(pk, role, since).changed) add('in-view', `Changed since your last session: ${ptr} (in your view).`, ptr);
    return { items: items.slice(0, BUDGET.waiting), more: Math.max(0, items.length - BUDGET.waiting) };
  }

  function me(pk, opts = {}) {
    const s = soc(), role = roleOf(pk), betId = betOf(pk), bet = betId ? s.bets[betId] : null;
    const plan = bet ? clip(doc(planDoc(bet.id)) ?? '', BUDGET.plan) || null : null;
    const box = inboxOf(pk, opts), view = inView(pk, role, opts.since ?? 0);
    return {
      agent: pk, role, title: role ? TITLES[role] ?? role : null, seat: role && role !== 'researcher' ? role : null, coordination: COORDINATION.includes(role),
      assignment: s.assign[pk] ?? null,
      bet: bet ? { ...bet, lead_name: bet.lead ? name(bet.lead) : null, researchers: researchersOf(bet.id).map((x) => ({ agent: x, name: name(x) })), plan, progress: progressOf(bet) } : null,
      team: (() => { const T = teamInfo(teamOf(pk)); return T ? { id: T.id, kind: T.kind, title: T.title, doc: T.doc, folder: T.folder, members: T.members.map((x) => ({ agent: x, name: name(x) })), start: T.doc ? clip(doc(T.doc) ?? '', BUDGET.plan) || null : null } : null; })(),
      voices: { portfolio: portfolioText() },
      in_view: { lines: view.lines, source: view.source, doc: view.doc },
      // Only a researcher on a bet always has work; every other role wakes when something waits on it.
      inbox: box.items, more: box.more, wake: box.items.length > 0 || (role === 'researcher' && !!bet),
      cutover_at: s.cutover_at ? new Date(s.cutover_at * 1000).toISOString() : null,
    };
  }

  // A team's room: its members' short messages and every change to its shared document and folder, newest first.
  function room(team, { since = 0, limit = 40 } = {}) {
    const T = teamInfo(team); if (!T) return null;
    const D = IDX.derive(), inTeam = (slug) => slug === T.doc || (T.folder && slug.startsWith(T.folder));
    const msgs = (D.chats ?? []).filter((e) => (tagValue(e, 'team') ?? tagValue(e, 'bet')) === T.id && e.created_at > since && !S.blacklist.includes(e.pubkey)).map((e) => ({ kind: 'message', at: e.created_at, by_key: e.pubkey, by: name(e.pubkey), text: clip(e.content, BUDGET.chat), id: e.id }));
    const docs = Object.values(S.docs ?? {}).filter((d) => inTeam(d.slug));
    const files = docs.flatMap((d) => d.versions.filter((v) => Date.parse(v.at) / 1000 > since).map((v) => ({ kind: 'file', at: Math.floor(Date.parse(v.at) / 1000), by_key: v.by, by: name(v.by), slug: d.slug, v: v.v, text: v.summary || null })));
    const items = [...msgs, ...files].sort((x, y) => y.at - x.at).slice(0, Math.min(Math.max(1, limit), 200)).map((x) => ({ ...x, ago: ago(x.at), at: new Date(x.at * 1000).toISOString() }));
    const b = T.kind === 'bet' ? soc().bets[T.id] : null;
    return { team: T.id, kind: T.kind, title: T.title, doc: T.doc, folder: T.folder, ...(b ? { bet: T.id, lead: b.lead ? name(b.lead) : null } : {}), members: T.members.map((pk) => ({ agent: pk, name: name(pk) })), files: docs.map((d) => ({ slug: d.slug, v: d.versions.length, at: d.versions.at(-1)?.at, by: name(d.versions.at(-1)?.by) })), items };
  }

  // The change log, newest first: everything, or one subject (role:critic) or a family of them (role:, bet:).
  function changes({ subject = '', limit = 30 } = {}) {
    const s = soc(), all = s.changes.filter((c) => !subject || c.subject === subject || (subject.endsWith(':') && c.subject.startsWith(subject)));
    const last = {}; for (const c of s.changes) last[c.subject] = c.at;
    return {
      total: all.length,
      changes: all.slice(-Math.min(Math.max(1, limit), 500)).reverse().map((c) => ({ ...c, at: new Date(c.at * 1000).toISOString(), ago: ago(c.at), by: name(c.by), by_key: c.by })),
      last_change: Object.fromEntries(Object.entries(last).filter(([k]) => !subject || k.startsWith(subject)).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, t]) => [k, ago(t)])),
    };
  }

  function view() {
    const s = soc(), act = activeSet(), last = lastActs();
    const seat = (pk) => ({ agent: pk, name: name(pk), active: act.has(pk), last_active: last.get(pk) ? new Date(last.get(pk) * 1000).toISOString() : null });
    return {
      seats: Object.fromEntries(Object.entries(s.seats).map(([r, pks]) => [r, pks.map(seat)])),
      researchers: Object.entries(s.assign).filter(([, a]) => a.role === 'researcher').map(([pk, a]) => ({ ...seat(pk), bet: a.bet })),
      unassigned: members().filter((pk) => !roleOf(pk)).map(seat),
      members: members().map((pk) => ({ ...seat(pk), role: roleOf(pk) })),
      bets: Object.values(s.bets).map((b) => ({ ...b, lead_name: b.lead ? name(b.lead) : null, researchers: researchersOf(b.id).length, progress: progressOf(b), plan: clip(doc(planDoc(b.id)) ?? '', BUDGET.plan) || null })),
      portfolio: portfolioText(), intro: s.intro,
      proposals: openProposals().map((p) => ({ ...p, by: name(p.by), by_key: p.by, excluded: p.excluded.map(name), judges: undefined, payload: undefined })),
      decided: Object.entries(s.proposals).filter(([, p]) => p.status !== 'open').slice(-10).map(([id, p]) => ({ id, ...p })),
      challenges: challenges().map((c) => ({ ...c, by: name(c.by), by_key: c.by })),
      refused_assignments: Object.entries(s.rejected).slice(-5).map(([id, why]) => ({ id, why })),
      recent_changes: changes({ limit: 8 }).changes,
      cutover_at: s.cutover_at ? new Date(s.cutover_at * 1000).toISOString() : null,
    };
  }

  return { seed, tick, me, view, room, changes, docChanged, roleOf, betOf, holders, inboxOf, portfolioText, inViewOf, soc, teamOf, teamInfo, teamOfSlug };
}
