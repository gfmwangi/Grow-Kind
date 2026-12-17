"use strict";

const SETTINGS_KEY = "studyTimerSettings";
const SOUND_KEY = "studyTimerSoundEnabled";
const RING_CIRCUMFERENCE = 2 * Math.PI * 88;
const {
  createTimerState,
  startTimer: startTimerState,
  advanceTimer,
  pauseTimer: pauseTimerState,
  startNextPhase,
  resetTimer: resetTimerState,
  createSubmissionGuard
} = window.GrowKindTimer;
const { postCompletedSession } = window.GrowKindSessionApi;

const elements = {
  timerDisplay: document.querySelector("#timerDisplay"),
  timerTime: document.querySelector("#timerTime"),
  timerCaption: document.querySelector("#timerCaption"),
  phaseBadge: document.querySelector("#phaseBadge"),
  progressRing: document.querySelector("#progressRing"),
  toggleButton: document.querySelector("#toggleButton"),
  resetButton: document.querySelector("#resetButton"),
  completionActions: document.querySelector("#completionActions"),
  retrySaveButton: document.querySelector("#retrySaveButton"),
  nextPhaseButton: document.querySelector("#nextPhaseButton"),
  repeatPhaseButton: document.querySelector("#repeatPhaseButton"),
  timerNote: document.querySelector("#timerNote"),
  soundButton: document.querySelector("#soundButton"),
  soundButtonText: document.querySelector("#soundButtonText"),
  studyDuration: document.querySelector("#studyDuration"),
  breakDuration: document.querySelector("#breakDuration"),
  settingsForm: document.querySelector("#settingsForm"),
  settingsMessage: document.querySelector("#settingsMessage"),
  totalSessions: document.querySelector("#totalSessions"),
  todaySessions: document.querySelector("#todaySessions"),
  statsMessage: document.querySelector("#statsMessage")
};

const settings = loadSettings();
let soundEnabled = localStorage.getItem(SOUND_KEY) !== "false";
let audioContext;
let stats = { totalSessions: 0, todaySessions: 0 };
const timer = createTimerState(settings);
timer.intervalId = null;
const submissionGuard = createSubmissionGuard();
let completionSaveState = "idle";

function loadSettings() {
  try {
    const savedSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return {
      studyMinutes: clampNumber(savedSettings?.studyMinutes, 25, 1, 180),
      breakMinutes: clampNumber(savedSettings?.breakMinutes, 5, 1, 60)
    };
  } catch (error) {
    return { studyMinutes: 25, breakMinutes: 5 };
  }
}

function clampNumber(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    return fallback;
  }
  return number;
}

function formatTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function renderTimer() {
  const phaseName = timer.phase === "study" ? "Study session" : "Break time";
  const progress = timer.phaseLengthSeconds > 0
    ? timer.remainingSeconds / timer.phaseLengthSeconds
    : 0;
  const ringOffset = RING_CIRCUMFERENCE * (1 - progress);

  document.body.dataset.phase = timer.phase;
  elements.timerTime.textContent = formatTime(timer.remainingSeconds);
  elements.timerDisplay.setAttribute("aria-label", timer.completion
    ? `${phaseName} complete`
    : `${formatSpokenTime(timer.remainingSeconds)} remaining in ${phaseName.toLowerCase()}`);
  elements.phaseBadge.textContent = timer.completion
    ? `${phaseName} complete`
    : phaseName;
  elements.progressRing.style.strokeDasharray = String(RING_CIRCUMFERENCE);
  elements.progressRing.style.strokeDashoffset = String(ringOffset);
  elements.toggleButton.hidden = Boolean(timer.completion);
  elements.completionActions.hidden = !timer.completion;
  elements.retrySaveButton.hidden = !(
    timer.completion?.phase === "study" && completionSaveState === "failed"
  );

  if (timer.completion) {
    elements.timerCaption.textContent = `${phaseName} complete`;
    elements.nextPhaseButton.textContent = timer.completion.phase === "study"
      ? "Start a break"
      : "Start studying";
    elements.repeatPhaseButton.textContent = timer.completion.phase === "study"
      ? "Study again"
      : "Take another break";
    return;
  }

  if (timer.isRunning) {
    elements.timerCaption.textContent = timer.phase === "study"
      ? "Stay with this task"
      : "Take a moment to recharge";
    elements.toggleButton.textContent = "Pause";
  } else if (timer.hasStarted) {
    elements.timerCaption.textContent = "Timer paused";
    elements.toggleButton.textContent = "Resume";
  } else {
    elements.timerCaption.textContent = "Ready when you are";
    elements.toggleButton.textContent = "Start session";
  }
}

function formatSpokenTime(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds} seconds`;
  if (seconds === 0) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${minutes} minutes and ${seconds} seconds`;
}

function startTimer() {
  if (!startTimerState(timer, Date.now())) return;

  prepareAudio();
  startCountdownInterval();
  renderTimer();
}

function startCountdownInterval() {
  if (timer.intervalId !== null) {
    window.clearInterval(timer.intervalId);
  }
  timer.intervalId = window.setInterval(updateCountdown, 250);
}

function updateCountdown() {
  const completion = advanceTimer(timer, Date.now());
  if (completion) {
    window.clearInterval(timer.intervalId);
    timer.intervalId = null;
    completePhase(completion);
  }
  renderTimer();
}

function pauseTimer() {
  if (!timer.isRunning) return;
  const completion = pauseTimerState(timer, Date.now());
  window.clearInterval(timer.intervalId);
  timer.intervalId = null;
  if (completion) completePhase(completion);
  renderTimer();
}

function resetTimer() {
  if (timer.intervalId !== null) {
    window.clearInterval(timer.intervalId);
    timer.intervalId = null;
  }
  resetTimerState(timer, settings.studyMinutes, settings.breakMinutes);
  completionSaveState = "idle";
  elements.timerNote.textContent = getStudyBreakMessage();
  renderTimer();
}

function completePhase(completion) {
  playNotification();
  if (completion.phase === "study") {
    completionSaveState = "saving";
    elements.timerNote.textContent = "Study session complete. Saving your session...";
    if (submissionGuard.begin(completion)) saveCompletedSession(completion);
  } else {
    elements.timerNote.textContent = "Break complete. Choose what you would like to do next.";
  }
  renderTimer();
}

function getStudyBreakMessage() {
  return `A study session is followed by a ${settings.breakMinutes}-minute break.`;
}

function retrySaveCompletedSession() {
  const completion = timer.completion;
  if (!completion || completion.phase !== "study" || completionSaveState !== "failed") return;
  completionSaveState = "saving";
  elements.timerNote.textContent = "Study session complete. Saving your session...";
  renderTimer();
  if (submissionGuard.begin(completion)) saveCompletedSession(completion);
}

function continueWithPhase(phase) {
  if (!startNextPhase(timer, phase, Date.now())) return;
  elements.timerNote.textContent = phase === "study"
    ? "Study session started. Stay with this task."
    : "Break started. Take a moment to recharge.";
  prepareAudio();
  startCountdownInterval();
  renderTimer();
}

function getLocalDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function renderStats() {
  elements.totalSessions.textContent = String(stats.totalSessions);
  elements.todaySessions.textContent = String(stats.todaySessions);
}

async function loadStats() {
  try {
    const response = await fetch(`/api/stats?date=${getLocalDateKey()}`);
    if (!response.ok) throw new Error("Could not load session totals.");
    stats = await response.json();
    renderStats();
    elements.statsMessage.textContent = "Your totals are stored in a file on the app server.";
  } catch (error) {
    elements.statsMessage.textContent = "Could not load totals. Check that the app is running.";
  }
}

async function saveCompletedSession(completion) {
  try {
    stats = await postCompletedSession(getLocalDateKey());
    submissionGuard.finish(completion, true);
    if (timer.completion?.id === completion.id) completionSaveState = "saved";
    renderStats();
    elements.statsMessage.textContent = "Completed session saved.";
    if (timer.completion?.id === completion.id) {
      elements.timerNote.textContent = "Study session complete and saved. Choose what you would like to do next.";
    }
  } catch (error) {
    submissionGuard.finish(completion, false);
    if (timer.completion?.id === completion.id) completionSaveState = "failed";
    elements.statsMessage.textContent = "This session finished, but its total could not be saved.";
    if (timer.completion?.id === completion.id) {
      elements.timerNote.textContent = "Study session complete, but it could not be saved. Choose Retry saving or continue.";
    }
    renderTimer();
  }
}

function prepareAudio() {
  if (!soundEnabled) return;

  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    if (!audioContext) {
      audioContext = new AudioContextClass();
    }
    if (audioContext.state === "suspended") {
      audioContext.resume().catch(() => {});
    }
  } catch (error) {
    // The timer still works if the browser blocks audio.
  }
}

async function playNotification() {
  if (!soundEnabled) return;

  try {
    prepareAudio();
    if (!audioContext) return;
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }

    const oscillator = audioContext.createOscillator();
    const volume = audioContext.createGain();
    const now = audioContext.currentTime;

    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(660, now);
    oscillator.frequency.setValueAtTime(880, now + 0.16);
    volume.gain.setValueAtTime(0.0001, now);
    volume.gain.exponentialRampToValueAtTime(0.14, now + 0.025);
    volume.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);

    oscillator.connect(volume);
    volume.connect(audioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.44);
  } catch (error) {
    // The timer still works if the browser blocks audio.
  }
}

function saveSettings(event) {
  event.preventDefault();

  const studyMinutes = Number(elements.studyDuration.value);
  const breakMinutes = Number(elements.breakDuration.value);
  if (!Number.isInteger(studyMinutes) || studyMinutes < 1 || studyMinutes > 180) return;
  if (!Number.isInteger(breakMinutes) || breakMinutes < 1 || breakMinutes > 60) return;

  settings.studyMinutes = studyMinutes;
  settings.breakMinutes = breakMinutes;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  resetTimer();
  elements.settingsMessage.textContent = "Timer lengths saved. The current timer has been reset.";
}

function toggleSound() {
  soundEnabled = !soundEnabled;
  localStorage.setItem(SOUND_KEY, String(soundEnabled));
  prepareAudio();
  renderSoundButton();
}

function renderSoundButton() {
  elements.soundButton.setAttribute("aria-pressed", String(soundEnabled));
  elements.soundButtonText.textContent = soundEnabled ? "Sound on" : "Sound off";
}

function initialize() {
  elements.studyDuration.value = String(settings.studyMinutes);
  elements.breakDuration.value = String(settings.breakMinutes);
  elements.toggleButton.addEventListener("click", () => {
    if (timer.isRunning) pauseTimer();
    else startTimer();
  });
  elements.resetButton.addEventListener("click", resetTimer);
  elements.nextPhaseButton.addEventListener("click", () => {
    continueWithPhase(timer.completion?.phase === "study" ? "break" : "study");
  });
  elements.repeatPhaseButton.addEventListener("click", () => {
    continueWithPhase(timer.completion?.phase === "study" ? "study" : "break");
  });
  elements.retrySaveButton.addEventListener("click", retrySaveCompletedSession);
  elements.soundButton.addEventListener("click", toggleSound);
  elements.settingsForm.addEventListener("submit", saveSettings);

  elements.timerNote.textContent = getStudyBreakMessage();
  renderTimer();
  renderSoundButton();
  renderStats();
  loadStats();
}

initialize();
