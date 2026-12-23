import { createRetryGate } from "../dist/esm/index.js";

function createMockRateLimitedApi(limitPerWindow, windowMs) {
  let windowStart = Date.now();
  let count = 0;
  let totalCalls = 0;
  let total429s = 0;

  const mockFetch = async () => {
    totalCalls += 1;
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      count = 0;
    }
    count += 1;
    const remaining = Math.max(0, limitPerWindow - count);
    const resetSec = Math.max(0.05, (windowMs - (now - windowStart)) / 1000);
    if (count > limitPerWindow) {
      total429s += 1;
      return new Response("Too Many Requests", {
        status: 429,
        headers: {
          "Retry-After": resetSec.toFixed(2),
          "x-ratelimit-remaining": "0"
        }
      });
    }
    return new Response("OK", {
      status: 200,
      headers: {
        "x-ratelimit-remaining": String(remaining),
        "x-ratelimit-reset": resetSec.toFixed(2)
      }
    });
  };

  return {
    mockFetch,
    metrics: () => ({ totalCalls, total429s })
  };
}

async function blindRetryFetch(mockFetch, url, maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await mockFetch(url);
    if (res.status !== 429 || attempt === maxAttempts) {
      return res;
    }
    const waitMs = Number(res.headers.get("Retry-After") ?? "0.5") * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function runWorkers(totalRequests, invoke) {
  return Promise.all(
    Array.from({ length: totalRequests }, async (_, i) => {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, i * 4));
      }
      return invoke(`https://api.demo.local/v1/${i}`);
    })
  );
}

async function main() {
  const totalRequests = 40;
  const limitPerWindow = 10;
  const windowMs = 600;

  console.log("--- BEFORE: 40 concurrent workers with blind per-request retry ---");
  const beforeApi = createMockRateLimitedApi(limitPerWindow, windowMs);
  const t0 = Date.now();
  const beforeResults = await runWorkers(totalRequests, (url) =>
    blindRetryFetch(beforeApi.mockFetch, url, 5)
  );
  const beforeOk = beforeResults.filter((r) => r.status === 200).length;
  const beforeMetrics = beforeApi.metrics();
  console.log(
    `Completed: ${beforeOk}/${totalRequests} OK | Network calls: ${beforeMetrics.totalCalls} | 429 storm hits: ${beforeMetrics.total429s} | Elapsed: ${Date.now() - t0}ms`
  );

  console.log("\n--- AFTER: 40 concurrent workers with retrygate ---");
  const afterApi = createMockRateLimitedApi(limitPerWindow, windowMs);
  const gatedFetch = createRetryGate({
    fetch: afterApi.mockFetch,
    maxAttempts: 6,
    jitterMs: 12
  });
  const t1 = Date.now();
  const afterResults = await runWorkers(totalRequests, (url) =>
    gatedFetch(url)
  );
  const afterOk = afterResults.filter((r) => r.status === 200).length;
  const afterMetrics = afterApi.metrics();
  const stats = gatedFetch.stats();
  console.log(
    `Completed: ${afterOk}/${totalRequests} OK | Network calls: ${afterMetrics.totalCalls} | 429 hits: ${afterMetrics.total429s} | Proactive pauses: ${stats.proactiveThrottles} | Gate waits: ${stats.gateWaits} | Elapsed: ${Date.now() - t1}ms`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
