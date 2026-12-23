/** An observed circle and the check that confirms it. */
export const Logo = () => (
  <span className="inline-flex items-center gap-2 font-semibold tracking-tight">
    <svg viewBox="0 0 24 20" width="22" height="18" fill="none" aria-hidden>
      <circle cx="8" cy="10" r="6.4" stroke="currentColor" strokeWidth="2.2" />
      <path
        d="M10.4 10.4l3.5 3.5L21.5 5.8"
        stroke="var(--accent)"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
    OVXA
  </span>
);
