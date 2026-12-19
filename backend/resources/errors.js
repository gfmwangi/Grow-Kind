"use strict";

class ResourceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ResourceError";
    this.status = status;
    this.code = code;
  }
}

function invalid(message) {
  throw new ResourceError(400, "VALIDATION_ERROR", message);
}

function notFound(resource) {
  throw new ResourceError(404, `${resource.toUpperCase()}_NOT_FOUND`, `${resource} was not found.`);
}

function conflict(code, message) {
  throw new ResourceError(409, code, message);
}

module.exports = { ResourceError, invalid, notFound, conflict };
