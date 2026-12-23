import React, { useState } from "react";
import "../../session-api.js";

const api = window.GrowKindSessionApi;

export default function AuthCard({ onAuthenticated, initialMode = "login", bootstrapError, onRetry }) {
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setMessage("");
    const normalizedEmail = email.trim();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setMessage("Enter a valid email address.");
      return;
    }
    if (mode === "register" && password.length < 12) {
      setMessage("Password must contain at least 12 characters.");
      return;
    }
    if (new TextEncoder().encode(password).length > 1024) {
      setMessage("Password must not exceed 1,024 UTF-8 bytes.");
      return;
    }
    setBusy(true);
    try {
      const result = mode === "register"
        ? await api.register(normalizedEmail, password)
        : await api.login(normalizedEmail, password);
      setPassword("");
      onAuthenticated(result.user);
    } catch (error) {
      setMessage(error?.message || "Authentication could not be completed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-card" aria-labelledby="auth-heading">
        <p className="eyebrow">GROW KIND</p>
        <h1 id="auth-heading">{bootstrapError ? "Connection unavailable" : mode === "login" ? "Welcome back." : "Create your account."}</h1>
        {bootstrapError ? (
          <div>
            <p role="alert">Could not check your sign-in session. Check your connection and retry.</p>
            <button className="button button-primary" type="button" onClick={onRetry}>Retry connection</button>
          </div>
        ) : (
          <>
            <p className="auth-copy">{mode === "login" ? "Sign in to continue to your study space." : "Create an account to continue to your study space."}</p>
            <form className="auth-form" onSubmit={submit}>
              <label htmlFor="auth-email">Email</label>
              <input id="auth-email" type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required disabled={busy} />
              <label htmlFor="auth-password">Password</label>
              <input id="auth-password" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} />
              {mode === "register" && <p className="auth-hint">Use at least 12 characters. Maximum 1,024 UTF-8 bytes.</p>}
              {message && <p className="auth-message" role="alert">{message}</p>}
              <button className="button button-primary" type="submit" disabled={busy}>{busy ? "Please wait..." : mode === "login" ? "Sign in" : "Create account"}</button>
            </form>
            <p className="auth-switch">
              {mode === "login" ? "New to Grow Kind? " : "Already registered? "}
              <button type="button" className="text-button" onClick={() => { setMode(mode === "login" ? "register" : "login"); setMessage(""); }} disabled={busy}>
                {mode === "login" ? "Create an account" : "Sign in"}
              </button>
            </p>
          </>
        )}
      </section>
    </main>
  );
}
