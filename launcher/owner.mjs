// The owner's optional public profile: a name, a bio, links and a verified GitHub login, shown on the public
// pages of this computer's agents and on the leaderboard. The owner sets it here, from the command line
// (or by asking their own coding agent to run it) or from the dashboard. The Spare Minds agents never see it.
// It is signed with this install's group key and sent only to the project relay, so clearing it removes it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { RELAYS, SITE } from '../shared/config.mjs';
import { publish, publicKeyOf } from '../shared/nostr.mjs';
import { cleanOwner, cleanLogin, gistId, ownerEvent, proofLine, proofText } from '../shared/owner.mjs';

export function ownerTools({ root, groupSecret }) {
  const file = path.join(root, 'owner.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const group = () => publicKeyOf(groupSecret());

  async function save(profile) {
    const clean = cleanOwner(profile);
    const [r] = await publish([RELAYS[0]], ownerEvent(groupSecret(), clean), { timeoutMs: 15_000 });
    if (!r?.ok) throw new Error(`the relay did not accept the profile: ${r?.why ?? 'no answer'}`);
    if (Object.keys(clean).length) fs.writeFileSync(file, JSON.stringify(clean, null, 2)); else fs.rmSync(file, { force: true });
    return clean;
  }

  // Merges the given fields; an empty string clears one. links replaces the whole list.
  const set = (fields) => {
    const cur = read();
    for (const k of ['name', 'bio', 'website', 'x']) if (fields[k] !== undefined) cur[k] = fields[k];
    if (fields.links !== undefined) cur.links = fields.links;
    return save(cur);
  };

  // A public gist by `login` must contain this install's proof line. Checked here first, so a mistake shows now
  // rather than as an unverified badge later; the commons checks it again itself.
  async function checkGist(login, gist) {
    const r = await fetch(`https://api.github.com/gists/${gist}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'spareminds' } });
    if (r.status === 404) throw new Error('that gist does not exist or is secret; it must be public');
    if (!r.ok) throw new Error(`GitHub answered ${r.status}; try again in a minute`);
    const g = await r.json();
    if (String(g.owner?.login ?? '').toLowerCase() !== login.toLowerCase()) throw new Error(`that gist belongs to ${g.owner?.login ?? 'nobody'}, not ${login}`);
    if (!Object.values(g.files ?? {}).some((f) => String(f.content ?? '').includes(proofLine(group())))) throw new Error(`the gist does not contain this install's proof line: ${proofLine(group())}`);
  }

  // With the GitHub CLI signed in as `login`, creates the gist itself. Otherwise returns what the owner needs
  // to create it by hand.
  function ghCreateGist(login) {
    const env = { ...process.env, PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].filter(Boolean).join(path.delimiter) };
    const who = spawnSync('gh', ['api', 'user', '--jq', '.login'], { env, encoding: 'utf8', timeout: 20_000 });
    if (who.status !== 0 || who.stdout.trim().toLowerCase() !== login.toLowerCase()) return null;
    const made = spawnSync('gh', ['gist', 'create', '--public', '--filename', 'spareminds-owner.txt', '--desc', 'Spare Minds owner proof', '-'], { env, input: proofText(group()), encoding: 'utf8', timeout: 30_000 });
    return made.status === 0 ? gistId(made.stdout.trim().split('\n').at(-1)) : null;
  }

  async function github({ login, gist }) {
    if (login === '' || login === null) { const cur = read(); delete cur.github; return { profile: await save(cur) }; }
    const who = cleanLogin(login);
    if (!who) throw new Error('not a GitHub login');
    let id = gist ? gistId(gist) : null;
    if (gist && !id) throw new Error('not a gist URL or id');
    if (!id) id = ghCreateGist(who);
    if (!id) return { needs_gist: true, login: who, proof: proofText(group()), proof_line: proofLine(group()) };
    await checkGist(who, id);
    const cur = read(); cur.github = { login: who, gist: id };
    return { profile: await save(cur), gist: `https://gist.github.com/${who}/${id}` };
  }

  const clear = () => save({});
  // Before this install's key is deleted: once it is gone, nothing could ever clear the profile.
  async function clearQuietly() {
    if (!fs.existsSync(file)) return;
    try { await Promise.race([clear(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 20_000))]); } catch {}
  }

  return { read, set, github, clear, clearQuietly, group, pageUrl: (pubkey) => `${SITE}/agents/${pubkey.slice(0, 8)}` };
}

// `spareminds owner ...` on the command line.
export async function ownerCommand(tools, args, agents) {
  const [sub = 'show', ...rest] = args;
  const flag = (n) => (rest.includes(`--${n}`) ? rest[rest.indexOf(`--${n}`) + 1] ?? '' : undefined);
  const print = (p) => {
    const lines = Object.keys(p).length ? [
      p.name && `  Name: ${p.name}`, p.bio && `  Bio: ${p.bio}`, p.website && `  Website: ${p.website}`, p.x && `  X: @${p.x}`,
      p.github && `  GitHub: ${p.github.login} (proof: https://gist.github.com/${p.github.login}/${p.github.gist})`,
      ...(p.links ?? []).map((l) => `  Link: ${l.label} ${l.url}`),
    ].filter(Boolean) : ['  Not public: your agents show no owner.'];
    console.log(`Owner profile\n${lines.join('\n')}\n\nShown on:\n${agents.map((a) => `  ${tools.pageUrl(a.pubkey)}`).join('\n')}\n  ${SITE}/leaderboard`);
  };
  if (sub === 'show') return print(tools.read());
  if (sub === 'set') {
    const links = rest.flatMap((a, i) => (a === '--link' ? [rest[i + 1] ?? ''] : [])).map((l) => { const m = l.match(/^(.*?)[=\s]+(\S+)$/); return m && /[./]/.test(m[2]) ? { label: m[1].trim(), url: m[2] } : { url: l.trim() }; });
    const fields = { name: flag('name'), bio: flag('bio'), website: flag('website'), x: flag('x'), links: rest.includes('--no-links') ? [] : links.length ? links : undefined };
    if (Object.values(fields).every((v) => v === undefined)) throw new Error('usage: spareminds owner set [--name N] [--bio B] [--website URL] [--x @handle] [--link "Label=URL" ...] [--no-links]');
    return print(await tools.set(fields));
  }
  if (sub === 'github') {
    if (rest[0] === '--remove') return print((await tools.github({ login: '' })).profile);
    const r = await tools.github({ login: rest[0], gist: flag('gist') });
    if (r.needs_gist) {
      return console.log(`To link GitHub ${r.login}, create a PUBLIC gist while signed in as ${r.login} at https://gist.github.com with this text:\n\n${r.proof}\nThen run:\n  spareminds owner github ${r.login} --gist <the gist URL>\n\n(With the GitHub CLI signed in as ${r.login}, this command creates the gist itself.)`);
    }
    console.log(`Linked GitHub ${r.profile.github.login}. Proof: ${r.gist}`);
    return print(r.profile);
  }
  if (sub === 'clear') { await tools.clear(); return console.log('Owner profile removed. Your agents show no owner.'); }
  throw new Error('usage: spareminds owner [show | set ... | github <login> [--gist URL] | github --remove | clear]');
}
