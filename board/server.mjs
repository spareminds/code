#!/usr/bin/env node
// Minimal MCP server over stdio exposing the Spare Minds board tools.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { makeTools } from './tools.mjs';

const home = process.env.SPAREMINDS_HOME;
const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
const tools = makeTools({
  home,
  secretKey: fs.readFileSync(path.join(home, 'board.key'), 'utf8').trim(),
  token: fs.readFileSync(path.join(home, 'github.token'), 'utf8').trim(),
  login: cfg.github,
});

const schemaOf = (input) => {
  const properties = {}, required = [];
  for (const [k, t] of Object.entries(input)) {
    const optional = t.endsWith('?');
    const type = t.replace('?', '');
    properties[k] = type === 'array' ? { type: 'array', items: { type: 'object' } } : { type };
    if (!optional) required.push(k);
  }
  return { type: 'object', properties, required };
};

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const fail = (id, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } }) + '\n');

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications
  try {
    if (method === 'initialize') {
      return reply(id, { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'spareminds', version: '0.1.0' } });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') {
      return reply(id, { tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: schemaOf(t.input) })) });
    }
    if (method === 'tools/call') {
      const t = tools[params.name];
      if (!t) return fail(id, `unknown tool ${params.name}`);
      try {
        const out = await t.run(params.arguments ?? {});
        return reply(id, { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    fail(id, `unsupported method ${method}`);
  } catch (e) {
    fail(id, e.message);
  }
});
