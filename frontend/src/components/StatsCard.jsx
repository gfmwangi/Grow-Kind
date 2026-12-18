import React from "react";

export default function StatsCard({ stats, message }) {
  return (
    <section className="stats-card" aria-labelledby="stats-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">YOUR PROGRESS</p>
          <h2 id="stats-heading">Sessions completed</h2>
        </div>
      </div>
      <div className="stats-grid">
        <div className="stat-item">
          <span className="stat-number">{stats.totalSessions}</span>
          <span className="stat-label">All time</span>
        </div>
        <div className="stat-divider" aria-hidden="true" />
        <div className="stat-item">
          <span className="stat-number">{stats.todaySessions}</span>
          <span className="stat-label">Today</span>
        </div>
      </div>
      <div className="stat-item actual-study-time">
        <span className="stat-number">{formatDuration(stats.actualStudyTimeMilliseconds || 0)}</span>
        <span className="stat-label">Actual study time tracked since PostgreSQL cutover</span>
      </div>
      <p className="stats-message" role="status">{message}</p>
    </section>
  );
}

function formatDuration(milliseconds) {
  const totalMinutes = Math.floor(milliseconds / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}
