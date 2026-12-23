"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createApp } = require("../server");
const { createMemoryPrisma } = require("../test-support/memory-prisma");
const { authHeaders, createTestAuthService } = require("../test-support/auth-fixture");

const USER_A_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_B_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SUBJECT_A = "11111111-1111-4111-8111-111111111111";
const SUBJECT_B = "22222222-2222-4222-8222-222222222222";
const SUBJECT_LEGACY = "55555555-5555-4555-8555-555555555555";
const TASK_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";

async function withApi(run, prisma = createMemoryPrisma()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-subject-task-test-"));
  const server = createApp({ prisma, auth: createTestAuthService(), dataFile: path.join(directory, "stats.json") }).listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(method, pathname, body, user = "A") {
    const headers = authHeaders(method, body === undefined ? {} : { "Content-Type": "application/json" });
    if (user === "B") {
      headers.Cookie = `growkind_session=${"B".repeat(43)}`;
      if (!["GET", "HEAD", "OPTIONS"].includes(method)) headers["X-CSRF-Token"] = "test-csrf-token-b";
    }
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = await response.json();
    return { status: response.status, body: payload };
  }
  try {
    await run({ prisma, request });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function createSubject(request, name = "Biology") {
  return request("POST", "/api/subjects", { name });
}

async function addSubject(prisma, id = SUBJECT_A, name = "Biology", userId = USER_A_ID) {
  return prisma.subject.create({ data: { id, name, userId } });
}

test("subjects are scoped to their owner and ownerless legacy subjects remain hidden", async () => {
  const prisma = createMemoryPrisma();
  await addSubject(prisma, SUBJECT_LEGACY, "Legacy subject", null);
  await withApi(async ({ request }) => {
    const created = await createSubject(request);
    const subjectId = created.body.subject.id;
    assert.equal(created.status, 201);
    assert.equal(prisma.snapshot().subjects.find(subject => subject.id === subjectId).userId, USER_A_ID);
    assert.equal((await request("GET", `/api/subjects/${subjectId}`)).status, 200);
    assert.equal((await request("GET", "/api/subjects", undefined, "B")).body.items.length, 0);
    assert.equal((await request("GET", `/api/subjects/${subjectId}`, undefined, "B")).status, 404);
    assert.equal((await request("PATCH", `/api/subjects/${subjectId}`, { name: "Stolen" }, "B")).status, 404);
    assert.equal((await request("DELETE", `/api/subjects/${subjectId}`, undefined, "B")).status, 404);
    assert.equal((await request("GET", "/api/subjects")).body.items.some(subject => subject.id === SUBJECT_LEGACY), false);
    assert.equal((await request("GET", `/api/subjects/${SUBJECT_LEGACY}`)).status, 404);
    assert.equal((await request("GET", `/api/subjects/${subjectId}`)).body.subject.name, "Biology");
  }, prisma);
});

async function addTask(request, subjectId = SUBJECT_A, body = { title: "Read chapter" }) {
  return request("POST", `/api/subjects/${subjectId}/tasks`, body);
}

test("subject CRUD trims names and returns validation and not-found errors", async () => {
  await withApi(async ({ request }) => {
    assert.equal((await request("POST", "/api/subjects", { name: "   " })).status, 400);
    const created = await request("POST", "/api/subjects", { name: "  Biology  " });
    assert.equal(created.status, 201);
    assert.equal(created.body.subject.name, "Biology");
    assert.equal((await request("GET", "/api/subjects")).body.items.length, 1);
    assert.equal((await request("GET", `/api/subjects/${created.body.subject.id}`)).body.subject.name, "Biology");
    assert.equal((await request("PATCH", `/api/subjects/${created.body.subject.id}`, { name: "  Life Science " })).body.subject.name, "Life Science");
    assert.equal((await request("PATCH", `/api/subjects/${created.body.subject.id}`, { name: " " })).status, 400);
    assert.equal((await request("GET", "/api/subjects/not-a-uuid")).status, 400);
    assert.equal((await request("GET", `/api/subjects/${SUBJECT_B}`)).status, 404);
    assert.equal((await request("DELETE", `/api/subjects/${created.body.subject.id}`)).body.deleted, true);
  });
});

test("task CRUD applies status, priority, and completion timestamp rules", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    const created = await addTask(request, subjectId, {
      title: "  Read chapter  ", description: "  Notes  ", priority: "HIGH", dueDate: "2026-12-22"
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.task.title, "Read chapter");
    assert.equal(created.body.task.description, "Notes");
    assert.equal(created.body.task.status, "TODO");
    assert.equal(created.body.task.priority, "HIGH");
    assert.equal(created.body.task.dueDate, "2026-12-22");
    assert.equal(created.body.task.completedAt, null);

    const taskId = created.body.task.id;
    const completed = await request("PATCH", `/api/tasks/${taskId}`, { status: "COMPLETED" });
    assert.equal(completed.body.task.status, "COMPLETED");
    assert.ok(completed.body.task.completedAt);
    const reopened = await request("PATCH", `/api/tasks/${taskId}`, { status: "IN_PROGRESS" });
    assert.equal(reopened.body.task.status, "IN_PROGRESS");
    assert.equal(reopened.body.task.completedAt, null);
    assert.equal((await request("GET", `/api/tasks/${taskId}`)).body.task.title, "Read chapter");
    assert.equal((await request("DELETE", `/api/tasks/${taskId}`)).body.deleted, true);
    assert.equal((await request("GET", `/api/tasks/${taskId}`)).status, 404);
  });
});

test("tasks and nested task operations are scoped to the authenticated owner", async () => {
  const prisma = createMemoryPrisma();
  await addSubject(prisma, SUBJECT_LEGACY, "Legacy subject", null);
  await prisma.task.create({ data: {
    id: TASK_ID, subjectId: SUBJECT_LEGACY, userId: null, title: "Legacy task"
  } });
  await withApi(async ({ request }) => {
    const subjectA = (await createSubject(request, "Owner A subject")).body.subject;
    const subjectB = (await request("POST", "/api/subjects", { name: "Owner B subject" }, "B")).body.subject;
    const taskA = (await addTask(request, subjectA.id, { title: "Owner A task" })).body.task;
    assert.equal(taskA.subject.name, subjectA.name);
    assert.equal(prisma.snapshot().tasks.find(task => task.id === taskA.id).userId, USER_A_ID);

    assert.equal((await request("GET", `/api/tasks/${taskA.id}`, undefined, "B")).status, 404);
    assert.equal((await request("PATCH", `/api/tasks/${taskA.id}`, { title: "Changed" }, "B")).status, 404);
    assert.equal((await request("DELETE", `/api/tasks/${taskA.id}`, undefined, "B")).status, 404);
    assert.equal((await request("GET", "/api/tasks", undefined, "B")).body.items.some(task => task.id === taskA.id), false);
    assert.equal((await request("GET", "/api/tasks")).body.items.some(task => task.id === TASK_ID), false);
    assert.equal((await request("GET", `/api/tasks/${TASK_ID}`)).status, 404);

    assert.equal((await request("GET", `/api/subjects/${subjectA.id}/tasks`, undefined, "B")).status, 404);
    assert.equal((await request("POST", `/api/subjects/${subjectA.id}/tasks`, { title: "Foreign child" }, "B")).status, 404);
    assert.equal((await request("PATCH", `/api/tasks/${taskA.id}`, { subjectId: subjectB.id })).status, 404);
    assert.equal((await request("GET", `/api/tasks/${taskA.id}`)).body.task.subjectId, subjectA.id);
  }, prisma);
});

test("task validation rejects blank titles, invalid enums, malformed dates, and unknown fields", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    for (const body of [
      { title: " " }, { title: "Task", status: "DONE" }, { title: "Task", priority: "URGENT" },
      { title: "Task", dueDate: "2026-02-30" }, { title: "Task", subjectNameAtStart: "forged" }
    ]) {
      assert.equal((await addTask(request, subjectId, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await addTask(request, SUBJECT_B)).status, 404);
    assert.equal((await request("PATCH", `/api/tasks/${TASK_ID}`, {})).status, 400);
    assert.equal((await request("PATCH", `/api/tasks/${TASK_ID}`, { status: "DONE" })).status, 400);
  });
});

test("subject and task text limits are enforced after trimming on create and update", async () => {
  await withApi(async ({ request }) => {
    const maxSubjectName = " ".repeat(2) + "S".repeat(100) + " ".repeat(2);
    const tooLongSubjectName = " ".repeat(2) + "S".repeat(101) + " ".repeat(2);
    const createdSubject = await request("POST", "/api/subjects", { name: maxSubjectName });
    assert.equal(createdSubject.status, 201);
    assert.equal(createdSubject.body.subject.name.length, 100);
    assert.equal((await request("POST", "/api/subjects", { name: tooLongSubjectName })).status, 400);
    assert.equal((await request("PATCH", `/api/subjects/${createdSubject.body.subject.id}`, { name: maxSubjectName })).status, 200);
    const tooLongSubjectUpdate = await request("PATCH", `/api/subjects/${createdSubject.body.subject.id}`, { name: tooLongSubjectName });
    assert.equal(tooLongSubjectUpdate.status, 400);
    assert.equal(tooLongSubjectUpdate.body.code, "VALIDATION_ERROR");

    const subjectId = createdSubject.body.subject.id;
    const maxTitle = " ".repeat(2) + "T".repeat(200) + " ".repeat(2);
    const tooLongTitle = " ".repeat(2) + "T".repeat(201) + " ".repeat(2);
    const maxDescription = " ".repeat(2) + "D".repeat(5000) + " ".repeat(2);
    const tooLongDescription = " ".repeat(2) + "D".repeat(5001) + " ".repeat(2);
    const createdTask = await addTask(request, subjectId, { title: maxTitle, description: maxDescription });
    assert.equal(createdTask.status, 201);
    assert.equal(createdTask.body.task.title.length, 200);
    assert.equal(createdTask.body.task.description.length, 5000);
    const titleTooLongOnCreate = await addTask(request, subjectId, { title: tooLongTitle });
    assert.equal(titleTooLongOnCreate.status, 400);
    assert.equal(titleTooLongOnCreate.body.code, "VALIDATION_ERROR");
    const descriptionTooLongOnCreate = await addTask(request, subjectId, { title: "Valid", description: tooLongDescription });
    assert.equal(descriptionTooLongOnCreate.status, 400);
    assert.equal(descriptionTooLongOnCreate.body.code, "VALIDATION_ERROR");

    const taskId = createdTask.body.task.id;
    assert.equal((await request("PATCH", `/api/tasks/${taskId}`, { title: maxTitle, description: maxDescription })).status, 200);
    const titleTooLongOnUpdate = await request("PATCH", `/api/tasks/${taskId}`, { title: tooLongTitle });
    assert.equal(titleTooLongOnUpdate.status, 400);
    assert.equal(titleTooLongOnUpdate.body.code, "VALIDATION_ERROR");
    const descriptionTooLongOnUpdate = await request("PATCH", `/api/tasks/${taskId}`, { description: tooLongDescription });
    assert.equal(descriptionTooLongOnUpdate.status, 400);
    assert.equal(descriptionTooLongOnUpdate.body.code, "VALIDATION_ERROR");
  });
});

test("upcoming and overdue filters use inclusive asOf rules and exclude completed tasks", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    await addTask(request, subjectId, { title: "Yesterday", dueDate: "2026-12-17" });
    await addTask(request, subjectId, { title: "Today", dueDate: "2026-12-18" });
    await addTask(request, subjectId, { title: "Later", dueDate: "2026-12-20" });
    await addTask(request, subjectId, { title: "Priority match", priority: "HIGH", status: "IN_PROGRESS" });
    const completed = await addTask(request, subjectId, { title: "Done", dueDate: "2026-12-17", status: "COMPLETED" });
    assert.equal(completed.body.task.status, "COMPLETED");

    const overduePage = await request("GET", "/api/tasks?dueState=overdue&asOf=2026-12-18");
    assert.deepEqual(overduePage.body.items.map(task => task.title), ["Yesterday"]);
    const upcomingPage = await request("GET", "/api/tasks?dueState=upcoming&asOf=2026-12-18");
    assert.deepEqual(upcomingPage.body.items.map(task => task.title), ["Today", "Later"]);
    const rangePage = await request("GET", `/api/tasks?subjectId=${subjectId}&dueFrom=2026-12-18&dueTo=2026-12-18`);
    assert.deepEqual(rangePage.body.items.map(task => task.title), ["Today"]);
    const filtered = await request("GET", `/api/subjects/${subjectId}/tasks?status=IN_PROGRESS&priority=HIGH`);
    assert.deepEqual(filtered.body.items.map(task => task.title), ["Priority match"]);
    assert.equal((await request("GET", "/api/tasks?dueState=upcoming")).status, 400);
    assert.equal((await request("GET", "/api/tasks?dueFrom=2026-12-21&dueTo=2026-12-18")).status, 400);
    assert.equal((await request("GET", "/api/tasks?asOf=2026-02-30")).status, 400);
    assert.equal((await request("GET", `/api/subjects/${subjectId}/tasks?subjectId=${SUBJECT_B}`)).status, 400);
  });
});

test("task pagination is stable and signed cursors reject tampering and filter changes", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    for (const [title, dueDate] of [["B", "2026-12-20"], ["A", "2026-12-19"], ["C", null], ["D", null]]) {
      await addTask(request, subjectId, { title, dueDate });
    }
    const first = await request("GET", "/api/tasks?subjectId=" + subjectId + "&limit=2");
    assert.equal(first.status, 200);
    assert.equal(first.body.items.length, 2);
    assert.ok(first.body.nextCursor);
    const next = await request("GET", `/api/tasks?subjectId=${subjectId}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.equal(next.status, 200);
    const allIds = [...first.body.items, ...next.body.items].map(task => task.id);
    assert.equal(new Set(allIds).size, allIds.length);
    assert.equal(allIds.length, 4);

    const last = first.body.nextCursor.slice(-1);
    const tampered = `${first.body.nextCursor.slice(0, -1)}${last === "x" ? "y" : "x"}`;
    assert.equal((await request("GET", `/api/tasks?subjectId=${subjectId}&cursor=${encodeURIComponent(tampered)}`)).status, 400);
    assert.equal((await request("GET", `/api/tasks?subjectId=${SUBJECT_B}&cursor=${encodeURIComponent(first.body.nextCursor)}`)).status, 400);
    for (const query of ["limit=0", "limit=101", "limit=1.5", "cursor=invalid"]) {
      assert.equal((await request("GET", `/api/tasks?${query}`)).status, 400, query);
    }
  });
});

test("task cursors are bound to the authenticated owner", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    await addTask(request, subjectId, { title: "A", dueDate: "2026-12-19" });
    await addTask(request, subjectId, { title: "B", dueDate: "2026-12-20" });
    await addTask(request, subjectId, { title: "C", dueDate: "2026-12-21" });
    const first = await request("GET", `/api/tasks?subjectId=${subjectId}&limit=1`);
    assert.ok(first.body.nextCursor);
    const nextForOwner = await request("GET", `/api/tasks?subjectId=${subjectId}&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.equal(nextForOwner.status, 200);
    const replayedByOtherUser = await request(
      "GET", `/api/tasks?subjectId=${subjectId}&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`, undefined, "B"
    );
    assert.equal(replayedByOtherUser.status, 400);
    assert.equal(replayedByOtherUser.body.code, "VALIDATION_ERROR");
  });
});

test("subject deletion is blocked while tasks exist", async () => {
  await withApi(async ({ request }) => {
    const subjectId = (await createSubject(request)).body.subject.id;
    await addTask(request, subjectId);
    const result = await request("DELETE", `/api/subjects/${subjectId}`);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "SUBJECT_HAS_TASKS");
  });
});

test("task reassignment is allowed before sessions link and blocked afterwards", async () => {
  const prisma = createMemoryPrisma();
  await addSubject(prisma, SUBJECT_A, "Biology");
  await addSubject(prisma, SUBJECT_B, "Chemistry");
  await withApi(async ({ request }) => {
    const created = await addTask(request, SUBJECT_A);
    const taskId = created.body.task.id;
    const moved = await request("PATCH", `/api/tasks/${taskId}`, { subjectId: SUBJECT_B });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.task.subjectId, SUBJECT_B);
    await request("PATCH", `/api/tasks/${taskId}`, { subjectId: SUBJECT_A });
    await prisma.studySession.create({ data: {
      id: SESSION_ID, plannedDurationSeconds: 60, taskId, taskSubjectId: SUBJECT_A,
      subjectId: SUBJECT_A, userId: USER_A_ID,
      subjectNameAtStart: "Biology", taskTitleAtStart: "Read chapter"
    } });
    const blocked = await request("PATCH", `/api/tasks/${taskId}`, { subjectId: SUBJECT_B });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "TASK_SUBJECT_LOCKED");
  }, prisma);
});

test("deleting a task preserves linked session subject and snapshots while clearing task references", async () => {
  const prisma = createMemoryPrisma();
  await addSubject(prisma, SUBJECT_A, "Biology");
  await withApi(async ({ request }) => {
    const created = await addTask(request);
    await prisma.studySession.create({ data: {
      id: SESSION_ID, plannedDurationSeconds: 60, taskId: created.body.task.id,
      taskSubjectId: SUBJECT_A, subjectId: SUBJECT_A,
      userId: USER_A_ID,
      subjectNameAtStart: "Biology", taskTitleAtStart: "Read chapter"
    } });
    const deleted = await request("DELETE", `/api/tasks/${created.body.task.id}`);
    assert.equal(deleted.status, 200);
    const session = prisma.snapshot().sessions[0];
    assert.equal(session.taskId, null);
    assert.equal(session.taskSubjectId, null);
    assert.equal(session.subjectId, SUBJECT_A);
    assert.equal(session.subjectNameAtStart, "Biology");
    assert.equal(session.taskTitleAtStart, "Read chapter");
  }, prisma);
});

test("storage errors return a generic 503 without exposing database details", async () => {
  const prisma = createMemoryPrisma();
  prisma.subject.findMany = async () => { throw new Error("secret database detail"); };
  await withApi(async ({ request }) => {
    const result = await request("GET", "/api/subjects");
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "STORAGE_UNAVAILABLE");
    assert.equal(JSON.stringify(result.body).includes("secret database detail"), false);
  }, prisma);
});
