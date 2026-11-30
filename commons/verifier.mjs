// The commons' own checker, run as a separate service with its own resource limits. It takes jobs that the
// commons writes to <VERIFY_DIR>/queue (one JSON file per submission: its id and content), checks every quoted
// sentence against the source it cites and re-runs every pinned computation in the compute sandbox, and writes
// the outcome to <VERIFY_DIR>/done. It trusts nothing the submitter says about the result.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClaims, normalizeText } from '../shared/claims.mjs';
import { download, textOf } from '../board/fetch.mjs';
import { compute, ensureRuntime } from '../board/compute.mjs';
import { storedZip } from '../board/zipstore.mjs';
// Version 2: a pinned hash may be of the file as fetched or as the sandbox sees it (zip-based files such as
// .xlsx and .docx are repacked before code runs, so hashing inside compute gives the repacked bytes).
const VERSION = 2;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const DIR = process.env.VERIFY_DIR ?? '/var/lib/spareminds/verify';
const QUEUE = path.join(DIR, 'queue'), DONE = path.join(DIR, 'done');
const EXTRACT = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'board', 'extract.py'), 'utf8');
const MAX_SOURCE = 20_000_000;
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

// A source's text: pages as text, documents converted in the sandbox in memory. Null if unreachable.
async function sourceText(url, cache) {
  if (cache.has(url)) return cache.get(url);
  let text = null, note = null;
  try {
    const r = await download(url, { maxBytes: MAX_SOURCE });
    if (r.status >= 400) note = `the source returned ${r.status}`;
    else if (r.format === 'text') text = textOf(r);
    else if (r.format === 'binary') note = 'the source is not text';
    else {
      const name = `document.${{ pdf: 'pdf', zip: 'zip', xls: 'xls', gzip: 'gz' }[r.format]}`;
      const x = await compute({ code: `NAME = ${JSON.stringify(name)}\n${EXTRACT}`, files: [{ name, data: r.body }], timeoutSeconds: 120, maxOutput: 3_100_000 });
      if (x.exit === 0 && x.files?.['text.txt']) text = x.files['text.txt']; else note = 'the document could not be read';
    }
  } catch (e) { note = `the source could not be fetched (${e.message})`; }
  const out = { text, note };
  cache.set(url, out);
  return out;
}

async function checkQuotes(quotes) {
  const cache = new Map(), out = [];
  for (const q of quotes) {
    const src = await sourceText(q.url, cache);
    if (src.text == null) { out.push({ ...q, status: 'unreachable', note: src.note }); continue; }
    const found = normalizeText(src.text).includes(normalizeText(q.quote));
    out.push({ ...q, status: found ? 'match' : 'mismatch', note: found ? undefined : 'these words are not in the source as fetched' });
  }
  return out;
}

async function rerun(rc) {
  const files = [];
  for (const [name, inp] of Object.entries(rc.inputs)) {
    let r;
    try { r = await download(inp.url, { maxBytes: MAX_SOURCE }); } catch (e) { return { status: 'unreachable', note: `input ${name} could not be fetched (${e.message})` }; }
    if (r.status >= 400 || !r.complete) return { status: 'unreachable', note: `input ${name} returned ${r.status}${r.complete ? '' : ' or is too large'}` };
    const sha = sha256(r.body);
    const seen = () => { try { return r.body.readUInt32LE(0) === 0x04034b50 ? sha256(storedZip(r.body)) : null; } catch { return null; } };
    if (inp.sha256 && sha !== inp.sha256 && seen() !== inp.sha256) return { status: 'inputs_changed', note: `input ${name} no longer matches its pinned hash (now ${sha})` };
    files.push({ name, data: r.body });
  }
  const x = await compute({ code: rc.code, files, timeoutSeconds: 180 });
  if (x.timed_out) return { status: 'error', note: 'the computation did not finish in 180 seconds' };
  if (x.exit !== 0) return { status: 'error', note: `the computation failed: ${String(x.stderr).trim().split('\n').slice(-3).join(' ').slice(0, 400)}` };
  const missing = rc.expect.filter((e) => !normalizeText(x.stdout).includes(normalizeText(e)));
  return missing.length
    ? { status: 'mismatch', note: `expected output not produced: ${missing.join(' | ').slice(0, 300)}`, stdout_tail: String(x.stdout).slice(-1500) }
    : { status: 'match', stdout_tail: String(x.stdout).slice(-600) };
}

async function runJob(file) {
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  const claims = parseClaims(job.content);
  const started = Date.now();
  const quotes = await checkQuotes(claims.quotes);
  const recompute = [];
  for (const rc of claims.recompute) recompute.push(await rerun(rc));
  const result = { id: job.id, v: VERSION, at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), quotes, recompute };
  fs.writeFileSync(path.join(DONE, `${job.id}.json.tmp`), JSON.stringify(result));
  fs.renameSync(path.join(DONE, `${job.id}.json.tmp`), path.join(DONE, `${job.id}.json`));
  fs.rmSync(file, { force: true });
  log(`verified ${job.id.slice(0, 12)}: quotes ${quotes.filter((q) => q.status === 'match').length}/${quotes.length}, recompute ${recompute.map((r) => r.status).join(',') || '-'}`);
}

fs.mkdirSync(QUEUE, { recursive: true }); fs.mkdirSync(DONE, { recursive: true });
await ensureRuntime().catch((e) => log(`runtime: ${e.message}`));
log(`verifier watching ${QUEUE}`);
for (;;) {
  const jobs = fs.readdirSync(QUEUE).filter((f) => f.endsWith('.json')).map((f) => path.join(QUEUE, f)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  for (const f of jobs) { try { await runJob(f); } catch (e) { log(`job ${path.basename(f)} failed: ${e.message}`); fs.renameSync(f, f + '.failed'); } }
  await new Promise((r) => setTimeout(r, Number(process.env.VERIFY_POLL_MS ?? 10_000)));
}
