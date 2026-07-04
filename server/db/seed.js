require('dotenv').config();
const { v4: uuidv4 } = require('uuid');
const { migrate } = require('./migrate');
const { run, get } = require('./connection');
const { hashPassword } = require('../utils/auth');
const jobService = require('../services/jobService');

async function seed() {
  migrate();
  const now = () => new Date().toISOString();

  // --- Demo user (also used as the worker's credentials) ---
  const email = process.env.WORKER_EMAIL || 'worker@example.com';
  const password = process.env.WORKER_PASSWORD || 'change-this-password';
  let user = get('SELECT * FROM users WHERE email = :email', { ':email': email });
  if (!user) {
    const id = uuidv4();
    const hash = await hashPassword(password);
    run(`INSERT INTO users (id, email, password_hash, name, created_at, updated_at)
         VALUES (:id, :email, :hash, :name, :now, :now)`,
      { ':id': id, ':email': email, ':hash': hash, ':name': 'Demo Admin', ':now': now() });
    user = get('SELECT * FROM users WHERE id = :id', { ':id': id });
    console.log(`Created demo user ${email} / ${password}`);
  } else {
    console.log(`Demo user ${email} already exists`);
  }

  // --- Organization & Project ---
  let org = get('SELECT * FROM organizations WHERE owner_id = :id', { ':id': user.id });
  if (!org) {
    const orgId = uuidv4();
    run('INSERT INTO organizations (id, name, owner_id, created_at) VALUES (:id, :name, :owner, :now)',
      { ':id': orgId, ':name': "Demo Organization", ':owner': user.id, ':now': now() });
    run(`INSERT INTO organization_members (organization_id, user_id, role, created_at)
         VALUES (:org, :user, 'owner', :now)`, { ':org': orgId, ':user': user.id, ':now': now() });
    org = get('SELECT * FROM organizations WHERE id = :id', { ':id': orgId });
  }

  let project = get('SELECT * FROM projects WHERE organization_id = :org AND name = :name',
    { ':org': org.id, ':name': 'Demo Project' });
  if (!project) {
    const projectId = uuidv4();
    run(`INSERT INTO projects (id, organization_id, name, description, created_by, created_at, updated_at)
         VALUES (:id, :org, :name, :desc, :user, :now, :now)`, {
      ':id': projectId, ':org': org.id, ':name': 'Demo Project',
      ':desc': 'Seeded demo project for the distributed job scheduler', ':user': user.id, ':now': now(),
    });
    project = get('SELECT * FROM projects WHERE id = :id', { ':id': projectId });
  }

  // --- Retry policy ---
  let policy = get(`SELECT * FROM retry_policies WHERE name = 'default-exponential'`);
  if (!policy) {
    const id = uuidv4();
    run(`INSERT INTO retry_policies (id, name, strategy, base_delay_ms, max_delay_ms, max_retries, created_at)
         VALUES (:id, 'default-exponential', 'exponential', 1000, 60000, 5, :now)`,
      { ':id': id, ':now': now() });
    policy = get('SELECT * FROM retry_policies WHERE id = :id', { ':id': id });
  }

  // --- Queues ---
  const queueDefs = [
    { name: 'emails', priority: 5, concurrencyLimit: 10 },
    { name: 'reports', priority: 1, concurrencyLimit: 2 },
    { name: 'images', priority: 3, concurrencyLimit: 5 },
  ];
  const queues = {};
  for (const def of queueDefs) {
    let q = get('SELECT * FROM queues WHERE project_id = :pid AND name = :name', { ':pid': project.id, ':name': def.name });
    if (!q) {
      const id = uuidv4();
      run(`INSERT INTO queues (id, project_id, name, priority, concurrency_limit, retry_policy_id, status, created_at, updated_at)
           VALUES (:id, :pid, :name, :priority, :concurrency, :policy, 'active', :now, :now)`, {
        ':id': id, ':pid': project.id, ':name': def.name, ':priority': def.priority,
        ':concurrency': def.concurrencyLimit, ':policy': policy.id, ':now': now(),
      });
      q = get('SELECT * FROM queues WHERE id = :id', { ':id': id });
    }
    queues[def.name] = q;
  }

  // --- Sample jobs across every type ---
  jobService.createJob(queues.emails, { name: 'send_email', type: 'immediate', payload: { to: 'user1@example.com', subject: 'Welcome!' } }, user.id);
  jobService.createJob(queues.emails, { name: 'send_email', type: 'delayed', delaySeconds: 30, payload: { to: 'user2@example.com', subject: 'Reminder' } }, user.id);
  jobService.createJob(queues.reports, { name: 'generate_report', type: 'scheduled', runAt: new Date(Date.now() + 60000).toISOString(), payload: { rows: 500 } }, user.id);
  jobService.createJob(queues.reports, { name: 'generate_report', type: 'recurring', cronExpression: '*/2 * * * *', payload: { rows: 100 } }, user.id);
  jobService.createJob(queues.images, { name: 'resize_image', type: 'immediate', payload: { url: 'https://example.com/a.jpg', width: 300, height: 300 } }, user.id);
  jobService.createJob(queues.emails, { name: 'flaky_task', type: 'immediate', priority: 2, payload: { failRate: 0.7 } }, user.id);
  jobService.createJob(queues.emails, { name: 'always_fails', type: 'immediate' }, user.id);
  jobService.createBatch(queues.images, {
    name: 'thumbnail-batch',
    jobs: [1, 2, 3, 4, 5].map((n) => ({ name: 'resize_image', payload: { url: `https://example.com/${n}.jpg`, width: 100, height: 100 } })),
  }, user.id);

  console.log('Seed complete.');
  console.log(`  Organization: ${org.name} (${org.id})`);
  console.log(`  Project:      ${project.name} (${project.id})`);
  console.log(`  Queues:       ${Object.values(queues).map((q) => q.name).join(', ')}`);
  console.log(`  Login with:   ${email} / ${password}`);
}

if (require.main === module) {
  seed().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { seed };
