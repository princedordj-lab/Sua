import assert from "node:assert/strict";
import {
  AiError,
  chatCompletion,
  classifyStatus,
  isAiError,
  parseRetryAfter,
  rateLimitRetryDelay,
  timeoutForDeadline,
} from "../src/lib/ai.js";
import { notePipeline } from "../src/config/ai-pipeline.js";
import { mapWithLimit } from "../src/lib/note-pipeline.js";

console.log("=== AI error classification checks ===");

const cases = [
  [400, "bad_request", false],
  [401, "auth", false],
  [402, "quota", false],
  [403, "auth", false],
  [408, "timeout", true],
  [413, "too_large", false],
  [429, "rate_limit", true],
  [500, "transient", true],
  [503, "transient", true],
  [418, "bad_request", false],
];
for (const [status, kind, retryable] of cases) {
  const [actualKind, actualRetryable] = classifyStatus(status);
  assert.equal(actualKind, kind, `status ${status} kind`);
  assert.equal(actualRetryable, retryable, `status ${status} retryable`);
}
console.log("✓ statuses map to auth/quota/too_large/rate_limit/transient/bad_request");

assert.equal(parseRetryAfter("12"), 12_000);
assert.equal(parseRetryAfter("0"), 0);
assert.equal(parseRetryAfter(""), null);
assert.equal(parseRetryAfter(null), null);
assert.equal(parseRetryAfter("not a date"), null);
const soon = new Date(Date.now() + 30_000).toUTCString();
const retryAt = parseRetryAfter(soon);
assert.ok(retryAt != null && retryAt > 20_000 && retryAt <= 31_000, "HTTP date Retry-After");
console.log("✓ Retry-After parses seconds and HTTP dates");

assert.equal(timeoutForDeadline(null), 120_000);
assert.equal(timeoutForDeadline(Date.now() + 60_000), 50_000);
assert.equal(timeoutForDeadline(Date.now() + 2_000), 5_000, "floor");
assert.equal(timeoutForDeadline(Date.now() + 10 * 60_000), 120_000, "cap");
console.log("✓ call timeouts are clamped under the runner deadline");

const auth = new AiError("auth", "no key", { status: 401 });
assert.equal(isAiError(auth), true);
assert.equal(isAiError(auth, "auth"), true);
assert.equal(isAiError(auth, "rate_limit"), false);
assert.equal(auth.status, 401);
assert.equal(auth.retryable, false);
console.log("✓ AiError keeps kind, status and retryability");

assert.ok(
  notePipeline.digestConcurrency <= 2,
  `digest pool defaults within the provider's 2-request cap (got ${notePipeline.digestConcurrency})`,
);
console.log("✓ Digest concurrency defaults to the provider's 2-request cap");

assert.equal(rateLimitRetryDelay({ attempt: 1, retryAfterMs: 5_000, random: () => 0 }), 5_000);
assert.equal(rateLimitRetryDelay({ attempt: 1, retryAfterMs: 5_000, random: () => 1 }), 5_500);
assert.equal(rateLimitRetryDelay({ attempt: 1, retryAfterMs: 0, random: () => 1 }), 0);
assert.equal(rateLimitRetryDelay({ attempt: 1, retryAfterMs: null, random: () => 0 }), 1_000);
assert.equal(rateLimitRetryDelay({ attempt: 2, retryAfterMs: null, random: () => 0 }), 2_000);
console.log("✓ 429 retry delay honours Retry-After and falls back to backoff");

const okBody = JSON.stringify({
  model: "test",
  choices: [{ message: { content: "ok" } }],
  usage: {},
});
const stubResponse = (status, { retryAfter = null, body = okBody } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name === "retry-after" ? retryAfter : null) },
  text: async () => body,
});

async function withChatFetch(fetchImpl, maxConcurrency, run) {
  const previousKey = process.env.XKIRO_API_KEY;
  const previousMax = process.env.XKIRO_MAX_CONCURRENCY;
  const originalFetch = globalThis.fetch;
  process.env.XKIRO_API_KEY = "test-key";
  if (maxConcurrency == null) delete process.env.XKIRO_MAX_CONCURRENCY;
  else process.env.XKIRO_MAX_CONCURRENCY = String(maxConcurrency);
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey == null) delete process.env.XKIRO_API_KEY;
    else process.env.XKIRO_API_KEY = previousKey;
    if (previousMax == null) delete process.env.XKIRO_MAX_CONCURRENCY;
    else process.env.XKIRO_MAX_CONCURRENCY = previousMax;
  }
}

{
  let active = 0;
  let peak = 0;
  await withChatFetch(
    async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return stubResponse(200);
    },
    2,
    async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          chatCompletion({ system: "s", user: `u${index}`, model: "m" }),
        ),
      );
      assert.equal(results.every((result) => result.text === "ok"), true);
      assert.ok(peak <= 2, `all chat calls shared the 2-slot gate (peak ${peak})`);
      assert.equal(peak, 2, "the gate still runs up to the cap in parallel");
    },
  );
}
console.log("✓ All chat calls in the process share one concurrency gate");

{
  let calls = 0;
  await withChatFetch(
    async () => {
      calls += 1;
      if (calls === 1) {
        return stubResponse(429, {
          retryAfter: "0",
          body: JSON.stringify({ error: { message: "Concurrency limit reached" } }),
        });
      }
      return stubResponse(200);
    },
    2,
    async () => {
      const result = await chatCompletion({ system: "s", user: "u", model: "m" });
      assert.equal(result.text, "ok");
      assert.equal(calls, 2, "a short concurrency 429 is retried once and succeeds");
    },
  );
}
console.log("✓ A short concurrency 429 is waited out and retried");

{
  let calls = 0;
  await withChatFetch(
    async () => {
      calls += 1;
      return stubResponse(429, { retryAfter: "0" });
    },
    2,
    async () => {
      await assert.rejects(
        () => chatCompletion({ system: "s", user: "u", model: "m" }),
        (error) => {
          assert.ok(error instanceof AiError);
          assert.equal(error.kind, "rate_limit");
          assert.equal(error.retryAfterMs, 0);
          assert.equal(error.retryable, true);
          return true;
        },
      );
      assert.equal(calls, 3, "429 retries are bounded to three attempts");
    },
  );
}
console.log("✓ Persistent 429s throw the typed rate limit after bounded retries");

{
  let calls = 0;
  await withChatFetch(
    async () => {
      calls += 1;
      return stubResponse(429, { retryAfter: "30" });
    },
    2,
    async () => {
      await assert.rejects(
        () => chatCompletion({ system: "s", user: "u", model: "m" }),
        (error) => error instanceof AiError && error.kind === "rate_limit" && error.retryAfterMs === 30_000,
      );
      assert.equal(calls, 1, "a long Retry-After is surfaced immediately so the job can park");
    },
  );
}
console.log("✓ A long Retry-After is not retried inline");

{
  let calls = 0;
  await withChatFetch(
    async () => {
      calls += 1;
      return stubResponse(401, { body: JSON.stringify({ error: "unauthorized" }) });
    },
    2,
    async () => {
      await assert.rejects(
        () => chatCompletion({ system: "s", user: "u", model: "m" }),
        (error) => error instanceof AiError && error.kind === "auth",
      );
      assert.equal(calls, 1, "auth failures are never retried");
    },
  );
}
console.log("✓ Non-rate-limit failures are not retried");

{
  const rateLimit = new AiError("rate_limit", "busy", { status: 429, retryable: true });
  let started = 0;
  await assert.rejects(
    () =>
      mapWithLimit([1, 2, 3, 4, 5], 2, async (item) => {
        started += 1;
        if (item === 1) throw rateLimit;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return item;
      }),
    (error) => error === rateLimit,
  );
  assert.equal(started, 2, "no new chunks are scheduled after a rate limit");
}
console.log("✓ mapWithLimit stops scheduling new work after a rate limit");

console.log("\nAll AI error checks passed.");
