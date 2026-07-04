const { verifyToken } = require('../utils/auth');
const { Unauthorized } = require('../utils/errors');
const { get } = require('../db/connection');

function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw Unauthorized('Missing or malformed Authorization header');

    const payload = verifyToken(token);
    const user = get('SELECT id, email, name FROM users WHERE id = :id', { ':id': payload.sub });
    if (!user) throw Unauthorized('User no longer exists');

    req.user = user;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') return next(Unauthorized('Token expired'));
    if (err.name === 'JsonWebTokenError') return next(Unauthorized('Invalid token'));
    next(err);
  }
}

module.exports = { requireAuth };
