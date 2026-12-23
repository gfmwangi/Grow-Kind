"use strict";

const express = require("express");
const { invalid } = require("../resources/errors");
const { endpoint } = require("../resources/route-utils");
const { isUuid, rejectUnknownFields } = require("../resources/validation");

function createSubjectRouter(getSubjectService, getTaskService) {
  const router = express.Router();

  router.get("/", endpoint(getSubjectService, async (service, request) => ({
    body: await service.listSubjects(request.user.id)
  })));

  router.post("/", endpoint(getSubjectService, async (service, request) => {
    const unknown = rejectUnknownFields(request.body, ["name"]);
    if (unknown) invalid(unknown);
    return { status: 201, body: await service.createSubject(request.user.id, request.body) };
  }));

  router.get("/:subjectId/tasks", endpoint(getTaskService, async (service, request) => {
    if (!isUuid(request.params.subjectId)) invalid("Subject ID must be a UUID.");
    return { body: await service.listTasks(request.user.id, request.query, request.params.subjectId) };
  }));

  router.post("/:subjectId/tasks", endpoint(getTaskService, async (service, request) => {
    if (!isUuid(request.params.subjectId)) invalid("Subject ID must be a UUID.");
    const unknown = rejectUnknownFields(request.body, ["title", "description", "priority", "status", "dueDate"]);
    if (unknown) invalid(unknown);
    return { status: 201, body: await service.createTask(request.user.id, request.params.subjectId, request.body) };
  }));

  router.get("/:id", endpoint(getSubjectService, async (service, request) => ({
    body: await service.getSubject(request.params.id, request.user.id)
  })));

  router.patch("/:id", endpoint(getSubjectService, async (service, request) => {
    const unknown = rejectUnknownFields(request.body, ["name"]);
    if (unknown) invalid(unknown);
    if (!Object.hasOwn(request.body, "name")) invalid("At least one supported subject field is required.");
    return { body: await service.updateSubject(request.params.id, request.user.id, request.body) };
  }));

  router.delete("/:id", endpoint(getSubjectService, async (service, request) => ({
    body: await service.deleteSubject(request.params.id, request.user.id)
  })));

  return router;
}

module.exports = { createSubjectRouter };
