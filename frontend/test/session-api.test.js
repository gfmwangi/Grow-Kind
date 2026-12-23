"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const sessionApi = require("../session-api");
const { postCompletedSession, getAuthenticationSession, register, login, logout, setCsrfToken, getCurrentStudySession, getSubjects, getSubjectTasks, getStudyStatistics, getStudySessionHistory, startStudySession, pauseStudySession, resumeStudySession, checkpointStudySession, completeStudySession, abandonStudySession, SessionApiError } = sessionApi;

test("completed session request preserves the existing API contract", async () => {
  let request;
  const stats = { totalSessions: 4, todaySessions: 2 };
  const result = await postCompletedSession("2026-12-17", async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => stats };
  });

  assert.equal(request.url, "/api/sessions");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(request.options.body), { date: "2026-12-17" });
  assert.deepEqual(result, stats);
});

test("failed session request rejects instead of returning success data", async () => {
  let responseBodyRead = false;
  await assert.rejects(
    postCompletedSession("2026-12-17", async () => ({
      ok: false,
      json: async () => {
        responseBodyRead = true;
        return { totalSessions: 99, todaySessions: 99 };
      }
    })),
    /Could not save the completed session/
  );
  assert.equal(responseBodyRead, false);
});

test("study-session helpers preserve the documented lifecycle paths and JSON bodies", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ session: { id: "session-id" } }) };
  };

  await getCurrentStudySession(fetchImpl);
  await getSubjects(fetchImpl);
  await getSubjectTasks("subject-id", { limit: 50, cursor: "task-cursor" }, fetchImpl);
  await startStudySession("session-id", 1500, { subjectId: "subject-id", taskId: "task-id" }, fetchImpl);
  await pauseStudySession("session-id", 2, fetchImpl);
  await resumeStudySession("session-id", 3, true, fetchImpl);
  await checkpointStudySession("session-id", "operation-id", 4, 4, fetchImpl);
  await completeStudySession("session-id", 5, "2026-12-18", fetchImpl);
  await abandonStudySession("session-id", 6, true, fetchImpl);

  assert.deepEqual(requests.map(({ url, options }) => [url, options.method]), [
    ["/api/study-sessions/current", "GET"],
    ["/api/subjects", "GET"],
    ["/api/subjects/subject-id/tasks?limit=50&cursor=task-cursor", "GET"],
    ["/api/study-sessions", "POST"],
    ["/api/study-sessions/session-id/pause", "POST"],
    ["/api/study-sessions/session-id/resume", "POST"],
    ["/api/study-sessions/session-id/checkpoints", "POST"],
    ["/api/study-sessions/session-id/complete", "POST"],
    ["/api/study-sessions/session-id/abandon", "POST"]
  ]);
  assert.deepEqual(requests.filter(({ options }) => options.method === "POST").map(({ options }) => JSON.parse(options.body)), [
    { id: "session-id", plannedDurationSeconds: 1500, subjectId: "subject-id", taskId: "task-id" },
    { expectedVersion: 2 },
    { expectedVersion: 3, recover: true },
    { operationId: "operation-id", expectedSequence: 4, expectedVersion: 4 },
    { expectedVersion: 5, completedOn: "2026-12-18" },
    { expectedVersion: 6, discardUncheckpointed: true }
  ]);
});

test("lifecycle errors retain status, code, and server reconciliation details", async () => {
  await assert.rejects(
    getCurrentStudySession(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: "Reload session.", code: "VERSION_CONFLICT", session: { version: 4 } })
    })),
    error => error instanceof SessionApiError
      && error.status === 409
      && error.code === "VERSION_CONFLICT"
      && error.payload.session.version === 4
  );
});

test("statistics and history helpers preserve date filters and cursor pagination parameters", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  await getStudyStatistics({ from: "2026-12-01", to: "2026-12-18" }, fetchImpl);
  await getStudySessionHistory({ from: "2026-12-01", to: "2026-12-18", limit: 10, cursor: "opaque" }, fetchImpl);
  assert.equal(requests[0].url, "/api/study-sessions/statistics?from=2026-12-01&to=2026-12-18");
  assert.equal(requests[1].url, "/api/study-sessions/history?limit=10&from=2026-12-01&to=2026-12-18&cursor=opaque");
});

test("authentication helpers follow backend response contracts and include same-origin credentials", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url === "/api/auth/session") return { ok: true, status: 200, json: async () => ({ authenticated: true, user: { id: "user-1", email: "a@example.com" }, csrfToken: "session-csrf" }) };
    if (url === "/api/auth/register") return { ok: true, status: 201, json: async () => ({ user: { id: "user-2", email: "b@example.com" }, csrfToken: "register-csrf" }) };
    if (url === "/api/auth/login") return { ok: true, status: 200, json: async () => ({ user: { id: "user-1", email: "a@example.com" }, csrfToken: "login-csrf" }) };
    return { ok: true, status: 204, json: async () => null };
  };

  const [first, duplicate] = await Promise.all([
    getAuthenticationSession(fetchImpl),
    getAuthenticationSession(fetchImpl)
  ]);
  assert.deepEqual(first, duplicate);
  assert.equal(calls.filter(call => call.url === "/api/auth/session").length, 1);
  assert.equal(calls[0].options.credentials, "same-origin");
  assert.deepEqual(await register("b@example.com", "a sufficiently long password", fetchImpl), {
    user: { id: "user-2", email: "b@example.com" }, csrfToken: "register-csrf"
  });
  assert.deepEqual(await login("a@example.com", "another sufficiently long password", fetchImpl), {
    user: { id: "user-1", email: "a@example.com" }, csrfToken: "login-csrf"
  });
  await getCurrentStudySession(fetchImpl);
  assert.equal(calls.at(-1).options.credentials, "same-origin");
  await logout(fetchImpl);
  assert.equal(calls.at(-1).url, "/api/auth/logout");
  assert.equal(calls.at(-1).options.headers["X-CSRF-Token"], "login-csrf");
  setCsrfToken(null);
});

test("unauthenticated bootstrap clears CSRF state and login errors keep backend details", async () => {
  setCsrfToken("old-session-token");
  const session = await getAuthenticationSession(async () => ({
    ok: true, status: 200, json: async () => ({ authenticated: false, user: null, csrfToken: null })
  }));
  assert.equal(session.authenticated, false);
  await assert.rejects(login("a@example.com", "incorrect password", async () => ({
    ok: false, status: 401, json: async () => ({ error: "Email or password is incorrect.", code: "INVALID_CREDENTIALS" })
  })), error => error.status === 401 && error.code === "INVALID_CREDENTIALS");
});
