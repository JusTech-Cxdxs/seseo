/**
 * Seso, Seseo's mascot: a round blue robot with a visor face and a speech-bubble antenna. One SVG holds
 * every expression; the `data-mood` attribute picks which parts show and how they move, in plain CSS, so
 * the same markup works in React pages and inside the website chat's shadow DOM (public/widget.js carries
 * a copy, kept in sync by scripts/sync-widget-mascot.ts and checked by a test).
 *
 * Moods: idle (float and blink), wave, thinking (typing dots), celebrate (payment landed: jump and
 * confetti), sleeping (night), alert (hand-over). Motion stops for people who ask for reduced motion.
 */
export const MASCOT_MOODS = ["idle", "happy", "wave", "thinking", "typing", "celebrate", "sleeping", "alert"] as const;
export type MascotMood = (typeof MASCOT_MOODS)[number];

const LABELS: Record<MascotMood, string> = {
  idle: "Seso, the Seseo robot",
  happy: "Seso, the Seseo robot, smiling",
  wave: "Seso, the Seseo robot, waving hello",
  thinking: "Seso is thinking",
  typing: "Seso is typing",
  celebrate: "Seso celebrating",
  sleeping: "Seso is asleep",
  alert: "Seso raising a hand: someone needs you",
};

export const MASCOT_CSS = `
.seso{overflow:visible;display:block}
.seso .seso-bob{animation:seso-bob 4s ease-in-out infinite}
.seso .seso-eye{transform-box:fill-box;transform-origin:center;animation:seso-blink 5s infinite}
.seso .seso-eyes{transition:transform .3s}
.seso .seso-arm-r{transform-box:view-box;transform-origin:112px 128px;transition:transform .3s}
.seso .seso-arm-l{transform-box:view-box;transform-origin:48px 128px;transition:transform .3s}
.seso .seso-head{transform-box:view-box;transform-origin:80px 120px}
.seso .seso-heart{transform-box:fill-box;transform-origin:center}
.seso .seso-eyes-happy,.seso .seso-eyes-closed,.seso .seso-mouth-o,.seso .seso-dots,.seso .seso-zzz,.seso .seso-confetti,.seso .seso-bang{display:none}
.seso[data-mood=wave] .seso-arm-r{transform:rotate(-120deg);animation:seso-wave 1.1s ease-in-out infinite}
.seso[data-mood=thinking] .seso-eyes,.seso[data-mood=typing] .seso-eyes{transform:translate(3px,-3px)}
.seso[data-mood=thinking] .seso-smile,.seso[data-mood=typing] .seso-smile{display:none}
.seso[data-mood=thinking] .seso-dots,.seso[data-mood=typing] .seso-dots{display:inline}
.seso .seso-dots circle{transform-box:fill-box;transform-origin:center;animation:seso-dot 1.2s ease-in-out infinite}
.seso .seso-dots circle:nth-child(2),.seso .seso-bubble-dots circle:nth-child(2){animation-delay:.15s}
.seso .seso-dots circle:nth-child(3),.seso .seso-bubble-dots circle:nth-child(3){animation-delay:.3s}
.seso[data-mood=thinking] .seso-bubble-dots circle,.seso[data-mood=typing] .seso-bubble-dots circle{animation:seso-dot 1.2s ease-in-out infinite;transform-box:fill-box;transform-origin:center}
.seso[data-mood=celebrate] .seso-bob{animation:seso-jump 1s cubic-bezier(.3,.7,.4,1) infinite}
.seso[data-mood=celebrate] .seso-eyes,.seso[data-mood=sleeping] .seso-eyes{display:none}
.seso[data-mood=celebrate] .seso-eyes-happy{display:inline}
.seso[data-mood=celebrate] .seso-arm-r{transform:rotate(-125deg)}
.seso[data-mood=celebrate] .seso-arm-l{transform:rotate(125deg)}
.seso[data-mood=celebrate] .seso-confetti{display:inline}
.seso[data-mood=celebrate] .seso-heart{animation:seso-pulse .8s ease-in-out infinite}
.seso .seso-confetti rect{transform-box:fill-box;transform-origin:center;animation:seso-confetti 1.8s linear infinite}
.seso .seso-confetti rect:nth-child(2n){animation-duration:2.2s;animation-delay:.3s}
.seso .seso-confetti rect:nth-child(3n){animation-duration:1.6s;animation-delay:.7s}
.seso .seso-confetti rect:nth-child(4n){animation-delay:1.1s}
.seso[data-mood=sleeping] .seso-bob{animation:seso-bob 6s ease-in-out infinite}
.seso[data-mood=sleeping] .seso-head{transform:rotate(-5deg)}
.seso[data-mood=sleeping] .seso-eyes-closed,.seso[data-mood=sleeping] .seso-zzz{display:inline}
.seso[data-mood=sleeping] .seso-smile{transform:scale(.6);transform-box:fill-box;transform-origin:center}
.seso .seso-zzz text{animation:seso-z 3s ease-in-out infinite}
.seso .seso-zzz text:nth-child(2){animation-delay:1s}
.seso .seso-zzz text:nth-child(3){animation-delay:2s}
.seso[data-mood=alert] .seso-head{animation:seso-shake .9s ease-in-out infinite}
.seso[data-mood=alert] .seso-bubble{fill:#dc2626}
.seso[data-mood=alert] .seso-bubble-dots{display:none}
.seso[data-mood=alert] .seso-bang{display:inline}
.seso[data-mood=alert] .seso-smile{display:none}
.seso[data-mood=alert] .seso-mouth-o{display:inline}
.seso[data-mood=alert] .seso-arm-r{transform:rotate(-150deg)}
.seso[data-mood=alert] .seso-antenna{transform-box:fill-box;transform-origin:center bottom;animation:seso-pulse .9s ease-in-out infinite}
@keyframes seso-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}
@keyframes seso-blink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}
@keyframes seso-wave{0%,100%{transform:rotate(-110deg)}50%{transform:rotate(-145deg)}}
@keyframes seso-jump{0%,100%{transform:translateY(0)}35%{transform:translateY(-14px)}60%{transform:translateY(0)}75%{transform:translateY(-4px)}}
@keyframes seso-dot{0%,70%,100%{transform:translateY(0);opacity:.45}35%{transform:translateY(-4px);opacity:1}}
@keyframes seso-confetti{0%{transform:translateY(-14px) rotate(0);opacity:0}15%{opacity:1}100%{transform:translateY(110px) rotate(340deg);opacity:0}}
@keyframes seso-z{0%{transform:translate(0,8px);opacity:0}30%{opacity:1}100%{transform:translate(8px,-12px);opacity:0}}
@keyframes seso-shake{0%,100%{transform:rotate(0)}20%{transform:rotate(-5deg)}40%{transform:rotate(5deg)}60%{transform:rotate(-3deg)}80%{transform:rotate(2deg)}}
@keyframes seso-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.15)}}
@media (prefers-reduced-motion:reduce){.seso,.seso *{animation:none!important;transition:none!important}}
`.trim();

/** The SVG markup for one mascot. Plain constant text (no user input), safe to inject. */
export function mascotSvg({ size = 120, mood = "idle", label, decorative = false }: { size?: number; mood?: MascotMood; label?: string; decorative?: boolean } = {}) {
  const a11y = decorative ? `aria-hidden="true" focusable="false"` : `role="img" aria-label="${(label ?? LABELS[mood]).replace(/[<>&"]/g, "")}"`;
  return `<svg class="seso" data-mood="${mood}" width="${size}" height="${size}" viewBox="0 0 160 160" ${a11y} xmlns="http://www.w3.org/2000/svg">${MASCOT_BODY}</svg>`;
}

export const MASCOT_BODY =
  `<g class="seso-confetti">` +
  `<rect x="18" y="20" width="6" height="10" rx="1.5" fill="#f59e0b"/><rect x="36" y="6" width="5" height="9" rx="1.5" fill="#38bdf8"/>` +
  `<rect x="120" y="10" width="6" height="10" rx="1.5" fill="#22c55e"/><rect x="140" y="26" width="5" height="9" rx="1.5" fill="#f43f5e"/>` +
  `<rect x="8" y="50" width="5" height="8" rx="1.5" fill="#a78bfa"/><rect x="148" y="56" width="6" height="9" rx="1.5" fill="#f59e0b"/>` +
  `<rect x="58" y="0" width="5" height="8" rx="1.5" fill="#f43f5e"/><rect x="100" y="2" width="5" height="8" rx="1.5" fill="#38bdf8"/>` +
  `</g>` +
  `<g class="seso-bob"><g class="seso-head">` +
  `<g class="seso-antenna"><line x1="80" y1="32" x2="80" y2="20" stroke="#155eef" stroke-width="4" stroke-linecap="round"/>` +
  `<path class="seso-bubble" d="M68 4h24a6 6 0 0 1 6 6v6a6 6 0 0 1-6 6h-8l-4 5-4-5h-8a6 6 0 0 1-6-6v-6a6 6 0 0 1 6-6z" fill="#f59e0b"/>` +
  `<g class="seso-bubble-dots" fill="#fff"><circle cx="74" cy="13" r="1.9"/><circle cx="80" cy="13" r="1.9"/><circle cx="86" cy="13" r="1.9"/></g>` +
  `<path class="seso-bang" d="M80 7.5v6.5M80 17.6v.1" stroke="#fff" stroke-width="3" stroke-linecap="round"/></g>` +
  `<rect x="12" y="62" width="14" height="28" rx="7" fill="#155eef"/><rect x="134" y="62" width="14" height="28" rx="7" fill="#155eef"/>` +
  `<rect x="22" y="30" width="116" height="92" rx="42" fill="#2f7bff"/>` +
  `<path d="M42 50q14-14 40-15" stroke="#fff" stroke-opacity=".35" stroke-width="6" stroke-linecap="round" fill="none"/>` +
  `<rect x="34" y="46" width="92" height="56" rx="28" fill="#0a1633"/>` +
  `<rect x="44" y="52" width="22" height="5" rx="2.5" fill="#fff" fill-opacity=".1"/>` +
  `<g class="seso-eyes"><ellipse class="seso-eye" cx="62" cy="70" rx="8" ry="10" fill="#7dd3fc"/><ellipse class="seso-eye" cx="98" cy="70" rx="8" ry="10" fill="#7dd3fc"/></g>` +
  `<g class="seso-eyes-happy" fill="none" stroke="#7dd3fc" stroke-width="5" stroke-linecap="round"><path d="M54 73q8-11 16 0"/><path d="M90 73q8-11 16 0"/></g>` +
  `<g class="seso-eyes-closed" fill="none" stroke="#7dd3fc" stroke-width="4" stroke-linecap="round"><path d="M54 70q8 6 16 0"/><path d="M90 70q8 6 16 0"/></g>` +
  `<path class="seso-smile" d="M66 86q14 10 28 0" stroke="#7dd3fc" stroke-width="4" fill="none" stroke-linecap="round"/>` +
  `<ellipse class="seso-mouth-o" cx="80" cy="89" rx="5" ry="6" fill="#7dd3fc"/>` +
  `<g class="seso-dots" fill="#7dd3fc"><circle cx="68" cy="90" r="3.2"/><circle cx="80" cy="90" r="3.2"/><circle cx="92" cy="90" r="3.2"/></g>` +
  `<circle cx="46" cy="90" r="5" fill="#f59e0b" fill-opacity=".6"/><circle cx="114" cy="90" r="5" fill="#f59e0b" fill-opacity=".6"/>` +
  `</g>` +
  `<rect x="50" y="118" width="60" height="34" rx="16" fill="#2f7bff"/>` +
  `<circle class="seso-heart" cx="80" cy="135" r="7" fill="#f59e0b"/>` +
  `<path class="seso-arm-l" d="M48 128q-12 6-14 18" stroke="#155eef" stroke-width="9" stroke-linecap="round" fill="none"/>` +
  `<path class="seso-arm-r" d="M112 128q12 6 14 18" stroke="#155eef" stroke-width="9" stroke-linecap="round" fill="none"/>` +
  `</g>` +
  `<g class="seso-zzz" fill="#38bdf8" font-family="system-ui,sans-serif" font-weight="800"><text x="128" y="42" font-size="15">z</text><text x="140" y="28" font-size="12">z</text><text x="150" y="16" font-size="9">z</text></g>`;

/** Night in the business's own time zone (22:00 to 06:00): Seso sleeps. */
export function isNight(timezone: string, now = new Date()) {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: timezone }).format(now));
  return h >= 22 || h < 6;
}
