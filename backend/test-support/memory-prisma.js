"use strict";

const { randomUUID } = require("node:crypto");

function prismaError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function copy(value) {
  return structuredClone(value);
}

function applyData(record, data) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in value) {
      record[key] += value.increment;
    } else {
      record[key] = copy(value);
    }
  }
  return record;
}

function matchesValue(actual, expected) {
  if (expected === null) return actual === null || actual === undefined;
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
  if (expected && typeof expected === "object" && !(expected instanceof Date)) {
    if (Object.hasOwn(expected, "not") && actual === expected.not) return false;
    if (Object.hasOwn(expected, "gte") && !(actual instanceof Date && actual >= expected.gte)) return false;
    if (Object.hasOwn(expected, "lte") && !(actual instanceof Date && actual <= expected.lte)) return false;
    if (Object.hasOwn(expected, "gt") && !(actual instanceof Date ? actual > expected.gt : actual > expected.gt)) return false;
    if (Object.hasOwn(expected, "lt") && !(actual instanceof Date && actual < expected.lt)) return false;
    return true;
  }
  return actual === expected;
}

function matchesWhere(record, where = {}) {
  for (const [key, expected] of Object.entries(where)) {
    if (key === "AND") {
      if (!expected.every(condition => matchesWhere(record, condition))) return false;
    } else if (key === "OR") {
      if (!expected.some(condition => matchesWhere(record, condition))) return false;
    } else if (!matchesValue(record[key], expected)) return false;
  }
  return true;
}

function withSubject(task, subjects, include) {
  const result = copy(task);
  if (include?.subject) {
    const subject = subjects.get(task.subjectId);
    result.subject = subject ? copy(subject) : null;
  }
  return result;
}

function createMemoryPrisma({ now = new Date("2026-12-17T10:00:00.000Z") } = {}) {
  const sessions = new Map();
  const checkpoints = new Map();
  const subjects = new Map();
  const tasks = new Map();
  let currentTime = new Date(now);
  let transactionTail = Promise.resolve();
  let failCheckpointCreate = false;

  const client = {};
  const tx = {
    $queryRaw: async () => [{ now: new Date(currentTime) }],
    subject: {
      findUnique: async ({ where }) => {
        const subject = subjects.get(where.id);
        return subject && matchesWhere(subject, where) ? copy(subject) : null;
      },
      findFirst: async ({ where = {} } = {}) => copy([...subjects.values()].find(row => matchesWhere(row, where)) || null),
      findMany: async ({ where = {}, orderBy = [] } = {}) => {
        const rows = [...subjects.values()].filter(row => matchesWhere(row, where)).map(copy);
        if (orderBy.length) rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        return rows;
      },
      count: async ({ where = {} } = {}) => [...subjects.values()].filter(row => matchesWhere(row, where)).length,
      create: async ({ data }) => {
        const subject = {
          id: data.id || randomUUID(), name: data.name,
          userId: data.userId ?? null,
          createdAt: new Date(currentTime), updatedAt: new Date(currentTime)
        };
        subjects.set(subject.id, subject);
        return copy(subject);
      },
      update: async ({ where, data }) => {
        const subject = subjects.get(where.id);
        if (!subject || !matchesWhere(subject, where)) throw prismaError("P2025", "Subject not found.");
        applyData(subject, data);
        subject.updatedAt = new Date(currentTime);
        return copy(subject);
      },
      delete: async ({ where }) => {
        const subject = subjects.get(where.id);
        if (!subject || !matchesWhere(subject, where)) throw prismaError("P2025", "Subject not found.");
        if ([...tasks.values()].some(task => task.subjectId === where.id)) {
          throw prismaError("P2003", "Subject is referenced by tasks.");
        }
        subjects.delete(where.id);
        for (const session of sessions.values()) {
          if (session.subjectId === where.id) session.subjectId = null;
        }
        return copy(subject);
      }
    },
    task: {
      findUnique: async ({ where, include }) => {
        const task = tasks.get(where.id);
        return task && matchesWhere(task, where) ? withSubject(task, subjects, include) : null;
      },
      findFirst: async ({ where = {}, include } = {}) => {
        const task = [...tasks.values()].find(row => matchesWhere(row, where));
        return task ? withSubject(task, subjects, include) : null;
      },
      findMany: async ({ where = {}, orderBy = [], take = Infinity, include } = {}) => {
        const rows = [...tasks.values()].filter(task => matchesWhere(task, where));
        rows.sort((a, b) => {
          const aDue = a.dueDate;
          const bDue = b.dueDate;
          if (aDue === null && bDue !== null) return 1;
          if (aDue !== null && bDue === null) return -1;
          if (aDue && bDue && aDue.getTime() !== bDue.getTime()) return aDue - bDue;
          return a.id.localeCompare(b.id);
        });
        return rows.slice(0, take).map(row => withSubject(row, subjects, include));
      },
      count: async ({ where = {} } = {}) => [...tasks.values()].filter(row => matchesWhere(row, where)).length,
      create: async ({ data, include }) => {
        const subject = subjects.get(data.subjectId);
        if (!subject || (subject.userId ?? null) !== (data.userId ?? null)) {
          throw prismaError("P2003", "Subject does not exist or has a different owner.");
        }
        const task = {
          id: data.id || randomUUID(), subjectId: data.subjectId, userId: data.userId ?? null, title: data.title,
          description: data.description ?? null, priority: data.priority || "MEDIUM",
          status: data.status || "TODO", dueDate: copy(data.dueDate ?? null),
          completedAt: copy(data.completedAt ?? null), createdAt: new Date(currentTime), updatedAt: new Date(currentTime)
        };
        tasks.set(task.id, task);
        return withSubject(task, subjects, include);
      },
      update: async ({ where, data, include }) => {
        const task = tasks.get(where.id);
        if (!task || !matchesWhere(task, where)) throw prismaError("P2025", "Task not found.");
        const nextSubjectId = data.subjectId || task.subjectId;
        const destination = subjects.get(nextSubjectId);
        if (!destination || (destination.userId ?? null) !== (task.userId ?? null)) {
          throw prismaError("P2003", "Subject does not exist or has a different owner.");
        }
        if (nextSubjectId !== task.subjectId && [...sessions.values()].some(session => session.taskId === task.id)) {
          throw prismaError("P2003", "Task is referenced by sessions.");
        }
        applyData(task, data);
        task.updatedAt = new Date(currentTime);
        return withSubject(task, subjects, include);
      },
      delete: async ({ where }) => {
        const task = tasks.get(where.id);
        if (!task || !matchesWhere(task, where)) throw prismaError("P2025", "Task not found.");
        tasks.delete(where.id);
        for (const session of sessions.values()) {
          if (session.taskId === where.id) {
            session.taskId = null;
            session.taskSubjectId = null;
          }
        }
        return copy(task);
      }
    },
    studySession: {
      findUnique: async ({ where }) => {
        const session = sessions.get(where.id);
        return session && matchesWhere(session, where) ? copy(session) : null;
      },
      findFirst: async ({ where = {} }) => copy([...sessions.values()].find(session => matchesWhere(session, where)) || null),
      create: async ({ data }) => {
        const userId = data.userId ?? null;
        if ((data.status || "IN_PROGRESS") === "IN_PROGRESS"
          && [...sessions.values()].some(session => session.status === "IN_PROGRESS"
            && (session.userId ?? null) === userId)) {
          throw prismaError("P2002", "Unique active session index violation.");
        }
        if (sessions.has(data.id)) throw prismaError("P2002", "Session ID already exists.");
        if (data.subjectId) {
          const subject = subjects.get(data.subjectId);
          if (!subject || (subject.userId ?? null) !== userId) throw prismaError("P2003", "Subject does not exist or has a different owner.");
        }
        if (data.taskId) {
          const task = tasks.get(data.taskId);
          if (!task || (task.userId ?? null) !== userId || task.subjectId !== data.taskSubjectId
            || data.taskSubjectId !== data.subjectId) {
            throw prismaError("P2003", "Task and subject association is inconsistent.");
          }
        }
        const session = {
          id: data.id,
          startedAt: copy(data.startedAt || currentTime),
          endedAt: null,
          plannedDurationSeconds: data.plannedDurationSeconds,
          actualDurationSeconds: 0,
          activeDurationRemainderMilliseconds: 0,
          activeSegmentStartedAt: copy(data.activeSegmentStartedAt || null),
          status: "IN_PROGRESS",
          completedOn: null,
          version: 0,
          checkpointSequence: 0,
          subjectId: data.subjectId ?? null,
          taskId: data.taskId ?? null,
          taskSubjectId: data.taskSubjectId ?? null,
          userId,
          subjectNameAtStart: data.subjectNameAtStart ?? null,
          taskTitleAtStart: data.taskTitleAtStart ?? null,
          createdAt: copy(data.startedAt || currentTime),
          updatedAt: copy(data.startedAt || currentTime)
        };
        sessions.set(session.id, session);
        return copy(session);
      },
      updateMany: async ({ where, data }) => {
        const session = sessions.get(where.id);
        if (!session || !matchesWhere(session, where)) return { count: 0 };
        applyData(session, data);
        return { count: 1 };
      },
      count: async ({ where = {} } = {}) => [...sessions.values()].filter(row => matchesWhere(row, where)).length
    },
    studySessionCheckpoint: {
      findUnique: async ({ where }) => copy(checkpoints.get(where.operationId) || null),
      create: async ({ data }) => {
        if (failCheckpointCreate) {
          failCheckpointCreate = false;
          throw prismaError("P1001", "Injected isolated test failure.");
        }
        if (!sessions.has(data.sessionId)) throw prismaError("P2003", "Session does not exist.");
        if (checkpoints.has(data.operationId)
          || [...checkpoints.values()].some(item => item.sessionId === data.sessionId && item.sequence === data.sequence)) {
          throw prismaError("P2002", "Checkpoint uniqueness violation.");
        }
        checkpoints.set(data.operationId, copy(data));
        return copy(data);
      }
    }
  };

  Object.assign(client, tx);
  client.$transaction = async (callback) => {
    const previous = transactionTail;
    let release;
    transactionTail = new Promise(resolve => { release = resolve; });
    await previous;
    const sessionSnapshot = copy([...sessions.entries()]);
    const checkpointSnapshot = copy([...checkpoints.entries()]);
    const subjectSnapshot = copy([...subjects.entries()]);
    const taskSnapshot = copy([...tasks.entries()]);
    try {
      return await callback(tx);
    } catch (error) {
      sessions.clear();
      checkpoints.clear();
      subjects.clear();
      tasks.clear();
      for (const [key, value] of sessionSnapshot) sessions.set(key, value);
      for (const [key, value] of checkpointSnapshot) checkpoints.set(key, value);
      for (const [key, value] of subjectSnapshot) subjects.set(key, value);
      for (const [key, value] of taskSnapshot) tasks.set(key, value);
      throw error;
    } finally {
      release();
    }
  };
  client.$disconnect = async () => {};
  client.advance = milliseconds => { currentTime = new Date(currentTime.getTime() + milliseconds); };
  client.setTime = date => { currentTime = new Date(date); };
  client.failNextCheckpointCreate = () => { failCheckpointCreate = true; };
  client.snapshot = () => ({
    sessions: copy([...sessions.values()]), checkpoints: copy([...checkpoints.values()]),
    subjects: copy([...subjects.values()]), tasks: copy([...tasks.values()])
  });
  return client;
}

module.exports = { createMemoryPrisma };
