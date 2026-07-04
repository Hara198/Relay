const request = require('supertest');
const { migrate } = require('../server/db/migrate');
const { createApp } = require('../server/app');

migrate();
const app = createApp();

async function registerAndLogin(emailSuffix) {
  const email = `apitest-${emailSuffix}-${Date.now()}@test.com`;
  const res = await request(app).post('/api/auth/register').send({ email, password: 'password123', name: 'API Tester' });
  return { token: res.body.token, user: res.body.user, orgId: res.body.defaultOrganizationId };
}

describe('Auth API', () => {
  test('register requires a valid email and an 8+ char password', async () => {
    const res = await request(app).post('/api/auth/register').send({ email: 'not-an-email', password: 'short', name: 'X' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  test('register then login succeeds and returns a JWT', async () => {
    const { token, user } = await registerAndLogin('login');
    expect(token).toBeTruthy();
    expect(user.email).toContain('apitest-login');
  });

  test('protected routes reject requests with no token', async () => {
    const res = await request(app).get('/api/projects');
    expect(res.status).toBe(401);
  });

  test('login with wrong password is rejected', async () => {
    const email = `apitest-wrongpw-${Date.now()}@test.com`;
    await request(app).post('/api/auth/register').send({ email, password: 'correctpass', name: 'X' });
    const res = await request(app).post('/api/auth/login').send({ email, password: 'wrongpass' });
    expect(res.status).toBe(401);
  });
});

describe('Projects, Queues, Jobs API', () => {
  let token; let orgId; let projectId; let queueId;

  beforeAll(async () => {
    ({ token, orgId } = await registerAndLogin('full-flow'));

    const projRes = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Integration Test Project', organizationId: orgId });
    projectId = projRes.body.data.id;

    const queueRes = await request(app).post('/api/queues').set('Authorization', `Bearer ${token}`)
      .send({ projectId, name: 'default', concurrencyLimit: 3, retryPolicy: { strategy: 'fixed', baseDelayMs: 100, maxRetries: 2 } });
    queueId = queueRes.body.data.id;
  });

  test('creating a project requires organization membership', async () => {
    const res = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Nope', organizationId: 'not-a-real-org' });
    expect(res.status).toBe(403);
  });

  test('creating a duplicate project name in the same org conflicts', async () => {
    const res = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Integration Test Project', organizationId: orgId });
    expect(res.status).toBe(409);
  });

  test('queue was created with the given concurrency limit and retry policy', async () => {
    const res = await request(app).get(`/api/queues/${queueId}`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.concurrency_limit).toBe(3);
    expect(res.body.data.retry_policy_id).toBeTruthy();
  });

  test('creates an immediate job', async () => {
    const res = await request(app).post('/api/jobs').set('Authorization', `Bearer ${token}`)
      .send({ queueId, name: 'send_email', type: 'immediate', payload: { to: 'a@b.com' } });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('queued');
  });

  test('rejects a job creation with an invalid type', async () => {
    const res = await request(app).post('/api/jobs').set('Authorization', `Bearer ${token}`)
      .send({ queueId, name: 'bad', type: 'not-a-type' });
    expect(res.status).toBe(400);
  });

  test('creates a batch of jobs', async () => {
    const res = await request(app).post('/api/jobs/batch').set('Authorization', `Bearer ${token}`)
      .send({ queueId, name: 'my-batch', jobs: [{ name: 'j1' }, { name: 'j2' }] });
    expect(res.status).toBe(201);
    expect(res.body.data.jobs).toHaveLength(2);
  });

  test('lists jobs for a queue with pagination metadata', async () => {
    const res = await request(app).get(`/api/jobs?queueId=${queueId}&limit=2&page=1`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeLessThanOrEqual(2);
    expect(res.body.meta).toMatchObject({ page: 1, limit: 2 });
    expect(res.body.meta.total).toBeGreaterThanOrEqual(3); // 1 immediate + 2 batch jobs created above
  });

  test('filters jobs by status', async () => {
    const res = await request(app).get(`/api/jobs?queueId=${queueId}&status=queued`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    for (const job of res.body.data) expect(job.status).toBe('queued');
  });

  test('pausing and resuming a queue toggles its status', async () => {
    const paused = await request(app).post(`/api/queues/${queueId}/pause`).set('Authorization', `Bearer ${token}`);
    expect(paused.body.data.status).toBe('paused');
    const resumed = await request(app).post(`/api/queues/${queueId}/resume`).set('Authorization', `Bearer ${token}`);
    expect(resumed.body.data.status).toBe('active');
  });

  test('a user cannot access another user\'s project', async () => {
    const other = await registerAndLogin('outsider');
    const res = await request(app).get(`/api/projects/${projectId}`).set('Authorization', `Bearer ${other.token}`);
    expect(res.status).toBe(403);
  });
});

describe('Worker claim/report cycle via HTTP', () => {
  let token; let orgId; let projectId; let queueId; let workerId;

  beforeAll(async () => {
    ({ token, orgId } = await registerAndLogin('worker-flow'));
    const projRes = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`)
      .send({ name: 'Worker Flow Project', organizationId: orgId });
    projectId = projRes.body.data.id;
    const queueRes = await request(app).post('/api/queues').set('Authorization', `Bearer ${token}`)
      .send({ projectId, name: 'wf-queue', concurrencyLimit: 5 });
    queueId = queueRes.body.data.id;

    const workerRes = await request(app).post('/api/workers/register').set('Authorization', `Bearer ${token}`)
      .send({ name: 'http-test-worker', concurrency: 2 });
    workerId = workerRes.body.data.id;
  });

  test('full cycle: create job -> claim -> start -> complete', async () => {
    const jobRes = await request(app).post('/api/jobs').set('Authorization', `Bearer ${token}`)
      .send({ queueId, name: 'unit-test-job', type: 'immediate' });
    const jobId = jobRes.body.data.id;

    const claimRes = await request(app).post(`/api/workers/${workerId}/claim`).set('Authorization', `Bearer ${token}`).send({ limit: 5 });
    expect(claimRes.body.data.map((j) => j.id)).toContain(jobId);

    await request(app).post(`/api/workers/${workerId}/jobs/${jobId}/start`).set('Authorization', `Bearer ${token}`);
    const completeRes = await request(app).post(`/api/workers/${workerId}/jobs/${jobId}/complete`)
      .set('Authorization', `Bearer ${token}`).send({ result: { ok: true } });

    expect(completeRes.body.data.status).toBe('completed');
  });

  test('heartbeat updates worker status and load', async () => {
    const res = await request(app).post(`/api/workers/${workerId}/heartbeat`).set('Authorization', `Bearer ${token}`)
      .send({ currentLoad: 2, status: 'busy' });
    expect(res.body.data.current_load).toBe(2);
    expect(res.body.data.status).toBe('busy');
  });
});
