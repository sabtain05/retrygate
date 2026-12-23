import assert from "node:assert/strict";
import test from "node:test";
import {
  createRetryGate,
  defaultKey,
  getHeader,
  parseDurationMs,
  parseRateLimitHeaders,
  parseRetryAfterMs
} from "../dist/esm/index.js";

test("parseDurationMs parses ms, s, m, h, d, compound, and plain seconds", () => {
  assert.equal(parseDurationMs("250ms"), 250);
  assert.equal(parseDurationMs("1s"), 1000);
  assert.equal(parseDurationMs("1.5s"), 1500);
  assert.equal(parseDurationMs("2m30s"), 150_000);
  assert.equal(parseDurationMs("1h2m3s"), 3_723_000);
  assert.equal(parseDurationMs("12"), 12_000);
  assert.equal(parseDurationMs("0"), 0);
  assert.equal(parseDurationMs(""), null);
  assert.equal(parseDurationMs("invalid"), null);
  assert.equal(parseDurationMs("10s garbage"), null);
});

test("parseRetryAfterMs parses delta seconds and HTTP-dates", () => {
  const now = Date.UTC(2026, 11, 23, 8, 14, 48);
  assert.equal(parseRetryAfterMs("12", now), 12_000);
  assert.equal(parseRetryAfterMs("0", now), 0);
  assert.equal(
    parseRetryAfterMs("Wed, 23 Dec 2026 08:15:00 GMT", now),
    12_000
  );
  assert.equal(
    parseRetryAfterMs("Wed, 23 Dec 2026 08:14:00 GMT", now),
    0
  );
  assert.equal(parseRetryAfterMs("not-a-date", now), null);
});

test("parseRateLimitHeaders parses IETF RateLimit, legacy x-ratelimit, OpenAI, and Anthropic headers", () => {
  const now = Date.UTC(2026, 11, 23, 8, 0, 0);

  const ietf1 = parseRateLimitHeaders(
    new Headers({ RateLimit: "limit=100, remaining=0, reset=7" }),
    now
  );
  assert.deepEqual(ietf1, {
    delayMs: 7000,
    remaining: 0,
    exhausted: true,
    source: "ietf-ratelimit"
  });

  const ietf2 = parseRateLimitHeaders(
    new Headers({ RateLimit: '"default";r=0;t=15' }),
    now
  );
  assert.deepEqual(ietf2, {
    delayMs: 15_000,
    remaining: 0,
    exhausted: true,
    source: "ietf-ratelimit"
  });

  const legacySec = parseRateLimitHeaders(
    new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(now / 1000) + 9)
    }),
    now
  );
  assert.equal(legacySec?.delayMs, 9000);
  assert.equal(legacySec?.exhausted, true);
  assert.equal(legacySec?.source, "x-ratelimit-reset");

  const legacyMs = parseRateLimitHeaders(
    new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(now + 4500)
    }),
    now
  );
  assert.equal(legacyMs?.delayMs, 4500);

  const openai = parseRateLimitHeaders(
    new Headers({
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "1s",
      "x-ratelimit-remaining-tokens": "0",
      "x-ratelimit-reset-tokens": "250ms"
    }),
    now
  );
  assert.equal(openai?.delayMs, 1000);
  assert.equal(openai?.exhausted, true);
  assert.equal(openai?.source, "llm-reset");

  const anthropic = parseRateLimitHeaders(
    new Headers({
      "anthropic-ratelimit-tokens-remaining": "0",
      "anthropic-ratelimit-tokens-reset": "2026-12-23T08:00:06Z"
    }),
    now
  );
  assert.equal(anthropic?.delayMs, 6000);
  assert.equal(anthropic?.exhausted, true);
  assert.equal(anthropic?.source, "anthropic-reset");

  const nonExhausted = parseRateLimitHeaders(
    new Headers({
      "x-ratelimit-remaining": "5",
      "x-ratelimit-reset": "10"
    }),
    now
  );
  assert.equal(nonExhausted, null);
});

test("getHeader reads case-insensitively from Headers, tuples, and plain objects", () => {
  assert.equal(
    getHeader(new Headers({ Authorization: "Bearer a" }), "authorization"),
    "Bearer a"
  );
  assert.equal(
    getHeader([["X-Api-Key", "k1"]], "x-api-key"),
    "k1"
  );
  assert.equal(
    getHeader({ Authorization: "Bearer b" }, "authorization"),
    "Bearer b"
  );
  assert.equal(getHeader(undefined, "authorization"), undefined);
});

test("defaultKey extracts origin and handles relative URLs", () => {
  assert.equal(
    defaultKey("https://api.openai.com/v1/responses?foo=1"),
    "https://api.openai.com"
  );
  assert.equal(defaultKey("/v1/chat?x=1"), "/v1/chat");
});

test("40 concurrent requests share a single gate on 429 and all finish 200 OK", async () => {
  let windowStart = Date.now();
  let callsInWindow = 0;
  let total429s = 0;
  const windowMs = 120;
  const limit = 10;

  const mockFetch = async () => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      callsInWindow = 0;
    }
    callsInWindow += 1;
    if (callsInWindow > limit) {
      total429s += 1;
      const resetSec = Math.max(
        0.04,
        (windowMs - (now - windowStart)) / 1000
      );
      return new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": resetSec.toFixed(3) }
      });
    }
    return new Response("ok", { status: 200 });
  };

  const gatedFetch = createRetryGate({
    fetch: mockFetch,
    maxAttempts: 6,
    jitterMs: 8
  });

  const results = await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, i * 2));
      }
      return gatedFetch(`https://api.example.com/items/${i}`);
    })
  );

  assert.equal(results.length, 40);
  assert.ok(results.every((r) => r.status === 200));
  const s = gatedFetch.stats();
  assert.equal(s.requests, 40);
  assert.ok(s.gateWaits > 20);
  assert.ok(total429s <= 5);
});

test("key partitioning isolates User A 429 from User B requests", async () => {
  let userACalls = 0;
  let userBFinishedAt = 0;
  const startedAt = Date.now();

  const mockFetch = async (_input, init) => {
    const auth = getHeader(init?.headers, "authorization");
    if (auth === "Bearer A") {
      userACalls += 1;
      if (userACalls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "Retry-After": "0.15" }
        });
      }
      return new Response("ok-a", { status: 200 });
    }
    userBFinishedAt = Date.now();
    return new Response("ok-b", { status: 200 });
  };

  const gatedFetch = createRetryGate({
    fetch: mockFetch,
    key: (url, init) =>
      `${new URL(url).origin}:${getHeader(init?.headers, "authorization") ?? "anon"}`,
    jitterMs: 5
  });

  const reqA = gatedFetch("https://api.example.com/v1", {
    headers: { Authorization: "Bearer A" }
  });
  await new Promise((r) => setTimeout(r, 20));
  const resB = await gatedFetch("https://api.example.com/v1", {
    headers: { Authorization: "Bearer B" }
  });
  const resA = await reqA;

  assert.equal(resB.status, 200);
  assert.equal(resA.status, 200);
  assert.ok(userBFinishedAt - startedAt < 100);
});

test("staggered wake-up spreads queued requests instead of firing simultaneously", async () => {
  const callTimes = [];
  let first = true;

  const mockFetch = async () => {
    callTimes.push(Date.now());
    if (first) {
      first = false;
      return new Response("limited", {
        status: 429,
        headers: { "Retry-After": "0.05" }
      });
    }
    return new Response("ok", { status: 200 });
  };

  const gatedFetch = createRetryGate({
    fetch: mockFetch,
    jitterMs: 25,
    random: () => 0.8
  });

  const p1 = gatedFetch("https://api.stagger.test/1");
  await new Promise((r) => setTimeout(r, 10));
  const p2 = gatedFetch("https://api.stagger.test/2");
  const p3 = gatedFetch("https://api.stagger.test/3");

  const results = await Promise.all([p1, p2, p3]);
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(callTimes.length, 4);
  const spread = callTimes[3] - callTimes[1];
  assert.ok(spread >= 30);
});

test("gate extension while sleeping forces still-waiting siblings to re-wait", async () => {
  let attempt = 0;
  const completedAt = [];
  const start = Date.now();

  const mockFetch = async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response("limited-1", {
        status: 429,
        headers: { "Retry-After": "0.04" }
      });
    }
    if (attempt === 2) {
      return new Response("limited-2", {
        status: 429,
        headers: { "Retry-After": "0.09" }
      });
    }
    completedAt.push(Date.now() - start);
    return new Response("ok", { status: 200 });
  };

  const gatedFetch = createRetryGate({
    fetch: mockFetch,
    maxAttempts: 5,
    jitterMs: 5,
    random: () => 0.5
  });

  const p1 = gatedFetch("https://api.extend.test/a");
  await new Promise((r) => setTimeout(r, 10));
  const p2 = gatedFetch("https://api.extend.test/b");

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(Math.min(...completedAt) >= 110);
});

test("proactive throttling closes gate on 200 OK when remaining is 0", async () => {
  const callTimes = [];
  const mockFetch = async () => {
    callTimes.push(Date.now());
    if (callTimes.length === 1) {
      return new Response("ok", {
        status: 200,
        headers: {
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "70ms"
        }
      });
    }
    return new Response("ok", { status: 200 });
  };

  const gatedFetch = createRetryGate({
    fetch: mockFetch,
    jitterMs: 0
  });

  const r1 = await gatedFetch("https://api.proactive.test/1");
  const r2 = await gatedFetch("https://api.proactive.test/2");
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(callTimes[1] - callTimes[0] >= 55);
  assert.equal(gatedFetch.stats().proactiveThrottles, 1);
  assert.equal(gatedFetch.stats().rateLimits, 0);
});

test("fast-fails 400, 401, 402 spend-cap, non-rate-limit 403, and x-should-retry: false", async () => {
  const cases = [
    new Response("bad request", { status: 400 }),
    new Response("unauthorized", { status: 401 }),
    new Response("spend cap", { status: 402 }),
    new Response("forbidden", { status: 403 }),
    new Response("hard cap", {
      status: 429,
      headers: { "Retry-After": "10", "x-should-retry": "false" }
    })
  ];

  for (const resp of cases) {
    let calls = 0;
    const gatedFetch = createRetryGate({
      fetch: async () => {
        calls += 1;
        return resp;
      },
      maxAttempts: 4
    });
    const out = await gatedFetch("https://api.fastfail.test/v1");
    assert.equal(out.status, resp.status);
    assert.equal(calls, 1);
    assert.equal(gatedFetch.stats().fastFails, 1);
    assert.equal(gatedFetch.getGate("https://api.fastfail.test"), undefined);
  }
});

test("retries GitHub-style 403 when x-ratelimit-remaining is 0", async () => {
  let calls = 0;
  const gatedFetch = createRetryGate({
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limit exceeded", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "0.04"
          }
        });
      }
      return new Response("ok", { status: 200 });
    },
    jitterMs: 0
  });

  const res = await gatedFetch("https://api.github.com/repos/a/b");
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
});

test("AbortSignal cancels a single waiter without affecting sibling requests", async () => {
  let calls = 0;
  const gatedFetch = createRetryGate({
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "Retry-After": "0.12" }
        });
      }
      return new Response("ok", { status: 200 });
    },
    jitterMs: 5
  });

  const p1 = gatedFetch("https://api.abort.test/1");
  await new Promise((r) => setTimeout(r, 15));

  const controller = new AbortController();
  const p2 = gatedFetch("https://api.abort.test/2", {
    signal: controller.signal
  });
  controller.abort(new Error("caller-cancelled"));

  await assert.rejects(p2, /caller-cancelled/);
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(gatedFetch.stats().aborted, 1);
});

test("clearGate wakes waiting requests immediately and resets gate state", async () => {
  let calls = 0;
  const start = Date.now();
  const gatedFetch = createRetryGate({
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "Retry-After": "10" }
        });
      }
      return new Response("ok", { status: 200 });
    },
    jitterMs: 0
  });

  const p1 = gatedFetch("https://api.clear.test/1");
  await new Promise((r) => setTimeout(r, 25));
  const snap = gatedFetch.getGate("https://api.clear.test");
  assert.ok(snap && snap.remainingMs > 5000);
  assert.equal(snap.queueSize, 1);

  gatedFetch.clearGate("https://api.clear.test");
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.ok(Date.now() - start < 500);
});

test("headerless 429 uses exponential fallback backoff and cancels discarded retry bodies", async () => {
  let calls = 0;
  let cancelledCount = 0;

  const gatedFetch = createRetryGate({
    fetch: async () => {
      calls += 1;
      if (calls <= 2) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("busy"));
          },
          cancel() {
            cancelledCount += 1;
          }
        });
        return new Response(stream, { status: 429 });
      }
      return new Response("ok", { status: 200 });
    },
    baseDelayMs: 20,
    jitterMs: 0,
    maxAttempts: 4
  });

  const res = await gatedFetch("https://api.backoff.test/v1");
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
  assert.equal(cancelledCount, 2);
});

test("Request object is cloned cleanly across retries and maxAttempts returns final 429", async () => {
  let calls = 0;
  const seenBodies = [];

  const gatedFetch = createRetryGate({
    fetch: async (input) => {
      calls += 1;
      if (input instanceof Request) {
        seenBodies.push(await input.text());
      }
      return new Response("still limited", {
        status: 429,
        headers: { "Retry-After": "0.01" }
      });
    },
    maxAttempts: 3,
    jitterMs: 0
  });

  const req = new Request("https://api.clone.test/v1", {
    method: "POST",
    body: JSON.stringify({ hello: "world" })
  });
  const res = await gatedFetch(req);
  assert.equal(res.status, 429);
  assert.equal(calls, 3);
  assert.deepEqual(seenBodies, [
    '{"hello":"world"}',
    '{"hello":"world"}',
    '{"hello":"world"}'
  ]);
});

test("events, maxKeys eviction, and resetStats behave deterministically", async () => {
  const events = [];
  const gatedFetch = createRetryGate({
    fetch: async () =>
      new Response("ok", {
        status: 200,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "0.01"
        }
      }),
    maxKeys: 2,
    jitterMs: 0,
    onEvent: (e) => events.push(e)
  });

  await gatedFetch("https://a.test/1");
  await gatedFetch("https://b.test/1");
  await new Promise((r) => setTimeout(r, 25));
  await gatedFetch("https://c.test/1");

  assert.equal(gatedFetch.getGate("https://a.test"), undefined);
  assert.ok(gatedFetch.getGate("https://c.test") !== undefined);
  assert.ok(events.some((e) => e.type === "gate:close" && e.proactive));

  gatedFetch.resetStats();
  assert.equal(gatedFetch.stats().requests, 0);
});
