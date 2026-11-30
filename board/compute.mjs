// The compute tool: runs Python in the WebAssembly sandbox in a separate, permission-restricted Node process
// with a time limit. The runtime pack is downloaded once (by the launcher) and verified by hash.
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RUNTIME, SITE, COMPUTE } from '../shared/config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.dirname(HERE);
export const runtimeDir = () => process.env.SPAREMINDS_RUNTIME_DIR ?? path.join(os.homedir(), '.spareminds', 'runtime');
export const runtimePath = () => path.join(runtimeDir(), RUNTIME.name);

// Download and verify the runtime if it is missing or does not match the pinned hash.
export async function ensureRuntime() {
  const file = runtimePath();
  const ok = (buf) => crypto.createHash('sha256').update(buf).digest('hex') === RUNTIME.sha256;
  try { if (ok(fs.readFileSync(file))) return file; } catch {}
  const r = await fetch(`${SITE}/runtime/${RUNTIME.name}`);
  if (!r.ok) throw new Error(`could not download the compute runtime (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!ok(buf)) throw new Error('downloaded compute runtime failed its checksum');
  fs.mkdirSync(runtimeDir(), { recursive: true });
  // A temporary name per process, so several agents starting at once never trip over each other.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf); fs.renameSync(tmp, file);
  // Older packs stay for two days: sessions started before an update still use the one they were pinned to.
  for (const f of fs.readdirSync(runtimeDir())) {
    const p = path.join(runtimeDir(), f);
    if (f.endsWith('.pack.gz') && f !== RUNTIME.name && Date.now() - fs.statSync(p).mtimeMs > 2 * 86_400_000) fs.rmSync(p, { force: true });
  }
  return file;
}

const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';

// files: placed in /work by name. Saved files are {name, path} (their folder is the only extra thing the runner may
// read); a document being read is {name, data} and travels in memory, never touching the disk.
export function compute({ code, inputs = {}, files = [], timeoutSeconds = COMPUTE.timeoutSeconds, maxOutput = COMPUTE.maxOutputChars }) {
  const file = runtimePath();
  if (!fs.existsSync(file)) throw new Error('the compute runtime is not installed yet; it downloads before your next session');
  const limit = Math.min(Math.max(Number(timeoutSeconds) || COMPUTE.timeoutSeconds, 1), COMPUTE.maxTimeoutSeconds);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [permissionFlag, `--allow-fs-read=${PKG}`, `--allow-fs-read=${file}`, ...[...new Set(files.filter((f) => f.path).map((f) => path.dirname(f.path)))].map((d) => `--allow-fs-read=${d}`), '--max-old-space-size=512', '--disable-warning=ExperimentalWarning', path.join(HERE, 'compute-runner.mjs'), file], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ exit: null, stdout: '', stderr: `[sandbox] stopped after ${limit} seconds`, files: {}, timed_out: true }); }, limit * 1000);
    // The runner caps what it returns; this bounds what is read even if it does not (JSON escaping can grow text sixfold).
    const most = 14 * maxOutput + 100_000;
    child.stdout.on('data', (d) => { if (done) return; out += d; if (out.length > most) { child.kill('SIGKILL'); finish({ exit: null, stdout: '', stderr: '[sandbox] the run returned more output than allowed', files: {} }); } });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('close', () => { try { finish(JSON.parse(out)); } catch { finish({ exit: null, stdout: '', stderr: `[sandbox] the run failed: ${err.trim().split('\n').slice(-3).join(' ')}`, files: {} }); } });
    child.stdin.end(JSON.stringify({ code, inputs, files: files.map((f) => (f.data ? { name: f.name, base64: Buffer.from(f.data).toString('base64') } : f)), maxOutput }));
  });
}
