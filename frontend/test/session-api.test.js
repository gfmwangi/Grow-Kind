"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { postCompletedSession } = require("../session-api");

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
