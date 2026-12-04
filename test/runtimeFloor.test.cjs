const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const { options: buildOptions } = require("../scripts/build.cjs");

const ES_EDITION_BY_NODE_MAJOR = { 18: "ES2022" };
const NODE_MAJOR_BY_VSCODE_MINOR = { "1.85": 18 };

const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`;

function withoutJsoncExtras(text) {
  const withoutComments = text.replace(new RegExp(`(${JSON_STRING})|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), (_, string) => string ?? " ");
  return withoutComments.replace(new RegExp(`(${JSON_STRING})|,(\\s*[}\\]])`, "g"), (_, string, closer) => string ?? closer);
}

function readTsconfig() {
  try {
    return JSON.parse(withoutJsoncExtras(read("tsconfig.json"))).compilerOptions;
  } catch (error) {
    throw new Error(`tsconfig.json could not be read as JSON with comments: ${error.message}`);
  }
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
  const tsconfig = readTsconfig();
  assert.equal(tsconfig.target?.toUpperCase(), edition);
  assert.deepEqual(
    tsconfig.lib?.map((entry) => entry.toUpperCase()),
    [edition],
    `lib must list only ${edition}: a newer lib type-checks APIs the Node.js ${nodeTarget} runtime lacks`,
  );
});

test("tsconfig comments, trailing commas, and lowercase editions are read", () => {
  const text = '{ // note\n "compilerOptions": { "target": "es2022", /* x */ "lib": ["es2022",], }, }';
  assert.deepEqual(JSON.parse(withoutJsoncExtras(text)).compilerOptions, { target: "es2022", lib: ["es2022"] });
  assert.equal(JSON.parse(withoutJsoncExtras('{"a": "//not a comment"}')).a, "//not a comment");
});

test("a comma inside a string value is not mistaken for a trailing comma", () => {
  assert.equal(JSON.parse(withoutJsoncExtras('{"a": ",}", "b": [1,/* x */],}')).a, ",}");
});

test("an unterminated comment or string ends in a parse error instead of a hang", () => {
  for (const text of ['{"a": 1 /* oops', '{"a": "oops']) {
    assert.throws(() => JSON.parse(withoutJsoncExtras(text)), SyntaxError);
  }
});
