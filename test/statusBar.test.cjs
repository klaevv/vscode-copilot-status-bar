const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// Mirrors VS Code: appendText escapes Markdown syntax, appendMarkdown does not.
class MarkdownString {
  constructor() { this.value = ""; }
  appendMarkdown(value) { this.value += value; return this; }
  appendText(value) { this.value += value.replace(/[\\`*_{}[\]()#+\-.!<>|~$]/g, "\\$&"); return this; }
}

function renderTooltip(t, planName) {
  const item = { show() {}, dispose() {} };
  const vscode = {
    MarkdownString,
    ThemeColor: class {},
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
      unlimited: false,
      percentRemaining: 50,
      percentUsed: 50,
      overageEnabled: false,
      overageUsed: 0,
      resetDate: null,
      resetDateHasTime: false,
      capturedAt: new Date(0),
    },
  }, "Used", null);
  return item.tooltip.value;
}

test("the tooltip escapes Markdown in the remote plan name, so no link or image can render", (t) => {
  const value = renderTooltip(t, "![x](https://example.com/a.png) [link](https://example.com)");
  assert.doesNotMatch(value, /(?<!\\)\]\(/, "a Markdown link or image survives");
  assert.match(value, /Plan: \\!\\\[x\\\]/);
});
