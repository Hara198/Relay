const express = require('express');
const { body } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const { run, get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { parsePagination, buildPageMeta } = require('../utils/pagination');
const { NotFound, Forbidden, Conflict } = require('../utils/errors');

const router = express.Router();
router.use(requireAuth);

function assertOrgMember(userId, orgId) {
  const membership = get(
    'SELECT * FROM organization_members WHERE organization_id = :org AND user_id = :user',
    { ':org': orgId, ':user': userId },
  );
  if (!membership) throw Forbidden('You are not a member of this organization');
}

function loadProjectForUser(projectId, userId) {
  const project = get('SELECT * FROM projects WHERE id = :id', { ':id': projectId });
  if (!project) throw NotFound('Project');
  assertOrgMember(userId, project.organization_id);
  return project;
}

router.get('/', (req, res) => {
  const { page, limit, offset } = parsePagination(req.query);
  const orgId = req.query.organizationId;

  let where = `
    p.organization_id IN (SELECT organization_id FROM organization_members WHERE user_id = :user)
  `;
  const countParams = { ':user': req.user.id };
  if (orgId) { where += ' AND p.organization_id = :org'; countParams[':org'] = orgId; }
  const listParams = { ...countParams, ':limit': limit, ':offset': offset };

  const total = get(`SELECT COUNT(*) AS c FROM projects p WHERE ${where}`, countParams).c;
  const data = all(`SELECT p.* FROM projects p WHERE ${where} ORDER BY p.created_at DESC LIMIT :limit OFFSET :offset`, listParams);
  res.json({ data, meta: buildPageMeta({ page, limit }, total) });
});

router.post('/', validate([
  body('name').trim().notEmpty(),
  body('organizationId').notEmpty(),
]), (req, res) => {
  assertOrgMember(req.user.id, req.body.organizationId);
  const existing = get('SELECT id FROM projects WHERE organization_id = :org AND name = :name',
    { ':org': req.body.organizationId, ':name': req.body.name });
  if (existing) throw Conflict('A project with this name already exists in the organization');

  const id = uuidv4();
  const nowIso = new Date().toISOString();
  run(`INSERT INTO projects (id, organization_id, name, description, created_by, created_at, updated_at)
       VALUES (:id, :org, :name, :desc, :user, :now, :now)`, {
    ':id': id, ':org': req.body.organizationId, ':name': req.body.name,
    ':desc': req.body.description || null, ':user': req.user.id, ':now': nowIso,
  });
  res.status(201).json({ data: get('SELECT * FROM projects WHERE id = :id', { ':id': id }) });
});

router.get('/:id', (req, res) => {
  const project = get('SELECT * FROM projects WHERE id = :id', { ':id': req.params.id });
  if (!project) throw NotFound('Project');
  assertOrgMember(req.user.id, project.organization_id);
  res.json({ data: project });
});

router.patch('/:id', validate([
  body('name').optional().trim().notEmpty(),
  body('description').optional(),
]), (req, res) => {
  const project = get('SELECT * FROM projects WHERE id = :id', { ':id': req.params.id });
  if (!project) throw NotFound('Project');
  assertOrgMember(req.user.id, project.organization_id);

  const name = req.body.name ?? project.name;
  const description = req.body.description ?? project.description;
  run('UPDATE projects SET name = :name, description = :desc, updated_at = :now WHERE id = :id',
    { ':name': name, ':desc': description, ':now': new Date().toISOString(), ':id': project.id });
  res.json({ data: get('SELECT * FROM projects WHERE id = :id', { ':id': project.id }) });
});

router.delete('/:id', (req, res) => {
  const project = get('SELECT * FROM projects WHERE id = :id', { ':id': req.params.id });
  if (!project) throw NotFound('Project');
  assertOrgMember(req.user.id, project.organization_id);
  run('DELETE FROM projects WHERE id = :id', { ':id': project.id });
  res.status(204).send();
});

module.exports = { router, assertOrgMember, loadProjectForUser };
