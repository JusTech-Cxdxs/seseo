/**
 * Seso, Seseo's mascot: a friendly round robot with a visor face and a speech-bubble antenna.
 * Original artwork, drawn in SVG so it stays sharp and themable.
 */
export function Mascot({ size = 120, mood = "happy", className = "" }: { size?: number; mood?: "happy" | "thinking" | "wave"; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 160 160" role="img" aria-label="Seso, the Seseo robot" className={className}>
      <defs>
        <linearGradient id="seso-body" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3b82f6" />
          <stop offset="1" stopColor="#1d4ed8" />
        </linearGradient>
        <linearGradient id="seso-visor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0b1530" />
          <stop offset="1" stopColor="#13234d" />
        </linearGradient>
      </defs>
      {/* antenna: a small chat bubble */}
      <line x1="80" y1="30" x2="80" y2="16" stroke="#1d4ed8" strokeWidth="4" strokeLinecap="round" />
      <path d="M68 4h24a6 6 0 0 1 6 6v6a6 6 0 0 1-6 6h-8l-4 5-4-5h-8a6 6 0 0 1-6-6v-6a6 6 0 0 1 6-6z" fill="#f59e0b" />
      <circle cx="74" cy="13" r="1.8" fill="#fff" />
      <circle cx="80" cy="13" r="1.8" fill="#fff" />
      <circle cx="86" cy="13" r="1.8" fill="#fff" />
      {/* head */}
      <rect x="22" y="30" width="116" height="92" rx="42" fill="url(#seso-body)" />
      <rect x="34" y="46" width="92" height="56" rx="28" fill="url(#seso-visor)" />
      {/* ears */}
      <rect x="12" y="62" width="14" height="28" rx="7" fill="#1e40af" />
      <rect x="134" y="62" width="14" height="28" rx="7" fill="#1e40af" />
      {/* eyes */}
      {mood === "thinking" ? (
        <>
          <rect className="seso-eye" x="54" y="66" width="16" height="6" rx="3" fill="#7dd3fc" />
          <rect className="seso-eye" x="90" y="62" width="16" height="14" rx="7" fill="#7dd3fc" />
        </>
      ) : (
        <>
          <ellipse className="seso-eye" cx="62" cy="70" rx="8" ry="10" fill="#7dd3fc" />
          <ellipse className="seso-eye" cx="98" cy="70" rx="8" ry="10" fill="#7dd3fc" />
        </>
      )}
      {/* smile */}
      <path d="M66 86q14 10 28 0" stroke="#7dd3fc" strokeWidth="4" fill="none" strokeLinecap="round" />
      {/* cheeks */}
      <circle cx="46" cy="88" r="5" fill="#f59e0b" opacity=".55" />
      <circle cx="114" cy="88" r="5" fill="#f59e0b" opacity=".55" />
      {/* body */}
      <rect x="50" y="118" width="60" height="34" rx="16" fill="url(#seso-body)" />
      <circle cx="80" cy="135" r="7" fill="#f59e0b" />
      {mood === "wave" ? (
        <path d="M112 128q18-6 22-26" stroke="#1d4ed8" strokeWidth="9" strokeLinecap="round" fill="none" />
      ) : (
        <path d="M112 128q12 6 14 18" stroke="#1d4ed8" strokeWidth="9" strokeLinecap="round" fill="none" />
      )}
      <path d="M48 128q-12 6-14 18" stroke="#1d4ed8" strokeWidth="9" strokeLinecap="round" fill="none" />
    </svg>
  );
}

export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 font-display text-lg font-extrabold tracking-tight ${className}`}>
      <Mascot size={30} />
      <span>
        se<span className="text-brand">seo</span>
      </span>
    </span>
  );
}
