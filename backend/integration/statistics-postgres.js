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
const baselineId = "legacy-json-v1";
let baselineCreated = false;

before(async () => {
  await prisma.$connect();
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
    { status: "COMPLETED", endedAt: new Date("2026-12-18T12:00:00.000Z"), plannedDurationSeconds: 60, actualDurationSeconds: 60, activeDurationRemainderMilliseconds: 432, completedOn },
    { status: "COMPLETED", endedAt: new Date("2026-12-18T11:00:00.000Z"), plannedDurationSeconds: 30, actualDurationSeconds: 30, activeDurationRemainderMilliseconds: 999, completedOn },
    { status: "ABANDONED", endedAt: new Date("2026-12-18T10:00:00.000Z"), actualDurationSeconds: 20, activeDurationRemainderMilliseconds: 500, completedOn: null }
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
  await prisma.$disconnect();
});

test("PostgreSQL statistics preserve baseline discrepancy, exclude abandoned rows, and paginate completed history", async () => {
  const stats = await service.getStatistics({ from: "2026-12-18", to: "2026-12-18" });
  assert.equal(stats.totalSessions, 7);
  assert.equal(stats.todaySessions, 5);
  assert.equal(stats.historicalBaseline.discrepancy, 2);
  assert.equal(stats.postgresCompletedSessions, 2);
  assert.equal(stats.actualStudyTimeMilliseconds, 91431);

  const first = await service.getHistory({ from: "2026-12-18", to: "2026-12-18", limit: 1 });
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].endedAt, "2026-12-18T12:00:00.000Z");
  assert.ok(first.nextCursor);
  const second = await service.getHistory({ from: "2026-12-18", to: "2026-12-18", limit: 1, cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].endedAt, "2026-12-18T11:00:00.000Z");
  assert.equal(second.nextCursor, null);
});
