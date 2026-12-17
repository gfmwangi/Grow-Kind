import React from "react";

const RING_CIRCUMFERENCE = 2 * Math.PI * 88;

export default function TimerCard({ timer, timerNote, retryVisible, onToggle, onReset, onContinue, onRetry }) {
  const phaseName = timer.phase === "study" ? "Study session" : "Break time";
  const progress = timer.phaseLengthSeconds > 0
    ? timer.remainingSeconds / timer.phaseLengthSeconds
    : 0;
  const ringOffset = RING_CIRCUMFERENCE * (1 - progress);
  const formattedTime = formatTime(timer.remainingSeconds);

  return (
    <section className="timer-card" aria-labelledby="timer-heading">
      <div className="timer-card-header">
        <div>
          <p className="eyebrow">FOCUS CYCLE</p>
          <h2 id="timer-heading">One thing at a time.</h2>
        </div>
        <span className="phase-badge">{timer.completion ? `${phaseName} complete` : phaseName}</span>
      </div>

      <div
        className="timer-display"
        role="timer"
        aria-label={timer.completion ? `${phaseName} complete` : `${formatSpokenTime(timer.remainingSeconds)} remaining in ${phaseName.toLowerCase()}`}
        aria-live="off"
      >
        <svg className="progress-ring" viewBox="0 0 200 200" aria-hidden="true">
          <circle className="progress-ring-track" cx="100" cy="100" r="88" />
          <circle
            className="progress-ring-value"
            cx="100"
            cy="100"
            r="88"
            style={{ strokeDasharray: RING_CIRCUMFERENCE, strokeDashoffset: ringOffset }}
          />
        </svg>
        <div className="timer-readout">
          <span className="timer-time">{formattedTime}</span>
          <span className="timer-caption">
            {timer.completion
              ? `${phaseName} complete`
              : timer.isRunning
                ? timer.phase === "study" ? "Stay with this task" : "Take a moment to recharge"
                : timer.hasStarted ? "Timer paused" : "Ready when you are"}
          </span>
        </div>
      </div>

      <div className="timer-controls">
        {!timer.completion && (
          <button className="button button-primary" type="button" onClick={onToggle}>
            {timer.isRunning ? "Pause" : timer.hasStarted ? "Resume" : "Start session"}
          </button>
        )}
        <button className="button button-secondary" type="button" onClick={onReset}>Reset</button>
      </div>

      {timer.completion && (
        <div className="timer-controls completion-actions">
          <button className="button button-primary" type="button" onClick={() => onContinue(timer.completion.phase === "study" ? "break" : "study")}>
            {timer.completion.phase === "study" ? "Start a break" : "Start studying"}
          </button>
          <button className="button button-secondary" type="button" onClick={() => onContinue(timer.completion.phase)}>
            {timer.completion.phase === "study" ? "Study again" : "Take another break"}
          </button>
          {retryVisible && (
            <button className="button button-secondary retry-save" type="button" onClick={onRetry}>
              Retry saving
            </button>
          )}
        </div>
      )}

      <p className="timer-note" role="status" aria-live="polite">{timerNote}</p>
    </section>
  );
}

function formatTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatSpokenTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds} seconds`;
  if (seconds === 0) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${minutes} minutes and ${seconds} seconds`;
}
