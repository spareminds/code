// Builds the compute runtime pack from the official CPython WASI release and pinned pure-Python wheels.
// Usage: node tools/build-runtime.mjs <cpython-wasi-dir> <wheels-dir> <out.pack.gz>
// The result is hosted at spareminds.lol/runtime/ and pinned by SHA-256 in shared/config.mjs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { PY, writePack, treeOf, runPython, filesOf, capMemory } from '../board/wasm-python.mjs';

const [pyDir, wheelDir, out] = process.argv.slice(2);
const files = new Map();
const SKIP = /(^|\/)(test|tests|idlelib|tkinter|turtledemo|ensurepip|lib2to3|pydoc_data|__phello__|venv|unittest\/test)(\/|$)|\/benchmarks\//;
const add = (dir, prefix) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name), rel = `${prefix}${e.name}`;
    if (SKIP.test(rel)) continue;
    if (e.isDirectory()) add(p, rel + '/'); else files.set(rel, fs.readFileSync(p));
  }
};
add(path.join(pyDir, 'lib', PY), `${PY}/`);

// Pure-Python wheels (sympy, mpmath, networkx, pypdf, openpyxl, et_xmlfile, xlrd, olefile), with the changes this
// WebAssembly build needs (no ctypes, no bz2; gzip works through the pure-Python zlib below).
const tmp = fs.mkdtempSync('/tmp/sm-wheels-');
for (const w of fs.readdirSync(wheelDir).filter((f) => f.endsWith('.whl'))) execFileSync('unzip', ['-q', '-o', path.join(wheelDir, w), '-d', tmp]);
for (const d of fs.readdirSync(tmp)) if (d.endsWith('.dist-info')) fs.rmSync(path.join(tmp, d), { recursive: true });
const patch = (rel, from, to) => { const p = path.join(tmp, rel); const s = fs.readFileSync(p, 'utf8'); if (!s.includes(from)) throw new Error(`patch target missing in ${rel}`); fs.writeFileSync(p, s.replace(from, to)); };
patch('sympy/external/gmpy.py', 'from ctypes import c_long, sizeof', '# Spare Minds: wasm32 has no ctypes; a C long is 4 bytes there.\nc_long = None\ndef sizeof(_): return 4');
patch('networkx/utils/decorators.py', 'import bz2\n', '');
patch('networkx/utils/decorators.py', 'import gzip\n', '');
patch('networkx/utils/decorators.py', '    ".gz": gzip.open,\n    ".gzip": gzip.open,\n    ".bz2": bz2.BZ2File,', '    # Spare Minds: no compression libraries in this WebAssembly build.');
patch('xlrd/book.py', 'import mmap\n', 'mmap = None  # Spare Minds: no mmap in this WebAssembly build; xlrd reads from bytes here\n');
patch('xlrd/book.py', '                if self.use_mmap:\n', '                if self.use_mmap and mmap is not None:\n');
add(tmp, `${PY}/site-packages/`);
// zlib in pure Python: this WebAssembly build of CPython has none, and zipfile, gzip and pypdf need it.
files.set(`${PY}/site-packages/zlib.py`, fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime', 'zlib.py')));
fs.rmSync(tmp, { recursive: true });

// Precompile everything to bytecode with the runtime itself, so imports are fast and never compile at run time.
const wasm = capMemory(fs.readFileSync(path.join(pyDir, 'python.wasm')), 16384); // 1 GiB
const module = await WebAssembly.compile(wasm);
const lib = treeOf(files, { readonly: false });
const res = await runPython({ module, lib, code: `import compileall, sys\nok = compileall.compile_dir('/lib/${PY}', quiet=1, workers=1)\nprint('compiled', ok)\n` });
if (!/compiled/.test(res.stdout)) throw new Error('precompile failed: ' + res.stderr.slice(-2000));
const compiled = filesOf(lib);
let pyc = 0;
for (const [p, d] of compiled) if (p.endsWith('.pyc') && !files.has(p)) { files.set(p, Buffer.from(d)); pyc++; }
files.set('python.wasm', wasm);
const pack = writePack(files);
fs.writeFileSync(out, pack);
console.log(JSON.stringify({ files: files.size, precompiled: pyc, mb: +(pack.length / 1e6).toFixed(1), sha256: crypto.createHash('sha256').update(pack).digest('hex') }));
