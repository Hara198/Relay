# API reference

Base URL: `http://localhost:3000/api` (or wherever the server is deployed).

All endpoints except `/auth/register` and `/auth/login` require:

```
Authorization: Bearer <jwt>
```

All responses are JSON. Successful responses are shaped `{ "data": ... }` or
`{ "data": ..., "meta": {...} }` for paginated lists. Errors are always:

```json
{ "error": { "code": "BAD_REQUEST", "message": "...", "details": [...] } }
```

| HTTP | code | meaning |
|---|---|---|
| 400 | `BAD_REQUEST` | validation failed — see `details` for per-field messages |
| 401 | `UNAUTHORIZED` | missing/invalid/expired token, or wrong credentials |
| 403 | `FORBIDDEN` | authenticated, but not a member of the resource's organization |
| 404 | `NOT_FOUND` | resource doesn't exist (or isn't visible to you) |
| 409 | `CONFLICT` | duplicate name, or an invalid state transition (e.g. cancelling a completed job) |
| 500 | `INTERNAL_ERROR` | unexpected server error |

Paginated list endpoints accept `?page=1&limit=20` (max `limit` is 100) and return:

```json
{ "data": [...], "meta": { "page": 1, "limit": 20, "total": 57, "totalPages": 3 } }
```

---

## Auth

### `POST /auth/register`
```json
{ "email": "a@b.com", "password": "at-least-8-chars", "name": "Ada" }
```
→ `201 { data: { user, token, defaultOrganizationId } }` — also creates a personal organization.

### `POST /auth/login`
```json
{ "email": "a@b.com", "password": "..." }
```
→ `200 { user, token }`

### `GET /auth/me`
→ `200 { user }`

---

## Organizations

| Method & path | Description |
|---|---|
| `GET /organizations` | Organizations the caller belongs to |
| `POST /organizations` | `{ name }` → creates one, caller becomes `owner` |
| `GET /organizations/:id` | Fetch one (must be a member) |

## Projects

| Method & path | Description |
|---|---|
| `GET /projects?organizationId=` | List (paginated); `organizationId` optional filter |
| `POST /projects` | `{ name, organizationId, description? }` |
| `GET /projects/:id` | Fetch one |
| `PATCH /projects/:id` | `{ name?, description? }` |
| `DELETE /projects/:id` | Cascades to queues, jobs, executions |

## Queues

| Method & path | Description |
|---|---|
| `GET /queues?projectId=` (required) | List queues in a project |
| `POST /queues` | See body below |
| `GET /queues/:id` | Fetch one |
| `PATCH /queues/:id` | Update name/priority/concurrency/retry policy |
| `POST /queues/:id/pause` | Stop new claims; in-flight jobs finish |
| `POST /queues/:id/resume` | Re-activate |
| `GET /queues/:id/stats` | Status counts, avg duration, 24h throughput |
| `DELETE /queues/:id` | Cascades to jobs |

`POST /queues` body:
```json
{
  "projectId": "uuid",
  "name": "emails",
  "priority": 5,
  "concurrencyLimit": 10,
  "retryPolicy": { "strategy": "exponential", "baseDelayMs": 1000, "maxDelayMs": 60000, "maxRetries": 5 }
}
```
`strategy` is one of `fixed | linear | exponential` (see
[design-decisions.md](./design-decisions.md#retry-backoff-strategies) for the delay formulas).

## Jobs

| Method & path | Description |
|---|---|
| `GET /jobs?queueId=` (required) | Filterable: `&status=`, `&type=`, `&search=` |
| `POST /jobs` | Create a job (see below) |
| `POST /jobs/batch` | `{ queueId, name, jobs: [{name, payload, priority}, ...] }` |
| `GET /jobs/:id` | Fetch one |
| `GET /jobs/:id/executions` | Every attempt, oldest first |
| `GET /jobs/:id/logs` | Structured log lines for this job |
| `POST /jobs/:id/retry` | Requeue a `failed` / `dead_letter` / `cancelled` job |
| `POST /jobs/:id/cancel` | Cancel a job that hasn't finished |

`POST /jobs` body — shape depends on `type`:
```jsonc
// immediate — runnable as soon as a worker claims it
{ "queueId": "uuid", "name": "send_email", "type": "immediate", "payload": { "to": "a@b.com" } }

// delayed — runnable after delaySeconds
{ "queueId": "uuid", "name": "send_email", "type": "delayed", "delaySeconds": 300, "payload": {} }

// scheduled — runnable at an explicit timestamp
{ "queueId": "uuid", "name": "generate_report", "type": "scheduled", "runAt": "2026-08-01T00:00:00Z" }

// recurring — fires on a cron schedule; the job row reschedules itself after each run
{ "queueId": "uuid", "name": "generate_report", "type": "recurring", "cronExpression": "0 * * * *", "timezone": "UTC" }
```
Optional on any type: `priority` (int, higher runs first), `idempotencyKey` (creating a job with a
key already used in that queue returns the existing job instead of a duplicate),
`retryPolicyId` / `maxRetries` (override the queue's default).

## Workers

These are the endpoints the worker service itself calls — see
[`server/workers/worker.js`](../server/workers/worker.js) for the reference client.

| Method & path | Description |
|---|---|
| `GET /workers` | List every worker that has ever registered |
| `POST /workers/register` | `{ name, hostname?, concurrency?, queueIds? }` |
| `POST /workers/:id/heartbeat` | `{ currentLoad, status? }` — call periodically |
| `POST /workers/:id/shutdown` | Mark offline (graceful drain) |
| `POST /workers/:id/claim` | `{ limit }` → atomically claims up to `limit` runnable jobs |
| `POST /workers/:id/jobs/:jobId/start` | Records the start of an execution attempt |
| `POST /workers/:id/jobs/:jobId/complete` | `{ result }` → marks completed (or reschedules if recurring) |
| `POST /workers/:id/jobs/:jobId/fail` | `{ error: { message, stack } }` → retry or DLQ |
| `POST /workers/:id/jobs/:jobId/log` | `{ level, message, metadata? }` → structured log line |

## Dead letter queue

| Method & path | Description |
|---|---|
| `GET /dlq?queueId=` (required) | Paginated list of permanently-failed jobs |
| `POST /dlq/:id/replay` | Requeues the job and marks the entry replayed |

## Dashboard

| Method & path | Description |
|---|---|
| `GET /dashboard/overview?projectId=` | Queue list, worker list, status counts, DLQ count, avg duration, 24h completed/failed, hourly throughput |

---

## Example: end-to-end curl walkthrough

```bash
# Register (also creates a personal organization)
TOKEN=$(curl -s -X POST localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"a@b.com","password":"password123","name":"Ada"}' | jq -r .token)

ORG=$(curl -s localhost:3000/api/organizations -H "Authorization: Bearer $TOKEN" | jq -r '.data[0].id')

PROJECT=$(curl -s -X POST localhost:3000/api/projects -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"name\":\"my-project\",\"organizationId\":\"$ORG\"}" | jq -r .data.id)

QUEUE=$(curl -s -X POST localhost:3000/api/queues -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"projectId\":\"$PROJECT\",\"name\":\"emails\",\"concurrencyLimit\":10}" | jq -r .data.id)

curl -s -X POST localhost:3000/api/jobs -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"queueId\":\"$QUEUE\",\"name\":\"send_email\",\"type\":\"immediate\",\"payload\":{\"to\":\"x@y.com\"}}"
```

Then, in another terminal: `npm run worker` (with `WORKER_EMAIL`/`WORKER_PASSWORD` in `.env`
matching an account) will pick the job up within one poll interval.
