const express = require('express');
const { body } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const { run, get, all } = require('../db/connection');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { NotFound, Forbidden } = require('../utils/errors');

const router = express.Router();
router.use(requireAuth);

// Middleware: ensure the authenticated user belongs to :orgId
function requireOrgMember(req, res, next) {
  const membership = get(
    'SELECT * FROM organization_members WHERE organization_id = :org AND user_id = :user',
    { ':org': req.params.orgId, ':user': req.user.id },
  );
  if (!membership) return next(Forbidden('You are not a member of this organization'));
  req.membership = membership;
  next();
}

router.get('/', (req, res) => {
  const orgs = all(`
    SELECT o.* FROM organizations o
    JOIN organization_members m ON m.organization_id = o.id
    WHERE m.user_id = :user ORDER BY o.created_at DESC
  `, { ':user': req.user.id });
  res.json({ data: orgs });
});

router.post('/', validate([body('name').trim().notEmpty()]), (req, res) => {
  const id = uuidv4();
  const nowIso = new Date().toISOString();
  run('INSERT INTO organizations (id, name, owner_id, created_at) VALUES (:id, :name, :owner, :now)',
    { ':id': id, ':name': req.body.name, ':owner': req.user.id, ':now': nowIso });
  run(`INSERT INTO organization_members (organization_id, user_id, role, created_at)
       VALUES (:org, :user, 'owner', :now)`, { ':org': id, ':user': req.user.id, ':now': nowIso });
  res.status(201).json({ data: get('SELECT * FROM organizations WHERE id = :id', { ':id': id }) });
});

router.get('/:orgId', requireOrgMember, (req, res) => {
  const org = get('SELECT * FROM organizations WHERE id = :id', { ':id': req.params.orgId });
  if (!org) throw NotFound('Organization');
  res.json({ data: org });
});

module.exports = { router, requireOrgMember };
