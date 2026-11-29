// k6 load test: Meta webhook bursts, website chat traffic and the health check.
//   BASE=https://staging.example META_APP_SECRET=... k6 run ops/load-test/webhooks.js
// Pass when 95% of webhook answers take under 300 ms and errors stay under 1%: the web tier only stores
// and queues, so it must stay fast however busy the agent is.
import http from "k6/http";
import crypto from "k6/crypto";
import { check, sleep } from "k6";

const BASE = __ENV.BASE || "http://localhost:3000";
const SECRET = __ENV.META_APP_SECRET || "local-meta-app-secret";
const PHONE_ID = __ENV.WA_PHONE_ID || "100000000000001";
const WIDGET = __ENV.WIDGET_KEY || "wc_demo_ekomotors";

export const options = {
  scenarios: {
    webhooks: { executor: "ramping-arrival-rate", startRate: 10, timeUnit: "1s", preAllocatedVUs: 50, maxVUs: 400, stages: [{ target: 100, duration: "1m" }, { target: 300, duration: "2m" }, { target: 0, duration: "30s" }], exec: "webhook" },
    widget: { executor: "constant-vus", vus: 40, duration: "3m", exec: "widget" },
  },
  thresholds: {
    "http_req_duration{scenario:webhooks}": ["p(95)<300"],
    "http_req_failed": ["rate<0.01"],
  },
};

export function webhook() {
  const from = `23480${Math.floor(10000000 + Math.random() * 89999999)}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: PHONE_ID }, contacts: [{ wa_id: from, profile: { name: "Load Test" } }], messages: [{ from, id: `wamid.k6.${__VU}.${__ITER}.${Date.now()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "How much is the pickup?" } }] } }] }],
  });
  const sig = "sha256=" + crypto.hmac("sha256", SECRET, body, "hex");
  const r = http.post(`${BASE}/api/webhooks/meta`, body, { headers: { "content-type": "application/json", "x-hub-signature-256": sig } });
  check(r, { "webhook 200": (x) => x.status === 200 });
}

export function widget() {
  const visitor = `k6visitor${__VU}xxxxxxxxxxxxxxxxxx`.slice(0, 32);
  http.post(`${BASE}/api/widget/${WIDGET}/messages`, JSON.stringify({ visitor, text: "hello" }), { headers: { "content-type": "application/json" } });
  for (let i = 0; i < 5; i++) {
    const r = http.get(`${BASE}/api/widget/${WIDGET}/messages?visitor=${visitor}`);
    check(r, { "poll ok": (x) => x.status === 200 || x.status === 429 });
    sleep(2.5);
  }
}
