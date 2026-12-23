"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { randomUUID } = require("node:crypto");
const { after, before, test } = require("node:test");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");

// Validate before importing the Prisma module, which loads dotenv configuration.
const databaseTarget = validateIntegrationDatabaseUrl(process.env.DATABASE_URL);
const { createPrismaClient } = require("../db/prisma-client");
const { createStatisticsService } = require("../statistics/service");
const prisma = createPrismaClient({ connectionString: databaseTarget.connectionString });
const service = createStatisticsService(prisma);
const sessionIds = [];
const userIds = [randomUUID(), randomUUID()];
const userId = userIds[0];
const baselineId = "legacy-json-v1";
let baselineCreated = false;

before(async () => {
  await prisma.$connect();
  for (const [index, id] of userIds.entries()) {
    await prisma.user.create({ data: { id, email: `phase5-stat-${id}@integration.test`, passwordHash: `test-hash-${index}` } });
  }
  const existing = await prisma.legacyStatisticsBaseline.findUnique({ where: { id: baselineId } });
  if (existing) throw new Error("Statistics integration tests require no pre-existing legacy baseline in grow_kind_test.");
  const sourceSha256 = crypto.createHash("sha256").update(randomUUID()).digest("hex");
  await prisma.legacyStatisticsBaseline.create({ data: {
    id: baselineId,
    sourceSha256,
    totalSessions: 5,
    cutoverOn: new Date("2026-12-18T00:00:00.000Z"),
    dailyCounts: { create: [{ date: new Date("2026-12-18T00:00:00.000Z"), sessions: 3 }] }
  } });
  baselineCreated = true;

  const completedOn = new Date("2026-12-18T00:00:00.000Z");
  const fixtures = [
    { status: "COMPLETED", userId, endedAt: new Date("2026-12-18T12:00:00.000Z"), plannedDurationSeconds: 60, actualDurationSeconds: 60, activeDurationRemainderMilliseconds: 432, completedOn },
    { status: "COMPLETED", userId, endedAt: new Date("2026-12-18T11:00:00.000Z"), plannedDurationSeconds: 30, actualDurationSeconds: 30, activeDurationRemainderMilliseconds: 999, completedOn },
    { status: "ABANDONED", userId, endedAt: new Date("2026-12-18T10:00:00.000Z"), actualDurationSeconds: 20, activeDurationRemainderMilliseconds: 500, completedOn: null },
    { status: "COMPLETED", userId: userIds[1], endedAt: new Date("2026-12-18T09:00:00.000Z"), plannedDurationSeconds: 60, actualDurationSeconds: 90, activeDurationRemainderMilliseconds: 0, completedOn },
    { status: "COMPLETED", userId: null, endedAt: new Date("2026-12-18T08:00:00.000Z"), plannedDurationSeconds: 60, actualDurationSeconds: 120, activeDurationRemainderMilliseconds: 0, completedOn }
  ];
  for (const fixture of fixtures) {
    const id = randomUUID();
    await prisma.studySession.create({ data: {
      id,
      startedAt: new Date(fixture.endedAt.getTime() - 60000),
      endedAt: fixture.endedAt,
      plannedDurationSeconds: fixture.plannedDurationSeconds || 60,
      actualDurationSeconds: fixture.actualDurationSeconds,
      activeDurationRemainderMilliseconds: fixture.activeDurationRemainderMilliseconds,
      activeSegmentStartedAt: null,
      status: fixture.status,
      userId: fixture.userId,
      completedOn: fixture.completedOn
    } });
    sessionIds.push(id);
  }
});

after(async () => {
  if (sessionIds.length) await prisma.studySession.deleteMany({ where: { id: { in: sessionIds } } });
  if (baselineCreated) {
    await prisma.legacyStatisticsDailyCount.deleteMany({ where: { baselineId } });
    await prisma.legacyStatisticsBaseline.deleteMany({ where: { id: baselineId } });
  }
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

test("personal PostgreSQL statistics exclude other owners, ownerless rows, abandoned sessions, and the shared baseline", async () => {
  const stats = await service.getStatistics({ from: "2026-12-18", to: "2026-12-18", userId });
  assert.equal(stats.totalSessions, 2);
  assert.equal(stats.todaySessions, 2);
  assert.equal(stats.historicalBaseline, null);
  assert.equal(stats.postgresCompletedSessions, 2);
  assert.equal(stats.actualStudyTimeMilliseconds, 91431);

  const first = await service.getHistory({ from: "2026-12-18", to: "2026-12-18", limit: 1, userId });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].endedAt, "2026-12-18T12:00:00.000Z");
  assert.ok(first.nextCursor);
  const second = await service.getHistory({ from: "2026-12-18", to: "2026-12-18", limit: 1, cursor: first.nextCursor, userId });
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].endedAt, "2026-12-18T11:00:00.000Z");
  assert.equal(second.nextCursor, null);
});
