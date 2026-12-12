const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const promises = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Module = require("node:module");
const workspace = path.resolve("/work/foo-bar");
const workspaceProjects = workspace.replace(/[^a-zA-Z0-9]/g, "-");

const uri = (fsPath) => ({ fsPath, scheme: "file", toString: () => fsPath });
let folders = [];
let reads = [];
let stats = [];
let directories = [];
let unreadable = () => false;
let sizeOf = (_file, size) => size;
let beforeOpen = () => {};
let afterRead = () => {};
const vscode = {
  workspace: {
    get workspaceFolders() {
      return folders.map((folder) => ({ uri: typeof folder === "string" ? uri(folder) : folder }));
    },
  },
};
function logStat(file, stat) {
  if (!stat.isFile()) throw new UnverifiedLog("Not a regular session file");
  const identity = `${stat.dev}:${stat.ino}`;
  const size = sizeOf(file, Number(stat.size));
  return {
    size,
    mtime: Number(stat.mtimeNs) / 1e6,
    identity,
    version: `${identity}:${stat.ctimeNs}:${stat.mtimeNs}:${size}`,
  };
}
const files = {
  available: () => true,
  list: async (directory) => {
    directories.push(directory);
    return fs.readdirSync(directory);
  },
  stat: async (file) => {
    stats.push(file);
    return logStat(file, fs.statSync(file, { bigint: true }));
  },
  openIfVerified: async (root, file) => {
    assert.ok(file.startsWith(root + path.sep));
    beforeOpen(file);
    const fd = fs.openSync(file, "r");
    return {
      stat: async () => logStat(file, fs.fstatSync(fd, { bigint: true })),
      read: async (start, length) => {
        reads.push({ file, start, length });
        if (unreadable(file)) throw new Error("unreadable");
        const buffer = Buffer.alloc(length);
        const bytesRead = fs.readSync(fd, buffer, 0, length, start);
        afterRead(file, start);
        return buffer.subarray(0, bytesRead);
      },
      close: async () => fs.closeSync(fd),
    };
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
const { createSessionIO, nodeFiles, openSessionRoot, SessionIOUnavailable, UnverifiedLog } = require("../out/logFiles.js");
const lines = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

function appendFromSize(file, buildData) {
  const fd = fs.openSync(file, "a");
  try {
    const sizeBefore = fs.fstatSync(fd).size;
    const data = typeof buildData === "function" ? buildData(sizeBefore) : buildData;
    fs.writeSync(fd, data);
    return sizeBefore;
  } finally {
    fs.closeSync(fd);
  }
}

function setup(t, injectedFiles = files, readBudgetBytes, io) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-")));
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  folders = [workspace];
  reads = [];
  stats = [];
  directories = [];
  unreadable = () => false;
  sizeOf = (_file, size) => size;
  beforeOpen = () => {};
  afterRead = () => {};

  const storage = path.join(home, "storage");
  const write = (file, entries, mtimeSeconds) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines(entries));
    if (mtimeSeconds) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
  };
  const context = { storageUri: uri(path.join(storage, "extension")), globalStorageUri: uri(path.join(storage, "global")) };
  const newReader = () => createContextReader(context, injectedFiles === null ? undefined : injectedFiles, readBudgetBytes, io);
  const read = newReader();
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
    newReader,
    poll: (isActive = () => true) => read(isActive),
    read: async (isActive = () => true) => {
      const poll = await read(isActive);
      return poll.kind === "incomplete" ? undefined : poll.usage?.usedTokens ?? null;
    },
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
      write(path.join(home, ".claude", "projects", workspaceProjects, `${name}.jsonl`), [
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

test("three recently edited chats cannot hide a fourth chat with the latest completed reply", async (t) => {
  const { read, chat } = setup(t);
  chat("latest", [{ promptTokens: 222, modelState: { completedAt: 5000 } }], 1000);
  for (let index = 0; index < 3; index++) {
    chat(`touched-${index}`, [{ promptTokens: 111, modelState: { completedAt: 1000 } }], 2000 + index);
  }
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
  copilot("a", workspace, 111, 1);
  copilot("b", path.resolve("/work/other"), 222, 2);
  assert.equal(await read(), 111);
  folders = [workspace, path.resolve("/work/other")];
  assert.equal(await read(), 222);
  folders = [workspace];
  assert.equal(await read(), 111);
});

test("the session working directory is never used for filesystem access", async (t) => {
  const { read, copilot } = setup(t);
  const other = path.resolve("/work/another-project");
  copilot("mine", workspace, 111, 1);
  copilot("theirs", other, 222, 2);
  assert.equal(await read(), 111);
  assert.ok(!stats.includes(other));
});

test("empty and remote-only windows read only their VS Code chat logs", async (t) => {
  const { home, read, chat, copilot, claude, codex } = setup(t);
  chat("chat", [{ promptTokens: 111, timestamp: 1000 }]);
  copilot("agent", workspace, 222, 2);
  claude("agent", workspace, 333, 3);
  codex("2026/12/01", "agent", workspace, 444, 4);
  for (const openFolders of [[], [{ fsPath: workspace, scheme: "vscode-remote" }]]) {
    folders = openFolders;
    reads = [];
    stats = [];
    directories = [];
    assert.equal(await read(), 111);
    const chatRoot = path.join(home, "storage", "chatSessions");
    const accessed = [...stats, ...directories, ...reads.map(({ file }) => file)];
    assert.ok(accessed.length > 0);
    assert.ok(accessed.every((file) => file === chatRoot || file.startsWith(chatRoot + path.sep)));
  }
});

test("an unreadable session leaves the best verified figure available as stale", async (t) => {
  const { poll, copilot } = setup(t);
  copilot("good", workspace, 111, 1);
  copilot("bad", workspace, 222, 2);
  unreadable = (file) => file.includes(`${path.sep}bad${path.sep}`);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "Copilot agent" } });
});

test("a Claude session from a folder sharing the directory name is ignored", async (t) => {
  const { read, claude } = setup(t);
  claude("mine", workspace, 111, 1);
  claude("theirs", path.resolve("/work/foo/bar"), 222, 2);
  assert.equal(await read(), 111);
});

test("a missing Claude project directory does not hide another open folder's reply", async (t) => {
  const { claude, read } = setup(t);
  folders = [path.resolve("/work/no-project"), workspace];
  claude("valid", workspace, 111, 1);
  assert.equal(await read(), 111);
});

test("no log is opened once context usage has been turned off", async (t) => {
  const { read, copilot } = setup(t);
  copilot("a", workspace, 111, 1);
  copilot("b", workspace, 222, 2);
  assert.equal(await read(() => reads.length < 1), undefined);
  assert.equal(reads.length, 1);
});

test("a poll deactivated before it starts performs zero discovery operations", async (t) => {
  const { read, copilot } = setup(t);
  copilot("mine", workspace, 111, 1);
  assert.equal(await read(() => false), undefined);
  assert.deepEqual({ directories, stats, reads }, { directories: [], stats: [], reads: [] });
});

test("session discovery stops at its entry limit and closes the directory", async (t) => {
  const { home } = setup(t);
  const directory = path.join(home, "sessions");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "first.jsonl"), "");
  fs.writeFileSync(path.join(directory, "second.jsonl"), "");
  const root = await openSessionRoot(nodeFiles, directory, () => {}, 1);
  const admitted = await root.list(root.path);
  assert.equal(admitted.length, 1);
  assert.equal(root.limited, true);
  fs.unlinkSync(path.join(directory, "second.jsonl"));
  const nextRoot = await openSessionRoot(nodeFiles, directory, () => {}, 1);
  assert.deepEqual(await nextRoot.list(nextRoot.path), ["first.jsonl"]);
});

test("an unclassifiable log is not re-read until it changes", async (t) => {
  const { read, claude } = setup(t);
  claude("unknown", workspace, 111, 1, null);
  await read();
  reads = [];
  await read();
  assert.deepEqual(reads, []);
});

const readsOf = (file) => reads.filter((read) => read.file === file);

test("empty windows read chat logs from desktop user-data storage", async (t) => {
  const { home } = setup(t);
  folders = [];
  const root = path.join(home, "globalStorage", "emptyWindowChatSessions");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "local.jsonl"), lines([{ kind: 0, v: { requests: [{ promptTokens: 111 }] } }]));
  const globalStorageUri = {
    ...uri(path.join(home, "globalStorage", "extension")),
    scheme: "vscode-userdata",
    authority: "",
  };
  const read = createContextReader({ globalStorageUri }, files);

  const { undatedFile, ...poll } = await read(() => true);
  assert.deepEqual(poll, { kind: "usage", usage: { usedTokens: 111, source: "VS Code chat" } });
  assert.match(undatedFile, /^\d+:\d+$/);
});

test("a session file or parent symlink cannot lead outside the session root", { skip: process.platform === "win32" }, async (t) => {
  const { home, read, copilot, copilotLog } = setup(t);
  copilot("mine", workspace, 111, 1);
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
  copilot("mine", workspace, 111, 1);
  const root = path.dirname(path.dirname(copilotLog("mine")));
  fs.renameSync(root, path.join(home, "outside"));
  fs.symlinkSync(path.join(home, "outside"), root, "dir");
  assert.equal(await read(), 111);

  claude("mine", workspace, 222, 2);
  fs.renameSync(path.join(home, ".claude"), path.join(home, "dotfiles-claude"));
  fs.symlinkSync(path.join(home, "dotfiles-claude"), path.join(home, ".claude"), "dir");
  assert.equal(await read(), 222);
});

test("in-root file and directory aliases do not displace a distinct session", { skip: process.platform === "win32" }, async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("last-reply", workspace, 222, 2);
  copilot("last-write", workspace, 111, 1);
  fs.utimesSync(copilotLog("last-reply"), 1, 1);
  fs.utimesSync(copilotLog("last-write"), 2, 2);
  fs.mkdirSync(path.dirname(copilotLog("linked-file")));
  fs.symlinkSync(copilotLog("last-write"), copilotLog("linked-file"));
  fs.symlinkSync(path.dirname(copilotLog("last-write")), path.dirname(copilotLog("linked-parent")), "dir");

  assert.equal(await read(), 222);
  assert.equal(readsOf(copilotLog("last-write")).length, 2, "one classification and one usage read");
});

test("a growing log is read from where the last poll stopped", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("a", workspace, 111, 1);
  assert.equal(await read(), 111);
  const before = fs.statSync(copilotLog("a")).size;
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(reads, [], "an unchanged log is not read again");

  fs.appendFileSync(copilotLog("a"), lines([usageRecord(222, 2)]) + '{"type":"session.usage_rec');
  assert.equal(await read(), 222);
  assert.deepEqual(readsOf(copilotLog("a")).map((r) => r.start), [0, before - 64, before],
    "check membership before reading the saved rewrite check and the appended bytes");
});

test("a log rewritten in place is read again from the start", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("a", workspace, 111, 1);
  assert.equal(await read(), 111);
  copilot("a", workspace, 9_999_999, 2); // same layout, larger and different bytes
  fs.appendFileSync(copilotLog("a"), "\n");
  reads = [];
  assert.equal(await read(), 9_999_999, "the rewrite check no longer matches, so the log is read from the start");
  assert.ok(readsOf(copilotLog("a")).some((r) => r.start === 0));
});

test("a replacement from another folder is classified without reading its payload", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  copilot("replacement", path.resolve("/work/baz-bar"), 333, 3);
  const current = copilotLog("current");
  const replacement = copilotLog("replacement");
  const padding = JSON.stringify({ data: "x".repeat(32 * 1024) }) + "\n";
  for (const file of [current, replacement]) {
    fs.appendFileSync(file, padding + lines([usageRecord(file === current ? 222 : 333, 4)]));
    fs.utimesSync(file, 1000, 1000);
  }
  assert.equal(fs.statSync(current).size, fs.statSync(replacement).size);
  assert.equal(await read(), 222);
  fs.renameSync(replacement, current);
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(current), [{ file: current, start: 0, length: 16 * 1024 }]);
});

test("a grown agent log rewritten for another workspace only has its prefix checked", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  assert.equal(await read(), 222);
  const file = copilotLog("current");
  copilot("current", path.resolve("/work/elsewhere"), 333, 3);
  fs.appendFileSync(file, JSON.stringify({ data: "x".repeat(32 * 1024) }) + "\n" + lines([usageRecord(444, 4)]));
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(file), [{ file, start: 0, length: 16 * 1024 }]);
});

test("a replacement after classification is not shown and is classified again", async (t) => {
  const { home, read, copilot, copilotLog } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  copilot("other", path.resolve("/work/elsewhere"), 333, 3);
  const current = copilotLog("current");
  const staged = path.join(home, "staged.jsonl");
  fs.copyFileSync(copilotLog("other"), staged);
  fs.appendFileSync(staged, "\n".repeat(64)); // at least as long, so only the file identity differs
  let opens = 0;
  beforeOpen = (file) => {
    if (file === current && ++opens === 2) fs.renameSync(staged, current);
  };
  assert.equal(await read(), undefined, "the replaced file's payload is never shown");
  reads = [];
  assert.equal(await read(), 111);
  assert.equal(readsOf(current).length, 1, "the new file gets its own classification");
});

test("a same-file rewrite between classification and opening the payload is retried", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  const current = copilotLog("current");
  let opens = 0;
  beforeOpen = (file) => {
    if (file !== current || ++opens !== 2) return;
    copilot("current", path.resolve("/work/elsewhere"), 333, 3);
    fs.appendFileSync(current, "\n".repeat(32 * 1024));
  };
  assert.equal(await read(), undefined);
  assert.equal(readsOf(current).length, 1, "the payload read is refused after the file version changes");
  assert.equal(await read(), 111);
});

test("a write during a payload read keeps the result up to the polled size", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  assert.equal(await read(), 222);
  const current = copilotLog("current");
  const offset = appendFromSize(current, lines([usageRecord(333, 3)]));
  afterRead = (file, start) => {
    if (file === current && start === offset) fs.appendFileSync(current, lines([usageRecord(444, 4)]));
  };
  assert.equal(await read(), 333);
  afterRead = () => {};
  reads = [];
  assert.equal(await read(), 444);
  assert.equal(readsOf(current)[0].start, 0, "the current header establishes workspace membership");
  assert.ok(readsOf(current).slice(1).every((r) => r.start > 0), "the appended record resumes from the saved position");
});

test("a full scan notices when an excluded path is rewritten for this folder", async (t) => {
  const { read, copilot } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", path.resolve("/work/elsewhere"), 222, 2);
  assert.equal(await read(), 111);
  copilot("current", workspace, 333, 3);
  for (let poll = 1; poll < 12; poll++) assert.equal(await read(), 111);
  assert.equal(await read(), 333);
});

test("a failed header read backs off until it can recover without a file change", async (t) => {
  const { poll, copilot, copilotLog } = setup(t);
  copilot("good", workspace, 111, 1);
  copilot("bad", workspace, 222, 2);
  assert.equal((await poll()).usage.usedTokens, 222);
  unreadable = (file) => file === copilotLog("bad");
  fs.appendFileSync(copilotLog("bad"), "\n");
  const fallback = { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "Copilot agent" } };
  assert.deepEqual(await poll(), fallback);
  assert.deepEqual(await poll(), fallback);
  unreadable = () => false;
  reads = [];
  assert.deepEqual(await poll(), fallback);
  assert.deepEqual(readsOf(copilotLog("bad")), []);
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 222, at: 2000, source: "Copilot agent" } });
});

test("a log that failed to open is retried without waiting for it to change", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("old", workspace, 111, 1);
  copilot("new", workspace, 222, 2);
  assert.equal(await read(), 222);
  fs.appendFileSync(copilotLog("new"), lines([usageRecord(333, 3)]));
  let failures = 1;
  beforeOpen = (file) => {
    if (file === copilotLog("new") && failures-- > 0) {
      throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    }
  };
  await read();
  let figure;
  for (let poll = 0; poll < 3 && figure !== 333; poll++) figure = await read();
  assert.equal(figure, 333);
});

test("limited discovery can offer an observed figure to display as stale", async (t) => {
  const { chat, poll } = setup(t, {
    ...files,
    list: async (directory, limit) => {
      const names = await files.list(directory);
      return [...names, ...Array.from({ length: limit }, (_, index) => `ignored-${index}`)];
    },
  });
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
});

test("a truncated listing keeps a previously discovered chat outside the current sample", async (t) => {
  let truncated = false;
  const { chat, poll } = setup(t, {
    ...files,
    list: async (directory, limit) => {
      const names = await files.list(directory);
      return truncated ? ["older.jsonl", ...Array.from({ length: limit }, (_, index) => `ignored-${index}`)] : names;
    },
  });
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  chat("latest", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  assert.equal((await poll()).usage.usedTokens, 222);
  truncated = true;
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" } });
});

test("the reader recovers an unchanged chat after a transient read failure", async (t) => {
  const { chat, poll } = setup(t);
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  unreadable = (file) => file.endsWith("chat.jsonl");
  assert.deepEqual(await poll(), { kind: "incomplete" });
  unreadable = () => false;
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
});

test("a temporary error reading a Copilot header is retried on an unchanged session", async (t) => {
  const { copilot, read } = setup(t);
  copilot("agent", workspace, 222, 2);
  unreadable = (file) => file.endsWith("events.jsonl");
  assert.equal(await read(), undefined);
  unreadable = () => false;
  assert.equal(await read(), 222);
});

test("a hung open times out, is skipped by a restarted reader, and closes without reading when it settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const delayedOpen = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const lateStat = t.mock.fn();
  const lateRead = t.mock.fn();
  const close = t.mock.fn(async () => { closed.resolve(); });
  let hungOpens = 0;
  const io = createSessionIO(100);
  const { chat, poll, newReader } = setup(t, {
    ...files,
    openIfVerified: (root, file) => {
      if (!file.endsWith("hung.jsonl")) return files.openIfVerified(root, file);
      hungOpens++;
      started.resolve();
      return delayedOpen.promise;
    },
  }, undefined, io);
  chat("working", [{ promptTokens: 111, modelState: { completedAt: 1000 } }], 1);
  chat("hung", [{ promptTokens: 999, modelState: { completedAt: 9000 } }], 9);
  const first = poll();
  await started.promise;
  t.mock.timers.tick(100);
  assert.deepEqual(await first, { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });

  chat("working", [{ promptTokens: 222, modelState: { completedAt: 2000 } }], 2);
  const restarted = newReader();
  assert.deepEqual(await restarted(() => true), {
    kind: "incomplete", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" },
  });
  assert.equal(hungOpens, 1);
  delayedOpen.resolve({ stat: lateStat, read: lateRead, close });
  await closed.promise;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(lateStat.mock.callCount(), 0);
  assert.equal(lateRead.mock.callCount(), 0);
});

test("timed-out operations keep their slots until actual completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const io = createSessionIO(100);
  const active = () => {};
  const blocked = Array.from({ length: 3 }, () => Promise.withResolvers());
  const attempts = blocked.map(({ promise }, index) => io(`file-${index}`, active, () => promise));
  const failures = Promise.all(attempts.map((attempt) => assert.rejects(attempt, SessionIOUnavailable)));
  t.mock.timers.tick(100);
  await failures;
  const open = t.mock.fn(async () => 123);
  await assert.rejects(io("other-file", active, open), SessionIOUnavailable);
  assert.equal(open.mock.callCount(), 0);
  blocked[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await io("other-file", active, open), 123);
  blocked[1].resolve();
  blocked[2].resolve();
});

test("the development reader retries a timed-out log without requiring a file change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const delayedOpen = Promise.withResolvers();
  let delayed = true;
  const { chat, poll } = setup(t, {
    ...files,
    openIfVerified: (root, file) => {
      if (!delayed) return files.openIfVerified(root, file);
      started.resolve();
      return delayedOpen.promise;
    },
  }, undefined, createSessionIO(100));
  chat("chat", [{ promptTokens: 111, timestamp: 1000 }]);
  const first = poll();
  await started.promise;
  t.mock.timers.tick(100);
  assert.deepEqual(await first, { kind: "incomplete" });
  delayed = false;
  delayedOpen.resolve(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
});

test("a permission error opening the Copilot root preserves a readable chat as a partial result", async (t) => {
  const { chat, poll } = setup(t, {
    ...files,
    realpath: async (file) => {
      if (file.endsWith(path.join(".copilot", "session-state"))) throw Object.assign(new Error(), { code: "EACCES" });
      return files.realpath(file);
    },
  });
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
});

test("a slow chat read that keeps making progress can span more than one I/O timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let chunks = 0;
  const { chat, read } = setup(t, {
    ...files,
    openIfVerified: async (root, file) => {
      const handle = await files.openIfVerified(root, file);
      return {
        ...handle,
        read: (start, length) => {
          chunks++;
          t.mock.timers.tick(60);
          return handle.read(start, length);
        },
      };
    },
  }, undefined, createSessionIO(100));
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 }, response: "x".repeat(600 * 1024) }]);
  assert.equal(await read(), 111);
  assert.ok(chunks >= 3);
});

test("a directory listing timeout still allows refreshing previously discovered logs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const listing = Promise.withResolvers();
  let stuck = false;
  const { chat, poll } = setup(t, {
    ...files,
    list: (directory) => {
      if (!stuck) return files.list(directory);
      started.resolve();
      return listing.promise;
    },
  }, undefined, createSessionIO(100));
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }], 1);
  assert.equal((await poll()).kind, "usage");
  chat("chat", [{ promptTokens: 222, modelState: { completedAt: 2000 } }], 2);
  stuck = true;
  const next = poll();
  await started.promise;
  t.mock.timers.tick(100);
  assert.deepEqual(await next, { kind: "incomplete", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" } });
  chat("chat", [{ promptTokens: 333, modelState: { completedAt: 3000 } }], 3);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 333, at: 3000, source: "VS Code chat" } });
  listing.resolve([]);
});

test("a newly seen agent log with a failed stat keeps the verified fallback partial through backoff", async (t) => {
  let blocked = true;
  const { chat, copilot, poll } = setup(t, {
    ...files,
    stat: async (file) => {
      if (blocked && file.endsWith("events.jsonl")) throw Object.assign(new Error(), { code: "EACCES" });
      return files.stat(file);
    },
  });
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  copilot("latest", workspace, 222, 2);
  const partial = { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } };
  assert.deepEqual(await poll(), partial);
  assert.deepEqual(await poll(), partial);
  blocked = false;
  assert.deepEqual(await poll(), partial);
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 222, at: 2000, source: "Copilot agent" } });
});

test("a failed agent header open stays incomplete during retry backoff", async (t) => {
  const { chat, copilot, poll } = setup(t);
  let blocked = true;
  beforeOpen = (file) => {
    if (blocked && file.endsWith("events.jsonl")) throw Object.assign(new Error(), { code: "EACCES" });
  };
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  copilot("latest", workspace, 222, 2);
  const partial = { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } };
  assert.deepEqual(await poll(), partial);
  assert.deepEqual(await poll(), partial);
  blocked = false;
  assert.deepEqual(await poll(), partial);
  assert.equal((await poll()).usage.usedTokens, 222);
});

test("healthy logs use the remaining stat slot without backing each other off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const io = createSessionIO(100);
  const stalled = [Promise.withResolvers(), Promise.withResolvers()];
  const timeouts = stalled.map(({ promise }, index) =>
    assert.rejects(io(`stalled-${index}`, () => {}, () => promise), SessionIOUnavailable));
  t.mock.timers.tick(100);
  await Promise.all(timeouts);
  const { chat, poll } = setup(t, files, undefined, io);
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  chat("latest", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" } });
  for (const { resolve } of stalled) resolve();
});

test("a stat that times out mid-batch leaves later logs for the healthy worker", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const io = createSessionIO(100);
  const lingering = Promise.withResolvers();
  const retired = assert.rejects(io("already-stalled", () => {}, () => lingering.promise), SessionIOUnavailable);
  t.mock.timers.tick(100);
  await retired;

  const blocked = Promise.withResolvers();
  const blockedStarted = Promise.withResolvers();
  const pendingPath = Promise.withResolvers();
  const pendingPathStarted = Promise.withResolvers();
  const healthyStat = Promise.withResolvers();
  const healthyStatStarted = Promise.withResolvers();
  const { chat, poll } = setup(t, {
    ...files,
    list: async (directory) => (await files.list(directory)).sort(),
    realpath: (file) => {
      if (!file.endsWith("b.jsonl")) return files.realpath(file);
      pendingPathStarted.resolve(file);
      return pendingPath.promise;
    },
    stat: (file) => {
      if (file.endsWith("a.jsonl")) {
        blockedStarted.resolve();
        return blocked.promise;
      }
      if (file.endsWith("b.jsonl")) {
        healthyStatStarted.resolve();
        return healthyStat.promise.then(() => files.stat(file));
      }
      return files.stat(file);
    },
  }, undefined, io);
  for (const [file, count] of [["a", 100], ["b", 200], ["c", 300]]) {
    chat(file, [{ promptTokens: count, modelState: { completedAt: count } }]);
  }
  const result = poll();
  const [file] = await Promise.all([pendingPathStarted.promise, blockedStarted.promise]);
  t.mock.timers.tick(50);
  pendingPath.resolve(await files.realpath(file));
  await healthyStatStarted.promise;
  t.mock.timers.tick(50);
  await new Promise((resolve) => setImmediate(resolve));
  healthyStat.resolve();
  assert.deepEqual(await result, { kind: "incomplete", usage: { usedTokens: 300, at: 300, source: "VS Code chat" } });
  blocked.resolve();
  lingering.resolve();
});

test("a directory verification I/O error keeps known logs and reports incomplete usage", async (t) => {
  let failListing = false;
  let rootChecks = 0;
  const { chat, poll } = setup(t, {
    ...files,
    realpath: async (file) => {
      if (failListing && file.endsWith("chatSessions") && ++rootChecks === 2) {
        throw Object.assign(new Error(), { code: "EIO" });
      }
      return files.realpath(file);
    },
  });
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  assert.equal((await poll()).kind, "usage");
  chat("chat", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  failListing = true;
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" } });
});

test("the reader cannot report an older figure as fresh during the latest log's retry backoff", async (t) => {
  let outage = false;
  const { chat, read } = setup(t, {
    ...files,
    stat: async (file) => {
      if (outage && file.endsWith("latest.jsonl")) throw new Error("temporary stat failure");
      return files.stat(file);
    },
  });
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  chat("latest", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  assert.equal(await read(), 222);
  outage = true;
  assert.equal(await read(), undefined);
  assert.equal(await read(), undefined);
  outage = false;
  assert.equal(await read(), undefined, "the newer log is still in backoff");
  assert.equal(await read(), 222);
});

test("a hot poll stats a bounded subset of known chat logs", async (t) => {
  const { chat, read } = setup(t);
  for (let index = 0; index < 130; index++) {
    chat(`chat-${index}`, [{ promptTokens: 111, modelState: { completedAt: index } }]);
  }
  assert.equal(await read(), 111);
  stats = [];
  assert.equal(await read(), 111);
  assert.ok(new Set(stats.filter((file) => file.endsWith(".jsonl"))).size <= 24);
});

test("a full new-log batch cannot make an unrefreshed hot session appear current", async (t) => {
  const { chat, poll } = setup(t);
  const recent = Math.ceil(Date.now() / 1000) + 10;
  chat("existing", [{ promptTokens: 111, modelState: { completedAt: 1000 } }], recent);
  assert.equal((await poll()).kind, "usage");
  chat("existing", [{ promptTokens: 222, modelState: { completedAt: 2000 } }], recent + 1);
  for (let index = 0; index < 128; index++) chat(`added-${index}`, []);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
  assert.deepEqual(await poll(), { kind: "usage", usage: { usedTokens: 222, at: 2000, source: "VS Code chat" } });
});

test("a same-size agent rewrite is reclassified before it can count for the previous workspace", async (t) => {
  const { copilot, copilotLog, read } = setup(t);
  copilot("agent", workspace, 111, 1);
  const file = copilotLog("agent");
  const size = fs.statSync(file).size;
  assert.equal(await read(), 111);
  copilot("agent", path.resolve("/work/bar-foo"), 222, 2);
  assert.equal(fs.statSync(file).size, size);
  assert.equal(await read(), null);
});

test("already inspected ambiguous logs do not make a hot poll stale", async (t) => {
  const { chat, read, copilotLog } = setup(t);
  chat("chat", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  for (let index = 0; index < 130; index++) {
    const file = copilotLog(`unclassified-${index}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines([{ type: "session.start" }]));
  }
  assert.equal(await read(), 111);
  assert.equal(await read(), 111);
});

test("an unsupported oversized chat does not hide a supported reply", async (t) => {
  const { chat, read } = setup(t);
  chat("older", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  chat("latest", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  sizeOf = (file, size) => file.endsWith("older.jsonl") ? 33 * 1024 * 1024 : size;
  assert.equal(await read(), 222);
});

test("malformed chat records do not prevent a valid chat from providing context", async (t) => {
  const { home, chat, read } = setup(t);
  chat("valid", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  fs.writeFileSync(path.join(home, "storage", "chatSessions", "malformed.jsonl"), "{ invalid json\n");
  assert.equal(await read(), 111);
  assert.equal(await read(), 111);
});

test("running out of the byte budget prevents additional verified opens", async (t) => {
  const { chat, read } = setup(t, files, 1);
  for (let index = 0; index < 12; index++) {
    chat(`chat-${index}`, [{ promptTokens: 111, modelState: { completedAt: index } }]);
  }
  let opened = 0;
  beforeOpen = () => { opened++; };
  assert.equal(await read(), undefined);
  assert.equal(opened, 1);
});

test("another folder's session is classified from a prefix and then left alone", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("mine", workspace, 111, 1);
  copilot("theirs", path.resolve("/work/other"), 222, 2);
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

test("an agent log from a folder differing only in case is excluded", async (t) => {
  const { read, copilot } = setup(t);
  const other = path.resolve("/Work/Foo-Bar");
  copilot("mine", workspace, 111, 1);
  copilot("theirs", other, 222, 2);
  assert.equal(await read(), 111);
  folders = [other];
  assert.equal(await read(), 222);
});

test("Codex sessions are found by day and matched by folder", async (t) => {
  const { read, codex } = setup(t);
  codex("2026/11/30", "older", workspace, 111, 1);
  codex("2026/12/01", "theirs", path.resolve("/work/other"), 333, 3);
  assert.equal(await read(), 111);
  codex("2026/12/01", "newer", workspace, 222, 2);
  assert.equal(await read(), 222);
});

test("a large log is read in bounded chunks", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("a", workspace, 111, 1);
  const filler = lines(Array.from({ length: 60_000 }, () => usageRecord(111, 1)));
  const longLine = JSON.stringify({ type: "tool.output", data: "x".repeat(5 * 1024 * 1024) }) + "\n";
  fs.appendFileSync(copilotLog("a"), filler + longLine + lines([usageRecord(222, 2)]));
  assert.ok(fs.statSync(copilotLog("a")).size > 10 * 1024 * 1024);
  assert.equal(await read(), 222);
  const largest = Math.max(...readsOf(copilotLog("a")).map((r) => r.length));
  assert.ok(largest <= 256 * 1024, `read ${largest} bytes at once`);
});

test("an incomplete record spanning chunks is read after its newline arrives", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("a", workspace, 111, 1);
  const file = copilotLog("a");
  const header = '{"padding":"';
  const record = JSON.stringify(usageRecord(222, 2));
  appendFromSize(file, (offset) => {
    const padding = "a".repeat(256 * 1024 - offset - header.length - 1);
    return header + padding + 'é",' + record.slice(1);
  });
  assert.equal(await read(), 111);
  fs.appendFileSync(file, "\n");
  assert.equal(await read(), 222);
});

test("an eight MiB record fits and a longer one is skipped without hiding later usage", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("fallback", workspace, 111, 1);
  copilot("current", workspace, 222, 2);
  const file = copilotLog("current");
  const record = (length) => JSON.stringify("x".repeat(length - 2)) + "\n";
  fs.appendFileSync(file, record(8 * 1024 * 1024) + lines([usageRecord(333, 3)]));
  assert.equal(await read(), 333);
  fs.appendFileSync(file, record(8 * 1024 * 1024 + 1) + lines([usageRecord(444, 4)]));
  assert.equal(await read(), 444);
  reads = [];
  assert.equal(await read(), 444);
  assert.deepEqual(readsOf(file), [], "the log is not read again while it is unchanged");
});

test("a long line still being written is skipped across polls", async (t) => {
  const { read, copilot, copilotLog, usageRecord } = setup(t);
  copilot("current", workspace, 111, 1);
  const file = copilotLog("current");
  fs.appendFileSync(file, '"' + "x".repeat(9 * 1024 * 1024));
  assert.equal(await read(), 111);
  const written = appendFromSize(file, 'x"\n' + lines([usageRecord(222, 2)]));
  reads = [];
  assert.equal(await read(), 222);
  assert.equal(readsOf(file)[0].length, 16 * 1024, "membership is checked in the prefix");
  assert.ok(readsOf(file).slice(1).every((r) => r.start >= written - 64), "the payload read resumes from the saved position");
});

test("a VS Code chat snapshot longer than an agent line is read", async (t) => {
  const { read, chat } = setup(t);
  chat("large", [{ promptTokens: 111, timestamp: 1000, response: "x".repeat(9 * 1024 * 1024) }]);
  assert.equal(await read(), 111);
});

test("a full scan stats a bounded number of logs at once", async (t) => {
  let inFlight = 0;
  let most = 0;
  const counted = {
    ...files,
    stat: async (file) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return files.stat(file);
    },
  };
  const { read, copilot } = setup(t, counted);
  for (let index = 0; index < 30; index++) copilot(`s${index}`, path.resolve(`/work/other-${index}`), 100 + index, index);
  copilot("mine", workspace, 111, 1);
  assert.equal(await read(), 111);
  assert.ok(most > 1 && most <= 8, `${most} stats at once`);
});

test("a VS Code chat log over the replay size limit is skipped without reading", async (t) => {
  const { home, read, chat } = setup(t);
  chat("fallback", [{ promptTokens: 111, timestamp: 1000 }]);
  chat("large", [{ promptTokens: 222, timestamp: 2000 }]);
  const file = path.join(home, "storage", "chatSessions", "large.jsonl");
  sizeOf = (candidate, size) => candidate === file ? 32 * 1024 * 1024 + 1 : size;
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(file), []);
});

test("the macOS adapter requests no-follow protection for all path components", { skip: process.platform !== "darwin" }, async (t) => {
  const { read, chat } = setup(t, null);
  const open = t.mock.method(promises, "open");
  chat("local", [{ promptTokens: 111, timestamp: 1000 }], 1);
  assert.equal(await read(), 111);
  assert.equal(open.mock.calls.length, 1);
  assert.equal(open.mock.calls[0].arguments[1] & 0x20000000, 0x20000000);
});

test("the macOS adapter backs off after a rejected open and retries the log", { skip: process.platform !== "darwin" }, async (t) => {
  const { read, chat } = setup(t, null);
  const open = promises.open;
  const attempts = t.mock.method(promises, "open", async (file, flags) => {
    if (attempts.mock.calls.length < 2) throw Object.assign(new Error("Rejected path"), { code: "ELOOP" });
    return open(file, flags);
  });
  chat("local", [{ promptTokens: 111, timestamp: 1000 }], 1);
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(attempts.mock.calls.length, 2);
  assert.equal(await read(), 111);
});

function usePlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("the Linux adapter closes unverified handles before either read phase", { skip: process.platform === "win32" }, async (t) => {
  usePlatform(t, "linux");
  const { home, poll, chat, copilot, copilotLog } = setup(t, null);
  const open = promises.open;
  const candidates = new Map();
  const rejected = [];
  const attempts = new Map();
  const prefixFile = copilotLog("prefix");
  const usageFile = copilotLog("usage");
  t.mock.method(promises, "open", async (file, flags) => {
    const handle = await open(file, flags);
    const count = (attempts.get(file) ?? 0) + 1;
    attempts.set(file, count);
    const candidate = {
      file,
      read: t.mock.method(handle, "read"),
      close: t.mock.method(handle, "close"),
      reject: file === prefixFile || (file === usageFile && count > 1),
    };
    candidates.set(handle.fd, candidate);
    return handle;
  });
  t.mock.method(promises, "readlink", async (fdPath, options) => {
    const candidate = candidates.get(Number(path.basename(fdPath)));
    assert.ok(candidate);
    assert.equal(options.encoding, "buffer");
    if (candidate.reject) {
      rejected.push(candidate);
      if (candidate.file === prefixFile) return Buffer.from(path.join(home, "different.jsonl"));
      throw new Error("descriptor path unavailable");
    }
    return Buffer.from(candidate.file);
  });

  chat("fallback", [{ promptTokens: 111, timestamp: 1000 }], 1);
  copilot("prefix", workspace, 222, 2);
  copilot("usage", workspace, 333, 3);
  assert.deepEqual(await poll(), { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
  assert.deepEqual(rejected.map(({ file }) => file).sort(), [prefixFile, usageFile].sort());
  for (const candidate of rejected) {
    assert.equal(candidate.read.mock.calls.length, 0);
    assert.equal(candidate.close.mock.calls.length, 1);
  }
});

test("the Node filesystem adapter skips polling on unsupported platforms", async (t) => {
  usePlatform(t, "win32");
  const { poll, chat } = setup(t, null);
  const resolve = t.mock.method(promises, "realpath");
  const open = t.mock.method(promises, "open");
  chat("local", [{ promptTokens: 111, timestamp: 1000 }], 1);
  assert.deepEqual(await poll(), { kind: "unsupported" });
  assert.equal(resolve.mock.calls.length, 0);
  assert.equal(open.mock.calls.length, 0);
});

test("the Node filesystem adapter reads and refreshes a regular chat log", { skip: !["darwin", "linux"].includes(process.platform) }, async (t) => {
  const { read, chat } = setup(t, null);
  chat("local", [{ promptTokens: 111, timestamp: 1000 }], 1);
  assert.equal(await read(), 111);
  chat("local", [{ promptTokens: 222, timestamp: 2000 }], 2);
  assert.equal(await read(), 222);
});

test("a FIFO planted in a session root does not block the open", { skip: !["darwin", "linux"].includes(process.platform) }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-fifo-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fifo = path.join(root, "planted.jsonl");
  execFileSync("mkfifo", [fifo]);

  execFileSync(process.execPath, ["--eval", `
    const assert = require("node:assert/strict");
    const [adapter, root, fifo] = process.argv.slice(1);
    const { nodeFiles } = require(adapter);

    nodeFiles.openIfVerified(root, fifo).then(async (handle) => {
      assert.ok(handle);
      try {
        await assert.rejects(handle.stat(), /Not a regular/);
      } finally {
        await handle.close();
      }
    });
  `, "--", require.resolve("../out/logFiles.js"), root, fifo], { timeout: 5000, killSignal: "SIGKILL" });
});

test("openIfVerified returns nothing for a log it cannot verify is inside the session root", { skip: !["darwin", "linux"].includes(process.platform) }, async (t) => {
  const { nodeFiles } = require("../out/logFiles.js");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-open-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  const outside = path.join(base, "outside.jsonl");
  const inside = path.join(root, "inside.jsonl");
  const linked = path.join(root, "linked.jsonl");
  fs.writeFileSync(outside, "{}\n");
  fs.writeFileSync(inside, "{}\n");
  fs.symlinkSync(outside, linked);

  assert.equal(await nodeFiles.openIfVerified(root, outside), undefined, "outside the root");
  assert.equal(await nodeFiles.openIfVerified(root, linked), undefined, "a symlink");
  const verified = await nodeFiles.openIfVerified(root, inside);
  assert.ok(verified, "a plain file inside the root opens");
  await verified.close();
});

test("a log over the size limit is skipped", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("small", workspace, 111, 1);
  copilot("huge", workspace, 222, 2);
  await read(); // classify both
  sizeOf = (file, size) => (file === copilotLog("huge") ? 600 * 1024 * 1024 : size);
  fs.appendFileSync(copilotLog("huge"), "\n");
  reads = [];
  assert.equal(await read(), 111);
  assert.deepEqual(readsOf(copilotLog("huge")), []);
});

test("a session without a log is not stat'ed every poll", async (t) => {
  const { read, copilot, copilotLog } = setup(t);
  copilot("mine", workspace, 111, 1);
  fs.mkdirSync(path.dirname(copilotLog("empty")), { recursive: true });
  const attempts = [];
  for (let poll = 0; poll < 12; poll++) {
    stats = [];
    assert.equal(await read(), 111);
    attempts.push(stats.includes(copilotLog("empty")) ? 1 : 0);
  }
  assert.deepEqual(attempts, [1, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0]);

  stats = [];
  copilot("empty", workspace, 222, 2);
  for (let poll = 0; poll < 12 && (await read()) !== 222; poll++);
  assert.equal(await read(), 222);
});

const KiB = 1024;
const bytesRead = () => reads.reduce((sum, r) => sum + r.length, 0);
function paddedCopilot(copilotLog, usageRecord, name, used, second, padding) {
  const file = copilotLog(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const filler = JSON.stringify({ type: "assistant.message", data: { content: "x".repeat(8 * KiB) } }) + "\n";
  fs.writeFileSync(file, lines([{ type: "session.start", data: { context: { cwd: workspace } } }]) +
    filler.repeat(Math.ceil(padding / filler.length)) + (used ? lines([usageRecord(used, second)]) : ""));
  return file;
}

test("a log larger than the read budget is finished on the next poll without rereading", async (t) => {
  const { read, copilotLog, usageRecord } = setup(t, files, 300 * KiB);
  const file = paddedCopilot(copilotLog, usageRecord, "big", 222, 2, 700 * KiB);
  assert.equal(await read(), undefined, "the poll that runs out of budget keeps the previous figure");
  const firstPoll = readsOf(file);
  const stopped = Math.max(...firstPoll.map((r) => r.start + r.length));
  assert.ok(stopped < fs.statSync(file).size);
  reads = [];
  assert.equal(await read(), 222);
  assert.ok(readsOf(file).every((r) => r.start >= stopped - 256 * KiB), "continued from where the budget ran out");
  assert.ok(readsOf(file).every((r) => r.start > 0));
});

test("logs without usage are read across polls within the budget", async (t) => {
  const budget = 200 * KiB;
  const { read, copilotLog, usageRecord } = setup(t, files, budget);
  const oldest = paddedCopilot(copilotLog, usageRecord, "with-usage", 111, 1, 10 * KiB);
  fs.utimesSync(oldest, 1, 1);
  for (let index = 0; index < 5; index++) {
    const file = paddedCopilot(copilotLog, usageRecord, `empty-${index}`, 0, 0, 100 * KiB);
    fs.utimesSync(file, 10 + index, 10 + index);
  }
  let result;
  for (let poll = 0; poll < 12 && result !== 111; poll++) {
    reads = [];
    result = await read();
    assert.ok(bytesRead() <= budget + 256 * KiB, `poll ${poll} read ${bytesRead()} bytes`);
  }
  assert.equal(result, 111);
  reads = [];
  assert.equal(await read(), 111);
  assert.equal(bytesRead(), 0, "finished logs are not read again");
});

test("a deleted chat frees its slot so a newer chat in a truncated listing appears without a restart", async (t) => {
  const { chat, home, poll } = setup(t);
  const entryCap = 4096;
  const chats = path.join(home, "storage", "chatSessions");
  chat("b-gone", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  chat("b-kept", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  for (let index = 0; index < entryCap - 2; index++) fs.writeFileSync(path.join(chats, `b-${index}.jsonl`), "");
  assert.equal((await poll()).usage.usedTokens, 222);

  fs.unlinkSync(path.join(chats, "b-gone.jsonl"));
  chat("a-newest", [{ promptTokens: 333, modelState: { completedAt: 3000 } }]);
  fs.writeFileSync(path.join(chats, "c-overflow.jsonl"), "");
  const first = await poll();
  assert.equal(first.kind, "incomplete");
  assert.equal((await poll()).usage.usedTokens, 333);
});

test("a failed stat of an omitted cached log keeps the poll incomplete", async (t) => {
  let omitted = false;
  const { chat, home, poll } = setup(t, {
    ...files,
    list: async (directory, limit, guard) =>
      (await files.list(directory, limit, guard)).filter((file) => !(omitted && file.endsWith("b-kept.jsonl"))),
    stat: async (file) => {
      if (omitted && file.endsWith("b-kept.jsonl")) throw Object.assign(new Error(), { code: "EACCES" });
      return files.stat(file);
    },
  });
  const chats = path.join(home, "storage", "chatSessions");
  chat("b-kept", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  for (let index = 0; index < 4095; index++) fs.writeFileSync(path.join(chats, `b-${index}.jsonl`), "");
  assert.equal((await poll()).usage.usedTokens, 222);

  omitted = true;
  assert.equal((await poll()).kind, "incomplete");
});

test("unlisted logs are kept on hot polls and dropped on a full scan, freeing slots for listed logs", async (t) => {
  let hidden = false;
  const { chat, home, poll } = setup(t, {
    ...files,
    list: async (directory, limit, guard) =>
      (await files.list(directory, limit, guard)).filter((file) => !(hidden && /b-\d+\.jsonl$/.test(file))),
  });
  const chats = path.join(home, "storage", "chatSessions");
  chat("a-old", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  for (let index = 0; index < 4095; index++) fs.writeFileSync(path.join(chats, `b-${index}.jsonl`), "");
  assert.equal((await poll()).usage.usedTokens, 111);

  hidden = true;
  chat("z-new", [{ promptTokens: 999, modelState: { completedAt: 9000 } }]);
  let result;
  const hotPoll = await poll();
  assert.deepEqual(hotPoll, { kind: "incomplete", usage: { usedTokens: 111, at: 1000, source: "VS Code chat" } });
  for (let attempt = 0; attempt < 12 && result?.usage?.usedTokens !== 999; attempt++) result = await poll();
  assert.deepEqual(result, { kind: "usage", usage: { usedTokens: 999, at: 9000, source: "VS Code chat" } });
});

test("an omitted cached log that became unverifiable does not keep the poll incomplete", async (t) => {
  let swapped = false;
  const { chat, poll } = setup(t, {
    ...files,
    list: async (directory, limit, guard) =>
      (await files.list(directory, limit, guard)).filter((file) => !(swapped && file.endsWith("b-linked.jsonl"))),
    stat: async (file) => {
      if (swapped && file.endsWith("b-linked.jsonl")) throw new UnverifiedLog();
      return files.stat(file);
    },
  });
  chat("b-linked", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  assert.equal((await poll()).kind, "usage");
  swapped = true;
  for (let index = 0; index < 12; index++) assert.equal((await poll()).kind, "usage");
});

test("a log that falls out of the listing while still on disk stops being shown after a full scan", async (t) => {
  let hidden = false;
  const { chat, poll } = setup(t, {
    ...files,
    list: async (directory, limit, guard) =>
      (await files.list(directory, limit, guard)).filter((file) => !(hidden && file.endsWith("aged-out.jsonl"))),
  });
  chat("aged-out", [{ promptTokens: 111, modelState: { completedAt: 1000 } }]);
  assert.equal((await poll()).usage.usedTokens, 111);

  hidden = true;
  let result;
  for (let attempt = 0; attempt < 12; attempt++) result = await poll();
  assert.deepEqual(result, { kind: "usage", usage: null });
});

test("an omitted cached log whose stat could not be scheduled keeps the poll incomplete", async (t) => {
  let armed = false;
  const io = createSessionIO(100);
  const starvedOnce = Object.assign((...args) => io(...args), {
    availableSlots: () => {
      if (!armed) return io.availableSlots();
      armed = false;
      return 0;
    },
  });
  const { chat, home, poll } = setup(t, {
    ...files,
    list: async (directory, limit, guard) => {
      const listed = await files.list(directory, limit, guard);
      armed = true;
      return listed;
    },
  }, undefined, starvedOnce);
  const chats = path.join(home, "storage", "chatSessions");
  chat("a-gone", [{ promptTokens: 222, modelState: { completedAt: 2000 } }]);
  for (let index = 0; index < 4095; index++) fs.writeFileSync(path.join(chats, `b-${index}.jsonl`), "");
  armed = false;
  assert.equal((await poll()).usage.usedTokens, 222);

  fs.unlinkSync(path.join(chats, "a-gone.jsonl"));
  assert.equal((await poll()).kind, "incomplete");
});
