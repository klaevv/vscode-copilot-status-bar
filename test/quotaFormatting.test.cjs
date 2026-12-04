const assert = require("node:assert/strict");
const test = require("node:test");
const {
  formatDuration,
  formatQuotaUsage,
  percentUsed,
  resetText,
} = require("../out/quotaFormatting.js");

test("formatQuotaUsage labels used and remaining quota", () => {
  for (const [percentRemaining, used, remaining] of [
    [25.4, 75, 25],
    [42.5, 58, 42],
    [-20, 100, 0],
    [120, 0, 100],
  ]) {
    const snapshot = { unlimited: false, percentRemaining, percentUsed: percentUsed(percentRemaining) };
    assert.equal(formatQuotaUsage(snapshot, "Used"), `${used}% used`);
    assert.equal(formatQuotaUsage(snapshot, "Remaining"), `${remaining}% remaining`);
  }
});

test("formatQuotaUsage shows unlimited quota in either mode", () => {
  const snapshot = { unlimited: true, percentRemaining: 100, percentUsed: 0 };
  assert.equal(formatQuotaUsage(snapshot, "Used"), "Unlimited");
  assert.equal(formatQuotaUsage(snapshot, "Remaining"), "Unlimited");
});

test("percentUsed converts remaining quota and clamps invalid ranges", () => {
  assert.equal(percentUsed(100), 0);
  assert.equal(percentUsed(25.4), 75);
  assert.equal(percentUsed(0), 100);
  assert.equal(percentUsed(120), 0);
  assert.equal(percentUsed(-20), 100);
  assert.equal(percentUsed(Number.NaN), 0);
});

test("formatDuration selects useful day, hour, and minute precision", () => {
  assert.equal(formatDuration(0), "0m");
  assert.equal(formatDuration(59), "0m");
  assert.equal(formatDuration(60), "1m");
  assert.equal(formatDuration(3_661), "1h 1m");
  assert.equal(formatDuration(86_399), "23h 59m");
  assert.equal(formatDuration(86_400), "1d");
  assert.equal(formatDuration(90_061), "1d");
  assert.equal(formatDuration(3 * 86_400 + 4 * 3600), "3d");
  assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0m");
});

test("resetText uses the exact time when the API supplies one", () => {
  const now = Date.parse("2026-08-26T12:00:00.000Z");
  const reset = new Date("2026-08-27T14:31:00.000Z");

  assert.equal(resetText(reset, true, now), "1d");
  assert.equal(resetText(new Date(now - 1), true, now), "0m");
});

test("resetText counts date-only values through the end of their UTC day", () => {
  const now = Date.parse("2026-08-26T12:00:00.000Z");
  const resetDateOnly = new Date("2026-08-26");

  assert.equal(resetText(resetDateOnly, false, now), "12h 0m");
});

test("resetText handles missing and invalid dates", () => {
  assert.equal(resetText(null, true, 0), "unknown");
  assert.equal(resetText(new Date("invalid"), true, 0), "unknown");
});
