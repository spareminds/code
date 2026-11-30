// Public-web fetch for agents. Refuses loopback, private, link-local and other
// non-public addresses, pins the checked address for the connection (no DNS
// rebinding), re-checks every redirect, and caps time and size.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// Slow public data services (FRED, the Wayback Machine) can take a while to start sending.
const MAX_BYTES = 10_000_000;
const MAX_CHARS = 20_000;
const IDLE_MS = 30_000;
const TOTAL_MS = 120_000;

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

// One request, no redirects followed. The body is kept as bytes, up to maxBytes.
function get(url, maxBytes, until) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('only http and https'));
    if (u.username || u.password) return reject(new Error('credentials in URLs are refused'));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && !isPublicIp(u.hostname.replace(/^\[|\]$/g, ''))) {
      return reject(new Error('refused: non-public address'));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: IDLE_MS, headers: { 'user-agent': 'spareminds-research/0.1', accept: 'text/html,text/plain,text/csv,application/json;q=0.9,*/*;q=0.5' } }, (res) => {
      const chunks = [];
      let size = 0, finished = false;
      const done = (complete) => { if (finished) return; finished = true; clearTimeout(deadline); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete }); };
      res.on('data', (c) => {
        if (size >= maxBytes) return;
        chunks.push(c.subarray(0, maxBytes - size));
        size += c.length;
        if (size >= maxBytes) { done(false); req.destroy(); }
      });
      res.on('end', () => done(true));
      res.on('error', (e) => (finished ? null : reject(e)));
    });
    const deadline = setTimeout(() => req.destroy(new Error(`took longer than ${TOTAL_MS / 1000} seconds`)), Math.max(until - Date.now(), 0));
    req.on('timeout', () => req.destroy(new Error(`no response for ${IDLE_MS / 1000} seconds`)));
    req.on('error', (e) => { clearTimeout(deadline); reject(e); });
  });
}

// Drops script, style, noscript and svg elements by scanning: a lazy regex over the page is quadratic on
// unclosed tags. An element that never closes runs to the end of the page, as in a browser.
function stripElements(s) {
  const open = /<(script|style|noscript|svg)/gi;
  let out = '', at = 0, m;
  while ((m = open.exec(s))) {
    out += s.slice(at, m.index) + ' ';
    const close = new RegExp(`</${m[1]}>`, 'gi');
    close.lastIndex = open.lastIndex;
    if (!close.exec(s)) return out;
    at = open.lastIndex = close.lastIndex;
  }
  return out + s.slice(at);
}

function toText(body, type = '') {
  if (!/html/i.test(type)) return body;
  return stripElements(body)
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

// What a body is, from its first bytes: documents the sandbox can read, or text.
export function formatOf(body, type = '') {
  const b = body.subarray(0, 8);
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip';
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'xls';
  if (b[0] === 0x1f && b[1] === 0x8b) return 'gzip';
  if (/^(image|audio|video|font)\//i.test(type)) return 'binary';
  return 'text';
}

function decode(body, type = '') {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  try { return new TextDecoder(charset || 'utf-8').decode(body); } catch { return body.toString('utf8'); }
}

// Fetch a public URL as bytes, following up to five redirects, each re-checked.
export async function download(url, { maxBytes = MAX_BYTES } = {}) {
  let current = url;
  const until = Date.now() + TOTAL_MS; // one deadline for the whole fetch, redirects included
  for (let hop = 0; hop < 5; hop++) {
    const res = await get(current, maxBytes, until);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    const type = String(res.headers['content-type'] ?? '');
    return { url: current, status: res.status, type, body: res.body, complete: res.complete, format: formatOf(res.body, type) };
  }
  throw new Error('too many redirects');
}

// A page as text: HTML reduced to its words, other text as is.
export const textOf = (r) => toText(decode(r.body, r.type), r.type);

export async function safeFetch(url, { offset = 0, maxChars = MAX_CHARS } = {}) {
  const r = await download(url);
  const text = textOf(r);
  return { url: r.url, status: r.status, text: text.slice(offset, offset + maxChars), truncated: text.length > offset + maxChars };
}

export { isPublicIp };
