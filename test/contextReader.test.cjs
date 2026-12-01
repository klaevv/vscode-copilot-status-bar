const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Module = require("node:module");

// The reader is shell code, so it runs here against a stand-in for the few
// VS Code file APIs it uses and a temporary home directory.
const uri = (fsPath) => ({ fsPath, scheme: "file", toString: () => fsPath });
let folders = [];
let reads = [];
let unreadable = () => false;
const vscode = {
  Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
  workspace: {
    get workspaceFolders() {
      return folders.map((folder) => ({ uri: uri(folder) }));
    },
    fs: {
      readFile: async ({ fsPath }) => {
        reads.push(fsPath);
        if (unreadable(fsPath)) throw new Error("unreadable");
        return fs.readFileSync(fsPath);
      },
      stat: async ({ fsPath }) => {
        const stat = fs.statSync(fsPath);
        return { mtime: stat.mtimeMs, size: stat.size };
      },
      readDirectory: async ({ fsPath }) => fs.readdirSync(fsPath).map((name) => [name, 1]),
    },
  },
};
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? vscode : load.call(this, request, ...rest);
};
const { createContextReader } = require("../out/contextReader.js");

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-"));
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  folders = ["/work/foo-bar"];
  reads = [];
  unreadable = () => false;

  const storage = path.join(home, "storage");
  const write = (file, entries, mtimeSeconds) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    if (mtimeSeconds) fs.utimesSync(file, mtimeSeconds, mtimeSeconds);
  };
  const read = createContextReader({
    storageUri: uri(path.join(storage, "extension")),
    globalStorageUri: uri(path.join(storage, "global")),
  });

  return {
    read: async (isActive = () => true) => (await read(isActive))?.usedTokens ?? null,
    chat: (name, requests, mtime) =>
      write(path.join(storage, "chatSessions", `${name}.jsonl`), [{ kind: 0, v: { requests } }], mtime),
    copilot: (name, cwd, used, second) =>
      write(path.join(home, ".copilot", "session-state", name, "events.jsonl"), [
        { type: "session.start", data: { context: { cwd } } },
        {
          type: "session.usage_record",
          timestamp: new Date(second * 1000).toISOString(),
          data: { usage: { inputTokens: used, maxPromptTokens: 1000 } },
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
  chat("empty", [], 2000);
  assert.equal(await read(), 111);
});

test("the latest reply wins over the most recently written chat", async (t) => {
  const { read, chat } = setup(t);
  chat("latest", [{ promptTokens: 222, timestamp: 5000 }], 1000);
  chat("touched", [{ promptTokens: 111, timestamp: 1000 }], 2000);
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
