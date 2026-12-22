import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const k6ScriptPath = resolve("tests/load/k6-1000-users.js");
const k6Source = readFileSync(k6ScriptPath, "utf8");

const requiredSnippets = [
  "http_req_failed",
  "rate<0.01",
  "http_req_duration",
  "p(95)<300",
  "double_executed_transactions",
  "count==0",
  "/api/account",
  "/api/rules",
  "/api/transactions",
  "/api/goals",
  "/api/vault",
  "/api/autopilot/status",
  "/api/autopilot/monitor",
];

for (const snippet of requiredSnippets) {
  if (!k6Source.includes(snippet)) {
    throw new Error(`k6 load script is missing required SLA/endpoint check: ${snippet}`);
  }
}

console.log("[load-smoke] Verified tests/load/k6-1000-users.js SLA thresholds and endpoints.");

const baseUrl = process.env.BASE_URL?.trim();
if (baseUrl) {
  const target = `${baseUrl.replace(/\/$/, "")}/health/live`;
  const start = performance.now();
  const res = await fetch(target);
  const elapsedMs = performance.now() - start;
  if (!res.ok) {
    throw new Error(`[load-smoke] ${target} returned HTTP ${res.status}`);
  }
  console.log(`[load-smoke] ${target} responded ${res.status} in ${elapsedMs.toFixed(1)} ms`);
} else {
  console.log("[load-smoke] BASE_URL not set — skipping live HTTP probe.");
}
