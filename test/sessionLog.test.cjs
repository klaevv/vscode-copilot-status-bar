const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ChangedLog,
  classifyPrefix,
  feedLog,
  needsClassifying,
  readRewriteCheck,
} = require("../out/sessionLog.js");

function memoryReader(text) {
  const bytes = Buffer.from(text);
  const reads = [];
  const read = async (start, length) => {
    reads.push({ start, length });
    return bytes.subarray(start, start + length);
  };
  return { bytes, read, reads };
}

function recorder() {
  const pieces = [];
  return { pieces, parser: { feed: (lines) => (pieces.push(lines), { usedTokens: pieces.length }) } };
}

const fresh = (parser) => ({ parser, offset: 0, usage: null });
const stat = (size, identity = "1:1", version = `${identity}:${size}`) => ({ size, identity, version, mtime: 0 });

test("only complete lines are fed, and an incomplete last line is left for the next read", async () => {
  const { bytes, read } = memoryReader('{"a":1}\n{"b":2}\n{"c":');
  const { pieces, parser } = recorder();
  const resume = fresh(parser);
  await feedLog(read, bytes.length, resume, 1024, () => {});
  assert.deepEqual(pieces, ['{"a":1}\n{"b":2}\n']);
  assert.equal(resume.offset, 16);
  assert.ok(await readRewriteCheck(read, resume));
});

test("a line over the limit is skipped and the lines after it are still fed", async () => {
  const long = "x".repeat(300 * 1024);
  const { bytes, read } = memoryReader(`{"a":1}\n${long}\n{"b":2}\n`);
  const { pieces, parser } = recorder();
  const resume = fresh(parser);
  await feedLog(read, bytes.length, resume, 1024, () => {});
  assert.ok(!pieces.join("").includes("xxxx"));
  assert.match(pieces.join(""), /"b":2/);
  assert.equal(resume.offset, bytes.length);
});

test("the guard stops feeding before the parser sees more lines", async () => {
  const { bytes, read } = memoryReader('{"a":1}\n');
  const { pieces, parser } = recorder();
  const stop = new Error("stopped");
  await assert.rejects(feedLog(read, bytes.length, fresh(parser), 1024, () => { throw stop; }), stop);
  assert.deepEqual(pieces, []);
});

test("a file that ends early is reported as changed", async () => {
  const { bytes, read } = memoryReader('{"a":1}\n');
  await assert.rejects(feedLog(read, bytes.length + 10, fresh(recorder().parser), 1024, () => {}), ChangedLog);
});

test("a rewrite before the resume offset is noticed", async () => {
  const before = memoryReader('{"a":1}\n');
  const resume = fresh(recorder().parser);
  await feedLog(before.read, before.bytes.length, resume, 1024, () => {});
  assert.equal(await readRewriteCheck(memoryReader('{"a":9}\n{"b":2}\n').read, resume), undefined);
  assert.deepEqual(await readRewriteCheck(memoryReader('{"a":1}\n{"b":2}\n').read, resume), before.bytes);
});

test("resume state keeps a digest and checks the full boundary after a short append", async () => {
  const original = JSON.stringify({ message: "x".repeat(80) }) + "\n";
  const before = memoryReader(original);
  const resume = fresh({ feed: () => null });
  await feedLog(before.read, before.bytes.length, resume, 1024, () => {});

  const after = memoryReader(original + "\n");
  const rewriteCheck = await readRewriteCheck(after.read, resume);
  await feedLog(after.read, after.bytes.length, resume, 1024, () => {}, rewriteCheck);
  assert.equal(resume.rewriteCheck.length, 64);
  assert.match(resume.rewriteCheck.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(resume.rewriteCheck).sort(), ["digest", "length"]);
  const rewritten = memoryReader(original.slice(0, -20) + "y" + original.slice(-19) + "\n");
  assert.equal(await readRewriteCheck(rewritten.read, resume), undefined);
});

test("classification reads a prefix and stops at the last complete line", async () => {
  const { bytes, read, reads } = memoryReader(`first\n${"y".repeat(20 * 1024)}`);
  const seen = [];
  const folder = process.platform === "win32" ? "c:\\work\\app" : "/work/app";
  assert.deepEqual(await classifyPrefix(read, bytes.length, (prefix) => (seen.push(prefix), folder)), { kind: "startedIn", key: folder });
  assert.deepEqual(seen, ["first\n"]);
  assert.ok(reads.every(({ start, length }) => start + length <= 16 * 1024));
});

test("a working directory that is not a plain absolute path excludes the log", async () => {
  const { bytes, read } = memoryReader("first\n");
  assert.deepEqual(await classifyPrefix(read, bytes.length, () => "../elsewhere"), { kind: "notASession" });
  assert.deepEqual(await classifyPrefix(read, bytes.length, () => null), { kind: "notClassifiedYet" });
});

test("a growing file must reestablish its workspace classification", () => {
  const at = stat(100);
  const app = { kind: "startedIn", key: "/work/app" };
  const unknown = { kind: "notClassifiedYet" };
  assert.equal(needsClassifying(app, at, stat(100)), false);
  assert.equal(needsClassifying(app, at, stat(200)), true);
  assert.equal(needsClassifying(app, at, stat(50)), true);
  assert.equal(needsClassifying(app, at, stat(200, "1:2")), true);
  assert.equal(needsClassifying(undefined, at, stat(100)), true);
  assert.equal(needsClassifying(unknown, at, stat(200)), true);
  assert.equal(needsClassifying(unknown, at, at), false);
});
