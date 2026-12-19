import React, { useEffect, useRef, useState } from "react";

const api = window.GrowKindSessionApi;

export default function SessionHistoryCard() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [appliedFilters, setAppliedFilters] = useState({ from: null, to: null });
  const [reloadKey, setReloadKey] = useState(0);
  const [items, setItems] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestVersion = useRef(0);

  useEffect(() => {
    const version = ++requestVersion.current;
    let current = true;
    setLoading(true);
    setError("");
    setItems([]);
    setNextCursor(null);
    api.getStudySessionHistory({ from: appliedFilters.from || undefined, to: appliedFilters.to || undefined })
      .then(page => {
        if (!current || version !== requestVersion.current) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch(() => current && version === requestVersion.current && setError("Could not load study session history."))
      .finally(() => current && version === requestVersion.current && setLoading(false));
    return () => { current = false; };
  }, [appliedFilters, reloadKey]);

  function invalidatePagination() {
    requestVersion.current += 1;
    setNextCursor(null);
    setLoading(false);
  }

  async function loadMore() {
    if (!nextCursor || loading) return;
    const version = requestVersion.current;
    setLoading(true);
    setError("");
    try {
      const page = await api.getStudySessionHistory({
        from: appliedFilters.from || undefined,
        to: appliedFilters.to || undefined,
        cursor: nextCursor
      });
      if (version !== requestVersion.current) return;
      setItems(current => [...current, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch {
      if (version === requestVersion.current) setError("Could not load more study sessions. Try again.");
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }

  function applyDateFilter(event) {
    event.preventDefault();
    if (Boolean(from) !== Boolean(to) || (from && from > to)) {
      setError("Choose both dates and make sure the start date is not after the end date.");
      return;
    }
    requestVersion.current += 1;
    setAppliedFilters({ from: from || null, to: to || null });
    setNextCursor(null);
    setReloadKey(value => value + 1);
  }

  return (
    <section className="stats-card history-card" aria-labelledby="history-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">RECENT WORK</p>
          <h2 id="history-heading">Study session history</h2>
        </div>
      </div>
      <form className="history-filter" onSubmit={applyDateFilter}>
        <label>From<input type="date" value={from} onChange={event => { setFrom(event.target.value); invalidatePagination(); }} /></label>
        <label>To<input type="date" value={to} onChange={event => { setTo(event.target.value); invalidatePagination(); }} /></label>
        <button type="submit">Filter</button>
      </form>
      {loading && items.length === 0 && <p role="status">Loading completed sessions...</p>}
      {!loading && !error && items.length === 0 && <p>No completed PostgreSQL sessions yet.</p>}
      {items.length > 0 && (
        <ol className="history-list">
          {items.map(item => (
            <li key={item.id}>
              <span>{item.completedOn}</span>
              <span>{formatDuration(item.actualDurationMilliseconds)} studied</span>
              {(item.subjectNameAtStart || item.taskTitleAtStart) && (
                <span>{[item.subjectNameAtStart, item.taskTitleAtStart].filter(Boolean).join(" · ")}</span>
              )}
            </li>
          ))}
        </ol>
      )}
      {error && <p className="history-error" role="alert">{error}</p>}
      {nextCursor && <button type="button" onClick={loadMore} disabled={loading}>Load more</button>}
    </section>
  );
}

function formatDuration(milliseconds) {
  const minutes = Math.floor(milliseconds / 60000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
