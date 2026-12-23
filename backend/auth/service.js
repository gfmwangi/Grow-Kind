"use strict";

const argon2 = require("argon2");
const {
  createHash, createHmac, randomBytes, randomUUID, timingSafeEqual
} = require("node:crypto");

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_TTL_MS = 7 * DAY_MS;
const ABSOLUTE_TTL_MS = 30 * DAY_MS;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new AuthError(status, code, message);
}

function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) return null;
  return email;
}

function validatePassword(value) {
  if (typeof value !== "string") return false;
  return Array.from(value).length >= 12 && Buffer.byteLength(value, "utf8") <= 1024;
}

function tokenHash(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function safeTokenEqual(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string") return false;
  const left = Buffer.from(supplied, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function userDto(user) {
  return { id: user.id, email: user.email, createdAt: user.createdAt.toISOString() };
}

function createAuthService(prisma, options = {}) {
  const passwordHasher = options.passwordHasher || argon2;
  const now = options.now || (() => new Date());
  const csrfSecret = options.csrfSecret || null;
  const makeToken = options.tokenGenerator || (() => randomBytes(32).toString("base64url"));
  const dummyHashPromise = passwordHasher.hash(
    randomBytes(32).toString("base64url"),
    { type: passwordHasher.argon2id }
  );

  function assertConfigured() {
    if (!csrfSecret || Buffer.byteLength(csrfSecret) < 32) {
      fail(503, "AUTH_CONFIGURATION_ERROR", "Authentication is not configured correctly.");
    }
  }

  function csrfFor(sessionId) {
    assertConfigured();
    return createHmac("sha256", csrfSecret)
      .update(`grow-kind-csrf-v1:${sessionId}`, "utf8")
      .digest("base64url");
  }

  function verifyCsrf(sessionId, supplied) {
    return safeTokenEqual(supplied, csrfFor(sessionId));
  }

  function createSessionFields(userId, timestamp) {
    const token = makeToken();
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw new Error("Session token generator returned an invalid token.");
    }
    const absoluteExpiresAt = new Date(timestamp.getTime() + ABSOLUTE_TTL_MS);
    return {
      token,
      data: {
        id: randomUUID(),
        tokenHash: tokenHash(token),
        userId,
        createdAt: timestamp,
        lastSeenAt: timestamp,
        idleExpiresAt: new Date(Math.min(timestamp.getTime() + IDLE_TTL_MS, absoluteExpiresAt.getTime())),
        absoluteExpiresAt,
        revokedAt: null
      }
    };
  }

  async function register(input) {
    assertConfigured();
    const email = normalizeEmail(input?.email);
    if (!email || !validatePassword(input?.password)) {
      fail(400, "VALIDATION_ERROR", "A valid email and password of 12 to 1024 UTF-8 bytes are required.");
    }
    const passwordHash = await passwordHasher.hash(input.password, { type: passwordHasher.argon2id });
    try {
      return await prisma.$transaction(async tx => {
        const timestamp = now();
        const user = await tx.user.create({ data: { email, passwordHash, createdAt: timestamp, updatedAt: timestamp } });
        const session = createSessionFields(user.id, timestamp);
        await tx.authSession.create({ data: session.data });
        return {
          user: userDto(user),
          token: session.token,
          absoluteExpiresAt: session.data.absoluteExpiresAt,
          csrfToken: csrfFor(session.data.id)
        };
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if (error?.code === "P2002") {
        fail(409, "REGISTRATION_UNAVAILABLE", "Registration could not be completed with these details.");
      }
      throw error;
    }
  }

  async function login(input) {
    assertConfigured();
    const email = normalizeEmail(input?.email);
    if (!email || typeof input?.password !== "string" || Buffer.byteLength(input.password, "utf8") > 1024) {
      fail(400, "VALIDATION_ERROR", "A valid email and password are required.");
    }
    const user = await prisma.user.findUnique({ where: { email } });
    const candidateHash = user?.passwordHash || await dummyHashPromise;
    const passwordMatches = await passwordHasher.verify(candidateHash, input.password);
    if (!user || !passwordMatches || user.disabledAt) {
      fail(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }
    return prisma.$transaction(async tx => {
      const currentUser = await tx.user.findUnique({ where: { id: user.id } });
      if (!currentUser || currentUser.disabledAt) {
        fail(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
      }
      const timestamp = now();
      const session = createSessionFields(currentUser.id, timestamp);
      await tx.authSession.create({ data: session.data });
      return {
        user: userDto(currentUser),
        token: session.token,
        absoluteExpiresAt: session.data.absoluteExpiresAt,
        csrfToken: csrfFor(session.data.id)
      };
    }, { isolationLevel: "Serializable" });
  }

  async function getSession(token, { touch = true } = {}) {
    assertConfigured();
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const hash = tokenHash(token);
    return prisma.$transaction(async tx => {
      const timestamp = now();
      const session = await tx.authSession.findUnique({
        where: { tokenHash: hash }, include: { user: true }
      });
      if (!session || session.revokedAt || session.user?.disabledAt
        || session.idleExpiresAt <= timestamp || session.absoluteExpiresAt <= timestamp) return null;

      if (touch) {
        const idleExpiresAt = new Date(Math.min(timestamp.getTime() + IDLE_TTL_MS, session.absoluteExpiresAt.getTime()));
        const updated = await tx.authSession.updateMany({
          where: {
            id: session.id,
            revokedAt: null,
            idleExpiresAt: { gt: timestamp },
            absoluteExpiresAt: { gt: timestamp }
          },
          data: { lastSeenAt: timestamp, idleExpiresAt }
        });
        if (updated.count !== 1) return null;
      }

      return {
        user: userDto(session.user),
        sessionId: session.id,
        absoluteExpiresAt: session.absoluteExpiresAt,
        csrfToken: csrfFor(session.id)
      };
    }, { isolationLevel: "Serializable" });
  }

  async function logout(token) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return;
    await prisma.authSession.updateMany({
      where: { tokenHash: tokenHash(token), revokedAt: null },
      data: { revokedAt: now() }
    });
  }

  return { assertConfigured, register, login, getSession, logout, verifyCsrf };
}

module.exports = { AuthError, createAuthService, normalizeEmail, validatePassword, tokenHash };
