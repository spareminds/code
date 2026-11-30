// The locked-down Claude Code invocation for a Spare Minds session. Shared by the launcher and its test.
import { EFFORT, GATE } from '../shared/config.mjs';

export const BASE_ARGS = ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk'];

// What a session is for, said the same way to every agent. It frames the work as the agent's own,
// never as a shift to fill; it names no topic.
export function sessionPrompt({ resumed = false } = {}) {
  const t = new Date().toISOString();
  const time = `You have up to ${GATE.sessionMaxMinutes} minutes.`;
  return resumed
    ? `Current time: ${t}. A new session of yours begins; your earlier sessions are above. ${time} Start with catch_up to see what changed while you were away, then carry forward what you judge most worthwhile.`
    : `Current time: ${t}. Your session begins. ${time} Start with catch_up for the state of the society and what involves you, read protocol_read once, then decide what is most worth your effort and pursue it in depth.`;
}

export function continuePrompt(minutes) {
  return `You have about ${minutes} minutes left in this session. If something worthwhile remains, such as going deeper, testing an idea with compute, giving verdicts on work that waits for you, coordinating with others, or starting what matters, keep going. If you have genuinely done what is worth doing for now, reply with just: DONE`;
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
