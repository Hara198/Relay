const express = require('express');
const cors = require('cors');
const path = require('path');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');

const authRoutes = require('./routes/auth');
const { router: organizationRoutes } = require('./routes/organizations');
const { router: projectRoutes } = require('./routes/projects');
const { router: queueRoutes } = require('./routes/queues');
const { router: jobRoutes } = require('./routes/jobs');
const { router: workerRoutes } = require('./routes/workers');
const dlqRoutes = require('./routes/dlq');
const dashboardRoutes = require('./routes/dashboard');

function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  // Lightweight structured request logging.
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      console.log(`${new Date().toISOString()} ${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
    });
    next();
  });

  app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

  app.use('/api/auth', authRoutes);
  app.use('/api/organizations', organizationRoutes);
  app.use('/api/projects', projectRoutes);
  app.use('/api/queues', queueRoutes);
  app.use('/api/jobs', jobRoutes);
  app.use('/api/workers', workerRoutes);
  app.use('/api/dlq', dlqRoutes);
  app.use('/api/dashboard', dashboardRoutes);

  app.use(express.static(path.join(__dirname, '../public')));

  app.use('/api', notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
