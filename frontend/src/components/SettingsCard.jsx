import React from "react";

export default function SettingsCard({ studyMinutes, breakMinutes, onStudyChange, onBreakChange, onSave, message }) {
  return (
    <section className="settings-card" aria-labelledby="settings-heading">
      <div className="section-heading settings-heading">
        <div>
          <p className="eyebrow">MAKE IT YOURS</p>
          <h2 id="settings-heading">Timer lengths</h2>
        </div>
      </div>
      <form onSubmit={onSave}>
        <label className="field-label" htmlFor="studyDuration">Study minutes</label>
        <div className="input-wrap">
          <input id="studyDuration" name="studyDuration" type="number" min="1" max="180" step="1" value={studyMinutes} onChange={onStudyChange} required />
          <span>min</span>
        </div>

        <label className="field-label" htmlFor="breakDuration">Break minutes</label>
        <div className="input-wrap">
          <input id="breakDuration" name="breakDuration" type="number" min="1" max="60" step="1" value={breakMinutes} onChange={onBreakChange} required />
          <span>min</span>
        </div>

        <button className="button button-save" type="submit">Save timer lengths</button>
        <p className="settings-message" role="status">{message}</p>
      </form>
    </section>
  );
}
