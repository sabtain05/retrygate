import type { ParsedRateLimit, RateLimitHeaderSource } from "./types.js";

const DURATION_TOKEN = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000
};

const HEADER_PAIRS: readonly [string, string, RateLimitHeaderSource][] = [
  ["ratelimit-remaining", "ratelimit-reset", "ratelimit-reset"],
  ["x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-reset"],
  ["x-ratelimit-remaining-requests", "x-ratelimit-reset-requests", "llm-reset"],
  ["x-ratelimit-remaining-tokens", "x-ratelimit-reset-tokens", "llm-reset"],
  [
    "anthropic-ratelimit-requests-remaining",
    "anthropic-ratelimit-requests-reset",
    "anthropic-reset"
  ],
  [
    "anthropic-ratelimit-tokens-remaining",
    "anthropic-ratelimit-tokens-reset",
    "anthropic-reset"
  ]
];

export function getHeader(
  headers: HeadersInit | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(target) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (entry && entry[0].toLowerCase() === target) {
        return entry[1];
      }
    }
    return undefined;
  }
  const record = headers as Record<string, string | undefined>;
  for (const k of Object.keys(record)) {
    if (k.toLowerCase() === target) {
      return record[k];
    }
  }
  return undefined;
}

export function parseDurationMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }
  let total = 0;
  let matched = false;
  let consumed = "";
  DURATION_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_TOKEN.exec(trimmed)) !== null) {
    const amount = Number(match[1]);
    const mult = UNIT_MS[(match[2] ?? "").toLowerCase()];
    if (!Number.isFinite(amount) || amount < 0 || mult === undefined) {
      return null;
    }
    matched = true;
    consumed += match[0];
    total += amount * mult;
  }
  if (!matched || consumed.replace(/\s+/g, "") !== trimmed.replace(/\s+/g, "")) {
    return null;
  }
  return Math.ceil(total);
}

export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isNaN(parsedDate) ? null : Math.max(0, Math.ceil(parsedDate - nowMs));
}

function parseIntHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name)?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseResetMs(
  value: string | null | undefined,
  nowMs: number
): number | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      return null;
    }
    if (num >= 1_000_000_000_000) {
      return Math.max(0, Math.ceil(num - nowMs));
    }
    if (num >= 1_000_000_000) {
      return Math.max(0, Math.ceil(num * 1000 - nowMs));
    }
    return Math.ceil(num * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil(dateMs - nowMs));
  }
  return parseDurationMs(trimmed);
}

export function parseRateLimitHeaders(
  headers: Headers,
  nowMs: number = Date.now()
): ParsedRateLimit | null {
  let bestDelay: number | null = null;
  let bestSource: RateLimitHeaderSource | null = null;
  let minRemaining: number | null = null;

  const trackRemaining = (val: number | null): void => {
    if (val !== null && (minRemaining === null || val < minRemaining)) {
      minRemaining = val;
    }
  };

  const trackDelay = (
    delay: number | null,
    source: RateLimitHeaderSource
  ): void => {
    if (delay !== null && delay >= 0 && (bestDelay === null || delay > bestDelay)) {
      bestDelay = delay;
      bestSource = source;
    }
  };

  trackDelay(parseRetryAfterMs(headers.get("retry-after"), nowMs), "retry-after");
  trackDelay(
    parseRetryAfterMs(headers.get("x-retry-after"), nowMs),
    "x-retry-after"
  );

  const ietfRaw = headers.get("ratelimit");
  if (ietfRaw) {
    const remMatch = /(?:^|[;,\s])(?:remaining|r)\s*=\s*(\d+)/i.exec(ietfRaw);
    const resetMatch = /(?:^|[;,\s])(?:reset|t)\s*=\s*(\d+(?:\.\d+)?)/i.exec(ietfRaw);
    const rem = remMatch?.[1] !== undefined ? Number(remMatch[1]) : null;
    const resetMs =
      resetMatch?.[1] !== undefined
        ? Math.ceil(Number(resetMatch[1]) * 1000)
        : null;
    trackRemaining(rem);
    if (resetMs !== null && Number.isFinite(resetMs) && (rem === null || rem <= 0)) {
      trackDelay(resetMs, "ietf-ratelimit");
    }
  }

  for (const [remKey, resetKey, source] of HEADER_PAIRS) {
    const rem = parseIntHeader(headers, remKey);
    trackRemaining(rem);
    const reset = parseResetMs(headers.get(resetKey), nowMs);
    if (reset !== null && (rem === null || rem <= 0)) {
      trackDelay(reset, source);
    }
  }

  if (bestDelay === null || bestSource === null) {
    return null;
  }

  return {
    delayMs: bestDelay,
    remaining: minRemaining,
    exhausted: minRemaining !== null && minRemaining <= 0,
    source: bestSource
  };
}
