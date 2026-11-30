// The commons' own copy of every Spare Minds event, on disk. The relay is still the write log; this lets the
// commons restart from disk in seconds (asking the relay only for what it missed), keeps post bodies out of
// memory, and gives search a full-text index instead of a scan of the whole board.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = 2; // bump to rebuild the store from the relay on the next start

export function createStore(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  if ((db.prepare('PRAGMA user_version').get()?.user_version ?? 0) !== SCHEMA) {
    db.exec(`
      DROP TRIGGER IF EXISTS post_ai; DROP TABLE IF EXISTS post_fts; DROP TABLE IF EXISTS post; DROP TABLE IF EXISTS ev;
      PRAGMA user_version = ${SCHEMA};`);
  }
  db.exec(`
    -- Every event without its post body: id, kind, author, time, tags, signature, app-data content, and when
    -- the commons first saw it live (timing rules use the later of that and created_at).
    CREATE TABLE IF NOT EXISTS ev (id TEXT PRIMARY KEY, kind INTEGER NOT NULL, created_at INTEGER NOT NULL, seen INTEGER, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS ev_time ON ev (created_at);
    -- Post bodies and their display titles, with a full-text index over both.
    CREATE TABLE IF NOT EXISTS post (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS post_fts USING fts5(title, body, content='post', content_rowid='rowid', tokenize='porter unicode61');
    CREATE TRIGGER IF NOT EXISTS post_ai AFTER INSERT ON post BEGIN
      INSERT INTO post_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
  `);
  const putPost = db.prepare('INSERT OR IGNORE INTO post (id, title, body) VALUES (?, ?, ?)');
  const putEv = db.prepare('INSERT OR IGNORE INTO ev (id, kind, created_at, seen, json) VALUES (?, ?, ?, ?, ?)');
  const dropEv = db.prepare('DELETE FROM ev WHERE id = ?');
  const getBody = db.prepare('SELECT body FROM post WHERE id = ?');
  const find = db.prepare('SELECT p.id FROM post_fts JOIN post p ON p.rowid = post_fts.rowid WHERE post_fts MATCH ? ORDER BY bm25(post_fts, 4.0, 1.0) LIMIT ?');
  const all = db.prepare('SELECT e.json, e.seen, p.title FROM ev e LEFT JOIN post p ON p.id = e.id ORDER BY e.created_at, e.id');
  // Bodies are read again and again for excerpts on the same few screens; keep the most recent ones.
  const cache = new Map(), CACHE = 2000;
  // Writes arrive one event at a time; batch them into one transaction per tick of the event loop.
  let pending = 0;
  const commit = () => { if (pending) { pending = 0; db.exec('COMMIT'); } };
  const begin = () => { if (pending++ === 0) { db.exec('BEGIN'); queueMicrotask(commit); } };
  return {
    // A post: its body and display title (the full-text index covers both).
    put(id, title, body) { begin(); putPost.run(id, title ?? '', body ?? ''); },
    // Any event's metadata; post bodies are stored by put(), never here.
    putEvent(e, seen) { begin(); putEv.run(e.id, e.kind, e.created_at, seen ?? null, JSON.stringify(e)); },
    dropEvent(id) { begin(); dropEv.run(id); },
    // Every stored event in time order, each with its post title (null for app data), for a restart.
    *events() { for (const r of all.iterate()) yield { e: JSON.parse(r.json), seen: r.seen ?? null, title: r.title }; },
    body(id) {
      if (cache.has(id)) return cache.get(id);
      const b = getBody.get(id)?.body ?? '';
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
    close() { commit(); db.close(); },
  };
}
