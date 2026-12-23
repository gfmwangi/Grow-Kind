"use strict";

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { after, afterEach, before, test } = require("node:test");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");
const { createTestAuthService, DEFAULT_TOKEN, DEFAULT_CSRF, TEST_ORIGIN } = require("../test-support/auth-fixture");

// Validate the process environment before importing the client module, which loads dotenv.
const databaseTarget = validateIntegrationDatabaseUrl(process.env.DATABASE_URL);
const { createPrismaClient } = require("../db/prisma-client");
const { createStudySessionService } = require("../study-sessions/service");
const { createApp } = require("../server");

const prisma = createPrismaClient({ connectionString: databaseTarget.connectionString });
const service = createStudySessionService(prisma);
const createdSessionIds = new Set();
const userIds = [randomUUID(), randomUUID()];
const ownerId = userIds[0];
const COMPLETION_DATE = "2026-12-18";
let server;
let baseUrl;

before(async () => {
  await prisma.$connect();
  const existingActiveSessions = await prisma.studySession.count({ where: { status: "IN_PROGRESS" } });
  if (existingActiveSessions > 0) {
    throw new Error("The test database must have no existing IN_PROGRESS study session before integration tests run.");
  }
  for (const [index, id] of userIds.entries()) {
    await prisma.user.create({ data: { id, email: `phase5-${id}@integration.test`, passwordHash: `test-hash-${index}` } });
  }

  server = createApp({
    prisma,
    auth: createTestAuthService([{
      token: DEFAULT_TOKEN,
      csrfToken: DEFAULT_CSRF,
      sessionId: randomUUID(),
      user: { id: ownerId, email: "phase5-owner@integration.test" }
    }]),
    publicOrigin: TEST_ORIGIN,
    dataFile: path.join(os.tmpdir(), `grow-kind-integration-${process.pid}-unused.json`)
  }).listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  const ids = [...createdSessionIds];
  if (ids.length === 0) return;
  await prisma.studySessionCheckpoint.deleteMany({ where: { sessionId: { in: ids } } });
  await prisma.studySession.deleteMany({ where: { id: { in: ids } } });
  createdSessionIds.clear();
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

async function createSession(plannedDurationSeconds = 60) {
  const id = randomUUID();
  createdSessionIds.add(id);
  return { id, result: await service.start({ userId: ownerId, id, plannedDurationSeconds }) };
}

async function setActiveSegmentAge(id, milliseconds) {
  const affected = await prisma.$executeRaw`
    UPDATE "StudySession"
    SET "activeSegmentStartedAt" = CURRENT_TIMESTAMP - (${milliseconds} * INTERVAL '1 millisecond')
    WHERE "id" = ${id}::uuid
  `;
  assert.equal(affected, 1);
}

async function post(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `growkind_session=${DEFAULT_TOKEN}`,
      Origin: TEST_ORIGIN,
      "X-CSRF-Token": DEFAULT_CSRF
    },
    body: JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

function assertServiceError(promise, code) {
  return assert.rejects(promise, error => error.status === 409 && error.code === code);
}

test("HTTP start creates a persisted session that current-session retrieval returns", async () => {
  const id = randomUUID();
  createdSessionIds.add(id);

  const started = await post("/api/study-sessions", { id, plannedDurationSeconds: 60 });
  assert.equal(started.response.status, 201);
  assert.equal(started.body.session.id, id);
  assert.equal(started.body.session.status, "IN_PROGRESS");

  const currentResponse = await fetch(`${baseUrl}/api/study-sessions/current`, {
    headers: { Cookie: `growkind_session=${DEFAULT_TOKEN}` }
  });
  const current = await currentResponse.json();
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(currentResponse.status, 200);
  assert.equal(current.session.id, id);
  assert.equal(persisted.status, "IN_PROGRESS");
  assert.equal(persisted.plannedDurationSeconds, 60);
});

test("a second unfinished session is rejected by the active-session constraint", async () => {
  await createSession();
  const secondId = randomUUID();
  createdSessionIds.add(secondId);

  await assertServiceError(service.start({ userId: ownerId, id: secondId, plannedDurationSeconds: 60 }), "ACTIVE_SESSION_EXISTS");
  assert.equal(await prisma.studySession.count({ where: { userId: ownerId, status: "IN_PROGRESS" } }), 1);
});

test("pause and resume update the same persisted session", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 2000);

  const paused = await service.pause({ id, userId: ownerId, expectedVersion: 0 });
  assert.equal(paused.session.status, "IN_PROGRESS");
  assert.equal(paused.session.activeSegmentStartedAt, null);
  assert.ok(paused.session.actualDurationMilliseconds >= 2000);

  const resumed = await service.resume({ id, userId: ownerId, expectedVersion: 1 });
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(resumed.session.id, id);
  assert.equal(resumed.session.version, 2);
  assert.notEqual(resumed.session.activeSegmentStartedAt, null);
  assert.equal(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds,
    paused.session.actualDurationMilliseconds);
});

test("recovery discards the uncheckpointed interval from before the browser closed", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 24 * 60 * 60 * 1000);

  const recovered = await service.resume({ id, userId: ownerId, expectedVersion: 0, recover: true });
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(recovered.session.actualDurationMilliseconds, 0);
  assert.equal(persisted.actualDurationSeconds, 0);
  assert.equal(persisted.activeDurationRemainderMilliseconds, 0);
  assert.equal(persisted.version, 1);
  assert.ok(persisted.activeSegmentStartedAt instanceof Date);
});

test("checkpoint receipt and duration persist, and retrying the operation is idempotent", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 1500);
  const operationId = randomUUID();
  const request = { id, userId: ownerId, operationId, expectedSequence: 1, expectedVersion: 0 };

  const first = await service.checkpoint(request);
  const durationAfterFirst = first.session.actualDurationMilliseconds;
  const retry = await service.checkpoint(request);
  const storedReceipt = await prisma.studySessionCheckpoint.findUnique({ where: { operationId } });
  const persisted = await prisma.studySession.findUnique({ where: { id } });

  assert.ok(durationAfterFirst >= 1500);
  assert.equal(first.replayed, false);
  assert.equal(retry.replayed, true);
  assert.equal(retry.checkpoint.operationId, operationId);
  assert.equal(storedReceipt.sessionId, id);
  assert.equal(storedReceipt.sequence, 1);
  assert.equal(persisted.checkpointSequence, 1);
  assert.equal(persisted.version, 1);
  assert.equal(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds,
    durationAfterFirst);
  assert.equal(await prisma.studySessionCheckpoint.count({ where: { sessionId: id } }), 1);
});

test("stale checkpoint sequence and version values are rejected without writes", async () => {
  const { id } = await createSession();
  await assertServiceError(service.checkpoint({
    id, userId: ownerId, operationId: randomUUID(), expectedSequence: 2, expectedVersion: 0
  }), "VERSION_CONFLICT");
  await assertServiceError(service.checkpoint({
    id, userId: ownerId, operationId: randomUUID(), expectedSequence: 1, expectedVersion: 9
  }), "VERSION_CONFLICT");

  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(persisted.version, 0);
  assert.equal(persisted.checkpointSequence, 0);
  assert.equal(await prisma.studySessionCheckpoint.count({ where: { sessionId: id } }), 0);
});

test("concurrent checkpoint updates accept one write and reject the conflicting version", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 5000);
  const attempts = await Promise.allSettled([
    service.checkpoint({ id, userId: ownerId, operationId: randomUUID(), expectedSequence: 1, expectedVersion: 0 }),
    service.checkpoint({ id, userId: ownerId, operationId: randomUUID(), expectedSequence: 1, expectedVersion: 0 })
  ]);

  assert.equal(attempts.filter(item => item.status === "fulfilled").length, 1);
  const rejected = attempts.find(item => item.status === "rejected").reason;
  assert.equal(rejected.status, 409);
  assert.ok(["VERSION_CONFLICT", "CONCURRENT_UPDATE", "CHECKPOINT_CONFLICT"].includes(rejected.code));

  const persisted = await prisma.studySession.findUnique({ where: { id } });
  const receipts = await prisma.studySessionCheckpoint.findMany({ where: { sessionId: id } });
  assert.equal(persisted.version, 1);
  assert.equal(persisted.checkpointSequence, 1);
  assert.equal(receipts.length, 1);
  assert.equal(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds,
    receipts[0].accruedMilliseconds);
});

test("premature completion preserves an in-progress session and confirmed duration", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 0);

  await assert.rejects(
    service.complete({ id, userId: ownerId, expectedVersion: 0, completedOn: COMPLETION_DATE }),
    error => error.status === 409 && error.code === "DURATION_NOT_MET"
      && error.details.session.status === "IN_PROGRESS"
  );
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(persisted.status, "IN_PROGRESS");
  assert.equal(persisted.endedAt, null);
  assert.ok(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds < 60000);
});

test("eligible completion persists its terminal state and completion date", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 60500);

  const result = await service.complete({ id, userId: ownerId, expectedVersion: 0, completedOn: COMPLETION_DATE });
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(result.session.status, "COMPLETED");
  assert.equal(persisted.status, "COMPLETED");
  assert.equal(persisted.completedOn.toISOString().slice(0, 10), COMPLETION_DATE);
  assert.ok(persisted.endedAt instanceof Date);
  assert.equal(persisted.activeSegmentStartedAt, null);
  assert.ok(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds >= 60000);
});

test("abandonment persists a terminal state and retains accrued active time", async () => {
  const { id } = await createSession();
  await setActiveSegmentAge(id, 2500);

  const result = await service.abandon({ id, userId: ownerId, expectedVersion: 0 });
  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(result.session.status, "ABANDONED");
  assert.equal(persisted.status, "ABANDONED");
  assert.ok(persisted.actualDurationSeconds * 1000 + persisted.activeDurationRemainderMilliseconds >= 2500);
  assert.ok(persisted.endedAt instanceof Date);
  assert.equal(persisted.activeSegmentStartedAt, null);
});

test("checkpoint transaction rollback keeps session state consistent with existing receipts", async () => {
  const { id } = await createSession();
  const existingOperationId = randomUUID();
  const attemptedOperationId = randomUUID();
  await prisma.studySessionCheckpoint.create({
    data: {
      operationId: existingOperationId,
      sessionId: id,
      sequence: 1,
      accruedMilliseconds: 1,
      checkpointAt: new Date(),
      resultingVersion: 1
    }
  });

  await assertServiceError(service.checkpoint({
    id, userId: ownerId, operationId: attemptedOperationId, expectedSequence: 1, expectedVersion: 0
  }), "CHECKPOINT_CONFLICT");

  const persisted = await prisma.studySession.findUnique({ where: { id } });
  assert.equal(persisted.version, 0);
  assert.equal(persisted.checkpointSequence, 0);
  assert.equal(persisted.actualDurationSeconds, 0);
  assert.equal(persisted.activeDurationRemainderMilliseconds, 0);
  assert.deepEqual(
    await prisma.studySessionCheckpoint.findMany({ where: { sessionId: id }, select: { operationId: true } }),
    [{ operationId: existingOperationId }]
  );
});
