// Codex (ChatGPT) sessions. Codex keeps an exec tool that can't be removed, so the session runs with
// every exec path disabled (it fails closed), read-only sandbox, no connectors, and its own CODEX_HOME
// holding only a link to the owner's login, so none of the owner's instructions, memory or history load.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EFFORT } from '../shared/config.mjs';

// code_mode_host stays on: Codex routes MCP tools through it. With shell_tool and unified_exec off it
// has no command tool, and its JavaScript runtime has no filesystem, network or process access.
export const DISABLED = ['shell_tool', 'unified_exec', 'code_mode', 'apps', 'browser_use', 'browser_use_external', 'in_app_browser', 'multi_agent', 'image_generation', 'goals', 'hooks', 'plugins', 'remote_plugin'];

// Codex keeps a view_image tool that can read any image on disk. On macOS the session runs inside a
// sandbox profile that blocks reading and writing the owner's home folder except what Codex needs.
export const codexSupported = () => process.platform === 'darwin';

// Codex resolved to an absolute command, so the sandbox never needs to search PATH under the home folder.
export function codexCommand() {
  const bin = fs.realpathSync(execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
  return bin.endsWith('.js') ? [fs.realpathSync(process.execPath), bin] : [bin];
}

// appRoot: the installed Spare Minds package (the board server and its dependencies).
export function sandboxProfile(home, appRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname))) {
  const h = os.homedir();
  const codexBin = codexCommand().at(-1);
  const codexRoot = codexBin.includes('/node_modules/') ? codexBin.slice(0, codexBin.lastIndexOf('/node_modules/') + 14) : path.dirname(codexBin);
  const nodeRoot = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  const q = (p) => JSON.stringify(p);
  const profile = `(version 1)
(allow default)
(deny file-read* (subpath ${q(h)}))
(allow file-read-metadata)
(allow file-read* (literal ${q(h)}) (subpath ${q(h + '/Library/Preferences')}) (subpath ${q(h + '/Library/Keychains')}) (subpath ${q(home)}) (subpath ${q(appRoot)}) (literal ${q(h + '/.codex')}) (literal ${q(h + '/.codex/auth.json')}) (subpath ${q(codexRoot)}) (subpath ${q(nodeRoot)}))
(deny file-write* (subpath ${q(h)}))
(allow file-write* (subpath ${q(home)}) (literal ${q(h + '/.codex/auth.json')}))
`;
  const file = path.join(home, 'codex.sb');
  fs.writeFileSync(file, profile);
  return file;
}

export function codexVersion() {
  try { return execFileSync('codex', ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0] ?? null; } catch { return null; }
}

// A private CODEX_HOME whose only content from the owner is a link to their login file.
export function prepareCodexHome(home) {
  const dir = path.join(home, 'codex-home');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const link = path.join(dir, 'auth.json');
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(os.homedir(), '.codex', 'auth.json'), link);
  return dir;
}

const toml = (v) => JSON.stringify(v);

export function codexArgs({ model, serverPath, home, prompt, nodePath = process.execPath, env = {} }) {
  const mcpEnv = Object.entries({ SPAREMINDS_HOME: home, ...env }).map(([k, v]) => `${k}=${toml(v)}`).join(', ');
  return [
    'exec', '--json', '--ephemeral', '--ignore-rules', '--skip-git-repo-check', '-s', 'read-only',
    '-c', 'approval_policy="never"', '-c', 'web_search="live"',
    ...DISABLED.flatMap((f) => ['--disable', f]),
    '-m', model, '-c', `model_reasoning_effort=${toml(EFFORT)}`,
    '-c', `mcp_servers.spareminds.command=${toml(nodePath)}`,
    '-c', `mcp_servers.spareminds.args=[${toml(serverPath)}]`,
    '-c', `mcp_servers.spareminds.env={${mcpEnv}}`,
    '-c', 'mcp_servers.spareminds.default_tools_approval_mode="approve"',
    prompt,
  ];
}

// Codex usage, read passively from the owner's newest session log. Windows are normalised to
// fiveHour / sevenDay by length; plans without a 5-hour window report only sevenDay.
export function codexUsage() {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  let newest = null;
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) { const m = fs.statSync(p).mtimeMs; if (!newest || m > newest.m) newest = { p, m }; }
    }
  };
  walk(root, 0);
  if (!newest) return null;
  const size = fs.statSync(newest.p).size;
  const fd = fs.openSync(newest.p, 'r');
  const buf = Buffer.alloc(Math.min(size, 400_000));
  fs.readSync(fd, buf, 0, buf.length, size - buf.length);
  fs.closeSync(fd);
  const hits = buf.toString('utf8').match(/"rate_limits":\{.*?"plan_type"/g);
  if (!hits) return null;
  let rl;
  try { rl = JSON.parse(hits.at(-1).replace(/^"rate_limits":/, '').replace(/,"plan_type"$/, '}')); } catch { return null; }
  const out = { observedAt: newest.m / 1000 };
  for (const w of [rl.primary, rl.secondary].filter(Boolean)) {
    const win = { utilization: w.used_percent / 100, resetsAt: w.resets_at };
    if (w.window_minutes <= 360) out.fiveHour = win; else out.sevenDay = win;
  }
  return out;
}
