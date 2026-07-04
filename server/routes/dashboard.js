const express = require('express');
const { get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { NotFound } = require('../utils/errors');
const { loadProjectForUser } = require('./projects');

const router = express.Router();
router.use(requireAuth);

// System-health / overview for a project: queue states, worker states,
// throughput, and failure rates — the data the dashboard's landing view needs.
router.get('/overview', (req, res) => {
  const { projectId } = req.query;
  if (!projectId) throw NotFound('Project');
  loadProjectForUser(projectId, req.user.id);

  const queues = all('SELECT id, name, status, priority, concurrency_limit FROM queues WHERE project_id = :pid', { ':pid': projectId });
  const queueIds = queues.map((q) => q.id);

  let jobStatusCounts = {};
  let dlqCount = 0;
  let avgDurationMs = null;
  let completedLast24h = 0;
  let failedLast24h = 0;
  let throughputByHour = [];

  if (queueIds.length > 0) {
    const placeholders = queueIds.map((_, i) => `:q${i}`).join(',');
    const params = Object.fromEntries(queueIds.map((id, i) => [`:q${i}`, id]));

    const counts = all(`SELECT status, COUNT(*) AS c FROM jobs WHERE queue_id IN (${placeholders}) GROUP BY status`, params);
    jobStatusCounts = Object.fromEntries(counts.map((r) => [r.status, r.c]));

    dlqCount = get(`SELECT COUNT(*) AS c FROM dead_letter_entries WHERE queue_id IN (${placeholders})`, params).c;

    const dur = get(`
      SELECT AVG(je.duration_ms) AS avg_ms FROM job_executions je
      JOIN jobs j ON j.id = je.job_id
      WHERE j.queue_id IN (${placeholders}) AND je.status = 'completed'
    `, params);
    avgDurationMs = dur?.avg_ms || null;

    completedLast24h = get(`
      SELECT COUNT(*) AS c FROM job_executions je JOIN jobs j ON j.id = je.job_id
      WHERE j.queue_id IN (${placeholders}) AND je.status = 'completed' AND je.finished_at >= datetime('now', '-1 day')
    `, params).c;

    failedLast24h = get(`
      SELECT COUNT(*) AS c FROM job_executions je JOIN jobs j ON j.id = je.job_id
      WHERE j.queue_id IN (${placeholders}) AND je.status = 'failed' AND je.finished_at >= datetime('now', '-1 day')
    `, params).c;

    throughputByHour = all(`
      SELECT strftime('%Y-%m-%dT%H:00:00Z', je.finished_at) AS hour,
             SUM(CASE WHEN je.status = 'completed' THEN 1 ELSE 0 END) AS completed,
             SUM(CASE WHEN je.status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM job_executions je JOIN jobs j ON j.id = je.job_id
      WHERE j.queue_id IN (${placeholders}) AND je.finished_at >= datetime('now', '-1 day')
      GROUP BY hour ORDER BY hour ASC
    `, params);
  }

  const workers = all('SELECT id, name, status, current_load, concurrency, last_heartbeat_at FROM workers ORDER BY started_at DESC');

  res.json({
    data: {
      queues,
      workers,
      jobStatusCounts,
      dlqCount,
      avgDurationMs,
      completedLast24h,
      failedLast24h,
      throughputByHour,
    },
  });
});

module.exports = router;
