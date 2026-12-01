const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Enforces the module boundaries in ARCHITECTURE.md, so a new import that
// crosses one fails the check instead of waiting for review.

const src = path.join(__dirname, "..", "src");
const modules = Object.fromEntries(
  fs.readdirSync(src)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [name.slice(0, -3), fs.readFileSync(path.join(src, name), "utf8")]),
);

const PURE = [
  "contextParser",
  "contextSelection",
  "contextSources",
  "quotaFormatting",
  "quotaParser",
  "quotaRefresh",
  "sessionLog",
  "types",
];
const SHELL = ["contextReader", "extension", "logFiles", "quotaClient", "statusBar"];
// Computation only: no editor, disk, network, process, or clock-driven I/O.
const PURE_BUILTINS = new Set(["node:path", "node:crypto", "node:timers/promises"]);

function imports(source) {
  const pattern = /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;
  return [...source.matchAll(pattern)].map((match) => match[1]);
}

test("every source module is assigned to the pure core or the shell", () => {
  assert.deepEqual(Object.keys(modules).sort(), [...PURE, ...SHELL].sort());
});

test("ARCHITECTURE.md lists the same pure core and shell modules", () => {
  const doc = fs.readFileSync(path.join(__dirname, "..", "ARCHITECTURE.md"), "utf8");
  const listed = (label) => {
    const bullet = doc.split("\n").find((line) => line.startsWith(`- **${label}**`));
    assert.ok(bullet, `ARCHITECTURE.md has a "${label}" bullet`);
    return [...bullet.matchAll(/\]\(src\/(\w+)\.ts\)/g)].map((match) => match[1]).sort();
  };
  assert.deepEqual(listed("Pure core"), [...PURE].sort());
  assert.deepEqual(listed("Shell"), [...SHELL].sort());
});

test("pure core modules import only computation builtins and other core modules", () => {
  for (const name of PURE) {
    for (const specifier of imports(modules[name])) {
      if (specifier.startsWith("./")) {
        assert.ok(PURE.includes(specifier.slice(2)), `${name} imports shell module ${specifier}`);
      } else {
        assert.ok(PURE_BUILTINS.has(specifier), `${name} imports ${specifier}`);
      }
    }
  }
});

test("only logFiles touches the filesystem", () => {
  for (const [name, source] of Object.entries(modules)) {
    if (name === "logFiles") continue;
    for (const specifier of imports(source)) {
      assert.ok(!/^(node:)?fs(\/|$)/.test(specifier), `${name} imports ${specifier}`);
    }
    // VS Code's own file APIs would bypass the containment checks too.
    assert.doesNotMatch(source, /workspace\.fs\b|openTextDocument/, `${name} reads files through VS Code`);
  }
});

test("only quotaClient reaches the network", () => {
  for (const [name, source] of Object.entries(modules)) {
    for (const specifier of imports(source)) {
      assert.ok(
        !/^(node:)?(http|https|http2|net|tls|dgram|dns|child_process|worker_threads)$/.test(specifier),
        `${name} imports ${specifier}`,
      );
    }
    if (name !== "quotaClient") assert.doesNotMatch(source, /\bfetch\s*\(/, `${name} calls fetch`);
  }
});
