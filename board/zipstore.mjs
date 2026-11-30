// Rewrites a zip archive (including .xlsx, .docx and .ods files, which are zips) with every member stored
// uncompressed, inflating with Node's zlib. The sandbox's Python has only a slow pure-Python zlib, so
// archives reach it already inflated and zipfile reads them directly. Nested archives are rewritten too.
// Anything unusual (encryption, zip64, other compression methods) is left exactly as it was.
import zlib from 'node:zlib';

const ARCHIVE = /\.(zip|xlsx|xlsm|xltx|docx|pptx|ods|odt|odp)$/i;

export function storedZip(buf, budget = { bytes: 400_000_000 }, depth = 0) {
  try { return rewrite(buf, budget, depth) ?? buf; } catch { return buf; }
}

function rewrite(buf, budget, depth) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOff === 0xffffffff || cdOff + cdSize > buf.length) return null; // zip64: leave it
  const entries = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if ((flags & 1) || (method !== 0 && method !== 8) || csize === 0xffffffff || usize === 0xffffffff) return null;
    entries.push({ name: buf.subarray(p + 46, p + 46 + nlen), flags, time: buf.readUInt32LE(p + 12), attrs: buf.readUInt32LE(p + 38), method, csize, usize, local });
    p += 46 + nlen + xlen + clen;
  }
  const parts = [], central = [];
  let off = 0;
  for (const e of entries) {
    if (buf.readUInt32LE(e.local) !== 0x04034b50) return null;
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const raw = buf.subarray(start, start + e.csize);
    if (raw.length !== e.csize) return null;
    budget.bytes -= e.usize;
    if (budget.bytes < 0) throw new Error('archive too large when inflated');
    let data = e.method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: e.usize + 1 }) : raw;
    if (data.length !== e.usize) return null;
    if (depth < 2 && ARCHIVE.test(e.name.toString('utf8')) && data.readUInt32LE?.(0) === 0x04034b50) data = storedZip(data, budget, depth + 1);
    const crc = zlib.crc32(data) >>> 0;
    const flags = e.flags & 0x0800; // keep only the UTF-8 names flag
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(flags, 6); head.writeUInt16LE(0, 8);
    head.writeUInt32LE(e.time, 10); head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(e.name.length, 26); head.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(flags, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(e.time, 12); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(e.name.length, 28); cd.writeUInt32LE(e.attrs, 38); cd.writeUInt32LE(off, 42);
    parts.push(head, e.name, data);
    central.push(cd, e.name);
    off += 30 + e.name.length + data.length;
    if (off > 0xfffffff0) return null;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
