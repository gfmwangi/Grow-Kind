# Grow Kind — API Documentation

This document describes the API currently implemented by the Grow Kind backend. It covers existing Express routes only; planned endpoints and future database functionality are not presented as implemented.

## 1. Overview

The current backend uses Node.js and Express. It serves the frontend and exposes a JSON API for health checks and study-session statistics.

### Base URL

The default local URL is:

```text
http://localhost:3000
```

The server uses the `PORT` environment variable when provided; otherwise, it listens on port `3000`.

All API routes begin with `/api`.

### Current endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/health` | Check whether the API route is responding. |
| GET | `/api/stats` | Retrieve the overall completed-session total and a selected date's total. |
| POST | `/api/sessions` | Record one completed study session for a supplied date. |

## 2. Request and response format

- The documented API responses are JSON.
- The backend parses JSON request bodies using Express JSON middleware.
- The configured JSON request-body size limit is `10kb`.
- Requests with a JSON body should use `Content-Type: application/json`.

## 3. Health check

### `GET /api/health`

Returns a simple status response.

**Example request**

```http
GET /api/health
```

**Successful response — `200 OK`**

```json
{
  "status": "ok"
}
```

This endpoint does not check database connectivity. The current implementation stores statistics in a JSON file, not a database.

## 4. Retrieve session statistics

### `GET /api/stats`

Returns the overall completed-session count and the count for one date.

#### Query parameters

| Parameter | Required | Description |
|---|---|---|
| `date` | No | Date whose session count should be returned, in `YYYY-MM-DD` format. |

If `date` is omitted, the backend uses the current date according to the server's UTC date, derived using `new Date().toISOString().slice(0, 10)`.

The date must be a real calendar date in `YYYY-MM-DD` format. For example, `2026-11-22` is valid, while `2026-02-30` is not.

**Example request**

```http
GET /api/stats?date=2026-11-22
```

**Successful response — `200 OK`**

```json
{
  "totalSessions": 18,
  "todaySessions": 3
}
```

| Field | Type | Description |
|---|---|---|
| `totalSessions` | Number | Total completed sessions recorded across all dates. |
| `todaySessions` | Number | Sessions recorded for the requested date, or the server's current UTC date when `date` is omitted. |

If no sessions have been recorded for the requested date, `todaySessions` is `0`.

#### Possible errors

**`400 Bad Request`** — the supplied date is not a valid calendar date in `YYYY-MM-DD` format.

```json
{
  "error": "Date must use YYYY-MM-DD format."
}
```

**`500 Internal Server Error`** — the backend could not read the stored session totals.

```json
{
  "error": "Could not read session totals."
}
```

## 5. Record a completed session

### `POST /api/sessions`

Records one completed study session for the date supplied in the JSON request body.

#### Request body

| Field | Type | Required | Description |
|---|---|---|---|
| `date` | String | Yes | Date of the completed session, in valid `YYYY-MM-DD` format. |

**Example request**

```http
POST /api/sessions
Content-Type: application/json
```

```json
{
  "date": "2026-11-22"
}
```

#### Successful response — `201 Created`

```json
{
  "totalSessions": 19,
  "todaySessions": 4
}
```

| Field | Type | Description |
|---|---|---|
| `totalSessions` | Number | Updated total completed-session count across all dates. |
| `todaySessions` | Number | Updated completed-session count for the date supplied in the request. |

Each successful request increments the overall total by one and increments the count for the supplied date by one.

#### Possible errors

**`400 Bad Request`** — the request body does not contain a valid `date` value.

```json
{
  "error": "Date must use YYYY-MM-DD format."
}
```

**`500 Internal Server Error`** — the backend could not save the completed session.

```json
{
  "error": "Could not save the completed session."
}
```

## 6. API route not found

Requests to an unrecognised path beginning with `/api` receive a JSON 404 response.

**Example**

```http
GET /api/unknown
```

**Response — `404 Not Found`**

```json
{
  "error": "API route not found."
}
```

## 7. Data storage in the current implementation

The current implementation stores session statistics in:

```text
backend/data/sessions.json
```

The backend creates the data directory and initial file when needed. The initial data structure is:

```json
{
  "totalSessions": 0,
  "dailySessions": {}
}
```

- `totalSessions` stores the overall completed-session count.
- `dailySessions` stores a count for each date key in `YYYY-MM-DD` format.

The API reads and writes this JSON file using Node.js file-system operations. The supplied server code does not yet use Prisma or PostgreSQL. They are confirmed technology choices for the planned database-backed architecture, but are not implemented in this server code.

## 8. Current limitations and scope

The supplied backend implementation shows that:

- The API has no authentication or user-specific access control.
- Session statistics are stored in one local JSON file.
- A session record contains a date only; the API does not currently accept duration, subject, task, or user identifiers.
- The health endpoint confirms that the route responds; it does not perform a database or dependency health check.
- The default date is derived from UTC, not the user's local timezone.
- No update or delete endpoint for recorded sessions is currently implemented.

These describe the current implementation; they do not mean the limitations must remain.

## 9. Error response summary

| HTTP status | Meaning | Response message |
|---|---|---|
| `400` | Invalid date supplied to the statistics or session endpoint. | `Date must use YYYY-MM-DD format.` |
| `404` | Unknown API route. | `API route not found.` |
| `500` | Statistics could not be read. | `Could not read session totals.` |
| `500` | Completed session could not be saved. | `Could not save the completed session.` |

The exact `500` response depends on which endpoint encountered the storage error.

## Documentation maintenance

Update this document whenever an API route, request field, response field, validation rule, status code, or storage behaviour changes.

Only document an endpoint as available after it has been implemented and verified. Planned API capabilities should be documented separately from the current API.
