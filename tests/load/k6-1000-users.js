import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";
import crypto from "k6/crypto";
import encoding from "k6/encoding";

const BASE_URL = (__ENV.BASE_URL || "http://localhost:3001").replace(/\/$/, "");
const JWT_SECRET = __ENV.JWT_SECRET || "super-secret-key-for-dev";
const ENGINE_SECRET = __ENV.ENGINE_SECRET || JWT_SECRET;
const TARGET_VUS = Number(__ENV.K6_VUS || 200);
const HOLD_DURATION = __ENV.K6_DURATION || "60s";
const RAMP_DURATION = __ENV.K6_RAMP || "15s";
const ENABLE_PAYMENT_BURST = __ENV.ENABLE_PAYMENT_BURST !== "false";

// Custom metrics for SLA verification
export const doubleExecutedTransactions = new Counter("double_executed_transactions");
export const apiEndpointLatency = new Trend("autopilot_api_endpoint_duration_ms", true);
export const paymentBurstLatency = new Trend("autopilot_payment_burst_duration_ms", true);

function toBase64Url(b64) {
  return b64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signFallbackJwt(userId, publicKey) {
  const now = Math.floor(Date.now() / 1000);
  const header = encoding.b64encode(JSON.stringify({ alg: "HS256", typ: "JWT" }), "rawurl");
  const payload = encoding.b64encode(
    JSON.stringify({
      id: userId,
      publicKey,
      iat: now,
      exp: now + 60 * 60 * 24 * 7,
    }),
    "rawurl",
  );
  const signingInput = `${header}.${payload}`;
  const sig = toBase64Url(crypto.hmac("sha256", JWT_SECRET, signingInput, "base64"));
  return `${signingInput}.${sig}`;
}

function buildFallbackUsers(count) {
  const users = [];
  for (let i = 1; i <= count; i++) {
    const hex = crypto.sha256(`autopilot:load:user:${i}`, "hex").slice(0, 32);
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    const publicKey = `G${crypto.sha256(`autopilot:load:pk:${i}`, "hex").toUpperCase().replace(/[^A-Z2-7]/g, "A").slice(0, 55)}`;
    users.push({
      id,
      publicKey,
      cookie: `session=${signFallbackJwt(id, publicKey)}`,
    });
  }
  return users;
}

const seededUsers = new SharedArray("autopilot-1000-users", () => {
  try {
    const parsed = JSON.parse(open("./seeded-users.json"));
    if (Array.isArray(parsed.users) && parsed.users.length > 0) {
      return parsed.users;
    }
  } catch (_err) {
    // Fall back to deterministic JWT generation when seeded-users.json has not been generated.
  }
  return buildFallbackUsers(1000);
});

const scenarios = {
  api_200_vus: {
    executor: "ramping-vus",
    exec: "runApiWorkload",
    startVUs: Math.min(20, TARGET_VUS),
    stages: [
      { duration: RAMP_DURATION, target: TARGET_VUS },
      { duration: HOLD_DURATION, target: TARGET_VUS },
      { duration: "10s", target: 0 },
    ],
    gracefulRampDown: "10s",
  },
};

if (ENABLE_PAYMENT_BURST) {
  scenarios.payment_burst = {
    executor: "shared-iterations",
    exec: "runPaymentBurst",
    vus: Math.min(25, TARGET_VUS),
    iterations: Number(__ENV.K6_BURST_ITERATIONS || 100),
    maxDuration: "60s",
    startTime: RAMP_DURATION,
  };
}

export const options = {
  scenarios,
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<300"],
    double_executed_transactions: ["count==0"],
  },
};

const READ_ENDPOINTS = [
  { name: "account", path: "/api/account?limit=20" },
  { name: "rules", path: "/api/rules?limit=20" },
  { name: "transactions", path: "/api/transactions?limit=20" },
  { name: "goals", path: "/api/goals?limit=20" },
  { name: "vault", path: "/api/vault?limit=20" },
  { name: "autopilot_status", path: "/api/autopilot/status?limit=5" },
];

export function runApiWorkload() {
  const idx = ((__VU - 1) * 13 + __ITER) % seededUsers.length;
  const user = seededUsers[idx];

  const headers = {
    Cookie: user.cookie,
    Accept: "application/json",
  };

  for (const endpoint of READ_ENDPOINTS) {
    const res = http.get(`${BASE_URL}${endpoint.path}`, {
      headers,
      tags: { endpoint: endpoint.name },
    });

    apiEndpointLatency.add(res.timings.duration, { endpoint: endpoint.name });

    check(res, {
      [`${endpoint.name} status is 200`]: (r) => r.status === 200,
    });
  }

  // Verify transaction feed contains no duplicate txHashes for this wallet
  const txRes = http.get(`${BASE_URL}/api/transactions?limit=50`, {
    headers,
    tags: { endpoint: "transactions_dedup_check" },
  });
  if (txRes.status === 200) {
    try {
      const payload = txRes.json();
      const items = Array.isArray(payload.transactions) ? payload.transactions : [];
      const seen = new Set();
      for (const item of items) {
        if (item && item.txHash) {
          if (seen.has(item.txHash)) {
            doubleExecutedTransactions.add(1);
          }
          seen.add(item.txHash);
        }
      }
    } catch (_err) {
      // Ignore non-JSON error payloads; http_req_failed tracks failures
    }
  }

  sleep(0.25);
}

export function runPaymentBurst() {
  const idx = (__VU + __ITER) % seededUsers.length;
  const user = seededUsers[idx];

  const res = http.post(
    `${BASE_URL}/api/autopilot/monitor`,
    JSON.stringify({ userId: user.id }),
    {
      headers: {
        "Content-Type": "application/json",
        "x-engine-secret": ENGINE_SECRET,
      },
      tags: { endpoint: "autopilot_monitor_burst" },
    },
  );

  paymentBurstLatency.add(res.timings.duration);

  const ok = check(res, {
    "payment burst monitor returned 200": (r) => r.status === 200,
  });

  if (ok) {
    try {
      const body = res.json();
      const results = Array.isArray(body.results) ? body.results : [];
      const executedKeys = new Set();
      for (const entry of results) {
        if (entry && entry.status === "executed" && entry.txHash) {
          const dedupKey = `${entry.ruleId}:${entry.paymentId}:${entry.txHash}`;
          if (executedKeys.has(dedupKey)) {
            doubleExecutedTransactions.add(1);
          }
          executedKeys.add(dedupKey);
        }
      }
    } catch (_err) {
      // Non-JSON responses are counted via check / http_req_failed
    }
  }

  sleep(0.1);
}

export function handleSummary(data) {
  const failedRate = data.metrics.http_req_failed?.values?.rate ?? 0;
  const p95 = data.metrics.http_req_duration?.values?.["p(95)"] ?? 0;
  const doubleCount = data.metrics.double_executed_transactions?.values?.count ?? 0;

  const summaryText = [
    "",
    "=== AutoPilot 1,000-User k6 Load Test Summary ===",
    `Seeded wallets simulated : ${seededUsers.length}`,
    `Target VUs               : ${TARGET_VUS}`,
    `http_req_failed rate     : ${(failedRate * 100).toFixed(3)}% (SLA < 1.000%)`,
    `http_req_duration p(95)  : ${p95.toFixed(2)} ms (SLA < 300.00 ms)`,
    `Double-executed txs      : ${doubleCount} (SLA == 0)`,
    "================================================",
    "",
  ].join("\n");

  return {
    stdout: summaryText,
    "tests/load/summary.json": JSON.stringify(data, null, 2),
  };
}
