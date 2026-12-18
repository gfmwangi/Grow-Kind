import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/App.jsx";

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function sessionDto(overrides = {}) {
  return {
    id: "2a0767c2-87cf-42f9-9f5a-84fca4ddc410",
    status: "IN_PROGRESS",
    plannedDurationSeconds: 60,
    actualDurationSeconds: 0,
    activeDurationRemainderMilliseconds: 0,
    actualDurationMilliseconds: 0,
    activeSegmentStartedAt: "2026-12-18T08:00:00.000Z",
    startedAt: "2026-12-18T08:00:00.000Z",
    endedAt: null,
    completedOn: null,
    version: 0,
    checkpointSequence: 0,
    ...overrides
  };
}

function installApi({ current = null, completeFailureOnce = false, failCurrentReadAfterLostCompletion = false, durationNotMetOnce = false, pauseFailureOnce = false, resumeFailureOnce = false, checkpointFailureOnce = false, abandonFailureOnce = false, failCurrentReadAfterLostAbandon = false, holdFirstCheckpoint = false, historyPages = [{ items: [], nextCursor: null }], historyHandler } = {}) {
  let session = current;
  let completionFailed = false;
  let currentReadFailed = false;
  let durationRejected = false;
  let pauseFailed = false;
  let resumeFailed = false;
  let checkpointFailed = false;
  let abandonFailed = false;
  let abandonCurrentReadFailed = false;
  let checkpointResponseRelease;
  const checkpointReceipts = new Map();
  let abandonmentTransitions = 0;
  const calls = [];
  const fetchMock = vi.fn(async (url, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ url, method, body });
    if (url.startsWith("/api/study-sessions/statistics")) return response({
      totalSessions: 8, todaySessions: 3, actualStudyTimeMilliseconds: 3600000,
      historicalBaseline: { discrepancy: 0 }
    });
    if (url.startsWith("/api/study-sessions/history")) {
      const parsedUrl = new URL(url, window.location.origin);
      if (historyHandler) return historyHandler({ url: parsedUrl, call: calls[calls.length - 1] });
      const cursor = parsedUrl.searchParams.get("cursor");
      return response(cursor ? historyPages[1] : historyPages[0]);
    }
    if (url === "/api/study-sessions/current") {
      if (failCurrentReadAfterLostAbandon && abandonFailed && !abandonCurrentReadFailed) {
        abandonCurrentReadFailed = true;
        throw new TypeError("current session read unavailable after abandonment");
      }
      if (failCurrentReadAfterLostCompletion && completionFailed && !currentReadFailed) {
        currentReadFailed = true;
        throw new TypeError("current session read unavailable");
      }
      return response({ session: session?.status === "IN_PROGRESS" ? session : null });
    }
    if (url === "/api/study-sessions" && method === "POST") {
      session = sessionDto({
        id: body.id,
        plannedDurationSeconds: body.plannedDurationSeconds,
        activeSegmentStartedAt: "2026-12-18T08:00:00.000Z"
      });
      return response({ session, replayed: false }, 201);
    }
    const action = url.match(/\/api\/study-sessions\/[^/]+\/([^/]+)$/)?.[1];
    if (action === "pause") {
      session = { ...session, activeSegmentStartedAt: null, version: session.version + 1 };
      if (pauseFailureOnce && !pauseFailed) { pauseFailed = true; throw new TypeError("pause response lost"); }
      return response({ session, replayed: false });
    }
    if (action === "resume") {
      session = { ...session, activeSegmentStartedAt: "2026-12-18T08:01:00.000Z", version: session.version + 1 };
      if (resumeFailureOnce && !resumeFailed) { resumeFailed = true; throw new TypeError("resume response lost"); }
      return response({ session, replayed: false });
    }
    if (action === "checkpoints") {
      if (checkpointReceipts.has(body.operationId)) return response({ session, replayed: true, checkpoint: checkpointReceipts.get(body.operationId) });
      session = { ...session, actualDurationSeconds: session.actualDurationSeconds + 15, actualDurationMilliseconds: session.actualDurationMilliseconds + 15000, checkpointSequence: body.expectedSequence, version: session.version + 1 };
      const receipt = { operationId: body.operationId };
      checkpointReceipts.set(body.operationId, receipt);
      if (holdFirstCheckpoint && !checkpointResponseRelease) {
        return new Promise(resolve => { checkpointResponseRelease = () => resolve(response({ session, checkpoint: receipt, replayed: false })); });
      }
      if (checkpointFailureOnce && !checkpointFailed) { checkpointFailed = true; throw new TypeError("checkpoint response lost"); }
      return response({ session, checkpoint: receipt, replayed: false });
    }
    if (action === "complete") {
      if (durationNotMetOnce && !durationRejected) {
        durationRejected = true;
        session = { ...session, actualDurationSeconds: 58, actualDurationMilliseconds: 58000, version: session.version + 1 };
        return response({ error: "Duration is not confirmed.", code: "DURATION_NOT_MET", session, remainingMilliseconds: 2000 }, 409);
      }
      if (completeFailureOnce && !completionFailed) {
        completionFailed = true;
        session = { ...session, status: "COMPLETED", actualDurationSeconds: 60, actualDurationMilliseconds: 60000, activeSegmentStartedAt: null, endedAt: "2026-12-18T08:01:00.000Z", completedOn: body.completedOn, version: session.version + 1 };
        throw new TypeError("network response lost");
      }
      if (session.status !== "COMPLETED") session = { ...session, status: "COMPLETED", actualDurationSeconds: 60, actualDurationMilliseconds: 60000, activeSegmentStartedAt: null, endedAt: "2026-12-18T08:01:00.000Z", completedOn: body.completedOn, version: session.version + 1 };
      return response({ session, replayed: completionFailed });
    }
    if (action === "abandon") {
      const replayed = session.status === "ABANDONED";
      if (!replayed) {
        session = { ...session, status: "ABANDONED", activeSegmentStartedAt: null, version: session.version + 1 };
        abandonmentTransitions += 1;
      }
      if (abandonFailureOnce && !abandonFailed) { abandonFailed = true; throw new TypeError("abandon response lost"); }
      return response({ session, replayed });
    }
    throw new Error("Unexpected request: " + method + " " + url);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls, getSession: () => session, getAbandonmentTransitions: () => abandonmentTransitions, releaseCheckpoint: () => checkpointResponseRelease?.() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("React study timer with persisted sessions", () => {
  it("renders combined totals and labels actual PostgreSQL-tracked study time", async () => {
    installApi();
    render(<App />);
    expect(await screen.findByText(/Counts combine preserved historical totals and PostgreSQL sessions/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "One thing at a time." })).toBeTruthy();
    expect(screen.getByText("8")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
  });

  it("renders completed PostgreSQL history, filters by browser date, and loads the next cursor page", async () => {
    const historyPages = [
      { items: [{ id: "first", completedOn: "2026-12-18", actualDurationMilliseconds: 3000000 }], nextCursor: "next-page" },
      { items: [{ id: "second", completedOn: "2026-12-17", actualDurationMilliseconds: 1500000 }], nextCursor: null }
    ];
    const { calls } = installApi({ historyPages });
    render(<App />);

    expect(await screen.findByText("2026-12-18")).toBeTruthy();
    expect(screen.getByText("50m studied")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("25m studied")).toBeTruthy();
    expect(calls.some(call => call.url.includes("cursor=next-page"))).toBe(true);

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-18" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(calls.some(call => call.url.includes("from=2026-12-01") && call.url.includes("to=2026-12-18"))).toBe(true);
  });

  it("invalidates history pagination when either date filter changes and starts submitted filters at page one", async () => {
    const historyPages = [
      { items: [{ id: "filtered", completedOn: "2026-12-18", actualDurationMilliseconds: 3000000 }], nextCursor: "filtered-cursor" },
      { items: [{ id: "next", completedOn: "2026-12-17", actualDurationMilliseconds: 1500000 }], nextCursor: null }
    ];
    const { calls } = installApi({ historyPages });
    render(<App />);
    expect(await screen.findByText("50m studied")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-18" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(await screen.findByText("50m studied")).toBeTruthy();

    const filteredRequest = calls.filter(call => call.url.startsWith("/api/study-sessions/history"))
      .map(call => new URL(call.url, window.location.origin))
      .find(url => url.searchParams.get("from") === "2026-12-01");
    expect(filteredRequest?.searchParams.get("cursor")).toBeNull();
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-17" } });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("loads more with the filters belonging to the displayed result set", async () => {
    const historyPages = [
      { items: [{ id: "first", completedOn: "2026-12-18", actualDurationMilliseconds: 3000000 }], nextCursor: "range-cursor" },
      { items: [{ id: "second", completedOn: "2026-12-17", actualDurationMilliseconds: 1500000 }], nextCursor: null }
    ];
    const { calls } = installApi({ historyPages });
    render(<App />);
    await screen.findByText("50m studied");
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-18" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("25m studied");

    const historyRequests = calls.filter(call => call.url.startsWith("/api/study-sessions/history"))
      .map(call => new URL(call.url, window.location.origin));
    const pageRequest = historyRequests.find(url => url.searchParams.get("cursor") === "range-cursor");
    expect(pageRequest?.searchParams.get("from")).toBe("2026-12-01");
    expect(pageRequest?.searchParams.get("to")).toBe("2026-12-18");
  });

  it("does not let a stale history request overwrite a newer filter result", async () => {
    let releaseStaleRequest;
    const { calls } = installApi({ historyHandler: ({ url }) => {
      const from = url.searchParams.get("from");
      if (from === "2026-12-01") return new Promise(resolve => { releaseStaleRequest = () => resolve(response({
        items: [{ id: "stale", completedOn: "2026-12-01", actualDurationMilliseconds: 60000 }], nextCursor: null
      })); });
      if (from === "2026-12-02") return response({
        items: [{ id: "current", completedOn: "2026-12-02", actualDurationMilliseconds: 120000 }], nextCursor: null
      });
      return response({ items: [], nextCursor: null });
    } });
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await act(async () => { await Promise.resolve(); });
    expect(calls.some(call => call.url.includes("from=2026-12-01"))).toBe(true);

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-02" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-02" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(await screen.findByText("2m studied")).toBeTruthy();

    await act(async () => { releaseStaleRequest(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByText("1m studied")).toBeNull();
    expect(screen.getByText("2026-12-02")).toBeTruthy();
  });

  it("requires an explicit recovery choice for an unfinished session", async () => {
    installApi({ current: sessionDto({ actualDurationSeconds: 21, actualDurationMilliseconds: 21000, version: 2, checkpointSequence: 1 }) });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Resume saved session" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Abandon saved session" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start session" })).toBeNull();
  });

  it("abandons an active study session through reset", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    const { calls, getSession, getAbandonmentTransitions } = installApi();
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(getSession().status).toBe("ABANDONED");
    expect(getAbandonmentTransitions()).toBe(1);
    expect(calls.filter(call => call.url.endsWith("/abandon"))).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
  });

  it("safely retries reset after an abandonment response is lost", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    const { calls, getSession, getAbandonmentTransitions } = installApi({ abandonFailureOnce: true, failCurrentReadAfterLostAbandon: true });
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(getSession().status).toBe("ABANDONED");
    expect(screen.getByText("The session could not be ended. The timer and saved session state are preserved; retry reset when connected.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(calls.filter(call => call.url.endsWith("/abandon"))).toHaveLength(2);
    expect(getAbandonmentTransitions()).toBe(1);
    expect(getSession().status).toBe("ABANDONED");
    expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
  });

  it("abandons a recovered unfinished session using recovery discard semantics", async () => {
    const callsAndApi = installApi({ current: sessionDto({ actualDurationMilliseconds: 12000, version: 2, checkpointSequence: 1 }) });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Abandon saved session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const abandonment = callsAndApi.calls.find(call => call.url.endsWith("/abandon"));
    expect(abandonment.body.discardUncheckpointed).toBe(true);
    expect(callsAndApi.getSession().status).toBe("ABANDONED");
    expect(callsAndApi.getAbandonmentTransitions()).toBe(1);
    expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
  });

  it("starts, pauses, resumes, completes, then waits for manual phase selection", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    const { calls, getSession } = installApi();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T08:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(calls.some(call => call.url === "/api/study-sessions" && call.method === "POST")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();

    await act(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Start a break" })).toBeTruthy();
    expect(getSession().status).toBe("COMPLETED");
    expect(screen.getByText("Study session completed and saved. Choose what you would like to do next.")).toBeTruthy();
    expect(calls.filter(call => call.url === "/api/sessions").length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Start a break" }));
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("1 minute remaining in break time");
  });

  it("reconciles a lost completion response through the current-session endpoint", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    const { calls, getSession } = installApi({ completeFailureOnce: true, failCurrentReadAfterLostCompletion: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T08:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Retry completion check" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry completion check" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Start a break" })).toBeTruthy();
    expect(getSession().status).toBe("COMPLETED");
    const completionCalls = calls.filter(call => call.url.endsWith("/complete"));
    expect(completionCalls).toHaveLength(2);
    expect(completionCalls[0].body.expectedVersion).toBe(completionCalls[1].body.expectedVersion);
    expect(calls.some(call => call.url === "/api/study-sessions/current")).toBe(true);
    expect(calls.every(call => call.url !== "/api/sessions")).toBe(true);
  });

  it("reconciles uncertain pause and resume responses before deciding whether to retry", async () => {
    installApi({ pauseFailureOnce: true, resumeFailureOnce: true });
    vi.useFakeTimers();
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("continues from the server-confirmed remaining duration when local time reaches zero early", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    const { calls, getSession } = installApi({ durationNotMetOnce: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T08:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("2 seconds remaining in study session");
    expect(screen.queryByRole("button", { name: "Start a break" })).toBeNull();
    expect(getSession().status).toBe("IN_PROGRESS");
    expect(calls.some(call => call.url.endsWith("/complete"))).toBe(true);
  });

  it("reuses the same checkpoint operation ID after a lost checkpoint response", async () => {
    const { calls, getSession } = installApi({ checkpointFailureOnce: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T08:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const requests = calls.filter(call => call.url.endsWith("/checkpoints"));
    expect(requests).toHaveLength(2);
    expect(requests[0].body.operationId).toBe(requests[1].body.operationId);
    expect(getSession().checkpointSequence).toBe(1);
    expect(getSession().actualDurationMilliseconds).toBe(15000);
  });

  it("does not start another scheduled checkpoint while one is still in progress", async () => {
    const { calls, releaseCheckpoint } = installApi({ holdFirstCheckpoint: true });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T08:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.filter(call => call.url.endsWith("/checkpoints"))).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.filter(call => call.url.endsWith("/checkpoints"))).toHaveLength(1);

    await act(async () => {
      releaseCheckpoint();
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("keeps timer settings and sound preferences in local storage", async () => {
    installApi();
    render(<App />);
    fireEvent.change(screen.getByLabelText("Study minutes"), { target: { value: "40" } });
    fireEvent.change(screen.getByLabelText("Break minutes"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Save timer lengths" }));
    expect(window.localStorage.getItem("studyTimerSettings")).toBe(JSON.stringify({ studyMinutes: 40, breakMinutes: 8 }));
    const soundButton = screen.getByRole("button", { name: "Sound on" });
    fireEvent.click(soundButton);
    expect(window.localStorage.getItem("studyTimerSoundEnabled")).toBe("false");
  });
});
