"use strict";

const { conflict, invalid, notFound } = require("../resources/errors");
const {
  dateValue, isUuid, isValidDate, isoDate, isRecord, parseName, parseOptionalText
} = require("../resources/validation");
const { decodeSignedCursor, encodeSignedCursor, signingKey } = require("../resources/signed-cursor");

const STATUSES = new Set(["TODO", "IN_PROGRESS", "COMPLETED"]);
const PRIORITIES = new Set(["LOW", "MEDIUM", "HIGH"]);
const LIST_FIELDS = new Set(["subjectId", "status", "priority", "dueFrom", "dueTo", "dueState", "asOf", "limit", "cursor"]);
const FILTER_KEYS = ["asOf", "dueFrom", "dueState", "dueTo", "priority", "status", "subjectId"];
const CURSOR_KEYS = ["filters", "position", "userId", "version"];
const POSITION_KEYS = ["dueDate", "id"];

function taskDto(task, userId) {
  return {
    id: task.id,
    subjectId: task.subjectId,
    subject: task.subject?.userId === userId ? { id: task.subject.id, name: task.subject.name } : null,
    title: task.title,
    description: task.description,
    priority: task.priority,
    status: task.status,
    dueDate: isoDate(task.dueDate),
    completedAt: task.completedAt?.toISOString() || null,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString()
  };
}

function scalarQuery(query, key) {
  const value = query[key];
  if (value !== undefined && typeof value !== "string") invalid(`${key} must be supplied once as a string.`);
  return value;
}

function normalizeFilters(query = {}, fixedSubjectId) {
  if (!isRecord(query)) invalid("Task filters must be query parameters.");
  const unknown = Object.keys(query).find(key => !LIST_FIELDS.has(key));
  if (unknown) invalid(`Unknown task filter: ${unknown}.`);

  const requestedSubjectId = scalarQuery(query, "subjectId");
  if (requestedSubjectId !== undefined && !isUuid(requestedSubjectId)) invalid("subjectId must be a UUID.");
  if (fixedSubjectId && requestedSubjectId && requestedSubjectId.toLowerCase() !== fixedSubjectId) {
    invalid("subjectId does not match the subject in the request path.");
  }
  const subjectId = (fixedSubjectId || requestedSubjectId || null)?.toLowerCase() || null;

  const status = scalarQuery(query, "status") ?? null;
  if (status !== null && !STATUSES.has(status)) invalid("status must be TODO, IN_PROGRESS, or COMPLETED.");
  const priority = scalarQuery(query, "priority") ?? null;
  if (priority !== null && !PRIORITIES.has(priority)) invalid("priority must be LOW, MEDIUM, or HIGH.");

  const dueFrom = scalarQuery(query, "dueFrom") ?? null;
  const dueTo = scalarQuery(query, "dueTo") ?? null;
  if (dueFrom !== null && !isValidDate(dueFrom)) invalid("dueFrom must be a real YYYY-MM-DD date.");
  if (dueTo !== null && !isValidDate(dueTo)) invalid("dueTo must be a real YYYY-MM-DD date.");
  if (dueFrom && dueTo && dueFrom > dueTo) invalid("dueFrom must be on or before dueTo.");

  const dueState = scalarQuery(query, "dueState") ?? null;
  if (dueState !== null && !["upcoming", "overdue"].includes(dueState)) {
    invalid("dueState must be upcoming or overdue.");
  }
  const asOf = scalarQuery(query, "asOf") ?? null;
  if (asOf !== null && !isValidDate(asOf)) invalid("asOf must be a real YYYY-MM-DD date.");
  if (dueState && !asOf) invalid("asOf is required when dueState is supplied.");

  return { subjectId, status, priority, dueFrom, dueTo, dueState, asOf };
}

function validCursorPayload(payload, filters, userId) {
  if (Object.keys(payload).sort().join(",") !== CURSOR_KEYS.join(",") || payload.version !== 1) return false;
  if (typeof payload.userId !== "string" || payload.userId.toLowerCase() !== userId.toLowerCase()) return false;
  if (!isRecord(payload.filters) || Object.keys(payload.filters).sort().join(",") !== FILTER_KEYS.join(",")) return false;
  if (FILTER_KEYS.some(key => payload.filters[key] !== filters[key])) return false;
  if (!isRecord(payload.position) || Object.keys(payload.position).sort().join(",") !== POSITION_KEYS.join(",")) return false;
  return (payload.position.dueDate === null || isValidDate(payload.position.dueDate))
    && isUuid(payload.position.id);
}

function addCursorCondition(conditions, position) {
  if (position.dueDate === null) {
    conditions.push({ dueDate: null, id: { gt: position.id } });
    return;
  }
  const dueDate = dateValue(position.dueDate);
  conditions.push({
    OR: [
      { dueDate: { gt: dueDate } },
      { dueDate: null },
      { dueDate, id: { gt: position.id } }
    ]
  });
}

function createTaskService(prisma, { cursorSecret } = {}) {
  const key = signingKey(cursorSecret);

  function parseTaskInput(input, { create = false } = {}) {
    if (!isRecord(input)) invalid("Request body must be a JSON object.");
    const data = {};
    if (create || Object.hasOwn(input, "title")) {
      const title = parseName(input.title, 200);
      if (!title) invalid("title must be a non-empty string of at most 200 characters.");
      data.title = title;
    }
    if (Object.hasOwn(input, "description")) {
      const parsed = parseOptionalText(input.description, 5000);
      if (!parsed.valid) invalid("description must be a string or null with at most 5000 characters.");
      data.description = parsed.value;
    }
    if (Object.hasOwn(input, "priority")) {
      if (!PRIORITIES.has(input.priority)) invalid("priority must be LOW, MEDIUM, or HIGH.");
      data.priority = input.priority;
    }
    if (Object.hasOwn(input, "status")) {
      if (!STATUSES.has(input.status)) invalid("status must be TODO, IN_PROGRESS, or COMPLETED.");
      data.status = input.status;
    }
    if (Object.hasOwn(input, "dueDate")) {
      if (input.dueDate === null) data.dueDate = null;
      else if (isValidDate(input.dueDate)) data.dueDate = dateValue(input.dueDate);
      else invalid("dueDate must be null or a real YYYY-MM-DD date.");
    }
    if (!create && Object.hasOwn(input, "subjectId")) {
      if (!isUuid(input.subjectId)) invalid("subjectId must be a UUID.");
      data.subjectId = input.subjectId.toLowerCase();
    }
    if (!create && Object.keys(data).length === 0) invalid("At least one supported task field is required.");
    return data;
  }

  async function listTasks(userId, query = {}, fixedSubjectId) {
    if (fixedSubjectId && !isUuid(fixedSubjectId)) invalid("Subject ID must be a UUID.");
    const filters = normalizeFilters(query, fixedSubjectId?.toLowerCase());
    const limitValue = scalarQuery(query, "limit");
    const limit = limitValue === undefined ? 20 : (/^[1-9]\d*$/.test(limitValue) ? Number(limitValue) : NaN);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid("limit must be an integer from 1 to 100.");
    const cursor = scalarQuery(query, "cursor");

    if (fixedSubjectId && !await prisma.subject.findFirst({
      where: { id: fixedSubjectId.toLowerCase(), userId }
    })) {
      notFound("subject");
    }

    const conditions = [{ userId }];
    if (filters.subjectId) conditions.push({ subjectId: filters.subjectId });
    if (filters.status) conditions.push({ status: filters.status });
    if (filters.priority) conditions.push({ priority: filters.priority });
    if (filters.dueFrom || filters.dueTo) {
      conditions.push({ dueDate: {
        ...(filters.dueFrom ? { gte: dateValue(filters.dueFrom) } : {}),
        ...(filters.dueTo ? { lte: dateValue(filters.dueTo) } : {})
      } });
    }
    if (filters.dueState === "upcoming") {
      conditions.push({ status: { not: "COMPLETED" } }, { dueDate: { gte: dateValue(filters.asOf) } });
    } else if (filters.dueState === "overdue") {
      conditions.push({ status: { not: "COMPLETED" } }, { dueDate: { lt: dateValue(filters.asOf) } });
    }

    if (cursor !== undefined) {
      const payload = decodeSignedCursor(cursor, key, value => validCursorPayload(value, filters, userId));
      if (!payload) invalid("cursor is malformed, invalid, or does not match the current filters.");
      addCursorCondition(conditions, payload.position);
    }

    const rows = await prisma.task.findMany({
      where: conditions.length ? { AND: conditions } : {},
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { id: "asc" }],
      take: limit + 1,
      include: { subject: { select: { id: true, name: true, userId: true } } }
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore ? encodeSignedCursor({
      filters, userId,
      position: { dueDate: isoDate(last.dueDate), id: last.id }
    }, key) : null;
    return { items: page.map(task => taskDto(task, userId)), nextCursor };
  }

  async function getTask(id, userId) {
    if (!isUuid(id)) invalid("Task ID must be a UUID.");
    const task = await prisma.task.findFirst({
      where: { id: id.toLowerCase(), userId }, include: { subject: true }
    });
    if (!task) notFound("task");
    return { task: taskDto(task, userId) };
  }

  async function createTask(userId, subjectId, input) {
    if (!isUuid(subjectId)) invalid("Subject ID must be a UUID.");
    const data = parseTaskInput(input, { create: true });
    const status = data.status || "TODO";
    const timestamp = status === "COMPLETED" ? new Date() : null;
    try {
      const task = await prisma.$transaction(async tx => {
        const subject = await tx.subject.findFirst({ where: { id: subjectId.toLowerCase(), userId } });
        if (!subject) notFound("subject");
        return tx.task.create({
          data: { ...data, subjectId: subject.id, userId, status, completedAt: timestamp },
          include: { subject: true }
        });
      }, { isolationLevel: "Serializable" });
      return { task: taskDto(task, userId) };
    } catch (error) {
      if (error?.code === "P2003" || error?.code === "P2025") notFound("subject");
      throw error;
    }
  }

  async function updateTask(id, userId, input) {
    if (!isUuid(id)) invalid("Task ID must be a UUID.");
    const data = parseTaskInput(input);
    try {
      const task = await prisma.$transaction(async tx => {
        const existing = await tx.task.findFirst({ where: { id: id.toLowerCase(), userId } });
        if (!existing) notFound("task");
        if (data.subjectId && data.subjectId !== existing.subjectId) {
          const destination = await tx.subject.findFirst({ where: { id: data.subjectId, userId } });
          if (!destination) notFound("subject");
          if (await tx.studySession.count({ where: { taskId: existing.id, userId } }) > 0) {
            conflict("TASK_SUBJECT_LOCKED", "A task linked to study sessions cannot be reassigned.");
          }
        }

        if (Object.hasOwn(data, "status")) {
          data.completedAt = data.status === "COMPLETED"
            ? (existing.status === "COMPLETED" ? existing.completedAt || new Date() : new Date())
            : null;
        }
        return tx.task.update({
          where: { id: existing.id, userId }, data,
          include: { subject: true }
        });
      }, { isolationLevel: "Serializable" });
      return { task: taskDto(task, userId) };
    } catch (error) {
      if (error?.code === "P2025") notFound("task");
      if (error?.code === "P2003") conflict("TASK_SUBJECT_LOCKED", "The task's subject cannot be changed while a study session references it.");
      if (error?.code === "P2034") conflict("CONCURRENT_UPDATE", "The task changed during this request. Reload and retry.");
      throw error;
    }
  }

  async function deleteTask(id, userId) {
    if (!isUuid(id)) invalid("Task ID must be a UUID.");
    try {
      await prisma.task.delete({ where: { id: id.toLowerCase(), userId } });
      return { deleted: true };
    } catch (error) {
      if (error?.code === "P2025") notFound("task");
      throw error;
    }
  }

  return { listTasks, getTask, createTask, updateTask, deleteTask };
}

module.exports = { createTaskService, normalizeFilters, taskDto };
