const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const tsconfig = JSON.parse(read("tsconfig.json")).compilerOptions;
const buildScript = read("scripts/build.cjs");

const ES_EDITION_BY_NODE_MAJOR = { 18: "ES2022" };

function locked(name) {
  const entry = lock.packages[`node_modules/${name}`];
  assert.ok(entry, `package-lock.json has no entry for ${name}`);
  return entry.version;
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
  assert.match(manifest.devDependencies["@types/node"], new RegExp(`^\\^${nodeTarget}\\.\\d+\\.\\d+$`));
  assert.equal(locked("@types/node").split(".")[0], nodeTarget);
});

test("tsconfig targets the ECMAScript edition of the Node.js the bundle targets", () => {
  const edition = ES_EDITION_BY_NODE_MAJOR[nodeTarget];
  assert.ok(edition, `add node${nodeTarget}'s ECMAScript edition to ES_EDITION_BY_NODE_MAJOR`);
  assert.equal(tsconfig.target, edition);
  assert.deepEqual(tsconfig.lib, [edition]);
});
