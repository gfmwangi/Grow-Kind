import React, { useCallback, useEffect, useRef, useState } from "react";
import "../timer-core.js";
import "../session-api.js";
import SettingsCard from "./components/SettingsCard.jsx";
import StatsCard from "./components/StatsCard.jsx";
import SessionHistoryCard from "./components/SessionHistoryCard.jsx";
import TimerCard from "./components/TimerCard.jsx";
import AuthCard from "./components/AuthCard.jsx";
import useStudySession from "./use-study-session.js";

const SETTINGS_KEY = "studyTimerSettings";
const SOUND_KEY = "studyTimerSoundEnabled";
const { createTimerState, startTimer, advanceTimer, pauseTimer, startNextPhase, resetTimer } = window.GrowKindTimer;

function clampNumber(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum && number <= maximum ? number : fallback;
}

function loadSettings() {
  try {
    const savedSettings = JSON.parse(window.localStorage.getItem(SETTINGS_KEY));
    return {
      studyMinutes: clampNumber(savedSettings?.studyMinutes, 25, 1, 180),
      breakMinutes: clampNumber(savedSettings?.breakMinutes, 5, 1, 60)
    };
  } catch (error) {
    return { studyMinutes: 25, breakMinutes: 5 };
  }
}

function getLocalDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export default function App() {
  const [auth, setAuth] = useState({ status: "loading", user: null });
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [settings, setSettings] = useState(loadSettings);
  const [studyDraft, setStudyDraft] = useState(settings.studyMinutes);
  const [breakDraft, setBreakDraft] = useState(settings.breakMinutes);
  const [soundEnabled, setSoundEnabled] = useState(() => window.localStorage.getItem(SOUND_KEY) !== "false");
  const [settingsMessage, setSettingsMessage] = useState("");
  const [stats, setStats] = useState({ totalSessions: 0, todaySessions: 0 });
  const [statsMessage, setStatsMessage] = useState("Loading totals...");
  const [timerNote, setTimerNote] = useState(() => getStudyBreakMessage(loadSettings().breakMinutes));
  const studySession = useStudySession(auth.status === "authenticated");
  const [subjects, setSubjects] = useState([]);
  const [selectedSubjectId, setSelectedSubjectId] = useState("");
  const [tasks, setTasks] = useState([]);
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [tasksCursor, setTasksCursor] = useState(null);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [associationMessage, setAssociationMessage] = useState("");
  const taskRequestVersion = useRef(0);
  const [completionPending, setCompletionPending] = useState(false);
  const [completionFailed, setCompletionFailed] = useState(false);
  const [timer, setTimer] = useState(() => createTimerState(settings));
  const timerRef = useRef(timer);
  const completionHandlerRef = useRef(null);
  const audioContext = useRef(null);
  const actionPending = useRef(false);
  const initializedSessionId = useRef(null);

  useEffect(() => {
    let mounted = true;
    setAuth({ status: "loading", user: null });
    window.GrowKindSessionApi.getAuthenticationSession()
      .then(result => {
        if (!mounted) return;
        setAuth(result.authenticated
          ? { status: "authenticated", user: result.user }
          : { status: "unauthenticated", user: null });
      })
      .catch(() => { if (mounted) setAuth({ status: "error", user: null }); });
    return () => { mounted = false; };
  }, [bootstrapAttempt]);

  useEffect(() => {
    const expired = () => setAuth({ status: "unauthenticated", user: null });
    window.addEventListener("growkind:auth-expired", expired);
    return () => window.removeEventListener("growkind:auth-expired", expired);
  }, []);

  const loadProgress = useCallback(async () => {
    try {
      const today = getLocalDateKey();
      const loadedStats = await window.GrowKindSessionApi.getStudyStatistics({
        from: today, to: today
      });
      setStats(loadedStats);
      setStatsMessage("Personal totals include completed study sessions linked to your account. Shared legacy aggregate totals are excluded; study time uses recorded PostgreSQL session durations.");
    } catch {
      setStatsMessage("Could not load progress. Check that the statistics service is available.");
    }
  }, []);

  useEffect(() => {
    if (auth.status !== "authenticated") return undefined;
    let mounted = true;
    window.GrowKindSessionApi.getSubjects()
      .then(result => { if (mounted) setSubjects(result.items); })
      .catch(() => { if (mounted) setAssociationMessage("Subjects are unavailable. You can still study without an association."); });
    return () => { mounted = false; };
  }, [auth.status]);

  useEffect(() => {
    if (!studySession.recoveryRequired || !studySession.session) return;
    setSelectedSubjectId(studySession.session.subjectId || "");
    setSelectedTaskId(studySession.session.taskId || "");
  }, [studySession.recoveryRequired, studySession.session?.id]);

  useEffect(() => {
    const requestVersion = ++taskRequestVersion.current;
    setTasks([]);
    setTasksCursor(null);
    setSelectedTaskId(current => current && selectedSubjectId ? current : "");
    if (!selectedSubjectId) {
      setTasksLoading(false);
      return undefined;
    }
    setTasksLoading(true);
    setAssociationMessage("");
    window.GrowKindSessionApi.getSubjectTasks(selectedSubjectId)
      .then(page => {
        if (requestVersion !== taskRequestVersion.current) return;
        setTasks(page.items);
        setTasksCursor(page.nextCursor);
      })
      .catch(() => {
        if (requestVersion === taskRequestVersion.current) setAssociationMessage("Tasks for this subject could not be loaded.");
      })
      .finally(() => { if (requestVersion === taskRequestVersion.current) setTasksLoading(false); });
    return () => { taskRequestVersion.current += 1; };
  }, [selectedSubjectId]);

  async function loadMoreTasks() {
    if (!selectedSubjectId || !tasksCursor || tasksLoading) return;
    const subjectId = selectedSubjectId;
    const requestVersion = taskRequestVersion.current;
    setTasksLoading(true);
    try {
      const page = await window.GrowKindSessionApi.getSubjectTasks(subjectId, { cursor: tasksCursor });
      if (requestVersion !== taskRequestVersion.current || subjectId !== selectedSubjectId) return;
      setTasks(current => [...current, ...page.items]);
      setTasksCursor(page.nextCursor);
    } catch {
      if (requestVersion === taskRequestVersion.current) setAssociationMessage("More tasks could not be loaded. Try again.");
    } finally {
      if (requestVersion === taskRequestVersion.current) setTasksLoading(false);
    }
  }

  function selectedAssociations() {
    return {
      subjectId: selectedSubjectId || null,
      taskId: selectedSubjectId && selectedTaskId ? selectedTaskId : null
    };
  }

  timerRef.current = timer;

  const notifyPhaseComplete = useCallback((completion) => {
    if (soundEnabled) void playNotification(audioContext);
    void completionHandlerRef.current?.(completion);
  }, [soundEnabled]);

  const refreshTimer = useCallback(() => setTimer({ ...timerRef.current }), []);

  useEffect(() => {
    if (!timer.isRunning) return undefined;
    const intervalId = window.setInterval(() => {
      if (actionPending.current) return;
      const completion = advanceTimer(timerRef.current, Date.now());
      refreshTimer();
      if (completion) notifyPhaseComplete(completion);
    }, 250);
    return () => window.clearInterval(intervalId);
  }, [timer.isRunning, timer.endTime, refreshTimer, notifyPhaseComplete]);

  useEffect(() => {
    document.body.dataset.phase = timer.phase;
  }, [timer.phase]);

  useEffect(() => {
    const current = studySession.session;
    if (!studySession.ready || !studySession.recoveryRequired || !current || initializedSessionId.current === current.id) return;
    initializedSessionId.current = current.id;
    const planned = current.plannedDurationSeconds;
    const confirmedMs = current.actualDurationMilliseconds;
    const remaining = Math.max(0, Math.ceil((planned * 1000 - confirmedMs) / 1000));
    setTimer((previous) => ({
      ...previous,
      phase: "study",
      phaseLengthSeconds: planned,
      remainingSeconds: remaining,
      isRunning: false,
      hasStarted: true,
      endTime: null,
      completion: null
    }));
    setTimerNote("An unfinished session was found. Choose whether to resume or abandon it.");
  }, [studySession.ready, studySession.recoveryRequired, studySession.session]);

  completionHandlerRef.current = async (completion) => {
    if (completion.phase === "study") {
      setCompletionPending(true);
      setTimerNote("Timer reached zero. Confirming active study time with the server...");
      try {
        const result = await studySession.complete(getLocalDateKey());
        if (result.durationNotMet) {
          setCompletionFailed(false);
          const current = timerRef.current;
          current.completion = null;
          current.remainingSeconds = Math.max(1, Math.ceil(result.remainingMilliseconds / 1000));
          current.phaseLengthSeconds = Math.max(current.phaseLengthSeconds, current.remainingSeconds);
          current.isRunning = false;
          current.hasStarted = true;
          current.endTime = null;
          if (startTimer(current, Date.now())) refreshTimer();
          setTimerNote("The server has not yet confirmed the planned duration. The timer has resumed from the confirmed remaining time.");
          return;
        }
        setCompletionFailed(false);
        setTimerNote("Study session completed and saved. Choose what you would like to do next.");
        void loadProgress();
      } catch (error) {
        setCompletionFailed(true);
        setTimerNote("Completion could not be confirmed. Your last saved session state is preserved. Retry by starting the completion check again.");
      } finally { setCompletionPending(false); }
    } else {
      setTimerNote("Break complete. Choose what you would like to do next.");
    }
  };

  useEffect(() => { if (auth.status === "authenticated") void loadProgress(); }, [auth.status, loadProgress]);

  async function handleLogout() {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      await window.GrowKindSessionApi.logout();
    } catch {
      // Clear client state even when the server cannot confirm revocation.
    } finally {
      initializedSessionId.current = null;
      setAuth({ status: "unauthenticated", user: null });
      setLogoutBusy(false);
    }
  }

  async function toggleTimer() {
    if (!studySession.ready || studySession.busy || actionPending.current || completionPending) return;
    const currentTimer = timerRef.current;
    if (currentTimer.isRunning) {
      if (currentTimer.phase === "study" && studySession.session?.status === "IN_PROGRESS") {
        actionPending.current = true;
        setTimerNote("Saving pause...");
        try {
          const paused = await studySession.pause();
          const completion = pauseTimer(currentTimer, Date.now());
          currentTimer.phaseLengthSeconds = paused.plannedDurationSeconds;
          currentTimer.remainingSeconds = Math.max(0, Math.ceil((paused.plannedDurationSeconds * 1000 - paused.actualDurationMilliseconds) / 1000));
          if (completion) currentTimer.completion = null;
          refreshTimer();
          setTimerNote("Study session paused and saved.");
        } catch (error) {
          setTimerNote("Pause was not confirmed. The timer and last saved session state are preserved; try again.");
        } finally { actionPending.current = false; }
      } else {
        const completion = pauseTimer(currentTimer, Date.now());
        refreshTimer();
        if (completion) notifyPhaseComplete(completion);
      }
      return;
    }
    if (currentTimer.phase === "study") {
      actionPending.current = true;
      const resumingStudy = studySession.session?.status === "IN_PROGRESS";
      setTimerNote(resumingStudy ? "Saving resume..." : "Saving study session...");
      try {
        if (resumingStudy) {
          const resumed = await studySession.resume(false);
          initializedSessionId.current = resumed.id;
        } else {
          const created = await studySession.start(currentTimer.phaseLengthSeconds, selectedAssociations());
          initializedSessionId.current = created.id;
        }
        if (startTimer(currentTimer, Date.now())) {
          if (soundEnabled) prepareAudio(audioContext);
          refreshTimer();
          setTimerNote(resumingStudy ? "Study session resumed and saved." : "Study session started. Stay with this task.");
        } else if (currentTimer.remainingSeconds <= 0) {
          requestCompletedPhase(currentTimer);
        }
      } catch (error) {
        setTimerNote("The study session was not started because the server could not confirm it. Retry when connected.");
      } finally { actionPending.current = false; }
    } else if (startTimer(currentTimer, Date.now())) {
      if (soundEnabled) prepareAudio(audioContext);
      refreshTimer();
    }
  }

  async function resetCurrentTimer() {
    if (studySession.busy || actionPending.current) return;
    if (studySession.session?.status === "IN_PROGRESS") {
      actionPending.current = true;
      setTimerNote("Saving the decision to end this study session...");
      try {
        await studySession.abandon(false);
        initializedSessionId.current = null;
      } catch (error) {
        setTimerNote("The session could not be ended. The timer and saved session state are preserved; retry reset when connected.");
        return;
      } finally { actionPending.current = false; }
    }
    resetTimer(timerRef.current, settings.studyMinutes, settings.breakMinutes);
    setCompletionFailed(false);
    setTimerNote(getStudyBreakMessage(settings.breakMinutes));
    refreshTimer();
  }

  async function continueWithPhase(phase) {
    if (studySession.busy || completionPending || actionPending.current) return;
    const current = timerRef.current;
    if (phase === "study") {
      actionPending.current = true;
      try {
        setTimerNote("Saving the next study session...");
        const created = await studySession.start(settings.studyMinutes * 60, selectedAssociations());
        initializedSessionId.current = created.id;
        resetTimer(current, settings.studyMinutes, settings.breakMinutes);
        setCompletionFailed(false);
        if (!startTimer(current, Date.now())) return;
        if (soundEnabled) prepareAudio(audioContext);
        setTimerNote("Study session started. Stay with this task.");
        refreshTimer();
      } catch (error) {
        setTimerNote("The next study session was not started because the server could not confirm it.");
      } finally { actionPending.current = false; }
      return;
    }
    if (!startNextPhase(current, phase, Date.now())) return;
    if (soundEnabled) prepareAudio(audioContext);
    setTimerNote("Break started. Take a moment to recharge.");
    refreshTimer();
  }

  function saveSettings(event) {
    event.preventDefault();
    const studyMinutes = Number(studyDraft);
    const breakMinutes = Number(breakDraft);
    if (!Number.isInteger(studyMinutes) || studyMinutes < 1 || studyMinutes > 180) return;
    if (!Number.isInteger(breakMinutes) || breakMinutes < 1 || breakMinutes > 60) return;

    const nextSettings = { studyMinutes, breakMinutes };
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
    setSettings(nextSettings);
    if (!studySession.session && !timerRef.current.isRunning && !timerRef.current.completion) {
      resetTimer(timerRef.current, studyMinutes, breakMinutes);
      setCompletionFailed(false);
      refreshTimer();
      setTimerNote(getStudyBreakMessage(breakMinutes));
      setSettingsMessage("Timer lengths saved. The ready timer has been updated.");
    } else {
      setSettingsMessage("Timer lengths saved. They will apply to the next study or break phase.");
    }
  }

  function toggleSound() {
    const nextSoundEnabled = !soundEnabled;
    setSoundEnabled(nextSoundEnabled);
    window.localStorage.setItem(SOUND_KEY, String(nextSoundEnabled));
    if (nextSoundEnabled) prepareAudio(audioContext);
  }

  function requestCompletedPhase(currentTimer) {
    currentTimer.isRunning = false;
    currentTimer.endTime = null;
    currentTimer.remainingSeconds = 0;
    currentTimer.completionSequence += 1;
    currentTimer.completion = { id: currentTimer.completionSequence, phase: currentTimer.phase };
    refreshTimer();
    notifyPhaseComplete(currentTimer.completion);
  }

  if (auth.status !== "authenticated") {
    if (auth.status === "loading") {
      return <main className="auth-shell"><p role="status">Checking your sign-in session...</p></main>;
    }
    return <AuthCard
      bootstrapError={auth.status === "error"}
      onRetry={() => setBootstrapAttempt(value => value + 1)}
      onAuthenticated={user => setAuth({ status: "authenticated", user })}
    />;
  }

  const completion = timer.completion;
  const serverCompleted = studySession.session?.status === "COMPLETED";
  const visibleTimer = completionPending ? { ...timer, completion: null } : timer;
  const recoverySession = studySession.ready && studySession.recoveryRequired
    && studySession.session?.status === "IN_PROGRESS" && !completion
    ? studySession.session : null;
  const recoveryTask = recoverySession?.taskId && !tasks.some(task => task.id === recoverySession.taskId)
    ? { id: recoverySession.taskId, title: recoverySession.taskTitleAtStart || "Saved task" }
    : null;

  return (
    <div className="page-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Study Timer home">
          <span className="brand-name">Study Timer</span>
        </a>
        <div className="account-controls">
          <span className="account-email">{auth.user?.email}</span>
          <button className="button button-secondary logout-button" type="button" onClick={handleLogout} disabled={logoutBusy}>
            {logoutBusy ? "Signing out..." : "Sign out"}
          </button>
        </div>
      </header>

      <main>
        <section className="intro" aria-labelledby="page-title">
          <div>
            <p className="eyebrow" />
            <h1 id="page-title">Make time for focus.</h1>
            <p className="intro-copy" />
          </div>
          <button className="sound-button" type="button" aria-pressed={soundEnabled} onClick={toggleSound}>
            <span>{soundEnabled ? "Sound on" : "Sound off"}</span>
          </button>
        </section>

        <div className="workspace">
          <TimerCard
            timer={visibleTimer}
            timerNote={timerNote}
            completionPending={completionPending}
            completionFailed={completionFailed}
            completionConfirmed={serverCompleted}
            controlsDisabled={!studySession.ready || studySession.busy || actionPending.current}
            recoverySession={recoverySession}
            recoveryTask={recoveryTask}
            onToggle={toggleTimer}
            onReset={resetCurrentTimer}
            onContinue={continueWithPhase}
            onRecover={() => {
              actionPending.current = true;
              setTimerNote("Saving your recovery choice...");
              void studySession.resume(Boolean(studySession.session?.activeSegmentStartedAt)).then((resumed) => {
                const active = timerRef.current;
                initializedSessionId.current = resumed.id;
                active.phaseLengthSeconds = resumed.plannedDurationSeconds;
                active.remainingSeconds = Math.max(0, Math.ceil((resumed.plannedDurationSeconds * 1000 - resumed.actualDurationMilliseconds) / 1000));
                active.hasStarted = true;
                if (active.remainingSeconds <= 0) {
                  requestCompletedPhase(active);
                } else {
                  startTimer(active, Date.now());
                  refreshTimer();
                  setTimerNote("Study session resumed from server-confirmed progress.");
                }
              }).catch(() => setTimerNote("Could not resume the saved session. Retry when connected."))
                .finally(() => { actionPending.current = false; });
            }}
            onAbandon={async () => {
              setTimerNote("Saving your decision to abandon the session...");
              try {
                await studySession.abandon(Boolean(studySession.session?.activeSegmentStartedAt));
                initializedSessionId.current = null;
                resetTimer(timerRef.current, settings.studyMinutes, settings.breakMinutes);
                setTimerNote("Saved study session abandoned. You can start again when ready.");
                refreshTimer();
              } catch (error) { setTimerNote("Could not abandon the saved session. Its last confirmed state is preserved."); }
            }}
            onRetryComplete={() => {
              const pending = timerRef.current.completion;
              if (pending?.phase === "study" && !completionPending) void completionHandlerRef.current?.(pending);
            }}
            sessionFeedback={studySession.message.startsWith("Saving study-time checkpoint") || studySession.message.startsWith("Study time checkpoint") ? studySession.message : ""}
            allowStudyTransition={completion?.phase !== "study" || serverCompleted}
            subjects={subjects}
            selectedSubjectId={selectedSubjectId}
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            tasksLoading={tasksLoading}
            hasMoreTasks={Boolean(tasksCursor)}
            associationMessage={associationMessage}
            associationsDisabled={studySession.session?.status === "IN_PROGRESS" || studySession.busy || actionPending.current}
            onSubjectChange={value => { setSelectedSubjectId(value); setSelectedTaskId(""); }}
            onTaskChange={setSelectedTaskId}
            onLoadMoreTasks={loadMoreTasks}
          />
          <aside className="side-column" aria-label="Session details and timer settings">
            <StatsCard stats={stats} message={statsMessage} />
            <SessionHistoryCard />
            <SettingsCard
              studyMinutes={studyDraft}
              breakMinutes={breakDraft}
              onStudyChange={(event) => setStudyDraft(event.target.value)}
              onBreakChange={(event) => setBreakDraft(event.target.value)}
              onSave={saveSettings}
              message={settingsMessage}
            />
          </aside>
        </div>

        <footer className="page-footer">
          <span>Focus at your own pace.</span>
          <span>Study, pause, reset, repeat.</span>
        </footer>
      </main>
    </div>
  );
}

function getStudyBreakMessage(breakMinutes) {
  return `A study session is followed by a ${breakMinutes}-minute break.`;
}

function prepareAudio(audioContext) {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioContext.current) audioContext.current = new AudioContextClass();
    if (audioContext.current.state === "suspended") {
      void audioContext.current.resume().catch(() => {});
    }
  } catch (error) {
    // The timer remains usable when browser audio is unavailable.
  }
}

async function playNotification(audioContext) {
  try {
    prepareAudio(audioContext);
    if (!audioContext.current) return;
    const context = audioContext.current;
    if (context.state === "suspended") await context.resume();

    const oscillator = context.createOscillator();
    const volume = context.createGain();
    const now = context.currentTime;
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(660, now);
    oscillator.frequency.setValueAtTime(880, now + 0.16);
    volume.gain.setValueAtTime(0.0001, now);
    volume.gain.exponentialRampToValueAtTime(0.14, now + 0.025);
    volume.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);
    oscillator.connect(volume);
    volume.connect(context.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.44);
  } catch (error) {
    // The timer remains usable when browser audio is unavailable.
  }
}
