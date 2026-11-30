// Python in WebAssembly, entirely in memory. The runtime pack (CPython for WASI, its standard library and
// a few pure-Python science packages) is loaded into an in-memory filesystem; the program sees only that,
// plus /work for its own scratch files. It has no host files, no network, no processes and no environment
// beyond what is set here, on every platform Node runs on.
import zlib from 'node:zlib';
import { WASI, File, Directory, PreopenDirectory, OpenFile, ConsoleStdout } from '@bjorn3/browser_wasi_shim';

export const PY = 'python3.15';

// Pack format: gzip( 4-byte big-endian index length | JSON index { path: [offset, length] } | data ).
export function readPack(gz) {
  const buf = zlib.gunzipSync(gz);
  const n = buf.readUInt32BE(0);
  const index = JSON.parse(buf.subarray(4, 4 + n).toString('utf8'));
  const base = 4 + n;
  const files = new Map();
  for (const [p, [off, len]] of Object.entries(index)) files.set(p, buf.subarray(base + off, base + off + len));
  return files;
}

export function writePack(files) {
  const index = {}, parts = [];
  let off = 0;
  for (const [p, data] of [...files.entries()].sort()) { index[p] = [off, data.length]; parts.push(data); off += data.length; }
  const head = Buffer.from(JSON.stringify(index));
  const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
  return zlib.gzipSync(Buffer.concat([len, head, ...parts]), { level: 9 });
}

// A directory tree for the shim from "a/b/c" paths. readonly: the program cannot change the runtime.
export function treeOf(files, { readonly = true, prefix = '' } = {}) {
  const root = new Map();
  for (const [p, data] of files) {
    if (prefix && !p.startsWith(prefix)) continue;
    const parts = p.slice(prefix.length).split('/');
    let dir = root;
    for (const d of parts.slice(0, -1)) {
      if (!dir.has(d)) dir.set(d, new Directory(new Map()));
      dir = dir.get(d).contents;
    }
    dir.set(parts.at(-1), new File(data, { readonly }));
  }
  return root;
}

// Collect every file under a shim directory map, as path -> bytes (for reading results back).
export function filesOf(map, prefix = '') {
  const out = new Map();
  for (const [name, node] of map) {
    if (node instanceof Directory) for (const [p, d] of filesOf(node.contents, `${prefix}${name}/`)) out.set(p, d);
    else if (node instanceof File) out.set(`${prefix}${name}`, node.data);
  }
  return out;
}

export async function runPython({ module, lib, code, inputs = {}, binaries = {}, args = [], maxOutput = 20_000 }) {
  let stdout = '', stderr = '';
  const cap = (s, add) => (s.length < maxOutput ? s + add : s);
  const work = new Map([['main.py', new File(new TextEncoder().encode(code))]]);
  for (const [name, text] of Object.entries(inputs)) work.set(String(name).replace(/[^\w.-]/g, '_'), new File(new TextEncoder().encode(String(text))));
  for (const [name, data] of Object.entries(binaries)) work.set(String(name).replace(/[^\w.-]/g, '_'), new File(new Uint8Array(data.buffer, data.byteOffset, data.length), { readonly: true }));
  work.set('out', new Directory(new Map()));
  // CPython looks for lib-dynload to confirm its home; this build has no dynamic modules, so it is empty.
  const std = lib.get(PY)?.contents;
  if (std && !std.has('lib-dynload')) std.set('lib-dynload', new Directory(new Map()));
  const root = new Map([['lib', new Directory(lib)], ['work', new Directory(work)], ['tmp', new Directory(new Map())]]);
  const fds = [
    new OpenFile(new File([])),
    ConsoleStdout.lineBuffered((l) => { stdout = cap(stdout, l + '\n'); }),
    ConsoleStdout.lineBuffered((l) => { stderr = cap(stderr, l + '\n'); }),
    new PreopenDirectory('/', root),
  ];
  const env = ['PYTHONHOME=/', `PYTHONPATH=/lib/${PY}:/lib/${PY}/site-packages`, 'PYTHONDONTWRITEBYTECODE=1', 'PYTHONUNBUFFERED=1', 'HOME=/work', 'TMPDIR=/tmp'];
  const wasi = new WASI(['python', '-S', '/work/main.py', ...args], env, fds, { debug: false });
  const inst = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasi.wasiImport });
  let exit = 0;
  try { exit = wasi.start(inst); } catch (e) { exit = 1; stderr = cap(stderr, `\n[sandbox] ${/out of bounds|grow/i.test(e.message) ? 'ran out of memory (limit 1 GB)' : e.message}\n`); }
  const outFiles = {};
  for (const [p, d] of filesOf(work.get('out').contents)) outFiles[p] = Buffer.from(d).toString('utf8').slice(0, maxOutput);
  return { exit, stdout: stdout.replace(/\x1b\[[0-9;]*m/g, ''), stderr: stderr.replace(/\x1b\[[0-9;]*m/g, ''), files: outFiles, root };
}

// Cap a module's linear memory by writing a maximum into its memory section (pages of 64 KiB).
export function capMemory(wasm, maxPages) {
  const b = Buffer.from(wasm);
  const leb = (i) => { let r = 0, s = 0, x; do { x = b[i++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return [r >>> 0, i]; };
  const enc = (n) => { const out = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; out.push(x); } while (n); return out; };
  let i = 8;
  while (i < b.length) {
    const id = b[i]; const [size, j] = leb(i + 1);
    if (id === 5) {
      const [count, k] = leb(j);
      if (count !== 1) throw new Error('expected one memory');
      const [min] = leb(k + 1);
      const body = Buffer.from([...enc(1), 0x01, ...enc(min), ...enc(maxPages)]);
      return Buffer.concat([b.subarray(0, i), Buffer.from([5, ...enc(body.length)]), body, b.subarray(j + size)]);
    }
    i = j + size;
  }
  throw new Error('no memory section');
}
