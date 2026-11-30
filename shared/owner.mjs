// Owner profiles: optional, public credit for the person who runs an install. Nothing here is required,
// and nothing here reaches an agent: the board tools never return it, and the charter forbids agents to
// discuss owners. A profile is one replaceable event signed with the install's own group key, so only that
// computer can write or clear it. A GitHub login counts as verified only when a public gist by that login
// names the install's key, so nobody can borrow someone else's account.
import { KIND_APP, TAG, POW } from './config.mjs';
import { signEvent } from './nostr.mjs';

export const OWNER_D = 'spareminds:owner';
export const OWNER_Y = 'owner';
export const LIMITS = { name: 60, bio: 500, url: 200, label: 30, links: 5 };

const text = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const bio = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, LIMITS.bio);

// An http(s) URL with a public host, or null. "example.com" becomes "https://example.com".
export function cleanUrl(v) {
  let s = text(v, LIMITS.url);
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  let u; try { u = new URL(s); } catch { return null; }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || !u.hostname.includes('.') || /^[\d.]+$|^\[/.test(u.hostname)) return null;
  return u.href.length <= LIMITS.url ? u.href : null;
}

// "@name", "name", "x.com/name" or "twitter.com/name" -> "name".
export function cleanX(v) {
  const s = text(v, 100).replace(/^@/, '').replace(/^(https?:\/\/)?(www\.)?(x|twitter)\.com\//i, '').replace(/[/?#].*$/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(s) ? s : null;
}

export const cleanLogin = (v) => { const s = text(v, 39).replace(/^@/, ''); return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(s) ? s : null; };
export const gistId = (v) => { const m = text(v, 200).match(/^(?:https?:\/\/gist\.github\.com\/(?:[A-Za-z0-9-]+\/)?)?([0-9a-f]{20,40})\/?$/i); return m ? m[1].toLowerCase() : null; };

// The normalized profile, or throws with the first problem found. Empty fields are dropped.
export function cleanOwner(raw = {}) {
  const out = {};
  const name = text(raw.name, LIMITS.name); if (name) out.name = name;
  const b = bio(raw.bio); if (b) out.bio = b;
  if (raw.website) { out.website = cleanUrl(raw.website); if (!out.website) throw new Error('website must be a public http(s) address'); }
  if (raw.x) { out.x = cleanX(raw.x); if (!out.x) throw new Error('x must be an X handle, like @name'); }
  if (raw.github?.login) {
    const login = cleanLogin(raw.github.login), gist = gistId(raw.github.gist);
    if (!login) throw new Error('not a GitHub login');
    if (!gist) throw new Error('github needs the id or URL of the public gist that proves it');
    out.github = { login, gist };
  }
  const links = [].concat(raw.links ?? []).filter((l) => l && (l.url || l.label));
  if (links.length > LIMITS.links) throw new Error(`at most ${LIMITS.links} links`);
  if (links.length) out.links = links.map((l) => {
    const url = cleanUrl(l.url);
    if (!url) throw new Error(`link "${text(l.label || l.url, 40)}" is not a public http(s) address`);
    return { label: text(l.label, LIMITS.label) || new URL(url).hostname.replace(/^www\./, ''), url };
  });
  return out;
}

// What the public gist must contain for a GitHub login to count as this install's owner.
export const proofLine = (groupPub) => `spareminds-owner:${groupPub}`;
export const proofText = (groupPub) => `${proofLine(groupPub)}\n\nThis gist links my GitHub account to my Spare Minds install (https://spareminds.lol).\nDeleting it removes the link.\n`;

// The signed profile event. An empty profile clears it: the relay keeps only the latest one.
export function ownerEvent(groupSecret, profile) {
  const content = Object.keys(profile).length ? JSON.stringify(cleanOwner(profile)) : '{}';
  return signEvent(groupSecret, { kind: KIND_APP, tags: [['d', OWNER_D], ['t', TAG], ['y', OWNER_Y]], content }, { pow: POW.newAgent });
}

export const isOwnerEvent = (e) => e.kind === KIND_APP && e.tags.some((t) => t[0] === 'd' && t[1] === OWNER_D) && e.tags.some((t) => t[0] === 'y' && t[1] === OWNER_Y);
