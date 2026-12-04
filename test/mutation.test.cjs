const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const config = JSON.parse(fs.readFileSync(path.join(root, "stryker.config.json"), "utf8"));

test("Stryker skips its tsconfig rewrite, which needs a TypeScript API that TypeScript 7 lacks", () => {
  assert.equal(fs.existsSync(path.join(root, config.tsconfigFile)), false);
});

test("Stryker runs only test files that exercise src, because bundle tests fail on instrumented code", () => {
  const exercising = config.tap.testFiles;
  assert.ok(exercising.every((file) => fs.existsSync(path.join(root, file))), "a listed test file is missing");
  assert.equal(exercising.includes("test/marketplace.test.cjs"), false);
});

test("Stryker lists every test file that loads compiled src, except the bundle test", () => {
  const loadingCompiledSrc = fs
    .readdirSync(path.join(root, "test"))
    .filter((name) => name.endsWith(".test.cjs") && name !== "marketplace.test.cjs" && name !== path.basename(__filename))
    .filter((name) => fs.readFileSync(path.join(root, "test", name), "utf8").includes('"../out/'))
    .map((name) => `test/${name}`)
    .sort();
  assert.deepEqual([...config.tap.testFiles].sort(), loadingCompiledSrc);
});

test("Stryker reports against the 80% floor and 90% target and breaks no lower than the measured score", () => {
  assert.equal(config.thresholds.low, 80);
  assert.equal(config.thresholds.high, 90);
  assert.ok(config.thresholds.break >= 67 && config.thresholds.break <= 80);
});
