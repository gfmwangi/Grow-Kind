"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createApp } = require("../server");
const { authHeaders, createTestAuthService } = require("../test-support/auth-fixture");

let server;
let baseUrl;
let temporaryDirectory;
let dataFile;

before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-api-test-"));
  dataFile = path.join(temporaryDirectory, "data", "sessions.json");
  server = createApp({ dataFile, auth: createTestAuthService() }).listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function getJson(pathname) {
  const response = await fetch(`${baseUrl}${pathname}`, { headers: authHeaders("GET") });
  return { response, body: await response.json() };
}

test("health endpoint reports that the API is responding", async () => {
  const { response, body } = await getJson("/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(body, { status: "ok" });
});

test("personal route families require authentication while health and auth bootstrap stay public", async () => {
  for (const pathname of [
    "/api/subjects", "/api/subjects/11111111-1111-4111-8111-111111111111",
    "/api/subjects/11111111-1111-4111-8111-111111111111/tasks", "/api/tasks",
    "/api/tasks/11111111-1111-4111-8111-111111111111", "/api/study-sessions/current",
    "/api/study-sessions/statistics", "/api/study-sessions/history"
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`);
    assert.equal(response.status, 401, pathname);
    assert.equal((await response.json()).code, "AUTHENTICATION_REQUIRED", pathname);
  }
  for (const [method, pathname, body] of [
    ["POST", "/api/subjects", { name: "Biology" }],
    ["PATCH", "/api/subjects/11111111-1111-4111-8111-111111111111", { name: "Biology" }],
    ["POST", "/api/subjects/11111111-1111-4111-8111-111111111111/tasks", { title: "Read" }],
    ["PATCH", "/api/tasks/11111111-1111-4111-8111-111111111111", { title: "Read" }],
    ["POST", "/api/study-sessions", { id: "11111111-1111-4111-8111-111111111111", plannedDurationSeconds: 60 }],
    ["POST", "/api/study-sessions/11111111-1111-4111-8111-111111111111/pause", { expectedVersion: 0 }],
    ["POST", "/api/study-sessions/11111111-1111-4111-8111-111111111111/resume", { expectedVersion: 0 }],
    ["POST", "/api/study-sessions/11111111-1111-4111-8111-111111111111/checkpoints", {}],
    ["POST", "/api/study-sessions/11111111-1111-4111-8111-111111111111/complete", { expectedVersion: 0 }],
    ["POST", "/api/study-sessions/11111111-1111-4111-8111-111111111111/abandon", { expectedVersion: 0 }]
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 401, pathname);
    assert.equal((await response.json()).code, "AUTHENTICATION_REQUIRED", pathname);
  }
  for (const pathname of [
    "/api/subjects/11111111-1111-4111-8111-111111111111",
    "/api/tasks/11111111-1111-4111-8111-111111111111"
  ]) {
    const response = await fetch(`${baseUrl}${pathname}`, { method: "DELETE" });
    assert.equal(response.status, 401, pathname);
    assert.equal((await response.json()).code, "AUTHENTICATION_REQUIRED", pathname);
  }
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const bootstrap = await fetch(`${baseUrl}/api/auth/session`);
  assert.equal(bootstrap.status, 200);
  assert.deepEqual(await bootstrap.json(), { authenticated: false, user: null, csrfToken: null });
  const publicStats = await fetch(`${baseUrl}/api/stats?date=2026-12-17`);
  assert.equal(publicStats.status, 200);
});

test("unsafe personal requests require exact Origin and a valid session-bound CSRF token", async () => {
  const url = `${baseUrl}/api/subjects`;
  const cases = [
    { name: "missing Origin", headers: authHeaders("POST", { Origin: undefined }), code: "ORIGIN_REJECTED" },
    { name: "malformed Origin", headers: authHeaders("POST", { Origin: "not an origin" }), code: "ORIGIN_REJECTED" },
    { name: "missing CSRF", headers: { Cookie: authHeaders("GET").Cookie, Origin: "http://localhost:5173" }, code: "CSRF_REJECTED" },
    { name: "invalid CSRF", headers: authHeaders("POST", { "X-CSRF-Token": "wrong-token" }), code: "CSRF_REJECTED" },
    { name: "another session CSRF", headers: authHeaders("POST", { "X-CSRF-Token": "test-csrf-token-b" }), code: "CSRF_REJECTED" }
  ];
  for (const item of cases) {
    const headers = { ...item.headers, "Content-Type": "application/json" };
    if (headers.Origin === undefined) delete headers.Origin;
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ name: "Biology" }) });
    assert.equal(response.status, 403, item.name);
    assert.equal((await response.json()).code, item.code, item.name);
  }
});

test("Express serves the production Vite frontend", async () => {
  const response = await fetch(`${baseUrl}/`);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /<div id="root"><\/div>/);

  const scriptPath = html.match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(scriptPath, "built HTML should include a JavaScript bundle");
  const scriptResponse = await fetch(`${baseUrl}${scriptPath}`);
  assert.equal(scriptResponse.status, 200);
  assert.match(await scriptResponse.text(), /Study session complete/);

  const stylesheetPath = html.match(/href="([^"]+\.css)"/)?.[1];
  assert.ok(stylesheetPath, "built HTML should include a stylesheet bundle");
  const stylesheetResponse = await fetch(`${baseUrl}${stylesheetPath}`);
  assert.equal(stylesheetResponse.status, 200);
  assert.match(await stylesheetResponse.text(), /\.timer-card/);
});

test("statistics start at zero for a valid date", async () => {
  const { response, body } = await getJson("/api/stats?date=2026-12-17");
  assert.equal(response.status, 200);
  assert.deepEqual(body, { totalSessions: 0, todaySessions: 0 });
});

test("statistics default to the current UTC date when date is omitted", async () => {
  const { response, body } = await getJson("/api/stats");
  assert.equal(response.status, 200);
  assert.deepEqual(body, { totalSessions: 0, todaySessions: 0 });
});

test("statistics reject malformed and impossible dates", async () => {
  for (const date of ["17-12-2026", "2026-02-30"]) {
    const { response, body } = await getJson(`/api/stats?date=${date}`);
    assert.equal(response.status, 400);
    assert.deepEqual(body, { error: "Date must use YYYY-MM-DD format." });
  }
});

test("legacy aggregate writes are retired and cannot change shared JSON totals", async () => {
  const before = await getJson("/api/stats?date=2026-12-17");
  for (const headers of [{ "Content-Type": "application/json" }, authHeaders("POST", { "Content-Type": "application/json" })]) {
    const response = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST", headers, body: JSON.stringify({ date: "2026-12-17" })
    });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).code, "ENDPOINT_RETIRED");
  }
  const after = await getJson("/api/stats?date=2026-12-17");
  assert.deepEqual(after.body, before.body);
});

test("statistics return the documented error when stored JSON is invalid", async () => {
  fs.writeFileSync(dataFile, "not valid JSON");
  const { response, body } = await getJson("/api/stats?date=2026-12-17");
  assert.equal(response.status, 500);
  assert.deepEqual(body, { error: "Could not read session totals." });
});

test("unknown API routes return a JSON 404", async () => {
  const { response, body } = await getJson("/api/missing");
  assert.equal(response.status, 404);
  assert.deepEqual(body, { error: "API route not found." });
});

test("PostgreSQL statistics mode preserves GET /api/stats shape and retires legacy writes", async () => {
  const statisticsCalls = [];
  const statistics = {
    getStatistics: async ({ from, to, userId } = {}) => {
      statisticsCalls.push({ method: "statistics", from, to, userId });
      return ({
      totalSessions: 12,
      todaySessions: from === "2026-12-18" && to === "2026-12-18" ? 4 : undefined,
      actualStudyTimeMilliseconds: 3600000,
      actualStudyTimeSource: "completed_postgresql_sessions_only",
      historicalBaseline: { totalSessions: 8, discrepancy: 1 }
      });
    },
    getHistory: async ({ limit, cursor, userId }) => {
      statisticsCalls.push({ method: "history", userId });
      return cursor
        ? { error: "cursor is malformed." }
        : { items: [], nextCursor: limit ? null : null };
    }
  };
  const postgresServer = createApp({ statisticsSource: "postgres", statistics, auth: createTestAuthService() }).listen(0, "127.0.0.1");
  await new Promise(resolve => postgresServer.once("listening", resolve));
  const postgresBase = `http://127.0.0.1:${postgresServer.address().port}`;
  try {
    const statsResponse = await fetch(`${postgresBase}/api/stats?date=2026-12-18`);
    assert.equal(statsResponse.status, 200);
    assert.deepEqual(await statsResponse.json(), {
      totalSessions: 12,
      todaySessions: 4,
      actualStudyTimeMilliseconds: 3600000,
      actualStudyTimeSource: "completed_postgresql_sessions_only",
      historicalBaseline: { totalSessions: 8, discrepancy: 1 }
    });

    const detailedStats = await fetch(`${postgresBase}/api/study-sessions/statistics?from=2026-12-18&to=2026-12-18`, { headers: authHeaders("GET") });
    assert.equal(detailedStats.status, 200);
    assert.equal((await detailedStats.json()).todaySessions, 4);
    const history = await fetch(`${postgresBase}/api/study-sessions/history?limit=5`, { headers: authHeaders("GET") });
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { items: [], nextCursor: null });
    assert.deepEqual(statisticsCalls.slice(0, 3), [
      { method: "statistics", from: "2026-12-18", to: "2026-12-18", userId: undefined },
      { method: "statistics", from: "2026-12-18", to: "2026-12-18", userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { method: "history", userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
    ]);

    const retired = await fetch(`${postgresBase}/api/sessions`, {
      method: "POST", headers: authHeaders("POST", { "Content-Type": "application/json" }), body: JSON.stringify({ date: "2026-12-18" })
    });
    assert.equal(retired.status, 410);
    assert.equal((await retired.json()).code, "ENDPOINT_RETIRED");

    const invalid = await fetch(`${postgresBase}/api/study-sessions/history?from=2026-02-30&to=2026-03-01`, { headers: authHeaders("GET") });
    assert.equal(invalid.status, 400);
    for (const query of ["limit=0", "limit=101", "from=2026-12-18", "from=2026-02-30&to=2026-03-01"]) {
      const invalidHistory = await fetch(`${postgresBase}/api/study-sessions/history?${query}`, { headers: authHeaders("GET") });
      assert.equal(invalidHistory.status, 400, query);
      assert.equal((await invalidHistory.json()).code, "VALIDATION_ERROR", query);
    }
    const invalidCursor = await fetch(`${postgresBase}/api/study-sessions/history?cursor=modified`, { headers: authHeaders("GET") });
    assert.equal(invalidCursor.status, 400);
    assert.equal((await invalidCursor.json()).code, "VALIDATION_ERROR");
  } finally {
    await new Promise((resolve, reject) => postgresServer.close(error => error ? reject(error) : resolve()));
  }
});
