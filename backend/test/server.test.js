"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { createApp } = require("../server");

let server;
let baseUrl;
let temporaryDirectory;
let dataFile;

before(async () => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-api-test-"));
  dataFile = path.join(temporaryDirectory, "data", "sessions.json");
  server = createApp({ dataFile }).listen(0, "127.0.0.1");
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
  const response = await fetch(`${baseUrl}${pathname}`);
  return { response, body: await response.json() };
}

test("health endpoint reports that the API is responding", async () => {
  const { response, body } = await getJson("/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(body, { status: "ok" });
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

test("session creation rejects missing, malformed, and impossible dates", async () => {
  for (const payload of [{}, { date: "2026/12/17" }, { date: "2026-02-30" }]) {
    const response = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Date must use YYYY-MM-DD format." });
  }
});

test("completed sessions increment overall and per-date totals", async () => {
  for (const expected of [
    { totalSessions: 1, todaySessions: 1 },
    { totalSessions: 2, todaySessions: 2 }
  ]) {
    const response = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: "2026-12-17" })
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), expected);
  }

  const otherDate = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2026-12-16" })
  });
  assert.equal(otherDate.status, 201);
  assert.deepEqual(await otherDate.json(), { totalSessions: 3, todaySessions: 1 });

  const { body } = await getJson("/api/stats?date=2026-12-17");
  assert.deepEqual(body, { totalSessions: 3, todaySessions: 2 });
});

test("statistics return the documented error when stored JSON is invalid", async () => {
  fs.writeFileSync(dataFile, "not valid JSON");
  const { response, body } = await getJson("/api/stats?date=2026-12-17");
  assert.equal(response.status, 500);
  assert.deepEqual(body, { error: "Could not read session totals." });
});

test("session creation returns the documented error when stored JSON is invalid", async () => {
  fs.writeFileSync(dataFile, "not valid JSON");
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date: "2026-12-17" })
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Could not save the completed session." });
});

test("unknown API routes return a JSON 404", async () => {
  const { response, body } = await getJson("/api/missing");
  assert.equal(response.status, 404);
  assert.deepEqual(body, { error: "API route not found." });
});

test("PostgreSQL statistics mode preserves GET /api/stats shape and retires legacy writes", async () => {
  const statistics = {
    getStatistics: async ({ from, to } = {}) => ({
      totalSessions: 12,
      todaySessions: from === "2026-12-18" && to === "2026-12-18" ? 4 : undefined,
      actualStudyTimeMilliseconds: 3600000,
      actualStudyTimeSource: "completed_postgresql_sessions_only",
      historicalBaseline: { totalSessions: 8, discrepancy: 1 }
    }),
    getHistory: async ({ limit, cursor }) => cursor
      ? { error: "cursor is malformed." }
      : { items: [], nextCursor: limit ? null : null }
  };
  const postgresServer = createApp({ statisticsSource: "postgres", statistics }).listen(0, "127.0.0.1");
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

    const detailedStats = await fetch(`${postgresBase}/api/study-sessions/statistics?from=2026-12-18&to=2026-12-18`);
    assert.equal(detailedStats.status, 200);
    assert.equal((await detailedStats.json()).todaySessions, 4);
    const history = await fetch(`${postgresBase}/api/study-sessions/history?limit=5`);
    assert.equal(history.status, 200);
    assert.deepEqual(await history.json(), { items: [], nextCursor: null });

    const retired = await fetch(`${postgresBase}/api/sessions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date: "2026-12-18" })
    });
    assert.equal(retired.status, 410);
    assert.equal((await retired.json()).code, "ENDPOINT_RETIRED");

    const invalid = await fetch(`${postgresBase}/api/study-sessions/history?from=2026-02-30&to=2026-03-01`);
    assert.equal(invalid.status, 400);
    for (const query of ["limit=0", "limit=101", "from=2026-12-18", "from=2026-02-30&to=2026-03-01"]) {
      const invalidHistory = await fetch(`${postgresBase}/api/study-sessions/history?${query}`);
      assert.equal(invalidHistory.status, 400, query);
      assert.equal((await invalidHistory.json()).code, "VALIDATION_ERROR", query);
    }
    const invalidCursor = await fetch(`${postgresBase}/api/study-sessions/history?cursor=modified`);
    assert.equal(invalidCursor.status, 400);
    assert.equal((await invalidCursor.json()).code, "VALIDATION_ERROR");
  } finally {
    await new Promise((resolve, reject) => postgresServer.close(error => error ? reject(error) : resolve()));
  }
});
