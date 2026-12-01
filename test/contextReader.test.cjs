const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Module = require("node:module");

// The reader is shell code, so it runs here against a stand-in for the VS Code
// workspace, a spy on its file access, and a temporary home directory.
const uri = (fsPath) => ({ fsPath, scheme: "file", toString: () => fsPath });
let folders = [];
let reads = [];
let stats = [];
let unreadable = () => false;
let sizeOf = (file, size) => size;
const vscode = {
  workspace: {
    get workspaceFolders() {
      return folders.map((folder) => ({ uri: uri(folder) }));
    },
  },
};
const files = {
  list: async (directory) => fs.readdirSync(directory),
  stat: async (file) => {
    stats.push(file);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error("Not a regular session file");
    return { mtime: stat.mtimeMs, size: sizeOf(file, stat.size) };
  },
  read: async (file, start, length) => {
    reads.push({ file, start, length });
    if (unreadable(file)) throw new Error("unreadable");
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    fs.closeSync(fd);
    return buffer.subarray(0, bytesRead);
  },
  realpath: async (file) => {
    stats.push(file); // resolving a log is the first step of every stat and read
    return fs.realpathSync(file);
  },
};
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? vscode : load.call(this, request, ...rest);
};
const { createContextReader } = require("../out/contextReader.js");
const lines = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-")));
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  folders = ["/work/foo-bar"];
  reads = [];
  stats = [];
  unreadable = () => false;
  sizeOf = (file, size) => size;

  const storage = path.join(home, "storage");
  const write = (file, entries, mtimeSeconds) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines(entries));
    if (mtimeSeconds) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
  };
  const read = createContextReader(
    { storageUri: uri(path.join(storage, "extension")), globalStorageUri: uri(path.join(storage, "global")) },
    files,
  );
  const copilotLog = (name) => path.join(home, ".copilot", "session-state", name, "events.jsonl");
  const usageRecord = (used, second) => ({
    type: "session.usage_record",
    timestamp: new Date(second * 1000).toISOString(),
    data: { usage: { inputTokens: used, maxPromptTokens: 1000 } },
  });

  return {
    home,
    copilotLog,
    usageRecord,
    read: async (isActive = () => true) => (await read(isActive))?.usedTokens ?? null,
    chat: (name, requests, mtime) =>
      write(path.join(storage, "chatSessions", `${name}.jsonl`), [{ kind: 0, v: { requests } }], mtime),
    copilot: (name, cwd, used, second) =>
      write(copilotLog(name), [{ type: "session.start", data: { context: { cwd } } }, usageRecord(used, second)]),
    codex: (day, name, cwd, used, second) =>
      write(path.join(home, ".codex", "sessions", ...day.split("/"), `${name}.jsonl`), [
        { type: "session_meta", payload: { originator: "vscode_agent_host", cwd } },
        {
          type: "event_msg",
          timestamp: new Date(second * 1000).toISOString(),
          payload: { type: "token_count", info: { last_token_usage: { total_tokens: used } } },
        },
      ]),
    claude: (name, cwd, used, second, entrypoint = "sdk-ts") =>
      write(path.join(home, ".claude", "projects", "-work-foo-bar", `${name}.jsonl`), [
        {
          type: "assistant",
          entrypoint,
          cwd,
          timestamp: new Date(second * 1000).toISOString(),
          message: { usage: { input_tokens: used } },
        },
      ]),
  };
}

test("a newer chat without usage does not hide the previous reply", async (t) => {
  const { read, chat } = setup(t);
  chat("answered", [{ promptTokens: 111, timestamp: 1000 }], 1000);
  for (let index = 0; index < 4; index++) chat(`empty-${index}`, [], 2000 + index);
  assert.equal(await read(), 111);
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(reads, [], "unchanged fallback logs are not read again");

  chat("empty-3", [{ promptTokens: 222, timestamp: 3000 }], 3000);
  assert.equal(await read(), 222);
});

test("the latest reply wins over the most recently written chat", async (t) => {
  const { read, chat } = setup(t);
  chat("latest", [{ promptTokens: 222, timestamp: 5000 }], 1000);
  chat("touched", [{ promptTokens: 111, timestamp: 1000 }], 2000);
  assert.equal(await read(), 222);
});

test("the last chat to finish wins when requests overlap", async (t) => {
  const { read, chat } = setup(t);
  chat("slow", [{ promptTokens: 222, timestamp: 1000, modelState: { completedAt: 4000 } }], 4000);
  chat("fast", [{ promptTokens: 111, timestamp: 2000, modelState: { completedAt: 3000 } }], 3000);
  assert.equal(await read(), 222);
});

test("session membership follows the folders currently open", async (t) => {
  const { read, copilot } = setup(t);
  copilot("a", "/work/foo-bar", 111, 1);
  copilot("b", "/work/other", 222, 2);
  assert.equal(await read(), 111);
  folders = ["/work/foo-bar", "/work/other"];
  assert.equal(await read(), 222);
  folders = ["/work/foo-bar"];
  assert.equal(await read(), 111);
});

test("an unreadable session does not hide the others", async (t) => {
  const { read, copilot } = setup(t);
  copilot("good", "/work/foo-bar", 111, 1);
  copilot("bad", "/work/foo-bar", 222, 2);
  unreadable = (file) => file.includes(`${path.sep}bad${path.sep}`);
  assert.equal(await read(), 111);
});

test("a Claude session from a folder sharing the directory name is ignored", async (t) => {
  const { read, claude } = setup(t);
  claude("mine", "/work/foo-bar", 111, 1);
  claude("theirs", "/work/foo/bar", 222, 2);
  assert.equal(await read(), 111);
});

test("no log is opened once context usage has been turned off", async (t) => {
  const { read, copilot } = setup(t);
  copilot("a", "/work/foo-bar", 111, 1);
  copilot("b", "/work/foo-bar", 222, 2);
  assert.equal(await read(() => reads.length < 1), null);
  assert.equal(reads.length, 1);
});

test("an unclassifiable log is not re-read until it changes", async (t) => {
  const { read, claude } = setup(t);
  claude("unknown", "/work/foo-bar", 111, 1, null);
  await read();
  reads = [];
  await read();
  assert.deepEqual(reads, []);
});

const readsOf = (file) => reads.filter((read) => read.file === file);

test("a session file or parent symlink cannot lead outside the session root", { skip: process.platform === "win32" }, async (t) => {
  const { home, read, copilot, copilotLog } = setup(t);
  copilot("mine", "/work/foo-bar", 111, 1);
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const outsideLog = path.join(outside, "events.jsonl");
  fs.copyFileSync(copilotLog("mine"), outsideLog);
  fs.mkdirSync(path.dirname(copilotLog("linked-file")));
  fs.symlinkSync(outsideLog, copilotLog("linked-file"));
  fs.symlinkSync(outside, path.dirname(copilotLog("linked-parent")), "dir");
  fs.mkdirSync(copilotLog("directory"), { recursive: true });

  assert.equal(await read(), 111);
  assert.deepEqual([...new Set(reads.map(({ file }) => file))], [copilotLog("mine")]);
});

test("a linked session root or tool directory is followed", { skip: process.platform === "win32" }, async (t) => {
  const { home, read, copilot, copilotLog, claude } = setup(t);
  copilot("mine", "/work/foo-bar", 111, 1);
  const root = path.dirname(path.dirname(copilotLog("mine")));
  fs.renameSync(root, path.join(home, "outside"));
  fs.symlinkSync(path.join(home, "outside"), root, "dir");
  assert.equal(await read(), 111);

  // A dotfile manager links the whole tool directory, e.g. ~/.claude.
  claude("mine", "/work/foo-bar", 222, 2);
  fs.renameSync(path.join(home, ".claude"), path.join(home, "dotfiles-claude"));
  fs.symlinkSync(path.join(home, "dotfiles-claude"), path.join(home, ".claude"), "dir");
  assert.equal(await read(), 222);
});

test("a growing log is read from where the last poll stopped", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("a", "/work/foo-bar", 111, 1);
  assert.equal(await read(), 111);
  const before = fs.statSync(copilotLog("a")).size;
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(reads, [], "an unchanged log is not read again");

  fs.appendFileSync(copilotLog("a"), lines([usageRecord(222, 2)]) + '{"type":"session.usage_rec');
  assert.equal(await read(), 222);
  const content = readsOf(copilotLog("a")).filter((r) => r.length > 64);
  assert.deepEqual(content.map((r) => r.start), [before], "only appended bytes are read");
});

test("a log rewritten in place is read again from the start", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("a", "/work/foo-bar", 111, 1);
  assert.equal(await read(), 111);
  copilot("a", "/work/foo-bar", 9_999_999, 2); // same layout, larger and different bytes
  fs.appendFileSync(copilotLog("a"), "\n");
  assert.equal(await read(), 9_999_999);
});

test("a log that failed to read is not read again until it changes", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("good", "/work/foo-bar", 111, 1);
  copilot("bad", "/work/foo-bar", 222, 2);
  await read(); // classify both
  unreadable = (file) => file === copilotLog("bad");
  // Changing the log forces a read that fails.
  fs.appendFileSync(copilotLog("bad"), "\n");
  assert.equal(await read(), 111);
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(copilotLog("bad")), []);
});

test("another folder's session is classified from a prefix and then left alone", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("mine", "/work/foo-bar", 111, 1);
  copilot("theirs", "/work/other", 222, 2);
  fs.appendFileSync(copilotLog("theirs"), lines(Array.from({ length: 20_000 }, () => usageRecord(222, 2))));
  assert.equal(await read(), 111);
  assert.ok(readsOf(copilotLog("theirs")).every((r) => r.start === 0 && r.length <= 16 * 1024));
  reads = [];
  stats = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(copilotLog("theirs")), []);
  assert.ok(!stats.includes(copilotLog("theirs")), "not stat'ed once known to belong elsewhere");
});

test("a session started through a symlinked folder matches", async (t) => {
  const { home, read, copilot } = setup(t);
  const real = path.join(home, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(home, "link"));
  folders = [path.join(home, "link") + path.sep];
  copilot("a", fs.realpathSync(real), 111, 1);
  assert.equal(await read(), 111);
});

test("folder case is ignored where the file system ignores it", { skip: !["darwin", "win32"].includes(process.platform) }, async (t) => {
  const { read, copilot } = setup(t);
  folders = ["/Work/Foo-Bar"];
  copilot("a", "/work/foo-bar", 111, 1);
  assert.equal(await read(), 111);
});

test("Codex sessions are found by day and matched by folder", async (t) => {
  const { read, codex } = setup(t);
  codex("2026/11/30", "older", "/work/foo-bar", 111, 1);
  codex("2026/12/01", "theirs", "/work/other", 333, 3);
  assert.equal(await read(), 111);
  codex("2026/12/01", "newer", "/work/foo-bar", 222, 2);
  assert.equal(await read(), 222);
});

test("a large log is read in bounded chunks", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("a", "/work/foo-bar", 111, 1);
  // About 6 MB of records, then one line longer than a chunk, then the latest usage.
  const filler = lines(Array.from({ length: 60_000 }, () => usageRecord(111, 1)));
  const longLine = JSON.stringify({ type: "tool.output", data: "x".repeat(5 * 1024 * 1024) }) + "\n";
  fs.appendFileSync(copilotLog("a"), filler + longLine + lines([usageRecord(222, 2)]));
  assert.ok(fs.statSync(copilotLog("a")).size > 10 * 1024 * 1024);
  assert.equal(await read(), 222);
  const largest = Math.max(...readsOf(copilotLog("a")).map((r) => r.length));
  assert.ok(largest <= 8 * 1024 * 1024, `read ${largest} bytes at once`);
});

test("a log over the size limit is skipped", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("small", "/work/foo-bar", 111, 1);
  copilot("huge", "/work/foo-bar", 222, 2);
  await read(); // classify both
  sizeOf = (file, size) => (file === copilotLog("huge") ? 600 * 1024 * 1024 : size);
  fs.appendFileSync(copilotLog("huge"), "\n");
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(copilotLog("huge")), []);
});

test("a session without a log is not stat'ed every poll", async (t) => {
  const { home, read, copilot, copilotLog } = setup(t);
  copilot("mine", "/work/foo-bar", 111, 1);
  fs.mkdirSync(path.dirname(copilotLog("empty")), { recursive: true });
  const attempts = [];
  for (let poll = 0; poll < 12; poll++) {
    stats = [];
    assert.equal(await read(), 111);
    attempts.push(stats.includes(copilotLog("empty")) ? 1 : 0);
  }
  // Retried after 1, 2, 4, and 8 polls.
  assert.deepEqual(attempts, [1, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0]);

  // A log written soon after is still found.
  stats = [];
  copilot("empty", "/work/foo-bar", 222, 2);
  for (let poll = 0; poll < 12 && (await read()) !== 222; poll++);
  assert.equal(await read(), 222);
});
