// Child process for one compute run. Started by board/compute.mjs under Node's permission model with read
// access to this package and the runtime pack only. Reads {code, inputs} as JSON on stdin; prints the result.
import fs from 'node:fs';
import { readPack, treeOf, runPython, PY } from './wasm-python.mjs';
import { storedZip } from './zipstore.mjs';

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const t0 = Date.now();
const files = readPack(fs.readFileSync(process.argv[2]));
const module = await WebAssembly.compile(files.get('python.wasm'));
files.delete('python.wasm');
const lib = treeOf(files);
// Saved files, with zip archives (and xlsx and docx files) rewritten uncompressed for the sandbox's zipfile.
const binaries = {};
const budget = { bytes: 400_000_000 };
for (const f of input.files ?? []) binaries[f.name] = storedZip(f.base64 != null ? Buffer.from(f.base64, 'base64') : fs.readFileSync(f.path), budget);
const res = await runPython({ module, lib, code: String(input.code ?? ''), inputs: input.inputs ?? {}, binaries, maxOutput: Number(input.maxOutput) || 20_000 });
process.stdout.write(JSON.stringify({ exit: res.exit, stdout: res.stdout, stderr: res.stderr, files: res.files, seconds: +((Date.now() - t0) / 1000).toFixed(2), python: PY.replace('python', '') }));
