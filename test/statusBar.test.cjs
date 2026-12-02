const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// The plan name comes from GitHub. Rendered as Markdown, a link or image in it
// would show in the hover, and an image would make its own network request.
// This fake follows VS Code: appendText escapes Markdown syntax, appendMarkdown
// does not. It checks what the tooltip asks VS Code to render, not VS Code's own
// escaping. A bare URL is left as is by appendText too; it can render as a link
// but never as an image.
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

test("the tooltip renders the remote plan name as literal text", (t) => {
  const value = renderTooltip(t, "![x](https://example.com/a.png) [link](https://example.com)");
  assert.doesNotMatch(value, /(?<!\\)\]\(/, "a Markdown link or image survives");
  assert.match(value, /Plan: \\!\\\[x\\\]/);
});
