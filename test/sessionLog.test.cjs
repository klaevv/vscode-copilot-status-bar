const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ChangedLog,
  classifyPrefix,
  feedLog,
  needsClassifying,
  resumesCleanly,
} = require("../out/sessionLog.js");

// sessionLog is pure: bytes come from an in-memory reader, never a file.
function memoryReader(text) {
  const bytes = Buffer.from(text);
  const reads = [];
  const read = async (start, length) => {
    reads.push({ start, length });
    return bytes.subarray(start, start + length);
  };
  return { bytes, read, reads };
}

// A parser that records every piece it is fed.
function recorder() {
  const pieces = [];
  return { pieces, parser: { feed: (lines) => (pieces.push(lines), { usedTokens: pieces.length }) } };
}

const fresh = (parser) => ({ parser, offset: 0, edge: Buffer.alloc(0), usage: null });
const stat = (size, identity = "1:1", version = `${identity}:${size}`) => ({ size, identity, version, mtime: 0 });

test("only complete lines are fed, and an incomplete last line is left for the next read", async () => {
  const { bytes, read } = memoryReader('{"a":1}\n{"b":2}\n{"c":');
  const { pieces, parser } = recorder();
  const resume = fresh(parser);
  await feedLog(read, bytes.length, resume, 1024, () => {});
  assert.deepEqual(pieces, ['{"a":1}\n{"b":2}\n']);
  assert.equal(resume.offset, 16);
  assert.ok(await resumesCleanly(read, resume));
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
  assert.equal(await resumesCleanly(memoryReader('{"a":9}\n{"b":2}\n').read, resume), false);
  assert.equal(await resumesCleanly(memoryReader('{"a":1}\n{"b":2}\n').read, resume), true);
});

test("classification reads a prefix and stops at the last complete line", async () => {
  const { bytes, read, reads } = memoryReader(`first\n${"y".repeat(20 * 1024)}`);
  const seen = [];
  assert.equal(await classifyPrefix(read, bytes.length, (prefix) => (seen.push(prefix), "/work/app")), "/work/app");
  assert.deepEqual(seen, ["first\n"]);
  assert.ok(reads.every(({ start, length }) => start + length <= 16 * 1024));
});

test("a working directory that is not a plain absolute path excludes the log", async () => {
  const { bytes, read } = memoryReader("first\n");
  assert.equal(await classifyPrefix(read, bytes.length, () => "../elsewhere"), false);
  assert.equal(await classifyPrefix(read, bytes.length, () => null), null);
});

test("a classification holds while the same file only grows", () => {
  const at = stat(100);
  assert.equal(needsClassifying("/work/app", at, stat(200)), false);
  assert.equal(needsClassifying("/work/app", at, stat(50)), true);
  assert.equal(needsClassifying("/work/app", at, stat(200, "1:2")), true);
  assert.equal(needsClassifying(undefined, at, stat(100)), true);
  // An unsettled log is tried again as it grows.
  assert.equal(needsClassifying(null, at, stat(200)), true);
  assert.equal(needsClassifying(null, at, at), false);
});
