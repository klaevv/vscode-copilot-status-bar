const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// Mirrors VS Code: appendText escapes Markdown syntax, appendMarkdown does not.
class MarkdownString {
  constructor() { this.value = ""; }
  appendMarkdown(value) { this.value += value; return this; }
  appendText(value) { this.value += value.replace(/[\\`*_{}[\]()#+\-.!<>|~$]/g, "\\$&"); return this; }
}

const DEFAULT_THRESHOLDS = { yellow: 80, red: 90 };
const SNAPSHOT = {
  planName: "Pro",
  entitlement: 300,
  unlimited: false,
  percentRemaining: 50,
  percentUsed: 50,
  overageEnabled: false,
  overageUsed: 0,
  resetDate: null,
  resetDateHasTime: false,
  capturedAt: new Date(0),
};

function quotaSnapshot({ percentUsed = SNAPSHOT.percentUsed, ...overrides } = {}) {
  return { ...SNAPSHOT, ...overrides, percentUsed, percentRemaining: 100 - percentUsed };
}

function loadStatusBar(t) {
  const item = { show: t.mock.fn(), dispose: t.mock.fn() };
  const createStatusBarItem = t.mock.fn(() => item);
  const vscode = {
    MarkdownString,
    ThemeColor: class { constructor(id) { this.id = id; } },
    StatusBarAlignment: { Left: 1 },
    window: { createStatusBarItem },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  delete require.cache[require.resolve("../out/statusBar.js")];
  const statusBar = require("../out/statusBar.js");
  stub.mock.restore();
  return { ...statusBar, item, createStatusBarItem };
}

function renderItem(t, { thresholds = DEFAULT_THRESHOLDS, ...snapshot } = {}) {
  const { StatusBar, item } = loadStatusBar(t);
  new StatusBar().update({ kind: "ok", stale: false, snapshot: quotaSnapshot(snapshot) }, "Used", null, thresholds);
  return item;
}

function renderTooltip(t, planName) {
  return renderItem(t, { planName }).tooltip.value;
}

test("the tooltip escapes Markdown in the remote plan name, so no link or image can render", (t) => {
  const value = renderTooltip(t, "![x](https://example.com/a.png) [link](https://example.com)");
  assert.doesNotMatch(value, /(?<!\\)\]\(/, "a Markdown link or image survives");
  assert.match(value, /Plan: \\!\\\[x\\\]/);
});

test("the background turns yellow and red at the configured thresholds", (t) => {
  const thresholds = { yellow: 40, red: 60 };
  assert.equal(renderItem(t, { percentUsed: 39, thresholds }).backgroundColor, undefined);
  assert.equal(renderItem(t, { percentUsed: 40, thresholds }).backgroundColor.id, "statusBarItem.warningBackground");
  assert.equal(renderItem(t, { percentUsed: 60, thresholds }).backgroundColor.id, "statusBarItem.errorBackground");
});

test("the quota picker offers a way to the settings", (t) => {
  const { createUsageQuickPickItems } = loadStatusBar(t);
  assert.deepEqual(createUsageQuickPickItems(SNAPSHOT, "Used"), [
    { label: "$(github) Premium requests — 50% used", detail: `Plan: Pro · Resets unknown · updated ${SNAPSHOT.capturedAt.toLocaleString()}` },
    { label: "$(gear) Change refresh interval…", action: "setRefreshInterval" },
    { label: "$(settings-gear) Change highlight thresholds and other settings…", action: "openSettings" },
  ]);
  const resetDate = new Date("2026-03-15T12:00:00Z");
  const [summary] = createUsageQuickPickItems(quotaSnapshot({ percentUsed: 70, resetDate, resetDateHasTime: true }), "Remaining");
  assert.deepEqual(summary, {
    label: "$(github) Premium requests — 30% remaining",
    detail: `Plan: Pro · Resets ${resetDate.toLocaleString()} · updated ${SNAPSHOT.capturedAt.toLocaleString()}`,
  });
});

test("unlimited quota is never highlighted", (t) => {
  const item = renderItem(t, { unlimited: true, percentUsed: 100 });
  assert.equal(item.backgroundColor, undefined);
  assert.equal(item.text, "$(github) Premium Unlimited · resets unknown");
  assert.equal(item.tooltip.value, `**Copilot premium request quota**\n\nPlan: Pro\n\nUnlimited quota\n\nReset date unknown\n\n*Updated: ${SNAPSHOT.capturedAt.toLocaleString()}*`);
});

test("sign-in and retry states replace the quota highlight and expose the appropriate command", (t) => {
  const { StatusBar, item, createStatusBarItem } = loadStatusBar(t);
  const bar = new StatusBar();
  assert.deepEqual(createStatusBarItem.mock.calls.map(({ arguments: args }) => args), [[1, 100]]);
  const states = [
    {
      kind: "signedOut",
      context: { usedTokens: 300 },
      text: "$(github) Sign in · ctx 300",
      tooltip: "Sign in to GitHub to show Copilot premium request quota.",
      command: "copilotStatusBar.signIn",
    },
    {
      kind: "unavailable",
      context: { usedTokens: 500 },
      text: "$(github) Copilot — · ctx 500",
      tooltip: "Copilot quota unavailable. Run 'Copilot Status Bar: Show Log' for details, or click to retry.",
      command: "copilotStatusBar.refresh",
    },
  ];
  for (const { kind, context, text, tooltip, command } of states) {
    bar.update({ kind: "ok", stale: false, snapshot: quotaSnapshot({ percentUsed: 95 }) }, "Used", null, DEFAULT_THRESHOLDS);
    bar.update({ kind }, "Used", context, DEFAULT_THRESHOLDS);
    assert.equal(item.text, text);
    assert.equal(item.tooltip, `${tooltip}\n\nLatest reply context: ${context.usedTokens.toLocaleString()} tokens`);
    assert.equal(item.command, command);
    assert.equal(item.backgroundColor, undefined);
  }
  assert.equal(item.show.mock.callCount(), 4);
  bar.dispose();
  assert.equal(item.dispose.mock.callCount(), 1);
});

test("stale quota shows remaining usage, overage, context, and the timed reset", (t) => {
  const { StatusBar, item } = loadStatusBar(t);
  const resetDate = new Date("2026-03-15T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-15T10:30:00Z") });
  const snapshot = quotaSnapshot({ percentUsed: 75, overageUsed: 5, overageEnabled: true, resetDate, resetDateHasTime: true });
  const usedTokens = 1300;
  new StatusBar().update({ kind: "ok", stale: true, snapshot }, "Remaining", { usedTokens }, DEFAULT_THRESHOLDS);
  assert.equal(item.text, "$(github) Premium 25% remaining (stale) · ctx 1.3k · resets 1h 30m");
  assert.equal(item.command, "copilotStatusBar.showUsage");
  assert.equal(item.tooltip.value, [
    "**Copilot premium request quota**",
    "Plan: Pro",
    "25% remaining of 300",
    "Overage used: 5 (enabled)",
    `Resets: ${resetDate.toLocaleString()}`,
    `Latest reply context: ${usedTokens.toLocaleString()} tokens`,
    "_Last refresh failed — showing most recently known values._",
    `*Updated: ${SNAPSHOT.capturedAt.toLocaleString()}*`,
  ].join("\n\n"));
});

test("disabled overage is still shown when the account previously used it", (t) => {
  const item = renderItem(t, { overageUsed: 2, overageEnabled: false });
  assert.match(item.tooltip.value, /Overage used: 2 \(disabled\)/);
});
