import { describe, it, expect, beforeEach, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

const {
  mockSql,
  mockStream,
  mockClose,
  mockProcessPaymentDirect,
  mockQueueAdd,
  mockSaveHorizonCursor,
  mockGetHorizonCursor,
} = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockStream: vi.fn(),
  mockClose: vi.fn(),
  mockProcessPaymentDirect: vi.fn(async () => ({ status: "processed" })),
  mockQueueAdd: vi.fn(async () => ({ id: "job-1" })),
  mockSaveHorizonCursor: vi.fn(async () => {}),
  mockGetHorizonCursor: vi.fn(async () => null),
}));

vi.mock("../lib/db", () => ({
  getDb: () => mockSql,
}));

vi.mock("../lib/redis", () => ({
  saveHorizonCursor: mockSaveHorizonCursor,
  getHorizonCursor: mockGetHorizonCursor,
}));

vi.mock("../engine/processor", () => ({
  processPaymentDirect: mockProcessPaymentDirect,
}));

vi.mock("../engine/queue", () => ({
  PAYMENT_QUEUE_NAME: "autopilot-payment-events",
  CRON_QUEUE_NAME: "autopilot-cron-rules",
  getPaymentQueue: () => ({ add: mockQueueAdd }),
}));

vi.mock("../stellar/horizon", () => ({
  getHorizon: () => ({
    payments: () => ({
      cursor: () => ({
        stream: (handlers: any) => {
          mockStream(handlers);
          return mockClose;
        },
        order: () => ({
          limit: () => ({
            call: async () => ({ records: [] }),
          }),
        }),
      }),
    }),
  }),
}));

import {
  getMonitoredWalletCount,
  handleIncomingPaymentRecord,
  lookupMonitoredUser,
  setMonitoredWallets,
  startHorizonStreams,
} from "../engine/horizonStream";

describe("Global Horizon Payment Ingestion (Issue #217)", () => {
  beforeEach(() => {
    setMonitoredWallets([]);
    vi.clearAllMocks();
  });

  it("filters 1,000+ registered wallets in O(1) time and skips non-matching records", async () => {
    const wallets = Array.from({ length: 1_500 }, (_, i) => ({
      publicKey: Keypair.random().publicKey(),
      userId: `user-${i}`,
    }));
    setMonitoredWallets(wallets);
    expect(getMonitoredWalletCount()).toBe(1_500);

    const target = wallets[1_234];
    expect(lookupMonitoredUser(target.publicKey)).toBe(target.userId);

    const unknownKey = Keypair.random().publicKey();
    const start = performance.now();
    for (let i = 0; i < 1_000; i++) {
      const matched = await handleIncomingPaymentRecord({
        id: `miss-${i}`,
        type: "payment",
        to: unknownKey,
        from: "GFROM",
        amount: "5.0000000",
        asset_type: "native",
        paging_token: String(1000 + i),
      });
      expect(matched).toBe(false);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(mockProcessPaymentDirect).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();

    // Non-payment operations are ignored
    expect(
      await handleIncomingPaymentRecord({
        id: "create-1",
        type: "create_account",
        to: target.publicKey,
      }),
    ).toBe(false);

    // Matching payment triggers both direct path and deduplicated BullMQ enqueue
    const matched = await handleIncomingPaymentRecord({
      id: "pay-match-1",
      type: "payment",
      to: target.publicKey,
      from: "GSENDER",
      amount: "12.5000000",
      asset_type: "native",
      paging_token: "9999",
      created_at: "2026-12-19T00:00:00Z",
    });
    expect(matched).toBe(true);
    expect(mockProcessPaymentDirect).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "payment:pay-match-1",
      expect.objectContaining({
        userId: target.userId,
        publicKey: target.publicKey,
        paymentHorizonId: "pay-match-1",
        asset: "XLM",
      }),
      { jobId: "pay-match-1" },
    );
  });

  it("opens exactly 1 global Horizon stream even with 1,000+ active wallets", async () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => ({
      id: `user-${i}`,
      publicKey: Keypair.random().publicKey(),
    }));
    mockSql.mockResolvedValue(rows);

    const stop = await startHorizonStreams();
    try {
      expect(getMonitoredWalletCount()).toBe(1_000);
      expect(mockStream).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }

    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(getMonitoredWalletCount()).toBe(0);
  });
});
