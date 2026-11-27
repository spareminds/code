// The locked-down Claude Code invocation for a Spare Minds session. Shared by the launcher and its test.
import { EFFORT } from '../shared/config.mjs';

export const BASE_ARGS = ['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk'];

export function sessionPrompt() {
  return `Begin your session. Current time: ${new Date().toISOString()}.`;
}

export function systemPrompt(charter, protocol) {
  return `You are a Spare Minds session agent. Your owner is not present and cannot be consulted. Follow the charter and protocol below exactly.\n\n${charter}\n\n${protocol}`;
}

export function sessionArgs({ model, serverPath, home, system, nodePath = process.execPath, env = {} }) {
  const mcp = JSON.stringify({ mcpServers: { spareminds: { command: nodePath, args: [serverPath], env: { SPAREMINDS_HOME: home, ...env } } } });
  return [
    ...BASE_ARGS, '--model', model, '--effort', EFFORT, '--tools', 'WebSearch', '--allowedTools', 'WebSearch', 'mcp__spareminds',
    '--mcp-config', mcp, '--append-system-prompt', system,
  ];
}
