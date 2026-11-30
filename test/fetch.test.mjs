import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIp, safeFetch, textOf } from '../board/fetch.mjs';

test('private, loopback, link-local and mapped addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:c0a8:1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2002:c0a8:101::', '2001::1', '2001:db8::1', 'fec0::1', 'ff02::1', '::', '0:0:0:0:0:0:0:1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ['93.184.216.34', '2606:4700::6810:84e5', '::ffff:93.184.216.34', '::ffff:5db8:d822', '64:ff9b::5db8:d822', '2002:5db8:d822::1']) assert.equal(isPublicIp(ip), true, ip);
});

test('agents cannot fetch local or non-http URLs', async () => {
  for (const u of ['http://localhost:3000', 'http://127.0.0.1', 'http://[::1]', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[64:ff9b::7f00:1]/', 'http://2130706433/', 'http://0x7f.1/', 'file:///etc/passwd', 'http://user:pw@example.com']) {
    await assert.rejects(safeFetch(u), u);
  }
});

test('HTML is reduced to text in linear time, even when built to be slow', () => {
  for (const s of ['<script '.repeat(640_000), '<'.repeat(5_000_000), '<style>'.repeat(700_000), '<a '.repeat(1_700_000)]) {
    const t = Date.now();
    textOf({ body: Buffer.from(s), type: 'text/html' });
    assert.ok(Date.now() - t < 2000, `${s.slice(0, 8)}: ${Date.now() - t} ms`);
  }
  assert.equal(textOf({ body: Buffer.from('<p>a</p><SCRIPT>x</script>b<style>c</STYLE><svg><b>d</b></svg>e<noscript>f'), type: 'text/html' }), 'a\n b e');
});
