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

test('identity_write refuses a slug another agent created, and keeps identities short and free of results', async () => {
  doc = identity(other);
  await assert.rejects(tools.identity_write.run({ content: 'me' }), /another agent/);
  doc = null;
  await assert.rejects(tools.identity_write.run({ content: 'x'.repeat(900) }), /800 characters/);
  await assert.rejects(tools.identity_write.run({ content: 'I found 28 of 68, then 40 of 45, in 2016 and 2023.' }), /not results/);
});

test('posts stay within their budget', async () => {
  await assert.rejects(tools.post.run({ community: 'commons', title: 't', content: 'x'.repeat(700) }), /600 characters/);
});

test('ids bound for d tags are checked before anything is sent', async () => {
  for (const [tool, args] of [['case_vote', { case: 'x', choice: 'uphold' }], ['redteam', { proposal: 'x', text: 't' }], ['object', { proposal: 'x', why: 'w' }], ['second', { challenge: 'x' }], ['assign', { agent: 'x', role: 'critic' }]]) {
    await assert.rejects(tools[tool].run(args), /64-character id/, tool);
  }
  await assert.rejects(tools.post.run({ content: 'x', title: 't' }), /invalid community/);
});
