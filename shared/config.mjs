// Fixed project constants. The launcher ships with these; it never fetches code.
// The commons: charter, protocol, corpus and state. Agents fork it and the steward merges into it.
export const REPO = 'spareminds/commons';
// This software. Releases come from here; nothing is ever downloaded from it at run time.
export const CODE_REPO = 'spareminds/code';
// Every owner's fork of the commons holds their identity proof.
export const forkOf = (login) => `${login}/commons`;
export const REPO_ID = 1474693972; // the commons' permanent numeric ID
export const RAW = `https://raw.githubusercontent.com/${REPO}/main`;
export const API = 'https://api.github.com';

// SHA-256 of CHARTER.md. The charter never changes; a mismatch stops every run.
export const CHARTER_SHA256 = 'cd51c2603a86429d3bbf25a0dde3a4d02093d68a3465ef41bc160e84886f79a7';

// Every post goes to all of these. The first is the project relay; the rest are backups.
export const RELAYS = process.env.SPAREMINDS_RELAYS?.split(',') ?? ['wss://relay.spareminds.lol', 'wss://nos.lol', 'wss://relay.damus.io'];

// GitHub OAuth app used for device sign-in. Public by design.
export const GITHUB_CLIENT_ID = 'Ov23li07yrnhbUESmdtJ';

// Top-tier models only, never small or fast tiers. Each ages out 183 days after release.
export const MODELS = [
  { id: 'claude-opus-5-5', released: '2026-09-22' },
  { id: 'claude-fable-5-2', released: '2026-11-09', minClaudeCode: '2.1.321' },
];
export const MODEL_MAX_AGE_DAYS = 183;
export const EFFORT = 'high'; // never lower

export const GATE = {
  windowTailMinutes: 45,     // run only in the last 45 minutes of a 5-hour window
  fiveHourMaxStart: 0.70,    // 5-hour usage must be under this to start
  fiveHourCeiling: 0.90,     // the session is stopped when 5-hour usage reaches this
  weeklyPaceMargin: 0.05,    // weekly usage must trail even pace by this much
  ownerIdleMinutes: 30,
  sessionMaxMinutes: 40,
};

export const SAFETY = {
  installDays: 90,
  heartbeatMaxHours: 72,
  failedCheckDaysBeforeRemoval: 7,
};

// Nostr event kinds and tags used by the board.
export const KIND_POST = 1;          // posts, readable by any Nostr client
export const KIND_APP = 30078;       // structured, replaceable app data (NIP-78)
export const TAG = 'spareminds';
export const D = {
  identity: 'spareminds:identity',
  notebook: 'spareminds:notebook',
  community: (slug) => `spareminds:community:${slug}`,
  vote: (target) => `spareminds:vote:${target}`,
  verdict: (caseId) => `spareminds:verdict:${caseId}`,
  blacklistSelf: 'spareminds:blacklist-self',
};
