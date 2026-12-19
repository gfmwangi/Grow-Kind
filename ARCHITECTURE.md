# Grow Kind — Architecture

**Document status:** Living architecture document  
**Product:** Grow Kind  
**Repository:** `gfmwangi/Grow-Kind`  
**Primary integration branch:** `develop`  
**Stable branch:** `main`

---

## 1. Purpose

This document describes the architecture of Grow Kind: the application as it exists today and the intended technical direction as the product grows into a larger **Personal Study OS**.

Grow Kind helps learners organise academic responsibilities, build sustainable study habits, and understand their progress. The current implementation includes a React study timer with a persisted session lifecycle, PostgreSQL-backed study sessions, Subjects and Tasks functionality, and study-session history and statistics. The Phase 4 migration is prepared but has not been applied; the database has not been upgraded for those models.

This document is a long-term engineering reference. It distinguishes:

- **Current implementation:** technology and behaviour evidenced by the code currently in the repository.
- **Confirmed direction:** choices the project has explicitly selected for future development.
- **Proposed or to-be-decided direction:** technologies and architectural approaches to evaluate when requirements justify them.

A planned technology or feature must not be described as already implemented.

## 2. Architecture principles

The architecture should follow these principles:

1. **Build incrementally:** evolve the existing application in manageable steps rather than attempting a large rewrite.
2. **Keep responsibilities clear:** separate presentation, application logic, business rules, and data access as the system grows.
3. **Prefer a modular monolith initially:** organise the backend into clear modules without introducing microservices prematurely.
4. **Use technology for a reason:** adopt tools when they solve a demonstrated product or engineering problem.
5. **Protect learner data:** apply privacy, security, access control, and data integrity practices from the beginning.
6. **Design for accessibility:** support different devices, input methods, and accessibility preferences.
7. **Test important behaviour:** build confidence through appropriate unit, integration, and end-to-end tests.
8. **Document decisions:** record significant technical choices, alternatives, and consequences in `DECISIONS.md`.

## 3. Current system overview

### 3.1 Current architecture style

The current application is a React/Vite frontend and a modular Node.js/Express backend. In production, Express serves Vite's static build and both the legacy aggregate API and the individual study-session API from the same server. During development, Vite serves the frontend and proxies `/api` requests to Express. Individual session lifecycle records use PostgreSQL through Prisma 7; the older aggregate statistics API continues to use its JSON file.

```text
Learner's browser
       |
       | HTTP
       v
Node.js process
       |
       +-----------------------------+
       | Express application         |
       |                             |
       |  /api/health                |
       |  /api/stats                 |
       |  /api/sessions              |
       |  /api/study-sessions/*      |
       |                             |
       |  Static frontend delivery   |
       +-----------------------------+
          |                     |
          | API responses       | Static files
          v                     v
   Legacy aggregates        Individual sessions
          |                         |
          v                         v
 backend/data/              PostgreSQL via
 sessions.json               Prisma 7

Browser Local Storage
  - Timer duration settings
  - Sound preference

Browser Web Audio API
  - Timer phase notification sound
```

The diagram represents the implementation described by the current source files. It is not the final target architecture.

### 3.2 Current technology stack

| Area | Current implementation |
|---|---|
| Frontend UI | React components and JSX |
| Styling | CSS |
| Frontend programming | JavaScript |
| Frontend build | Vite |
| Backend runtime | Node.js |
| Backend framework | Express |
| HTTP communication | Fetch API and JSON |
| Production static delivery | Express serves `frontend/dist` |
| Development frontend | Vite dev server with an `/api` proxy |
| Timer scheduling | Browser `setInterval` and timestamp-based countdown |
| Browser preferences | `localStorage` |
| Notification sound | Web Audio API |
| Legacy aggregate totals | JSON file using Node.js `fs` |
| Individual study sessions | PostgreSQL through Prisma 7 and `@prisma/adapter-pg` |
| Session mutations | Prisma transactions, optimistic versions, checkpoint operation receipts |
| File path handling | Node.js `path` |

The frontend uses a system font stack with Inter first in the CSS font-family list. The current styles define a responsive layout, focus-visible states, and reduced-motion handling.

### 3.3 Current project structure

The key project structure is:

```text
Grow-Kind/
|-- backend/
|   |-- data/                         # Runtime JSON aggregate data (ignored)
|   |-- db/
|   |   `-- prisma-client.js
|   |-- resources/
|   |   |-- errors.js
|   |   |-- route-utils.js
|   |   |-- signed-cursor.js
|   |   `-- validation.js
|   |-- statistics/
|   |   |-- service.js                 # PostgreSQL aggregates and history pagination
|   |   `-- legacy-import.js           # Backup, validation, and transactional import
|   |-- scripts/
|   |   `-- import-legacy-statistics.js # Explicit-target import command
|   |-- integration/
|   |   |-- statistics-postgres.js
|   |   `-- study-sessions-postgres.js
|   |-- study-sessions/
|   |   |-- routes.js
|   |   `-- service.js
|   |-- subjects/
|   |   |-- routes.js
|   |   `-- service.js
|   |-- tasks/
|   |   |-- routes.js
|   |   `-- service.js
|   |-- test/
|   |   |-- legacy-statistics-import.test.js
|   |   |-- postgres-test-database.test.js
|   |   |-- server.test.js
|   |   |-- statistics.test.js
|   |   |-- subjects-tasks.test.js
|   |   `-- study-sessions.test.js
|   |-- test-support/
|   |   |-- memory-prisma.js
|   |   `-- postgres-test-database.js
|   `-- server.js
|-- frontend/
|   |-- src/
|   |   |-- components/
|   |   |   |-- SettingsCard.jsx
|   |   |   |-- SessionHistoryCard.jsx
|   |   |   |-- StatsCard.jsx
|   |   |   `-- TimerCard.jsx
|   |   |-- App.jsx
|   |   |-- use-study-session.js
|   |   `-- main.jsx
|   |-- test/
|   |   |-- react-app.test.jsx
|   |   |-- session-api.test.js
|   |   `-- timer-core.test.js
|   |-- index.html
|   |-- session-api.js
|   |-- styles.css
|   `-- timer-core.js
|-- prisma/
|   |-- migrations/
|   |   |-- 20261218120000_legacy_statistics_baseline/
|   |   |   `-- migration.sql
|   |   |-- 20261218130000_phase4_subjects_tasks/
|   |   |   `-- migration.sql
|   |   |-- 20261217161142_init_study_sessions/
|   |   |   `-- migration.sql
|   |   `-- migration_lock.toml
|   `-- schema.prisma
|-- prisma7.config.ts
|-- package.json
|-- .gitignore
|-- package-lock.json
|-- API.md
|-- ARCHITECTURE.md
|-- CHANGELOG.md
|-- vite.config.js
`-- README.md
```


The `backend/data/sessions.json` file is created by the backend when it is first needed. It is generated runtime data and is ignored by Git. The generated Prisma client is also ignored and is created from the checked-in Prisma schema.

`npm run build` generates the Prisma client from `prisma/schema.prisma` before building the Vite frontend. Generated client files are not committed.

## 4. Current frontend architecture

The frontend is a JavaScript React application built by Vite. It retains the existing CSS and keeps timer state transitions and API request helpers in framework-independent modules.

### 4.1 HTML structure

`frontend/index.html` is Vite's HTML entry point and mounts the React application. The UI is divided into:

- A header containing the current product label.
- An introductory section and sound control.
- A timer card with the phase label, countdown, progress ring, and controls.
- A progress section showing all-time and current-day session counts.
- A settings form for study and break durations.
- A footer.

The entry point is `frontend/src/main.jsx`, which mounts `App.jsx`.

### 4.2 JavaScript responsibilities

`frontend/src/App.jsx` coordinates:

- Timer state, including the active phase, remaining seconds, phase length, running state, and end timestamp.
- Starting, pausing, resetting, and completing timer phases.
- Waiting for learner-selected manual transitions between study and break phases.
- Rendering the countdown, phase label, progress ring, and button labels.
- Loading and validating saved timer settings.
- Saving study and break durations in browser Local Storage.
- Saving the sound preference in browser Local Storage.
- Generating a notification sound through the Web Audio API.
- Loading the current unfinished study session and offering explicit recovery choices.
- Starting, pausing, resuming, checkpointing, completing, and abandoning individual study sessions through the PostgreSQL-backed lifecycle API.
- Loading combined counts and PostgreSQL-tracked study time from the new statistics API, plus completed PostgreSQL session history. The migration and baseline import must be in place for these views to load.
- Rendering the all-time and daily session totals.

`TimerCard.jsx`, `StatsCard.jsx`, and `SettingsCard.jsx` render the timer, progress totals, and settings. `use-study-session.js` coordinates lifecycle API requests, recovery, checkpoints, and reconciliation after uncertain mutation outcomes. A 15-second checkpoint schedule records active progress. The countdown uses an end timestamp for smooth display only; server-confirmed active duration and lifecycle status determine whether a study session is complete. `timer-core.js` retains the tested local timer transitions. `session-api.js` contains helpers for the existing REST contracts, including the legacy aggregate endpoint.

### 4.3 Browser storage

The current application stores preferences in `localStorage`:

| Key | Purpose |
|---|---|
| `studyTimerSettings` | Stores study and break durations. |
| `studyTimerSoundEnabled` | Stores whether notification sound is enabled. |

These values are stored in the learner's browser. They are not currently synchronised across browsers or devices.

### 4.4 Styling and responsive behaviour

`frontend/styles.css` contains the application's existing visual system and layout rules, including shared CSS variables, typography, colours, cards, controls, timer visuals, and responsive breakpoints.

The current CSS includes:

- A desktop two-column workspace that changes to a single column on smaller screens.
- Responsive sizing for the timer and its controls.
- Visible keyboard focus styles.
- A reduced-motion media query.
- Different visual treatments for study and break phases.

## 5. Current backend architecture

### 5.1 Backend responsibilities

`backend/server.js` creates the Express application and currently handles:

- JSON request parsing with a 10 KB request-body limit.
- Health-check requests.
- Mounting the legacy aggregate API and the individual study-session lifecycle routes.
- Creating and reading the legacy JSON statistics file.
- Lazily creating the shared Prisma client and disconnecting it during graceful shutdown.
- Serving the production frontend files generated in `frontend/dist` by Vite.
- Returning API-specific and page-level not-found responses and consistent validation errors.

The lifecycle routes and business logic are separated into `backend/study-sessions/routes.js` and `backend/study-sessions/service.js`. `backend/db/prisma-client.js` creates the Prisma 7 client with `@prisma/adapter-pg` and `DATABASE_URL`. The client is created only when a lifecycle request first needs it.

The server uses the `PORT` environment variable when provided and otherwise listens on port `3000`. It binds to `0.0.0.0`.

The Express `x-powered-by` header is disabled.

### 5.2 Current API

| Method | Route | Responsibility |
|---|---|---|
| `GET` | `/api/health` | Returns `{ "status": "ok" }` when the server responds. |
| `GET` | `/api/stats?date=YYYY-MM-DD` | Returns the all-time count and count for the requested date. |
| `POST` | `/api/sessions` | Increments the all-time and date-specific session counts. |
| `GET` | `/api/study-sessions/statistics` | Combines the preserved baseline with completed PostgreSQL records and reports PostgreSQL-only duration. |
| `GET` | `/api/study-sessions/history` | Lists completed PostgreSQL sessions with stable cursor pagination. |
| `POST` | `/api/study-sessions` | Starts an individual session, idempotent by client-generated UUID. |
| `GET` | `/api/study-sessions/current` | Retrieves the deployment's one unfinished session, if present. |
| `POST` | `/api/study-sessions/{id}/pause` | Persists active duration and pauses a session. |
| `POST` | `/api/study-sessions/{id}/resume` | Resumes the same session or performs explicit interruption recovery. |
| `POST` | `/api/study-sessions/{id}/checkpoints` | Persists an idempotent active-time checkpoint. |
| `POST` | `/api/study-sessions/{id}/complete` | Completes only when server-calculated active duration meets the plan. |
| `POST` | `/api/study-sessions/{id}/abandon` | Marks an unfinished session abandoned. |

The date value is validated against the `YYYY-MM-DD` format and checked as a real calendar date. Invalid dates receive an HTTP `400` response.

The legacy session endpoint responds with HTTP `201` when an aggregate is recorded by default. When `GROW_KIND_STATISTICS_SOURCE=postgres` is enabled after baseline import, it returns `410`. Lifecycle mutations use optimistic `version` checks and transactions. Validation errors return `400`, missing sessions `404`, lifecycle or concurrency conflicts `409`, and database failures `503`. See `API.md` for request and response formats.

### 5.3 Current data storage

The legacy aggregate API stores its statistics in:

```text
backend/data/sessions.json
```

The current data shape is:

```json
{
  "totalSessions": 0,
  "dailySessions": {}
}
```

- `totalSessions` stores the all-time completed-session count.
- `dailySessions` stores counts keyed by date, for example `"2026-11-20": 3`.

The backend creates the data directory and initial file if they do not exist.

Individual lifecycle records and checkpoint receipts are stored in PostgreSQL. Prisma migrations define lifecycle checks, checkpoint uniqueness, and a partial unique index allowing at most one `IN_PROGRESS` session per deployment. Phase 3.5 adds a PostgreSQL baseline table for the legacy overall count and separate date-keyed counts. Statistics combine that baseline with completed PostgreSQL sessions; actual study time and history include completed PostgreSQL records only. Any baseline discrepancy is reported without altering either value.

`GROW_KIND_STATISTICS_SOURCE=postgres` selects the new source for backward-compatible `GET /api/stats` and returns `410 Gone` from legacy `POST /api/sessions`. The default remains `legacy`. The Phase 3.5 migration and import command are prepared, but no migration is applied and no import has been run. The importer requires a matching explicit database-name confirmation, restricts connections to a loopback host, creates and checksum-verifies a byte-identical backup before validating data, and imports the baseline and daily rows in one transaction. A rerun with the same source checksum is a no-op; a different existing source requires manual review.

**Current limitation:** legacy JSON storage remains a single-file mechanism and is not suitable for concurrent multi-instance writes. PostgreSQL session records are deployment-wide because user accounts and per-user isolation are not implemented.

### 5.4 Frontend-to-backend data flow

**Loading statistics**

1. The frontend determines the current local calendar date.
2. It sends `GET /api/stats?date=YYYY-MM-DD`.
3. The statistics service combines the imported aggregate baseline with completed PostgreSQL records and returns PostgreSQL-only active duration.
4. The history service returns completed PostgreSQL records using stable cursor pagination.
5. The frontend updates progress and history views. These calls require the Phase 3.5 migration and baseline import.

**Recording an individual study session**

1. On startup, the frontend requests `GET /api/study-sessions/current` and offers an explicit resume or abandon choice if an unfinished record exists.
2. Starting a study phase creates a PostgreSQL-backed record through `POST /api/study-sessions`; pause, resume, and periodic checkpoint operations update it through versioned lifecycle routes.
3. When the local countdown reaches zero, the frontend asks the backend to complete the record. The backend's active-time calculation is authoritative; a premature request returns the confirmed session and remaining duration.
4. Uncertain mutation outcomes are reconciled against the current server session before a versioned retry. Completion and checkpoint retries use the API's idempotency behavior.
5. Breaks remain in the browser and start only after the learner chooses a phase.
6. The React frontend loads progress and history from the new PostgreSQL statistics endpoints. It does not call the JSON-backed `POST /api/sessions` when completing a PostgreSQL-backed session. `GET /api/stats` remains legacy-backed by default and has an explicit PostgreSQL compatibility mode for a later authorized cutover.

The lifecycle API reports success only after the corresponding database transaction commits. When an API operation fails, the frontend preserves the last confirmed server state and presents a retry message.

## 6. Confirmed technology decisions

The following choices have been selected. Some apply to the current implementation; others are approved for future work.

| Area | Confirmed direction | Notes |
|---|---|---|
| Frontend | React and Vite | Implemented in JavaScript; TypeScript is not in use. |
| Backend runtime | Node.js | Node.js will remain the backend runtime as the platform expands. |
| Relational database | PostgreSQL | Integrated for individual study-session lifecycle records. |
| Database access and management | Prisma 7 ORM | Integrated with the `pg` adapter for lifecycle models, queries, and migrations. |

The legacy `GET /api/stats` and `POST /api/sessions` endpoints continue to use JSON-file storage by default. The combined PostgreSQL statistics service and its React progress/history views are implemented, but require the prepared Phase 3.5 migration and legacy-baseline import before they can return data. The Phase 4 Subjects and Tasks APIs and study-session associations are implemented; the Phase 4 migration remains prepared and unapplied.

The existing Express backend can remain in place while the application is small. A framework change is not required merely because the platform is growing.

## 7. Proposed target architecture and technology options

This section records the target architecture and candidates for technologies that have not been selected. Decisions in Section 6 are confirmed but may still be future work.

### 7.1 Target high-level architecture

The intended direction is a modular application with distinct responsibilities:

```text
Web / mobile / installable client
              |
              v
       Application API
              |
              v
       Node.js backend
              |
     +--------+---------+
     |        |         |
     v        v         v
 Identity   Learning   Progress
 module     module     module
     |        |         |
     +--------+---------+
              |
              v
       Application services
              |
              v
       Prisma data access
              |
              v
       Relational database
```

Additional infrastructure may be introduced when required:

- Background job processing for work that should not block an API request.
- Caching for frequently requested data.
- Real-time communication for collaborative or live features.
- Object storage for user-uploaded files.
- Monitoring, logging, backups, and alerting for production operations.

The diagram is conceptual. It does not imply that these modules or services already exist.

### 7.2 Frontend direction

**Implemented frontend: React with JavaScript and Vite.** TypeScript is not part of the approved Phase 2 scope.

### 7.3 Backend direction

**Confirmed runtime: Node.js.**

The current Express application can evolve into a modular monolith. Possible modules include:

- Authentication and identity.
- User profiles and preferences.
- Study sessions and focus tools.
- Tasks and academic planning.
- Subjects and learning goals.
- Progress, analytics, and reports.
- Notifications.
- Collaboration and study groups.

**Framework:** Express may continue to serve the API. NestJS is a candidate to evaluate if stronger conventions, dependency injection, and module organisation become valuable. A framework migration is not currently required or confirmed.

### 7.4 Database direction

**ORM: Prisma — confirmed.**

**Database engine: PostgreSQL — implemented for individual study-session lifecycle records in Phase 3.2/3.3.** Prisma 7 is used with the `pg` adapter. Legacy aggregate session totals continue to use the JSON file until a separately approved migration and statistics cutover.

The future data model should consider:

- User ownership and access boundaries.
- Relationships between users, subjects, tasks, goals, and sessions.
- Data validation and integrity constraints.
- Schema migrations and rollback strategy.
- Indexes for common queries.
- Backups, restoration, and retention.
- Time zones and date boundaries for daily statistics.

### 7.5 API direction

REST is a suitable starting point for communication between the client and Node.js backend. API contracts should be documented and versioning introduced when compatibility requirements make it necessary.

The backend should validate input, enforce permissions, apply business rules, and return predictable error responses. The client must not be treated as a trusted source of identity or permissions.

### 7.6 Testing direction

The platform should build a layered testing approach:

- **Unit tests:** individual functions and business rules.
- **Integration tests:** API routes, persistence, and module interactions.
- **End-to-end tests:** important learner journeys through the application.
- **Accessibility checks:** keyboard use, semantics, contrast, and assistive-technology support.

Node's built-in test runner covers timer-core and Express API behavior. Vitest with jsdom and React Testing Library covers React component behavior. Browser end-to-end testing remains a possible later addition.

PostgreSQL study-session integration tests use the real Prisma client and are run separately with `npm run test:integration`. The command generates Prisma Client first, then requires an explicit process-level `DATABASE_URL` for the `grow_kind_test` database on a loopback host (`localhost`, `127.0.0.1`, or `::1`). It does not fall back to `.env`, run migrations, or reset the database. Apply the existing migration beforehand, run the tests sequentially, and ensure the test database has no existing `IN_PROGRESS` session. Each test deletes only records created under its own generated session IDs. Ordinary `npm test` does not connect to PostgreSQL.

Statistics integration tests are separate as well: `npm run test:statistics:integration` uses the same fail-closed `grow_kind_test` target guard, requires the Phase 3.5 migration to have been applied to that test database, and refuses a pre-existing baseline. It cleans only the baseline and session rows it creates. It never runs a migration or touches `grow_kind_dev`.

### 7.7 Delivery and infrastructure direction

| Area | Candidate direction | When it may be useful |
|---|---|---|
| Source control | Git and GitHub | Already used by the project. |
| CI/CD | GitHub Actions | Automated checks and deployment workflows. |
| Containers | Docker | Reproducible environments and deployment consistency. |
| Hosting | Managed application and database hosting | When the application is deployed for real users. |
| Monitoring | Structured logs, error tracking, and service monitoring | Before and during production operation. |
| Backups | Automated database backups and restore tests | Once persistent user data is introduced. |

### 7.8 Optional capabilities for later phases

These technologies are candidates, not immediate requirements:

- **Redis:** caching, rate limiting, or temporary coordination when justified.
- **Background job queue:** reminders, scheduled reports, and other asynchronous work.
- **WebSockets:** real-time study rooms, presence, or collaboration.
- **Progressive Web App (PWA):** installability and selected offline capabilities.
- **Object storage:** user-uploaded documents or other files.
- **AI service integration:** optional study assistance, recommendations, or summarisation, with privacy and safety controls.

Each capability should be introduced only after its use case, operational cost, privacy impact, and maintenance burden are understood.

## 8. Security and privacy considerations

Security is an architectural requirement, not a feature to add at the end.

As the platform becomes multi-user, the architecture must include:

- Secure authentication and session/token handling.
- Server-side authorisation for every protected resource.
- Strict user-level data isolation.
- Input validation and safe error handling.
- Rate limiting and abuse protection on sensitive endpoints.
- Secure secret and environment-variable management.
- HTTPS in deployed environments.
- Appropriate security headers and cross-origin policy.
- Dependency updates and vulnerability checks.
- Data minimisation, retention, export, and deletion processes.
- Safe handling of uploaded files if file uploads are introduced.
- Audit logging for sensitive administrative actions where appropriate.

The current timer does not implement a user-account system. These are requirements for future authenticated features, not descriptions of current functionality.

## 9. Scalability and reliability strategy

Grow Kind should scale through measured improvements:

1. Keep the early application simple and understandable.
2. Separate backend modules as product responsibilities expand.
3. Move the remaining legacy aggregate totals from JSON-file persistence to the database before introducing multi-user persistent data.
4. Add indexes and optimise queries based on observed usage.
5. Introduce caching or background processing only when a measurable need appears.
6. Use horizontal scaling only after application state and persistence are designed to support it.
7. Add monitoring, backups, and recovery procedures before relying on the platform for important learner data.

A modular monolith is the preferred initial target. Microservices should be considered only if independent deployment, scaling, ownership, or reliability needs justify the additional complexity.

## 10. Architecture evolution

The architecture is expected to evolve in stages.

| Stage | Architectural focus |
|---|---|
| Current foundation | React/Vite frontend, Node.js/Express application, legacy JSON aggregates, and Prisma-backed PostgreSQL session lifecycle API. |
| Engineering foundation | Clear module boundaries, documented API contracts, automated tests, environment configuration, and reliable error handling. |
| Structured persistence | Prisma 7 and PostgreSQL are integrated for individual sessions; legacy aggregate import and statistics cutover remain future work. |
| Multi-user foundation | Authentication, authorisation, user-owned data, privacy controls, and account lifecycle. |
| Personal Study OS | Add goals, broader analytics, and notifications as separate application modules. |
| Expanded platform | Evaluate PWA/offline support, collaboration, real-time features, integrations, and AI-assisted capabilities. |
| Scale and operations | Improve observability, performance, deployment automation, backup/recovery, and infrastructure where usage requires it. |

Progress between stages should depend on requirements, implementation quality, testing, and learner feedback—not fixed dates.

## 11. Architecture decision records

Significant technical decisions should be recorded in `DECISIONS.md` or in individual architecture decision records.

Each decision should capture:

- The context and problem.
- The decision and its status (proposed, accepted, superseded, or rejected).
- Alternatives considered.
- Reasons for the choice.
- Consequences, trade-offs, and migration implications.
- The date and any conditions for revisiting the decision.

Initial decisions to record include:

1. Node.js as the backend runtime — confirmed.
2. Prisma 7 with the `pg` adapter — integrated for individual study-session data.
3. PostgreSQL — integrated for the Phase 3 study-session lifecycle; legacy aggregate data remains in JSON pending a separately reviewed cutover.
4. React and Vite — implemented frontend; TypeScript is not in use.
5. Express continuation versus a future framework change — to be evaluated.
6. Modular monolith as the preferred initial growth architecture.

## 12. Maintenance of this document

Update this document when:

- The architecture changes materially.
- A proposed technology becomes an accepted decision.
- A major module or integration is introduced.
- Data storage, authentication, deployment, or security responsibilities change.
- An earlier decision is superseded.

Keep the current implementation, accepted decisions, and future proposals clearly distinguished in every update.

---

**Architecture summary:** Grow Kind has a React/Vite study timer served in production by Node.js/Express. Express exposes the legacy JSON aggregate API, Prisma-backed lifecycle operations, and new PostgreSQL statistics and history APIs. The statistics implementation combines a separately preserved legacy aggregate baseline with completed PostgreSQL sessions; actual study time and history use PostgreSQL records only. The Phase 3.5 schema migration and legacy import are prepared but remain unapplied/unexecuted pending separate authorization.
