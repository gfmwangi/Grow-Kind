# Grow Kind — Changelog

All notable changes to Grow Kind are documented in this file.

This project follows a simple changelog format inspired by Keep a Changelog. Entries are grouped by version or development stage and use these categories where relevant:

- **Added** — new features or capabilities.
- **Changed** — changes to existing functionality.
- **Fixed** — bug fixes.
- **Removed** — removed features or behaviour.
- **Security** — security-related changes.

Grow Kind is under active development. Until the first formal release, entries are recorded under **Unreleased**. A feature should only be listed as implemented when it has actually been added to the codebase.

## [Unreleased]

### Added
- PostgreSQL-backed aggregate statistics and deterministic completed-session history APIs, with historical counts kept separate from session duration and history.
- A guarded legacy statistics backup, checksum, validation, and transactional import workflow. The migration is unapplied and import unexecuted pending separate authorization.
- React progress details and date-filterable, paginated history for completed PostgreSQL study sessions.
- Documentation for the explicit statistics cutover and dedicated import safeguards.
- A Prisma-backed PostgreSQL API for starting, recovering, pausing, resuming, checkpointing, completing, and abandoning individual study sessions.
- React timer integration with the PostgreSQL-backed study-session lifecycle API, including explicit recovery, server-confirmed completion, and retry reconciliation after uncertain network outcomes.
- Automatic 15-second active-time checkpoints while a study session is running.
- Clear separation between PostgreSQL-backed study-session records and the legacy JSON-backed aggregate statistics, which remain unchanged pending the Phase 3.5 cutover.
- Transactional checkpoint receipts, optimistic version checks, server-calculated active duration, and a deployment-wide single unfinished-session constraint.
- Isolated in-memory lifecycle API tests covering idempotency, concurrency, recovery, duration validation, and transaction rollback.
- Real PostgreSQL integration tests for persisted lifecycle operations, concurrency, and transaction rollback.
- Fail-closed integration-test database validation that permits only `grow_kind_test` on a loopback host and refuses development or redirected database targets.
- Documentation for the dedicated test database workflow, including sequential execution, pre-applied migrations, and cleanup of only test-created records.
- Project documentation for the product specification, vision, roadmap, architecture, and architecture decisions.
- A study timer with configurable study and break durations.
- Manual transitions between completed study and break phases.
- A completed-session counter.
- A short notification sound when a timer phase ends.
- Browser-based preferences for timer durations and sound settings.
- A backend API for health checks and study-session statistics.
- File-based persistence for recorded study-session statistics.

### Changed
- `GET /api/stats` remains legacy JSON-backed by default and supports an explicit PostgreSQL source; `POST /api/sessions` is retired only when that cutover is selected.
- Overall session counts combine the preserved historical baseline with completed PostgreSQL sessions, while actual duration and history include PostgreSQL records only.
- Documented the new lifecycle API while preserving the existing JSON-backed aggregate statistics endpoints and their response contract.
- Connected the React study timer to the existing session lifecycle API without changing its request or response contract.
- Updated the architecture documentation to describe the split between legacy JSON aggregates and Prisma-backed individual session records.
- Updated the build to generate the local Prisma client before building the frontend.
- Established **Grow Kind** as the product name while retaining the existing GitHub repository name `Grow-Kind`.
- Established the Git workflow using focused feature branches, `develop` for integration, and `main` for stable releases.
- Migrated the frontend to React and Vite while retaining Express for the existing JSON API and production static-file delivery.
- The timer waits for the learner to choose the next phase after a countdown completes.

### Notes
- This is a development-stage changelog, not a declaration that Grow Kind has reached its first production release.
- Future entries should include meaningful user-facing and technical changes as they are implemented.
- Do not add planned roadmap features here until they have actually been delivered.

## Future release entry template

When a version is released, add a dated section near the top of this file:

```markdown
## [1.0.0] - YYYY-MM-DD

### Added
- ...

### Changed
- ...

### Fixed
- ...

### Security
- ...
```
