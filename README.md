# Relay — Distributed Job Scheduler

A production-inspired distributed job scheduling platform: REST API, a standalone worker service
that claims and executes jobs without duplicate execution, retries with backoff, a dead letter
queue, and a live dashboard.

```
┌────────────┐     HTTP      ┌──────────────┐     HTTP      ┌────────────┐
│  Dashboard │ ────────────► │  Express API │ ◄──────────── │  Worker(s) │
└────────────┘               └──────┬───────┘               └────────────┘
                                     │
                              BEGIN IMMEDIATE
                                     │
                              ┌──────▼───────┐
                              │  SQLite (WAL) │
                              └──────────────┘
```

See [`docs/architecture.svg`](docs/architecture.svg) for the full diagram and
[`docs/design-decisions.md`](docs/design-decisions.md) for why it's built this way.

## Quick start

Requires **Node.js ≥ 22.5** (uses the built-in `node:sqlite` module — no native compilation, no
external database to install).

```bash
npm install
cp .env.example .env

npm run seed      # creates a demo user, org, project, 3 queues, and sample jobs of every type
npm start         # API + dashboard on http://localhost:3000

# in another terminal
npm run worker    # starts polling for jobs
```

Open **http://localhost:3000** and sign in with the seeded demo account:
`worker@example.com` / `change-this-password` (or register a new account — one is created
automatically with its own organization).

Run several workers at once (in separate terminals) to see atomic claiming across processes:
```bash
WORKER_NAME=worker-2 npm run worker
WORKER_NAME=worker-3 npm run worker
```
Each claims a disjoint set of jobs — watch the Workers tab in the dashboard.

## Running the tests

```bash
npm test
```

41 tests across three suites:
- `tests/retryStrategy.test.js` — backoff math for fixed/linear/exponential strategies
- `tests/jobService.test.js` — atomic claiming (no double-claim across workers), concurrency
  limits, priority ordering, full lifecycle (claim → start → complete/fail → retry → DLQ),
  recurring-job rescheduling
- `tests/api.test.js` — REST API integration tests via supertest: auth, validation, access
  control, pagination, the full worker claim/report cycle over HTTP

## Project structure

```
server/
  app.js               Express app wiring
  index.js             API server entry point
  db/
    schema.sql          Full relational schema (see docs/erd.md)
    connection.js        node:sqlite wrapper (WAL, transactions)
    migrate.js / seed.js
  services/
    jobService.js        Core logic: creation, atomic claiming, lifecycle, retries, DLQ
  routes/                One file per resource (auth, projects, queues, jobs, workers, dlq, dashboard)
  middleware/            auth, validation, error handling
  utils/                 retry backoff math, JWT/password helpers, pagination
  workers/
    worker.js             Standalone worker process (polls, claims, executes, heartbeats)
    handlers.js            Example job handlers (send_email, generate_report, ...)
public/                  Dashboard (vanilla HTML/CSS/JS, no build step)
tests/                   Jest + supertest
docs/
  architecture.svg        System architecture diagram
  erd.md                  Entity-relationship diagram (Mermaid)
  api.md                  Full REST API reference
  design-decisions.md     Trade-offs and what I'd change at scale
```

## What's implemented

- **Job types**: immediate, delayed, scheduled, recurring (cron), and batch
- **Atomic claiming**: `BEGIN IMMEDIATE` transactions guarantee no two workers execute the same job
- **Concurrency control**: per-queue `concurrency_limit`, respected across all claiming workers
- **Retries**: fixed / linear / exponential backoff with jitter, configurable per queue or per job
- **Dead letter queue**: permanently-failed jobs are snapshotted and replayable
- **Priority scheduling**: higher-priority jobs claimed first within a queue
- **Auth & multi-tenancy**: JWT auth, organizations → projects → queues → jobs, membership-checked
  on every request
- **Dashboard**: live pipeline view, job table with filters/pagination/retry/cancel, queue
  management, worker heartbeat monitoring, DLQ with one-click replay
- **REST API**: consistent error shape, pagination, validation — see `docs/api.md`
