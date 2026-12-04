const assert = require("node:assert/strict");
const manifest = require("../package.json");
const test = require("node:test");
const {
  DEFAULT_THRESHOLDS,
  formatDuration,
  highlightFor,
  formatQuotaUsage,
  percentUsed,
  resetText,
  resolveThresholds,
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

test("resolveThresholds keeps valid custom percentages", () => {
  assert.deepEqual(resolveThresholds(50, 80), { warning: 50, error: 80 });
  assert.deepEqual(resolveThresholds(1, 100), { warning: 1, error: 100 });
});

test("resolveThresholds falls back to the defaults for settings that are not usable", () => {
  assert.deepEqual(DEFAULT_THRESHOLDS, { warning: 80, error: 90 });
  for (const [warning, error] of [
    [undefined, undefined],
    ["50", 80],
    [50, "80"],
    [Number.NaN, 80],
    [50, Number.POSITIVE_INFINITY],
    [0, 80],
    [50, 101],
    [75.5, 90],
    [50, 90.5],
    [80, 80],
    [90, 50],
  ]) {
    assert.deepEqual(resolveThresholds(warning, error), DEFAULT_THRESHOLDS, `${warning}, ${error}`);
  }
});

test("highlightFor switches exactly at each threshold", () => {
  const thresholds = { warning: 50, error: 80 };
  assert.equal(highlightFor(49, thresholds), "none");
  assert.equal(highlightFor(50, thresholds), "warning");
  assert.equal(highlightFor(79, thresholds), "warning");
  assert.equal(highlightFor(80, thresholds), "error");
  assert.equal(highlightFor(100, thresholds), "error");
});

test("the settings schema declares the same thresholds the code falls back to", () => {
  const { properties } = manifest.contributes.configuration;
  const warning = properties["copilotStatusBar.warningThresholdPercent"];
  const error = properties["copilotStatusBar.errorThresholdPercent"];
  assert.equal(warning.default, DEFAULT_THRESHOLDS.warning);
  assert.equal(error.default, DEFAULT_THRESHOLDS.error);
  for (const setting of [warning, error]) {
    assert.deepEqual([setting.type, setting.minimum, setting.maximum], ["integer", 1, 100]);
  }
});
