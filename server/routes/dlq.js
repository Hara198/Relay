const express = require('express');
const { get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { parsePagination, buildPageMeta } = require('../utils/pagination');
const { NotFound } = require('../utils/errors');
const { loadQueueForUser } = require('./queues');
const jobService = require('../services/jobService');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  const { queueId } = req.query;
  if (!queueId) throw NotFound('Queue');
  const queue = loadQueueForUser(queueId, req.user.id);
  const { page, limit, offset } = parsePagination(req.query);

  const total = get('SELECT COUNT(*) AS c FROM dead_letter_entries WHERE queue_id = :qid', { ':qid': queue.id }).c;
  const data = all(`
    SELECT d.*, j.name AS job_name, j.type AS job_type FROM dead_letter_entries d
    JOIN jobs j ON j.id = d.job_id
    WHERE d.queue_id = :qid
    ORDER BY d.failed_at DESC LIMIT :limit OFFSET :offset
  `, { ':qid': queue.id, ':limit': limit, ':offset': offset });

  res.json({ data, meta: buildPageMeta({ page, limit }, total) });
});

router.post('/:id/replay', (req, res) => {
  const entry = get('SELECT * FROM dead_letter_entries WHERE id = :id', { ':id': req.params.id });
  if (!entry) throw NotFound('Dead letter entry');
  loadQueueForUser(entry.queue_id, req.user.id);

  const job = get('SELECT * FROM jobs WHERE id = :id', { ':id': entry.job_id });
  const updated = jobService.retryJob(job);
  res.json({ data: updated });
});

module.exports = router;
