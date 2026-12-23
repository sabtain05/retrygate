import { parseRateLimitHeaders } from "./headers.js";
import type {
  FetchLike,
  GateSnapshot,
  KeyResolver,
  RateLimitHeaderSource,
  RetryGateEvent,
  RetryGateFetch,
  RetryGateOptions,
  RetryGateRequestInit,
  RetryGateStats
} from "./types.js";

interface GateState {
  blockedUntil: number;
  nextReleaseAt: number;
  queueSize: number;
  consecutiveRateLimits: number;
  lastTouched: number;
  waiters: Set<() => void>;
}

const DEFAULT_RETRY_STATUSES = [429, 503] as const;
const DEFAULT_NON_RETRYABLE_STATUSES = [
  400, 401, 402, 404, 405, 409, 410, 413, 422
] as const;

function createAbortError(signal?: AbortSignal | null): Error {
  if (signal && signal.reason !== undefined) {
    return signal.reason instanceof Error
      ? signal.reason
      : new Error(String(signal.reason));
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

export function defaultKey(
  url: string,
  _init?: RequestInit,
  _input?: RequestInfo | URL
): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.split("?")[0] || "default";
  }
}

function cancelBody(response: Response): void {
  try {
    if (response.body && !response.bodyUsed) {
      response.body.cancel().catch(() => {});
    }
  } catch {
  }
}

function isReadableStreamBody(body: BodyInit | null | undefined): boolean {
  return (
    typeof ReadableStream !== "undefined" &&
    body !== null &&
    body !== undefined &&
    body instanceof ReadableStream
  );
}

function sleepWithWake(
  ms: number,
  waiters: Set<() => void>,
  signal?: AbortSignal | null
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      waiters.delete(onWake);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const onWake = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(createAbortError(signal));
    };
    const timer = setTimeout(onWake, ms);
    waiters.add(onWake);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function stripGateInit(
  init: RetryGateRequestInit | undefined
): RequestInit | undefined {
  if (!init) {
    return undefined;
  }
  if (init.retryGateKey === undefined && init.maxAttempts === undefined) {
    return init;
  }
  const { retryGateKey: _k, maxAttempts: _m, ...rest } = init;
  return rest;
}

export function createRetryGate(options: RetryGateOptions = {}): RetryGateFetch {
  const fetchImpl: FetchLike =
    options.fetch ??
    ((input, init) => {
      if (typeof globalThis.fetch !== "function") {
        return Promise.reject(
          new Error("No global fetch implementation available.")
        );
      }
      return globalThis.fetch(input, init);
    });

  const keyResolver: KeyResolver = options.key ?? defaultKey;
  const defaultMaxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 4));
  const jitterMs = Math.max(0, Math.floor(options.jitterMs ?? 250));
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? 500));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(options.maxDelayMs ?? 60_000));
  const maxKeys = Math.max(1, Math.floor(options.maxKeys ?? 1000));
  const proactiveThrottle = options.proactiveThrottle ?? true;
  const retryOnNetworkError = options.retryOnNetworkError ?? true;
  const retryStatuses = new Set<number>(
    options.retryStatuses ?? DEFAULT_RETRY_STATUSES
  );
  const nonRetryableStatuses = new Set<number>(
    options.nonRetryableStatuses ?? DEFAULT_NON_RETRYABLE_STATUSES
  );
  const isRetryableHook = options.isRetryable;
  const onEvent = options.onEvent;
  const clock = options.clock ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());

  const gates = new Map<string, GateState>();

  const counters = {
    requests: 0,
    networkCalls: 0,
    gateWaits: 0,
    retries: 0,
    rateLimits: 0,
    proactiveThrottles: 0,
    fastFails: 0,
    aborted: 0
  };

  const emit = (event: RetryGateEvent): void => {
    if (onEvent) {
      try {
        onEvent(event);
      } catch {
      }
    }
  };

  const pruneIdleGates = (now: number): void => {
    if (gates.size < maxKeys) {
      return;
    }
    for (const [k, state] of gates) {
      if (
        state.queueSize === 0 &&
        state.blockedUntil <= now &&
        state.nextReleaseAt <= now
      ) {
        gates.delete(k);
        if (gates.size < maxKeys) {
          return;
        }
      }
    }
    if (gates.size >= maxKeys) {
      const oldestKey = gates.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = gates.get(oldestKey);
        if (oldest && oldest.queueSize === 0) {
          gates.delete(oldestKey);
        }
      }
    }
  };

  const getOrCreateGate = (key: string, now: number): GateState => {
    const existing = gates.get(key);
    if (existing) {
      existing.lastTouched = now;
      gates.delete(key);
      gates.set(key, existing);
      return existing;
    }
    pruneIdleGates(now);
    const created: GateState = {
      blockedUntil: 0,
      nextReleaseAt: 0,
      queueSize: 0,
      consecutiveRateLimits: 0,
      lastTouched: now,
      waiters: new Set()
    };
    gates.set(key, created);
    return created;
  };

  const closeGate = (
    key: string,
    delayMs: number,
    status: number,
    source: RateLimitHeaderSource | "backoff",
    proactive: boolean
  ): number => {
    const now = clock();
    const clampedDelay = Math.max(0, Math.min(maxDelayMs, Math.ceil(delayMs)));
    const state = getOrCreateGate(key, now);
    const candidateUntil = now + clampedDelay;
    if (candidateUntil > state.blockedUntil) {
      state.blockedUntil = candidateUntil;
    }
    if (state.blockedUntil > state.nextReleaseAt) {
      state.nextReleaseAt = state.blockedUntil;
    }
    emit({
      type: "gate:close",
      key,
      delayMs: clampedDelay,
      blockedUntil: state.blockedUntil,
      status,
      source,
      proactive
    });
    return clampedDelay;
  };

  const waitForGate = async (
    key: string,
    signal?: AbortSignal | null
  ): Promise<void> => {
    if (signal?.aborted) {
      counters.aborted += 1;
      throw createAbortError(signal);
    }
    const state = gates.get(key);
    if (!state) {
      return;
    }
    const initialNow = clock();
    if (state.blockedUntil <= initialNow && state.nextReleaseAt <= initialNow) {
      return;
    }
    state.queueSize += 1;
    try {
      while (true) {
        if (signal?.aborted) {
          counters.aborted += 1;
          throw createAbortError(signal);
        }
        const now = clock();
        if (state.blockedUntil <= now && state.nextReleaseAt <= now) {
          break;
        }
        const slotBase = Math.max(state.blockedUntil, state.nextReleaseAt);
        const step =
          jitterMs > 0 ? Math.floor(random() * jitterMs) + 1 : 0;
        const target = slotBase + step;
        state.nextReleaseAt = target;
        const waitMs = Math.max(0, target - now);
        counters.gateWaits += 1;
        emit({
          type: "gate:wait",
          key,
          waitMs,
          queueSize: state.queueSize
        });
        try {
          await sleepWithWake(waitMs, state.waiters, signal);
        } catch (err) {
          if (isAbortError(err, signal)) {
            counters.aborted += 1;
          }
          throw err;
        }
        if (signal?.aborted) {
          counters.aborted += 1;
          throw createAbortError(signal);
        }
        if (state.blockedUntil <= clock()) {
          break;
        }
      }
    } finally {
      state.queueSize = Math.max(0, state.queueSize - 1);
    }
  };

  const gatedFetch = async (
    input: RequestInfo | URL,
    init?: RetryGateRequestInit
  ): Promise<Response> => {
    counters.requests += 1;
    const url = extractUrl(input);
    const cleanInit = stripGateInit(init);
    const signal =
      cleanInit?.signal ??
      (typeof Request !== "undefined" && input instanceof Request
        ? input.signal
        : undefined);
    const maxAttempts = Math.max(
      1,
      Math.floor(init?.maxAttempts ?? defaultMaxAttempts)
    );
    const key = init?.retryGateKey ?? keyResolver(url, cleanInit, input);
    const isRequestObj = typeof Request !== "undefined" && input instanceof Request;
    const canReplayBody = !isReadableStreamBody(cleanInit?.body);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await waitForGate(key, signal);

      const attemptInput =
        isRequestObj && attempt < maxAttempts && canReplayBody
          ? input.clone()
          : input;

      let response: Response;
      counters.networkCalls += 1;
      try {
        response = await fetchImpl(attemptInput, cleanInit);
      } catch (err) {
        if (isAbortError(err, signal)) {
          counters.aborted += 1;
          throw err;
        }
        if (!retryOnNetworkError || !canReplayBody || attempt >= maxAttempts) {
          throw err;
        }
        const state = getOrCreateGate(key, clock());
        state.consecutiveRateLimits += 1;
        const backoff = Math.min(
          maxDelayMs,
          baseDelayMs * Math.pow(2, state.consecutiveRateLimits - 1)
        );
        const step = jitterMs > 0 ? Math.floor(random() * jitterMs) : 0;
        const delayMs = Math.min(maxDelayMs, backoff + step);
        counters.retries += 1;
        emit({
          type: "retry",
          key,
          attempt,
          maxAttempts,
          delayMs,
          status: null
        });
        await sleepWithWake(delayMs, state.waiters, signal);
        continue;
      }

      const now = clock();
      const status = response.status;
      const shouldRetryHeader = response.headers
        .get("x-should-retry")
        ?.trim()
        .toLowerCase();

      if (shouldRetryHeader === "false") {
        counters.fastFails += 1;
        emit({
          type: "fast-fail",
          key,
          status,
          reason: "x-should-retry: false"
        });
        return response;
      }

      const parsed = parseRateLimitHeaders(response.headers, now);

      if (response.ok) {
        const existing = gates.get(key);
        if (existing) {
          existing.consecutiveRateLimits = 0;
        }
        if (proactiveThrottle && parsed && parsed.exhausted && parsed.delayMs > 0) {
          counters.proactiveThrottles += 1;
          closeGate(key, parsed.delayMs, status, parsed.source, true);
        }
        return response;
      }

      const isRateLimited403 =
        status === 403 &&
        parsed !== null &&
        (parsed.exhausted ||
          parsed.source === "retry-after" ||
          parsed.source === "x-retry-after");

      if (nonRetryableStatuses.has(status) || (status === 403 && !isRateLimited403)) {
        counters.fastFails += 1;
        emit({
          type: "fast-fail",
          key,
          status,
          reason: status === 402 ? "spend-cap" : "non-retryable-status"
        });
        return response;
      }

      const isConfiguredRetry = retryStatuses.has(status) || isRateLimited403;
      if (!isConfiguredRetry) {
        return response;
      }

      if (isRetryableHook) {
        const allow = await isRetryableHook(response, attempt);
        if (!allow) {
          counters.fastFails += 1;
          emit({
            type: "fast-fail",
            key,
            status,
            reason: "custom-guard"
          });
          return response;
        }
      }

      counters.rateLimits += 1;
      const state = getOrCreateGate(key, now);
      state.consecutiveRateLimits += 1;

      let delayMs: number;
      let source: RateLimitHeaderSource | "backoff";
      if (parsed !== null) {
        delayMs = parsed.delayMs;
        source = parsed.source;
      } else {
        delayMs = Math.min(
          maxDelayMs,
          baseDelayMs * Math.pow(2, state.consecutiveRateLimits - 1)
        );
        source = "backoff";
      }

      const appliedDelay = closeGate(key, delayMs, status, source, false);

      if (attempt >= maxAttempts || !canReplayBody) {
        return response;
      }

      cancelBody(response);
      counters.retries += 1;
      emit({
        type: "retry",
        key,
        attempt,
        maxAttempts,
        delayMs: appliedDelay,
        status
      });
    }

    throw new Error("Retry gate exhausted attempts unexpectedly.");
  };

  const api = gatedFetch as RetryGateFetch;

  api.getGate = (key: string): GateSnapshot | undefined => {
    const state = gates.get(key);
    if (!state) {
      return undefined;
    }
    const now = clock();
    return {
      key,
      blockedUntil: state.blockedUntil,
      remainingMs: Math.max(0, state.blockedUntil - now),
      queueSize: state.queueSize,
      consecutiveRateLimits: state.consecutiveRateLimits
    };
  };

  api.clearGate = (key?: string): void => {
    if (key !== undefined) {
      const state = gates.get(key);
      if (state) {
        state.blockedUntil = 0;
        state.nextReleaseAt = 0;
        state.consecutiveRateLimits = 0;
        for (const wake of [...state.waiters]) {
          wake();
        }
        if (state.queueSize === 0) {
          gates.delete(key);
        }
      }
      return;
    }
    for (const [k, state] of [...gates]) {
      state.blockedUntil = 0;
      state.nextReleaseAt = 0;
      state.consecutiveRateLimits = 0;
      for (const wake of [...state.waiters]) {
        wake();
      }
      if (state.queueSize === 0) {
        gates.delete(k);
      }
    }
  };

  api.stats = (): RetryGateStats => {
    const now = clock();
    let activeGates = 0;
    for (const state of gates.values()) {
      if (state.blockedUntil > now || state.queueSize > 0) {
        activeGates += 1;
      }
    }
    return {
      ...counters,
      activeGates
    };
  };

  api.resetStats = (): void => {
    counters.requests = 0;
    counters.networkCalls = 0;
    counters.gateWaits = 0;
    counters.retries = 0;
    counters.rateLimits = 0;
    counters.proactiveThrottles = 0;
    counters.fastFails = 0;
    counters.aborted = 0;
  };

  return api;
}
