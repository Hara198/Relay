/* Relay dashboard — vanilla JS, no build step. Talks to the same REST API
 * the worker service uses. Polls every 4s for a "live" feel without needing
 * websockets for a project of this scope. */

const API = '';
const STATIONS = ['queued', 'scheduled', 'claimed', 'running', 'retrying', 'completed', 'failed', 'dead_letter'];

const state = {
  token: localStorage.getItem('relay_token') || null,
  user: JSON.parse(localStorage.getItem('relay_user') || 'null'),
  organizationId: localStorage.getItem('relay_org') || null,
  projectId: null,
  queueId: null,
  queues: [],
  jobsPage: 1,
  refreshTimer: null,
};

// ---------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------
async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const body = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = body?.error?.message || res.statusText;
    throw new Error(message);
  }
  return body;
}

function toast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('toast-error', isError);
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
function badge(status) {
  return `<span class="badge badge-${status}">${status.replace('_', ' ')}</span>`;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function showAuthScreen() {
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('app-shell').classList.add('hidden');
}

function showApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  document.getElementById('current-user').textContent = state.user?.name || state.user?.email || '';
}

document.querySelectorAll('.auth-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.auth-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    const isLogin = tab.dataset.tab === 'login';
    document.getElementById('login-form').classList.toggle('hidden', !isLogin);
    document.getElementById('register-form').classList.toggle('hidden', isLogin);
  });
});

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const errorEl = document.getElementById('login-error');
  errorEl.textContent = '';
  try {
    const { token, user } = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: form.get('email'), password: form.get('password') }),
    });
    onAuthenticated(token, user, null);
  } catch (err) {
    errorEl.textContent = err.message;
  }
});

document.getElementById('register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const errorEl = document.getElementById('register-error');
  errorEl.textContent = '';
  try {
    const { token, user, defaultOrganizationId } = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: form.get('name'), email: form.get('email'), password: form.get('password') }),
    });
    onAuthenticated(token, user, defaultOrganizationId);
  } catch (err) {
    errorEl.textContent = err.message;
  }
});

function onAuthenticated(token, user, orgId) {
  state.token = token;
  state.user = user;
  localStorage.setItem('relay_token', token);
  localStorage.setItem('relay_user', JSON.stringify(user));
  if (orgId) { state.organizationId = orgId; localStorage.setItem('relay_org', orgId); }
  showApp();
  bootstrap();
}

document.getElementById('btn-logout').addEventListener('click', () => {
  localStorage.clear();
  clearInterval(state.refreshTimer);
  Object.assign(state, { token: null, user: null, organizationId: null, projectId: null, queueId: null });
  showAuthScreen();
});

// ---------------------------------------------------------------------------
// Tabs / views
// ---------------------------------------------------------------------------
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`view-${tab.dataset.view}`).classList.add('active');
    refreshCurrentView();
  });
});

function currentView() {
  return document.querySelector('.tab.active').dataset.view;
}

// ---------------------------------------------------------------------------
// Bootstrap: load orgs -> projects -> queues
// ---------------------------------------------------------------------------
async function bootstrap() {
  try {
    if (!state.organizationId) {
      const { data: orgs } = await api('/api/organizations');
      if (orgs.length > 0) state.organizationId = orgs[0].id;
    }
    await loadProjects();
    startPolling();
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadProjects() {
  const { data: projects } = await api(`/api/projects?organizationId=${state.organizationId}`);
  const select = document.getElementById('select-project');
  select.innerHTML = projects.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('')
    || '<option value="">No projects yet</option>';
  if (projects.length > 0) {
    state.projectId = projects[0].id;
    select.value = state.projectId;
    await loadQueues();
  }
}

document.getElementById('select-project').addEventListener('change', async (e) => {
  state.projectId = e.target.value;
  await loadQueues();
  refreshCurrentView();
});

async function loadQueues() {
  if (!state.projectId) return;
  const { data: queues } = await api(`/api/queues?projectId=${state.projectId}&limit=100`);
  state.queues = queues;
  const select = document.getElementById('select-queue');
  select.innerHTML = (queues.length === 0 ? '<option value="">No queues yet</option>' : '') +
    queues.map((q) => `<option value="${q.id}">${escapeHtml(q.name)}</option>`).join('');

  // Jobs/DLQ are scoped to a single queue, so default to the first one
  // rather than leaving the selector on an unusable "no queue chosen" state.
  if (!state.queueId && queues.length > 0) state.queueId = queues[0].id;
  select.value = state.queueId || '';
}

document.getElementById('select-queue').addEventListener('change', (e) => {
  state.queueId = e.target.value || null;
  state.jobsPage = 1;
  refreshCurrentView();
});

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------
function startPolling() {
  clearInterval(state.refreshTimer);
  refreshCurrentView();
  state.refreshTimer = setInterval(refreshCurrentView, 4000);
}

function refreshCurrentView() {
  const view = currentView();
  if (view === 'overview') renderOverview();
  else if (view === 'jobs') renderJobs();
  else if (view === 'queues') renderQueues();
  else if (view === 'workers') renderWorkers();
  else if (view === 'dlq') renderDlq();
}

// ---------------------------------------------------------------------------
// Overview — "the line"
// ---------------------------------------------------------------------------
async function renderOverview() {
  if (!state.projectId) return;
  try {
    const { data } = await api(`/api/dashboard/overview?projectId=${state.projectId}`);

    const track = document.getElementById('pipeline-track');
    track.innerHTML = STATIONS.map((status) => {
      const count = data.jobStatusCounts[status] || 0;
      return `
        <div class="pipeline-station">
          <div class="station-dot-row">
            <span class="station-dot" style="background:var(--c-${status})"></span>
            <span class="station-label">${status.replace('_', ' ')}</span>
          </div>
          <span class="station-count ${count === 0 ? 'is-zero' : ''}">${count}</span>
        </div>`;
    }).join('');

    document.getElementById('stat-completed').textContent = data.completedLast24h;
    document.getElementById('stat-failed').textContent = data.failedLast24h;
    document.getElementById('stat-duration').textContent = fmtMs(data.avgDurationMs);
    document.getElementById('stat-dlq').textContent = data.dlqCount;

    const workerList = document.getElementById('worker-list');
    workerList.innerHTML = data.workers.length === 0
      ? '<div class="empty-state">No workers have registered yet. Start one with <code>npm run worker</code>.</div>'
      : data.workers.map((w) => `
        <div class="worker-row">
          <span class="worker-status-dot" style="background:var(--c-${statusColorKey(w.status)})"></span>
          <span class="worker-name">${escapeHtml(w.name)}</span>
          <span class="worker-meta">${w.current_load}/${w.concurrency} in flight</span>
          <div class="worker-load-bar"><div class="worker-load-fill" style="width:${Math.min(100, (w.current_load / w.concurrency) * 100)}%"></div></div>
          <span class="worker-meta">${fmtDate(w.last_heartbeat_at)}</span>
        </div>`).join('');
  } catch (err) {
    toast(err.message, true);
  }
}

function statusColorKey(workerStatus) {
  return { idle: 'scheduled', busy: 'running', offline: 'failed', draining: 'claimed' }[workerStatus] || 'scheduled';
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------
async function renderJobs() {
  if (!state.queueId) {
    document.querySelector('#jobs-table tbody').innerHTML = '<tr><td colspan="8" class="empty-state">Select a queue above to see its jobs.</td></tr>';
    document.getElementById('jobs-pagination').innerHTML = '';
    return;
  }
  try {
    const status = document.getElementById('filter-status').value;
    const type = document.getElementById('filter-type').value;
    const search = document.getElementById('filter-search').value.trim();
    const params = new URLSearchParams({ queueId: state.queueId, page: state.jobsPage, limit: 15 });
    if (status) params.set('status', status);
    if (type) params.set('type', type);
    if (search) params.set('search', search);

    const { data: jobs, meta } = await api(`/api/jobs?${params.toString()}`);
    const tbody = document.querySelector('#jobs-table tbody');
    tbody.innerHTML = jobs.length === 0
      ? '<tr><td colspan="8" class="empty-state">No jobs match these filters.</td></tr>'
      : jobs.map((j) => `
        <tr data-job-id="${j.id}">
          <td>${escapeHtml(j.name)}</td>
          <td class="mono">${j.type}</td>
          <td>${badge(j.status)}</td>
          <td class="mono">${j.priority}</td>
          <td class="mono">${j.retry_count}</td>
          <td class="mono">${fmtDate(j.run_at)}</td>
          <td class="mono">${fmtDate(j.updated_at)}</td>
          <td><div class="row-actions">${jobActions(j)}</div></td>
        </tr>`).join('');

    tbody.querySelectorAll('tr[data-job-id]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        openJobDetail(row.dataset.jobId);
      });
    });
    tbody.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const { action, jobId } = btn.dataset;
        try {
          await api(`/api/jobs/${jobId}/${action}`, { method: 'POST' });
          toast(`Job ${action === 'retry' ? 'requeued' : 'cancelled'}.`);
          renderJobs();
        } catch (err) { toast(err.message, true); }
      });
    });

    renderPagination(meta);
  } catch (err) {
    toast(err.message, true);
  }
}

function jobActions(job) {
  const buttons = [];
  if (['failed', 'dead_letter', 'cancelled'].includes(job.status)) {
    buttons.push(`<button class="btn btn-ghost btn-sm" data-action="retry" data-job-id="${job.id}">Retry</button>`);
  }
  if (!['completed', 'dead_letter', 'cancelled'].includes(job.status)) {
    buttons.push(`<button class="btn btn-ghost btn-sm btn-danger" data-action="cancel" data-job-id="${job.id}">Cancel</button>`);
  }
  return buttons.join('');
}

function renderPagination(meta) {
  const el = document.getElementById('jobs-pagination');
  el.innerHTML = `
    <button class="btn btn-ghost btn-sm" id="page-prev" ${meta.page <= 1 ? 'disabled' : ''}>← Prev</button>
    <span>Page ${meta.page} of ${meta.totalPages} · ${meta.total} jobs</span>
    <button class="btn btn-ghost btn-sm" id="page-next" ${meta.page >= meta.totalPages ? 'disabled' : ''}>Next →</button>
  `;
  document.getElementById('page-prev')?.addEventListener('click', () => { state.jobsPage--; renderJobs(); });
  document.getElementById('page-next')?.addEventListener('click', () => { state.jobsPage++; renderJobs(); });
}

['filter-status', 'filter-type'].forEach((id) => {
  document.getElementById(id).addEventListener('change', () => { state.jobsPage = 1; renderJobs(); });
});
let searchDebounce;
document.getElementById('filter-search').addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => { state.jobsPage = 1; renderJobs(); }, 300);
});

async function openJobDetail(jobId) {
  try {
    const [{ data: job }, { data: executions }, { data: logs }] = await Promise.all([
      api(`/api/jobs/${jobId}`),
      api(`/api/jobs/${jobId}/executions`),
      api(`/api/jobs/${jobId}/logs`),
    ]);

    const body = document.getElementById('job-detail-body');
    body.innerHTML = `
      <div class="detail-grid">
        <div class="detail-item"><span class="label">Name</span><span class="value">${escapeHtml(job.name)}</span></div>
        <div class="detail-item"><span class="label">Status</span><span class="value">${badge(job.status)}</span></div>
        <div class="detail-item"><span class="label">Type</span><span class="value">${job.type}</span></div>
        <div class="detail-item"><span class="label">Attempts</span><span class="value">${job.retry_count}</span></div>
        <div class="detail-item"><span class="label">Run at</span><span class="value">${fmtDate(job.run_at)}</span></div>
        <div class="detail-item"><span class="label">Updated</span><span class="value">${fmtDate(job.updated_at)}</span></div>
      </div>
      <div class="detail-item" style="margin-bottom:18px;">
        <span class="label">Payload</span>
        <span class="value">${escapeHtml(job.payload)}</span>
      </div>
      <div class="section-title">Executions (${executions.length})</div>
      ${executions.length === 0 ? '<div class="empty-state">Not yet claimed.</div>' : executions.map((ex) => `
        <div class="log-entry level-${ex.status === 'failed' ? 'error' : 'info'}">
          Attempt ${ex.attempt_number} — ${badge(ex.status)} — ${fmtMs(ex.duration_ms)}
          ${ex.error_message ? `<br>${escapeHtml(ex.error_message)}` : ''}
        </div>`).join('')}
      <div class="section-title">Logs (${logs.length})</div>
      ${logs.length === 0 ? '<div class="empty-state">No log lines yet.</div>' : logs.map((l) => `
        <div class="log-entry level-${l.level}">[${l.level}] ${escapeHtml(l.message)}</div>`).join('')}
    `;
    openModal('modal-job-detail');
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Queues
// ---------------------------------------------------------------------------
async function renderQueues() {
  if (!state.projectId) return;
  try {
    const { data: queues } = await api(`/api/queues?projectId=${state.projectId}&limit=100`);
    state.queues = queues;
    const tbody = document.querySelector('#queues-table tbody');
    tbody.innerHTML = queues.length === 0
      ? '<tr><td colspan="6" class="empty-state">No queues yet — create one to start scheduling jobs.</td></tr>'
      : queues.map((q) => `
        <tr>
          <td>${escapeHtml(q.name)}</td>
          <td>${badge(q.status)}</td>
          <td class="mono">${q.priority}</td>
          <td class="mono">${q.concurrency_limit}</td>
          <td class="mono">${q.retry_policy_id ? 'configured' : 'default'}</td>
          <td>
            <div class="row-actions">
              <button class="btn btn-ghost btn-sm" data-toggle="${q.id}" data-status="${q.status}">
                ${q.status === 'active' ? 'Pause' : 'Resume'}
              </button>
            </div>
          </td>
        </tr>`).join('');

    tbody.querySelectorAll('[data-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.status === 'active' ? 'pause' : 'resume';
        try {
          await api(`/api/queues/${btn.dataset.toggle}/${action}`, { method: 'POST' });
          toast(`Queue ${action === 'pause' ? 'paused' : 'resumed'}.`);
          renderQueues();
          loadQueues();
        } catch (err) { toast(err.message, true); }
      });
    });
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------
async function renderWorkers() {
  try {
    const { data: workers } = await api('/api/workers');
    const tbody = document.querySelector('#workers-table tbody');
    tbody.innerHTML = workers.length === 0
      ? '<tr><td colspan="6" class="empty-state">No workers have ever registered.</td></tr>'
      : workers.map((w) => `
        <tr>
          <td>${escapeHtml(w.name)}</td>
          <td class="mono">${escapeHtml(w.hostname || '—')}</td>
          <td>${badge(w.status)}</td>
          <td class="mono">${w.current_load}</td>
          <td class="mono">${w.concurrency}</td>
          <td class="mono">${fmtDate(w.last_heartbeat_at)}</td>
        </tr>`).join('');
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// DLQ
// ---------------------------------------------------------------------------
async function renderDlq() {
  if (!state.queueId) {
    document.querySelector('#dlq-table tbody').innerHTML = '<tr><td colspan="5" class="empty-state">Select a queue above to see its dead letters.</td></tr>';
    return;
  }
  try {
    const { data: entries } = await api(`/api/dlq?queueId=${state.queueId}&limit=50`);
    const tbody = document.querySelector('#dlq-table tbody');
    tbody.innerHTML = entries.length === 0
      ? '<tr><td colspan="5" class="empty-state">Nothing here — every job either succeeded or still has retries left.</td></tr>'
      : entries.map((e) => `
        <tr>
          <td>${escapeHtml(e.job_name)}</td>
          <td class="mono">${escapeHtml(e.reason).slice(0, 80)}</td>
          <td class="mono">${e.attempt_count}</td>
          <td class="mono">${fmtDate(e.failed_at)}</td>
          <td>
            ${e.replayed_at
              ? '<span class="mono">replayed</span>'
              : `<button class="btn btn-ghost btn-sm" data-replay="${e.id}">Replay</button>`}
          </td>
        </tr>`).join('');

    tbody.querySelectorAll('[data-replay]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/dlq/${btn.dataset.replay}/replay`, { method: 'POST' });
          toast('Job replayed — back in the queue.');
          renderDlq();
        } catch (err) { toast(err.message, true); }
      });
    });
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------
function openModal(id) {
  document.getElementById('modal-backdrop').classList.remove('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.toggle('active', m.id === id));
}
function closeModals() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.querySelectorAll('.modal').forEach((m) => m.classList.remove('active'));
}
document.getElementById('modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeModals();
});
document.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', closeModals));

document.getElementById('btn-new-queue').addEventListener('click', () => openModal('modal-new-queue'));
document.getElementById('btn-new-job').addEventListener('click', () => {
  if (!state.queueId) { toast('Select a queue first.', true); return; }
  openModal('modal-new-job');
});

document.getElementById('job-type-select').addEventListener('change', (e) => {
  const type = e.target.value;
  document.querySelector('.field-delay').classList.toggle('hidden', type !== 'delayed');
  document.querySelector('.field-runat').classList.toggle('hidden', type !== 'scheduled');
  document.querySelector('.field-cron').classList.toggle('hidden', type !== 'recurring');
});

document.getElementById('form-new-queue').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api('/api/queues', {
      method: 'POST',
      body: JSON.stringify({
        projectId: state.projectId,
        name: form.get('name'),
        priority: Number(form.get('priority')),
        concurrencyLimit: Number(form.get('concurrencyLimit')),
        retryPolicy: { strategy: form.get('strategy'), maxRetries: Number(form.get('maxRetries')) },
      }),
    });
    toast('Queue created.');
    closeModals();
    e.target.reset();
    await loadQueues();
    renderQueues();
  } catch (err) { toast(err.message, true); }
});

document.getElementById('form-new-job').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  let payload = {};
  try { payload = JSON.parse(form.get('payload') || '{}'); } catch (_) { toast('Payload must be valid JSON.', true); return; }

  const body = {
    queueId: state.queueId,
    name: form.get('name'),
    type: form.get('type'),
    priority: Number(form.get('priority')),
    payload,
  };
  if (body.type === 'delayed') body.delaySeconds = Number(form.get('delaySeconds'));
  if (body.type === 'scheduled') body.runAt = new Date(form.get('runAt')).toISOString();
  if (body.type === 'recurring') body.cronExpression = form.get('cronExpression');

  try {
    await api('/api/jobs', { method: 'POST', body: JSON.stringify(body) });
    toast('Job created.');
    closeModals();
    e.target.reset();
    renderJobs();
  } catch (err) { toast(err.message, true); }
});

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
if (state.token && state.user) {
  showApp();
  bootstrap();
} else {
  showAuthScreen();
}
