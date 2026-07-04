const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../../data/scheduler.db');

// Ensure data directory exists
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(DB_PATH);

// Pragmas: WAL for concurrent worker + API reads, foreign_keys for referential integrity,
// busy_timeout so concurrent writers (multiple workers claiming jobs) retry instead of
// immediately throwing SQLITE_BUSY.
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

/**
 * Thin convenience wrapper around node:sqlite's prepared statement API so
 * call sites can use a more familiar (sql, params) => rows/row/info shape,
 * similar to better-sqlite3, which the rest of the codebase is written against.
 */
// node:sqlite throws if a params object contains a key that isn't a named
// placeholder in the SQL string (unlike better-sqlite3, which just ignores
// it). Since call sites sometimes build one shared params object for two
// related queries (e.g. a COUNT(*) and a paginated SELECT), filter down to
// only the placeholders actually present before binding.
function filterParams(sql, params) {
  if (!params || typeof params !== 'object') return params;
  const used = {};
  for (const key of Object.keys(params)) {
    if (sql.includes(key)) used[key] = params[key];
  }
  return used;
}

function run(sql, params = {}) {
  const stmt = db.prepare(sql);
  return stmt.run(filterParams(sql, params));
}

function get(sql, params = {}) {
  const stmt = db.prepare(sql);
  return stmt.get(filterParams(sql, params));
}

function all(sql, params = {}) {
  const stmt = db.prepare(sql);
  return stmt.all(filterParams(sql, params));
}

/**
 * Runs `fn` inside a BEGIN IMMEDIATE ... COMMIT transaction, rolling back on error.
 * BEGIN IMMEDIATE (rather than plain BEGIN) acquires the write lock up front, which
 * is what makes atomic job claiming across concurrent worker processes safe: two
 * workers racing to claim the same job will have one succeed and one block-then-see
 * the row already claimed, rather than both reading "unclaimed" and double-executing.
 */
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ }
    throw err;
  }
}

module.exports = { db, run, get, all, transaction, DB_PATH };
