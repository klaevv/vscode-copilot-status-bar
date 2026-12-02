const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Enforces the "Build and CI" rules in ARCHITECTURE.md, so a workflow edit
// that loosens them fails the check instead of waiting for review. The checks
// read YAML as lines: they catch accidents, not deliberate evasion such as a
// command hidden after a " #" inside a string.

const github = path.join(__dirname, "..", ".github");

function yamlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

// Drops comments and joins continued shell lines.
function code(file) {
  return fs.readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, ""))
    .join("\n")
    .replace(/\\\n\s*/g, " ");
}

const workflows = yamlFiles(path.join(github, "workflows")).map((file) => [path.basename(file), code(file)]);
const actionFiles = [...workflows, ...yamlFiles(path.join(github, "actions")).map((file) => [file, code(file)])];

// Job-level scopes a workflow may write with. Extend deliberately.
const WRITABLE = new Set(["security-events", "id-token"]);

test("there are workflows to check", () => {
  assert.ok(workflows.length > 0);
});

test("every action is pinned to a full commit SHA", () => {
  for (const [name, source] of actionFiles) {
    for (const [, ref] of source.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"'},]+)/g)) {
      if (ref.startsWith("./")) continue;
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${ref}`);
    }
  }
});

function permissionBlocks(source) {
  const lines = source.split("\n");
  const blocks = [];
  lines.forEach((line, index) => {
    const match = /^(\s*)["']?permissions["']?\s*:\s*(.*?)\s*$/.exec(line);
    if (!match) return;
    const scopes = {};
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === "") continue;
      const scope = /^(\s+)["']?([\w-]+)["']?\s*:\s*["']?([\w-]+)["']?\s*$/.exec(next);
      if (!scope || scope[1].length <= match[1].length) break;
      scopes[scope[2]] = scope[3];
    }
    blocks.push({ topLevel: match[1] === "", value: match[2], scopes });
  });
  return blocks;
}

test("workflows default to read-only permissions and write only allowed scopes", () => {
  for (const [name, source] of workflows) {
    const blocks = permissionBlocks(source);
    const top = blocks.find((block) => block.topLevel);
    assert.ok(top, `${name} has no top-level permissions`);
    if (top.value) assert.equal(top.value, "read-all", name);
    for (const value of Object.values(top.scopes)) assert.match(value, /^(read|none)$/, name);
    for (const block of blocks.filter((block) => !block.topLevel)) {
      assert.ok(!block.value || block.value === "read-all", `${name}: permissions: ${block.value}`);
      for (const [scope, value] of Object.entries(block.scopes)) {
        if (value === "write") assert.ok(WRITABLE.has(scope), `${name}: ${scope}: write`);
        else assert.match(value, /^(read|none)$/, `${name}: ${scope}: ${value}`);
      }
    }
  }
});

test("npm installs in workflows run without install scripts", () => {
  for (const [name, source] of actionFiles) {
    for (const [command] of source.matchAll(/\bnpm\s+(ci|clean-install|install|i|add|update)\b[^\n;&|]*/g)) {
      assert.match(command, /\s--ignore-scripts(\s|$)/, `${name}: ${command}`);
    }
  }
});
