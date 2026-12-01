const assert = require("node:assert/strict");
const test = require("node:test");
const { folderKey, latestUsage, logsToStat, recentLogs } = require("../out/contextSelection.js");

test("folderKey drops trailing separators and optionally case", () => {
  assert.equal(folderKey("/Work/App/", false), "/Work/App");
  assert.equal(folderKey("/Work/App", true), "/work/app");
});

const folders = new Set(["/work/app"]);
const logs = [
  { file: "new", folder: undefined },
  { file: "unsettled", folder: null, mtime: 1 },
  { file: "other-client", folder: false, mtime: 9 },
  { file: "elsewhere", folder: "/work/other", mtime: 9 },
  { file: "window", folder: true, mtime: 1 },
  { file: "mine-old", folder: "/work/app", mtime: 2 },
  { file: "mine-new", folder: "/work/app", mtime: 8 },
];

test("logsToStat skips other folders and checks older own logs only on full scans", () => {
  assert.deepEqual([...logsToStat(logs, folders, false, 1)].sort(), ["mine-new", "new", "unsettled"]);
  assert.deepEqual(
    [...logsToStat(logs, folders, true, 1)].sort(),
    ["mine-new", "mine-old", "new", "unsettled", "window"],
  );
});

test("recentLogs orders this window's logs from newest to oldest", () => {
  assert.deepEqual(recentLogs(logs, folders), ["mine-new", "mine-old", "window"]);
});

test("latestUsage prefers the latest call over the latest write", () => {
  assert.deepEqual(
    latestUsage([
      { usage: { usedTokens: 1, at: 10 }, mtime: 50 },
      { usage: { usedTokens: 2, at: 20 }, mtime: 30 },
      { usage: null, mtime: 99 },
      { usage: { usedTokens: 3 }, mtime: 15 },
    ]),
    { usedTokens: 2, at: 20 },
  );
  assert.equal(latestUsage([]), null);
});
