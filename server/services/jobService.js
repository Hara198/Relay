const { v4: uuidv4 } = require('uuid');
const parser = require('cron-parser');
const { db, run, get, all, transaction } = require('../db/connection');
const { computeRetryDelayMs, nextRunAtFromDelay } = require('../utils/retryStrategy');
const { NotFound, BadRequest, Conflict } = require('../utils/errors');

const DEFAULT_RETRY_POLICY = {
  strategy: 'exponential',
  base_delay_ms: 1000,
  max_delay_ms: 3600000,
  max_retries: 5,
};

function now() {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

/**
 * Creates a job. `type` determines how run_at / next_run_at / status are seeded:
 *  - immediate: runnable now
 *  - delayed:   runnable after `delaySeconds`
 *  - scheduled: runnable at an explicit `runAt` timestamp
 *  - recurring: seeds next_run_at from a cron expression; the worker advances
 *               next_run_at and spawns executions each time it fires
 *  - batch:     same as immediate/delayed/scheduled but tagged with a batch_id
 */
function createJob(queue, input, userId) {
  const {
    name, payload = {}, type = 'immediate', priority = 0,
    delaySeconds, runAt, cronExpression, timezone = 'UTC',
    retryPolicyId, maxRetries, batchId, idempotencyKey,
  } = input;

  if (!name) throw BadRequest('Job name is required');

  if (idempotencyKey) {
    const existing = get(
      'SELECT * FROM jobs WHERE queue_id = :qid AND idempotency_key = :key',
      { ':qid': queue.id, ':key': idempotencyKey },
    );
    if (existing) return existing;
  }

  let status = 'queued';
  let run_at = now();
  let next_run_at = null;

  if (type === 'delayed') {
    if (!delaySeconds || delaySeconds <= 0) throw BadRequest('delaySeconds is required for delayed jobs');
    run_at = new Date(Date.now() + delaySeconds * 1000).toISOString();
    status = 'scheduled';
  } else if (type === 'scheduled') {
    if (!runAt) throw BadRequest('runAt is required for scheduled jobs');
    run_at = new Date(runAt).toISOString();
    status = 'scheduled';
  } else if (type === 'recurring') {
    if (!cronExpression) throw BadRequest('cronExpression is required for recurring jobs');
    try {
      const interval = parser.parseExpression(cronExpression, { tz: timezone });
      next_run_at = interval.next().toISOString();
    } catch (e) {
      throw BadRequest(`Invalid cron expression: ${e.message}`);
    }
    run_at = next_run_at;
    status = 'scheduled';
  } else if (type === 'batch') {
    if (!batchId) throw BadRequest('batchId is required for batch jobs');
    status = 'queued';
  }

  const id = uuidv4();
  run(`
    INSERT INTO jobs (id, queue_id, batch_id, type, name, payload, status, priority,
                       idempotency_key, run_at, cron_expression, next_run_at, timezone,
                       retry_policy_id, max_retries, created_by, created_at, updated_at)
    VALUES (:id, :queue_id, :batch_id, :type, :name, :payload, :status, :priority,
            :idempotency_key, :run_at, :cron_expression, :next_run_at, :timezone,
            :retry_policy_id, :max_retries, :created_by, :created_at, :updated_at)
  `, {
    ':id': id,
    ':queue_id': queue.id,
    ':batch_id': batchId || null,
    ':type': type,
    ':name': name,
    ':payload': JSON.stringify(payload),
    ':status': status,
    ':priority': priority,
    ':idempotency_key': idempotencyKey || null,
    ':run_at': run_at,
    ':cron_expression': cronExpression || null,
    ':next_run_at': next_run_at,
    ':timezone': timezone,
    ':retry_policy_id': retryPolicyId || queue.retry_policy_id || null,
    ':max_retries': maxRetries ?? null,
    ':created_by': userId || null,
    ':created_at': now(),
    ':updated_at': now(),
  });

  return get('SELECT * FROM jobs WHERE id = :id', { ':id': id });
}

function createBatch(queue, { name, jobs }, userId) {
  if (!Array.isArray(jobs) || jobs.length === 0) throw BadRequest('jobs[] must be a non-empty array');

  return transaction(() => {
    const batchId = uuidv4();
    run(`INSERT INTO batches (id, queue_id, name, total_jobs, created_by, created_at)
         VALUES (:id, :queue_id, :name, :total_jobs, :created_by, :created_at)`, {
      ':id': batchId,
      ':queue_id': queue.id,
      ':name': name || `batch-${batchId.slice(0, 8)}`,
      ':total_jobs': jobs.length,
      ':created_by': userId || null,
      ':created_at': now(),
    });

    const createdJobs = jobs.map((j) => createJob(queue, { ...j, type: 'batch', batchId }, userId));
    return { id: batchId, name, totalJobs: jobs.length, jobs: createdJobs };
  });
}

// ---------------------------------------------------------------------------
// Atomic claiming — the core correctness guarantee of the scheduler
// ---------------------------------------------------------------------------

/**
 * Atomically claims up to `limit` runnable jobs for `worker` across the
 * queues it's allowed to poll, respecting each queue's concurrency_limit.
 *
 * Correctness: the whole operation runs inside a single BEGIN IMMEDIATE
 * transaction (see db/connection.js), which takes SQLite's write lock before
 * any row is read. Two worker processes calling claimJobs concurrently are
 * serialized by SQLite itself — the second worker's transaction blocks until
 * the first commits, and by then the jobs the first worker claimed are no
 * longer 'queued'/'scheduled', so the second worker cannot select them too.
 * This is what prevents duplicate execution of the same job by two workers.
 */
function claimJobs(worker, limit = 1) {
  return transaction(() => {
    const queueFilter = worker.queues ? JSON.parse(worker.queues) : null;

    const activeQueues = all(`SELECT * FROM queues WHERE status = 'active'`)
      .filter((q) => !queueFilter || queueFilter.includes(q.id));

    if (activeQueues.length === 0) return [];

    const claimed = [];
    const nowIso = now();

    for (const queue of activeQueues) {
      if (claimed.length >= limit) break;

      const runningCount = get(
        `SELECT COUNT(*) AS c FROM jobs WHERE queue_id = :qid AND status IN ('claimed','running')`,
        { ':qid': queue.id },
      ).c;
      const capacity = Math.max(0, queue.concurrency_limit - runningCount);
      if (capacity === 0) continue;

      const wantFromThisQueue = Math.min(capacity, limit - claimed.length);

      const candidates = all(`
        SELECT * FROM jobs
        WHERE queue_id = :qid
          AND status IN ('queued','scheduled','retrying')
          AND (run_at IS NULL OR run_at <= :now)
        ORDER BY priority DESC, run_at ASC, created_at ASC
        LIMIT :n
      `, { ':qid': queue.id, ':now': nowIso, ':n': wantFromThisQueue });

      for (const job of candidates) {
        run(`
          UPDATE jobs SET status = 'claimed', claimed_by = :worker_id, claimed_at = :now, updated_at = :now
          WHERE id = :id AND status IN ('queued','scheduled','retrying')
        `, { ':worker_id': worker.id, ':now': nowIso, ':id': job.id });

        // Guard against a race within the same worker's candidate set (defensive;
        // the outer transaction already prevents cross-worker races).
        const confirmed = get('SELECT * FROM jobs WHERE id = :id AND claimed_by = :wid', { ':id': job.id, ':wid': worker.id });
        if (confirmed) claimed.push(confirmed);
      }
    }

    if (claimed.length > 0) {
      run(`UPDATE workers SET status = 'busy', current_load = current_load + :n WHERE id = :id`,
        { ':n': claimed.length, ':id': worker.id });
    }

    return claimed;
  });
}

// ---------------------------------------------------------------------------
// Lifecycle transitions
// ---------------------------------------------------------------------------

function startExecution(job, worker) {
  return transaction(() => {
    const attemptNumber = job.retry_count + 1;
    const executionId = uuidv4();

    run(`UPDATE jobs SET status = 'running', started_at = :now, updated_at = :now WHERE id = :id`,
      { ':now': now(), ':id': job.id });

    run(`
      INSERT INTO job_executions (id, job_id, worker_id, attempt_number, status, started_at)
      VALUES (:id, :job_id, :worker_id, :attempt, 'running', :now)
    `, { ':id': executionId, ':job_id': job.id, ':worker_id': worker.id, ':attempt': attemptNumber, ':now': now() });

    return get('SELECT * FROM job_executions WHERE id = :id', { ':id': executionId });
  });
}

function logForJob(jobId, executionId, level, message, metadata = null) {
  run(`
    INSERT INTO job_logs (id, job_id, execution_id, level, message, metadata, created_at)
    VALUES (:id, :job_id, :execution_id, :level, :message, :metadata, :now)
  `, {
    ':id': uuidv4(), ':job_id': jobId, ':execution_id': executionId, ':level': level,
    ':message': message, ':metadata': metadata ? JSON.stringify(metadata) : null, ':now': now(),
  });
}

function completeExecution(job, execution, result) {
  return transaction(() => {
    const nowIso = now();
    const startedMs = new Date(execution.started_at).getTime();
    const duration = Date.now() - startedMs;

    run(`
      UPDATE job_executions SET status = 'completed', result = :result, finished_at = :now, duration_ms = :dur
      WHERE id = :id
    `, { ':result': JSON.stringify(result ?? null), ':now': nowIso, ':dur': duration, ':id': execution.id });

    let nextStatus = 'completed';
    let nextRunAt = null;
    let nextRunAtField = null;

    if (job.type === 'recurring') {
      // Recurring jobs never "complete" permanently — reschedule the next firing.
      try {
        const interval = parser.parseExpression(job.cron_expression, { tz: job.timezone || 'UTC' });
        nextRunAt = interval.next().toISOString();
        nextStatus = 'scheduled';
        nextRunAtField = nextRunAt;
      } catch (e) {
        nextStatus = 'completed'; // cron became invalid; stop recurring
      }
    }

    run(`
      UPDATE jobs SET status = :status, completed_at = :completed_at, updated_at = :now,
                       claimed_by = NULL, claimed_at = NULL,
                       run_at = COALESCE(:run_at, run_at), next_run_at = :next_run_at
      WHERE id = :id
    `, {
      ':status': nextStatus,
      ':completed_at': job.type === 'recurring' ? null : nowIso,
      ':now': nowIso,
      ':run_at': nextRunAt,
      ':next_run_at': nextRunAtField,
      ':id': job.id,
    });

    run(`UPDATE workers SET current_load = MAX(0, current_load - 1) WHERE id = :id`, { ':id': execution.worker_id });

    return get('SELECT * FROM jobs WHERE id = :id', { ':id': job.id });
  });
}

/**
 * Handles a failed execution: records the failure, then either schedules a
 * retry (status='retrying', run_at pushed out per the retry policy) or, once
 * max_retries is exhausted, moves the job to the Dead Letter Queue.
 */
function failExecution(job, execution, error) {
  return transaction(() => {
    const nowIso = now();
    const startedMs = new Date(execution.started_at).getTime();
    const duration = Date.now() - startedMs;

    run(`
      UPDATE job_executions SET status = 'failed', error_message = :msg, error_stack = :stack,
                                 finished_at = :now, duration_ms = :dur
      WHERE id = :id
    `, {
      ':msg': String(error?.message || error || 'Unknown error'),
      ':stack': error?.stack || null,
      ':now': nowIso, ':dur': duration, ':id': execution.id,
    });

    const policy = job.retry_policy_id
      ? get('SELECT * FROM retry_policies WHERE id = :id', { ':id': job.retry_policy_id })
      : DEFAULT_RETRY_POLICY;

    const maxRetries = job.max_retries ?? policy.max_retries;
    const newRetryCount = job.retry_count + 1;

    run(`UPDATE workers SET current_load = MAX(0, current_load - 1) WHERE id = :id`, { ':id': execution.worker_id });

    if (newRetryCount > maxRetries) {
      // Exhausted — move to Dead Letter Queue.
      run(`
        UPDATE jobs SET status = 'dead_letter', retry_count = :rc, updated_at = :now,
                         claimed_by = NULL, claimed_at = NULL
        WHERE id = :id
      `, { ':rc': newRetryCount, ':now': nowIso, ':id': job.id });

      run(`
        INSERT INTO dead_letter_entries (id, job_id, queue_id, reason, payload_snapshot, attempt_count, failed_at)
        VALUES (:id, :job_id, :queue_id, :reason, :payload, :attempts, :now)
      `, {
        ':id': uuidv4(), ':job_id': job.id, ':queue_id': job.queue_id,
        ':reason': String(error?.message || error || 'Max retries exceeded'),
        ':payload': job.payload, ':attempts': newRetryCount, ':now': nowIso,
      });

      return get('SELECT * FROM jobs WHERE id = :id', { ':id': job.id });
    }

    const delayMs = computeRetryDelayMs(policy, newRetryCount);
    const nextRunAt = nextRunAtFromDelay(delayMs);

    run(`
      UPDATE jobs SET status = 'retrying', retry_count = :rc, run_at = :run_at, updated_at = :now,
                       claimed_by = NULL, claimed_at = NULL
      WHERE id = :id
    `, { ':rc': newRetryCount, ':run_at': nextRunAt, ':now': nowIso, ':id': job.id });

    return get('SELECT * FROM jobs WHERE id = :id', { ':id': job.id });
  });
}

// ---------------------------------------------------------------------------
// DLQ replay & manual retry
// ---------------------------------------------------------------------------

function retryJob(job) {
  if (!['failed', 'dead_letter', 'cancelled'].includes(job.status)) {
    throw Conflict(`Cannot retry a job in status '${job.status}'`);
  }
  return transaction(() => {
    run(`
      UPDATE jobs SET status = 'queued', run_at = :now, updated_at = :now, claimed_by = NULL, claimed_at = NULL
      WHERE id = :id
    `, { ':now': now(), ':id': job.id });

    const dlq = get('SELECT * FROM dead_letter_entries WHERE job_id = :id AND replayed_at IS NULL', { ':id': job.id });
    if (dlq) {
      run('UPDATE dead_letter_entries SET replayed_at = :now, replayed_job_id = :jid WHERE id = :id',
        { ':now': now(), ':jid': job.id, ':id': dlq.id });
    }
    return get('SELECT * FROM jobs WHERE id = :id', { ':id': job.id });
  });
}

function cancelJob(job) {
  if (['completed', 'dead_letter', 'cancelled'].includes(job.status)) {
    throw Conflict(`Cannot cancel a job in status '${job.status}'`);
  }
  run(`UPDATE jobs SET status = 'cancelled', updated_at = :now WHERE id = :id`, { ':now': now(), ':id': job.id });
  return get('SELECT * FROM jobs WHERE id = :id', { ':id': job.id });
}

module.exports = {
  createJob, createBatch, claimJobs, startExecution, completeExecution,
  failExecution, retryJob, cancelJob, logForJob, DEFAULT_RETRY_POLICY,
};
