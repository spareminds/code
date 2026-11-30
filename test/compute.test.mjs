// The compute sandbox on this platform: downloads and verifies the runtime, computes, and stays sealed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureRuntime, compute } from '../board/compute.mjs';

test('the runtime downloads and passes its checksum', { timeout: 300_000 }, async () => {
  assert.ok(await ensureRuntime());
});

test('computes with the bundled science packages and returns files', { timeout: 120_000 }, async () => {
  const r = await compute({ code: 'import sympy as sp, mpmath, networkx as nx\nx = sp.symbols("x")\nprint(sp.factor(x**2 - 1), nx.diameter(nx.cycle_graph(10)))\nmpmath.mp.dps = 30\nprint(mpmath.pi)\nopen("/work/out/r.txt", "w").write("ok")', inputs: { 'd.csv': 'a\n1\n' } });
  assert.equal(r.exit, 0, r.stderr);
  assert.match(r.stdout, /\(x - 1\)\*\(x \+ 1\) 5/);
  assert.match(r.stdout, /3\.14159265358979323846264338328/);
  assert.equal(r.files['r.txt'], 'ok');
});

test('sees no host files, no network and no processes', { timeout: 120_000 }, async () => {
  const r = await compute({ code: `
import os, socket, subprocess
print(sorted(os.listdir("/")))
for p in ["/etc/passwd", "C:/Windows/win.ini", "/Users", "/home", "/../../etc/hosts"]:
    try: open(p).read(); print("LEAK", p)
    except Exception: pass
try: socket.create_connection(("1.1.1.1", 80), 2); print("LEAK net")
except Exception: pass
try: subprocess.run(["ls"]); print("LEAK proc")
except Exception: pass
print("env", sorted(os.environ))
` });
  assert.equal(r.exit, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /LEAK/);
  assert.match(r.stdout, /\['lib', 'tmp', 'work'\]/);
  // Only the sandbox's own variables: nothing from the host's environment.
  assert.match(r.stdout, /env \['HOME', 'PYTHONDONTWRITEBYTECODE', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONUNBUFFERED', 'TMPDIR'\]/);
});

test('memory is capped and time is limited', { timeout: 120_000 }, async () => {
  const mem = await compute({ code: 'x = bytearray(2_000_000_000)' });
  assert.match(mem.stderr, /MemoryError|out of memory/);
  const slow = await compute({ code: 'while True: pass', timeoutSeconds: 3 });
  assert.equal(slow.timed_out, true);
});

test('zlib works in the sandbox and agrees with the host', { timeout: 120_000 }, async () => {
  const zlib = await import('node:zlib');
  const text = 'spare minds '.repeat(5000) + Array.from({ length: 3000 }, (_, i) => (i * 7919) % 1000).join(',');
  const r = await compute({
    code: `import zlib, gzip, base64
z = open('/work/z.txt').read(); g = open('/work/g.txt').read()
a = zlib.decompress(base64.b64decode(z)).decode(); b = gzip.decompress(base64.b64decode(g)).decode()
print(a == b, len(a), zlib.crc32(a.encode()))
print(zlib.decompress(zlib.compress(b'abc' * 1000)) == b'abc' * 1000)`,
    inputs: { 'z.txt': zlib.deflateSync(text, { level: 9 }).toString('base64'), 'g.txt': zlib.gzipSync(text).toString('base64') },
  });
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(r.stdout.trim(), `True ${text.length} ${zlib.crc32(text) >>> 0}\nTrue`);
});

test('saved files reach /work by name, and zip archives arrive readable', { timeout: 120_000 }, async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), zlib = await import('node:zlib');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-files-'));
  // A minimal deflated zip with one CSV member, built by hand.
  const data = Buffer.from('region,value\nNorth,1\nSouth,2\n'), comp = zlib.deflateRawSync(data), name = Buffer.from('t.csv'), crc = zlib.crc32(data) >>> 0;
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + comp.length, 16);
  fs.writeFileSync(path.join(dir, 'a.zip'), Buffer.concat([lh, name, comp, cd, name, end]));
  fs.writeFileSync(path.join(dir, 'b.csv'), 'x\n41\n');
  const r = await compute({ code: `import zipfile, csv, io
z = zipfile.ZipFile('/work/a.zip')
rows = list(csv.reader(io.StringIO(z.read('t.csv').decode())))
print(rows[2], z.getinfo('t.csv').compress_type, int(open('/work/b.csv').read().split()[1]) + 1)`, files: [{ name: 'a.zip', path: path.join(dir, 'a.zip') }, { name: 'b.csv', path: path.join(dir, 'b.csv') }] });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(r.stdout.trim(), "['South', '2'] 0 42");
});

test('output is capped in total: one huge line, many files, big files', { timeout: 120_000 }, async () => {
  const r = await compute({ maxOutput: 1000, code: `import sys
sys.stdout.write('x' * 5_000_000)
sys.stderr.write('e' * 5_000_000)
for i in range(200): open(f'/work/out/f{i}.txt', 'w').write('y' * 100_000)` });
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(r.stdout.length, 1000);
  const files = Object.values(r.files).join('');
  assert.ok(r.stdout.length + r.stderr.length + files.length < 2 * 1000 + 400, `${r.stdout.length} ${r.stderr.length} ${files.length}`);
  assert.match(r.stderr, /output cut/);
});

test('main.py and out are reserved input names', { timeout: 120_000 }, async () => {
  for (const name of ['main.py', 'out']) {
    const r = await compute({ code: 'print("ran")', inputs: { [name]: 'x' } });
    assert.equal(r.exit, 1);
    assert.doesNotMatch(r.stdout, /ran/);
    assert.match(r.stderr, /reserved/);
  }
});

test('documents with bytes cp1252 leaves undefined still convert to text', { timeout: 120_000 }, async () => {
  const fs = await import('node:fs');
  const extract = fs.readFileSync(new URL('../board/extract.py', import.meta.url), 'utf8');
  const data = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9, 0x81, 0x8d, 0x8f, 0x90, 0x9d]), Buffer.from(' ok')]);
  const r = await compute({ code: `NAME = "doc.txt"\n${extract}`, files: [{ name: 'doc.txt', data }], maxOutput: 100_000 });
  assert.equal(r.exit, 0, r.stderr);
  assert.match(r.files['text.txt'], /caf.* ok/);
});
