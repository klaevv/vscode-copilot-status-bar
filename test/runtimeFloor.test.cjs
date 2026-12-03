const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// The extension runs in the host's runtime: the oldest supported VS Code
// (engines.vscode) and the Node.js it ships (the esbuild target). The type
// packages describe that floor, so code that calls a newer API fails to
// compile instead of failing on an old host. Raise them together with
// engines.vscode, which is a boundary change (ARCHITECTURE.md).

const root = path.join(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
const buildScript = fs.readFileSync(path.join(root, "scripts", "build.cjs"), "utf8");

function locked(name) {
  return lock.packages[`node_modules/${name}`].version;
}

const engineFloor = /^\^(\d+\.\d+)\.\d+$/.exec(manifest.engines.vscode)?.[1];
const nodeTarget = /target:\s*"node(\d+)"/.exec(buildScript)?.[1];

test("the runtime floor can be read from engines.vscode and the build target", () => {
  assert.ok(engineFloor, `engines.vscode ${manifest.engines.vscode} is not a ^major.minor.patch range`);
  assert.ok(nodeTarget, "scripts/build.cjs has no nodeNN target");
});

test("@types/vscode stays on the engines.vscode floor", () => {
  assert.equal(manifest.devDependencies["@types/vscode"], `~${engineFloor}.0`);
  assert.equal(locked("@types/vscode").split(".").slice(0, 2).join("."), engineFloor);
});

test("@types/node stays on the Node.js major the bundle targets", () => {
  assert.match(manifest.devDependencies["@types/node"], new RegExp(`^\\^${nodeTarget}\\.`));
  assert.equal(locked("@types/node").split(".")[0], nodeTarget);
});
