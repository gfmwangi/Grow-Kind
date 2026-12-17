"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  advanceTimer,
  createSubmissionGuard,
  createTimerState,
  pauseTimer,
  resetTimer,
  startNextPhase,
  startTimer
} = require("../timer-core");
const { postCompletedSession } = require("../session-api");

function createOneMinuteTimer() {
  return createTimerState({ studyMinutes: 1, breakMinutes: 1 });
}

test("starting begins a timer once and sets an end timestamp", () => {
  const timer = createOneMinuteTimer();
  assert.equal(startTimer(timer, 1000), true);
  assert.equal(timer.isRunning, true);
  assert.equal(timer.endTime, 61000);
  assert.equal(startTimer(timer, 2000), false);
  assert.equal(timer.endTime, 61000);
});

test("pause preserves remaining time and resume uses a new end timestamp", () => {
  const timer = createOneMinuteTimer();
  startTimer(timer, 1000);
  assert.equal(pauseTimer(timer, 16200), null);
  assert.equal(timer.isRunning, false);
  assert.equal(timer.remainingSeconds, 45);

  assert.equal(startTimer(timer, 20000), true);
  assert.equal(timer.endTime, 65000);
  assert.equal(advanceTimer(timer, 20500), null);
  assert.equal(timer.remainingSeconds, 45);
});

test("study completion stops at zero and remains in the completed phase", () => {
  const timer = createOneMinuteTimer();
  startTimer(timer, 1000);
  const completion = advanceTimer(timer, 61001);

  assert.deepEqual(completion, { id: 1, phase: "study" });
  assert.equal(timer.phase, "study");
  assert.equal(timer.remainingSeconds, 0);
  assert.equal(timer.isRunning, false);
  assert.equal(timer.completion, completion);
  assert.equal(advanceTimer(timer, 62000), null);
});

test("no phase starts automatically; a completed phase waits for explicit selection", () => {
  const timer = createOneMinuteTimer();
  startTimer(timer, 0);
  advanceTimer(timer, 60000);

  assert.equal(timer.phase, "study");
  assert.equal(timer.isRunning, false);
  assert.equal(timer.completion.phase, "study");
  assert.equal(startNextPhase(timer, "break", 60001), true);
  assert.equal(timer.phase, "break");
  assert.equal(timer.isRunning, true);
  assert.equal(timer.remainingSeconds, 60);
  assert.equal(timer.completion, null);
});

test("break completion stops and can only continue after explicit selection", () => {
  const timer = createOneMinuteTimer();
  startTimer(timer, 0);
  advanceTimer(timer, 60000);
  startNextPhase(timer, "break", 61000);
  const completion = advanceTimer(timer, 121000);

  assert.deepEqual(completion, { id: 2, phase: "break" });
  assert.equal(timer.phase, "break");
  assert.equal(timer.isRunning, false);
  assert.equal(timer.remainingSeconds, 0);
  assert.equal(startTimer(timer, 121001), false);
  assert.equal(startNextPhase(timer, "study", 121001), true);
  assert.equal(timer.phase, "study");
});

test("reset clears completion and an incomplete study does not complete", () => {
  const timer = createOneMinuteTimer();
  const claimStudyCompletion = createSubmissionGuard();
  let completedSessions = 0;
  startTimer(timer, 1000);
  assert.equal(advanceTimer(timer, 2000), null);
  resetTimer(timer);

  assert.equal(timer.phase, "study");
  assert.equal(timer.remainingSeconds, 60);
  assert.equal(timer.isRunning, false);
  assert.equal(timer.completion, null);
  assert.equal(advanceTimer(timer, 999999), null);
  if (claimStudyCompletion.begin(timer.completion)) completedSessions += 1;
  assert.equal(completedSessions, 0);
});

test("reset applies updated configured durations", () => {
  const timer = createOneMinuteTimer();
  resetTimer(timer, 2, 3);
  assert.equal(timer.remainingSeconds, 120);
  assert.equal(timer.phaseLengthSeconds, 120);
  assert.equal(timer.studyMinutes, 2);
  assert.equal(timer.breakMinutes, 3);
});

test("failed study submission can retry and only one successful submission is counted", async () => {
  const submissions = createSubmissionGuard();
  let successfulSessions = 0;
  const submit = async (completion, fetchImpl) => {
    if (!submissions.begin(completion)) return false;
    try {
      await postCompletedSession("2026-12-17", fetchImpl);
      submissions.finish(completion, true);
      successfulSessions += 1;
      return true;
    } catch (error) {
      submissions.finish(completion, false);
      throw error;
    }
  };
  const failedStudyCompletion = { id: 1, phase: "study" };

  await assert.rejects(
    submit(failedStudyCompletion, async () => ({ ok: false })),
    /Could not save the completed session/
  );
  assert.equal(successfulSessions, 0);
  assert.equal(await submit(failedStudyCompletion, async () => ({ ok: true, json: async () => ({ totalSessions: 1, todaySessions: 1 }) })), true);
  assert.equal(successfulSessions, 1);
  assert.equal(await submit(failedStudyCompletion, async () => ({ ok: true, json: async () => ({ totalSessions: 2, todaySessions: 2 }) })), false);
  assert.equal(await submit({ id: 2, phase: "break" }, async () => ({ ok: true, json: async () => ({}) })), false);
  assert.equal(await submit({ id: 2, phase: "study" }, async () => ({ ok: true, json: async () => ({}) })), true);
  assert.equal(successfulSessions, 2);
});

test("simultaneous submissions of the same completion are prevented", async () => {
  const submissions = createSubmissionGuard();
  const completion = { id: 7, phase: "study" };
  let releaseRequest;
  let requests = 0;
  const fetchImpl = () => {
    requests += 1;
    return new Promise((resolve) => { releaseRequest = () => resolve({ ok: true, json: async () => ({ totalSessions: 1, todaySessions: 1 }) }); });
  };
  const submit = async () => {
    if (!submissions.begin(completion)) return false;
    try {
      await postCompletedSession("2026-12-17", fetchImpl);
      submissions.finish(completion, true);
      return true;
    } catch (error) {
      submissions.finish(completion, false);
      throw error;
    }
  };

  const firstSubmission = submit();
  assert.equal(await submit(), false);
  assert.equal(requests, 1);
  releaseRequest();
  assert.equal(await firstSubmission, true);
  assert.equal(await submit(), false);
  assert.equal(requests, 1);
});
