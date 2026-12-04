const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// Mirrors VS Code: appendText escapes Markdown syntax, appendMarkdown does not.
class MarkdownString {
  constructor() { this.value = ""; }
  appendMarkdown(value) { this.value += value; return this; }
  appendText(value) { this.value += value.replace(/[\\`*_{}[\]()#+\-.!<>|~$]/g, "\\$&"); return this; }
}

function renderItem(t, { planName = "Pro", percentUsed = 50, unlimited = false, thresholds = { warning: 80, error: 90 } } = {}) {
  const item = { show() {}, dispose() {} };
  const vscode = {
    MarkdownString,
    ThemeColor: class { constructor(id) { this.id = id; } },
    StatusBarAlignment: { Left: 1 },
    window: { createStatusBarItem: () => item },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  delete require.cache[require.resolve("../out/statusBar.js")];
  const { StatusBar } = require("../out/statusBar.js");
  stub.mock.restore();

  new StatusBar().update({
    kind: "ok",
    stale: false,
    snapshot: {
      planName,
      entitlement: 300,
      unlimited,
      percentRemaining: 100 - percentUsed,
      percentUsed,
      overageEnabled: false,
      overageUsed: 0,
      resetDate: null,
      resetDateHasTime: false,
      capturedAt: new Date(0),
    },
  }, "Used", null, thresholds);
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
  const thresholds = { warning: 40, error: 60 };
  assert.equal(renderItem(t, { percentUsed: 39, thresholds }).backgroundColor, undefined);
  assert.equal(renderItem(t, { percentUsed: 40, thresholds }).backgroundColor.id, "statusBarItem.warningBackground");
  assert.equal(renderItem(t, { percentUsed: 60, thresholds }).backgroundColor.id, "statusBarItem.errorBackground");
});

test("the quota picker offers a way to the settings", (t) => {
  renderItem(t);
  const { createUsageQuickPickItems } = require("../out/statusBar.js");
  const snapshot = { planName: "Pro", entitlement: 300, unlimited: false, percentUsed: 50, resetDate: null, resetDateHasTime: false, capturedAt: new Date(0) };
  const actions = createUsageQuickPickItems(snapshot, "Used").map((item) => item.action);
  assert.deepEqual(actions, [undefined, "setRefreshInterval", "openSettings"]);
});

test("unlimited quota is never highlighted", (t) => {
  assert.equal(renderItem(t, { unlimited: true, percentUsed: 100 }).backgroundColor, undefined);
});
