export function ConflictBanner({
  busy = false,
  error = null,
  onLoadTheirs,
  onKeepMine,
}: {
  busy?: boolean;
  error?: string | null;
  onLoadTheirs: () => void;
  onKeepMine: () => void;
}) {
  return (
    <div className="conflict-banner" role="alert">
      <div className="conflict-banner-body">
        <svg
          className="conflict-banner-icon"
          width={18}
          height={18}
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M10 3.5l7.2 12.5H2.8L10 3.5z" />
          <path d="M10 8.5v3.2" />
          <circle cx="10" cy="14" r=".7" fill="currentColor" stroke="none" />
        </svg>
        <div className="conflict-banner-text">
          <span>Someone else changed this page while you were editing.</span>
          {error && <span className="conflict-banner-error">{error}</span>}
        </div>
      </div>
      <div className="conflict-banner-actions">
        <button
          type="button"
          className="conflict-btn-secondary"
          disabled={busy}
          onClick={onLoadTheirs}
        >
          Load their version
        </button>
        <button
          type="button"
          className="conflict-btn-primary"
          disabled={busy}
          onClick={onKeepMine}
        >
          Keep mine
        </button>
      </div>
    </div>
  );
}
