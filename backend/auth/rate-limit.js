"use strict";

const { createHash } = require("node:crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

function emailBucket(request) {
  const email = typeof request.body?.email === "string" ? request.body.email.trim().toLowerCase() : "";
  const digest = createHash("sha256").update(email, "utf8").digest("hex");
  return `${ipKeyGenerator(request.ip)}:${digest}`;
}

function tooManyRequests(request, response) {
  const resetTime = request.rateLimit?.resetTime;
  const retryAfter = resetTime instanceof Date
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : 900;
  response.setHeader("Retry-After", String(retryAfter));
  return response.status(429).json({ error: "Too many authentication attempts. Try again later.", code: "RATE_LIMITED" });
}

function makeLimiter({ windowMs, limit, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit,
    ...(keyGenerator ? { keyGenerator } : {}),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: tooManyRequests
  });
}

function createAuthRateLimiters() {
  return {
    register: makeLimiter({ windowMs: 60 * 60 * 1000, limit: 5 }),
    loginIp: makeLimiter({ windowMs: 15 * 60 * 1000, limit: 10 }),
    loginEmailIp: makeLimiter({ windowMs: 15 * 60 * 1000, limit: 5, keyGenerator: emailBucket })
  };
}

module.exports = { createAuthRateLimiters, emailBucket };
