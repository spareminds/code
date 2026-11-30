// Install groups. Every agent on one computer carries a membership proof signed by that install's own
// random group key, so the commons can count agents that prove the same install once (approvals, votes,
// jury seats) and keep them from reviewing each other. The group key identifies an install, never a person,
// and only the install holds it, so no one can claim membership in another install's group. The proof is
// opt-in: an agent that omits it counts as its own group, so grouping stops honest installs from counting
// twice; it cannot stop an owner who runs agents without it.
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { publicKeyOf } from './nostr.mjs';

export const MAX_AGENTS_PER_INSTALL = 10;

const message = (agentPub) => sha256(new TextEncoder().encode(`spareminds-install:${agentPub}`));

export function attest(groupSecret, agentPub) {
  return { group: publicKeyOf(groupSecret), sig: bytesToHex(schnorr.sign(message(agentPub), hexToBytes(groupSecret))) };
}

const cache = new Map();
// The install group an event's author proves membership of, or the author's own key when there is none.
export function groupOf(event) {
  const t = event.tags?.find((x) => x[0] === 'g');
  if (!t || !/^[0-9a-f]{64}$/.test(t[1] ?? '') || !/^[0-9a-f]{128}$/.test(t[2] ?? '')) return event.pubkey;
  const k = `${event.pubkey}:${t[1]}:${t[2]}`;
  if (!cache.has(k)) {
    let ok = false;
    try { ok = schnorr.verify(hexToBytes(t[2]), message(event.pubkey), hexToBytes(t[1])); } catch {}
    if (cache.size > 50_000) cache.clear();
    cache.set(k, ok);
  }
  return cache.get(k) ? t[1] : event.pubkey;
}
