const { validationResult } = require('express-validator');
const { BadRequest } = require('../utils/errors');

/**
 * Wraps an array of express-validator chains. Runs them all, then rejects
 * with a single structured 400 if any failed, rather than partially
 * validating and continuing.
 */
function validate(chains) {
  return async (req, res, next) => {
    for (const chain of chains) {
      // eslint-disable-next-line no-await-in-loop
      await chain.run(req);
    }
    const result = validationResult(req);
    if (!result.isEmpty()) {
      const details = result.array().map((e) => ({ field: e.path, message: e.msg }));
      return next(BadRequest('Validation failed', details));
    }
    next();
  };
}

module.exports = { validate };
