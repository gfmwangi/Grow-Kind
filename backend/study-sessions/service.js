"use strict";

const ACTIVE = "IN_PROGRESS";
const COMPLETED = "COMPLETED";
const ABANDONED = "ABANDONED";

class StudySessionError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "StudySessionError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function fail(status, code, message, details) {
  throw new StudySessionError(status, code, message, details);
}

function toSessionDto(session) {
  if (!session) return null;
  return {
    id: session.id,
    status: session.status,
    plannedDurationSeconds: session.plannedDurationSeconds,
    actualDurationSeconds: session.actualDurationSeconds,
    activeDurationRemainderMilliseconds: session.activeDurationRemainderMilliseconds,
    actualDurationMilliseconds:
      session.actualDurationSeconds * 1000 + session.activeDurationRemainderMilliseconds,
    activeSegmentStartedAt: session.activeSegmentStartedAt?.toISOString() || null,
    startedAt: session.startedAt.toISOString(),
    endedAt: session.endedAt?.toISOString() || null,
    completedOn: session.completedOn ? session.completedOn.toISOString().slice(0, 10) : null,
    version: session.version,
    checkpointSequence: session.checkpointSequence,
    subjectId: session.subjectId ?? null,
    taskId: session.taskId ?? null,
    taskSubjectId: session.taskSubjectId ?? null,
    subjectNameAtStart: session.subjectNameAtStart ?? null,
    taskTitleAtStart: session.taskTitleAtStart ?? null
  };
}

function isValidCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function accrue(session, now) {
  let elapsedMilliseconds = 0;
  if (session.activeSegmentStartedAt) {
    elapsedMilliseconds = now.getTime() - session.activeSegmentStartedAt.getTime();
    if (elapsedMilliseconds < 0) {
      fail(409, "CLOCK_CONFLICT", "The server clock moved behind the active segment. Reload the session and retry.");
    }
  }
  const combined = session.activeDurationRemainderMilliseconds + elapsedMilliseconds;
  return {
    elapsedMilliseconds,
    actualDurationSeconds: session.actualDurationSeconds + Math.floor(combined / 1000),
    activeDurationRemainderMilliseconds: combined % 1000
  };
}

function isPrismaCode(error, code) {
  return error && error.code === code;
}

function authenticatedOwnerId(userId) {
  if (!isUuid(userId)) fail(401, "AUTHENTICATION_REQUIRED", "Authentication is required.");
  return userId.toLowerCase();
}

function createStudySessionService(prisma) {
  async function transaction(callback) {
    try {
      return await prisma.$transaction(callback, { isolationLevel: "Serializable" });
    } catch (error) {
      if (error instanceof StudySessionError) throw error;
      if (isPrismaCode(error, "P2034")) {
        fail(409, "CONCURRENT_UPDATE", "The session changed in another request. Reload it and retry.");
      }
      throw error;
    }
  }

  async function databaseCall(callback) {
    try {
      return await callback();
    } catch (error) {
      if (error instanceof StudySessionError) throw error;
      if (isPrismaCode(error, "P2034")) {
        fail(409, "CONCURRENT_UPDATE", "The session changed in another request. Reload it and retry.");
      }
      throw error;
    }
  }

  async function databaseNow(tx) {
    const rows = await tx.$queryRaw`SELECT CURRENT_TIMESTAMP AS "now"`;
    return rows[0].now;
  }

  async function requiredSession(tx, id, userId) {
    userId = authenticatedOwnerId(userId);
    const session = await tx.studySession.findFirst({ where: { id, userId } });
    if (!session) fail(404, "SESSION_NOT_FOUND", "Study session was not found.");
    return session;
  }

  async function sessionAfterWriteConflict(id, userId, error, predicate) {
    if (!(error instanceof StudySessionError)
      || !["CONCURRENT_UPDATE", "VERSION_CONFLICT"].includes(error.code)) return null;
    const session = await prisma.studySession.findFirst({ where: { id, userId } }).catch(() => null);
    return session && predicate(session) ? session : null;
  }

  async function updateVersioned(tx, session, userId, expectedVersion, data) {
    const updated = await tx.studySession.updateMany({
      where: { id: session.id, userId, status: ACTIVE, version: expectedVersion },
      data: { ...data, version: { increment: 1 } }
    });
    if (updated.count !== 1) {
      fail(409, "VERSION_CONFLICT", "The session changed in another request. Reload it and retry.");
    }
    return tx.studySession.findFirst({ where: { id: session.id, userId } });
  }

  async function start({ userId, id, plannedDurationSeconds, subjectId = null, taskId = null }) {
    userId = authenticatedOwnerId(userId);
    if (!Number.isInteger(plannedDurationSeconds) || plannedDurationSeconds < 60 || plannedDurationSeconds > 10800) {
      fail(400, "VALIDATION_ERROR", "plannedDurationSeconds must be an integer from 60 to 10800.");
    }
    if ((subjectId !== null && !isUuid(subjectId)) || (taskId !== null && !isUuid(taskId))) {
      fail(400, "VALIDATION_ERROR", "subjectId and taskId must be UUIDs when supplied.");
    }
    if (taskId && !subjectId) fail(400, "VALIDATION_ERROR", "subjectId is required when taskId is supplied.");
    subjectId = subjectId?.toLowerCase() || null;
    taskId = taskId?.toLowerCase() || null;

    try {
      return await transaction(async (tx) => {
        const existing = await tx.studySession.findFirst({ where: { id, userId } });
        if (existing) {
          if (existing.plannedDurationSeconds !== plannedDurationSeconds
            || (existing.subjectId ?? null) !== subjectId || (existing.taskId ?? null) !== taskId) {
            fail(409, "IDEMPOTENCY_CONFLICT", "This session ID was already used with different session details.");
          }
          return { session: toSessionDto(existing), replayed: true };
        }

        let subject = null;
        let task = null;
        if (subjectId) {
          subject = await tx.subject.findFirst({ where: { id: subjectId, userId } });
          if (!subject) fail(404, "SUBJECT_NOT_FOUND", "Subject was not found.");
        }
        if (taskId) {
          task = await tx.task.findFirst({ where: { id: taskId, userId } });
          if (!task) fail(404, "TASK_NOT_FOUND", "Task was not found.");
          if (task.subjectId !== subjectId) {
            fail(400, "VALIDATION_ERROR", "taskId must belong to the supplied subjectId.");
          }
        }

        const now = await databaseNow(tx);
        const session = await tx.studySession.create({
          data: {
            id,
            startedAt: now,
            activeSegmentStartedAt: now,
            plannedDurationSeconds,
            userId,
            subjectId,
            taskId,
            taskSubjectId: taskId ? subjectId : null,
            subjectNameAtStart: subject?.name ?? null,
            taskTitleAtStart: task?.title ?? null
          }
        });
        return { session: toSessionDto(session), replayed: false };
      });
    } catch (error) {
      if (error instanceof StudySessionError && error.code !== "CONCURRENT_UPDATE") throw error;
      if (isPrismaCode(error, "P2002") || (error instanceof StudySessionError && error.code === "CONCURRENT_UPDATE")) {
        const existing = await prisma.studySession.findFirst({ where: { id, userId } }).catch(() => null);
        if (existing && existing.plannedDurationSeconds === plannedDurationSeconds
          && (existing.subjectId ?? null) === subjectId && (existing.taskId ?? null) === taskId) {
          return { session: toSessionDto(existing), replayed: true };
        }
        if (existing) fail(409, "IDEMPOTENCY_CONFLICT", "This session ID was already used with different session details.");
        const active = await prisma.studySession.findFirst({ where: { userId, status: ACTIVE } }).catch(() => null);
        if (active) fail(409, "ACTIVE_SESSION_EXISTS", "An unfinished study session already exists. Recover or abandon it before starting another.");
        if (error instanceof StudySessionError) throw error;
        fail(409, "IDEMPOTENCY_CONFLICT", "This session ID cannot be used for a new session.");
      }
      if (isPrismaCode(error, "P2003")) {
        fail(404, "ASSOCIATION_NOT_FOUND", "The selected subject or task no longer exists.");
      }
      throw error;
    }
  }

  async function getCurrent(userId) {
    userId = authenticatedOwnerId(userId);
    return databaseCall(async () => {
      const session = await prisma.studySession.findFirst({
        where: { userId, status: ACTIVE },
        orderBy: { startedAt: "asc" }
      });
      return { session: toSessionDto(session) };
    });
  }

  async function pause({ id, userId, expectedVersion }) {
    userId = authenticatedOwnerId(userId);
    try {
      return await databaseCall(() => transaction(async (tx) => {
      const session = await requiredSession(tx, id, userId);
      if (session.status !== ACTIVE) fail(409, "INVALID_TRANSITION", "Only an unfinished session can be paused.");
      if (!session.activeSegmentStartedAt) return { session: toSessionDto(session), replayed: true };
      if (session.version !== expectedVersion) fail(409, "VERSION_CONFLICT", "The session changed in another request. Reload it and retry.");
      const now = await databaseNow(tx);
      const duration = accrue(session, now);
      const updated = await updateVersioned(tx, session, userId, expectedVersion, {
        actualDurationSeconds: duration.actualDurationSeconds,
        activeDurationRemainderMilliseconds: duration.activeDurationRemainderMilliseconds,
        activeSegmentStartedAt: null,
        updatedAt: now
      });
      return { session: toSessionDto(updated), replayed: false };
      }));
    } catch (error) {
      const current = await sessionAfterWriteConflict(id, userId, error,
        session => session.status === ACTIVE && !session.activeSegmentStartedAt);
      if (current) return { session: toSessionDto(current), replayed: true };
      throw error;
    }
  }

  async function resume({ id, userId, expectedVersion, recover = false }) {
    userId = authenticatedOwnerId(userId);
    try {
      return await databaseCall(() => transaction(async (tx) => {
      const session = await requiredSession(tx, id, userId);
      if (session.status !== ACTIVE) fail(409, "INVALID_TRANSITION", "Only an unfinished session can be resumed.");
      if (session.version !== expectedVersion) fail(409, "VERSION_CONFLICT", "The session changed in another request. Reload it and retry.");
      if (session.activeSegmentStartedAt && !recover) {
        fail(409, "SESSION_ALREADY_RUNNING", "The session is already running. Set recover to true only when recovering after an interruption.");
      }
      const now = await databaseNow(tx);
      const updated = await updateVersioned(tx, session, userId, expectedVersion, {
        // On recovery, discard the interval after the last acknowledged checkpoint.
        activeSegmentStartedAt: now,
        updatedAt: now
      });
      return { session: toSessionDto(updated), replayed: false };
      }));
    } catch (error) {
      const current = await sessionAfterWriteConflict(id, userId, error,
        session => session.status === ACTIVE && Boolean(session.activeSegmentStartedAt)
          && session.version === expectedVersion + 1);
      if (current) return { session: toSessionDto(current), replayed: true };
      throw error;
    }
  }

  async function checkpoint({ id, userId, operationId, expectedSequence, expectedVersion }) {
    userId = authenticatedOwnerId(userId);
    try {
      return await databaseCall(() => transaction(async (tx) => {
      const session = await requiredSession(tx, id, userId);
      const prior = await tx.studySessionCheckpoint.findUnique({ where: { operationId } });
      if (prior) {
        if (prior.sessionId !== id) fail(409, "IDEMPOTENCY_CONFLICT", "This operation ID belongs to another session.");
        return { checkpoint: checkpointDto(prior), session: toSessionDto(session), replayed: true };
      }

      if (session.status !== ACTIVE || !session.activeSegmentStartedAt) {
        fail(409, "INVALID_TRANSITION", "Only a running study session can be checkpointed.");
      }
      if (session.version !== expectedVersion || expectedSequence !== session.checkpointSequence + 1) {
        fail(409, "VERSION_CONFLICT", "The checkpoint sequence or session version is stale. Reload the session and retry.");
      }

      const now = await databaseNow(tx);
      const duration = accrue(session, now);
      const updated = await updateVersioned(tx, session, userId, expectedVersion, {
        actualDurationSeconds: duration.actualDurationSeconds,
        activeDurationRemainderMilliseconds: duration.activeDurationRemainderMilliseconds,
        activeSegmentStartedAt: now,
        checkpointSequence: { increment: 1 },
        updatedAt: now
      });
      const receipt = await tx.studySessionCheckpoint.create({
        data: {
          operationId,
          sessionId: id,
          sequence: expectedSequence,
          accruedMilliseconds: duration.elapsedMilliseconds,
          checkpointAt: now,
          resultingVersion: updated.version
        }
      });
        return { checkpoint: checkpointDto(receipt), session: toSessionDto(updated), replayed: false };
      }));
    } catch (error) {
      const canBeLostResponseRetry = isPrismaCode(error, "P2002")
        || (error instanceof StudySessionError && error.code === "CONCURRENT_UPDATE");
      if (!canBeLostResponseRetry) throw error;
      const session = await prisma.studySession.findFirst({ where: { id, userId } }).catch(() => null);
      if (!session) fail(404, "SESSION_NOT_FOUND", "Study session was not found.");
      const receipt = await prisma.studySessionCheckpoint.findUnique({ where: { operationId } }).catch(() => null);
      if (!receipt) {
        if (isPrismaCode(error, "P2002")) {
          fail(409, "CHECKPOINT_CONFLICT", "The checkpoint sequence was already used. Reload the session and retry.");
        }
        throw error;
      }
      if (receipt.sessionId !== id) {
        fail(409, "IDEMPOTENCY_CONFLICT", "This operation ID belongs to another session.");
      }
      if (receipt.sessionId !== session.id) {
        fail(409, "IDEMPOTENCY_CONFLICT", "This operation ID belongs to another session.");
      }
      return { checkpoint: checkpointDto(receipt), session: toSessionDto(session), replayed: true };
    }
  }

  async function complete({ id, userId, expectedVersion, completedOn }) {
    userId = authenticatedOwnerId(userId);
    if (!isValidCalendarDate(completedOn)) {
      fail(400, "VALIDATION_ERROR", "completedOn must be a real calendar date in YYYY-MM-DD format.");
    }

    let result;
    try {
      result = await databaseCall(() => transaction(async (tx) => {
      const session = await requiredSession(tx, id, userId);
      if (session.status === COMPLETED) return { session: toSessionDto(session), replayed: true };
      if (session.status !== ACTIVE) fail(409, "INVALID_TRANSITION", "An abandoned session cannot be completed.");
      if (!session.activeSegmentStartedAt) fail(409, "INVALID_TRANSITION", "A paused session must be resumed before completion.");
      if (session.version !== expectedVersion) fail(409, "VERSION_CONFLICT", "The session changed in another request. Reload it and retry.");
      const now = await databaseNow(tx);
      const duration = accrue(session, now);
      const totalMilliseconds = duration.actualDurationSeconds * 1000 + duration.activeDurationRemainderMilliseconds;
      const plannedMilliseconds = session.plannedDurationSeconds * 1000;
      if (totalMilliseconds < plannedMilliseconds) {
        const updated = await updateVersioned(tx, session, userId, expectedVersion, {
          actualDurationSeconds: duration.actualDurationSeconds,
          activeDurationRemainderMilliseconds: duration.activeDurationRemainderMilliseconds,
          activeSegmentStartedAt: now,
          updatedAt: now
        });
        return {
          durationNotMet: true,
          details: { session: toSessionDto(updated), remainingMilliseconds: plannedMilliseconds - totalMilliseconds }
        };
      }
      const updated = await updateVersioned(tx, session, userId, expectedVersion, {
        actualDurationSeconds: duration.actualDurationSeconds,
        activeDurationRemainderMilliseconds: duration.activeDurationRemainderMilliseconds,
        activeSegmentStartedAt: null,
        status: COMPLETED,
        endedAt: now,
        completedOn: new Date(`${completedOn}T00:00:00.000Z`),
        updatedAt: now
      });
      return { session: toSessionDto(updated), replayed: false };
      }));
    } catch (error) {
      const current = await sessionAfterWriteConflict(id, userId, error, session => session.status === COMPLETED);
      if (current) return { session: toSessionDto(current), replayed: true };
      throw error;
    }
    if (result.durationNotMet) {
      fail(409, "DURATION_NOT_MET", "The server has not yet confirmed the planned study duration.", result.details);
    }
    return result;
  }

  async function abandon({ id, userId, expectedVersion, discardUncheckpointed = false }) {
    userId = authenticatedOwnerId(userId);
    try {
      return await databaseCall(() => transaction(async (tx) => {
      const session = await requiredSession(tx, id, userId);
      if (session.status === ABANDONED) return { session: toSessionDto(session), replayed: true };
      if (session.status !== ACTIVE) fail(409, "INVALID_TRANSITION", "A completed session cannot be abandoned.");
      if (session.version !== expectedVersion) fail(409, "VERSION_CONFLICT", "The session changed in another request. Reload it and retry.");
      const now = await databaseNow(tx);
      const duration = discardUncheckpointed
        ? { actualDurationSeconds: session.actualDurationSeconds, activeDurationRemainderMilliseconds: session.activeDurationRemainderMilliseconds }
        : accrue(session, now);
      const updated = await updateVersioned(tx, session, userId, expectedVersion, {
        actualDurationSeconds: duration.actualDurationSeconds,
        activeDurationRemainderMilliseconds: duration.activeDurationRemainderMilliseconds,
        activeSegmentStartedAt: null,
        status: ABANDONED,
        endedAt: now,
        updatedAt: now
      });
      return { session: toSessionDto(updated), replayed: false };
      }));
    } catch (error) {
      const current = await sessionAfterWriteConflict(id, userId, error, session => session.status === ABANDONED);
      if (current) return { session: toSessionDto(current), replayed: true };
      throw error;
    }
  }

  return { start, getCurrent, pause, resume, checkpoint, complete, abandon };
}

function checkpointDto(checkpoint) {
  return {
    operationId: checkpoint.operationId,
    sessionId: checkpoint.sessionId,
    sequence: checkpoint.sequence,
    accruedMilliseconds: checkpoint.accruedMilliseconds,
    checkpointAt: checkpoint.checkpointAt.toISOString(),
    resultingVersion: checkpoint.resultingVersion
  };
}

function isUuid(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

module.exports = { StudySessionError, createStudySessionService, isUuid, isValidCalendarDate };
