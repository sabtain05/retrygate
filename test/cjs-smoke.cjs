const assert = require("node:assert/strict");
const {
  createRetryGate,
  defaultKey,
  getHeader,
  parseDurationMs,
  parseRateLimitHeaders,
  parseRetryAfterMs
} = require("../dist/cjs/index.cjs");

async function run() {
  assert.equal(typeof createRetryGate, "function");
  assert.equal(typeof defaultKey, "function");
  assert.equal(typeof getHeader, "function");
  assert.equal(parseDurationMs("250ms"), 250);
  assert.equal(parseRetryAfterMs("5"), 5000);
  const parsed = parseRateLimitHeaders(
    new Headers({ "Retry-After": "2" })
  );
  assert.equal(parsed.delayMs, 2000);

  let calls = 0;
  const gatedFetch = createRetryGate({
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("limited", {
          status: 429,
          headers: { "Retry-After": "0.02" }
        });
      }
      return new Response("ok", { status: 200 });
    },
    jitterMs: 0
  });

  const res = await gatedFetch("https://api.cjs.test/v1");
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  console.log("CJS smoke test passed.");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
