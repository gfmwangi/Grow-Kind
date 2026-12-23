"use strict";

const { AuthError } = require("./service");
const { cookieName, readSessionToken } = require("./cookies");

function normalizeConfiguredOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function createOriginGuard(configuredOrigin) {
  const expectedOrigin = normalizeConfiguredOrigin(configuredOrigin);
  return function originGuard(request, response, next) {
    if (!expectedOrigin) {
      return response.status(503).json({
        error: "Authentication origin validation is not configured.",
        code: "AUTH_CONFIGURATION_ERROR"
      });
    }
    if (request.get("Origin") !== expectedOrigin) {
      return response.status(403).json({ error: "Request origin is not allowed.", code: "ORIGIN_REJECTED" });
    }
    return next();
  };
}

function assertAuthConfiguration({ nodeEnv, publicOrigin, csrfSecret }) {
  if (nodeEnv !== undefined && !["development", "test", "production"].includes(nodeEnv)) {
    throw new Error("NODE_ENV must be development, test, or production.");
  }
  const normalizedOrigin = normalizeConfiguredOrigin(publicOrigin);
  if (normalizedOrigin && new URL(normalizedOrigin).protocol === "https:" && nodeEnv !== "production") {
    throw new Error("An HTTPS public origin requires NODE_ENV=production.");
  }
  if (nodeEnv === "production"
    && (!normalizedOrigin
      || new URL(normalizedOrigin).protocol !== "https:"
      || typeof csrfSecret !== "string"
      || Buffer.byteLength(csrfSecret, "utf8") < 32)) {
    throw new Error("Production authentication requires an HTTPS public origin and a CSRF secret of at least 32 bytes.");
  }
}

function createAuthenticationMiddleware({ getService, secureCookies = false }) {
  const name = cookieName(secureCookies);

  async function loadSession(request, { touch = true } = {}) {
    if (request.authSessionLoaded) return request.authSession;
    request.authSessionLoaded = true;
    request.authToken = readSessionToken(request.headers.cookie, name);
    request.authSession = request.authToken
      ? await getService().getSession(request.authToken, { touch })
      : null;
    return request.authSession;
  }

  function requireAuthentication(request, response, next) {
    Promise.resolve().then(() => loadSession(request)).then(session => {
      if (!session) {
        return response.status(401).json({ error: "Authentication is required.", code: "AUTHENTICATION_REQUIRED" });
      }
      request.user = session.user;
      request.authSession = session;
      return next();
    }).catch(error => authErrorResponse(error, response));
  }

  function requireCsrf(request, response, next) {
    Promise.resolve().then(() => loadSession(request, { touch: false })).then(session => {
      if (!session) {
        return response.status(401).json({ error: "Authentication is required.", code: "AUTHENTICATION_REQUIRED" });
      }
      if (!getService().verifyCsrf(session.sessionId, request.get("X-CSRF-Token"))) {
        return response.status(403).json({ error: "A valid CSRF token is required.", code: "CSRF_REJECTED" });
      }
      request.user = session.user;
      request.authSession = session;
      return next();
    }).catch(error => authErrorResponse(error, response));
  }

  return { loadSession, requireAuthentication, requireCsrf };
}

function authErrorResponse(error, response) {
  if (error instanceof AuthError) {
    return response.status(error.status).json({ error: error.message, code: error.code });
  }
  console.error("Authentication request failed.", error?.code || error?.name || "unknown error");
  return response.status(503).json({ error: "Authentication storage is unavailable.", code: "STORAGE_UNAVAILABLE" });
}

module.exports = {
  createOriginGuard,
  createAuthenticationMiddleware,
  authErrorResponse,
  normalizeConfiguredOrigin,
  assertAuthConfiguration
};
