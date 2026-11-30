/**
 * Draws the app icons from the mascot (public/icons). Run after changing Seso:
 *   npx tsx scripts/make-icons.ts
 * Uses sharp, which ships with Next.js.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import sharp from "sharp";
import { MASCOT_BODY } from "../src/components/mascot-svg";

const out = "public/icons";
mkdirSync(out, { recursive: true });

/** Seso on a white disc over the brand gradient. `pad` shrinks him for maskable icons (safe zone). */
function iconSvg({ round = 112, pad = 0 }: { round?: number; pad?: number }) {
  const s = 512;
  const disc = 190 - pad;
  const m = 300 - pad * 1.6;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f3fc4"/><stop offset=".55" stop-color="#155eef"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs>
  <rect width="${s}" height="${s}" rx="${round}" fill="url(#g)"/>
  <circle cx="256" cy="262" r="${disc}" fill="#fff"/>
  <svg x="${256 - m / 2}" y="${262 - m / 2 - 6}" width="${m}" height="${m}" viewBox="0 0 160 160"><style>.seso-eyes-happy,.seso-eyes-closed,.seso-mouth-o,.seso-dots,.seso-zzz,.seso-confetti,.seso-bang{display:none}</style>${MASCOT_BODY}</svg>
</svg>`;
}

const badge = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 160 160">
  <path d="M68 4h24a6 6 0 0 1 6 6v6a6 6 0 0 1-6 6h-8l-4 5-4-5h-8a6 6 0 0 1-6-6v-6a6 6 0 0 1 6-6z" fill="#fff"/>
  <rect x="76" y="24" width="8" height="12" fill="#fff"/>
  <path fill="#fff" fill-rule="evenodd" d="M64 34h32a42 42 0 0 1 42 42v8a42 42 0 0 1-42 42H64a42 42 0 0 1-42-42v-8a42 42 0 0 1 42-42zM62 60a10 12 0 1 0 0.1 0zM98 60a10 12 0 1 0 0.1 0z"/>
  <rect x="50" y="122" width="60" height="32" rx="16" fill="#fff"/>
</svg>`;

async function main() {
  const any = iconSvg({});
  const maskable = iconSvg({ round: 0, pad: 46 });
  writeFileSync(`${out}/icon.svg`, any);
  writeFileSync(`${out}/maskable.svg`, maskable);
  for (const size of [192, 512]) await sharp(Buffer.from(any)).resize(size, size).png().toFile(`${out}/icon-${size}.png`);
  for (const size of [192, 512]) await sharp(Buffer.from(maskable)).resize(size, size).png().toFile(`${out}/maskable-${size}.png`);
  await sharp(Buffer.from(iconSvg({ round: 0, pad: 20 }))).resize(180, 180).flatten({ background: "#155eef" }).png().toFile(`${out}/apple-touch-icon.png`);
  await sharp(Buffer.from(any)).resize(32, 32).png().toFile(`${out}/favicon-32.png`);
  await sharp(Buffer.from(badge)).resize(96, 96).png().toFile(`${out}/badge-96.png`);
  console.log("icons written to", out);
}
main();
