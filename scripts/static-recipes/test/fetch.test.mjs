import test from "node:test";
import assert from "node:assert/strict";
import { getJson, isRetryable, HttpError, lastModified } from "../fetch.mjs";

// No real sleeping and no real network: record what the retry loop would have waited.
const harness = (responses) => {
  const slept = [], logs = [];
  let calls = 0;
  const fetchImpl = async () => {
    const r = responses[calls++];
    if (r instanceof Error) throw r;
    return r;
  };
  return {
    slept, logs, fetchImpl,
    get calls() { return calls; },
    opts: { fetchImpl, sleepImpl: async (ms) => { slept.push(ms); }, log: (m) => logs.push(m) },
  };
};
const ok = (body) => ({ ok: true, json: async () => body });
const status = (code) => ({ ok: false, status: code, json: async () => ({}) });
const timeout = () => Object.assign(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

test("a first-try success makes one call and never sleeps", async () => {
  const h = harness([ok([{ slug: "a" }])]);
  assert.deepEqual(await getJson("u", h.opts), [{ slug: "a" }]);
  assert.equal(h.calls, 1);
  assert.deepEqual(h.slept, []);
  assert.deepEqual(h.logs, []);
});

// The failure #79's deploy is exposed to: cold Aurora, ALB 504, then it comes good.
test("a 504 then a success recovers, and says so", async () => {
  const h = harness([status(504), ok([1])]);
  assert.deepEqual(await getJson("https://api.cohns.net/recipes", { ...h.opts, delays: [2_000, 8_000] }), [1]);
  assert.equal(h.calls, 2);
  assert.deepEqual(h.slept, [2_000]);
  assert.equal(
    h.logs[0],
    "warning: GET https://api.cohns.net/recipes failed (HTTP 504) — retrying in 2s (attempt 2 of 3)",
  );
});

test("a timed-out request is retried", async () => {
  const h = harness([timeout(), ok([1])]);
  assert.deepEqual(await getJson("u", { ...h.opts, delays: [1] }), [1]);
  assert.equal(h.calls, 2);
});

test("a connection error is retried", async () => {
  const h = harness([new TypeError("fetch failed"), ok([1])]);
  assert.deepEqual(await getJson("u", { ...h.opts, delays: [1] }), [1]);
  assert.equal(h.calls, 2);
});

// A reset mid-body during a cold start looks like this, not like a status code.
test("a body that stops mid-JSON is retried", async () => {
  const h = harness([
    { ok: true, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } },
    ok([1]),
  ]);
  assert.deepEqual(await getJson("u", { ...h.opts, delays: [1] }), [1]);
  assert.equal(h.calls, 2);
});

// The whole point of not retrying 4xx: a moved route must fail fast, not after minutes.
test("a 404 fails immediately without retrying", async () => {
  const h = harness([status(404), ok([1])]);
  await assert.rejects(() => getJson("u", { ...h.opts, delays: [1, 2, 3] }), /-> 404/);
  assert.equal(h.calls, 1);
  assert.deepEqual(h.slept, []);
});

test("giving up surfaces the last error after exhausting the schedule", async () => {
  const h = harness([status(503), status(503), status(503), status(503)]);
  await assert.rejects(() => getJson("u", { ...h.opts, delays: [1, 2, 3] }), /-> 503/);
  assert.equal(h.calls, 4, "one more attempt than there are delays");
  assert.deepEqual(h.slept, [1, 2, 3]);
});

test("delays: [] opts out of retrying", async () => {
  const h = harness([status(503), ok([1])]);
  await assert.rejects(() => getJson("u", { ...h.opts, delays: [] }), /-> 503/);
  assert.equal(h.calls, 1);
});

test("isRetryable: 5xx and non-HTTP failures yes, 4xx no", () => {
  assert.equal(isRetryable(new HttpError("u", 500)), true);
  assert.equal(isRetryable(new HttpError("u", 502)), true);
  assert.equal(isRetryable(new HttpError("u", 400)), false);
  assert.equal(isRetryable(new HttpError("u", 404)), false);
  assert.equal(isRetryable(new HttpError("u", 429)), false);
  assert.equal(isRetryable(new TypeError("fetch failed")), true);
  assert.equal(isRetryable(timeout()), true);
});

// The default schedule is a deploy-time budget: long enough for an Aurora resume,
// short enough that a genuinely dead API doesn't hold a deploy open for ages.
test("the default schedule is bounded to four attempts", async () => {
  const h = harness(Array.from({ length: 9 }, () => status(503)));
  await assert.rejects(() => getJson("u", { fetchImpl: h.fetchImpl, sleepImpl: async (ms) => h.slept.push(ms), log: () => {} }));
  assert.equal(h.calls, 4);
  assert.deepEqual(h.slept, [2_000, 8_000, 20_000]);
  assert.equal(h.slept.reduce((a, b) => a + b, 0) / 1000, 30, "30s of waiting, plus up to 4x30s of timeouts");
});

// --- lastModified ------------------------------------------------------------

const head = (st, lm) => async (url, init) => {
  assert.equal(init.method, "HEAD");
  return { ok: st < 400, status: st, headers: new Headers(lm ? { "last-modified": lm } : {}) };
};

test("lastModified returns the header as an ISO timestamp", async () => {
  assert.equal(await lastModified("u", { fetchImpl: head(200, "Mon, 10 Aug 2026 21:44:20 GMT") }), "2026-08-10T21:44:20.000Z");
});

test("lastModified is null, never a throw, when the date can't be learned", async () => {
  assert.equal(await lastModified("u", { fetchImpl: head(404, "Mon, 10 Aug 2026 21:44:20 GMT") }), null);
  assert.equal(await lastModified("u", { fetchImpl: head(200) }), null);
  assert.equal(await lastModified("u", { fetchImpl: head(200, "not a date") }), null);
  assert.equal(await lastModified("u", { fetchImpl: async () => { throw new TypeError("fetch failed"); } }), null);
});
