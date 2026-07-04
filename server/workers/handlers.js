/**
 * Job handlers: pure functions keyed by job `name`, executed by the worker
 * with the job's parsed payload. Add new handlers here as the platform
 * grows — this file stands in for a real system's job-handler registry.
 *
 * Every handler either returns a JSON-serializable result or throws, which
 * the worker translates into a completed / failed execution respectively.
 */

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const handlers = {
  async send_email(payload) {
    await sleep(150 + Math.random() * 200);
    if (!payload.to) throw new Error('send_email: "to" is required in payload');
    return { sent: true, to: payload.to, subject: payload.subject || '(no subject)' };
  },

  async generate_report(payload) {
    await sleep(300 + Math.random() * 500);
    return { report: `report-${Date.now()}`, rows: payload.rows || 0 };
  },

  async resize_image(payload) {
    await sleep(200 + Math.random() * 300);
    return { url: payload.url, width: payload.width || 800, height: payload.height || 600 };
  },

  async flaky_task(payload) {
    // Demonstrates retry/backoff: fails a configurable fraction of the time.
    await sleep(100);
    const failRate = payload.failRate ?? 0.6;
    if (Math.random() < failRate) throw new Error('flaky_task: simulated transient failure');
    return { ok: true };
  },

  async always_fails() {
    await sleep(50);
    throw new Error('always_fails: this job always fails (demonstrates the Dead Letter Queue)');
  },
};

function getHandler(name) {
  return handlers[name];
}

// Fallback used when a job's name doesn't match a registered handler:
// simulate generic work so the platform is demoable without custom handlers.
async function runHandler(payload) {
  await sleep(100 + Math.random() * 200);
  return { simulated: true, payload };
}

module.exports = { handlers, getHandler, runHandler };
