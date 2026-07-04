require('dotenv').config();
/**
 * Standalone worker process. Run several of these (in separate terminals /
 * containers / machines) against the same database to see concurrent,
 * duplicate-free job execution in action:
 *
 *   node --experimental-sqlite server/workers/worker.js
 *
 * The worker talks to the API over HTTP (the same interface any other
 * client would use) rather than importing jobService directly, so it
 * exercises the same code path a genuinely remote worker would.
 */
const { migrate } = require('../db/migrate');
const { runHandler, getHandler } = require('./handlers');

migrate();

const API_BASE = process.env.API_BASE || `http://localhost:${process.env.PORT || 3000}`;
const POLL_INTERVAL_MS = parseInt(process.env.WORKER_POLL_INTERVAL_MS || '1000', 10);
const HEARTBEAT_INTERVAL_MS = parseInt(process.env.WORKER_HEARTBEAT_INTERVAL_MS || '5000', 10);
const CONCURRENCY = parseInt(process.env.WORKER_CONCURRENCY || '4', 10);
const WORKER_NAME = process.env.WORKER_NAME || `worker-${process.pid}`;
const WORKER_EMAIL = process.env.WORKER_EMAIL;
const WORKER_PASSWORD = process.env.WORKER_PASSWORD;

let token = null;
let workerId = null;
let inFlight = 0;
let draining = false;
let pollTimer = null;
let heartbeatTimer = null;

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`${options.method || 'GET'} ${path} -> ${res.status}: ${body?.error?.message || res.statusText}`);
  }
  return res.status === 204 ? null : res.json();
}

async function authenticate() {
  if (!WORKER_EMAIL || !WORKER_PASSWORD) {
    throw new Error('WORKER_EMAIL and WORKER_PASSWORD must be set (see .env.example) so the worker can authenticate to the API.');
  }
  const { token: t } = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: WORKER_EMAIL, password: WORKER_PASSWORD }),
  });
  token = t;
}

async function register() {
  const { data } = await api('/api/workers/register', {
    method: 'POST',
    body: JSON.stringify({ name: WORKER_NAME, hostname: require('os').hostname(), concurrency: CONCURRENCY }),
  });
  workerId = data.id;
  console.log(`[${WORKER_NAME}] registered as worker ${workerId} (concurrency=${CONCURRENCY})`);
}

async function sendHeartbeat() {
  try {
    await api(`/api/workers/${workerId}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ currentLoad: inFlight, status: draining ? 'draining' : undefined }),
    });
  } catch (err) {
    console.error(`[${WORKER_NAME}] heartbeat failed:`, err.message);
  }
}

async function executeJob(job) {
  inFlight += 1;
  try {
    await api(`/api/workers/${workerId}/jobs/${job.id}/start`, { method: 'POST' });
    await api(`/api/workers/${workerId}/jobs/${job.id}/log`, {
      method: 'POST',
      body: JSON.stringify({ level: 'info', message: `Execution started (attempt ${job.retry_count + 1})` }),
    });

    const payload = JSON.parse(job.payload || '{}');
    const handler = getHandler(job.name) || runHandler;
    const result = await handler(payload, job);

    await api(`/api/workers/${workerId}/jobs/${job.id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ result }),
    });
    console.log(`[${WORKER_NAME}] completed job ${job.id} (${job.name})`);
  } catch (err) {
    console.error(`[${WORKER_NAME}] job ${job.id} (${job.name}) failed:`, err.message);
    try {
      await api(`/api/workers/${workerId}/jobs/${job.id}/log`, {
        method: 'POST',
        body: JSON.stringify({ level: 'error', message: err.message }),
      });
      await api(`/api/workers/${workerId}/jobs/${job.id}/fail`, {
        method: 'POST',
        body: JSON.stringify({ error: { message: err.message, stack: err.stack } }),
      });
    } catch (reportErr) {
      console.error(`[${WORKER_NAME}] failed to report failure for job ${job.id}:`, reportErr.message);
    }
  } finally {
    inFlight -= 1;
  }
}

async function pollOnce() {
  if (draining) return;
  const capacity = CONCURRENCY - inFlight;
  if (capacity <= 0) return;

  try {
    const { data: jobs } = await api(`/api/workers/${workerId}/claim`, {
      method: 'POST',
      body: JSON.stringify({ limit: capacity }),
    });
    for (const job of jobs) {
      // Fire-and-forget: each job executes independently so the worker can
      // run up to CONCURRENCY jobs at once instead of serially.
      executeJob(job);
    }
  } catch (err) {
    console.error(`[${WORKER_NAME}] poll failed:`, err.message);
  }
}

async function shutdown() {
  console.log(`[${WORKER_NAME}] shutting down gracefully — draining ${inFlight} in-flight job(s)...`);
  draining = true;
  clearInterval(pollTimer);
  clearInterval(heartbeatTimer);

  const deadline = Date.now() + 30000;
  while (inFlight > 0 && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 250));
  }

  try {
    await api(`/api/workers/${workerId}/shutdown`, { method: 'POST' });
  } catch (err) {
    console.error(`[${WORKER_NAME}] shutdown report failed:`, err.message);
  }
  console.log(`[${WORKER_NAME}] shutdown complete.`);
  process.exit(0);
}

async function main() {
  await authenticate();
  await register();
  pollTimer = setInterval(pollOnce, POLL_INTERVAL_MS);
  heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
  sendHeartbeat();
  console.log(`[${WORKER_NAME}] polling ${API_BASE} every ${POLL_INTERVAL_MS}ms`);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(`[${WORKER_NAME}] fatal startup error:`, err.message);
  process.exit(1);
});
