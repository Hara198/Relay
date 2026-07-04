-- ============================================================================
-- Distributed Job Scheduler — Relational Schema
-- ============================================================================
-- Design notes (see docs/design-decisions.md for the full write-up):
--  * All primary keys are TEXT UUIDs so IDs can be generated client-side by
--    any node (API server, worker) without a round trip, and never collide
--    across a distributed deployment.
--  * created_at/updated_at are stored as ISO-8601 strings (TEXT) — SQLite has
--    no native datetime type, and ISO-8601 sorts and compares lexicographically.
--  * ON DELETE CASCADE is used for strictly-owned child rows (e.g. a Queue's
--    Jobs disappear if the Queue is deleted). ON DELETE RESTRICT/SET NULL is
--    used where we want to preserve history (e.g. Job Executions keep their
--    Worker reference nulled, not deleted, if a Worker record is purged).
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Users & Organizations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS organizations (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  owner_id   TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_organizations_owner ON organizations(owner_id);

-- Many-to-many Users <-> Organizations, with a role for basic RBAC.
CREATE TABLE IF NOT EXISTS organization_members (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_user ON organization_members(user_id);

-- ---------------------------------------------------------------------------
-- Projects & Queues
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS projects (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  description     TEXT,
  created_by      TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(organization_id, name)
);
CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(organization_id);

CREATE TABLE IF NOT EXISTS retry_policies (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  strategy     TEXT NOT NULL CHECK (strategy IN ('fixed','linear','exponential')),
  base_delay_ms   INTEGER NOT NULL DEFAULT 1000,
  max_delay_ms    INTEGER NOT NULL DEFAULT 3600000,
  max_retries     INTEGER NOT NULL DEFAULT 5,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS queues (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  priority           INTEGER NOT NULL DEFAULT 0,      -- higher = claimed first
  concurrency_limit  INTEGER NOT NULL DEFAULT 5,       -- max concurrently RUNNING jobs
  retry_policy_id    TEXT REFERENCES retry_policies(id) ON DELETE SET NULL,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_queues_project ON queues(project_id);
CREATE INDEX IF NOT EXISTS idx_queues_status ON queues(status);

-- ---------------------------------------------------------------------------
-- Jobs
-- ---------------------------------------------------------------------------
-- A single table covers immediate / delayed / scheduled / recurring / batch
-- jobs (discriminated by `type`), rather than five near-identical tables.
-- Recurring jobs are represented by one durable "template" row (is_recurring
-- root) whose `next_run_at` is advanced each time it fires, plus one Job
-- Executions row per firing — this avoids unbounded row growth for a cron
-- job that fires forever while still giving each firing full execution history.
CREATE TABLE IF NOT EXISTS jobs (
  id               TEXT PRIMARY KEY,
  queue_id         TEXT NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  batch_id         TEXT REFERENCES batches(id) ON DELETE SET NULL,
  type             TEXT NOT NULL CHECK (type IN ('immediate','delayed','scheduled','recurring','batch')),
  name             TEXT NOT NULL,
  payload          TEXT NOT NULL DEFAULT '{}',        -- JSON blob
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (
                     status IN ('queued','scheduled','claimed','running','completed','failed','retrying','dead_letter','cancelled','paused')
                   ),
  priority         INTEGER NOT NULL DEFAULT 0,
  idempotency_key  TEXT,                              -- optional, for safe client-side retries of job creation
  run_at           TEXT,                               -- earliest time this job/firing may be claimed
  cron_expression  TEXT,                               -- only for type='recurring'
  next_run_at      TEXT,                               -- only for type='recurring': when it fires next
  timezone         TEXT NOT NULL DEFAULT 'UTC',
  retry_policy_id  TEXT REFERENCES retry_policies(id) ON DELETE SET NULL,
  max_retries      INTEGER,                            -- overrides retry_policies.max_retries if set
  retry_count      INTEGER NOT NULL DEFAULT 0,
  claimed_by       TEXT REFERENCES workers(id) ON DELETE SET NULL,
  claimed_at       TEXT,
  started_at       TEXT,
  completed_at     TEXT,
  created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The claim query is: "give me the highest-priority queued job in an active
-- queue whose run_at has passed" — this composite index lets that query use
-- an index scan instead of a full table scan even with millions of rows.
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(queue_id, status, run_at, priority DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_batch ON jobs(batch_id);
CREATE INDEX IF NOT EXISTS idx_jobs_recurring_due ON jobs(type, next_run_at) WHERE type = 'recurring';
CREATE INDEX IF NOT EXISTS idx_jobs_idempotency ON jobs(queue_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at);

CREATE TABLE IF NOT EXISTS batches (
  id           TEXT PRIMARY KEY,
  queue_id     TEXT NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  total_jobs   INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_batches_queue ON batches(queue_id);

-- ---------------------------------------------------------------------------
-- Job Executions — one row per attempt (initial run + each retry)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_executions (
  id              TEXT PRIMARY KEY,
  job_id          TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id       TEXT REFERENCES workers(id) ON DELETE SET NULL,
  attempt_number  INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','completed','failed','timed_out','cancelled')),
  result          TEXT,                                -- JSON blob of return value, if any
  error_message   TEXT,
  error_stack     TEXT,
  started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at     TEXT,
  duration_ms     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_executions_job ON job_executions(job_id);
CREATE INDEX IF NOT EXISTS idx_executions_worker ON job_executions(worker_id);
CREATE INDEX IF NOT EXISTS idx_executions_status ON job_executions(status);

-- ---------------------------------------------------------------------------
-- Job Logs — structured, queryable log lines tied to a specific execution
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_logs (
  id           TEXT PRIMARY KEY,
  job_id       TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  execution_id TEXT REFERENCES job_executions(id) ON DELETE CASCADE,
  level        TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('debug','info','warn','error')),
  message      TEXT NOT NULL,
  metadata     TEXT,                                   -- JSON blob
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_job_logs_job ON job_logs(job_id);
CREATE INDEX IF NOT EXISTS idx_job_logs_execution ON job_logs(execution_id);

-- ---------------------------------------------------------------------------
-- Workers & Heartbeats
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS workers (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  hostname           TEXT,
  status             TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','busy','offline','draining')),
  concurrency        INTEGER NOT NULL DEFAULT 4,        -- max jobs this worker runs at once
  current_load       INTEGER NOT NULL DEFAULT 0,        -- jobs currently in-flight on this worker
  queues             TEXT,                               -- JSON array of queue_ids this worker polls (null = all)
  last_heartbeat_at  TEXT,
  started_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  stopped_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_workers_status ON workers(status);
CREATE INDEX IF NOT EXISTS idx_workers_heartbeat ON workers(last_heartbeat_at);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  id           TEXT PRIMARY KEY,
  worker_id    TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  current_load INTEGER NOT NULL DEFAULT 0,
  metadata     TEXT,                                    -- JSON blob: cpu, memory, etc.
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_heartbeats_worker ON worker_heartbeats(worker_id, created_at);

-- ---------------------------------------------------------------------------
-- Dead Letter Queue — permanently-failed jobs, kept for inspection/replay
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dead_letter_entries (
  id               TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  queue_id         TEXT NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  reason           TEXT NOT NULL,
  payload_snapshot TEXT NOT NULL,                        -- JSON snapshot of the job payload at time of death
  attempt_count    INTEGER NOT NULL,
  failed_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  replayed_at      TEXT,
  replayed_job_id  TEXT REFERENCES jobs(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_dlq_queue ON dead_letter_entries(queue_id);
CREATE INDEX IF NOT EXISTS idx_dlq_job ON dead_letter_entries(job_id);
