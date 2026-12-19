import React from "react";

const RING_CIRCUMFERENCE = 2 * Math.PI * 88;

export default function TimerCard({ timer, timerNote, sessionFeedback, completionPending, completionFailed, completionConfirmed, controlsDisabled, recoverySession, recoveryTask, allowStudyTransition, subjects = [], selectedSubjectId = "", tasks = [], selectedTaskId = "", tasksLoading = false, hasMoreTasks = false, associationMessage = "", associationsDisabled = false, onSubjectChange, onTaskChange, onLoadMoreTasks, onToggle, onReset, onContinue, onRetryComplete, onRecover, onAbandon }) {
  const phaseName = timer.phase === "study" ? "Study session" : "Break time";
  const phaseComplete = Boolean(timer.completion) && (timer.completion.phase === "break" || completionConfirmed);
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
        <span className="phase-badge">{phaseComplete ? `${phaseName} complete` : phaseName}</span>
      </div>

      <div className="session-associations">
        <label>
          Subject
          <select value={selectedSubjectId} onChange={event => onSubjectChange?.(event.target.value)} disabled={associationsDisabled}>
            <option value="">No subject</option>
            {subjects.map(subject => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
          </select>
        </label>
        <label>
          Task (optional)
          <select value={selectedTaskId} onChange={event => onTaskChange?.(event.target.value)} disabled={associationsDisabled || !selectedSubjectId || tasksLoading}>
            <option value="">No task</option>
            {recoveryTask && <option value={recoveryTask.id}>{recoveryTask.title}</option>}
            {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
          </select>
        </label>
        {hasMoreTasks && <button className="button button-secondary" type="button" onClick={onLoadMoreTasks} disabled={tasksLoading || associationsDisabled}>{tasksLoading ? "Loading tasks..." : "Load more tasks"}</button>}
        {associationMessage && <p className="association-message" role="status">{associationMessage}</p>}
      </div>

      <div
        className="timer-display"
        role="timer"
        aria-label={phaseComplete ? `${phaseName} complete` : `${formatSpokenTime(timer.remainingSeconds)} remaining in ${phaseName.toLowerCase()}`}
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
            {phaseComplete
              ? `${phaseName} complete`
              : completionPending
                ? "Confirming saved study time"
                : completionFailed
                  ? "Completion needs retry"
              : timer.isRunning
                ? timer.phase === "study" ? "Stay with this task" : "Take a moment to recharge"
                : timer.hasStarted ? "Timer paused" : "Ready when you are"}
          </span>
        </div>
      </div>

      <div className="timer-controls">
        {!phaseComplete && !completionPending && !completionFailed && !recoverySession && (
          <button className="button button-primary" type="button" onClick={onToggle} disabled={controlsDisabled}>
            {timer.isRunning ? "Pause" : timer.hasStarted ? "Resume" : "Start session"}
          </button>
        )}
        {!recoverySession && <button className="button button-secondary" type="button" onClick={onReset} disabled={controlsDisabled}>Reset</button>}
      </div>

      {recoverySession && (
        <div className="timer-controls completion-actions">
          <button className="button button-primary" type="button" onClick={onRecover} disabled={controlsDisabled}>Resume saved session</button>
          <button className="button button-secondary" type="button" onClick={onAbandon} disabled={controlsDisabled}>Abandon saved session</button>
        </div>
      )}

      {phaseComplete && (
        <div className="timer-controls completion-actions">
          {allowStudyTransition && <button className="button button-primary" type="button" onClick={() => onContinue(timer.completion.phase === "study" ? "break" : "study")} disabled={controlsDisabled}>
            {timer.completion.phase === "study" ? "Start a break" : "Start studying"}
          </button>}
          {allowStudyTransition && <button className="button button-secondary" type="button" onClick={() => onContinue(timer.completion.phase)} disabled={controlsDisabled}>
            {timer.completion.phase === "study" ? "Study again" : "Take another break"}
          </button>}
        </div>
      )}

      {completionFailed && (
        <div className="timer-controls completion-actions">
          <button className="button button-secondary retry-save" type="button" onClick={onRetryComplete} disabled={controlsDisabled}>Retry completion check</button>
        </div>
      )}

      <p className="timer-note" role="status" aria-live="polite">{timerNote}</p>
      {sessionFeedback && <p className="timer-note" role="status" aria-live="polite">{sessionFeedback}</p>}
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
