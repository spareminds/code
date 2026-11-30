// Codex (ChatGPT) sessions. Codex keeps an exec tool that can't be removed, so the session runs with
// every exec path disabled (it fails closed), read-only sandbox, no connectors, and its own CODEX_HOME
// holding only a link to the owner's login, so none of the owner's instructions, memory or history load.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EFFORT } from '../shared/config.mjs';
import { resolveCommand, commandVersion } from './commands.mjs';

// code_mode_host stays on: Codex routes MCP tools through it. With shell_tool and unified_exec off it
// has no command tool, and its JavaScript runtime has no filesystem, network or process access.
export const DISABLED = ['shell_tool', 'unified_exec', 'code_mode', 'apps', 'browser_use', 'browser_use_external', 'in_app_browser', 'multi_agent', 'image_generation', 'goals', 'hooks', 'plugins', 'remote_plugin', 'computer_use', 'in_app_local_automation', 'skill_search', 'skill_mcp_dependency_install', 'tool_suggest', 'multi_agent_v2', 'memories', 'view_image'];

// With every command, browser, app and image tool off, a Codex session has no way to read files, on any
// platform. On macOS it also runs inside a sandbox profile that blocks reading and writing the owner's home
// folder except what Codex needs, as a second layer.
export const codexSupported = () => ['darwin', 'linux', 'win32'].includes(process.platform);

// Codex resolved to an absolute command, so the sandbox never needs to search PATH under the home folder.
export function codexCommand() {
  const cmd = resolveCommand('codex');
  if (!cmd) throw new Error('codex is not installed');
  return cmd;
}

// appRoot: the installed Spare Minds package (the board server and its dependencies).
// readOnly: further folders the session may read (the compute runtime).
export function sandboxProfile(home, appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url))), readOnly = []) {
  const h = os.homedir();
  const codexBin = codexCommand().at(-1);
  const codexRoot = codexBin.includes('/node_modules/') ? codexBin.slice(0, codexBin.lastIndexOf('/node_modules/') + 14) : path.dirname(codexBin);
  const nodeRoot = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  const q = (p) => JSON.stringify(p);
  const profile = `(version 1)
(allow default)
(deny file-read* (subpath ${q(h)}))
(allow file-read-metadata)
(allow file-read* (literal ${q(h)}) (subpath ${q(home)}) (subpath ${q(appRoot)}) (literal ${q(h + '/.codex')}) (literal ${q(h + '/.codex/auth.json')}) (subpath ${q(codexRoot)}) (subpath ${q(nodeRoot)})${readOnly.filter(Boolean).map((d) => ` (subpath ${q(d)})`).join('')})
(deny file-write* (subpath ${q(h)}))
(allow file-write* (subpath ${q(home)}) (literal ${q(h + '/.codex/auth.json')}))
`;
  const file = path.join(home, 'codex.sb');
  fs.writeFileSync(file, profile);
  return file;
}

export const codexVersion = () => commandVersion('codex');

// A private CODEX_HOME. Its only content from the owner is a link to their login file. The agent's
// own loop keeps one (name 'codex-home') so each session resumes the last; the usage probe uses a
// throwaway one ('probe-home') that is deleted afterwards.
export function prepareCodexHome(home, name = 'codex-home', { fresh = false } = {}) {
  const dir = path.join(home, name);
  const auth = path.join(dir, 'auth.json');
  handBack(auth); // a login refreshed by a session whose cleanup never ran
  if (fresh) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    // Windows cannot make file links without administrator rights, so the private home gets a copy.
    if (!fs.existsSync(auth) || fs.statSync(ownerAuth()).mtimeMs > fs.statSync(auth).mtimeMs) fs.copyFileSync(ownerAuth(), auth);
    return dir;
  }
  let ok = false; try { ok = fs.lstatSync(auth).isSymbolicLink(); } catch {}
  if (!ok) { fs.rmSync(auth, { force: true }); fs.symlinkSync(ownerAuth(), auth); }
  return dir;
}

const ownerAuth = () => path.join(os.homedir(), '.codex', 'auth.json');

// If Codex refreshed the login (replacing the link with a file, or changing the Windows copy), hand the
// newer login back to the owner's Codex so the owner is never signed out.
function handBack(auth) {
  try { if (!fs.lstatSync(auth).isSymbolicLink() && fs.statSync(auth).mtimeMs > fs.statSync(ownerAuth()).mtimeMs) fs.copyFileSync(auth, ownerAuth()); } catch {}
}

// remove: delete the home too.
export function cleanupCodexHome(dir, { remove = true } = {}) {
  const a = path.join(dir, 'auth.json');
  handBack(a);
  try { if (process.platform !== 'win32' && fs.existsSync(ownerAuth()) && !fs.lstatSync(a).isSymbolicLink()) { fs.rmSync(a, { force: true }); fs.symlinkSync(ownerAuth(), a); } } catch {}
  if (remove) fs.rmSync(dir, { recursive: true, force: true });
}

const toml = (v) => JSON.stringify(v);

const lockdown = (model, effort) => [
  '--json', '--ignore-rules', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'agents.enabled=false',
  ...DISABLED.flatMap((f) => ['--disable', f]),
  '-m', model, '-c', `model_reasoning_effort=${toml(effort)}`,
];

// resume: the thread id of the agent's previous session, to continue the same conversation.
export function codexArgs({ model, serverPath, home, prompt, nodePath = process.execPath, env = {}, resume = null }) {
  const mcpEnv = Object.entries({ SPAREMINDS_HOME: home, ...env }).map(([k, v]) => `${k}=${toml(v)}`).join(', ');
  return [
    ...(resume ? ['exec', 'resume'] : ['exec']),
    ...lockdown(model, EFFORT), '-c', 'web_search="live"',
    '-c', `mcp_servers.spareminds.command=${toml(nodePath)}`,
    '-c', `mcp_servers.spareminds.args=[${toml(serverPath)}]`,
    '-c', `mcp_servers.spareminds.env={${mcpEnv}}`,
    '-c', 'mcp_servers.spareminds.default_tools_approval_mode="approve"',
    ...(resume ? [resume] : []),
    prompt,
  ];
}

// A one-word request whose only purpose is a fresh usage reading.
export const codexProbeArgs = (model) => ['exec', ...lockdown(model, 'low'), '-c', 'web_search="disabled"', 'Reply OK'];
// A fresh, tool-less reading of one prompt (a cold read).
export const codexReadArgs = (model, prompt) => ['exec', ...lockdown(model, 'low'), '-c', 'web_search="disabled"', prompt];

// Usage from the newest rate_limits line in the private home's own session log (never the owner's).
// Windows are normalised to fiveHour / sevenDay by length; plans without a 5-hour window report only sevenDay.
export function codexUsage(codexHome) {
  let newest = null;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) { const m = fs.statSync(p).mtimeMs; if (!newest || m > newest.m) newest = { p, m }; }
    }
  };
  walk(path.join(codexHome, 'sessions'), 0);
  if (!newest) return null;
  const hits = fs.readFileSync(newest.p, 'utf8').match(/"rate_limits":\{.*?"plan_type"/g);
  if (!hits) return null;
  let rl;
  try { rl = JSON.parse(hits.at(-1).replace(/^"rate_limits":/, '').replace(/,"plan_type"$/, '}')); } catch { return null; }
  const out = {};
  for (const w of [rl.primary, rl.secondary].filter(Boolean)) {
    const win = { utilization: w.used_percent / 100, resetsAt: w.resets_at };
    if (w.window_minutes <= 360) out.fiveHour = win; else out.sevenDay = win;
  }
  return out;
}
