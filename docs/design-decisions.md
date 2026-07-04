# Design decisions

This documents the trade-offs behind the non-obvious choices in this implementation, and what
I'd reconsider at larger scale.

## Storage: SQLite instead of Postgres

The obvious choice for a "distributed" system's backing store is Postgres. I used SQLite
(specifically Node 22's built-in `node:sqlite`) instead, for one practical reason: it needs no
external service to run, so the whole system — API, worker, dashboard — starts with `npm install
&& npm run seed && npm start`. Nothing to provision, no connection string to get wrong.

This is a real trade-off, not a free lunch:

- **What still works correctly.** SQLite in WAL mode supports one writer at a time with readers
  that don't block it. `jobService.claimJobs` runs inside `BEGIN IMMEDIATE`, which takes the write
  lock before reading any row — so two worker *processes*, each with their own connection to the
  same database file, cannot both claim the same job. That's the correctness property that
  matters for this assignment, and it holds with SQLite exactly as it would with Postgres row
  locking.
- **What would need to change at scale.** SQLite's single-writer model means write throughput is
  bounded by one process's disk I/O — fine for the job volumes a demo or small production system
  sees, not fine for a system processing thousands of claims per second across many machines. The
  schema (`server/db/schema.sql`) uses only standard SQL — TEXT UUIDs, ISO-8601 timestamp strings,
  explicit foreign keys — deliberately so that porting to Postgres is a matter of swapping the
  driver in `server/db/connection.js`, not redesigning the data model.

If I were shipping this for real multi-machine throughput, this is the first thing I'd change.

## One `jobs` table, not five {#one-jobs-table-not-five}

The brief distinguishes five job types: immediate, delayed, scheduled, recurring, batch. The
tempting normalized design is five tables. I used one `jobs` table with a `type` column instead,
because the five types differ only in **how their initial `run_at` is computed**, not in what
happens afterward — claiming, execution, retries, logging, and the dead letter queue are identical
code paths regardless of type. Five tables would mean five copies of that logic, or an abstraction
layer that exists purely to hide the duplication. A `WHERE type = 'recurring'` clause is cheaper
than that abstraction.

The one place this costs something: a recurring job's row is reused forever (its `next_run_at`
just advances), while every other type's row represents a single firing. That's a real asymmetry
in what a row of type `recurring` *means* compared to the other four. I accepted it because the
alternative — spawning a new row per firing and linking them back to a "recurring job definition"
row — reintroduces the two-table problem for the one type that needed it, and most recurring jobs
(cron-style: reports, cleanup, digests) don't need history of every past firing, just the next one.
If per-firing history mattered, `job_executions` already gives it — every firing's attempt is a row
there regardless.

## Atomic claiming: SQL transaction, not a message queue

Workers claim jobs by calling `POST /workers/:id/claim`, which runs entirely inside one
`BEGIN IMMEDIATE` transaction (`server/services/jobService.js:claimJobs`). An alternative
architecture would put a real message broker (SQS, RabbitMQ, Redis) in front of the database and
have workers consume from it instead of polling.

I chose the transactional-claim approach because the correctness guarantee this assignment cares
about — **no two workers execute the same job** — is exactly what a database transaction gives you
for free, without operating a second piece of infrastructure. The cost is polling latency (workers
check every `WORKER_POLL_INTERVAL_MS`, default 1000ms, rather than being pushed a job the instant
it's queued) and the single-writer ceiling described above. A message broker would remove both,
at the cost of a second system to run, monitor, and reason about failure modes for (what happens
if the broker acks a message but the worker crashes before finishing?). For a scheduler handling
delayed/scheduled/recurring jobs — where "immediately" was never the point for 3 of 5 job types —
polling latency measured in a second is a reasonable price.

## Retry backoff strategies {#retry-backoff-strategies}

Three strategies, computed in `server/utils/retryStrategy.js`:

| Strategy | Formula (attempt *n*) | When it's the right default |
|---|---|---|
| `fixed` | `base_delay_ms` | External dependency has a known, fixed recovery time (e.g. a rate limit that resets every 60s) |
| `linear` | `base_delay_ms × n` | Gradual backpressure without punishing early retries too hard |
| `exponential` | `base_delay_ms × 2^(n-1)`, ±10% jitter | Default for most jobs — spreads retries out fast enough to avoid hammering a struggling dependency |

All three are capped at `max_delay_ms` so a job with `max_retries: 10` doesn't end up scheduled a
day out. Exponential backoff includes ±10% jitter specifically to avoid **thundering herd**: if
100 jobs fail at the same instant because a downstream service went down, uncapped exponential
backoff would retry all 100 at the exact same future millisecond when it recovers. Jitter spreads
that back out.

## Dead letter queue: separate table, not just a job status

A job that exhausts its retries gets marked `status = 'dead_letter'` *and* gets a row in
`dead_letter_entries`, which snapshots the payload, the failure reason, and the attempt count at
the moment of death. This is deliberately redundant with information already on the `jobs` row.

The reason: the `jobs` row is mutable — someone can retry it, its payload could theoretically be
edited by a future feature, its queue's retry policy might change. The DLQ entry is a permanent,
immutable record of *what actually happened*, independent of whatever the live job row becomes
afterward. `POST /dlq/:id/replay` sets `replayed_at` and `replayed_job_id` rather than deleting the
entry, so the audit trail survives the replay.

## Worker communicates over HTTP, not a shared in-process function call

The worker service (`server/workers/worker.js`) calls the same REST API a human or dashboard would
— `POST /claim`, `/start`, `/complete`, `/fail` — rather than importing `jobService` directly and
calling it in-process. This is slightly more code (an HTTP client wrapper, JSON serialization) for
no behavioral difference when everything runs on one machine, which is how the demo runs.

The reason to pay that cost anyway: it's what makes the worker *actually* a separate, independently
deployable process rather than a thread inside the API server. Run `npm start` on one machine and
`npm run worker` on three others, point `API_BASE` at the first machine, and it works unchanged —
which is the actual meaning of "distributed" in this assignment. An in-process call would have
been faster to write and indistinguishable in a single-machine demo, but wouldn't have proven
anything about distribution.

## What I'd do differently at real production scale

- **Swap SQLite for Postgres** (see above) — the schema is already portable.
- **Push instead of poll**: add a lightweight pub/sub layer (Redis, or even Postgres `LISTEN/NOTIFY`)
  so workers get notified the instant a job is claimable, instead of waiting out a poll interval.
- **Idempotent job handlers**: the platform guarantees a job is *claimed* by exactly one worker,
  but a worker crashing mid-execution after partially completing side effects (e.g. having sent an
  email but before reporting `/complete`) will cause that job to retry and potentially double-send.
  This assignment's handlers are demo stand-ins; real handlers should be written idempotently
  (dedupe keys on the side-effect itself), which is a job-author responsibility the platform can't
  fully solve for them.
- **Sharded claiming**: at very high queue counts, `claimJobs` looping over every active queue on
  every poll would need to become "claim from queues this worker is assigned," which the `queues`
  field on the `workers` table already supports — it's just not auto-assigned yet.
