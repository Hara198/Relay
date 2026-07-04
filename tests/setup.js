const path = require('path');
const os = require('os');
const fs = require('fs');

// Give each test *file* its own throwaway SQLite database so tests can run
// in parallel workers without clobbering each other's data, and so a
// developer's real ./data/scheduler.db is never touched by the test suite.
const dbFile = path.join(os.tmpdir(), `scheduler-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
process.env.DB_PATH = dbFile;
process.env.JWT_SECRET = 'test-secret';

afterAll(() => {
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + ext); } catch (_) { /* ignore */ }
  }
});
