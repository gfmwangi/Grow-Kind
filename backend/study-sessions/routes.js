"use strict";

const express = require("express");
const { StudySessionError, isUuid } = require("./service");

function createStudySessionRouter(getService) {
  const router = express.Router();

  function serviceFor(request, response, next, action) {
    Promise.resolve()
      .then(() => action(getService()))
      .then(({ status = 200, body }) => response.status(status).json(body))
      .catch((error) => {
        if (error instanceof StudySessionError) {
          const payload = { error: error.message, code: error.code };
          if (error.details) Object.assign(payload, error.details);
          return response.status(error.status).json(payload);
        }
        // Keep database details and stack traces out of the public API response.
        console.error("Study session request failed.", error?.code || error?.name || "unknown error");
        return response.status(503).json({
          error: "Study session storage is unavailable. The last confirmed session state has not changed.",
          code: "STORAGE_UNAVAILABLE"
        });
      });
  }

  function validateSessionId(request, response, next) {
    if (!isUuid(request.params.id)) {
      return response.status(400).json({ error: "Session ID must be a UUID.", code: "VALIDATION_ERROR" });
    }
    next();
  }

  function expectedVersion(body) {
    if (!Number.isInteger(body?.expectedVersion) || body.expectedVersion < 0) {
      return null;
    }
    return body.expectedVersion;
  }

  router.post("/", (request, response, next) => serviceFor(request, response, next, async (service) => {
    const { id, plannedDurationSeconds } = request.body || {};
    if (!isUuid(id)) {
      return { status: 400, body: { error: "id must be a UUID that is reused when retrying start.", code: "VALIDATION_ERROR" } };
    }
    if (!Number.isInteger(plannedDurationSeconds) || plannedDurationSeconds < 60 || plannedDurationSeconds > 10800) {
      return { status: 400, body: { error: "plannedDurationSeconds must be an integer from 60 to 10800.", code: "VALIDATION_ERROR" } };
    }
    const result = await service.start({ id, plannedDurationSeconds });
    return { status: result.replayed ? 200 : 201, body: result };
  }));

  router.get("/current", (request, response, next) => serviceFor(request, response, next, async (service) => ({
    body: await service.getCurrent()
  })));

  router.post("/:id/pause", validateSessionId, (request, response, next) => serviceFor(request, response, next, async (service) => {
    const version = expectedVersion(request.body);
    if (version === null) return { status: 400, body: { error: "expectedVersion must be a non-negative integer.", code: "VALIDATION_ERROR" } };
    return { body: await service.pause({ id: request.params.id, expectedVersion: version }) };
  }));

  router.post("/:id/resume", validateSessionId, (request, response, next) => serviceFor(request, response, next, async (service) => {
    const version = expectedVersion(request.body);
    if (version === null) return { status: 400, body: { error: "expectedVersion must be a non-negative integer.", code: "VALIDATION_ERROR" } };
    const { recover = false } = request.body || {};
    if (typeof recover !== "boolean") {
      return { status: 400, body: { error: "recover must be a boolean.", code: "VALIDATION_ERROR" } };
    }
    return { body: await service.resume({ id: request.params.id, expectedVersion: version, recover }) };
  }));

  router.post("/:id/checkpoints", validateSessionId, (request, response, next) => serviceFor(request, response, next, async (service) => {
    const { operationId, expectedSequence, expectedVersion } = request.body || {};
    if (!isUuid(operationId) || !Number.isInteger(expectedSequence) || expectedSequence < 1
      || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return {
        status: 400,
        body: { error: "operationId must be a UUID; expectedSequence and expectedVersion must be valid integers.", code: "VALIDATION_ERROR" }
      };
    }
    return { body: await service.checkpoint({
      id: request.params.id,
      operationId,
      expectedSequence,
      expectedVersion
    }) };
  }));

  router.post("/:id/complete", validateSessionId, (request, response, next) => serviceFor(request, response, next, async (service) => {
    const version = expectedVersion(request.body);
    if (version === null) return { status: 400, body: { error: "expectedVersion must be a non-negative integer.", code: "VALIDATION_ERROR" } };
    return { body: await service.complete({
      id: request.params.id,
      expectedVersion: version,
      completedOn: request.body?.completedOn
    }) };
  }));

  router.post("/:id/abandon", validateSessionId, (request, response, next) => serviceFor(request, response, next, async (service) => {
    const version = expectedVersion(request.body);
    if (version === null) return { status: 400, body: { error: "expectedVersion must be a non-negative integer.", code: "VALIDATION_ERROR" } };
    const { discardUncheckpointed = false } = request.body || {};
    if (typeof discardUncheckpointed !== "boolean") {
      return { status: 400, body: { error: "discardUncheckpointed must be a boolean.", code: "VALIDATION_ERROR" } };
    }
    return { body: await service.abandon({
      id: request.params.id,
      expectedVersion: version,
      discardUncheckpointed
    }) };
  }));

  return router;
}

module.exports = { createStudySessionRouter };
