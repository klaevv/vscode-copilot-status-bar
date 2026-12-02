const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

// The plan name comes from GitHub. Rendered as Markdown, a link or image in it
// would show in the hover, and an image would make its own network request.
test("the tooltip writes the remote plan name as literal text", (t) => {
  const markdown = [];
  const text = [];
  class MarkdownString {
    appendMarkdown(value) { markdown.push(value); return this; }
    appendText(value) { text.push(value); return this; }
  }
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
  const { StatusBar } = require("../out/statusBar.js");
  stub.mock.restore();

  const planName = "![x](https://example.com/a.png) [link](https://example.com)";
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

  assert.ok(item.tooltip instanceof MarkdownString);
  assert.ok(text.includes(planName), "the plan name is appended as text");
  for (const value of markdown) assert.doesNotMatch(value, /example\.com/, "the plan name reached appendMarkdown");
});
