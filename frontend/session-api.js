"use strict";

(function exposeSessionApi(root, createApi) {
  const sessionApi = createApi();
  if (typeof module === "object" && module.exports) {
    module.exports = sessionApi;
  }
  root.GrowKindSessionApi = sessionApi;
})(globalThis, function createSessionApi() {
  let csrfToken = null;
  let authSessionRequest = null;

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
    const requestOptions = { ...options, credentials: "same-origin" };
    const headers = { ...(options?.headers || {}) };
    if (csrfToken && requestOptions.method && requestOptions.method !== "GET" && requestOptions.method !== "HEAD") {
      headers["X-CSRF-Token"] = csrfToken;
    }
    requestOptions.headers = headers;
    let response;
    try {
      response = await fetchImpl(url, requestOptions);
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
      if (response.status === 401 && !url.startsWith("/api/auth/")) {
        csrfToken = null;
        globalThis.dispatchEvent?.(new Event("growkind:auth-expired"));
      }
      throw new SessionApiError(
        payload?.error || "The session request failed.",
        response.status,
        payload?.code || "HTTP_ERROR",
        payload
      );
    }
    return payload;
  }

  function setCsrfToken(token) {
    csrfToken = typeof token === "string" && token ? token : null;
  }

  function getAuthenticationSession(fetchImpl = globalThis.fetch) {
    if (!authSessionRequest) {
      authSessionRequest = requestJson("/api/auth/session", { method: "GET" }, fetchImpl)
        .then(result => {
          if (result?.authenticated === true
            && result.user && typeof result.user.email === "string"
            && typeof result.csrfToken === "string" && result.csrfToken.length > 0) {
            setCsrfToken(result.csrfToken);
            return result;
          }
          if (result?.authenticated === false && result.user === null && result.csrfToken === null) {
            setCsrfToken(null);
            return result;
          }
          throw new SessionApiError("The authentication service returned an invalid session response.", 502, "AUTH_RESPONSE_INVALID", result);
        })
        .finally(() => { authSessionRequest = null; });
    }
    return authSessionRequest;
  }

  async function authenticate(path, email, password, fetchImpl = globalThis.fetch) {
    const result = await postJson(path, { email, password }, fetchImpl);
    if (!result?.user || typeof result.user.email !== "string"
      || typeof result.csrfToken !== "string" || result.csrfToken.length === 0) {
      throw new SessionApiError("The authentication service returned an invalid sign-in response.", 502, "AUTH_RESPONSE_INVALID", result);
    }
    setCsrfToken(result.csrfToken);
    return result;
  }

  function register(email, password, fetchImpl = globalThis.fetch) {
    return authenticate("/api/auth/register", email, password, fetchImpl);
  }

  function login(email, password, fetchImpl = globalThis.fetch) {
    return authenticate("/api/auth/login", email, password, fetchImpl);
  }

  async function logout(fetchImpl = globalThis.fetch) {
    try {
      try {
        return await requestJson("/api/auth/logout", { method: "POST" }, fetchImpl);
      } catch (error) {
        if (error?.code !== "CSRF_REJECTED") throw error;
        const current = await getAuthenticationSession(fetchImpl);
        if (!current.authenticated) return null;
        return await requestJson("/api/auth/logout", { method: "POST" }, fetchImpl);
      }
    } finally {
      setCsrfToken(null);
    }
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
      credentials: "same-origin",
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
    getAuthenticationSession,
    register,
    login,
    logout,
    setCsrfToken,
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
