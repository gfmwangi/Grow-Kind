import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import App from "../src/App.jsx";

function jsonResponse(body, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

function installFetch({ postSession = async () => jsonResponse({ totalSessions: 1, todaySessions: 1 }, true), stats = { totalSessions: 4, todaySessions: 2 } } = {}) {
  const fetchMock = vi.fn(async (url) => {
    if (url.startsWith("/api/stats")) return jsonResponse(stats);
    return postSession();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function completeOneMinuteStudySession() {
  const startButton = screen.getByRole("button", { name: "Start session" });
  fireEvent.click(startButton);
  await act(async () => {
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(250);
  });
}

describe("React study timer", () => {
  it("renders controls and loads the existing session statistics", async () => {
    installFetch();
    render(<App />);

    expect(screen.getByRole("heading", { name: "One thing at a time." })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start session" })).toBeTruthy();
    expect(screen.getByLabelText("Study minutes")).toBeTruthy();
    await screen.findByText("Your totals are stored in a file on the app server.");
    expect(screen.getByText("4")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("supports pause, resume, reset, and manual phase changes", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    installFetch();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00"));
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    await act(async () => {
      vi.setSystemTime(Date.now() + 15_000);
      vi.advanceTimersByTime(250);
    });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));

    await act(async () => {
      vi.setSystemTime(Date.now() + 45_000);
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByText("Study session complete and saved. Choose what you would like to do next.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start a break" })).toBeTruthy();
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("Study session complete");

    fireEvent.click(screen.getByRole("button", { name: "Start a break" }));
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("1 minute remaining in break time");
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    await act(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    expect(screen.getByText("Break complete. Choose what you would like to do next.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start studying" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start studying" }));
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("1 minute remaining in study session");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("1 minute remaining in study session");
  });

  it("saves settings and sound preferences in local storage", () => {
    installFetch();
    render(<App />);

    fireEvent.change(screen.getByLabelText("Study minutes"), { target: { value: "40" } });
    fireEvent.change(screen.getByLabelText("Break minutes"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Save timer lengths" }));
    expect(window.localStorage.getItem("studyTimerSettings")).toBe(JSON.stringify({ studyMinutes: 40, breakMinutes: 8 }));
    expect(screen.getByText("Timer lengths saved. The current timer has been reset.")).toBeTruthy();
    expect(screen.getByRole("timer").getAttribute("aria-label")).toBe("40 minutes remaining in study session");

    const soundButton = screen.getByRole("button", { name: "Sound on" });
    fireEvent.click(soundButton);
    expect(window.localStorage.getItem("studyTimerSoundEnabled")).toBe("false");
  });

  it("offers retry after a failed save and submits a completion at most once successfully", async () => {
    window.localStorage.setItem("studyTimerSettings", JSON.stringify({ studyMinutes: 1, breakMinutes: 1 }));
    let postAttempts = 0;
    let resolveRetry;
    const fetchMock = installFetch({
      postSession: async () => {
        postAttempts += 1;
        if (postAttempts === 1) return jsonResponse({ error: "temporary failure" }, false);
        return new Promise((resolve) => { resolveRetry = resolve; });
      },
      stats: { totalSessions: 0, todaySessions: 0 }
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00"));
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("Your totals are stored in a file on the app server.")).toBeTruthy();

    await completeOneMinuteStudySession();
    await act(async () => { await Promise.resolve(); });
    const retryButton = screen.getByRole("button", { name: "Retry saving" });
    expect(screen.getByText("Study session complete, but it could not be saved. Choose Retry saving or continue.")).toBeTruthy();
    expect(postAttempts).toBe(1);

    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    expect(screen.getByText("Study session complete. Saving your session...")).toBeTruthy();
    expect(postAttempts).toBe(2);
    await act(async () => {
      resolveRetry(jsonResponse({ totalSessions: 1, todaySessions: 1 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Study session complete and saved. Choose what you would like to do next.")).toBeTruthy();
    expect(screen.getAllByText("1")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Retry saving" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
