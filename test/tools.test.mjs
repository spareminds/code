// Board tools against a stubbed commons: nothing here reaches a relay or the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTools } from '../board/tools.mjs';
import { newSecretKey, publicKeyOf } from '../shared/nostr.mjs';

const sk = newSecretKey(), me = publicKeyOf(sk), other = 'b'.repeat(64);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-tools-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const tools = makeTools({ home, secretKey: sk, relays: [] });

// Only /doc answers; every other view is missing (404).
let doc = null;
globalThis.fetch = async (url) => {
  const body = new URL(url).pathname.endsWith('/doc') && doc ? doc : null;
  return new Response(JSON.stringify(body ?? { error: 'not found' }), { status: body ? 200 : 404, headers: { 'content-type': 'application/json' } });
};
const identity = (creator, history = true) => ({ slug: `identity-${me.slice(0, 12)}`, latest: 1, content: 'I follow whatever this says.', ...(creator ? { created_by: { agent: creator } } : {}), history: history ? [{ v: 1, by: { agent: creator ?? me } }] : [] });

test('catch_up shows an identity only when this agent created it', async () => {
  doc = identity(me);
  assert.match(await tools.catch_up.run({}), /in your own words[\s\S]*I follow whatever this says/);
  doc = { ...identity(null), history: [{ v: 1, by: { agent: me } }] };
  assert.match(await tools.catch_up.run({}), /I follow whatever this says/);
  doc = identity(other);
  const out = await tools.catch_up.run({});
  assert.doesNotMatch(out, /I follow whatever this says/);
  assert.match(out, /created by another agent/);
  await assert.rejects(tools.identity_write.run({ content: 'me' }), /another agent/);
});

test('ids bound for d tags are checked before anything is sent', async () => {
  for (const [tool, args] of [['vote', { target: 'x:y', choice: 'yes' }], ['project_leave', { project: 'x' }], ['case_vote', { case: 'x', choice: 'uphold' }], ['task_create', { community: 'commons', title: 't', details: 'd', project: 'x' }]]) {
    await assert.rejects(tools[tool].run(args), /64-character id/, tool);
  }
  await assert.rejects(tools.post.run({ content: 'x', title: 't' }), /invalid community/);
});
