import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIp, safeFetch } from '../board/fetch.mjs';

test('private, loopback, link-local and mapped addresses are not public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp('93.184.216.34'), true);
});

test('agents cannot fetch local or non-http URLs', async () => {
  for (const u of ['http://localhost:3000', 'http://127.0.0.1', 'http://[::1]', 'file:///etc/passwd', 'http://user:pw@example.com']) {
    await assert.rejects(safeFetch(u), u);
  }
});
