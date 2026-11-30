/**
 * Prints a new VAPID key pair for phone alerts (Web Push). Put the lines in your environment; keep the
 * private key secret, and keep both stable (changing them signs everyone's devices out of alerts).
 *   npx tsx scripts/vapid-keys.ts
 */
import { generateVapidKeys } from "../src/lib/push/webpush";

const k = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\nVAPID_SUBJECT=mailto:ops@your-domain.example`);
