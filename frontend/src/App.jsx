import React, { useCallback, useEffect, useRef, useState } from "react";
import "../timer-core.js";
import "../session-api.js";
import SettingsCard from "./components/SettingsCard.jsx";
import StatsCard from "./components/StatsCard.jsx";
import TimerCard from "./components/TimerCard.jsx";

const SETTINGS_KEY = "studyTimerSettings";
const SOUND_KEY = "studyTimerSoundEnabled";
const { createTimerState, startTimer, advanceTimer, pauseTimer, startNextPhase, resetTimer, createSubmissionGuard } = window.GrowKindTimer;
const { postCompletedSession } = window.GrowKindSessionApi;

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
  const [settings, setSettings] = useState(loadSettings);
  const [studyDraft, setStudyDraft] = useState(settings.studyMinutes);
  const [breakDraft, setBreakDraft] = useState(settings.breakMinutes);
  const [soundEnabled, setSoundEnabled] = useState(() => window.localStorage.getItem(SOUND_KEY) !== "false");
  const [settingsMessage, setSettingsMessage] = useState("");
  const [stats, setStats] = useState({ totalSessions: 0, todaySessions: 0 });
  const [statsMessage, setStatsMessage] = useState("Loading totals...");
  const [timerNote, setTimerNote] = useState(() => getStudyBreakMessage(loadSettings().breakMinutes));
  const [completionSave, setCompletionSave] = useState({ id: null, state: "idle" });
  const [timer, setTimer] = useState(() => createTimerState(settings));
  const timerRef = useRef(timer);
  const completionHandlerRef = useRef(null);
  const submissionGuard = useRef(createSubmissionGuard());
  const audioContext = useRef(null);

  timerRef.current = timer;

  const notifyPhaseComplete = useCallback((completion) => {
    if (soundEnabled) void playNotification(audioContext);
    completionHandlerRef.current?.(completion);
  }, [soundEnabled]);

  const refreshTimer = useCallback(() => setTimer({ ...timerRef.current }), []);

  useEffect(() => {
    if (!timer.isRunning) return undefined;
    const intervalId = window.setInterval(() => {
      const completion = advanceTimer(timerRef.current, Date.now());
      refreshTimer();
      if (completion) notifyPhaseComplete(completion);
    }, 250);
    return () => window.clearInterval(intervalId);
  }, [timer.isRunning, timer.endTime, refreshTimer, notifyPhaseComplete]);

  useEffect(() => {
    document.body.dataset.phase = timer.phase;
  }, [timer.phase]);

  const submitCompletion = useCallback(async (completion) => {
    if (!submissionGuard.current.begin(completion)) return;
    setCompletionSave({ id: completion.id, state: "saving" });
    setTimerNote("Study session complete. Saving your session...");
    try {
      const updatedStats = await postCompletedSession(getLocalDateKey());
      submissionGuard.current.finish(completion, true);
      setStats(updatedStats);
      setStatsMessage("Completed session saved.");
      setCompletionSave({ id: completion.id, state: "saved" });
      if (timerRef.current.completion?.id === completion.id) {
        setTimerNote("Study session complete and saved. Choose what you would like to do next.");
      }
    } catch (error) {
      submissionGuard.current.finish(completion, false);
      setStatsMessage("This session finished, but its total could not be saved.");
      setCompletionSave({ id: completion.id, state: "failed" });
      if (timerRef.current.completion?.id === completion.id) {
        setTimerNote("Study session complete, but it could not be saved. Choose Retry saving or continue.");
      }
    }
  }, []);

  completionHandlerRef.current = (completion) => {
    if (completion.phase === "study") {
      void submitCompletion(completion);
    } else {
      setTimerNote("Break complete. Choose what you would like to do next.");
    }
  };

  useEffect(() => {
    let isMounted = true;
    fetch(`/api/stats?date=${getLocalDateKey()}`)
      .then((response) => {
        if (!response.ok) throw new Error("Could not load session totals.");
        return response.json();
      })
      .then((loadedStats) => {
        if (!isMounted) return;
        setStats(loadedStats);
        setStatsMessage("Your totals are stored in a file on the app server.");
      })
      .catch(() => {
        if (isMounted) setStatsMessage("Could not load totals. Check that the app is running.");
      });
    return () => { isMounted = false; };
  }, []);

  function toggleTimer() {
    const currentTimer = timerRef.current;
    if (currentTimer.isRunning) {
      const completion = pauseTimer(currentTimer, Date.now());
      refreshTimer();
      if (completion) notifyPhaseComplete(completion);
      return;
    }
    if (startTimer(currentTimer, Date.now())) {
      if (soundEnabled) prepareAudio(audioContext);
      refreshTimer();
    }
  }

  function resetCurrentTimer() {
    resetTimer(timerRef.current, settings.studyMinutes, settings.breakMinutes);
    setCompletionSave({ id: null, state: "idle" });
    setTimerNote(getStudyBreakMessage(settings.breakMinutes));
    refreshTimer();
  }

  function continueWithPhase(phase) {
    if (!startNextPhase(timerRef.current, phase, Date.now())) return;
    if (soundEnabled) prepareAudio(audioContext);
    setTimerNote(phase === "study"
      ? "Study session started. Stay with this task."
      : "Break started. Take a moment to recharge.");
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
    resetTimer(timerRef.current, studyMinutes, breakMinutes);
    setCompletionSave({ id: null, state: "idle" });
    setTimerNote(getStudyBreakMessage(breakMinutes));
    refreshTimer();
    setSettingsMessage("Timer lengths saved. The current timer has been reset.");
  }

  function toggleSound() {
    const nextSoundEnabled = !soundEnabled;
    setSoundEnabled(nextSoundEnabled);
    window.localStorage.setItem(SOUND_KEY, String(nextSoundEnabled));
    if (nextSoundEnabled) prepareAudio(audioContext);
  }

  function retrySave() {
    const completion = timerRef.current.completion;
    if (!completion || completionSave.id !== completion.id || completionSave.state !== "failed") return;
    void submitCompletion(completion);
  }

  const completion = timer.completion;

  return (
    <div className="page-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Study Timer home">
          <span className="brand-name">Study Timer</span>
        </a>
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
            timer={timer}
            timerNote={timerNote}
            retryVisible={completion?.phase === "study" && completionSave.id === completion.id && completionSave.state === "failed"}
            onToggle={toggleTimer}
            onReset={resetCurrentTimer}
            onContinue={continueWithPhase}
            onRetry={retrySave}
          />
          <aside className="side-column" aria-label="Session details and timer settings">
            <StatsCard stats={stats} message={statsMessage} />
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
