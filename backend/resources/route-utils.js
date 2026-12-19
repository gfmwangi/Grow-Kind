"use strict";

const { ResourceError } = require("./errors");

function endpoint(getService, action) {
  return (request, response) => Promise.resolve()
    .then(() => action(getService(), request))
    .then(({ status = 200, body }) => response.status(status).json(body))
    .catch(error => {
      if (error instanceof ResourceError) {
        return response.status(error.status).json({ error: error.message, code: error.code });
      }
      console.error("Subject/task request failed.", error?.code || error?.name || "unknown error");
      return response.status(503).json({
        error: "Subject and task storage is unavailable.",
        code: "STORAGE_UNAVAILABLE"
      });
    });
}

module.exports = { endpoint };
