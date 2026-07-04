const express = require('express');
const { body } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const { run, get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { NotFound } = require('../utils/errors');
const jobService = require('../services/jobService');

const router = express.Router();
router.use(requireAuth);

function now() { return new Date().toISOString(); }

// A worker considered "offline" if no heartbeat in the last N seconds.
const HEARTBEAT_STALE_SECONDS = 30;

router.get('/', (req, res) => {
  const workers = all('SELECT * FROM workers ORDER BY started_at DESC');
  const withComputedStatus = workers.map((w) => {
    const staleCutoff = Date.now() - HEARTBEAT_STALE_SECONDS * 1000;
    const isStale = !w.last_heartbeat_at || new Date(w.last_heartbeat_at).getTime() < staleCutoff;
    return { ...w, status: (isStale && w.status !== 'offline') ? 'offline' : w.status };
  });
  res.json({ data: withComputedStatus });
});

router.post('/register', validate([
  body('name').trim().notEmpty(),
  body('concurrency').optional().isInt({ min: 1 }),
]), (req, res) => {
  const id = uuidv4();
  run(`
    INSERT INTO workers (id, name, hostname, status, concurrency, current_load, queues, last_heartbeat_at, started_at)
    VALUES (:id, :name, :hostname, 'idle', :concurrency, 0, :queues, :now, :now)
  `, {
    ':id': id, ':name': req.body.name, ':hostname': req.body.hostname || null,
    ':concurrency': req.body.concurrency ?? 4,
    ':queues': req.body.queueIds ? JSON.stringify(req.body.queueIds) : null,
    ':now': now(),
  });
  res.status(201).json({ data: get('SELECT * FROM workers WHERE id = :id', { ':id': id }) });
});

router.post('/:id/heartbeat', validate([
  body('currentLoad').optional().isInt({ min: 0 }),
]), (req, res) => {
  const worker = get('SELECT * FROM workers WHERE id = :id', { ':id': req.params.id });
  if (!worker) throw NotFound('Worker');

  const status = req.body.status || (worker.current_load > 0 ? 'busy' : 'idle');
  run(`UPDATE workers SET status = :status, current_load = :load, last_heartbeat_at = :now WHERE id = :id`, {
    ':status': status, ':load': req.body.currentLoad ?? worker.current_load, ':now': now(), ':id': worker.id,
  });
  run(`
    INSERT INTO worker_heartbeats (id, worker_id, status, current_load, metadata, created_at)
    VALUES (:id, :wid, :status, :load, :meta, :now)
  `, {
    ':id': uuidv4(), ':wid': worker.id, ':status': status,
    ':load': req.body.currentLoad ?? worker.current_load,
    ':meta': req.body.metadata ? JSON.stringify(req.body.metadata) : null, ':now': now(),
  });
  res.json({ data: get('SELECT * FROM workers WHERE id = :id', { ':id': worker.id }) });
});

// Graceful shutdown: stop accepting new claims, mark offline once drained.
router.post('/:id/shutdown', (req, res) => {
  const worker = get('SELECT * FROM workers WHERE id = :id', { ':id': req.params.id });
  if (!worker) throw NotFound('Worker');
  run(`UPDATE workers SET status = 'offline', stopped_at = :now WHERE id = :id`, { ':now': now(), ':id': worker.id });
  res.json({ data: get('SELECT * FROM workers WHERE id = :id', { ':id': worker.id }) });
});

// ---- Job claiming / execution reporting (called by the worker service) ----

router.post('/:id/claim', validate([body('limit').optional().isInt({ min: 1, max: 50 })]), (req, res) => {
  const worker = get('SELECT * FROM workers WHERE id = :id', { ':id': req.params.id });
  if (!worker) throw NotFound('Worker');
  const jobs = jobService.claimJobs(worker, req.body.limit || 1);
  res.json({ data: jobs });
});

router.post('/:id/jobs/:jobId/start', (req, res) => {
  const worker = get('SELECT * FROM workers WHERE id = :id', { ':id': req.params.id });
  if (!worker) throw NotFound('Worker');
  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': req.params.jobId });
  if (!job) throw NotFound('Job');
  const execution = jobService.startExecution(job, worker);
  res.json({ data: execution });
});

router.post('/:id/jobs/:jobId/complete', (req, res) => {
  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': req.params.jobId });
  if (!job) throw NotFound('Job');
  const execution = get('SELECT * FROM job_executions WHERE job_id = :id ORDER BY attempt_number DESC LIMIT 1', { ':id': job.id });
  const updated = jobService.completeExecution(job, execution, req.body.result);
  res.json({ data: updated });
});

router.post('/:id/jobs/:jobId/fail', (req, res) => {
  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': req.params.jobId });
  if (!job) throw NotFound('Job');
  const execution = get('SELECT * FROM job_executions WHERE job_id = :id ORDER BY attempt_number DESC LIMIT 1', { ':id': job.id });
  const updated = jobService.failExecution(job, execution, req.body.error || 'Job execution failed');
  res.json({ data: updated });
});

router.post('/:id/jobs/:jobId/log', validate([body('message').notEmpty()]), (req, res) => {
  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': req.params.jobId });
  if (!job) throw NotFound('Job');
  const execution = get('SELECT * FROM job_executions WHERE job_id = :id ORDER BY attempt_number DESC LIMIT 1', { ':id': job.id });
  jobService.logForJob(job.id, execution?.id, req.body.level || 'info', req.body.message, req.body.metadata);
  res.status(201).json({ data: { ok: true } });
});

module.exports = { router, HEARTBEAT_STALE_SECONDS };
