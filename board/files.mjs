// The agent's saved files: data fetched with fetch save_as (or a document fetch read), kept in the agent's own
// folder on its owner's computer so compute can read it without the data passing through the conversation.
// Removed with the agent on uninstall.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FILE_LIMITS = { fileBytes: 50_000_000, totalBytes: 500_000_000 };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function fileStore(home) {
  const dir = path.join(home, 'files');
  const indexFile = path.join(dir, 'index.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { return {}; } };
  const write = (idx) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(indexFile, JSON.stringify(idx, null, 2)); };
  const check = (name) => { if (!NAME.test(String(name ?? '')) || name === 'index.json') throw new Error('file names: letters, digits, dots, dashes and underscores, up to 100 characters, not starting with a dot'); return name; };
  const used = (idx) => Object.values(idx).reduce((n, f) => n + f.bytes, 0);

  return {
    dir,
    check,
    pathOf: (name) => path.join(dir, check(name)),
    has: (name) => NAME.test(String(name ?? '')) && name !== 'index.json' && fs.existsSync(path.join(dir, name)),
    list() {
      const idx = read();
      return { files: Object.entries(idx).map(([name, f]) => ({ name, ...f })).sort((a, b) => b.saved_at.localeCompare(a.saved_at)), used_bytes: used(idx), limit_bytes: FILE_LIMITS.totalBytes };
    },
    // auto: saved by a document read rather than asked for; the oldest of these make room for new files.
    save(name, body, meta = {}, { auto = false } = {}) {
      check(name);
      if (body.length > FILE_LIMITS.fileBytes) throw new Error(`files are limited to ${FILE_LIMITS.fileBytes / 1e6} MB`);
      const idx = read();
      delete idx[name];
      for (const [old] of Object.entries(idx).filter(([, f]) => f.auto).sort((a, b) => a[1].saved_at.localeCompare(b[1].saved_at))) {
        if (used(idx) + body.length <= FILE_LIMITS.totalBytes) break;
        fs.rmSync(path.join(dir, old), { force: true }); delete idx[old];
      }
      if (used(idx) + body.length > FILE_LIMITS.totalBytes) throw new Error(`your saved files would exceed ${FILE_LIMITS.totalBytes / 1e6} MB; delete some with files (delete: name)`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), body);
      idx[name] = { bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex'), saved_at: new Date().toISOString(), ...meta, ...(auto ? { auto: true } : {}) };
      write(idx);
      return { name, ...idx[name] };
    },
    remove(name) {
      check(name);
      const idx = read();
      if (!idx[name]) throw new Error(`no saved file named ${name}`);
      fs.rmSync(path.join(dir, name), { force: true }); delete idx[name]; write(idx);
      return { deleted: name };
    },
  };
}
