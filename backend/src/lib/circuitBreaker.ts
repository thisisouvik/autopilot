import { errorMessage } from "./errors";
import { createChildLogger } from "./logger";

const log = createChildLogger("circuitBreaker");

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  readonly name: string;
  readonly failureThreshold?: number;
  readonly resetTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly isTransientError?: (error: unknown) => boolean;
}

export class CircuitOpenError extends Error {
  readonly service: string;
  readonly retryAfterSeconds: number;
  readonly statusCode = 503;

  constructor(service: string, retryAfterSeconds: number) {
    super(`${service} circuit breaker is open; retry after ${retryAfterSeconds}s`);
    this.name = "CircuitOpenError";
    this.service = service;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Determine whether an upstream error is transient (429 rate-limit, 5xx server error,
 * timeout, or network failure) vs. a permanent 4xx client/validation error (e.g. 404).
 */
export function isTransientUpstreamError(error: unknown): boolean {
  if (error instanceof CircuitOpenError) {
    return true;
  }

  if (typeof error !== "object" || error === null) {
    return false;
  }

  const errObj = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    response?: { status?: unknown };
  };

  const status =
    typeof errObj.status === "number"
      ? errObj.status
      : typeof errObj.statusCode === "number"
        ? errObj.statusCode
        : typeof errObj.response?.status === "number"
          ? errObj.response.status
          : null;

  if (status !== null) {
    return status === 429 || (status >= 500 && status <= 599);
  }

  const code = typeof errObj.code === "string" ? errObj.code.toUpperCase() : "";
  if (
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return true;
  }

  const message = typeof errObj.message === "string" ? errObj.message.toLowerCase() : "";
  return (
    message.includes("timed out") ||
    message.includes("timeout") ||
    message.includes("rate limit") ||
    message.includes("too many requests") ||
    message.includes("429") ||
    message.includes("502") ||
    message.includes("503") ||
    message.includes("504") ||
    message.includes("fetch failed") ||
    message.includes("network")
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lightweight circuit breaker with exponential backoff retries for external APIs
 * (Groq AI, Stellar Horizon, Soroban RPC).
 */
export class CircuitBreaker {
  readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly isTransientError: (error: unknown) => boolean;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseDelayMs = options.baseDelayMs ?? 200;
    this.maxDelayMs = options.maxDelayMs ?? 2_000;
    this.isTransientError = options.isTransientError ?? isTransientUpstreamError;
  }

  getState(): CircuitState {
    if (this.state === "OPEN" && this.openedAt !== null) {
      if (Date.now() - this.openedAt >= this.resetTimeoutMs) {
        return "HALF_OPEN";
      }
    }
    return this.state;
  }

  getRetryAfterSeconds(): number {
    if (this.openedAt === null) {
      return Math.max(1, Math.ceil(this.resetTimeoutMs / 1000));
    }
    const remainingMs = Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt));
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  reset(): void {
    this.state = "CLOSED";
    this.consecutiveFailures = 0;
    this.openedAt = null;
  }

  private recordSuccess(): void {
    if (this.state !== "CLOSED") {
      log.info({ service: this.name }, "Circuit breaker closed after recovery");
    }
    this.reset();
  }

  private recordFailure(error: unknown): void {
    this.consecutiveFailures += 1;
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
      log.warn(
        {
          service: this.name,
          consecutiveFailures: this.consecutiveFailures,
          resetTimeoutMs: this.resetTimeoutMs,
          err: errorMessage(error),
        },
        "Circuit breaker opened due to upstream errors",
      );
    }
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    const currentState = this.getState();
    if (currentState === "OPEN") {
      throw new CircuitOpenError(this.name, this.getRetryAfterSeconds());
    }

    if (currentState === "HALF_OPEN") {
      this.state = "HALF_OPEN";
    }

    const totalAttempts = this.state === "HALF_OPEN" ? 1 : 1 + this.maxRetries;
    let lastError: unknown;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        const result = await operation();
        this.recordSuccess();
        return result;
      } catch (err) {
        lastError = err;

        if (!this.isTransientError(err)) {
          throw err;
        }

        const isLastAttempt = attempt === totalAttempts - 1;
        if (!isLastAttempt) {
          const delayMs = Math.min(this.maxDelayMs, this.baseDelayMs * Math.pow(2, attempt));
          await sleep(delayMs);
        }
      }
    }

    this.recordFailure(lastError);
    throw lastError;
  }
}
