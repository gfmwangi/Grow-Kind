"use strict";

(function exposeSessionApi(root, createApi) {
  const sessionApi = createApi();
  if (typeof module === "object" && module.exports) {
    module.exports = sessionApi;
  }
  root.GrowKindSessionApi = sessionApi;
})(globalThis, function createSessionApi() {
  class SessionApiError extends Error {
    constructor(message, status, code, payload) {
      super(message);
      this.name = "SessionApiError";
      this.status = status;
      this.code = code;
      this.payload = payload;
    }
  }

  async function requestJson(url, options, fetchImpl = globalThis.fetch) {
    let response;
    try {
      response = await fetchImpl(url, options);
    } catch (error) {
      throw new SessionApiError("Could not reach the session service.", 0, "NETWORK_ERROR", null);
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      // A malformed or empty body is reported through the status-aware error below.
    }

    if (!response.ok) {
      throw new SessionApiError(
        payload?.error || "The session request failed.",
        response.status,
        payload?.code || "HTTP_ERROR",
        payload
      );
    }
    return payload;
  }

  function postJson(path, body, fetchImpl) {
    return requestJson(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }, fetchImpl);
  }

  function sessionPath(id, action) {
    return `/api/study-sessions/${encodeURIComponent(id)}/${action}`;
  }

  async function postCompletedSession(date, fetchImpl = globalThis.fetch) {
    const response = await fetchImpl("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date })
    });
    if (!response.ok) throw new Error("Could not save the completed session.");
    return response.json();
  }

  function getCurrentStudySession(fetchImpl = globalThis.fetch) {
    return requestJson("/api/study-sessions/current", { method: "GET" }, fetchImpl);
  }

  function getSubjects(fetchImpl = globalThis.fetch) {
    return requestJson("/api/subjects", { method: "GET" }, fetchImpl);
  }

  function getSubjectTasks(subjectId, { limit = 100, cursor } = {}, fetchImpl = globalThis.fetch) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    return requestJson(`/api/subjects/${encodeURIComponent(subjectId)}/tasks?${params}`, { method: "GET" }, fetchImpl);
  }

  function getStudyStatistics({ from, to } = {}, fetchImpl = globalThis.fetch) {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const suffix = params.size ? `?${params}` : "";
    return requestJson(`/api/study-sessions/statistics${suffix}`, { method: "GET" }, fetchImpl);
  }

  function getStudySessionHistory({ from, to, limit = 20, cursor } = {}, fetchImpl = globalThis.fetch) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (cursor) params.set("cursor", cursor);
    return requestJson(`/api/study-sessions/history?${params}`, { method: "GET" }, fetchImpl);
  }

  function startStudySession(id, plannedDurationSeconds, associations = {}, fetchImpl = globalThis.fetch) {
    const { subjectId = null, taskId = null } = associations || {};
    return postJson("/api/study-sessions", {
      id, plannedDurationSeconds,
      ...(subjectId ? { subjectId } : {}),
      ...(taskId ? { taskId } : {})
    }, fetchImpl);
  }

  function pauseStudySession(id, expectedVersion, fetchImpl = globalThis.fetch) {
    return postJson(sessionPath(id, "pause"), { expectedVersion }, fetchImpl);
  }

  function resumeStudySession(id, expectedVersion, recover = false, fetchImpl = globalThis.fetch) {
    return postJson(sessionPath(id, "resume"), { expectedVersion, recover }, fetchImpl);
  }

  function checkpointStudySession(id, operationId, expectedSequence, expectedVersion, fetchImpl = globalThis.fetch) {
    return postJson(sessionPath(id, "checkpoints"), { operationId, expectedSequence, expectedVersion }, fetchImpl);
  }

  function completeStudySession(id, expectedVersion, completedOn, fetchImpl = globalThis.fetch) {
    return postJson(sessionPath(id, "complete"), { expectedVersion, completedOn }, fetchImpl);
  }

  function abandonStudySession(id, expectedVersion, discardUncheckpointed = false, fetchImpl = globalThis.fetch) {
    return postJson(sessionPath(id, "abandon"), { expectedVersion, discardUncheckpointed }, fetchImpl);
  }

  return {
    SessionApiError,
    postCompletedSession,
    getCurrentStudySession,
    getSubjects,
    getSubjectTasks,
    getStudyStatistics,
    getStudySessionHistory,
    startStudySession,
    pauseStudySession,
    resumeStudySession,
    checkpointStudySession,
    completeStudySession,
    abandonStudySession
  };
});
