const express = require('express');
const { body } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const { run, get } = require('../db/connection');
const { hashPassword, verifyPassword, signToken } = require('../utils/auth');
const { validate } = require('../middleware/validate');
const { requireAuth } = require('../middleware/auth');
const { BadRequest, Unauthorized, Conflict } = require('../utils/errors');

const router = express.Router();

router.post('/register', validate([
  body('email').isEmail().withMessage('Valid email required').normalizeEmail(),
  body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
  body('name').trim().notEmpty().withMessage('Name is required'),
]), (req, res, next) => {
  try {
    const { email, password, name } = req.body;
    const existing = get('SELECT id FROM users WHERE email = :email', { ':email': email });
    if (existing) throw Conflict('An account with this email already exists');

    hashPassword(password).then((hash) => {
      const id = uuidv4();
      const nowIso = new Date().toISOString();
      run(`INSERT INTO users (id, email, password_hash, name, created_at, updated_at)
           VALUES (:id, :email, :hash, :name, :now, :now)`,
        { ':id': id, ':email': email, ':hash': hash, ':name': name, ':now': nowIso });

      // Every user gets a default personal organization so they can create
      // projects immediately without a separate "create org" step.
      const orgId = uuidv4();
      run(`INSERT INTO organizations (id, name, owner_id, created_at) VALUES (:id, :name, :owner, :now)`,
        { ':id': orgId, ':name': `${name}'s Organization`, ':owner': id, ':now': nowIso });
      run(`INSERT INTO organization_members (organization_id, user_id, role, created_at)
           VALUES (:org, :user, 'owner', :now)`, { ':org': orgId, ':user': id, ':now': nowIso });

      const user = { id, email, name };
      res.status(201).json({ user, token: signToken(user), defaultOrganizationId: orgId });
    }).catch(next);
  } catch (err) {
    next(err);
  }
});

router.post('/login', validate([
  body('email').isEmail().normalizeEmail(),
  body('password').notEmpty(),
]), (req, res, next) => {
  try {
    const { email, password } = req.body;
    const user = get('SELECT * FROM users WHERE email = :email', { ':email': email });
    if (!user) throw Unauthorized('Invalid email or password');

    verifyPassword(password, user.password_hash).then((valid) => {
      if (!valid) return next(Unauthorized('Invalid email or password'));
      const safeUser = { id: user.id, email: user.email, name: user.name };
      res.json({ user: safeUser, token: signToken(safeUser) });
    }).catch(next);
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
