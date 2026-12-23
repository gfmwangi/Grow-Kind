"use strict";

const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const argon2 = require("argon2");
const { createApp } = require("../server");
const { createAuthService, validatePassword } = require("../auth/service");
const { assertAuthConfiguration, createOriginGuard } = require("../auth/middleware");
const { cookieName, readSessionToken } = require("../auth/cookies");
const { assertStartupEnvironment } = require("../server");

const ORIGIN = "http://localhost:5173";
const CSRF_SECRET = "test-only-csrf-secret-with-at-least-32-bytes";

function dbError(code) {
  const error = new Error("test database error");
  error.code = code;
  return error;
}

function clone(value) {
  return structuredClone(value);
}

function createMemoryAuthPrisma() {
  const users = new Map();
  const sessions = new Map();
  let failUserRead = false;
  let failSessionCreate = false;
  let revokeBeforeNextTouch = false;

  const client = {
    user: {
      findUnique: async ({ where }) => {
        if (failUserRead) {
          failUserRead = false;
          throw dbError("P1001");
        }
        const user = where.id
          ? [...users.values()].find(row => row.id === where.id)
          : [...users.values()].find(row => row.email === where.email);
        return user ? clone(user) : null;
      },
      create: async ({ data }) => {
        if ([...users.values()].some(row => row.email === data.email)) throw dbError("P2002");
        const user = {
          id: randomUUID(), email: data.email, passwordHash: data.passwordHash,
          emailVerifiedAt: null, disabledAt: null,
          createdAt: clone(data.createdAt), updatedAt: clone(data.updatedAt)
        };
        users.set(user.id, user);
        return clone(user);
      }
    },
    authSession: {
      findUnique: async ({ where, include }) => {
        const session = [...sessions.values()].find(row => row.tokenHash === where.tokenHash);
        if (!session) return null;
        const result = clone(session);
        if (include?.user) result.user = clone(users.get(session.userId) || null);
        return result;
      },
      create: async ({ data }) => {
        if (failSessionCreate) {
          failSessionCreate = false;
          throw dbError("P1001");
        }
        if ([...sessions.values()].some(row => row.tokenHash === data.tokenHash)) throw dbError("P2002");
        sessions.set(data.id, clone(data));
        return clone(data);
      },
      updateMany: async ({ where, data }) => {
        const row = [...sessions.values()].find(item => item.id === where.id
          || (where.tokenHash && item.tokenHash === where.tokenHash));
        if (row && where.id && revokeBeforeNextTouch) {
          revokeBeforeNextTouch = false;
          row.revokedAt = new Date("2026-12-20T12:00:00.000Z");
        }
        if (!row || (Object.hasOwn(where, "revokedAt") && row.revokedAt !== where.revokedAt)) return { count: 0 };
        if (where.idleExpiresAt?.gt && !(row.idleExpiresAt > where.idleExpiresAt.gt)) return { count: 0 };
        if (where.absoluteExpiresAt?.gt && !(row.absoluteExpiresAt > where.absoluteExpiresAt.gt)) return { count: 0 };
        Object.assign(row, clone(data));
        return { count: 1 };
      }
    },
    $transaction: async callback => {
      const usersBefore = clone([...users.entries()]);
      const sessionsBefore = clone([...sessions.entries()]);
      try {
        return await callback(client);
      } catch (error) {
        users.clear();
        sessions.clear();
        for (const [id, user] of usersBefore) users.set(id, user);
        for (const [id, session] of sessionsBefore) sessions.set(id, session);
        throw error;
      }
    },
    failNextUserRead: () => { failUserRead = true; },
    failNextSessionCreate: () => { failSessionCreate = true; },
    revokeBeforeNextTouch: () => { revokeBeforeNextTouch = true; },
    disableUser: id => { const user = users.get(id); user.disabledAt = new Date("2026-12-20T12:00:00.000Z"); },
    snapshot: () => ({ users: clone([...users.values()]), sessions: clone([...sessions.values()]) })
  };
  return client;
}

function fakePasswordHasher() {
  return {
    argon2id: 2,
    hash: async (password, options) => `argon2id-test:${options.type}:${password}`,
    verify: async (hash, password) => hash === `argon2id-test:2:${password}`
  };
}

async function withApi(run, options = {}) {
  const prisma = options.prisma || createMemoryAuthPrisma();
  const auth = options.auth || createAuthService(prisma, {
    csrfSecret: options.csrfSecret || CSRF_SECRET,
    passwordHasher: options.passwordHasher || fakePasswordHasher(),
    now: options.now
  });
  const app = createApp({
    auth,
    dataFile: "unused-auth-test-stats.json",
    publicOrigin: Object.hasOwn(options, "publicOrigin") ? options.publicOrigin : ORIGIN,
    secureCookies: options.secureCookies || false
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(method, path, body, extra = {}) {
    const headers = { Origin: extra.origin ?? ORIGIN, ...(extra.headers || {}) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (extra.cookie) headers.Cookie = extra.cookie;
    if (extra.csrf) headers["X-CSRF-Token"] = extra.csrf;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = response.status === 204 ? null : await response.json();
    return { response, payload };
  }
  try {
    await run({ prisma, auth, request });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function cookieFrom(response) {
  return response.headers.get("set-cookie")?.split(";", 1)[0] || null;
}

test("registration validates email, password length, and unknown fields", async () => {
  await withApi(async ({ request }) => {
    for (const body of [
      { email: "not-an-email", password: "a-long-enough-password" },
      { email: "learner@example.com", password: "short" },
      { email: "learner@example.com", password: "a".repeat(1025) },
      { email: "learner@example.com", password: "a-long-enough-password", userId: randomUUID() }
    ]) {
      const { response, payload } = await request("POST", "/api/auth/register", body);
      assert.equal(response.status, 400);
      assert.equal(payload.code, "VALIDATION_ERROR");
    }
  });
});

test("registration accepts the approved password boundaries", async () => {
  await withApi(async ({ request }) => {
    for (const [index, password] of ["123456789012", "a".repeat(1024)].entries()) {
      const result = await request("POST", "/api/auth/register", {
        email: `boundary${index}@example.com`, password
      });
      assert.equal(result.response.status, 201);
    }
  });
});

test("password validation enforces UTF-8 bytes for multibyte strings", () => {
  assert.equal(validatePassword("é".repeat(512)), true);
  assert.equal(validatePassword("é".repeat(512) + "a"), false);
});

test("registration automatically signs in and stores only a token hash", async () => {
  await withApi(async ({ prisma, request }) => {
    const { response, payload } = await request("POST", "/api/auth/register", {
      email: "  learner@example.com ", password: "a sufficiently long password"
    });
    assert.equal(response.status, 201);
    assert.equal(payload.user.email, "learner@example.com");
    assert.equal(typeof payload.csrfToken, "string");
    assert.equal("passwordHash" in payload, false);
    assert.equal("token" in payload, false);
    assert.match(response.headers.get("set-cookie"), /^growkind_session=[A-Za-z0-9_-]{43}; Path=\//);
    assert.match(response.headers.get("set-cookie"), /HttpOnly/);
    assert.match(response.headers.get("set-cookie"), /SameSite=Lax/);
    const token = cookieFrom(response).split("=")[1];
    const stored = prisma.snapshot();
    assert.equal(stored.users.length, 1);
    assert.equal(stored.sessions.length, 1);
    assert.notEqual(stored.sessions[0].tokenHash, token);
    assert.match(stored.sessions[0].tokenHash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(payload).includes(stored.users[0].passwordHash), false);
  });
});

test("duplicate registration returns a generic conflict and rolls back its transaction", async () => {
  await withApi(async ({ prisma, request }) => {
    const body = { email: "learner@example.com", password: "a sufficiently long password" };
    assert.equal((await request("POST", "/api/auth/register", body)).response.status, 201);
    const duplicate = await request("POST", "/api/auth/register", body);
    assert.equal(duplicate.response.status, 409);
    assert.equal(duplicate.payload.code, "REGISTRATION_UNAVAILABLE");
    assert.equal(duplicate.payload.error.includes("learner@example.com"), false);
    assert.equal(prisma.snapshot().users.length, 1);
  });
});

test("registration does not leave a user behind if session creation fails", async () => {
  await withApi(async ({ prisma, request }) => {
    prisma.failNextSessionCreate();
    const { response } = await request("POST", "/api/auth/register", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    assert.equal(response.status, 503);
    assert.equal(prisma.snapshot().users.length, 0);
    assert.equal(prisma.snapshot().sessions.length, 0);
  });
});

test("Argon2 package creates and verifies an Argon2id password hash", async () => {
  const hash = await argon2.hash("correct horse battery staple", { type: argon2.argon2id });
  assert.match(hash, /^\$argon2id\$/);
  assert.equal(await argon2.verify(hash, "correct horse battery staple"), true);
  assert.equal(await argon2.verify(hash, "incorrect password"), false);
});

test("login succeeds and unknown, incorrect, and disabled credentials share one response", async () => {
  await withApi(async ({ prisma, request }) => {
    const password = "a sufficiently long password";
    await request("POST", "/api/auth/register", { email: "learner@example.com", password });
    const registered = prisma.snapshot().users[0];
    const success = await request("POST", "/api/auth/login", { email: " LEARNER@example.com ", password });
    assert.equal(success.response.status, 200);
    assert.ok(cookieFrom(success.response));

    const wrong = await request("POST", "/api/auth/login", { email: "learner@example.com", password: "wrong password" });
    const unknown = await request("POST", "/api/auth/login", { email: "nobody@example.com", password });
    assert.equal(wrong.response.status, 401);
    assert.equal(unknown.response.status, 401);
    assert.deepEqual(wrong.payload, unknown.payload);
    assert.equal(wrong.payload.code, "INVALID_CREDENTIALS");

    prisma.disableUser(registered.id);
    const disabled = await request("POST", "/api/auth/login", { email: "learner@example.com", password });
    assert.equal(disabled.response.status, 401);
    assert.deepEqual(disabled.payload, unknown.payload);
  });
});

test("session lookup renews idle expiry but never extends absolute expiry", async () => {
  let current = new Date("2026-12-20T00:00:00.000Z");
  await withApi(async ({ prisma, request }) => {
    const { response } = await request("POST", "/api/auth/register", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    const cookie = cookieFrom(response);
    const original = prisma.snapshot().sessions[0];
    assert.equal(original.idleExpiresAt.toISOString(), "2026-12-27T00:00:00.000Z");
    assert.equal(original.absoluteExpiresAt.toISOString(), "2027-01-19T00:00:00.000Z");

    for (const day of [6, 12, 18, 24, 29]) {
      current = new Date(Date.UTC(2026, 11, 20 + day));
      const active = await request("GET", "/api/auth/session", undefined, { cookie });
      assert.equal(active.payload.authenticated, true);
    }
    const last = prisma.snapshot().sessions[0];
    assert.equal(last.absoluteExpiresAt.toISOString(), original.absoluteExpiresAt.toISOString());
    assert.equal(last.idleExpiresAt.toISOString(), original.absoluteExpiresAt.toISOString());
    current = new Date(original.absoluteExpiresAt.getTime() + 1);
    const expired = await request("GET", "/api/auth/session", undefined, { cookie });
    assert.equal(expired.payload.authenticated, false);
    assert.match(expired.response.headers.get("set-cookie"), /Max-Age=0/);
  }, { now: () => current });
});

test("idle expiry rejects an existing session before its absolute expiry", async () => {
  let current = new Date("2026-12-20T00:00:00.000Z");
  await withApi(async ({ request }) => {
    const created = await request("POST", "/api/auth/register", {
      email: "idle@example.com", password: "a sufficiently long password"
    });
    current = new Date("2026-12-27T00:00:00.001Z");
    const expired = await request("GET", "/api/auth/session", undefined, { cookie: cookieFrom(created.response) });
    assert.equal(expired.payload.authenticated, false);
    assert.match(expired.response.headers.get("set-cookie"), /Max-Age=0/);
  }, { now: () => current });
});

test("a concurrently revoked session cannot be accepted by an activity update", async () => {
  await withApi(async ({ prisma, request }) => {
    const created = await request("POST", "/api/auth/register", {
      email: "race@example.com", password: "a sufficiently long password"
    });
    prisma.revokeBeforeNextTouch();
    const current = await request("GET", "/api/auth/session", undefined, { cookie: cookieFrom(created.response) });
    assert.equal(current.payload.authenticated, false);
    assert.ok(prisma.snapshot().sessions[0].revokedAt instanceof Date);
  });
});

test("disabled accounts cannot use sessions created before disablement", async () => {
  await withApi(async ({ prisma, request }) => {
    const created = await request("POST", "/api/auth/register", {
      email: "disabled-session@example.com", password: "a sufficiently long password"
    });
    prisma.disableUser(prisma.snapshot().users[0].id);
    const current = await request("GET", "/api/auth/session", undefined, { cookie: cookieFrom(created.response) });
    assert.equal(current.payload.authenticated, false);
    assert.match(current.response.headers.get("set-cookie"), /Max-Age=0/);
  });
});

test("logout requires a valid session-bound CSRF token and revokes the session", async () => {
  await withApi(async ({ prisma, request }) => {
    const registered = await request("POST", "/api/auth/register", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    const cookie = cookieFrom(registered.response);
    const rejected = await request("POST", "/api/auth/logout", {}, { cookie, csrf: "invalid" });
    assert.equal(rejected.response.status, 403);
    assert.equal(prisma.snapshot().sessions[0].revokedAt, null);

    const accepted = await request("POST", "/api/auth/logout", {}, {
      cookie, csrf: registered.payload.csrfToken
    });
    assert.equal(accepted.response.status, 204);
    assert.match(accepted.response.headers.get("set-cookie"), /Max-Age=0/);
    assert.ok(prisma.snapshot().sessions[0].revokedAt instanceof Date);
    const current = await request("GET", "/api/auth/session", undefined, { cookie });
    assert.equal(current.payload.authenticated, false);
  });
});

test("production cookies are Secure, host-only, HttpOnly, and cleared with matching attributes", async () => {
  await withApi(async ({ request }) => {
    const created = await request("POST", "/api/auth/register", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    assert.match(created.response.headers.get("set-cookie"), /^__Host-growkind_session=/);
    assert.match(created.response.headers.get("set-cookie"), /; Secure/);
    assert.match(created.response.headers.get("set-cookie"), /; HttpOnly/);
    assert.doesNotMatch(created.response.headers.get("set-cookie"), /Domain=/i);
    const cleared = await request("POST", "/api/auth/logout", {}, {
      cookie: cookieFrom(created.response), csrf: created.payload.csrfToken
    });
    const clearCookie = cleared.response.headers.get("set-cookie");
    assert.match(clearCookie, /^__Host-growkind_session=;/);
    assert.match(clearCookie, /; Path=\//);
    assert.match(clearCookie, /; Max-Age=0/);
    assert.match(clearCookie, /; Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    assert.match(clearCookie, /; HttpOnly/);
    assert.match(clearCookie, /; SameSite=Lax/);
    assert.match(clearCookie, /; Secure/);
    assert.doesNotMatch(clearCookie, /Domain=/i);
  }, { secureCookies: true });
  assert.equal(cookieName(true), "__Host-growkind_session");
  assert.equal(readSessionToken("growkind_session=abc; __Host-growkind_session=bad", "__Host-growkind_session"), null);
});

test("CSRF tokens are isolated between sessions and missing, malformed, or wrong tokens fail closed", async () => {
  await withApi(async ({ request }) => {
    const first = await request("POST", "/api/auth/register", {
      email: "csrf-one@example.com", password: "a sufficiently long password"
    });
    const second = await request("POST", "/api/auth/register", {
      email: "csrf-two@example.com", password: "a sufficiently long password"
    });
    const cookie = cookieFrom(first.response);

    for (const csrf of [undefined, "not-a-token", second.payload.csrfToken]) {
      const rejected = await request("POST", "/api/auth/logout", {}, {
        cookie, ...(csrf === undefined ? {} : { csrf })
      });
      assert.equal(rejected.response.status, 403);
      assert.equal(rejected.payload.code, "CSRF_REJECTED");
    }
    const accepted = await request("POST", "/api/auth/logout", {}, {
      cookie, csrf: first.payload.csrfToken
    });
    assert.equal(accepted.response.status, 204);
  });
});

test("strict Origin validation rejects cross-origin and unconfigured authentication operations", async () => {
  await withApi(async ({ prisma, request }) => {
    const rejected = await request("POST", "/api/auth/register", {
      email: "learner@example.com", password: "a sufficiently long password"
    }, { origin: "https://attacker.example" });
    assert.equal(rejected.response.status, 403);
    assert.equal(prisma.snapshot().users.length, 0);
  });
  await withApi(async ({ request }) => {
    const rejected = await request("POST", "/api/auth/login", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    assert.equal(rejected.response.status, 503);
    assert.equal(rejected.payload.code, "AUTH_CONFIGURATION_ERROR");
  }, { publicOrigin: "" });
  assert.equal(typeof createOriginGuard(null), "function");
});

test("missing and malformed Origin headers are rejected", async () => {
  await withApi(async ({ prisma, request }) => {
    for (const [index, origin] of ["", "null", "not an origin"].entries()) {
      const rejected = await request("POST", "/api/auth/register", {
        email: `origin-${index}@example.com`, password: "a sufficiently long password"
      }, { origin });
      assert.equal(rejected.response.status, 403);
      assert.equal(rejected.payload.code, "ORIGIN_REJECTED");
    }
    assert.equal(prisma.snapshot().users.length, 0);
  });
});

test("production authentication configuration requires NODE_ENV and valid secrets", () => {
  const secret = randomBytes(32).toString("base64url");
  assert.throws(() => assertAuthConfiguration({
    nodeEnv: "production", publicOrigin: "https://example.invalid", csrfSecret: "short"
  }), /Production authentication requires/);
  assert.throws(() => assertAuthConfiguration({
    nodeEnv: "production", publicOrigin: "https://example.invalid/path", csrfSecret: secret
  }), /Production authentication requires/);
  assert.throws(() => assertAuthConfiguration({
    nodeEnv: "production", publicOrigin: "http://example.invalid", csrfSecret: secret
  }), /HTTPS public origin/);
  assert.throws(() => assertAuthConfiguration({
    nodeEnv: "prod", publicOrigin: "https://example.invalid", csrfSecret: secret
  }), /NODE_ENV must be/);
  assert.throws(() => assertAuthConfiguration({
    nodeEnv: "development", publicOrigin: "https://example.invalid", csrfSecret: secret
  }), /HTTPS public origin requires NODE_ENV=production/);
  assert.doesNotThrow(() => assertAuthConfiguration({
    nodeEnv: "production", publicOrigin: "https://example.invalid", csrfSecret: secret
  }));
  assert.throws(() => assertStartupEnvironment(undefined, "start"), /NODE_ENV=production/);
  assert.throws(() => assertStartupEnvironment("prod", "start"), /NODE_ENV must be/);
  assert.doesNotThrow(() => assertStartupEnvironment("production", "start"));
  assert.doesNotThrow(() => assertStartupEnvironment(undefined, "dev"));
});

test("missing CSRF secret fails closed before creating an account", async () => {
  const prisma = createMemoryAuthPrisma();
  const service = createAuthService(prisma, { passwordHasher: fakePasswordHasher() });
  await assert.rejects(service.register({ email: "learner@example.com", password: "a sufficiently long password" }),
    error => error.status === 503 && error.code === "AUTH_CONFIGURATION_ERROR");
  assert.equal(prisma.snapshot().users.length, 0);
});

test("registration and login rate limits return 429 with Retry-After", async () => {
  await withApi(async ({ request }) => {
    for (let index = 0; index < 5; index += 1) {
      const response = await request("POST", "/api/auth/register", {
        email: `learner${index}@example.com`, password: "a sufficiently long password"
      });
      assert.equal(response.response.status, 201);
    }
    const blocked = await request("POST", "/api/auth/register", {
      email: "learner6@example.com", password: "a sufficiently long password"
    });
    assert.equal(blocked.response.status, 429);
    assert.equal(blocked.payload.code, "RATE_LIMITED");
    assert.ok(Number(blocked.response.headers.get("retry-after")) > 0);
  });

  await withApi(async ({ request }) => {
    for (let index = 0; index < 5; index += 1) {
      const response = await request("POST", "/api/auth/login", {
        email: "unknown@example.com", password: "a sufficiently long password"
      });
      assert.equal(response.response.status, 401);
    }
    const blocked = await request("POST", "/api/auth/login", {
      email: "unknown@example.com", password: "a sufficiently long password"
    });
    assert.equal(blocked.response.status, 429);
    assert.ok(Number(blocked.response.headers.get("retry-after")) > 0);
  });
});

test("the 10-per-IP login limit applies independently of the email/IP limit", async () => {
  await withApi(async ({ request }) => {
    for (let index = 0; index < 10; index += 1) {
      const result = await request("POST", "/api/auth/login", {
        email: `different-${index}@example.com`, password: "a sufficiently long password"
      });
      assert.equal(result.response.status, 401);
    }
    const blocked = await request("POST", "/api/auth/login", {
      email: "another@example.com", password: "a sufficiently long password"
    });
    assert.equal(blocked.response.status, 429);
    assert.equal(blocked.payload.code, "RATE_LIMITED");
    assert.ok(Number(blocked.response.headers.get("retry-after")) > 0);
  });
});

test("forwarded IP headers cannot bypass limits when Express proxy trust is disabled", async () => {
  await withApi(async ({ request }) => {
    for (let index = 0; index < 5; index += 1) {
      const result = await request("POST", "/api/auth/register", {
        email: `forwarded-${index}@example.com`, password: "a sufficiently long password"
      }, { headers: { "X-Forwarded-For": `198.51.100.${index + 1}` } });
      assert.equal(result.response.status, 201);
    }
    const blocked = await request("POST", "/api/auth/register", {
      email: "forwarded-six@example.com", password: "a sufficiently long password"
    }, { headers: { "X-Forwarded-For": "203.0.113.200" } });
    assert.equal(blocked.response.status, 429);
  });
});

test("database errors return generic storage failures without leaking details", async () => {
  await withApi(async ({ prisma, request }) => {
    prisma.failNextUserRead();
    const result = await request("POST", "/api/auth/login", {
      email: "learner@example.com", password: "a sufficiently long password"
    });
    assert.equal(result.response.status, 503);
    assert.equal(result.payload.code, "STORAGE_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(result.payload), /test database error|P1001/);
  });
});
