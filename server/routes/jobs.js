const express = require('express');
const { body, query } = require('express-validator');
const { get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { parsePagination, buildPageMeta } = require('../utils/pagination');
const { NotFound } = require('../utils/errors');
const { loadQueueForUser } = require('./queues');
const jobService = require('../services/jobService');

const router = express.Router();
router.use(requireAuth);

function loadJobForUser(jobId, userId) {
  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': jobId });
  if (!job) throw NotFound('Job');
  loadQueueForUser(job.queue_id, userId); // enforces access + existence of the parent queue
  return job;
}

// ---- List jobs (filterable, paginated) ------------------------------------
router.get('/', validate([
  query('queueId').notEmpty().withMessage('queueId is required'),
  query('status').optional(),
  query('type').optional(),
]), (req, res) => {
  const queue = loadQueueForUser(req.query.queueId, req.user.id);
  const { page, limit, offset } = parsePagination(req.query);

  let where = 'queue_id = :qid';
  const countParams = { ':qid': queue.id };

  if (req.query.status) { where += ' AND status = :status'; countParams[':status'] = req.query.status; }
  if (req.query.type) { where += ' AND type = :type'; countParams[':type'] = req.query.type; }
  if (req.query.search) { where += ' AND name LIKE :search'; countParams[':search'] = `%${req.query.search}%`; }
  const listParams = { ...countParams, ':limit': limit, ':offset': offset };

  const total = get(`SELECT COUNT(*) AS c FROM jobs WHERE ${where}`, countParams).c;
  const data = all(`
    SELECT * FROM jobs WHERE ${where}
    ORDER BY created_at DESC LIMIT :limit OFFSET :offset
  `, listParams);

  res.json({ data, meta: buildPageMeta({ page, limit }, total) });
});

// ---- Create a job -----------------------------------------------------------
router.post('/', validate([
  body('queueId').notEmpty(),
  body('name').trim().notEmpty(),
  body('type').isIn(['immediate', 'delayed', 'scheduled', 'recurring', 'batch']),
]), (req, res) => {
  const queue = loadQueueForUser(req.body.queueId, req.user.id);
  const job = jobService.createJob(queue, req.body, req.user.id);
  res.status(201).json({ data: job });
});

// ---- Create a batch of jobs -------------------------------------------------
router.post('/batch', validate([
  body('queueId').notEmpty(),
  body('jobs').isArray({ min: 1 }),
]), (req, res) => {
  const queue = loadQueueForUser(req.body.queueId, req.user.id);
  const batch = jobService.createBatch(queue, req.body, req.user.id);
  res.status(201).json({ data: batch });
});

router.get('/:id', (req, res) => {
  res.json({ data: loadJobForUser(req.params.id, req.user.id) });
});

router.get('/:id/executions', (req, res) => {
  const job = loadJobForUser(req.params.id, req.user.id);
  const executions = all('SELECT * FROM job_executions WHERE job_id = :id ORDER BY attempt_number ASC', { ':id': job.id });
  res.json({ data: executions });
});

router.get('/:id/logs', (req, res) => {
  const job = loadJobForUser(req.params.id, req.user.id);
  const logs = all('SELECT * FROM job_logs WHERE job_id = :id ORDER BY created_at ASC', { ':id': job.id });
  res.json({ data: logs });
});

router.post('/:id/retry', (req, res) => {
  const job = loadJobForUser(req.params.id, req.user.id);
  res.json({ data: jobService.retryJob(job) });
});

router.post('/:id/cancel', (req, res) => {
  const job = loadJobForUser(req.params.id, req.user.id);
  res.json({ data: jobService.cancelJob(job) });
});

module.exports = { router, loadJobForUser };
