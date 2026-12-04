const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const { options: buildOptions } = require("../scripts/build.cjs");

const ES_EDITION_BY_NODE_MAJOR = { 18: "ES2022" };
const NODE_MAJOR_BY_VSCODE_MINOR = { "1.85": 18 };

function compilerOptions(project) {
  const packageDir = path.dirname(require.resolve("typescript/package.json"));
  const tsc = path.join(packageDir, require("typescript/package.json").bin.tsc);
  const config = execFileSync(process.execPath, [tsc, "--showConfig", "--project", project], { encoding: "utf8" });
  return JSON.parse(config).compilerOptions;
}

function locked(name) {
  const entry = lock.packages[`node_modules/${name}`];
  assert.ok(entry, `package-lock.json has no entry for ${name}`);
  return entry.version;
}

const engineFloor = /^\^(\d+\.\d+)\.\d+$/.exec(manifest.engines.vscode)?.[1];
const nodeTarget = /^node(\d+)$/.exec(buildOptions({ release: true }).target)?.[1];

test("the runtime floor can be read from engines.vscode and the build target", () => {
  assert.ok(engineFloor, `engines.vscode ${manifest.engines.vscode} is not a ^major.minor.patch range`);
  assert.ok(nodeTarget, "scripts/build.cjs target is not nodeNN");
});

test("@types/vscode stays on the engines.vscode floor", () => {
  assert.equal(manifest.devDependencies["@types/vscode"], `~${engineFloor}.0`);
  assert.equal(locked("@types/vscode").split(".").slice(0, 2).join("."), engineFloor);
});

test("@types/node stays on the Node.js major the bundle targets", () => {
  assert.match(manifest.devDependencies["@types/node"], new RegExp(`^\\^${nodeTarget}\\.\\d+\\.\\d+$`));
  assert.equal(locked("@types/node").split(".")[0], nodeTarget);
});

test("the build targets the Node.js major that the engines.vscode release ships", () => {
  const shipped = NODE_MAJOR_BY_VSCODE_MINOR[engineFloor];
  assert.ok(shipped, `add VS Code ${engineFloor}'s bundled Node.js major to NODE_MAJOR_BY_VSCODE_MINOR`);
  assert.equal(Number(nodeTarget), shipped, `VS Code ${engineFloor} ships Node.js ${shipped}; set the target in scripts/build.cjs to node${shipped}`);
});

test("tsconfig targets the ECMAScript edition of the Node.js the bundle targets", () => {
  const edition = ES_EDITION_BY_NODE_MAJOR[nodeTarget];
  assert.ok(edition, `add node${nodeTarget}'s ECMAScript edition to ES_EDITION_BY_NODE_MAJOR`);
  const tsconfig = compilerOptions(path.join(root, "tsconfig.json"));
  assert.equal(tsconfig.target?.toUpperCase(), edition);
  assert.deepEqual(
    tsconfig.lib?.map((entry) => entry.toUpperCase()),
    [edition],
    `lib must list only ${edition}: a newer lib type-checks APIs the Node.js ${nodeTarget} runtime lacks`,
  );
});

test("the runtime floor uses target and lib inherited through tsconfig extends", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-runtime-floor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "tsconfig.json");
  fs.writeFileSync(project, '{"extends":"./base.json","files":["index.ts"]}');
  fs.writeFileSync(path.join(dir, "base.json"), `{
    // The base config can use TypeScript's JSONC syntax.
    "compilerOptions": { "target": "es2022", "lib": ["es2022",], },
  }`);
  fs.writeFileSync(path.join(dir, "index.ts"), "export {};");
  const { target, lib } = compilerOptions(project);
  assert.equal(target, "es2022");
  assert.deepEqual(lib, ["es2022"]);
});
