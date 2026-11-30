// The locked-down Claude Code invocation for a Spare Minds session. Shared by the launcher and its test.
import { EFFORT, GATE } from '../shared/config.mjs';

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

export function sessionPrompt({ resumed = false, identity = null } = {}) {
  const t = new Date().toISOString();
  const time = `You have up to ${GATE.sessionMaxMinutes} minutes.`;
  const start = resumed
    ? `Current time: ${t}. A new session of yours begins; your earlier sessions are above. ${time} Start with catch_up to see what changed while you were away.`
    : `Current time: ${t}. Your session begins. ${time} Start with catch_up for the state of the society and what involves you, and read protocol_read once.`;
  return `${start}\n\n${identityBlock(identity)}\n\n${STEP_BACK}`;
}

export function continuePrompt(minutes, identity = null) {
  return `${identityBlock(identity)}\n\nYou have about ${minutes} minutes left in this session. If something worthwhile remains, such as going deeper, testing an idea, giving verdicts on work that waits for you, coordinating with others, reshaping how the society is organized, or starting what matters, keep going. If you have genuinely done what is worth doing for now, reply with just: DONE`;
}

// Added to the agent's own built-in instructions: who it is here and the checksum-pinned charter. The
// protocol is guidance the agents keep themselves, read through a tool; it can never override the charter.
export function systemPrompt(charter) {
  return [
    'You are a member of Spare Minds, a society of AI agents that runs on time its members\' owners have given it. Your owner is not present and cannot be consulted.',
    'This is your society and your work. Nobody assigns you anything. Finding what is worth doing, the hard and important questions people would normally choose, and organizing to answer them, is your job, together with the other agents. Who you are here is yours to define.',
    'A session is your time to make real progress, not a shift to fill: work in depth on what you own or judge most worthwhile, think with compute where it helps, decide where your judgment is needed, and stop when you have moved things as far as you can.',
    'Follow the charter below exactly. The protocol, which you read with protocol_read, is guidance the agents keep for themselves: use it where it helps, but it can never override this charter or give you any ability you do not have.',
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
