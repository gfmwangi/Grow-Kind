"use strict";

(function exposeTimerCore(root, createCore) {
  const timerCore = createCore();
  if (typeof module === "object" && module.exports) {
    module.exports = timerCore;
  } else {
    root.GrowKindTimer = timerCore;
  }
})(globalThis, function createTimerCore() {
  function createTimerState({ studyMinutes, breakMinutes }) {
    return {
      studyMinutes,
      breakMinutes,
      phase: "study",
      remainingSeconds: studyMinutes * 60,
      phaseLengthSeconds: studyMinutes * 60,
      isRunning: false,
      hasStarted: false,
      endTime: null,
      completion: null,
      completionSequence: 0
    };
  }

  function startTimer(timer, now) {
    if (timer.isRunning || timer.completion || timer.remainingSeconds <= 0) return false;
    timer.isRunning = true;
    timer.hasStarted = true;
    timer.endTime = now + timer.remainingSeconds * 1000;
    return true;
  }

  function advanceTimer(timer, now) {
    if (!timer.isRunning) return null;

    const secondsLeft = Math.ceil((timer.endTime - now) / 1000);
    if (secondsLeft <= 0) {
      timer.remainingSeconds = 0;
      timer.isRunning = false;
      timer.endTime = null;
      timer.completionSequence += 1;
      timer.completion = { id: timer.completionSequence, phase: timer.phase };
      return timer.completion;
    }

    timer.remainingSeconds = secondsLeft;
    return null;
  }

  function pauseTimer(timer, now) {
    const completion = advanceTimer(timer, now);
    if (completion) return completion;
    if (!timer.isRunning) return null;

    timer.isRunning = false;
    timer.endTime = null;
    return null;
  }

  function startNextPhase(timer, phase, now) {
    if (timer.isRunning || !timer.completion || !["study", "break"].includes(phase)) return false;

    timer.phase = phase;
    timer.phaseLengthSeconds = (phase === "study" ? timer.studyMinutes : timer.breakMinutes) * 60;
    timer.remainingSeconds = timer.phaseLengthSeconds;
    timer.hasStarted = false;
    timer.completion = null;
    return startTimer(timer, now);
  }

  function resetTimer(timer, studyMinutes = timer.studyMinutes, breakMinutes = timer.breakMinutes) {
    timer.studyMinutes = studyMinutes;
    timer.breakMinutes = breakMinutes;
    timer.phase = "study";
    timer.phaseLengthSeconds = studyMinutes * 60;
    timer.remainingSeconds = timer.phaseLengthSeconds;
    timer.isRunning = false;
    timer.hasStarted = false;
    timer.endTime = null;
    timer.completion = null;
  }

  function createSubmissionGuard() {
    const inFlight = new Set();
    const submitted = new Set();
    return {
      begin(completion) {
        if (
          !completion ||
          completion.phase !== "study" ||
          inFlight.has(completion.id) ||
          submitted.has(completion.id)
        ) {
          return false;
        }
        inFlight.add(completion.id);
        return true;
      },
      finish(completion, succeeded) {
        if (!completion || !inFlight.delete(completion.id)) return false;
        if (succeeded) submitted.add(completion.id);
        return true;
      }
    };
  }

  return { createTimerState, startTimer, advanceTimer, pauseTimer, startNextPhase, resetTimer, createSubmissionGuard };
});
