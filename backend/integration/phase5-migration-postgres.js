// Phase 5 PostgreSQL migration coverage. Run only against a disposable
// grow_kind_test database after the approved migrations have been applied.
// This file validates its target before importing the Prisma client.
"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, afterEach, before, test } = require("node:test");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");

const target = validateIntegrationDatabaseUrl(process.env.DATABASE_URL);
const { createPrismaClient } = require("../db/prisma-client");
const prisma = createPrismaClient({ connectionString: target.connectionString });
const ids = { users: [], subjects: [], tasks: [], sessions: [], checkpoints: [], authSessions: [], baselines: [], daily: [] };
const userA = randomUUID();
const userB = randomUUID();

async function insertUser(id) {
  if (!ids.users.includes(id)) ids.users.push(id);
  return prisma.user.create({ data: { id, email: `${id}@phase5.test`, passwordHash: "test-hash" } });
}

async function insertSubject(userId, name) {
  const id = randomUUID();
  ids.subjects.push(id);
  return prisma.subject.create({ data: { id, userId, name } });
}

async function insertTask(subjectId, userId, title = "test task") {
  const id = randomUUID();
  ids.tasks.push(id);
  return prisma.task.create({ data: { id, subjectId, userId, title } });
}

async function insertSession(userId, { subjectId = null, taskId = null, taskSubjectId = null } = {}) {
  const id = randomUUID();
  ids.sessions.push(id);
  return prisma.studySession.create({ data: {
    id, userId, plannedDurationSeconds: 60, subjectId, taskId, taskSubjectId,
    subjectNameAtStart: subjectId ? "snapshot subject" : null,
    taskTitleAtStart: taskId ? "snapshot task" : null
  } });
}

async function assertConstraintFailure(operation) {
  await assert.rejects(operation, error => {
    const code = error?.code;
    const databaseCode = error?.meta?.code || error?.cause?.code;
    return ["P2002", "P2003", "P2004", "P2010"].includes(code)
      || ["23503", "23505", "23514"].includes(databaseCode);
  });
}

before(async () => {
  await prisma.$connect();
  await prisma.user.createMany({ data: [
    { id: userA, email: `${userA}@phase5.test`, passwordHash: "test-hash" },
    { id: userB, email: `${userB}@phase5.test`, passwordHash: "test-hash" }
  ] });
});

afterEach(async () => {
  // Cleanup is limited to generated fixture IDs and follows FK dependencies.
  if (ids.checkpoints.length) await prisma.studySessionCheckpoint.deleteMany({ where: { operationId: { in: ids.checkpoints } } });
  if (ids.sessions.length) await prisma.studySession.deleteMany({ where: { id: { in: ids.sessions } } });
  if (ids.tasks.length) await prisma.task.deleteMany({ where: { id: { in: ids.tasks } } });
  if (ids.subjects.length) await prisma.subject.deleteMany({ where: { id: { in: ids.subjects } } });
  if (ids.baselines.length) await prisma.legacyStatisticsDailyCount.deleteMany({ where: { baselineId: { in: ids.baselines } } });
  if (ids.baselines.length) await prisma.legacyStatisticsBaseline.deleteMany({ where: { id: { in: ids.baselines } } });
  if (ids.authSessions.length) await prisma.authSession.deleteMany({ where: { id: { in: ids.authSessions } } });
  if (ids.users.length) await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
  for (const values of Object.values(ids)) values.length = 0;
});

after(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
  await prisma.$disconnect();
});

test("ownership FKs accept same-owner and ownerless legacy relationships", async () => {
  const ownedSubject = await insertSubject(userA, "owned");
  const ownedTask = await insertTask(ownedSubject.id, userA);
  const ownedSession = await insertSession(userA, { subjectId: ownedSubject.id, taskId: ownedTask.id, taskSubjectId: ownedSubject.id });
  const legacySubject = await insertSubject(null, "legacy");
  const legacyTask = await insertTask(legacySubject.id, null, "legacy task");
  const legacySession = await insertSession(null, { subjectId: legacySubject.id, taskId: legacyTask.id, taskSubjectId: legacySubject.id });

  assert.equal((await prisma.task.findUnique({ where: { id: ownedTask.id } })).userId, userA);
  assert.equal((await prisma.studySession.findUnique({ where: { id: ownedSession.id } })).userId, userA);
  assert.equal((await prisma.task.findUnique({ where: { id: legacyTask.id } })).userId, null);
  assert.equal((await prisma.studySession.findUnique({ where: { id: legacySession.id } })).userId, null);
});

test("ownership FKs reject cross-owner and one-sided Task–Subject relationships", async () => {
  const subjectA = await insertSubject(userA, "A");
  const subjectB = await insertSubject(userB, "B");
  const legacySubject = await insertSubject(null, "legacy");
  for (const [subjectId, userId] of [[subjectB.id, userA], [subjectA.id, userB], [subjectA.id, null], [legacySubject.id, userA]]) {
    const id = randomUUID();
    await assertConstraintFailure(prisma.task.create({ data: { id, subjectId, userId, title: "invalid" } }));
    assert.equal(await prisma.task.findUnique({ where: { id } }), null);
  }
});

test("ownership FKs reject cross-owner and one-sided StudySession–Subject relationships", async () => {
  const subjectA = await insertSubject(userA, "A");
  const subjectB = await insertSubject(userB, "B");
  const legacySubject = await insertSubject(null, "legacy");
  for (const [subjectId, userId] of [[subjectB.id, userA], [subjectA.id, userB], [subjectA.id, null], [legacySubject.id, userA]]) {
    const id = randomUUID();
    await assertConstraintFailure(prisma.studySession.create({ data: { id, userId, subjectId, plannedDurationSeconds: 60 } }));
    assert.equal(await prisma.studySession.findUnique({ where: { id } }), null);
  }
});

test("ownership FKs reject cross-owner and one-sided StudySession–Task relationships", async () => {
  const subjectA = await insertSubject(userA, "A");
  const subjectB = await insertSubject(userB, "B");
  const legacySubject = await insertSubject(null, "legacy");
  const taskA = await insertTask(subjectA.id, userA);
  const taskB = await insertTask(subjectB.id, userB);
  const legacyTask = await insertTask(legacySubject.id, null);
  const badCases = [
    [userA, taskB, subjectB.id], [userB, taskA, subjectA.id],
    [null, taskA, subjectA.id], [userA, legacyTask, legacySubject.id]
  ];
  for (const [userId, task, taskSubjectId] of badCases) {
    const id = randomUUID();
    await assertConstraintFailure(prisma.studySession.create({ data: {
      id, userId, subjectId: taskSubjectId, taskId: task.id, taskSubjectId, plannedDurationSeconds: 60
    } }));
    assert.equal(await prisma.studySession.findUnique({ where: { id } }), null);
  }
});

test("ownership is immutable after creation, including legacy NULL owners", async () => {
  const subject = await insertSubject(userA, "owned");
  const legacy = await insertSubject(null, "legacy");
  const task = await insertTask(subject.id, userA);
  const legacyTask = await insertTask(legacy.id, null, "legacy task");
  const session = await insertSession(userA, { subjectId: subject.id });
  await assertConstraintFailure(prisma.subject.update({ where: { id: subject.id }, data: { userId: userB } }));
  await assertConstraintFailure(prisma.subject.update({ where: { id: subject.id }, data: { userId: null } }));
  await assertConstraintFailure(prisma.subject.update({ where: { id: legacy.id }, data: { userId: userA } }));
  await assertConstraintFailure(prisma.task.update({ where: { id: task.id }, data: { userId: userB } }));
  await assertConstraintFailure(prisma.task.update({ where: { id: task.id }, data: { userId: null } }));
  await assertConstraintFailure(prisma.task.update({ where: { id: legacyTask.id }, data: { userId: userA } }));
  await assertConstraintFailure(prisma.studySession.update({ where: { id: session.id }, data: { userId: userB } }));
  await assertConstraintFailure(prisma.studySession.update({ where: { id: session.id }, data: { userId: null } }));
  const legacySession = await insertSession(null);
  await assertConstraintFailure(prisma.studySession.update({ where: { id: legacySession.id }, data: { userId: userA } }));
  assert.equal((await prisma.subject.findUnique({ where: { id: subject.id } })).userId, userA);
  assert.equal((await prisma.subject.findUnique({ where: { id: legacy.id } })).userId, null);
  assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).userId, userA);
  assert.equal((await prisma.task.findUnique({ where: { id: legacyTask.id } })).userId, null);
  assert.equal((await prisma.studySession.findUnique({ where: { id: session.id } })).userId, userA);
  assert.equal((await prisma.studySession.findUnique({ where: { id: legacySession.id } })).userId, null);
});

test("relationship updates cannot reassign a task or session across owners", async () => {
  const subjectA = await insertSubject(userA, "A");
  const subjectB = await insertSubject(userB, "B");
  const task = await insertTask(subjectA.id, userA);
  const session = await insertSession(userA, { subjectId: subjectA.id });

  await assertConstraintFailure(prisma.task.update({ where: { id: task.id }, data: { subjectId: subjectB.id } }));
  await assertConstraintFailure(prisma.studySession.update({ where: { id: session.id }, data: { subjectId: subjectB.id } }));
  assert.equal((await prisma.task.findUnique({ where: { id: task.id } })).subjectId, subjectA.id);
  assert.equal((await prisma.studySession.findUnique({ where: { id: session.id } })).subjectId, subjectA.id);
});

test("ownerless relationships cannot be attached to owned records in either direction", async () => {
  const ownedSubject = await insertSubject(userA, "owned");
  const legacySubject = await insertSubject(null, "legacy");
  const ownedTask = await insertTask(ownedSubject.id, userA);
  const legacyTask = await insertTask(legacySubject.id, null);

  const sessionIds = [randomUUID(), randomUUID()];
  await assertConstraintFailure(prisma.studySession.create({ data: {
    id: sessionIds[0], userId: userA, subjectId: legacySubject.id, plannedDurationSeconds: 60
  } }));
  await assertConstraintFailure(prisma.studySession.create({ data: {
    id: sessionIds[1], subjectId: ownedSubject.id, plannedDurationSeconds: 60
  } }));
  for (const id of sessionIds) assert.equal(await prisma.studySession.findUnique({ where: { id } }), null);
  assert.equal((await prisma.task.findUnique({ where: { id: ownedTask.id } })).userId, userA);
  assert.equal((await prisma.task.findUnique({ where: { id: legacyTask.id } })).userId, null);
});

test("partial active-session indexes isolate users and retain one ownerless active row", async () => {
  const first = await insertSession(userA);
  await assertConstraintFailure(insertSession(userA));
  const other = await insertSession(userB);
  const legacy = await insertSession(null);
  await assertConstraintFailure(insertSession(null));
  assert.equal((await prisma.studySession.findUnique({ where: { id: other.id } })).userId, userB);
  assert.equal((await prisma.studySession.findUnique({ where: { id: legacy.id } })).userId, null);

  await prisma.studySession.update({ where: { id: first.id }, data: {
    status: "ABANDONED", endedAt: new Date(), activeSegmentStartedAt: null
  } });
  const replacement = await insertSession(userA);
  assert.equal(replacement.status, "IN_PROGRESS");
});

test("completing an active session permits a later active session for the same user", async () => {
  const first = await insertSession(userA);
  await prisma.studySession.update({ where: { id: first.id }, data: {
    status: "COMPLETED", actualDurationSeconds: 60, endedAt: new Date(),
    completedOn: new Date("2026-12-18T00:00:00.000Z"), activeSegmentStartedAt: null
  } });
  const replacement = await insertSession(userA);
  assert.equal(replacement.status, "IN_PROGRESS");
});

test("checkpoint receipts remain attached to their original ownerless and owned sessions", async () => {
  const session = await insertSession(null);
  const operationId = randomUUID();
  ids.checkpoints.push(operationId);
  const receipt = await prisma.studySessionCheckpoint.create({ data: {
    operationId, sessionId: session.id, sequence: 1, accruedMilliseconds: 1234,
    checkpointAt: new Date(), resultingVersion: 1
  } });
  const persisted = await prisma.studySessionCheckpoint.findUnique({ where: { operationId } });
  assert.equal(receipt.sessionId, session.id);
  assert.equal(persisted.sessionId, session.id);
  assert.equal((await prisma.studySession.findUnique({ where: { id: session.id } })).userId, null);
});

test("task deletion clears task references only and preserves session history", async () => {
  const subject = await insertSubject(userA, "snapshot-subject");
  const task = await insertTask(subject.id, userA, "snapshot-task");
  const session = await insertSession(userA, { subjectId: subject.id, taskId: task.id, taskSubjectId: subject.id });
  await prisma.task.delete({ where: { id: task.id } });
  const stored = await prisma.studySession.findUnique({ where: { id: session.id } });
  assert.equal(stored.taskId, null);
  assert.equal(stored.taskSubjectId, null);
  assert.equal(stored.subjectId, subject.id);
  assert.equal(stored.userId, userA);
  assert.equal(stored.subjectNameAtStart, "snapshot subject");
  assert.equal(stored.taskTitleAtStart, "snapshot task");
});

test("subject deletion is restricted by tasks and SET NULL preserves session owner and snapshot", async () => {
  const subjectWithTask = await insertSubject(userA, "restricted");
  await insertTask(subjectWithTask.id, userA);
  await assertConstraintFailure(prisma.subject.delete({ where: { id: subjectWithTask.id } }));
  assert.ok(await prisma.subject.findUnique({ where: { id: subjectWithTask.id } }));

  const subject = await insertSubject(userA, "deletable");
  const session = await insertSession(userA, { subjectId: subject.id });
  await prisma.subject.delete({ where: { id: subject.id } });
  const stored = await prisma.studySession.findUnique({ where: { id: session.id } });
  assert.equal(stored.subjectId, null);
  assert.equal(stored.userId, userA);
  assert.equal(stored.subjectNameAtStart, "snapshot subject");
});

test("AuthSession token hashes are unique and User deletion cascades sessions but restricts resources", async () => {
  const owner = await insertUser(randomUUID());
  const tokenHash = randomUUID().replaceAll("-", "").padEnd(64, "a").slice(0, 64);
  const sessionData = {
    tokenHash, userId: owner, idleExpiresAt: new Date(Date.now() - 120_000),
    absoluteExpiresAt: new Date(Date.now() - 60_000), revokedAt: new Date(Date.now() - 30_000)
  };
  const authSession = await prisma.authSession.create({ data: sessionData });
  ids.authSessions.push(authSession.id);
  assert.equal(authSession.revokedAt instanceof Date, true);
  assert.equal(authSession.revokedAt.toISOString(), sessionData.revokedAt.toISOString());
  assert.ok(authSession.idleExpiresAt < authSession.absoluteExpiresAt);
  await assertConstraintFailure(prisma.authSession.create({ data: { ...sessionData, id: randomUUID() } }));
  await assertConstraintFailure(prisma.authSession.create({ data: { ...sessionData, id: randomUUID(), tokenHash: randomUUID().replaceAll("-", "").padEnd(64, "b").slice(0, 64), userId: randomUUID() } }));
  const subject = await insertSubject(owner, "owned resource");
  const linkedSession = await insertSession(owner);
  await assertConstraintFailure(prisma.user.delete({ where: { id: owner } }));
  assert.ok(await prisma.authSession.findUnique({ where: { id: authSession.id } }));
  assert.ok(await prisma.subject.findUnique({ where: { id: subject.id } }));

  await prisma.subject.delete({ where: { id: subject.id } });
  await assertConstraintFailure(prisma.user.delete({ where: { id: owner } }));
  await prisma.studySession.delete({ where: { id: linkedSession.id } });
  await prisma.user.delete({ where: { id: owner } });
  assert.equal(await prisma.authSession.findUnique({ where: { id: authSession.id } }), null);
  assert.equal(await prisma.user.findUnique({ where: { id: owner } }), null);
});

test("legacy statistics baseline is independent of ownership migration fields", async () => {
  const baselineId = `phase5-test-${randomUUID()}`;
  ids.baselines.push(baselineId);
  const date = new Date("2026-12-18T00:00:00.000Z");
  const baseline = await prisma.legacyStatisticsBaseline.create({ data: {
    id: baselineId, sourceSha256: randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64),
    totalSessions: 11, cutoverOn: date,
    dailyCounts: { create: [{ date, sessions: 8 }] }
  } });
  ids.daily.push({ baselineId, date });
  const stored = await prisma.legacyStatisticsBaseline.findUnique({
    where: { id: baselineId }, include: { dailyCounts: true }
  });
  assert.equal(stored.totalSessions, baseline.totalSessions);
  assert.equal(stored.dailyCounts[0].sessions, 8);
});
