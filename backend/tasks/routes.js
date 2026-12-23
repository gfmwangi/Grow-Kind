"use strict";

const express = require("express");
const { invalid } = require("../resources/errors");
const { endpoint } = require("../resources/route-utils");
const { rejectUnknownFields } = require("../resources/validation");

function createTaskRouter(getService) {
  const router = express.Router();
  const taskFields = ["title", "description", "priority", "status", "dueDate", "subjectId"];

  router.get("/", endpoint(getService, async (service, request) => ({
    body: await service.listTasks(request.user.id, request.query)
  })));

  router.get("/:id", endpoint(getService, async (service, request) => ({
    body: await service.getTask(request.params.id, request.user.id)
  })));

  router.patch("/:id", endpoint(getService, async (service, request) => {
    const unknown = rejectUnknownFields(request.body, taskFields);
    if (unknown) invalid(unknown);
    return { body: await service.updateTask(request.params.id, request.user.id, request.body) };
  }));

  router.delete("/:id", endpoint(getService, async (service, request) => ({
    body: await service.deleteTask(request.params.id, request.user.id)
  })));

  return router;
}

module.exports = { createTaskRouter };
