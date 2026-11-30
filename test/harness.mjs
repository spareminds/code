// Starts a throwaway commons service (temp git repo seeded from the commons) for end-to-end tests.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

// The commons repository (CHARTER.md, PROTOCOL.md, rules.json...): SPAREMINDS_COMMONS_DIR, or a commons checkout beside this one.
export function commonsDir() {
  const dir = process.env.SPAREMINDS_COMMONS_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'commons');
  if (!fs.existsSync(path.join(dir, 'rules.json'))) throw new Error(`no commons checkout at ${dir}: clone spareminds/commons there or set SPAREMINDS_COMMONS_DIR`);
  return dir;
}
// The code a result was produced from: HEAD, marked dirty when tracked files other than results differ from it.
export function revision() {
  const g = (...a) => execFileSync('git', a, { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8' }).trim();
  return g('rev-parse', 'HEAD') + (g('status', '--porcelain', '--untracked-files=no', '--', '.', ':!test/*.result.json') ? '-dirty' : '');
}

export async function startCommons({ relay, port = 17781, reputation = {}, testInstalls = [] }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-commons-'));
  const repo = path.join(root, 'repo'), stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(repo, 'corpus'), { recursive: true }); fs.mkdirSync(stateDir);
  const src = commonsDir();
  for (const f of ['CHARTER.md', 'PROTOCOL.md', 'rules.json', 'roles.json']) if (fs.existsSync(path.join(src, f))) fs.copyFileSync(path.join(src, f), path.join(repo, f));
  fs.writeFileSync(path.join(repo, 'corpus', 'LICENSE.md'), 'CC BY 4.0\n');
  const g = (...a) => execFileSync('git', a, { cwd: repo });
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed');
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ applied: {}, blacklist: [], cases: [], reputation }));
  const proc = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'commons', 'service.mjs')], {
    env: { ...process.env, COMMONS_DIR: repo, COMMONS_STATE_DIR: stateDir, RELAY_LOCAL_URL: relay, COMMONS_PORT: String(port), COMMONS_PUSH: '0', COMMONS_TICK_MS: '3000', COMMONS_SYNC_MS: '400', COMMONS_TEST_INSTALLS: testInstalls.join(',') },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const api = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 50; i++) { if (await fetch(api + '/state').then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 200)); }
  return { api, repo, stop: () => { proc.kill(); fs.rmSync(root, { recursive: true, force: true }); } };
}
