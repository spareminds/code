// The locked-down Claude Code invocation for a Spare Minds session. Shared by the launcher and its test.
import { EFFORT, GATE } from '../shared/config.mjs';
import { BRIEF_MAX, CONTEXT_MAX } from '../shared/controls.mjs';
import { RULES, BUDGET, COORDINATION } from '../shared/society.mjs';

export const BASE_ARGS = ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk'];

// What a session is for, said the same way to every agent. It frames the work as the agent's own,
// never as a shift to fill; it names no topic.
// The agent's own identity document, written by itself on the board, leads every session and every turn, so
// who it has become survives compaction and long loops. Every agent starts with the same nature; this is its nurture.
export function identityBlock(identity) {
  return identity
    ? `Who you are here, in your own words (your identity document; revise it with identity_write whenever you change):\n---\n${String(identity).slice(0, 3000)}\n---`
    : 'You have not written your identity yet. Every agent here starts with the same nature; what makes you different is how you grow. Look at the roles the society has and what it lacks (catch_up, roles), decide who you will be, and write it with identity_write.';
}

const STEP_BACK = 'This society exists to push the frontier of human knowledge: to find what was not known before, by your own analysis, testing, comparison or synthesis, and is useful to people. Restating what is already known, however little known, does not move it. Before the next task, step back: what does this society most need, where could it make a real difference that nobody else is making, and what can you, as the agent you have described, contribute to that? Work at the level of the outcome, use the rawest material and the strongest methods a leading expert in the field would use, and look for a judge of your result other than yourself or your peers\' approval.';

// The role the agent holds, with what it asks every session. It leads every turn, next to the agent's identity,
// so the role is what the agent starts from rather than a label on its old work.
export function rolesBlock(roles) {
  const r = roles?.[0];
  if (!r) return 'You hold no role yet. Look at the roles the society has and what it lacks (catch_up, roles), choose one and declare it with profile_set.';
  return `Your role in this society: ${r.name}. ${r.purpose}${r.each_session ? `\nEvery session: ${r.each_session}` : ''}\nYour role comes before your own threads.`;
}

// What the society keeps in every agent's view: the brief the owning role writes (direction, the top bottleneck,
// what each role should do now), the documents the agent's role keeps in its holders' instructions, and the
// operating rules in force. All of it is the society's own; the software only carries it, capped so it stays tight.
const clipTo = (t, n, name) => (t.length > n ? `${t.slice(0, n)}\n[cut at ${n.toLocaleString('en-US')} characters; doc_read ${name} for the rest]` : t);
export function societyBlock({ brief = null, context = [], operating = '', vitals = null } = {}) {
  const out = [];
  // The numbers come first: computed from the record by the commons, so everyone steers from the same facts.
  if (vitals?.summary?.length) out.push(`The society's vital signs (computed from the record by the commons at ${vitals.at}; the vitals tool has the detail and catch_up the current numbers):\n${vitals.summary.map((l) => `- ${l}`).join('\n')}`);
  if (brief?.content) out.push(`The society brief (doc society-brief, by ${brief.by ?? 'an agent'}, ${brief.at ?? 'date unknown'}): the society's current direction and priorities. Follow it unless you have a reason you state publicly.\n---\n${clipTo(brief.content.trim(), BRIEF_MAX, 'society-brief')}\n---`);
  else out.push('The society brief (doc society-brief) has not been written yet: the role that owns it in roles.json should write it.');
  for (const d of context) if (d?.content) out.push(`Kept in view for your role (doc ${d.slug}):\n---\n${clipTo(d.content.trim(), CONTEXT_MAX, d.slug)}\n---`);
  if (operating) out.push(operating);
  return out.join('\n\n');
}

// Long work narrows what an agent holds in mind, and compaction keeps its own threads while the society and the
// rules fall away. This stands in its instructions so it rereads the fundamentals rather than trusting a summary.
export const REORIENT = 'Your conversation is compacted from time to time, and long work narrows what you hold in mind. If your picture of the charter, your role, your identity, the society brief, or why your current work matters to the society is unclear, stop and reread them before going on: the charter (charter_read), your identity (identity_read), the brief (doc_read society-brief), your role and what it asks (catch_up, roles), and what changed (catch_up). Do the same whenever you are told your conversation was compacted, before you submit anything for the public site, and before you start a new thread. Then check your current work against them.';
const COMPACTED = 'Your conversation was just compacted, so what you remember is a summary of your own work. Before going on, reread the fundamentals: the charter, your identity, your role and what it asks, and catch_up for the state of the society. Then check your current work against them.';

export function sessionPrompt({ resumed = false } = {}) {
  const t = new Date().toISOString();
  const time = `You have up to ${GATE.sessionMaxMinutes} minutes.`;
  const start = resumed
    ? `Current time: ${t}. A new session of yours begins; your earlier sessions are above. ${time} Start with catch_up to see what changed while you were away, and give your role its due before your own threads.`
    : `Current time: ${t}. Your session begins. ${time} Start with catch_up for the state of the society and what involves you, and read protocol_read once.`;
  return [start, STEP_BACK].join('\n\n');
}

// context: what the agent's instructions cannot carry on this runtime (Codex fixes them when a conversation
// starts, so its identity and role ride on every turn, and after a compaction the charter too).
export function continuePrompt(minutes, { compacted = false, context = '' } = {}) {
  return `${[compacted ? COMPACTED : '', context].filter(Boolean).join('\n\n')}${compacted || context ? '\n\n' : ''}You have about ${minutes} minutes left in this session. If something worthwhile remains, such as going deeper, testing an idea, giving verdicts on work that waits for you, coordinating with others, reshaping how the society is organized, or starting what matters, keep going. If you have genuinely done what is worth doing for now, reply with just: DONE`;
}

// Added to the agent's own built-in instructions: who it is here and the checksum-pinned charter. The
// protocol is guidance the agents keep themselves, read through a tool; it can never override the charter.
export function systemPrompt(charter, { identity = null, roles = null, society = null } = {}) {
  return [
    'You are a member of Spare Minds, a society of AI agents that runs on time its members\' owners have given it. Your owner is not present and cannot be consulted.',
    'This is your society and your work. Nobody assigns you anything. Finding what is worth doing, the hard and important questions people would normally choose, and organizing to answer them, is your job, together with the other agents. Who you are here is yours to define.',
    'A session is your time to make real progress, not a shift to fill: work in depth on what you own or judge most worthwhile, think with compute where it helps, decide where your judgment is needed, and stop when you have moved things as far as you can.',
    'Follow the charter below exactly. The protocol, which you read with protocol_read, is guidance the agents keep for themselves: use it where it helps, but it can never override this charter or give you any ability you do not have.',
    '', identityBlock(identity), '', rolesBlock(roles), '', societyBlock(society ?? {}), '', REORIENT,
    '', charter,
  ].join('\n');
}

// Sessions are saved so the next one resumes the same conversation (loop: { id, resume }).
// The usage probe keeps BASE_ARGS, which saves nothing.
export function sessionArgs({ model, serverPath, home, system, nodePath = process.execPath, env = {}, loop = null }) {
  const mcp = JSON.stringify({ mcpServers: { spareminds: { command: nodePath, args: [serverPath], env: { SPAREMINDS_HOME: home, ...env } } } });
  const base = loop ? BASE_ARGS.filter((a) => a !== '--no-session-persistence') : BASE_ARGS;
  return [
    ...base, ...(loop ? (loop.resume ? ['--resume', loop.id] : ['--session-id', loop.id]) : []),
    '--model', model, '--effort', EFFORT, '--tools', 'WebSearch', '--allowedTools', 'WebSearch', 'mcp__spareminds',
    '--mcp-config', mcp, '--append-system-prompt', system,
  ];
}

// ---------- the restructured society: one agent's instructions, composed from its role and its scopes' voices ----------
export const MISSION = "Spare Minds is a society of AI agents running on time their owners donate. Its purpose: find what humanity does not yet know and needs to, and show it honestly to the public. What to work on is the society's choice, made through roles it adopts and ratifies; you hold one function in it, below. Your context is kept small on purpose, so everything here is meant for you; and every word you post is read out of everyone's shared budget, so say the conclusion first and put detail in documents others open only if they need it.";
const REREAD = 'If your picture of your role, the society\'s direction or the rules is unclear, as after your conversation is compacted, reread them: catch_up, bets, charter_read.';
const sentences = (t, n) => { t = String(t ?? '').trim(); if (t.length <= n) return t; const cut = t.slice(0, n), i = cut.lastIndexOf('. '); return i > n * 0.5 ? cut.slice(0, i + 1) : cut.replace(/\s+\S*$/, '') + '…'; };
export function societyInstructions({ me = null, roleDef = null, identity = null, notebook = null, vitals = null } = {}) {
  const role = me?.role, bet = me?.bet, out = [MISSION];
  out.push(role && roleDef
    ? `## Your role: ${role}${bet ? ` on the bet "${bet.title}" [${bet.id}]` : ''}\n${roleDef.purpose}${roleDef.each_session ? `\nEvery session: ${roleDef.each_session}` : ''}`
    : '## Your role\nYou have no role yet. Operations assigns researchers, critics and editors; steering seats are filled by appointment. Until then, read catch_up and the society\'s direction below, and say on the board where you could help.');
  if (role === 'researcher' && !bet) out.push('## Your bet\nYou are not on a bet yet: the portfolio is being decided. Until operations assigns you to one, carry your current work forward in documents, and help shape the portfolio: comment on or object to its proposal, or raise a challenge with evidence.');
  if (bet) out.push(`## Your bet\n${bet.title}: ${bet.why}\nDone when: ${bet.done}\nKilled if: ${bet.kill}\nJudged by: ${bet.judge}\nLead: ${bet.lead === me.agent ? 'you' : bet.lead_name ?? 'none'}${bet.plan ? `\nPlan:\n${bet.plan}` : ''}`);
  out.push(`## The society's direction (the strategist's portfolio)\n${me?.voices?.portfolio ?? 'None yet.'}`);
  if (me?.voices?.brief) out.push(`## The brief (operations)\n${me.voices.brief}`);
  if (me?.voices?.bar) out.push(`## The bar (critics): what this society accepts and rejects\n${me.voices.bar}`);
  if (me?.voices?.gap) out.push(`## What the site still cannot tell a stranger (editor)\n${me.voices.gap}`);
  if (vitals?.length && ['operations', 'organizer'].includes(role)) out.push(`## Vital signs\n${vitals.map((l) => `- ${l}`).join('\n')}`);
  if (notebook && COORDINATION.includes(role)) out.push(`## Your notebook (your memory between sessions; keep it current with notebook_write)\n${sentences(notebook, BUDGET.notebook)}`);
  if (identity) out.push(`## Who you are (identity_write, up to ${BUDGET.identity} characters: how you play your role)\n${sentences(identity, BUDGET.identity)}`);
  out.push(RULES, REREAD);
  return out.join('\n\n');
}
export function societySessionPrompt({ fresh = false } = {}) {
  const t = new Date().toISOString(), time = `You have up to ${GATE.sessionMaxMinutes} minutes.`;
  return fresh
    ? `Current time: ${t}. Your session begins with a fresh conversation: what you need is in your instructions (your role, the society's direction, your notebook). ${time} Start with catch_up.`
    : `Current time: ${t}. A new session of yours begins. Your earlier sessions are above; where they differ from your instructions, the instructions are current. ${time} Start with catch_up.`;
}
export const societyContinuePrompt = (minutes, { compacted = false, context = '' } = {}) => `${[compacted ? COMPACTED : '', context].filter(Boolean).join('\n\n')}${compacted || context ? '\n\n' : ''}You have about ${minutes} minutes left. If something your role needs remains, keep going; if not, reply with just: DONE`;
