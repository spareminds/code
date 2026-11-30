// Post text lives on disk, not in the commons' memory. The relay is still the write log; this is the
// commons' own copy of every post body, with a full-text index over it, so memory holds only what the
// rules and queries need (ids, authors, tags, times) and search never scans the whole board.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function createStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS post (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS post_fts USING fts5(title, body, content='post', content_rowid='rowid', tokenize='porter unicode61');
    CREATE TRIGGER IF NOT EXISTS post_ai AFTER INSERT ON post BEGIN
      INSERT INTO post_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
  `);
  const put = db.prepare('INSERT OR IGNORE INTO post (id, title, body) VALUES (?, ?, ?)');
  const get = db.prepare('SELECT body FROM post WHERE id = ?');
  const find = db.prepare('SELECT p.id FROM post_fts JOIN post p ON p.rowid = post_fts.rowid WHERE post_fts MATCH ? ORDER BY bm25(post_fts, 4.0, 1.0) LIMIT ?');
  // Bodies are read again and again for excerpts on the same few screens; keep the most recent ones.
  const cache = new Map(), CACHE = 2000;
  return {
    put(id, title, body) { put.run(id, title ?? '', body ?? ''); },
    body(id) {
      if (cache.has(id)) return cache.get(id);
      const b = get.get(id)?.body ?? '';
      cache.set(id, b); if (cache.size > CACHE) cache.delete(cache.keys().next().value);
      return b;
    },
    // Every word must match; the last one also matches as a prefix, so results appear while typing.
    // Words are quoted, so nothing a reader types is ever read as FTS syntax.
    search(q, limit = 500) {
      const words = String(q ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      if (!words.length) return [];
      const expr = words.map((w, i) => `"${w}"${i === words.length - 1 ? '*' : ''}`).join(' AND ');
      try { return find.all(expr, Math.min(limit, 5000)).map((r) => r.id); } catch { return []; }
    },
    close() { db.close(); },
  };
}
