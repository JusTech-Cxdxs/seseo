/**
 * A light guess at the customer's language so the agent can answer the same way. The language model
 * decides in the end; this guides it and drives the offline replies.
 */
export type Lang = "en" | "pcm" | "yo" | "ha" | "ig" | "fr";

const MARKERS: Array<[Lang, RegExp]> = [
  ["pcm", /\b(abeg|wetin|una|dey|how far|wahala|sabi|abi|oga|na so|e don|make i|wan|dem|sef|shey|comot|chop|pikin|o ye)\b/gi],
  ["yo", /\b(bawo|e kaaro|ẹ k[aá]ar[oọ]|e kaasan|jọ̀wọ́|jowo|e se|ẹ ṣé|ẹ jọ|owo|elo ni|mo fe|ṣe|nibo)\b|[ẹọṣ]/gi],
  ["ha", /\b(sannu|ina kwana|yaya|nagode|na gode|don allah|nawa ne|ina so|lafiya)\b/gi],
  ["ig", /\b(kedu|biko|daalụ|dalu|nnoo|ego ole|achọrọ|ọ dị)\b|[ụị]/gi],
  ["fr", /\b(bonjour|merci|combien|je veux|s'il vous pla[iî]t|voiture|prix)\b/gi],
];

export function detectLanguage(text: string): Lang {
  let best: Lang = "en";
  let score = 0;
  for (const [lang, re] of MARKERS) {
    const n = (text.match(re) ?? []).length;
    if (n > score) {
      best = lang;
      score = n;
    }
  }
  return score > 0 ? best : "en";
}

export const LANG_NAMES: Record<Lang, string> = { en: "English", pcm: "Nigerian Pidgin", yo: "Yorùbá", ha: "Hausa", ig: "Igbo", fr: "French" };
