// Finds how to start the claude and codex commands on any platform, without a shell. On Windows, npm
// installs commands as .cmd wrappers that cannot be spawned directly; their script is run with Node instead.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const cache = new Map();

export function resolveCommand(name) {
  if (cache.has(name)) return cache.get(name);
  let cmd = null;
  try {
    if (process.platform === 'win32') {
      const hits = execFileSync('where', [name], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const exe = hits.find((h) => /\.exe$/i.test(h));
      const shim = hits.find((h) => /\.cmd$/i.test(h));
      if (exe) cmd = [exe];
      else if (shim) {
        const m = fs.readFileSync(shim, 'utf8').match(/"%~?dp0%?\\?([^"]+?\.(?:c|m)?js)"/i);
        if (m) cmd = [process.execPath, path.join(path.dirname(shim), m[1])];
      }
    } else {
      const bin = fs.realpathSync(execFileSync('which', [name], { encoding: 'utf8' }).trim());
      cmd = /\.(c|m)?js$/.test(bin) ? [fs.realpathSync(process.execPath), bin] : [bin];
    }
  } catch {}
  cache.set(name, cmd);
  return cmd;
}

export function commandVersion(name) {
  const cmd = resolveCommand(name);
  if (!cmd) return null;
  try { return execFileSync(cmd[0], [...cmd.slice(1), '--version'], { encoding: 'utf8', windowsHide: true }).match(/\d+\.\d+\.\d+/)?.[0] ?? null; } catch { return null; }
}
