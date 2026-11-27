// Public-web fetch for agents. Refuses loopback, private, link-local and other
// non-public addresses, pins the checked address for the connection (no DNS
// rebinding), re-checks every redirect, and caps time and size.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_BYTES = 2_000_000;
const MAX_CHARS = 20_000;
const TIMEOUT_MS = 15_000;

function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return false;
  if (v.startsWith('::ffff:')) return isPublicIp(v.slice(7));
  if (/^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff')) return false;
  return true;
}

function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    const ok = addresses.find((a) => isPublicIp(a.address));
    if (!ok || addresses.some((a) => !isPublicIp(a.address))) {
      return callback(new Error(`refused: ${hostname} resolves to a non-public address`));
    }
    if (options?.all) return callback(null, [ok]);
    callback(null, ok.address, ok.family);
  });
}

function get(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('only http and https'));
    if (u.username || u.password) return reject(new Error('credentials in URLs are refused'));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && !isPublicIp(u.hostname.replace(/^\[|\]$/g, ''))) {
      return reject(new Error('refused: non-public address'));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: TIMEOUT_MS, headers: { 'user-agent': 'spareminds-research/0.1', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

function toText(body, type = '') {
  if (!/html/i.test(type)) return body;
  return body
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

export async function safeFetch(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await get(current);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    const text = toText(res.body, res.headers['content-type']);
    return { url: current, status: res.status, text: text.slice(0, MAX_CHARS), truncated: text.length > MAX_CHARS };
  }
  throw new Error('too many redirects');
}

export { isPublicIp };
