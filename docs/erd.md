# Entity-relationship diagram

This mirrors [`server/db/schema.sql`](../server/db/schema.sql) exactly. Paste the block below into
[mermaid.live](https://mermaid.live) or any Markdown renderer that supports Mermaid (GitHub does)
to view it rendered.

```mermaid
erDiagram
  USERS ||--o{ ORGANIZATION_MEMBERS : belongs_to
  ORGANIZATIONS ||--o{ ORGANIZATION_MEMBERS : has
  ORGANIZATIONS ||--o{ PROJECTS : owns
  USERS ||--o{ PROJECTS : creates
  PROJECTS ||--o{ QUEUES : contains
  RETRY_POLICIES ||--o{ QUEUES : "default policy for"
  RETRY_POLICIES ||--o{ JOBS : "override policy for"
  QUEUES ||--o{ JOBS : contains
  QUEUES ||--o{ BATCHES : contains
  BATCHES ||--o{ JOBS : groups
  JOBS ||--o{ JOB_EXECUTIONS : has
  JOBS ||--o{ JOB_LOGS : has
  JOB_EXECUTIONS ||--o{ JOB_LOGS : has
  WORKERS ||--o{ JOB_EXECUTIONS : executes
  WORKERS ||--o{ WORKER_HEARTBEATS : reports
  JOBS ||--o{ DEAD_LETTER_ENTRIES : "moves to"
  QUEUES ||--o{ DEAD_LETTER_ENTRIES : contains

  USERS {
    text id PK
    text email
    text password_hash
    text name
  }
  ORGANIZATIONS {
    text id PK
    text name
    text owner_id FK
  }
  ORGANIZATION_MEMBERS {
    text organization_id FK
    text user_id FK
    text role
  }
  PROJECTS {
    text id PK
    text organization_id FK
    text name
    text created_by FK
  }
  RETRY_POLICIES {
    text id PK
    text strategy
    int base_delay_ms
    int max_delay_ms
    int max_retries
  }
  QUEUES {
    text id PK
    text project_id FK
    text name
    int priority
    int concurrency_limit
    text retry_policy_id FK
    text status
  }
  BATCHES {
    text id PK
    text queue_id FK
    text name
    int total_jobs
  }
  JOBS {
    text id PK
    text queue_id FK
    text batch_id FK
    text type
    text name
    text payload
    text status
    int priority
    text run_at
    text cron_expression
    text next_run_at
    text retry_policy_id FK
    int retry_count
    text claimed_by FK
  }
  JOB_EXECUTIONS {
    text id PK
    text job_id FK
    text worker_id FK
    int attempt_number
    text status
    text error_message
    int duration_ms
  }
  JOB_LOGS {
    text id PK
    text job_id FK
    text execution_id FK
    text level
    text message
  }
  WORKERS {
    text id PK
    text name
    text status
    int concurrency
    int current_load
    text last_heartbeat_at
  }
  WORKER_HEARTBEATS {
    text id PK
    text worker_id FK
    text status
    int current_load
  }
  DEAD_LETTER_ENTRIES {
    text id PK
    text job_id FK
    text queue_id FK
    text reason
    int attempt_count
    text replayed_at
  }
```

## Notes on the model

- **Every primary key is a `TEXT` UUID.** Any node (API server or worker) can generate an ID
  client-side with no round trip and no collision risk, which matters once there's more than one
  API instance behind a load balancer.
- **`jobs` is one table for five job types** (`immediate`, `delayed`, `scheduled`, `recurring`,
  `batch`), discriminated by the `type` column, rather than five near-identical tables. A recurring
  job is a single durable row whose `next_run_at` is advanced on every firing — see
  [design-decisions.md](./design-decisions.md#one-jobs-table-not-five) for the reasoning.
- **`job_executions` is append-only**, one row per attempt. This is what lets the dashboard show
  "attempt 3 of 5, previous 2 failed with X" instead of only the latest outcome.
- **`dead_letter_entries` snapshots the payload** at time of death, independent of the live `jobs`
  row, so an operator can inspect exactly what was being processed even if the job is later edited
  or the retry policy changes.
