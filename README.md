# retrygate

Zero-dependency, dual ESM/CJS header-driven `fetch()` retry and concurrency gate that shares live `Retry-After` and `RateLimit` cooldowns across all concurrent requests to the same host or API key.

## Why retrygate

Standard retry helpers (`p-retry`, `async-retry`, or per-request `withRetry` loops) track one request at a time. When 40 concurrent workers call a rate-limited API (OpenAI, Anthropic, Gemini, GitHub, Stripe, Shopify) and Request #1 hits `429 Too Many Requests` or `x-ratelimit-remaining: 0`, Requests #2–#40 keep firing blindly into the wall—burning retry budgets, triggering wake-up stampedes, and extending provider bans.

`retrygate` coordinates all concurrent callers through a shared per-key pause gate driven directly by live HTTP response headers:

- **Shared Per-Key Pause Gate**: Partitioned by origin, API key, or any custom key resolver (`Map<key, GateState>` with bounded LRU eviction via `maxKeys`). When one caller receives `429`, `503`, a rate-limited `403`, or proactive `remaining: 0`, every sibling pauses before opening a socket.
- **Universal Header Parser**: Automatically parses `Retry-After` (delta-seconds and HTTP-date), IETF `RateLimit` (`limit=..., remaining=0, reset=...` and `"default";r=0;t=...`), `RateLimit-Remaining`/`RateLimit-Reset`, legacy `x-ratelimit-remaining`/`x-ratelimit-reset` (Unix ms, Unix seconds, or delta), OpenAI `x-ratelimit-reset-requests`/`x-ratelimit-reset-tokens` (`250ms`, `1s`, `2m30s`), Anthropic ISO-8601 `anthropic-ratelimit-*-reset`, and `x-retry-after`.
- **Proactive Pacing on 2xx**: When a `200 OK` response reports `remaining: 0` with a reset window, `retrygate` closes the gate proactively so the next request waits instead of triggering a `429`.
- **Staggered Wake-Up Queue**: Waiting requests reserve jittered release slots (`jitterMs`) when the gate opens and re-check the gate on wake-up if a sibling extends the cooldown.
- **Fast-Fail & Resource Safety**: Immediately surfaces `400`, `401`, `402` (spend-cap), non-rate-limit `403`, `404`, `422`, and `x-should-retry: false` without retrying; clones `Request` objects cleanly across retries; cancels discarded retry response bodies to prevent Node/Undici socket leaks; isolates per-caller `AbortSignal` cancellations.

## Install

```bash
npm install retrygate
```

Requires Node.js `>= 18.0.0` or any Web Standard `fetch()` runtime (Cloudflare Workers, Deno, Bun, Vercel Edge, browsers).

## Quick Start

```ts
import { createRetryGate, getHeader } from "retrygate";

const gatedFetch = createRetryGate({
  key: (url, init) =>
    `${new URL(url).origin}:${getHeader(init?.headers, "authorization") ?? "anon"}`,
  maxAttempts: 4,
  jitterMs: 400
});

const res = await gatedFetch("https://api.openai.com/v1/responses", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ model: "gpt-4.1-mini", input: "Hello" })
});
```

CommonJS is supported out of the box:

```js
const { createRetryGate } = require("retrygate");
```

## API

### `createRetryGate(options?)`

Returns a drop-in `fetch`-compatible function (`RetryGateFetch`) with attached inspection and control methods.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `fetch` | `FetchLike` | `globalThis.fetch` | Custom `fetch` implementation. |
| `key` | `(url, init?, input?) => string` | `defaultKey` (`origin`) | Partitions shared gates by host, tenant, or auth token. |
| `maxAttempts` | `number` | `4` | Maximum total attempts per request (overridable per call via `init.maxAttempts`). |
| `jitterMs` | `number` | `250` | Maximum random stagger added per queued wake-up slot (`0` disables staggering). |
| `baseDelayMs` | `number` | `500` | Initial exponential backoff delay when a `429`/`503` has no rate-limit headers. |
| `maxDelayMs` | `number` | `60000` | Upper bound in milliseconds for any single gate cooldown or backoff wait. |
| `maxKeys` | `number` | `1000` | Maximum tracked gate keys before idle LRU eviction. |
| `proactiveThrottle` | `boolean` | `true` | Closes the gate proactively on `2xx` responses reporting `remaining: 0`. |
| `retryOnNetworkError` | `boolean` | `true` | Retries non-abort network errors with exponential backoff. |
| `retryStatuses` | `readonly number[]` | `[429, 503]` | HTTP statuses that trigger gate closure and retry. Rate-limited `403` responses with `remaining: 0` or `Retry-After` are also handled automatically. |
| `nonRetryableStatuses` | `readonly number[]` | `[400, 401, 402, 404, 405, 409, 410, 413, 422]` | HTTP statuses that fast-fail immediately without retrying. |
| `isRetryable` | `(res, attempt) => boolean \| Promise<boolean>` | `undefined` | Optional custom guard to fast-fail specific error payloads (such as billing or quota exhaustion). |
| `onEvent` | `(event: RetryGateEvent) => void` | `undefined` | Structured lifecycle hook for `gate:close`, `gate:wait`, `retry`, and `fast-fail`. |
| `clock` | `() => number` | `Date.now` | Custom monotonic or test clock. |
| `random` | `() => number` | `Math.random` | Custom RNG for deterministic tests. |

### Per-Request Overrides

`gatedFetch(input, init)` accepts standard `RequestInit` plus two optional fields stripped before calling the underlying `fetch`:

- `retryGateKey?: string` — overrides the computed gate key for a single call.
- `maxAttempts?: number` — overrides `maxAttempts` for a single call.

### Control & Observability Methods

- `gatedFetch.getGate(key)` — returns `{ key, blockedUntil, remainingMs, queueSize, consecutiveRateLimits }` or `undefined`.
- `gatedFetch.clearGate(key?)` — resets one gate (or all gates) and immediately wakes any waiting callers.
- `gatedFetch.stats()` — returns `{ requests, networkCalls, gateWaits, retries, rateLimits, proactiveThrottles, fastFails, aborted, activeGates }`.
- `gatedFetch.resetStats()` — resets all counters to zero.

### Exported Header Utilities

- `parseRateLimitHeaders(headers, nowMs?)` — returns `{ delayMs, remaining, exhausted, source }` or `null`.
- `parseRetryAfterMs(value, nowMs?)` — parses `Retry-After` delta-seconds and IMF-fixdate HTTP-dates.
- `parseDurationMs(value)` — parses `ms`, `s`, `m`, `h`, `d`, compound durations (`2m30s`), and plain seconds.
- `getHeader(headers, name)` — case-insensitive header lookup for `Headers`, `[key, value][]`, and plain objects.
- `defaultKey(url, init?, input?)` — extracts `new URL(url).origin` with a safe fallback for relative URLs.

## Local Demo

Run the included 40-worker comparison script:

```bash
npm run build
npm run demo
```

Sample output against a 10 req / 600ms mock API:

```text
--- BEFORE: 40 concurrent workers with blind per-request retry ---
Completed: 30/40 OK | Network calls: 118 | 429 storm hits: 88 | Elapsed: 1797ms

--- AFTER: 40 concurrent workers with retrygate ---
Completed: 40/40 OK | Network calls: 40 | 429 hits: 0 | Proactive pauses: 4 | Gate waits: 60 | Elapsed: 1881ms
```

## License

MIT

---

<strong>A Sabtain Ali Production</strong>
