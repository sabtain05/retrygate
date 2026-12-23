export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export type KeyResolver = (
  url: string,
  init?: RequestInit,
  input?: RequestInfo | URL
) => string;

export type RateLimitHeaderSource =
  | "retry-after"
  | "ietf-ratelimit"
  | "ratelimit-reset"
  | "x-ratelimit-reset"
  | "llm-reset"
  | "anthropic-reset"
  | "x-retry-after";

export interface ParsedRateLimit {
  delayMs: number;
  remaining: number | null;
  exhausted: boolean;
  source: RateLimitHeaderSource;
}

export interface GateSnapshot {
  key: string;
  blockedUntil: number;
  remainingMs: number;
  queueSize: number;
  consecutiveRateLimits: number;
}

export interface RetryGateStats {
  requests: number;
  networkCalls: number;
  gateWaits: number;
  retries: number;
  rateLimits: number;
  proactiveThrottles: number;
  fastFails: number;
  aborted: number;
  activeGates: number;
}

export type RetryGateEvent =
  | {
      type: "gate:close";
      key: string;
      delayMs: number;
      blockedUntil: number;
      status: number;
      source: RateLimitHeaderSource | "backoff";
      proactive: boolean;
    }
  | {
      type: "gate:wait";
      key: string;
      waitMs: number;
      queueSize: number;
    }
  | {
      type: "retry";
      key: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      status: number | null;
    }
  | {
      type: "fast-fail";
      key: string;
      status: number;
      reason: string;
    };

export interface RetryGateOptions {
  fetch?: FetchLike;
  key?: KeyResolver;
  maxAttempts?: number;
  jitterMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxKeys?: number;
  proactiveThrottle?: boolean;
  retryOnNetworkError?: boolean;
  retryStatuses?: readonly number[];
  nonRetryableStatuses?: readonly number[];
  isRetryable?: (response: Response, attempt: number) => boolean | Promise<boolean>;
  onEvent?: (event: RetryGateEvent) => void;
  clock?: () => number;
  random?: () => number;
}

export interface RetryGateRequestInit extends RequestInit {
  retryGateKey?: string;
  maxAttempts?: number;
}

export interface RetryGateFetch {
  (input: RequestInfo | URL, init?: RetryGateRequestInit): Promise<Response>;
  getGate(key: string): GateSnapshot | undefined;
  clearGate(key?: string): void;
  stats(): RetryGateStats;
  resetStats(): void;
}
