"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createApp } = require("../server");
const { createStudySessionService } = require("../study-sessions/service");
const { createMemoryPrisma } = require("../test-support/memory-prisma");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const COMPLETION_DATE = "2026-12-17";

let prisma;
let server;
let baseUrl;
let temporaryDirectory;

before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-study-session-test-"));
  prisma = createMemoryPrisma();
  server = createApp({
    dataFile: path.join(temporaryDirectory, "legacy-sessions.json"),
    prisma
  }).listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

function freshFixture() {
  const database = createMemoryPrisma();
  return { database, service: createStudySessionService(database) };
}

function assertApiError(promise, status, code) {
  return assert.rejects(promise, error => error.status === status && error.code === code);
}

async function post(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

test("start retries reuse one active record and a different start conflicts", async () => {
  const { service: isolated } = freshFixture();
  const first = await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  const retry = await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  assert.equal(first.session.id, SESSION_ID);
  assert.equal(first.replayed, false);
  assert.equal(retry.replayed, true);
  assert.equal((await isolated.getCurrent()).session.id, SESSION_ID);
  await assertApiError(isolated.start({
    id: "33333333-3333-4333-8333-333333333333",
    plannedDurationSeconds: 60
  }), 409, "ACTIVE_SESSION_EXISTS");
  assert.equal((await isolated.getCurrent()).session.id, SESSION_ID);
});

test("concurrent different start IDs cannot create two unfinished sessions", async () => {
  const { database, service: isolated } = freshFixture();
  const results = await Promise.allSettled([
    isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 }),
    isolated.start({ id: "33333333-3333-4333-8333-333333333333", plannedDurationSeconds: 60 })
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected" && result.reason.status === 409).length, 1);
  assert.equal(database.snapshot().sessions.length, 1);
});

test("pause and resume keep one record and exclude paused time", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(1250);
  const paused = await isolated.pause({ id: SESSION_ID, expectedVersion: 0 });
  assert.equal(paused.session.actualDurationSeconds, 1);
  assert.equal(paused.session.activeDurationRemainderMilliseconds, 250);
  assert.equal(paused.session.activeSegmentStartedAt, null);

  database.advance(30000);
  const resumed = await isolated.resume({ id: SESSION_ID, expectedVersion: 1 });
  assert.equal(resumed.session.id, SESSION_ID);
  assert.equal(resumed.session.actualDurationMilliseconds, 1250);
  database.advance(58750);
  const completed = await isolated.complete({
    id: SESSION_ID,
    expectedVersion: 2,
    completedOn: COMPLETION_DATE
  });
  assert.equal(completed.session.status, "COMPLETED");
  assert.equal(completed.session.actualDurationMilliseconds, 60000);
  const completionRetry = await isolated.complete({
    id: SESSION_ID,
    expectedVersion: 2,
    completedOn: COMPLETION_DATE
  });
  assert.equal(completionRetry.replayed, true);
  assert.equal(completionRetry.session.version, 3);
  assert.equal(database.snapshot().sessions.length, 1);
});

test("checkpoint receipts make retries idempotent and retain fractional milliseconds", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(1201);
  const first = await isolated.checkpoint({
    id: SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0
  });
  const retry = await isolated.checkpoint({
    id: SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0
  });
  assert.equal(first.session.actualDurationMilliseconds, 1201);
  assert.equal(first.session.version, 1);
  assert.equal(retry.replayed, true);
  assert.equal(retry.checkpoint.accruedMilliseconds, 1201);
  assert.equal(retry.session.actualDurationMilliseconds, 1201);
  assert.equal(database.snapshot().checkpoints.length, 1);

  database.advance(799);
  const second = await isolated.checkpoint({
    id: SESSION_ID,
    operationId: "44444444-4444-4444-8444-444444444444",
    expectedSequence: 2,
    expectedVersion: 1
  });
  assert.equal(second.session.actualDurationMilliseconds, 2000);
});

test("concurrent checkpoint retries add their active interval only once", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(5000);
  const request = {
    id: SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0
  };
  const [first, second] = await Promise.all([
    isolated.checkpoint(request),
    isolated.checkpoint(request)
  ]);
  assert.equal([first, second].filter(result => result.replayed).length, 1);
  assert.equal(
    database.snapshot().sessions[0].actualDurationSeconds * 1000
      + database.snapshot().sessions[0].activeDurationRemainderMilliseconds,
    5000
  );
  assert.equal(database.snapshot().checkpoints.length, 1);
});

test("premature completion persists confirmed duration but stays unfinished", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(59999);
  await assert.rejects(
    isolated.complete({ id: SESSION_ID, expectedVersion: 0, completedOn: COMPLETION_DATE }),
    error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "DURATION_NOT_MET");
      assert.equal(error.details.session.status, "IN_PROGRESS");
      assert.equal(error.details.session.actualDurationMilliseconds, 59999);
      assert.equal(error.details.remainingMilliseconds, 1);
      return true;
    }
  );
  const stored = database.snapshot().sessions[0];
  assert.equal(stored.status, "IN_PROGRESS");
  assert.equal(stored.version, 1);
  database.advance(1);
  const completed = await isolated.complete({ id: SESSION_ID, expectedVersion: 1, completedOn: COMPLETION_DATE });
  assert.equal(completed.session.status, "COMPLETED");
  assert.equal(database.snapshot().sessions.length, 1);
});

test("abandonment can discard only an interruption tail and terminal retries do not mutate", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(10000);
  const abandoned = await isolated.abandon({
    id: SESSION_ID, expectedVersion: 0, discardUncheckpointed: true
  });
  assert.equal(abandoned.session.status, "ABANDONED");
  assert.equal(abandoned.session.actualDurationMilliseconds, 0);
  const retry = await isolated.abandon({ id: SESSION_ID, expectedVersion: 0 });
  assert.equal(retry.replayed, true);
  assert.equal(database.snapshot().sessions[0].version, 1);
});

test("recovery discards time since the last checkpoint before starting a new segment", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(45000);
  const recovered = await isolated.resume({ id: SESSION_ID, expectedVersion: 0, recover: true });
  assert.equal(recovered.session.actualDurationMilliseconds, 0);
  database.advance(15000);
  const checkpoint = await isolated.checkpoint({
    id: SESSION_ID,
    operationId: OPERATION_ID,
    expectedSequence: 1,
    expectedVersion: 1
  });
  assert.equal(checkpoint.session.actualDurationMilliseconds, 15000);
});

test("stale version and invalid completion date are rejected", async () => {
  const { service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  await assertApiError(isolated.pause({ id: SESSION_ID, expectedVersion: 5 }), 409, "VERSION_CONFLICT");
  await assertApiError(isolated.complete({
    id: SESSION_ID, expectedVersion: 0, completedOn: "2026-02-30"
  }), 400, "VALIDATION_ERROR");
  await isolated.pause({ id: SESSION_ID, expectedVersion: 0 });
  await assertApiError(isolated.complete({
    id: SESSION_ID, expectedVersion: 1, completedOn: COMPLETION_DATE
  }), 409, "INVALID_TRANSITION");
});

test("a failed checkpoint transaction leaves the last confirmed session unchanged", async () => {
  const { database, service: isolated } = freshFixture();
  await isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  database.advance(3000);
  database.failNextCheckpointCreate();
  await assert.rejects(isolated.checkpoint({
    id: SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0
  }));
  const afterFailure = database.snapshot();
  assert.equal(
    afterFailure.sessions[0].actualDurationSeconds * 1000
      + afterFailure.sessions[0].activeDurationRemainderMilliseconds,
    0
  );
  assert.equal(afterFailure.sessions[0].version, 0);
  assert.equal(afterFailure.checkpoints.length, 0);
});

test("HTTP lifecycle routes validate input and preserve the legacy aggregate API", async () => {
  const start = await post("/api/study-sessions", { id: SESSION_ID, plannedDurationSeconds: 60 });
  assert.equal(start.response.status, 201);
  assert.equal(start.body.session.status, "IN_PROGRESS");

  const invalidAbandon = await post(`/api/study-sessions/${SESSION_ID}/abandon`, {});
  assert.equal(invalidAbandon.response.status, 400);
  assert.equal(invalidAbandon.body.code, "VALIDATION_ERROR");

  const invalidDate = await post(`/api/study-sessions/${SESSION_ID}/complete`, {
    expectedVersion: 0,
    completedOn: "2026-02-30"
  });
  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidDate.body.code, "VALIDATION_ERROR");

  const currentResponse = await fetch(`${baseUrl}/api/study-sessions/current`);
  assert.equal(currentResponse.status, 200);
  assert.equal((await currentResponse.json()).session.id, SESSION_ID);

  const pause = await post(`/api/study-sessions/${SESSION_ID}/pause`, { expectedVersion: 0 });
  assert.equal(pause.response.status, 200);
  assert.equal(pause.body.session.activeSegmentStartedAt, null);

  const resume = await post(`/api/study-sessions/${SESSION_ID}/resume`, { expectedVersion: 1 });
  assert.equal(resume.response.status, 200);
  assert.equal(resume.body.session.version, 2);

  prisma.advance(2500);
  const checkpoint = await post(`/api/study-sessions/${SESSION_ID}/checkpoints`, {
    operationId: OPERATION_ID,
    expectedSequence: 1,
    expectedVersion: 2
  });
  assert.equal(checkpoint.response.status, 200);
  assert.equal(checkpoint.body.session.actualDurationMilliseconds, 2500);

  const legacyStats = await fetch(`${baseUrl}/api/stats?date=${COMPLETION_DATE}`);
  assert.equal(legacyStats.status, 200);
  assert.deepEqual(await legacyStats.json(), { totalSessions: 0, todaySessions: 0 });

  const abandon = await post(`/api/study-sessions/${SESSION_ID}/abandon`, {
    expectedVersion: 3,
    discardUncheckpointed: true
  });
  assert.equal(abandon.response.status, 200);
  assert.equal(abandon.body.session.status, "ABANDONED");
});

test("HTTP reports failed database transactions without exposing internal details", async () => {
  await post("/api/study-sessions", {
    id: "55555555-5555-4555-8555-555555555555",
    plannedDurationSeconds: 60
  });
  prisma.advance(1000);
  prisma.failNextCheckpointCreate();
  const result = await post("/api/study-sessions/55555555-5555-4555-8555-555555555555/checkpoints", {
    operationId: "66666666-6666-4666-8666-666666666666",
    expectedSequence: 1,
    expectedVersion: 0
  });
  assert.equal(result.response.status, 503);
  assert.equal(result.body.code, "STORAGE_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(result.body), /Injected isolated|P1001|stack/i);
  assert.equal(prisma.snapshot().sessions.find(session => session.id === "55555555-5555-4555-8555-555555555555").version, 0);
});
