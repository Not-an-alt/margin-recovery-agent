'use strict';
// One small async interface over Postgres (when DATABASE_URL is set) or SQLite
// (local runs and tests). SQL is written once with "?" placeholders.

const fs = require('node:fs');
const path = require('node:path');

function sqlite(file) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  const row = r => (r ? { ...r } : r);
  const ops = {
    all: async (sql, p = []) => db.prepare(sql).all(...p).map(row),
    get: async (sql, p = []) => row(db.prepare(sql).get(...p)),
    run: async (sql, p = []) => ({ changes: Number(db.prepare(sql).run(...p).changes) }),
    exec: async sql => { db.exec(sql); }
  };
  let queue = Promise.resolve();
  const tx = fn => {
    const p = queue.then(async () => {
      db.exec('BEGIN');
      try { const r = await fn(ops); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    });
    queue = p.catch(() => {});
    return p;
  };
  return { kind: 'sqlite', label: 'SQLite file ' + file, ...ops, tx, close: async () => db.close() };
}

function postgres(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1|[^.:/]+)(:\d+)?\//.test(url); // Render internal hosts have no dots
  const pool = new Pool({ connectionString: url, ssl: local ? undefined : { rejectUnauthorized: false }, max: 5 });
  const conv = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
  const mk = c => ({
    all: async (sql, p = []) => (await c.query(conv(sql), p)).rows,
    get: async (sql, p = []) => (await c.query(conv(sql), p)).rows[0],
    run: async (sql, p = []) => ({ changes: (await c.query(conv(sql), p)).rowCount }),
    exec: async sql => { await c.query(sql); }
  });
  const tx = async fn => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(mk(c)); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  };
  return { kind: 'postgres', label: 'Postgres', ...mk(pool), tx, close: () => pool.end() };
}

function open() {
  if (process.env.DATABASE_URL) {
    try { require.resolve('pg'); return postgres(process.env.DATABASE_URL); }
    catch { console.error('DATABASE_URL is set but the pg package is not installed (build command must run npm install). Falling back to SQLite.'); }
  }
  return sqlite(process.env.DB_PATH || path.join(__dirname, 'data', 'app.db'));
}

// Schema. The only dialect difference is the auto-increment column.
function schema(kind) {
  const serial = kind === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return `
CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, today TEXT NOT NULL, settings TEXT NOT NULL, created_at TEXT, seen_at TEXT);
CREATE TABLE IF NOT EXISTS users(ws TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
  password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(ws, id));
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, ws TEXT NOT NULL, user_id TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS suppliers(ws TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, contact TEXT, PRIMARY KEY(ws, id));
CREATE TABLE IF NOT EXISTS dishes(ws TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, price REAL NOT NULL, plates REAL NOT NULL,
  uses TEXT NOT NULL, other REAL NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY(ws, id));
CREATE TABLE IF NOT EXISTS bills(ws TEXT NOT NULL, id TEXT NOT NULL, supplier TEXT NOT NULL, date TEXT NOT NULL, no TEXT NOT NULL,
  lines TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, added_by TEXT, credit REAL NOT NULL DEFAULT 0, PRIMARY KEY(ws, id));
CREATE TABLE IF NOT EXISTS names(ws TEXT NOT NULL, raw TEXT NOT NULL, item TEXT, per REAL NOT NULL, sure TEXT NOT NULL, note TEXT,
  source TEXT NOT NULL, confirmed_by TEXT, PRIMARY KEY(ws, raw));
CREATE TABLE IF NOT EXISTS notes(id ${serial}, ws TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, supplier TEXT NOT NULL,
  price REAL NOT NULL, day TEXT NOT NULL, until TEXT, body TEXT, added_by TEXT);
CREATE TABLE IF NOT EXISTS cases(id ${serial}, ws TEXT NOT NULL, item TEXT NOT NULL, act TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL,
  data TEXT NOT NULL, result TEXT, by_user TEXT, day TEXT, closed_day TEXT);
CREATE TABLE IF NOT EXISTS sales(id ${serial}, ws TEXT NOT NULL, dish TEXT NOT NULL, from_day TEXT, to_day TEXT, plates REAL, change REAL);
CREATE TABLE IF NOT EXISTS outbox(id ${serial}, ws TEXT NOT NULL, case_id INTEGER, recipient TEXT, body TEXT, status TEXT, day TEXT);
CREATE TABLE IF NOT EXISTS audit(id ${serial}, ws TEXT NOT NULL, at TEXT, day TEXT, actor TEXT, role TEXT, action TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS cases_ws ON cases(ws);
CREATE INDEX IF NOT EXISTS audit_ws ON audit(ws)`;
}

const TABLES = ['sessions', 'users', 'suppliers', 'dishes', 'bills', 'names', 'notes', 'cases', 'sales', 'outbox', 'audit'];
async function clear(q, ws) { for (const t of TABLES) if (t !== 'sessions' && t !== 'users') await q.run(`DELETE FROM ${t} WHERE ws = ?`, [ws]); }
async function remove(q, ws) { for (const t of TABLES) await q.run(`DELETE FROM ${t} WHERE ws = ?`, [ws]); await q.run('DELETE FROM workspaces WHERE id = ?', [ws]); }
// One insert for many rows, so that a new workspace takes few round trips.
async function insert(q, table, cols, rows) {
  for (let i = 0; i < rows.length; i += 40) {
    const part = rows.slice(i, i + 40);
    await q.run(`INSERT INTO ${table}(${cols}) VALUES ${part.map(r => '(' + r.map(() => '?').join(',') + ')').join(',')}`, part.flat());
  }
}

module.exports = { open, schema, clear, remove, insert };
