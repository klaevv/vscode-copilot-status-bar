const assert = require("node:assert/strict");
const test = require("node:test");
const { nextQuotaViewState } = require("../out/quotaRefresh.js");

const snapshot = {
  planName: "business",
  entitlement: 300,
  unlimited: false,
  percentRemaining: 60,
  percentUsed: 40,
  overageEnabled: false,
  overageUsed: 0,
  resetDate: new Date("2026-09-01T08:30:00.000Z"),
  resetDateHasTime: true,
  capturedAt: new Date("2026-08-26T12:00:00.000Z"),
};

test("a successful refresh replaces the snapshot and clears stale", () => {
  const newerSnapshot = { ...snapshot, capturedAt: new Date("2026-08-26T12:05:00.000Z") };
  const previous = { kind: "ok", snapshot, stale: true };

  const next = nextQuotaViewState(previous, { kind: "ok", snapshot: newerSnapshot });

  assert.deepEqual(next, { kind: "ok", snapshot: newerSnapshot, stale: false });
  assert.equal(next.snapshot, newerSnapshot);
});

test("failed refreshes keep the same snapshot and mark it stale", () => {
  const previous = { kind: "ok", snapshot, stale: false };
  const result = { kind: "error" };

  const next = nextQuotaViewState(previous, result);
  const repeated = nextQuotaViewState(next, result);

  assert.deepEqual(next, { kind: "ok", snapshot, stale: true });
  assert.deepEqual(repeated, next);
  assert.equal(repeated.snapshot, snapshot);
  assert.equal(previous.stale, false);
});

test("a failed refresh without a snapshot shows unavailable", () => {
  assert.deepEqual(
    nextQuotaViewState({ kind: "unavailable" }, { kind: "error" }),
    { kind: "unavailable" },
  );
});

test("a refresh without a session clears the cached snapshot and shows sign-in", () => {
  const previous = { kind: "ok", snapshot, stale: true };

  const next = nextQuotaViewState(previous, { kind: "signedOut" });

  assert.deepEqual(next, { kind: "signedOut" });
  assert.deepEqual(nextQuotaViewState(next, { kind: "error" }), { kind: "unavailable" });
});

test("an interval setting a workspace sets to a non-number or a huge value falls back to a safe interval", () => {
  const { intervalMs } = require("../out/quotaRefresh.js");
  const refresh = { minSeconds: 60, defaultSeconds: 300 };
  assert.equal(intervalMs(120, refresh), 120_000);
  assert.equal(intervalMs(5, refresh), 60_000);
  assert.equal(intervalMs("abc", refresh), 300_000);
  assert.equal(intervalMs(Number.NaN, refresh), 300_000);
  assert.equal(intervalMs(null, refresh), 300_000);
  assert.equal(intervalMs(3_000_000, refresh), 86_400_000);
  assert.equal(intervalMs(Number.POSITIVE_INFINITY, refresh), 300_000);
});

test("custom refresh interval input rejects values the scheduler would silently cap", () => {
  const { intervalInputError } = require("../out/quotaRefresh.js");
  const refresh = { minSeconds: 60, defaultSeconds: 300 };
  assert.equal(intervalInputError("60", refresh), undefined);
  assert.equal(intervalInputError("86400", refresh), undefined);
  assert.match(intervalInputError("172800", refresh), /60 to 86400/);
  assert.match(intervalInputError("59", refresh), /60 to 86400/);
  assert.match(intervalInputError("abc", refresh), /60 to 86400/);
});
