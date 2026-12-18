import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { EmptyState } from "../components/EmptyState.jsx";

export function TaggedCommentsScreen() {
    const [search, setSearch] = useState("");
    const query = search.trim().toLowerCase();
    return (
    <div className="st-page">
      <style>{css}</style>
      <header className = "tc-header">
        <span>
            <h1>Tagged Comments </h1>
            <span className = "tc-subheader">
                <p>Every conversation that needs your attention, in one place. </p>
            </span>
        </span>
        <span className="tc-tools">
          <label className="tc-search">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
              strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" />
            </svg>
            <input type="search" placeholder="Search tagged comments" aria-label="Search tagged comments"
              value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
        </span>
      </header>

    <section className="tc-mentions">
        <h2>Mentions</h2>
        <EmptyState
        title={query ? "No comments match" : "No mentions yet"}
        >
        {query ? "Try another search." : "Every comment you were tagged in shows up here."}
        </EmptyState>
      </section>
    </div>
  );
}

const css = `
  .tc-page { max-width: 1480px; margin: 0 auto; display: flex; flex-direction: column; gap: 24px; }
  .tc-header { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px 20px; }
  .tc-header h1 { margin: 0; font-size: 2.2rem; font-weight: 800; letter-spacing: -0.5px; }
  .tc-subheader { display: block; margin-top: 4px; color: #8a8a8a; font-size: 0.95rem; }
  .tc-tools { display: flex; flex-wrap: wrap; gap: 10px; }
  .tc-search {
    display: flex; align-items: center; gap: 8px; width: 280px; max-width: 100%; height: 42px;
    padding: 0 14px; box-sizing: border-box; border-radius: 21px; background: #1b1b1e; color: #8a8a90;
  }
  .tc-search input { flex: 1; min-width: 0; border: none; outline: none; background: none; color: #f0f0f0; font: inherit; font-size: 0.9rem; }
  .tc-search:focus-within { box-shadow: 0 0 0 2px var(--accent); }
  .tc-page h2 { margin: 0; font-size: 1.15rem; font-weight: 700; }

  .tc-mentions { display: flex; flex-direction: column; gap: 14px; }
`;