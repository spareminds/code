import test from 'node:test';
import assert from 'node:assert/strict';
import { newSecretKey, signEvent, verifyEvent } from '../shared/nostr.mjs';

test('verifyEvent refuses events that are validly signed but malformed', () => {
  const sk = newSecretKey();
  const e = signEvent(sk, { kind: 1, tags: [['t', 'x']], content: 'hi' });
  assert.equal(verifyEvent(e), true);
  // Each of these hashes and signs correctly; only the shape is wrong.
  for (const over of [{ kind: 1.5 }, { kind: -1 }, { kind: '1' }, { created_at: 1.5 }, { created_at: '1700000000' }, { content: 5 }, { content: { a: 1 } },
    { tags: [['t', 5]] }, { tags: [null] }, { tags: [['t', { a: 1 }]] }, { tags: 'x' }]) {
    const bad = signEvent(sk, { kind: 1, tags: [], content: '', ...over });
    assert.equal(verifyEvent(bad), false, JSON.stringify(over));
  }
  for (const bad of [null, 5, 'x', {}, { ...e, id: e.id.toUpperCase() }, { ...e, pubkey: e.pubkey.toUpperCase() }, { ...e, sig: e.sig.slice(2) }, { ...e, content: 'changed' }]) {
    assert.equal(verifyEvent(bad), false, JSON.stringify(bad));
  }
});
