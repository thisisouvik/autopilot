import { describe, it, expect, beforeEach, vi } from "vitest";

const redisStore = new Map<string, number>();

const mockRedis = {
  get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
  incrby: vi.fn(async (key: string, amount: number) => {
    const next = (redisStore.get(key) ?? 0) + amount;
    redisStore.set(key, next);
    return next;
  }),
  decrby: vi.fn(async (key: string, amount: number) => {
    const next = (redisStore.get(key) ?? 0) - amount;
    redisStore.set(key, next);
    return next;
  }),
  expire: vi.fn(async () => 1),
  pipeline: () => ({
    incrby: (key: string, amount: number) => {
      const next = (redisStore.get(key) ?? 0) + amount;
      redisStore.set(key, next);
      return {
        expire: () => ({
          exec: async () => [redisStore.get(key), 1],
        }),
      };
    },
  }),
};

let mockUserRow: any;
let mockRules: any[];
let mockVaults: any[];
const insertedAmounts: string[] = [];

const mockSql = vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
  const query = strings.join("?");
  if (query.includes('FROM "User"')) {
    return mockUserRow ? [mockUserRow] : [];
  }
  if (query.includes('FROM "Rule"')) {
    return mockRules;
  }
  if (query.includes('FROM "Vault"')) {
    return mockVaults;
  }
  if (query.includes('INSERT INTO "AutomatedTransaction"')) {
    // values: [userId, rule.id, execAmountStr, action, assetCode, memo, txHash]
    insertedAmounts.push(String(values[2]));
    return [];
  }
  if (query.includes('UPDATE "Goal"')) {
    return [];
  }
  return [];
});

const mockClaimPayment = vi.fn(async (..._args: any[]) => true);
const mockExecuteRuleTransaction = vi.fn(async (..._args: any[]) => "mock-tx-hash-bigint-001");

vi.mock("../lib/redis", () => ({
  getRedis: () => mockRedis,
}));

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/engine", () => ({
  claimPayment: (...args: any[]) => mockClaimPayment(...args),
  executeRuleTransaction: (...args: any[]) => mockExecuteRuleTransaction(...args),
}));

import { processPaymentDirect, processCronJob } from "../engine/processor";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const PUBLIC_KEY = "GCWVJI2QBJQXNJIOU5PAZEAHQFNZGZMQFAF36C2YSF4X4YLQTISN3BQR";
const SAVINGS_VAULT = "CASAVINGSVAULT111111111111111111111111111111111111111111";

describe("Processor BigInt Base-Unit Precision (Issue #223)", () => {
  beforeEach(() => {
    redisStore.clear();
    insertedAmounts.length = 0;
    vi.clearAllMocks();
    mockUserRow = { id: USER_ID, dailyLimit: null, weeklyLimit: null };
    mockVaults = [{ type: "savings", publicKey: SAVINGS_VAULT }];
    mockRules = [];
  });

  it("splits 33.33% of 100 XLM with exact stroop precision and zero float drift", async () => {
    mockRules = [
      {
        id: "22222222-2222-4222-8222-222222222222",
        trigger: "on every payment received",
        action: "save",
        amount: "33.33",
        isPercentage: true,
        memo: null,
        status: "active",
      },
    ];

    const res = await processPaymentDirect({
      userId: USER_ID,
      publicKey: PUBLIC_KEY,
      paymentHorizonId: "horizon-pay-3333",
      amount: "100.0000000",
      asset: "XLM",
      from: "GBSENDER",
      createdAt: new Date().toISOString(),
    });

    expect(res.processed).toBe(1);
    expect(res.results?.[0]).toMatchObject({
      status: "executed",
      amount: "33.3300000",
      asset: "XLM",
      destination: SAVINGS_VAULT,
    });
    expect(mockExecuteRuleTransaction).toHaveBeenCalledWith(
      SAVINGS_VAULT,
      "33.3300000",
      "AutoPilot:save",
      "XLM"
    );
    expect(insertedAmounts).toEqual(["33.3300000"]);
  });

  it("executes 1-stroop dust payment (0.0000001) at 100% and skips 0-stroop sub-dust splits", async () => {
    mockRules = [
      {
        id: "rule-dust-100",
        trigger: "on every payment received",
        action: "save",
        amount: "100",
        isPercentage: true,
        memo: "dust-100",
        status: "active",
      },
      {
        id: "rule-dust-33",
        trigger: "on every payment received",
        action: "save",
        amount: "33.33",
        isPercentage: true,
        memo: "dust-33",
        status: "active",
      },
    ];

    const res = await processPaymentDirect({
      userId: USER_ID,
      publicKey: PUBLIC_KEY,
      paymentHorizonId: "horizon-pay-dust",
      amount: "0.0000001",
      asset: "XLM",
      from: "GBSENDER",
      createdAt: new Date().toISOString(),
    });

    // 100% of 1 stroop = 1 stroop ("0.0000001"); 33.33% of 1 stroop = 0 stroops (skipped)
    expect(res.processed).toBe(1);
    expect(res.results?.[0]?.amount).toBe("0.0000001");
  });

  it("executes exact flat 19.99 USDC transfer without 19.99 * 1e7 float inaccuracy", async () => {
    mockRules = [
      {
        id: "rule-usdc-1999",
        trigger: "on every USDC payment received",
        action: "save",
        amount: "19.99",
        isPercentage: false,
        memo: "save-usdc",
        status: "active",
      },
    ];

    const res = await processPaymentDirect({
      userId: USER_ID,
      publicKey: PUBLIC_KEY,
      paymentHorizonId: "horizon-pay-usdc-1999",
      amount: "50.0000000",
      asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      from: "GBSENDER",
      createdAt: new Date().toISOString(),
    });

    expect(res.processed).toBe(1);
    expect(res.results?.[0]).toMatchObject({
      status: "executed",
      amount: "19.9900000",
      asset: "USDC",
    });
  });

  it("enforces exact 0.3 daily limit across three 0.1 payments and blocks a fourth", async () => {
    mockUserRow = { id: USER_ID, dailyLimit: "0.3", weeklyLimit: null };
    mockRules = [
      {
        id: "rule-01",
        trigger: "on every payment received",
        action: "save",
        amount: "0.1",
        isPercentage: false,
        memo: "save-01",
        status: "active",
      },
    ];

    for (let i = 1; i <= 3; i++) {
      const r = await processPaymentDirect({
        userId: USER_ID,
        publicKey: PUBLIC_KEY,
        paymentHorizonId: `pay-01-${i}`,
        amount: "1.0000000",
        asset: "XLM",
        from: "GBSENDER",
        createdAt: new Date().toISOString(),
      });
      expect(r.results?.[0]?.status).toBe("executed");
    }

    const r4 = await processPaymentDirect({
      userId: USER_ID,
      publicKey: PUBLIC_KEY,
      paymentHorizonId: "pay-01-4",
      amount: "1.0000000",
      asset: "XLM",
      from: "GBSENDER",
      createdAt: new Date().toISOString(),
    });
    expect(r4.results?.[0]?.status).toBe("blocked");
  });

  it("executes processCronJob with exact string dust amount 0.0000001", async () => {
    const job = {
      data: {
        userId: USER_ID,
        publicKey: PUBLIC_KEY,
        ruleId: "cron-rule-1",
        amount: "0.0000001",
        isPercentage: false,
        action: "save",
        memo: null,
        asset: "XLM" as const,
      },
    } as any;

    const res = await processCronJob(job);
    expect(res.status).toBe("executed");
    expect(res.amount).toBe("0.0000001");
    expect(mockExecuteRuleTransaction).toHaveBeenCalledWith(
      SAVINGS_VAULT,
      "0.0000001",
      "AutoPilot:save:0.0000001",
      "XLM"
    );
  });
});
