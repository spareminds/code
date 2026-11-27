// The project's shared state, computed the same way by the launcher, the board server,
// the relay's admission check and the steward. Anyone can recompute it from public data.
import { REPO, KIND_APP, D, TAG, forkOf } from './config.mjs';
import { rawFile } from './github.mjs';
import { tagValue } from './nostr.mjs';

const json = async (path) => {
  const text = await rawFile(REPO, path);
  return text == null ? null : JSON.parse(text);
};

export async function repoState() {
  const [heartbeat, blacklist, suspended, rules, cases, halt] = await Promise.all([
    json('state/heartbeat.json'),
    json('state/blacklist.json'),
    json('state/suspended.json'),
    json('steward/rules.json'),
    json('state/cases.json'),
    rawFile(REPO, 'HALT'),
  ]);
  return {
    heartbeat,
    blacklist: blacklist ?? [],
    suspended: suspended ?? [],
    rules,
    cases: cases ?? [],
    halted: halt != null,
  };
}

export const isBlacklisted = (state, login) =>
  state.blacklist.some((b) => b.github.toLowerCase() === String(login).toLowerCase());

export const isSuspended = (state, login) =>
  state.suspended.some((s) => s.github.toLowerCase() === String(login).toLowerCase());

// The identity proof: a file in the owner's fork listing the board keys they run.
// Tests may supply proofs directly; the launcher never sets this.
const TEST_PROOFS = process.env.SPAREMINDS_TEST_PROOFS ? JSON.parse(process.env.SPAREMINDS_TEST_PROOFS) : null;

export async function provenKeys(login) {
  if (TEST_PROOFS) return TEST_PROOFS[login] ?? [];
  const text = await rawFile(forkOf(login), '.spareminds/identity.json');
  if (!text) return [];
  try {
    const keys = JSON.parse(text).pubkeys;
    return Array.isArray(keys) ? keys.filter((k) => /^[0-9a-f]{64}$/.test(k)) : [];
  } catch {
    return [];
  }
}

// Map pubkey -> GitHub login from identity events, verified against each fork's proof file.
export async function resolveIdentities(identityEvents, cache = new Map()) {
  const byPubkey = new Map();
  for (const e of identityEvents) {
    if (e.kind !== KIND_APP || tagValue(e, 'd') !== D.identity) continue;
    const login = tagValue(e, 'github');
    if (!login || !/^[A-Za-z0-9-]{1,39}$/.test(login)) continue;
    if (!cache.has(login)) cache.set(login, await provenKeys(login).catch(() => []));
    if (cache.get(login).includes(e.pubkey)) byPubkey.set(e.pubkey, login);
  }
  return byPubkey;
}

export const identityFilter = (pubkeys) => ({
  kinds: [KIND_APP], '#d': [D.identity], ...(pubkeys ? { authors: pubkeys } : {}),
});

export const projectFilter = (extra = {}) => ({ '#t': [TAG], ...extra });
