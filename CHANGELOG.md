# Changelog

All notable changes to `retrygate` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-23

### Added

- Shared per-key `fetch()` cooldown gate (`createRetryGate`) with bounded LRU key eviction (`maxKeys`) and staggered jittered wake-up queues (`jitterMs`) that re-check extended gates on wake-up.
- Universal HTTP rate-limit header parser (`parseRateLimitHeaders`, `parseRetryAfterMs`, `parseDurationMs`, `getHeader`) supporting `Retry-After` (delta-seconds and HTTP-date), IETF `RateLimit`, `RateLimit-Remaining`/`RateLimit-Reset`, legacy `x-ratelimit-*` (Unix ms, Unix seconds, delta), OpenAI `x-ratelimit-reset-requests`/`x-ratelimit-reset-tokens`, Anthropic ISO-8601 `anthropic-ratelimit-*-reset`, and `x-retry-after`.
- Proactive gate pacing on `2xx` responses reporting `remaining: 0`.
- Fast-fail handling for `400`, `401`, `402` spend-cap, non-rate-limit `403`, `404`, `405`, `409`, `410`, `413`, `422`, and `x-should-retry: false`, plus GitHub-style rate-limited `403` detection and custom `isRetryable` hook.
- Per-caller `AbortSignal` isolation, `Request` cloning across retries, discarded retry response body cancellation, and observability/control helpers (`getGate`, `clearGate`, `stats`, `resetStats`, `onEvent`).
- Dual ESM/CJS builds with TypeScript declarations (`.d.ts` and `.d.cts`), `node:test` test suite, CommonJS smoke test, and 40-worker comparison demo.
