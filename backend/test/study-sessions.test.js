"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createApp } = require("../server");
const { createStudySessionService } = require("../study-sessions/service");
const { createMemoryPrisma } = require("../test-support/memory-prisma");
const { authHeaders, createTestAuthService } = require("../test-support/auth-fixture");

const USER_A_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_B_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const SUBJECT_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_SUBJECT_ID = "44444444-4444-4444-8444-444444444444";
const LEGACY_SUBJECT_ID = "66666666-6666-4666-8666-666666666666";
const TASK_ID = "55555555-5555-4555-8555-555555555555";
const LEGACY_TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_USER_SESSION_ID = "77777777-7777-4777-8777-777777777777";
const HTTP_OWNER_SESSION_ID = "88888888-8888-4888-8888-888888888888";
const HTTP_OTHER_SESSION_ID = "99999999-9999-4999-8999-999999999998";
const HTTP_SCOPE_SUBJECT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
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
    prisma,
    auth: createTestAuthService()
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
  const rawService = createStudySessionService(database);
  function forUser(userId) {
    return {
      start: input => rawService.start({ ...input, userId }),
      getCurrent: () => rawService.getCurrent(userId),
      pause: input => rawService.pause({ ...input, userId }),
      resume: input => rawService.resume({ ...input, userId }),
      checkpoint: input => rawService.checkpoint({ ...input, userId }),
      complete: input => rawService.complete({ ...input, userId }),
      abandon: input => rawService.abandon({ ...input, userId })
    };
  }
  return { database, service: forUser(USER_A_ID), forUser };
}

function assertApiError(promise, status, code) {
  return assert.rejects(promise, error => error.status === status && error.code === code);
}

async function post(pathname, body, user = "A") {
  const headers = authHeaders("POST", { "Content-Type": "application/json" });
  if (user === "B") {
    headers.Cookie = `growkind_session=${"B".repeat(43)}`;
    headers["X-CSRF-Token"] = "test-csrf-token-b";
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers,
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

test("session start supports no association, subject-only, and task associations with trusted snapshots", async () => {
  const unassociated = freshFixture();
  const plain = await unassociated.service.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  assert.equal(plain.session.subjectId, null);
  assert.equal(plain.session.taskId, null);
  assert.equal(plain.session.subjectNameAtStart, null);
  assert.equal(plain.session.taskTitleAtStart, null);

  const subjectOnly = freshFixture();
  await subjectOnly.database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  const subjectSession = await subjectOnly.service.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID
  });
  assert.equal(subjectSession.session.subjectId, SUBJECT_ID);
  assert.equal(subjectSession.session.subjectNameAtStart, "Biology");
  assert.equal(subjectSession.session.taskId, null);
  await subjectOnly.database.subject.update({ where: { id: SUBJECT_ID }, data: { name: "Life Science" } });
  assert.equal(subjectOnly.database.snapshot().sessions[0].subjectNameAtStart, "Biology");

  const associated = freshFixture();
  await associated.database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await associated.database.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "Read chapter", userId: USER_A_ID } });
  const taskSession = await associated.service.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: TASK_ID
  });
  assert.equal(taskSession.session.subjectId, SUBJECT_ID);
  assert.equal(taskSession.session.taskId, TASK_ID);
  assert.equal(taskSession.session.taskSubjectId, SUBJECT_ID);
  assert.equal(taskSession.session.subjectNameAtStart, "Biology");
  assert.equal(taskSession.session.taskTitleAtStart, "Read chapter");
  assert.deepEqual((await associated.service.getCurrent()).session, taskSession.session);

  await associated.database.subject.update({ where: { id: SUBJECT_ID }, data: { name: "Life Science" } });
  await associated.database.task.update({ where: { id: TASK_ID }, data: { title: "New title" } });
  await associated.database.task.delete({ where: { id: TASK_ID } });
  const persisted = associated.database.snapshot().sessions[0];
  assert.equal(persisted.subjectId, SUBJECT_ID);
  assert.equal(persisted.taskId, null);
  assert.equal(persisted.subjectNameAtStart, "Biology");
  assert.equal(persisted.taskTitleAtStart, "Read chapter");
});

test("session start validates association IDs, existence, and task ownership", async () => {
  const { database, service: isolated } = freshFixture();
  await database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await database.subject.create({ data: { id: OTHER_SUBJECT_ID, name: "Chemistry", userId: USER_A_ID } });
  await database.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "Read chapter", userId: USER_A_ID } });

  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, taskId: TASK_ID }), 400, "VALIDATION_ERROR");
  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, subjectId: "invalid" }), 400, "VALIDATION_ERROR");
  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, taskId: "invalid", subjectId: SUBJECT_ID }), 400, "VALIDATION_ERROR");
  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, subjectId: OTHER_SUBJECT_ID, taskId: TASK_ID }), 400, "VALIDATION_ERROR");
  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, subjectId: "66666666-6666-4666-8666-666666666666" }), 404, "SUBJECT_NOT_FOUND");
  await assertApiError(isolated.start({ id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: "77777777-7777-4777-8777-777777777777" }), 404, "TASK_NOT_FOUND");
  assert.equal(database.snapshot().sessions.length, 0);
});

test("start idempotency requires the original subject and task association", async () => {
  const { database, service: isolated } = freshFixture();
  await database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await database.subject.create({ data: { id: OTHER_SUBJECT_ID, name: "Chemistry", userId: USER_A_ID } });
  await database.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "Read chapter", userId: USER_A_ID } });
  const original = await isolated.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: TASK_ID
  });
  const retry = await isolated.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: TASK_ID
  });
  assert.equal(original.replayed, false);
  assert.equal(retry.replayed, true);
  await assertApiError(isolated.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: OTHER_SUBJECT_ID
  }), 409, "IDEMPOTENCY_CONFLICT");
  await assertApiError(isolated.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID
  }), 409, "IDEMPOTENCY_CONFLICT");
  assert.equal(database.snapshot().sessions.length, 1);
  assert.equal(database.snapshot().sessions[0].taskId, TASK_ID);
});

test("sessions are created for the authenticated owner and reject foreign or ownerless associations", async () => {
  const { database, service, forUser } = freshFixture();
  await database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await database.subject.create({ data: { id: OTHER_SUBJECT_ID, name: "Chemistry", userId: USER_B_ID } });
  await database.subject.create({ data: { id: LEGACY_SUBJECT_ID, name: "Legacy", userId: null } });
  await database.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "A task", userId: USER_A_ID } });
  await database.task.create({ data: { id: LEGACY_TASK_ID, subjectId: LEGACY_SUBJECT_ID, title: "Legacy task", userId: null } });

  const owned = await service.start({ id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: TASK_ID });
  assert.equal(database.snapshot().sessions[0].userId, USER_A_ID);
  assert.equal(owned.session.subjectId, SUBJECT_ID);

  await assertApiError(forUser(USER_B_ID).start({
    id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID
  }), 404, "SUBJECT_NOT_FOUND");
  await assertApiError(forUser(USER_B_ID).start({
    id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60, subjectId: OTHER_SUBJECT_ID, taskId: TASK_ID
  }), 404, "TASK_NOT_FOUND");
  await assertApiError(freshFixture().service.start({
    id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60, subjectId: LEGACY_SUBJECT_ID
  }), 404, "SUBJECT_NOT_FOUND");
  await assertApiError(forUser(USER_A_ID).start({
    id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: LEGACY_TASK_ID
  }), 404, "TASK_NOT_FOUND");
});

test("cross-owner start ID collisions do not replay or reveal another user's session", async () => {
  const { database, service, forUser } = freshFixture();
  await service.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  await assertApiError(forUser(USER_B_ID).start({ id: SESSION_ID, plannedDurationSeconds: 60 }), 409, "IDEMPOTENCY_CONFLICT");
  assert.equal(database.snapshot().sessions.length, 1);
  assert.equal((await forUser(USER_B_ID).getCurrent()).session, null);
  const userB = await forUser(USER_B_ID).start({ id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60 });
  assert.equal(userB.session.id, OTHER_USER_SESSION_ID);
  assert.equal(database.snapshot().sessions.find(session => session.id === OTHER_USER_SESSION_ID).userId, USER_B_ID);
});

test("current session and recovery are owner-scoped and omit ownerless legacy sessions", async () => {
  const legacy = freshFixture();
  await legacy.database.studySession.create({ data: {
    id: SESSION_ID, plannedDurationSeconds: 60, userId: null
  } });
  assert.equal((await legacy.forUser(USER_A_ID).getCurrent()).session, null);
  assert.equal((await legacy.forUser(USER_B_ID).getCurrent()).session, null);

  const owned = freshFixture();
  await owned.service.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  const userB = owned.forUser(USER_B_ID);
  assert.equal((await userB.getCurrent()).session, null);
  await assertApiError(userB.resume({ id: SESSION_ID, expectedVersion: 0, recover: true }), 404, "SESSION_NOT_FOUND");
  assert.equal((await owned.service.getCurrent()).session.id, SESSION_ID);
  const recovered = await owned.service.resume({ id: SESSION_ID, expectedVersion: 0, recover: true });
  assert.equal(recovered.session.version, 1);
  assert.equal((await userB.getCurrent()).session, null);
});

test("foreign and missing session IDs return the same not-found response for lifecycle operations", async () => {
  const { service, forUser } = freshFixture();
  await service.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  const userB = forUser(USER_B_ID);
  const requests = [
    id => userB.pause({ id, expectedVersion: 0 }),
    id => userB.resume({ id, expectedVersion: 0 }),
    id => userB.checkpoint({ id, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0 }),
    id => userB.complete({ id, expectedVersion: 0, completedOn: COMPLETION_DATE }),
    id => userB.abandon({ id, expectedVersion: 0 })
  ];
  for (const run of requests) {
    let foreignError;
    let missingError;
    await assert.rejects(run(SESSION_ID), error => { foreignError = error; return error.status === 404; });
    await assert.rejects(run(OTHER_USER_SESSION_ID), error => { missingError = error; return error.status === 404; });
    assert.equal(foreignError.code, missingError.code);
    assert.equal(foreignError.message, missingError.message);
  }
  assert.equal((await service.getCurrent()).session.version, 0);
});

test("checkpoint replay establishes session ownership before reading a global operation ID", async () => {
  const { database, service, forUser } = freshFixture();
  const userB = forUser(USER_B_ID);
  await service.start({ id: SESSION_ID, plannedDurationSeconds: 60 });
  const checkpointInput = { id: SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0 };
  const receipt = await service.checkpoint(checkpointInput);
  const replay = await service.checkpoint(checkpointInput);
  assert.equal(replay.replayed, true);
  assert.equal(replay.checkpoint.operationId, receipt.checkpoint.operationId);

  await assertApiError(userB.checkpoint(checkpointInput), 404, "SESSION_NOT_FOUND");
  await userB.start({ id: OTHER_USER_SESSION_ID, plannedDurationSeconds: 60 });
  await assertApiError(userB.checkpoint({
    id: OTHER_USER_SESSION_ID, operationId: OPERATION_ID, expectedSequence: 1, expectedVersion: 0
  }), 409, "IDEMPOTENCY_CONFLICT");
  assert.equal(database.snapshot().checkpoints.length, 1);
  assert.equal((await userB.getCurrent()).session.id, OTHER_USER_SESSION_ID);
  assert.equal((await userB.getCurrent()).session.version, 0);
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

test("completing an associated study session does not complete its task", async () => {
  const { database, service: isolated } = freshFixture();
  await database.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await database.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "Read chapter", userId: USER_A_ID } });
  await isolated.start({
    id: SESSION_ID, plannedDurationSeconds: 60, subjectId: SUBJECT_ID, taskId: TASK_ID
  });
  database.advance(60000);

  const completed = await isolated.complete({
    id: SESSION_ID, expectedVersion: 0, completedOn: COMPLETION_DATE
  });
  const task = await database.task.findUnique({ where: { id: TASK_ID } });
  assert.equal(completed.session.status, "COMPLETED");
  assert.equal(task.status, "TODO");
  assert.equal(task.completedAt, null);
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
  assert.equal(start.body.session.subjectId, null);
  assert.equal(start.body.session.taskTitleAtStart, null);

  const taskWithoutSubject = await post("/api/study-sessions", {
    id: "88888888-8888-4888-8888-888888888888", plannedDurationSeconds: 60,
    taskId: TASK_ID
  });
  assert.equal(taskWithoutSubject.response.status, 400);
  assert.equal(taskWithoutSubject.body.code, "VALIDATION_ERROR");

  const invalidAbandon = await post(`/api/study-sessions/${SESSION_ID}/abandon`, {});
  assert.equal(invalidAbandon.response.status, 400);
  assert.equal(invalidAbandon.body.code, "VALIDATION_ERROR");

  const invalidDate = await post(`/api/study-sessions/${SESSION_ID}/complete`, {
    expectedVersion: 0,
    completedOn: "2026-02-30"
  });
  assert.equal(invalidDate.response.status, 400);
  assert.equal(invalidDate.body.code, "VALIDATION_ERROR");

  const currentResponse = await fetch(`${baseUrl}/api/study-sessions/current`, { headers: authHeaders("GET") });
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

  await prisma.subject.create({ data: { id: SUBJECT_ID, name: "Biology", userId: USER_A_ID } });
  await prisma.task.create({ data: { id: TASK_ID, subjectId: SUBJECT_ID, title: "Read chapter", userId: USER_A_ID } });
  const associatedStart = await post("/api/study-sessions", {
    id: "99999999-9999-4999-8999-999999999999", plannedDurationSeconds: 60,
    subjectId: SUBJECT_ID, taskId: TASK_ID,
    subjectNameAtStart: "Untrusted subject", taskTitleAtStart: "Untrusted task"
  });
  assert.equal(associatedStart.response.status, 201);
  assert.equal(associatedStart.body.session.subjectNameAtStart, "Biology");
  assert.equal(associatedStart.body.session.taskTitleAtStart, "Read chapter");
  const associatedAbandon = await post("/api/study-sessions/99999999-9999-4999-8999-999999999999/abandon", {
    expectedVersion: 0
  });
  assert.equal(associatedAbandon.response.status, 200);
});

test("HTTP study-session routes use the authenticated user for ownership", async () => {
  await prisma.subject.create({ data: { id: HTTP_SCOPE_SUBJECT_ID, name: "Private", userId: USER_A_ID } });
  const ownerStart = await post("/api/study-sessions", {
    id: HTTP_OWNER_SESSION_ID, plannedDurationSeconds: 60, userId: USER_B_ID
  });
  assert.equal(ownerStart.response.status, 201);
  assert.equal(prisma.snapshot().sessions.find(session => session.id === HTTP_OWNER_SESSION_ID).userId, USER_A_ID);

  const collidingStart = await post("/api/study-sessions", {
    id: HTTP_OWNER_SESSION_ID, plannedDurationSeconds: 60
  }, "B");
  assert.equal(collidingStart.response.status, 409);
  assert.equal(collidingStart.body.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(Object.hasOwn(collidingStart.body, "session"), false);

  const otherCurrent = await fetch(`${baseUrl}/api/study-sessions/current`, {
    headers: { Cookie: `growkind_session=${"B".repeat(43)}` }
  });
  assert.equal(otherCurrent.status, 200);
  assert.equal((await otherCurrent.json()).session, null);

  const foreignPause = await post(`/api/study-sessions/${HTTP_OWNER_SESSION_ID}/pause`, { expectedVersion: 0 }, "B");
  assert.equal(foreignPause.response.status, 404);
  assert.equal(foreignPause.body.code, "SESSION_NOT_FOUND");

  const foreignAssociation = await post("/api/study-sessions", {
    id: "abababab-abab-4bab-8bab-abababababab", plannedDurationSeconds: 60,
    subjectId: HTTP_SCOPE_SUBJECT_ID
  }, "B");
  assert.equal(foreignAssociation.response.status, 404);
  assert.equal(foreignAssociation.body.code, "SUBJECT_NOT_FOUND");

  const otherStart = await post("/api/study-sessions", {
    id: HTTP_OTHER_SESSION_ID, plannedDurationSeconds: 60
  }, "B");
  assert.equal(otherStart.response.status, 201);
  assert.equal(otherStart.body.session.id, HTTP_OTHER_SESSION_ID);
  assert.equal((await post(`/api/study-sessions/${HTTP_OWNER_SESSION_ID}/abandon`, { expectedVersion: 0 })).response.status, 200);
  assert.equal((await post(`/api/study-sessions/${HTTP_OTHER_SESSION_ID}/abandon`, { expectedVersion: 0 }, "B")).response.status, 200);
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
