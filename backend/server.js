"use strict";

const express = require("express");
const helmet = require("helmet");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { disconnectPrismaClient, getPrismaClient } = require("./db/prisma-client");
const { createAuthService } = require("./auth/service");
const { createAuthRouter } = require("./auth/routes");
const { assertAuthConfiguration, createOriginGuard, createAuthenticationMiddleware } = require("./auth/middleware");
const { createStudySessionService } = require("./study-sessions/service");
const { createStudySessionRouter } = require("./study-sessions/routes");
const { createStatisticsService } = require("./statistics/service");
const { createSubjectService } = require("./subjects/service");
const { createSubjectRouter } = require("./subjects/routes");
const { createTaskService } = require("./tasks/service");
const { createTaskRouter } = require("./tasks/routes");

const port = Number(process.env.PORT) || 3000;
const frontendDirectory = path.join(__dirname, "..", "frontend", "dist");
const defaultDataFile = path.join(__dirname, "data", "sessions.json");

function assertStartupEnvironment(nodeEnv = process.env.NODE_ENV, lifecycleEvent = process.env.npm_lifecycle_event) {
  if (nodeEnv !== undefined && !["development", "test", "production"].includes(nodeEnv)) {
    throw new Error("NODE_ENV must be development, test, or production.");
  }
  if (lifecycleEvent === "start" && nodeEnv !== "production") {
    throw new Error("The npm start command requires NODE_ENV=production.");
  }
  if (lifecycleEvent !== "dev" && nodeEnv !== "production" && nodeEnv !== "development") {
    throw new Error("Set NODE_ENV=production for deployment or NODE_ENV=development for direct local startup.");
  }
}

function createApp(options = {}) {
  const app = express();
  const dataFile = options.dataFile || process.env.GROW_KIND_DATA_FILE || defaultDataFile;
  let studySessionService = options.studySessions || null;
  let statisticsService = options.statistics || null;
  let subjectService = options.subjects || null;
  let taskService = options.tasks || null;
  let authService = options.auth || null;
  const statisticsSource = options.statisticsSource || process.env.GROW_KIND_STATISTICS_SOURCE || "legacy";
  if (!new Set(["legacy", "postgres"]).has(statisticsSource)) {
    throw new Error("GROW_KIND_STATISTICS_SOURCE must be either legacy or postgres.");
  }

  function getStatisticsService() {
    if (!statisticsService) statisticsService = createStatisticsService(options.prisma || getPrismaClient());
    return statisticsService;
  }

  function getSubjectService() {
    if (!subjectService) subjectService = createSubjectService(options.prisma || getPrismaClient());
    return subjectService;
  }

  function getTaskService() {
    if (!taskService) taskService = createTaskService(options.prisma || getPrismaClient());
    return taskService;
  }

  const isProduction = process.env.NODE_ENV === "production";
  const publicOrigin = options.publicOrigin ?? process.env.GROW_KIND_PUBLIC_ORIGIN
    ?? (isProduction ? null : "http://localhost:5173");
  const developmentCsrfSecret = isProduction ? null : randomBytes(32);
  const csrfSecret = options.csrfSecret ?? process.env.GROW_KIND_CSRF_SECRET ?? developmentCsrfSecret;
  assertAuthConfiguration({ nodeEnv: process.env.NODE_ENV, publicOrigin, csrfSecret });

  function getAuthService() {
    if (!authService) {
      authService = createAuthService(options.prisma || getPrismaClient(), { csrfSecret });
    }
    return authService;
  }

  const secureCookies = options.secureCookies ?? isProduction;
  const authentication = createAuthenticationMiddleware({ getService: getAuthService, secureCookies });
  const originGuard = createOriginGuard(publicOrigin);
  function personalDataBoundary(request, response, next) {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      return authentication.requireAuthentication(request, response, next);
    }
    return authentication.requireAuthentication(request, response, () =>
      originGuard(request, response, () => authentication.requireCsrf(request, response, next)));
  }

  app.disable("x-powered-by");
  app.use(helmet({
    strictTransportSecurity: process.env.NODE_ENV === "production" ? undefined : false
  }));
  app.use(express.json({ limit: "10kb" }));
  app.use((error, request, response, next) => {
    if (error?.type === "entity.parse.failed") {
      return response.status(400).json({ error: "Request body must contain valid JSON.", code: "VALIDATION_ERROR" });
    }
    if (error?.type === "entity.too.large") {
      return response.status(413).json({ error: "Request body is too large.", code: "VALIDATION_ERROR" });
    }
    return next(error);
  });

  app.use("/api/study-sessions", personalDataBoundary, createStudySessionRouter(() => {
    if (!studySessionService) {
      studySessionService = createStudySessionService(options.prisma || getPrismaClient());
    }
    return studySessionService;
  }, getStatisticsService));

  app.use("/api/auth", createAuthRouter({
    getService: getAuthService,
    originGuard,
    secureCookies,
    rateLimiters: options.authRateLimiters
  }));

  app.use("/api/subjects", personalDataBoundary, createSubjectRouter(getSubjectService, getTaskService));
  app.use("/api/tasks", personalDataBoundary, createTaskRouter(getTaskService));

  function prepareDataFile() {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    if (!fs.existsSync(dataFile)) {
      const emptyStats = { totalSessions: 0, dailySessions: {} };
      fs.writeFileSync(dataFile, JSON.stringify(emptyStats, null, 2));
    }
  }

  function readStats() {
    prepareDataFile();
    return JSON.parse(fs.readFileSync(dataFile, "utf8"));
  }

  function writeStats(stats) {
    fs.writeFileSync(dataFile, JSON.stringify(stats, null, 2));
  }

  function isValidDateKey(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }
    const parsedDate = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
  }

  function getTodayFromRequest(request) {
    const date = request.query.date;
    if (date === undefined) {
      return new Date().toISOString().slice(0, 10);
    }
    return isValidDateKey(date) ? date : null;
  }

  function getTotalSessions(stats) {
    return Number.isInteger(stats.totalSessions) && stats.totalSessions >= 0
      ? stats.totalSessions
      : 0;
  }

  function getDailySessions(stats) {
    return stats.dailySessions && typeof stats.dailySessions === "object"
      ? stats.dailySessions
      : {};
  }

  app.get("/api/health", (request, response) => {
    response.json({ status: "ok" });
  });

  app.get("/api/stats", (request, response) => {
    const date = getTodayFromRequest(request);
    if (!date) {
      return response.status(400).json({ error: "Date must use YYYY-MM-DD format." });
    }

    if (statisticsSource === "postgres") {
      return Promise.resolve()
        .then(() => getStatisticsService().getStatistics({ from: date, to: date }))
        .then(stats => response.json({
          totalSessions: stats.totalSessions,
          todaySessions: stats.todaySessions,
          actualStudyTimeMilliseconds: stats.actualStudyTimeMilliseconds,
          actualStudyTimeSource: stats.actualStudyTimeSource,
          historicalBaseline: stats.historicalBaseline
        }))
        .catch(error => {
          console.error("Statistics request failed.", error?.code || error?.name || "unknown error");
          return response.status(503).json({ error: "Statistics storage is unavailable.", code: "STORAGE_UNAVAILABLE" });
        });
    }
    try {
      const storedStats = readStats();
      const dailySessions = getDailySessions(storedStats);
      return response.json({
        totalSessions: getTotalSessions(storedStats),
        todaySessions: Number.isInteger(dailySessions[date]) ? dailySessions[date] : 0
      });
    } catch (error) {
      return response.status(500).json({ error: "Could not read session totals." });
    }
  });

  app.post("/api/sessions", (request, response) => {
    return response.status(410).json({
      error: "This endpoint is retired. PostgreSQL-backed study sessions are the supported completion source.",
      code: "ENDPOINT_RETIRED"
    });
  });

  app.use("/api", (request, response) => {
    response.status(404).json({ error: "API route not found." });
  });

  app.use(express.static(frontendDirectory));

  app.get("/", (request, response) => {
    response.sendFile(path.join(frontendDirectory, "index.html"));
  });

  app.use((request, response) => {
    response.status(404).send("Page not found.");
  });

  return app;
}

if (require.main === module) {
  try {
    assertStartupEnvironment();
    const app = createApp();
    const server = app.listen(port, "0.0.0.0", () => {
      console.log(`Study Timer is running at http://localhost:${port}`);
    });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => {
        server.close(async () => {
          await disconnectPrismaClient().catch(() => {});
          process.exit(0);
        });
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp, assertStartupEnvironment };
