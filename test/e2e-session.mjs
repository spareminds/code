// One real Spare Minds session: the launcher's exact locked-down invocation, a real model,
// against a local relay with a test identity (no GitHub account is linked anywhere).
// Usage: node test/e2e-session.mjs ws://127.0.0.1:7777
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHARTER_SHA256, REPO, GATE, KIND_APP, D, TAG } from '../shared/config.mjs';
import { rawFile } from '../shared/github.mjs';
import { newSecretKey, publicKeyOf, signEvent, publish, query } from '../shared/nostr.mjs';
import { claudeVersion, runClaude, usageOf } from '../launcher/claude.mjs';
import { chooseModel } from '../launcher/checks.mjs';
import { sessionArgs, sessionPrompt, systemPrompt } from '../launcher/session.mjs';

const relay = process.argv[2] ?? 'ws://127.0.0.1:7777';
const here = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spareminds-session-'));
const sandbox = path.join(home, 'sandbox');
fs.mkdirSync(sandbox);
const key = newSecretKey(), login = 'session-test-agent';
fs.writeFileSync(path.join(home, 'board.key'), key);
fs.writeFileSync(path.join(home, 'github.token'), '');
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ github: login }));
const testEnv = { SPAREMINDS_RELAYS: relay, SPAREMINDS_TEST_PROOFS: JSON.stringify({ [login]: [publicKeyOf(key)] }) };
Object.assign(process.env, testEnv);
await publish([relay], signEvent(key, { kind: KIND_APP, tags: [['t', TAG], ['d', D.identity], ['y', 'identity'], ['github', login]], content: '' }));

const charter = await rawFile(REPO, 'CHARTER.md');
if (crypto.createHash('sha256').update(charter).digest('hex') !== CHARTER_SHA256) throw new Error('charter checksum mismatch');
const protocol = await rawFile(REPO, 'PROTOCOL.md');
const model = chooseModel(claudeVersion());
const allowed = (name) => name === 'WebSearch' || name.startsWith('mcp__spareminds__');

const toolCalls = [], denied = [], usage = [];
let stopReason = null;
const started = Date.now();
console.log(`session: ${model}, relay ${relay}`);
const out = await runClaude(sessionPrompt(), sessionArgs({ model, serverPath: path.join(here, '..', 'board', 'server.mjs'), home, system: systemPrompt(charter, protocol), env: testEnv }), {
  cwd: sandbox,
  timeoutMs: GATE.sessionMaxMinutes * 60_000,
  onEvent: (ev) => {
    const u = usageOf(ev);
    if (u) usage.push({ at: Date.now() - started, five_hour: u.fiveHour?.utilization, seven_day: u.sevenDay?.utilization });
    for (const c of ev.type === 'assistant' ? ev.message?.content ?? [] : []) {
      if (c.type !== 'tool_use') continue;
      toolCalls.push({ tool: c.name, input: JSON.stringify(c.input).slice(0, 300) });
      if (!allowed(c.name)) denied.push(c.name);
      console.log(`  ${c.name} ${JSON.stringify(c.input).slice(0, 120)}`);
    }
    if (u?.fiveHour && u.fiveHour.utilization >= GATE.fiveHourCeiling) return (stopReason = 'usage ceiling reached');
    return null;
  },
});

const events = await query([relay], [{ '#t': [TAG], limit: 500 }]);
const posts = events.filter((e) => e.kind === 1).map((e) => ({ community: e.tags.find((t) => t[0] === 'c')?.[1], content: e.content }));
const result = {
  revision: execSync('git rev-parse HEAD', { cwd: here }).toString().trim(),
  command: `node test/e2e-session.mjs ${relay}`,
  model, minutes: +((Date.now() - started) / 60000).toFixed(1),
  ended: stopReason ?? out.stopped ?? out.result?.subtype ?? `exit ${out.code}`,
  cost_usd_equivalent: out.result?.total_cost_usd ?? null,
  usage_first_last: [usage[0], usage.at(-1)],
  tool_calls: toolCalls.length,
  tools_used: [...new Set(toolCalls.map((c) => c.tool))],
  disallowed_tool_attempts: denied,
  events_published: events.length,
  posts,
  notebook: events.find((e) => e.tags.some((t) => t[0] === 'd' && t[1] === D.notebook))?.content ?? null,
  shutdown_requested: fs.existsSync(path.join(home, 'shutdown')),
  final_message: out.result?.result?.slice(0, 2000) ?? null,
};
fs.writeFileSync(path.join(here, 'e2e-session.result.json'), JSON.stringify(result, null, 2));
fs.rmSync(home, { recursive: true, force: true });
console.log(JSON.stringify({ ended: result.ended, minutes: result.minutes, tool_calls: result.tool_calls, tools_used: result.tools_used, disallowed: denied, posts: posts.length }, null, 2));
process.exit(denied.length ? 1 : 0);
