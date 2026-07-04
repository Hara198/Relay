const express = require('express');
const { body } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const { run, get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { parsePagination, buildPageMeta } = require('../utils/pagination');
const { NotFound, Conflict } = require('../utils/errors');
const { assertOrgMember } = require('./projects');

const router = express.Router();
router.use(requireAuth);

function loadProjectForUser(projectId, userId) {
  const project = get('SELECT * FROM projects WHERE id = :id', { ':id': projectId });
  if (!project) throw NotFound('Project');
  assertOrgMember(userId, project.organization_id);
  return project;
}

function loadQueueForUser(queueId, userId) {
  const queue = get('SELECT * FROM queues WHERE id = :id', { ':id': queueId });
  if (!queue) throw NotFound('Queue');
  loadProjectForUser(queue.project_id, userId);
  return queue;
}

function upsertRetryPolicy(retryPolicy) {
  if (!retryPolicy) return null;
  const id = uuidv4();
  run(`INSERT INTO retry_policies (id, name, strategy, base_delay_ms, max_delay_ms, max_retries, created_at)
       VALUES (:id, :name, :strategy, :base, :max_delay, :max_retries, :now)`, {
    ':id': id,
    ':name': retryPolicy.name || `policy-${id.slice(0, 8)}`,
    ':strategy': retryPolicy.strategy || 'exponential',
    ':base': retryPolicy.baseDelayMs ?? 1000,
    ':max_delay': retryPolicy.maxDelayMs ?? 3600000,
    ':max_retries': retryPolicy.maxRetries ?? 5,
    ':now': new Date().toISOString(),
  });
  return id;
}

router.get('/', (req, res) => {
  const { projectId } = req.query;
  if (!projectId) throw NotFound('Project'); // projectId required to scope queues
  loadProjectForUser(projectId, req.user.id);

  const { page, limit, offset } = parsePagination(req.query);
  const total = get('SELECT COUNT(*) AS c FROM queues WHERE project_id = :pid', { ':pid': projectId }).c;
  const data = all(`SELECT * FROM queues WHERE project_id = :pid ORDER BY created_at DESC LIMIT :limit OFFSET :offset`,
    { ':pid': projectId, ':limit': limit, ':offset': offset });
  res.json({ data, meta: buildPageMeta({ page, limit }, total) });
});

router.post('/', validate([
  body('projectId').notEmpty(),
  body('name').trim().notEmpty(),
  body('priority').optional().isInt(),
  body('concurrencyLimit').optional().isInt({ min: 1 }),
]), (req, res) => {
  const project = loadProjectForUser(req.body.projectId, req.user.id);
  const existing = get('SELECT id FROM queues WHERE project_id = :pid AND name = :name',
    { ':pid': project.id, ':name': req.body.name });
  if (existing) throw Conflict('A queue with this name already exists in the project');

  const retryPolicyId = upsertRetryPolicy(req.body.retryPolicy);
  const id = uuidv4();
  const nowIso = new Date().toISOString();
  run(`
    INSERT INTO queues (id, project_id, name, priority, concurrency_limit, retry_policy_id, status, created_at, updated_at)
    VALUES (:id, :pid, :name, :priority, :concurrency, :retry_policy_id, 'active', :now, :now)
  `, {
    ':id': id, ':pid': project.id, ':name': req.body.name,
    ':priority': req.body.priority ?? 0, ':concurrency': req.body.concurrencyLimit ?? 5,
    ':retry_policy_id': retryPolicyId, ':now': nowIso,
  });
  res.status(201).json({ data: get('SELECT * FROM queues WHERE id = :id', { ':id': id }) });
});

router.get('/:id', (req, res) => {
  res.json({ data: loadQueueForUser(req.params.id, req.user.id) });
});

router.patch('/:id', validate([
  body('priority').optional().isInt(),
  body('concurrencyLimit').optional().isInt({ min: 1 }),
]), (req, res) => {
  const queue = loadQueueForUser(req.params.id, req.user.id);
  const retryPolicyId = req.body.retryPolicy ? upsertRetryPolicy(req.body.retryPolicy) : queue.retry_policy_id;

  run(`
    UPDATE queues SET name = :name, priority = :priority, concurrency_limit = :concurrency,
                       retry_policy_id = :retry_policy_id, updated_at = :now
    WHERE id = :id
  `, {
    ':name': req.body.name ?? queue.name,
    ':priority': req.body.priority ?? queue.priority,
    ':concurrency': req.body.concurrencyLimit ?? queue.concurrency_limit,
    ':retry_policy_id': retryPolicyId,
    ':now': new Date().toISOString(),
    ':id': queue.id,
  });
  res.json({ data: get('SELECT * FROM queues WHERE id = :id', { ':id': queue.id }) });
});

router.post('/:id/pause', (req, res) => {
  const queue = loadQueueForUser(req.params.id, req.user.id);
  run(`UPDATE queues SET status = 'paused', updated_at = :now WHERE id = :id`, { ':now': new Date().toISOString(), ':id': queue.id });
  res.json({ data: get('SELECT * FROM queues WHERE id = :id', { ':id': queue.id }) });
});

router.post('/:id/resume', (req, res) => {
  const queue = loadQueueForUser(req.params.id, req.user.id);
  run(`UPDATE queues SET status = 'active', updated_at = :now WHERE id = :id`, { ':now': new Date().toISOString(), ':id': queue.id });
  res.json({ data: get('SELECT * FROM queues WHERE id = :id', { ':id': queue.id }) });
});

router.get('/:id/stats', (req, res) => {
  const queue = loadQueueForUser(req.params.id, req.user.id);
  const statusCounts = all(`SELECT status, COUNT(*) AS count FROM jobs WHERE queue_id = :id GROUP BY status`,
    { ':id': queue.id });
  const avgDuration = get(`
    SELECT AVG(je.duration_ms) AS avg_ms FROM job_executions je
    JOIN jobs j ON j.id = je.job_id
    WHERE j.queue_id = :id AND je.status = 'completed'
  `, { ':id': queue.id });
  const throughput24h = get(`
    SELECT COUNT(*) AS c FROM job_executions je
    JOIN jobs j ON j.id = je.job_id
    WHERE j.queue_id = :id AND je.status = 'completed' AND je.finished_at >= datetime('now', '-1 day')
  `, { ':id': queue.id });

  res.json({
    data: {
      queueId: queue.id,
      statusCounts: Object.fromEntries(statusCounts.map((s) => [s.status, s.count])),
      avgDurationMs: avgDuration?.avg_ms || null,
      completedLast24h: throughput24h.c,
    },
  });
});

router.delete('/:id', (req, res) => {
  const queue = loadQueueForUser(req.params.id, req.user.id);
  run('DELETE FROM queues WHERE id = :id', { ':id': queue.id });
  res.status(204).send();
});

module.exports = { router, loadQueueForUser, loadProjectForUser };
