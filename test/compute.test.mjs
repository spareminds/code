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
