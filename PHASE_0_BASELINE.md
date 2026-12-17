# Phase 0 — Development Baseline

This document records the inspected behavior and test approach before timer or frontend changes. It describes the current implementation, not the approved future timer behavior.

## Current application behavior

- The browser timer starts in a study phase, supports start, pause/resume, and reset, and automatically switches between study and break phases when each countdown reaches zero. It starts the next phase automatically.
- Study and break lengths default to 25 and 5 minutes. The settings form accepts study values from 1–180 minutes and break values from 1–60 minutes; both settings reset the timer when saved.
- Sound is enabled unless the saved preference is explicitly `false`. Timer lengths and sound preference are stored in browser `localStorage`.
- The app sends a completed study phase to the API. Break completion does not increment the study-session count. A failed save does not stop the timer cycle; the UI displays an error message.
- The countdown uses an end timestamp for remaining-time calculations and a 250 ms interval to refresh the display.

## Current API contract

The Express server serves the static frontend and provides:

| Endpoint | Current behavior |
|---|---|
| `GET /api/health` | `200` with `{ "status": "ok" }`; does not check storage. |
| `GET /api/stats?date=YYYY-MM-DD` | `200` with `{ totalSessions, todaySessions }`; omitted date defaults to the server's UTC date. |
| `POST /api/sessions` | Requires a real calendar date in JSON body; returns `201` with updated counts. |
| Unknown `/api/*` | `404` with `{ "error": "API route not found." }`. |

Invalid dates return `400` with `{ "error": "Date must use YYYY-MM-DD format." }`. Storage read/write failures return endpoint-specific `500` JSON errors. Counts are persisted as `{ "totalSessions": number, "dailySessions": { "YYYY-MM-DD": number } }` in `backend/data/sessions.json`, created on first storage access.

## Testing approach

- Run backend HTTP tests with the built-in Node.js test runner using `npm test` (`node --test`). Tests start an ephemeral local server and inject a unique JSON file inside the operating-system temporary directory. The suite removes that directory after completion; it never uses the application's `backend/data/sessions.json`.
- The browser script is tightly coupled to the DOM, browser timers, `localStorage`, audio, and Fetch. Phase 0 leaves it unchanged and uses `node --check frontend/app.js` as a syntax check, plus a manual smoke checklist for the browser workflow.
- In Phase 1, extract only the timer state-transition/countdown logic needed for deterministic tests, leaving DOM rendering and browser integrations in the page layer. Avoid a large test-driven rewrite of the existing timer.

### Manual timer smoke checklist

1. Load the page and confirm 25:00 study, 05:00 break, sound state, and session totals render.
2. Start, pause, resume, and reset a study timer; confirm the displayed countdown behaves accordingly.
3. Save custom durations within bounds and confirm the timer resets and the values persist after reload.
4. Toggle sound, complete a short study phase, and confirm a notification and a session-count request; confirm break completion does not increment the count.
5. Disconnect or make the API unavailable and confirm the timer continues while the UI reports the statistics/save error.
6. Observe both phase boundaries: current code automatically starts the next phase. This is known current behavior and is not the approved target.

## Known limitations

- The UI and timer logic share one browser script; there is no automated browser test harness.
- The JSON file stores aggregate counters, not individual session records. It has no user separation and is unsuitable for concurrent or multi-instance production use.
- JSON reads and writes are synchronous and can fail on invalid or inaccessible storage. The health route does not verify storage.
- The stats display copy says totals are saved “on this device,” though the server stores them on the machine running the backend.
- React, PostgreSQL, and Prisma are approved/intended directions but are not present in the current code.

## Approved timer behavior for Phase 1

At zero, the timer must stop and clearly identify the completed study or break phase. It must not start another phase automatically. The learner explicitly chooses the next action. This decision is recorded in `DECISIONS.md`; Phase 0 does not implement it or change current timer behavior.
