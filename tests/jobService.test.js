const { v4: uuidv4 } = require('uuid');
const { migrate } = require('../server/db/migrate');
const { run, get, all } = require('../server/db/connection');
const jobService = require('../server/services/jobService');

migrate();

function makeQueue({ concurrencyLimit = 5, retryPolicy = { strategy: 'fixed', base_delay_ms: 100, max_delay_ms: 5000, max_retries: 2 } } = {}) {
  const userId = uuidv4();
  const orgId = uuidv4();
  const projectId = uuidv4();
  const queueId = uuidv4();
  const policyId = uuidv4();
  const now = new Date().toISOString();

  run(`INSERT INTO users (id, email, password_hash, name) VALUES (:id, :email, 'x', 'Test User')`,
    { ':id': userId, ':email': `${uuidv4()}@test.com` });
  run(`INSERT INTO organizations (id, name, owner_id) VALUES (:id, 'org', :owner)`, { ':id': orgId, ':owner': userId });
  run(`INSERT INTO projects (id, organization_id, name, created_by) VALUES (:id, :org, 'proj', :user)`,
    { ':id': projectId, ':org': orgId, ':user': userId });
  run(`INSERT INTO retry_policies (id, name, strategy, base_delay_ms, max_delay_ms, max_retries)
       VALUES (:id, 'p', :strategy, :base, :max_delay, :max_retries)`, {
    ':id': policyId, ':strategy': retryPolicy.strategy, ':base': retryPolicy.base_delay_ms,
    ':max_delay': retryPolicy.max_delay_ms, ':max_retries': retryPolicy.max_retries,
  });
  run(`INSERT INTO queues (id, project_id, name, concurrency_limit, retry_policy_id, status)
       VALUES (:id, :pid, :name, :cl, :policy, 'active')`, {
    ':id': queueId, ':pid': projectId, ':name': `queue-${queueId.slice(0, 6)}`, ':cl': concurrencyLimit, ':policy': policyId,
  });

  return get('SELECT * FROM queues WHERE id = :id', { ':id': queueId });
}

function makeWorker(queueIds = null) {
  const id = uuidv4();
  run(`INSERT INTO workers (id, name, status, concurrency, current_load, queues, last_heartbeat_at)
       VALUES (:id, :name, 'idle', 4, 0, :queues, :now)`, {
    ':id': id, ':name': `w-${id.slice(0, 6)}`, ':queues': queueIds ? JSON.stringify(queueIds) : null,
    ':now': new Date().toISOString(),
  });
  return get('SELECT * FROM workers WHERE id = :id', { ':id': id });
}

describe('jobService.createJob', () => {
  test('immediate jobs are queued and runnable now', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'test', type: 'immediate' }, null);
    expect(job.status).toBe('queued');
    expect(new Date(job.run_at).getTime()).toBeLessThanOrEqual(Date.now());
  });

  test('delayed jobs are scheduled for the future', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'test', type: 'delayed', delaySeconds: 60 }, null);
    expect(job.status).toBe('scheduled');
    expect(new Date(job.run_at).getTime()).toBeGreaterThan(Date.now() + 50000);
  });

  test('delayed jobs without delaySeconds are rejected', () => {
    const queue = makeQueue();
    expect(() => jobService.createJob(queue, { name: 'test', type: 'delayed' }, null)).toThrow();
  });

  test('recurring jobs compute next_run_at from the cron expression', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'cron-job', type: 'recurring', cronExpression: '* * * * *' }, null);
    expect(job.status).toBe('scheduled');
    expect(job.next_run_at).toBeTruthy();
  });

  test('invalid cron expressions are rejected', () => {
    const queue = makeQueue();
    expect(() => jobService.createJob(queue, { name: 'x', type: 'recurring', cronExpression: 'not-a-cron' }, null)).toThrow();
  });

  test('idempotency key returns the existing job instead of creating a duplicate', () => {
    const queue = makeQueue();
    const first = jobService.createJob(queue, { name: 'idem', type: 'immediate', idempotencyKey: 'abc123' }, null);
    const second = jobService.createJob(queue, { name: 'idem', type: 'immediate', idempotencyKey: 'abc123' }, null);
    expect(second.id).toBe(first.id);
    const count = get(`SELECT COUNT(*) AS c FROM jobs WHERE idempotency_key = 'abc123'`).c;
    expect(count).toBe(1);
  });

  test('createBatch creates a batch row and tags every job with batch_id', () => {
    const queue = makeQueue();
    const batch = jobService.createBatch(queue, {
      name: 'my-batch',
      jobs: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
    }, null);
    expect(batch.jobs).toHaveLength(3);
    for (const job of batch.jobs) expect(job.batch_id).toBe(batch.id);
  });
});

describe('jobService.claimJobs — atomicity & correctness', () => {
  test('a claimed job cannot be claimed again by a second worker', () => {
    const queue = makeQueue({ concurrencyLimit: 10 });
    jobService.createJob(queue, { name: 'solo-job', type: 'immediate' }, null);

    const workerA = makeWorker([queue.id]);
    const workerB = makeWorker([queue.id]);

    const claimedByA = jobService.claimJobs(workerA, 5);
    const claimedByB = jobService.claimJobs(workerB, 5);

    expect(claimedByA).toHaveLength(1);
    expect(claimedByB).toHaveLength(0); // nothing left for B — no duplicate execution
  });

  test('respects queue concurrency_limit across multiple claim calls', () => {
    const queue = makeQueue({ concurrencyLimit: 2 });
    for (let i = 0; i < 5; i++) jobService.createJob(queue, { name: `job-${i}`, type: 'immediate' }, null);

    const worker = makeWorker([queue.id]);
    const firstClaim = jobService.claimJobs(worker, 10); // asks for 10, but capacity is 2
    expect(firstClaim).toHaveLength(2);

    // The 2 claimed jobs are now 'claimed' (in-flight), so no more capacity remains
    // until they complete — the queue's concurrency_limit is respected even though
    // 3 more queued jobs exist.
    const secondClaim = jobService.claimJobs(worker, 10);
    expect(secondClaim).toHaveLength(0);
  });

  test('claims higher-priority jobs first', () => {
    const queue = makeQueue({ concurrencyLimit: 10 });
    jobService.createJob(queue, { name: 'low', type: 'immediate', priority: 1 }, null);
    jobService.createJob(queue, { name: 'high', type: 'immediate', priority: 10 }, null);
    jobService.createJob(queue, { name: 'mid', type: 'immediate', priority: 5 }, null);

    const worker = makeWorker([queue.id]);
    const claimed = jobService.claimJobs(worker, 1);
    expect(claimed[0].name).toBe('high');
  });

  test('does not claim jobs whose run_at is in the future', () => {
    const queue = makeQueue({ concurrencyLimit: 10 });
    jobService.createJob(queue, { name: 'future', type: 'delayed', delaySeconds: 3600 }, null);

    const worker = makeWorker([queue.id]);
    const claimed = jobService.claimJobs(worker, 10);
    expect(claimed).toHaveLength(0);
  });

  test('does not claim jobs from a paused queue', () => {
    const queue = makeQueue({ concurrencyLimit: 10 });
    jobService.createJob(queue, { name: 'paused-job', type: 'immediate' }, null);
    run(`UPDATE queues SET status = 'paused' WHERE id = :id`, { ':id': queue.id });

    const worker = makeWorker([queue.id]);
    const claimed = jobService.claimJobs(worker, 10);
    expect(claimed).toHaveLength(0);
  });

  test('a worker scoped to specific queues only claims from those queues', () => {
    const queueA = makeQueue({ concurrencyLimit: 10 });
    const queueB = makeQueue({ concurrencyLimit: 10 });
    jobService.createJob(queueA, { name: 'a-job', type: 'immediate' }, null);
    jobService.createJob(queueB, { name: 'b-job', type: 'immediate' }, null);

    const worker = makeWorker([queueA.id]);
    const claimed = jobService.claimJobs(worker, 10);
    expect(claimed).toHaveLength(1);
    expect(claimed[0].name).toBe('a-job');
  });
});

describe('jobService lifecycle: start -> complete / fail -> retry -> DLQ', () => {
  test('completeExecution marks the job completed and records the execution', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'ok-job', type: 'immediate' }, null);
    const worker = makeWorker([queue.id]);
    const [claimed] = jobService.claimJobs(worker, 1);
    const execution = jobService.startExecution(claimed, worker);
    const completed = jobService.completeExecution(claimed, execution, { ok: true });

    expect(completed.status).toBe('completed');
    const executions = all('SELECT * FROM job_executions WHERE job_id = :id', { ':id': job.id });
    expect(executions).toHaveLength(1);
    expect(executions[0].status).toBe('completed');
  });

  test('failExecution schedules a retry when attempts remain', () => {
    const queue = makeQueue({ retryPolicy: { strategy: 'fixed', base_delay_ms: 100, max_delay_ms: 5000, max_retries: 3 } });
    const job = jobService.createJob(queue, { name: 'flaky', type: 'immediate' }, null);
    const worker = makeWorker([queue.id]);
    const [claimed] = jobService.claimJobs(worker, 1);
    const execution = jobService.startExecution(claimed, worker);
    const failed = jobService.failExecution(claimed, execution, new Error('boom'));

    expect(failed.status).toBe('retrying');
    expect(failed.retry_count).toBe(1);
    expect(new Date(failed.run_at).getTime()).toBeGreaterThan(Date.now() - 1000);
  });

  test('job moves to dead_letter after exhausting max_retries, and a DLQ entry is created', () => {
    const queue = makeQueue({ retryPolicy: { strategy: 'fixed', base_delay_ms: 10, max_delay_ms: 100, max_retries: 1 } });
    let job = jobService.createJob(queue, { name: 'doomed', type: 'immediate' }, null);
    const worker = makeWorker([queue.id]);

    // Attempt 1: fails, retry scheduled (max_retries=1 means one retry allowed after the first failure)
    let [claimed] = jobService.claimJobs(worker, 1);
    let execution = jobService.startExecution(claimed, worker);
    job = jobService.failExecution(claimed, execution, new Error('fail 1'));
    expect(job.status).toBe('retrying');

    // Attempt 2: fails again, retries exhausted -> DLQ
    run(`UPDATE jobs SET run_at = :now WHERE id = :id`, { ':now': new Date().toISOString(), ':id': job.id }); // make immediately claimable
    [claimed] = jobService.claimJobs(worker, 1);
    execution = jobService.startExecution(claimed, worker);
    job = jobService.failExecution(claimed, execution, new Error('fail 2'));

    expect(job.status).toBe('dead_letter');
    const dlq = get('SELECT * FROM dead_letter_entries WHERE job_id = :id', { ':id': job.id });
    expect(dlq).toBeTruthy();
    expect(dlq.attempt_count).toBe(2);
  });

  test('retryJob requeues a dead-lettered job and marks the DLQ entry replayed', () => {
    const queue = makeQueue({ retryPolicy: { strategy: 'fixed', base_delay_ms: 10, max_delay_ms: 100, max_retries: 0 } });
    let job = jobService.createJob(queue, { name: 'doomed2', type: 'immediate' }, null);
    const worker = makeWorker([queue.id]);

    let [claimed] = jobService.claimJobs(worker, 1);
    let execution = jobService.startExecution(claimed, worker);
    job = jobService.failExecution(claimed, execution, new Error('dead on arrival'));
    expect(job.status).toBe('dead_letter');

    const replayed = jobService.retryJob(job);
    expect(replayed.status).toBe('queued');

    const dlqEntry = get('SELECT * FROM dead_letter_entries WHERE job_id = :id', { ':id': job.id });
    expect(dlqEntry.replayed_at).toBeTruthy();
  });

  test('recurring jobs reschedule themselves instead of completing permanently', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'cron', type: 'recurring', cronExpression: '* * * * *' }, null);
    // The cron's first next_run_at is up to a minute in the future; force it
    // claimable now so the test doesn't need to sleep for a real minute.
    run(`UPDATE jobs SET run_at = :now WHERE id = :id`, { ':now': new Date().toISOString(), ':id': job.id });

    const worker = makeWorker([queue.id]);
    const [claimed] = jobService.claimJobs(worker, 1);
    const execution = jobService.startExecution(claimed, worker);
    const result = jobService.completeExecution(claimed, execution, { done: true });

    expect(result.status).toBe('scheduled');
    expect(result.next_run_at).toBeTruthy();
    expect(result.completed_at).toBeNull();
  });

  test('cancelJob rejects cancelling an already-completed job', () => {
    const queue = makeQueue();
    const job = jobService.createJob(queue, { name: 'done-job', type: 'immediate' }, null);
    const worker = makeWorker([queue.id]);
    const [claimed] = jobService.claimJobs(worker, 1);
    const execution = jobService.startExecution(claimed, worker);
    const completed = jobService.completeExecution(claimed, execution, {});

    expect(() => jobService.cancelJob(completed)).toThrow();
  });
});
