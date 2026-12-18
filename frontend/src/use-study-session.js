import { useCallback, useEffect, useRef, useState } from "react";
import "../session-api.js";

const api = window.GrowKindSessionApi;

function createId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
    const value = Math.random() * 16 | 0;
    return (character === "x" ? value : (value & 3 | 8)).toString(16);
  });
}

function isUncertain(error) {
  return error?.status === 0 || error?.status >= 500 || error?.code === "VERSION_CONFLICT"
    || error?.code === "CONCURRENT_UPDATE";
}

export default function useStudySession() {
  const [session, setSession] = useState(null);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Checking for an unfinished study session...");
  const checkpointInFlight = useRef(false);
  const sessionRef = useRef(session);
  const checkpointRetry = useRef(null);
  const pendingStart = useRef(null);
  const uncertainMutation = useRef(null);
  const completionRetry = useRef(null);
  const abandonRetry = useRef(null);
  sessionRef.current = session;

  const refreshCurrent = useCallback(async () => {
    const result = await api.getCurrentStudySession();
    // A null current-session response is not a record lookup. Keep the last
    // confirmed record in the UI until its terminal result is acknowledged.
    if (result.session || !sessionRef.current) {
      sessionRef.current = result.session;
      setSession(result.session);
    }
    return result.session;
  }, []);

  useEffect(() => {
    let mounted = true;
    api.getCurrentStudySession()
      .then(({ session: current }) => {
        if (!mounted) return;
        sessionRef.current = current;
        setSession(current);
        setRecoveryRequired(Boolean(current));
        setMessage(current ? "An unfinished study session needs your choice." : "Ready to start a study session.");
      })
      .catch(() => {
        if (mounted) setMessage("Could not check for an unfinished session. Retry before starting.");
      })
      .finally(() => { if (mounted) setReady(true); });
    return () => { mounted = false; };
  }, []);

  const start = useCallback(async (plannedDurationSeconds) => {
    setBusy(true);
    setMessage("Saving your study session...");
    const pending = pendingStart.current;
    const id = pending?.plannedDurationSeconds === plannedDurationSeconds ? pending.id : createId();
    if (pending && pending.plannedDurationSeconds !== plannedDurationSeconds) {
      setBusy(false);
      setMessage("A previous start is awaiting confirmation. Reconnect and retry it before changing the study duration.");
      throw new Error("A study session start is awaiting confirmation.");
    }
    try {
      if (pending) {
        const current = await refreshCurrent();
        if (current?.id === id) {
          sessionRef.current = current;
          setSession(current);
          setRecoveryRequired(false);
          pendingStart.current = null;
          return current;
        }
      }
      pendingStart.current = { id, plannedDurationSeconds };
      let result;
      try {
        result = await api.startStudySession(id, plannedDurationSeconds);
      } catch (error) {
        if (!isUncertain(error)) throw error;
        pendingStart.current = { id, plannedDurationSeconds };
        const current = await refreshCurrent();
        if (current?.id === id) result = { session: current };
        else result = await api.startStudySession(id, plannedDurationSeconds);
      }
      sessionRef.current = result.session;
      setSession(result.session);
      setRecoveryRequired(false);
      pendingStart.current = null;
      setMessage("Study session saved. Timer started.");
      return result.session;
    } catch (error) {
      if (error?.code === "ACTIVE_SESSION_EXISTS") {
        const current = await refreshCurrent().catch(() => null);
        if (current) setRecoveryRequired(true);
      }
      setMessage(error?.code === "ACTIVE_SESSION_EXISTS"
        ? "An unfinished session already exists. Recover or abandon it before starting another."
        : "Could not save the study session. Your timer has not started. Retry when the connection is available.");
      throw error;
    } finally { setBusy(false); }
  }, [refreshCurrent]);

  const mutateActive = useCallback(async (action, options = {}) => {
    let original = sessionRef.current;
    if (!original) throw new Error("There is no active study session.");
    setBusy(true);
    setMessage(action === "pause" ? "Saving pause..." : "Saving resume...");
    const desiredState = current => action === "pause"
      ? !current.activeSegmentStartedAt : Boolean(current.activeSegmentStartedAt);
    const send = (version, recover = options.recover || false) => action === "pause"
      ? api.pauseStudySession(original.id, version)
      : api.resumeStudySession(original.id, version, recover);
    try {
      if (uncertainMutation.current?.action === action && uncertainMutation.current.sessionId === original.id) {
        const current = await refreshCurrent();
        if (!current || current.id !== original.id) throw new Error("The current session could not be reconciled.");
        if (desiredState(current)) {
          sessionRef.current = current;
          setSession(current);
          uncertainMutation.current = null;
          if (action === "resume") setRecoveryRequired(false);
          return current;
        }
        original = current;
      }
      let result;
      try {
        result = await send(original.version);
      } catch (error) {
        if (!isUncertain(error)) throw error;
        uncertainMutation.current = { action, sessionId: original.id };
        const current = await refreshCurrent();
        if (!current || current.id !== original.id) throw error;
        if (desiredState(current) && current.version > original.version) result = { session: current };
        else result = await send(current.version, options.recover || false);
      }
      sessionRef.current = result.session;
      setSession(result.session);
      uncertainMutation.current = null;
      if (action === "resume") setRecoveryRequired(false);
      setMessage(action === "pause" ? "Study session paused and saved." : "Study session resumed and saved.");
      return result.session;
    } catch (error) {
      setMessage("The change could not be confirmed. Your last saved session state is preserved. Check the connection and retry.");
      throw error;
    } finally { setBusy(false); }
  }, [refreshCurrent]);

  const pause = useCallback(() => mutateActive("pause"), [mutateActive]);
  const resume = useCallback((recover = false) => mutateActive("resume", { recover }), [mutateActive]);

  const checkpoint = useCallback(async () => {
    const current = sessionRef.current;
    if (!current?.activeSegmentStartedAt || checkpointInFlight.current) return current;
    checkpointInFlight.current = true;
    setMessage("Saving study-time checkpoint...");
    const operationId = checkpointRetry.current?.sessionId === current.id
      ? checkpointRetry.current.operationId : createId();
    let expectedSequence = current.checkpointSequence + 1;
    let expectedVersion = current.version;
    try {
      let result;
      try {
        result = await api.checkpointStudySession(current.id, operationId, expectedSequence, expectedVersion);
      } catch (error) {
        if (!isUncertain(error)) throw error;
        const latest = await refreshCurrent();
        if (!latest || latest.id !== current.id) throw error;
        if (latest.checkpointSequence >= expectedSequence) {
          // The operation may have committed even though its response was lost.
          result = await api.checkpointStudySession(current.id, operationId, expectedSequence, expectedVersion);
        } else {
          expectedSequence = latest.checkpointSequence + 1;
          expectedVersion = latest.version;
          result = await api.checkpointStudySession(current.id, operationId, expectedSequence, expectedVersion);
        }
      }
      sessionRef.current = result.session;
      setSession(result.session);
      checkpointRetry.current = null;
      setMessage("Study time checkpoint saved.");
      return result.session;
    } catch (error) {
      checkpointRetry.current = { sessionId: current.id, operationId };
      setMessage("Study time could not be checkpointed. The last confirmed duration is preserved; saving will retry.");
      throw error;
    } finally { checkpointInFlight.current = false; }
  }, [refreshCurrent]);

  useEffect(() => {
    if (!session?.activeSegmentStartedAt || session.status !== "IN_PROGRESS") return undefined;
    const interval = window.setInterval(() => { void checkpoint().catch(() => {}); }, 15_000);
    return () => window.clearInterval(interval);
  }, [session?.id, session?.version, session?.activeSegmentStartedAt, session?.status, checkpoint]);

  const complete = useCallback(async (completedOn) => {
    let current = sessionRef.current || completionRetry.current?.session;
    if (!current) throw new Error("There is no active study session.");
    setBusy(true);
    setMessage("Confirming completed study time with the server...");
    try {
      if (checkpointInFlight.current) {
        while (checkpointInFlight.current) await new Promise(resolve => window.setTimeout(resolve, 20));
      }
      if (sessionRef.current?.id === current.id) current = sessionRef.current;
      if (completionRetry.current?.sessionId === current.id) {
        const latest = await refreshCurrent();
        current = latest?.id === current.id ? latest : current;
      }
      const sendCompletion = async (version) => {
        try {
          return await api.completeStudySession(current.id, version, completedOn);
        } catch (error) {
          if (error?.code !== "DURATION_NOT_MET") throw error;
          return {
            durationNotMet: true,
            session: error.payload.session,
            remainingMilliseconds: error.payload.remainingMilliseconds
          };
        }
      };
      let result;
      try {
        result = await sendCompletion(current.version);
      } catch (error) {
        if (!isUncertain(error)) throw error;
        completionRetry.current = { sessionId: current.id, expectedVersion: current.version, completedOn, session: current };
        const latest = await refreshCurrent();
        if (latest?.id === current.id) result = await sendCompletion(latest.version);
        else result = await sendCompletion(completionRetry.current.expectedVersion);
      }
      if (result.durationNotMet) {
        completionRetry.current = null;
        sessionRef.current = result.session;
        setSession(result.session);
        return result;
      }
      sessionRef.current = result.session;
      setSession(result.session);
      completionRetry.current = null;
      setMessage("Study session completed and saved.");
      return { session: result.session };
    } catch (error) {
      setMessage("Completion could not be confirmed. The last saved session state is preserved. Retry after checking the connection.");
      throw error;
    } finally { setBusy(false); }
  }, [refreshCurrent]);

  const abandon = useCallback(async (discardUncheckpointed = false) => {
    let original = sessionRef.current || abandonRetry.current?.session;
    if (!original) return null;
    setBusy(true);
    setMessage("Saving your choice to end this session...");
    try {
      if (abandonRetry.current?.sessionId === original.id) {
        const latest = await refreshCurrent();
        if (latest?.id === original.id) original = latest;
      }
      let result;
      try {
        result = await api.abandonStudySession(original.id, original.version, discardUncheckpointed);
      } catch (error) {
        if (!isUncertain(error)) throw error;
        abandonRetry.current = { sessionId: original.id, expectedVersion: original.version, session: original };
        const latest = await refreshCurrent();
        if (latest?.id === original.id) result = await api.abandonStudySession(latest.id, latest.version, discardUncheckpointed);
        else result = await api.abandonStudySession(original.id, abandonRetry.current.expectedVersion, discardUncheckpointed);
      }
      sessionRef.current = null;
      setSession(null);
      setRecoveryRequired(false);
      abandonRetry.current = null;
      setMessage("Study session ended and saved.");
      return result.session;
    } catch (error) {
      setMessage("The session could not be ended. Your last saved state is preserved; retry when connected.");
      throw error;
    } finally { setBusy(false); }
  }, [refreshCurrent]);

  return { session, recoveryRequired, ready, busy, message, start, pause, resume, checkpoint, complete, abandon, refreshCurrent };
}
