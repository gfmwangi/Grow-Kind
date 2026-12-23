"use strict";

const express = require("express");
const { AuthError } = require("./service");
const { cookieName, readSessionToken, setSessionCookie, clearSessionCookie } = require("./cookies");
const { createAuthenticationMiddleware, authErrorResponse } = require("./middleware");
const { createAuthRateLimiters } = require("./rate-limit");

function createAuthRouter({ getService, originGuard, secureCookies = false, rateLimiters } = {}) {
  const router = express.Router();
  const limits = rateLimiters || createAuthRateLimiters();
  const auth = createAuthenticationMiddleware({ getService, secureCookies });
  const name = cookieName(secureCookies);

  function endpoint(action) {
    return (request, response) => Promise.resolve()
      .then(() => action(request, response))
      .catch(error => authErrorResponse(error, response));
  }

  function validBody(request, allowed) {
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new AuthError(400, "VALIDATION_ERROR", "Request body must be a JSON object.");
    }
    const unknown = Object.keys(body).find(key => !allowed.includes(key));
    if (unknown) throw new AuthError(400, "VALIDATION_ERROR", "Request body contains an unsupported field.");
  }

  function issueSession(response, result, status) {
    setSessionCookie(response, result.token, result.absoluteExpiresAt, secureCookies);
    return response.status(status).json({ user: result.user, csrfToken: result.csrfToken });
  }

  router.post("/register", originGuard, limits.register, endpoint(async (request, response) => {
    getService().assertConfigured();
    validBody(request, ["email", "password"]);
    return issueSession(response, await getService().register(request.body), 201);
  }));

  router.post("/login", originGuard, limits.loginIp, limits.loginEmailIp, endpoint(async (request, response) => {
    getService().assertConfigured();
    validBody(request, ["email", "password"]);
    return issueSession(response, await getService().login(request.body), 200);
  }));

  router.get("/session", endpoint(async (request, response) => {
    const token = readSessionToken(request.headers.cookie, name);
    if (!token) return response.json({ authenticated: false, user: null, csrfToken: null });
    const session = await getService().getSession(token);
    if (!session) {
      clearSessionCookie(response, secureCookies);
      return response.json({ authenticated: false, user: null, csrfToken: null });
    }
    return response.json({ authenticated: true, user: session.user, csrfToken: session.csrfToken });
  }));

  router.post("/logout", originGuard, endpoint(async (request, response) => {
    const service = getService();
    service.assertConfigured();
    const token = readSessionToken(request.headers.cookie, name);
    if (token) {
      const session = await auth.loadSession(request, { touch: false });
      if (session && !service.verifyCsrf(session.sessionId, request.get("X-CSRF-Token"))) {
        throw new AuthError(403, "CSRF_REJECTED", "A valid CSRF token is required.");
      }
      await service.logout(token);
    }
    clearSessionCookie(response, secureCookies);
    return response.status(204).end();
  }));

  return router;
}

module.exports = { createAuthRouter };
