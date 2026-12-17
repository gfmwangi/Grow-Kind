# Grow Kind API

## Overview

Grow Kind exposes a small JSON REST API for checking whether the service is responding and reading or recording completed study-session totals. Session records are aggregate counts; the API does not accept an individual session identifier.

## Base URL

- **Development:** The Vite frontend runs at `http://localhost:5173` and proxies `/api` requests to the Express server at `http://localhost:3000`. The backend can also be called directly at `http://localhost:3000`.
- **Production:** Use the origin serving the application, for example `http://localhost:3000` for a local production server. Express serves the built frontend and API from the same origin. No fixed public production hostname is configured; the deployed origin depends on the hosting environment.

The backend listens on port `3000` by default. Setting the `PORT` environment variable changes that port.

## Endpoints

### `GET /api/health`

Reports that the API route is responding. This check does not verify that the session storage file can be read or written.

**Parameters:** None.

**Success — `200 OK`:**

```json
{
  "status": "ok"
}
```

### `GET /api/stats`

Returns the overall completed-session total and the total for a requested date.

**Query parameters:**

| Name | Required | Description |
| --- | --- | --- |
| `date` | No | Date whose daily total is returned as `todaySessions`, in the exact `YYYY-MM-DD` format. If omitted, the current UTC date is used. |

The date must be a real calendar date. For example, `2026-02-30` is invalid.

**Success — `200 OK`:**

Request: `GET /api/stats?date=2026-12-17`

```json
{
  "totalSessions": 12,
  "todaySessions": 3
}
```

`totalSessions` is the overall count. `todaySessions` is the count for the requested date (or current UTC date when no date is supplied). A date with no recorded sessions returns `0`.

**Errors:**

- `400 Bad Request` when a supplied `date` is malformed or impossible. Omitting `date` is valid and uses the current UTC date:

  ```json
  { "error": "Date must use YYYY-MM-DD format." }
  ```
- `500 Internal Server Error` if stored session totals cannot be read or parsed:

  ```json
  { "error": "Could not read session totals." }
  ```

### `POST /api/sessions`

Records one completed session for the supplied date, incrementing both the overall total and that date's total.

**Request headers:** `Content-Type: application/json`

**JSON request body:**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `date` | string | Yes | Real calendar date in the exact `YYYY-MM-DD` format. |

Example:

```json
{
  "date": "2026-12-17"
}
```

**Success — `201 Created`:**

```json
{
  "totalSessions": 13,
  "todaySessions": 4
}
```

The returned `todaySessions` is the updated count for the date in the request. The frontend sends this JSON body to the same-origin `/api/sessions` path and treats a non-success HTTP response as a failed save.

**Errors:**

- `400 Bad Request` when `date` is absent, not a string in `YYYY-MM-DD` format, or not a real calendar date:

  ```json
  { "error": "Date must use YYYY-MM-DD format." }
  ```
- `500 Internal Server Error` if stored totals cannot be read or the updated totals cannot be saved:

  ```json
  { "error": "Could not save the completed session." }
  ```

## Other API paths

An unrecognized path under `/api` returns `404 Not Found`:

```json
{
  "error": "API route not found."
}
```

## Storage and limitations

Session totals are currently stored in a **server-side JSON file**, not in the browser. By default, the file is `backend/data/sessions.json`; the `GROW_KIND_DATA_FILE` environment variable can select another file. The backend creates the parent directory and initializes an empty totals file when needed. The file stores an overall total and counts grouped by date.

This is a simple single-file storage mechanism, not a relational database. It does not provide per-user totals or database transactions and is not designed for concurrent multi-instance deployments. **PostgreSQL and Prisma are approved future technologies, but neither is integrated currently.**
