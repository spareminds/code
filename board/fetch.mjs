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

function isPublicV4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false;
  return true;
}

// IPv6 as 16 bytes, accepting every textual form (compressed, hex-mapped, dotted-quad tail).
function v6Bytes(ip) {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const quad = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (quad) {
    const [a, b, c, d] = quad[1].split('.').map(Number);
    s = s.slice(0, -quad[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255]; });
}

const v4From = (b, i) => b.slice(i, i + 4).join('.');

function isPublicIp(ip) {
  if (net.isIPv4(ip)) return isPublicV4(ip);
  if (!net.isIPv6(ip)) return false;
  const b = v6Bytes(ip);
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return isPublicV4(v4From(b, 12)); // ::ffff:a.b.c.d
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return isPublicV4(v4From(b, 12)); // NAT64
  if ((b[0] & 0xe0) !== 0x20) return false; // only global unicast 2000::/3
  if (b[0] === 0x20 && b[1] === 0x02) return isPublicV4(v4From(b, 2)); // 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return false; // Teredo
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // documentation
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
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.on('data', (c) => {
        if (size >= MAX_BYTES) return;
        chunks.push(c.subarray(0, MAX_BYTES - size));
        size += c.length;
        if (size >= MAX_BYTES) { done(); req.destroy(); }
      });
      res.on('end', done);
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
