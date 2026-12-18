"use strict";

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

function createMemoryPrisma({ now = new Date("2026-12-17T10:00:00.000Z") } = {}) {
  const sessions = new Map();
  const checkpoints = new Map();
  let currentTime = new Date(now);
  let transactionTail = Promise.resolve();
  let failCheckpointCreate = false;

  const client = {};
  const tx = {
    $queryRaw: async () => [{ now: new Date(currentTime) }],
    studySession: {
      findUnique: async ({ where }) => copy(sessions.get(where.id) || null),
      findFirst: async ({ where }) => copy([...sessions.values()].find(session => session.status === where.status) || null),
      create: async ({ data }) => {
        if ((data.status || "IN_PROGRESS") === "IN_PROGRESS"
          && [...sessions.values()].some(session => session.status === "IN_PROGRESS")) {
          throw prismaError("P2002", "Unique active session index violation.");
        }
        if (sessions.has(data.id)) throw prismaError("P2002", "Session ID already exists.");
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
          createdAt: copy(data.startedAt || currentTime),
          updatedAt: copy(data.startedAt || currentTime)
        };
        sessions.set(session.id, session);
        return copy(session);
      },
      updateMany: async ({ where, data }) => {
        const session = sessions.get(where.id);
        if (!session || session.status !== where.status || session.version !== where.version) return { count: 0 };
        applyData(session, data);
        return { count: 1 };
      }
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
    try {
      return await callback(tx);
    } catch (error) {
      sessions.clear();
      checkpoints.clear();
      for (const [key, value] of sessionSnapshot) sessions.set(key, value);
      for (const [key, value] of checkpointSnapshot) checkpoints.set(key, value);
      throw error;
    } finally {
      release();
    }
  };
  client.$disconnect = async () => {};
  client.advance = milliseconds => { currentTime = new Date(currentTime.getTime() + milliseconds); };
  client.setTime = date => { currentTime = new Date(date); };
  client.failNextCheckpointCreate = () => { failCheckpointCreate = true; };
  client.snapshot = () => ({ sessions: copy([...sessions.values()]), checkpoints: copy([...checkpoints.values()]) });
  return client;
}

module.exports = { createMemoryPrisma };
