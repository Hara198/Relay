class ApiError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const NotFound = (resource) => new ApiError(404, 'NOT_FOUND', `${resource} not found`);
const Unauthorized = (message = 'Unauthorized') => new ApiError(401, 'UNAUTHORIZED', message);
const Forbidden = (message = 'Forbidden') => new ApiError(403, 'FORBIDDEN', message);
const BadRequest = (message, details = null) => new ApiError(400, 'BAD_REQUEST', message, details);
const Conflict = (message) => new ApiError(409, 'CONFLICT', message);

module.exports = { ApiError, NotFound, Unauthorized, Forbidden, BadRequest, Conflict };
