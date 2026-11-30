import { mascotSvg, type MascotMood } from "./mascot-svg";

export type { MascotMood } from "./mascot-svg";

/**
 * Seso, Seseo's mascot, with moods that move (see mascot-svg.ts). Works in server and client components.
 * The markup is a fixed constant, never user input.
 */
export function Mascot({ size = 120, mood = "idle", className = "", label, decorative = false }: { size?: number; mood?: MascotMood; className?: string; label?: string; decorative?: boolean }) {
  return (
    <span
      className={`inline-block shrink-0 align-middle ${className}`}
      style={{ width: size, height: size }}
      data-testid="mascot"
      data-mood={mood}
      dangerouslySetInnerHTML={{ __html: mascotSvg({ size, mood, label, decorative }) }}
    />
  );
}

export function Logo({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 font-display text-lg font-extrabold tracking-tight ${className}`}>
      <Mascot size={30} decorative />
      <span>
        se<span className="text-brand">seo</span>
      </span>
    </span>
  );
}
