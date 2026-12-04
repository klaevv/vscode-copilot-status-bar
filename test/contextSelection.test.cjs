const assert = require("node:assert/strict");
const test = require("node:test");
const { localFolderKey, latestUsage, logsToStat, recentLogs, sameFolder } = require("../out/contextSelection.js");

test("localFolderKey preserves directory case and normalizes separators and drive letters", () => {
  assert.equal(localFolderKey("/Work/App/", "linux"), "/Work/App");
  assert.equal(localFolderKey("/Work/App", "darwin"), "/Work/App");
  assert.equal(localFolderKey("C:/Work/App/", "win32"), "c:\\Work\\App");
  assert.equal(localFolderKey("c:/Work/App", "win32"), "c:\\Work\\App");
});

test("localFolderKey rejects a log-derived path larger than the maximum byte length", () => {
  assert.equal(localFolderKey("/" + "å".repeat(2048), "linux"), undefined);
  assert.equal(localFolderKey("/" + "a".repeat(4096), "linux"), undefined);
});

test("localFolderKey accepts only drive-rooted Windows paths and excludes parent segments", () => {
  for (const folder of ["//server/share", "\\\\?\\C:\\work", "\\\\.\\C:\\work", "C:work", "\\work", "C:/alias/../work"]) {
    assert.equal(localFolderKey(folder, "win32"), undefined, folder);
  }
  assert.equal(localFolderKey("/alias/../work", "linux"), undefined);
});

const folders = new Set(["/work/app"]);
const logs = [
  { file: "new", folder: undefined },
  { file: "unsettled", folder: { kind: "notClassifiedYet" }, mtime: 1 },
  { file: "other-client", folder: { kind: "notASession" }, mtime: 9 },
  { file: "elsewhere", folder: { kind: "startedIn", key: "/work/other" }, mtime: 9 },
  { file: "window", folder: { kind: "thisWindow" }, mtime: 1 },
  { file: "mine-old", folder: { kind: "startedIn", key: "/work/app" }, mtime: 2 },
  { file: "mine-new", folder: { kind: "startedIn", key: "/work/app" }, mtime: 8 },
];

test("logsToStat checks excluded and older logs on full scans", () => {
  assert.deepEqual([...logsToStat(logs, folders, false, 1)].sort(), ["mine-new", "new", "unsettled"]);
  assert.deepEqual(
    [...logsToStat(logs, folders, true, 1)].sort(),
    ["elsewhere", "mine-new", "mine-old", "new", "other-client", "unsettled", "window"],
  );
});

test("recentLogs orders this window's logs from newest to oldest", () => {
  assert.deepEqual(recentLogs(logs, folders), ["mine-new", "mine-old", "window"]);
});

test("latestUsage chooses the latest recorded call and prefers dated records", () => {
  assert.deepEqual(
    latestUsage([
      { usedTokens: 1, at: 10 },
      { usedTokens: 2, at: 20 },
      { usedTokens: 3 },
    ]),
    { usedTokens: 2, at: 20 },
  );
  assert.equal(latestUsage([]), null);
});

test("sameFolder compares a classification by what it says, not by object identity", () => {
  const app = { kind: "startedIn", key: "/work/app" };
  assert.equal(sameFolder(app, { kind: "startedIn", key: "/work/app" }), true, "an equal copy");
  assert.equal(sameFolder(app, { kind: "startedIn", key: "/work/other" }), false, "another folder");
  assert.equal(sameFolder({ kind: "thisWindow" }, { kind: "thisWindow" }), true);
  assert.equal(sameFolder({ kind: "notASession" }, { kind: "notClassifiedYet" }), false, "another kind");
  assert.equal(sameFolder(app, { kind: "thisWindow" }), false, "a folder and a window");
  assert.equal(sameFolder(undefined, undefined), true, "neither classified");
  assert.equal(sameFolder(undefined, app), false);
  assert.equal(sameFolder(app, undefined), false);
});
