"use strict";

const DEFAULT_TOKEN = "A".repeat(43);
const DEFAULT_CSRF = "test-csrf-token-a";
const TEST_ORIGIN = "http://localhost:5173";

function createTestAuthService(sessions = [{
  token: DEFAULT_TOKEN,
  csrfToken: DEFAULT_CSRF,
  sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  user: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "learner@example.test" }
}, {
  token: "B".repeat(43),
  csrfToken: "test-csrf-token-b",
  sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  user: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", email: "other@example.test" }
}]) {
  const byToken = new Map(sessions.map(session => [session.token, session]));
  const byId = new Map(sessions.map(session => [session.sessionId, session]));
  return {
    getSession: async token => {
      const session = byToken.get(token);
      return session ? {
        sessionId: session.sessionId,
        user: session.user,
        csrfToken: session.csrfToken
      } : null;
    },
    verifyCsrf: (sessionId, token) => byId.get(sessionId)?.csrfToken === token
  };
}

function authHeaders(method = "GET", extra = {}) {
  const headers = { Cookie: `growkind_session=${DEFAULT_TOKEN}` };
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    headers.Origin = TEST_ORIGIN;
    headers["X-CSRF-Token"] = DEFAULT_CSRF;
  }
  return { ...headers, ...extra };
}

module.exports = { DEFAULT_TOKEN, DEFAULT_CSRF, TEST_ORIGIN, createTestAuthService, authHeaders };
