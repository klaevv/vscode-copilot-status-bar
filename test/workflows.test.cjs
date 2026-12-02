const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Enforces the "Build and CI" rules in ARCHITECTURE.md, so a workflow edit
// that loosens them fails the check instead of waiting for review.

const dir = path.join(__dirname, "..", ".github", "workflows");
const workflows = fs.readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);

test("there are workflows to check", () => {
  assert.ok(workflows.length > 0);
});

test("every action is pinned to a full commit SHA", () => {
  for (const [name, source] of workflows) {
    for (const [, ref] of source.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
      if (ref.startsWith("./")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${name}: ${ref}`);
    }
  }
});

test("every workflow sets read-only default permissions", () => {
  for (const [name, source] of workflows) {
    assert.match(source, /^permissions:\s*(read-all|\n\s+contents:\s*read)\s*$/m, name);
  }
});

test("npm installs in workflows run without install scripts", () => {
  for (const [name, source] of workflows) {
    for (const [line] of source.matchAll(/\bnpm (ci|install|i)\b.*$/gm)) {
      assert.match(line, /--ignore-scripts\b/, `${name}: ${line}`);
    }
  }
});
