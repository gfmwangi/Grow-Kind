"use strict";

const COMPLETED = "COMPLETED";
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");

const CURSOR_VERSION = 1;
const processCursorSecret = randomBytes(32);

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateValue(value) {
  return new Date(`${value}T00:00:00.000Z`);
}

function isoDate(value) {
  return value.toISOString().slice(0, 10);
}

function cursorSecret(configuredSecret) {
  if (configuredSecret !== undefined) {
    if (typeof configuredSecret !== "string" || Buffer.byteLength(configuredSecret, "utf8") < 32) {
      throw new Error("GROW_KIND_HISTORY_CURSOR_SECRET must contain at least 32 bytes.");
    }
    return Buffer.from(configuredSecret, "utf8");
  }
  return processCursorSecret;
}

function signCursorPayload(encodedPayload, secret) {
  return createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}

function encodeCursor(session, filters, userId, secret) {
  const payload = Buffer.from(JSON.stringify({
    version: CURSOR_VERSION,
    from: filters.from ?? null,
    to: filters.to ?? null,
    userId,
    completedOn: isoDate(session.completedOn),
    endedAt: session.endedAt.toISOString(),
    id: session.id
  })).toString("base64url");
  return `${payload}.${signCursorPayload(payload, secret)}`;
}

function decodeCursor(value, filters, userId, secret) {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const parts = value.split(".");
    if (parts.length !== 2 || !parts[0] || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;
    const expectedSignature = Buffer.from(signCursorPayload(parts[0], secret), "base64url");
    const suppliedSignature = Buffer.from(parts[1], "base64url");
    if (suppliedSignature.toString("base64url") !== parts[1]) return null;
    if (suppliedSignature.length !== expectedSignature.length
      || !timingSafeEqual(suppliedSignature, expectedSignature)) return null;

    const payloadBytes = Buffer.from(parts[0], "base64url");
    if (payloadBytes.toString("base64url") !== parts[0]) return null;
    const cursor = JSON.parse(payloadBytes.toString("utf8"));
    const expectedKeys = ["completedOn", "endedAt", "from", "id", "to", "userId", "version"];
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)
      || Object.keys(cursor).sort().join(",") !== expectedKeys.join(",")
      || cursor.version !== CURSOR_VERSION
      || (cursor.from ?? null) !== (filters.from ?? null)
      || (cursor.to ?? null) !== (filters.to ?? null)
      || typeof userId !== "string" || cursor.userId !== userId
      || !isValidDate(cursor.completedOn) || typeof cursor.id !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cursor.id)
      || typeof cursor.endedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cursor.endedAt)
      || !Number.isFinite(Date.parse(cursor.endedAt))
      || new Date(cursor.endedAt).toISOString() !== cursor.endedAt
      || (filters.from && cursor.completedOn < filters.from)
      || (filters.to && cursor.completedOn > filters.to)) return null;
    return { completedOn: dateValue(cursor.completedOn), endedAt: new Date(cursor.endedAt), id: cursor.id };
  } catch {
    return null;
  }
}

function rangeFromQuery(query, { optional = true } = {}) {
  const { from, to } = query;
  if (from === undefined && to === undefined) return optional ? null : { error: "from and to are required." };
  if (!isValidDate(from) || !isValidDate(to) || from > to) return { error: "from and to must be valid YYYY-MM-DD dates, with from no later than to." };
  const days = (dateValue(to) - dateValue(from)) / 86400000;
  if (days > 366) return { error: "Date range must not exceed 367 calendar days." };
  return { from, to };
}

function createStatisticsService(prisma, { cursorSecret: configuredCursorSecret = process.env.GROW_KIND_HISTORY_CURSOR_SECRET } = {}) {
  const signingSecret = cursorSecret(configuredCursorSecret);
  async function baseline() {
    const row = await prisma.legacyStatisticsBaseline.findUnique({
      where: { id: "legacy-json-v1" },
      include: { dailyCounts: true }
    });
    if (!row) {
      const error = new Error("Legacy statistics baseline has not been imported.");
      error.code = "BASELINE_NOT_IMPORTED";
      throw error;
    }
    return row;
  }

  async function getStatistics({ from, to, userId } = {}) {
    const where = { status: COMPLETED };
    if (userId !== undefined) {
      if (typeof userId !== "string" || userId.length === 0) throw new Error("A valid authenticated user ID is required.");
      where.userId = userId;
    }
    const dailyWhere = { ...where };
    if (from && to) dailyWhere.completedOn = { gte: dateValue(from), lte: dateValue(to) };
    const legacyPromise = userId === undefined ? baseline() : Promise.resolve(null);
    const [legacy, aggregate, dailyRows, count] = await Promise.all([
      legacyPromise,
      prisma.studySession.aggregate({
        where,
        _count: { _all: true },
        _sum: { actualDurationSeconds: true, activeDurationRemainderMilliseconds: true }
      }),
      prisma.studySession.groupBy({
        by: ["completedOn"], where: dailyWhere, _count: { _all: true },
        _sum: { actualDurationSeconds: true, activeDurationRemainderMilliseconds: true }
      }),
      prisma.studySession.count({ where })
    ]);
    const legacyDaily = new Map((legacy?.dailyCounts || []).map(row => [isoDate(row.date), row.sessions]));
    const postgresDaily = new Map(dailyRows.map(row => [isoDate(row.completedOn), {
      sessions: row._count._all,
      durationMilliseconds: (row._sum.actualDurationSeconds || 0) * 1000
        + (row._sum.activeDurationRemainderMilliseconds || 0)
    }]));
    const totalSessions = (legacy?.totalSessions || 0) + count;
    const durationMilliseconds = (aggregate._sum.actualDurationSeconds || 0) * 1000
      + (aggregate._sum.activeDurationRemainderMilliseconds || 0);
    const daily = [];
    if (from && to) {
      for (let cursor = dateValue(from); cursor <= dateValue(to); cursor = new Date(cursor.getTime() + 86400000)) {
        const date = isoDate(cursor);
        const pg = postgresDaily.get(date) || { sessions: 0, durationMilliseconds: 0 };
        daily.push({
          date,
          completedSessions: (legacyDaily.get(date) || 0) + pg.sessions,
          actualStudyTimeMilliseconds: pg.durationMilliseconds
        });
      }
    }
    const dailySum = (legacy?.dailyCounts || []).reduce((sum, row) => sum + row.sessions, 0);
    return {
      totalSessions,
      todaySessions: from && from === to ? daily.find(row => row.date === to)?.completedSessions || 0 : undefined,
      historicalBaseline: legacy ? {
        totalSessions: legacy.totalSessions,
        dailySessionsTotal: dailySum,
        discrepancy: legacy.totalSessions - dailySum,
        cutoverOn: legacy.cutoverOn ? isoDate(legacy.cutoverOn) : null
      } : null,
      postgresCompletedSessions: count,
      actualStudyTimeMilliseconds: durationMilliseconds,
      actualStudyTimeSource: "completed_postgresql_sessions_only",
      daily
    };
  }

  async function getHistory({ from, to, limit = 20, cursor, userId }) {
    if (typeof userId !== "string" || userId.length === 0) throw new Error("A valid authenticated user ID is required.");
    const where = { status: COMPLETED, userId };
    if (from && to) where.completedOn = { gte: dateValue(from), lte: dateValue(to) };
    const filters = { from: from ?? null, to: to ?? null };
    const decoded = cursor === undefined ? null : decodeCursor(cursor, filters, userId, signingSecret);
    if (cursor !== undefined && !decoded) return { error: "cursor is malformed." };
    if (decoded) {
      where.OR = [
        { completedOn: { lt: decoded.completedOn } },
        { completedOn: decoded.completedOn, endedAt: { lt: decoded.endedAt } },
        { completedOn: decoded.completedOn, endedAt: decoded.endedAt, id: { lt: decoded.id } }
      ];
    }
    const records = await prisma.studySession.findMany({
      where,
      orderBy: [{ completedOn: "desc" }, { endedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true, completedOn: true, endedAt: true, plannedDurationSeconds: true,
        actualDurationSeconds: true, activeDurationRemainderMilliseconds: true,
        subjectId: true, taskId: true, taskSubjectId: true,
        subjectNameAtStart: true, taskTitleAtStart: true
      }
    });
    const hasMore = records.length > limit;
    const page = hasMore ? records.slice(0, limit) : records;
    return {
      items: page.map(session => ({
        id: session.id,
        completedOn: isoDate(session.completedOn),
        endedAt: session.endedAt.toISOString(),
        plannedDurationSeconds: session.plannedDurationSeconds,
        actualDurationSeconds: session.actualDurationSeconds,
        actualDurationMilliseconds: session.actualDurationSeconds * 1000 + session.activeDurationRemainderMilliseconds,
        subjectId: session.subjectId ?? null,
        taskId: session.taskId ?? null,
        taskSubjectId: session.taskSubjectId ?? null,
        subjectNameAtStart: session.subjectNameAtStart ?? null,
        taskTitleAtStart: session.taskTitleAtStart ?? null
      })),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1], filters, userId, signingSecret) : null
    };
  }

  return { getStatistics, getHistory };
}

module.exports = { createStatisticsService, decodeCursor, isValidDate, rangeFromQuery };
