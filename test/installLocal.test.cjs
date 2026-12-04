const assert = require("node:assert/strict");
const test = require("node:test");
const { editorCli, installArgs } = require("../scripts/installLocal.cjs");

test("install:local calls code unless another editor command is given", () => {
  assert.equal(editorCli([], {}), "code");
  assert.equal(editorCli(["--cli", "cursor"], {}), "cursor");
  assert.equal(editorCli(["--cli=code-insiders"], {}), "code-insiders");
  assert.equal(editorCli([], { EDITOR_CLI: "cursor" }), "cursor");
  assert.equal(editorCli(["--cli", "cursor"], { EDITOR_CLI: "other" }), "cursor");
});

test("install:local rejects a --cli without a command", () => {
  assert.throws(() => editorCli(["--cli"], {}), /Usage/);
  assert.throws(() => editorCli(["--cli", "--force"], {}), /Usage/);
  assert.throws(() => editorCli(["--cli="], {}), /Usage/);
});

test("install:local rejects an unrecognized flag before it can replace the installed extension", () => {
  assert.throws(() => editorCli(["--context-preview"], {}), /Usage/);
});

test("install:local forces the install, because a test build shares the installed version", () => {
  assert.deepEqual(installArgs("/x/local.vsix"), ["--install-extension", "/x/local.vsix", "--force"]);
});
