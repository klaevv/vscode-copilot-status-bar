const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");
const { bundle } = require("../scripts/build.cjs");
const {
  PACKAGE_FILES,
  marketplaceManifest,
  readZip,
  vsixProblems,
} = require("../scripts/marketplace.cjs");

const root = path.join(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const contextSetting = (manifest) => manifest.contributes?.configuration?.properties?.["copilotStatusBar.showContextUsage"];

test("the Marketplace manifest keeps the context opt-in and drops build-only fields", () => {
  const published = marketplaceManifest(manifest);
  assert.deepEqual(contextSetting(published), contextSetting(manifest));
  assert.equal(contextSetting(published).default, false);
  assert.equal(contextSetting(published).scope, "application");
  assert.equal(contextSetting(published).type, "boolean");
  assert.equal(published.main, "./dist/extension.js");
  assert.equal(published.scripts, undefined);
  assert.equal(published.devDependencies, undefined);
  assert.deepEqual(published.engines, { vscode: manifest.engines.vscode });
  assert.ok(manifest.engines.node, "input keeps engines.node");
  assert.equal(published.version, manifest.version);
});

test("the standard package ships context usage and its documentation", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-vsix-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(root, "scripts", "package.cjs");
  const filename = `${manifest.name}-${manifest.version}.vsix`;
  execFileSync(process.execPath, [script], { cwd });
  const vsix = fs.readFileSync(path.join(cwd, filename));
  assert.deepEqual(vsixProblems(vsix, { version: manifest.version }), []);
  const entries = readZip(vsix);
  assert.deepEqual(contextSetting(JSON.parse(entries.get("extension/package.json"))), contextSetting(manifest));
  assert.match(entries.get("extension/readme.md").toString(), /## Context usage\r?\n/);
  assert.match(entries.get("extension/readme.md").toString(), /With `showContextUsage` turned on/);
  assert.match(entries.get("extension/changelog.md").toString(), /copilotStatusBar\.showContextUsage/);
  for (const source of ["VS Code chat", "Copilot agent", "Claude agent", "Codex agent"]) {
    assert.ok(entries.get("extension/dist/extension.js").toString().includes(source), source);
  }
  assert.throws(() => execFileSync(process.execPath, [script, "--context-preview"], { cwd, stdio: "pipe" }),
    /Usage: npm run package/);
});

test("the release bundle reads only after opt-in and reports exact counts from both Copilot sources", {
  skip: !["darwin", "linux"].includes(process.platform),
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, "extension.js");
  await bundle({ release: true, outfile });
  const local = fs.realpathSync(dir);
  const workspace = path.join(local, "workspace");
  const storage = path.join(local, "storage");
  const home = path.join(local, "home");
  const chatRoot = path.join(storage, "chatSessions");
  const agentRoot = path.join(home, ".copilot", "session-state", "agent");
  for (const directory of [workspace, chatRoot, agentRoot]) fs.mkdirSync(directory, { recursive: true });
  const time = Date.parse("2026-01-02T03:04:05.000Z");
  fs.writeFileSync(path.join(chatRoot, "chat.jsonl"), JSON.stringify({
    kind: 0, v: { requests: [
      { contextUsage: { currentTokens: 1234 }, modelState: { value: 1, completedAt: time } },
      { contextUsage: { currentTokens: 99_999 }, modelState: { value: 0 }, timestamp: time + 2000 },
    ] },
  }) + "\n");
  const agentLog = path.join(agentRoot, "events.jsonl");
  const uri = (fsPath) => ({ fsPath, scheme: "file" });
  t.mock.method(os, "homedir", () => home);
  const files = require("node:fs/promises");
  const realpath = t.mock.method(files, "realpath");
  const item = { text: "", tooltip: "", show() {}, dispose() {} };
  let enabled = contextSetting(manifest).default;
  const commands = [];
  let onChange;
  const disposable = { dispose() {} };
  const vscode = {
    window: {
      createOutputChannel: () => ({ dispose() {} }),
      createStatusBarItem: () => item,
    },
    workspace: {
      getConfiguration: () => ({ get: (name, fallback) => name === "showContextUsage" ? enabled : fallback }),
      onDidChangeConfiguration: (listener) => (onChange = listener, disposable),
      onDidChangeWorkspaceFolders: () => disposable,
      workspaceFolders: [{ uri: uri(workspace) }],
    },
    commands: { registerCommand: (name) => (commands.push(name), disposable) },
    authentication: { onDidChangeSessions: () => disposable, getSession: async () => undefined },
    StatusBarAlignment: { Left: 1 },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  const { activate, deactivate } = require(outfile);
  stub.mock.restore();
  t.after(deactivate);
  const toggle = (value) => {
    enabled = value;
    onChange({ affectsConfiguration: (key) => key === "copilotStatusBar.showContextUsage" });
  };
  const waitFor = async (label) => {
    for (let attempt = 0; attempt < 100 && !item.tooltip.includes(label); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(item.tooltip.includes(label), item.tooltip);
  };
  activate({ subscriptions: [], storageUri: uri(path.join(storage, "extension")) });
  await waitFor("Sign in to GitHub");
  assert.equal(realpath.mock.callCount(), 0);
  assert.deepEqual(commands.sort(), manifest.contributes.commands.map(({ command }) => command).sort());
  toggle(true);
  await waitFor(`${(1234).toLocaleString()} tokens · VS Code chat`);
  toggle(false);
  assert.doesNotMatch(item.text, /ctx/);
  const writeAgentLog = (at) => {
    fs.writeFileSync(agentLog, [
      { type: "session.start", data: { context: { cwd: workspace } } },
      { type: "session.usage_record", timestamp: new Date(at).toISOString(),
        data: { usage: { inputTokens: 5000, outputTokens: 12, maxPromptTokens: 128000 } } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  };
  writeAgentLog(time + 1000);
  toggle(true);
  await waitFor(`${(5012).toLocaleString()} tokens · Copilot agent`);
  toggle(false);
  assert.doesNotMatch(item.text, /ctx/);
});

function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  Object.entries(files).forEach(([name, content], index) => {
    const data = Buffer.from(content);
    const method = index === 0 ? 8 : 0;
    const stored = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(zlib.crc32(data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(zlib.crc32(data), 16);
    entry.writeUInt32LE(stored.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, stored);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + stored.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const VERSION = "9.9.9";
const goodFiles = () => ({
  ...Object.fromEntries(PACKAGE_FILES.map((name) => [name, "ok"])),
  "extension/package.json": JSON.stringify({ ...marketplaceManifest(manifest), version: VERSION }),
  "extension/dist/extension.js": "// src/extension.ts\nexports.activate = () => {};\n",
});

test("the zip reader returns stored and deflated entries", () => {
  const entries = readZip(zip({ "a.txt": "deflated text", "b/c.txt": "stored" }));
  assert.deepEqual([...entries].map(([name, data]) => [name, data.toString()]), [["a.txt", "deflated text"], ["b/c.txt", "stored"]]);
  assert.throws(() => readZip(Buffer.from("not a zip at all, just some bytes")), /not a zip/);
});

test("the package check accepts a package that holds exactly what may be published", () => {
  assert.deepEqual(vsixProblems(zip(goodFiles()), { version: VERSION }), []);
});

test("the package check rejects every kind of difference", () => {
  const cases = [
    { change: { "extension/out/extension.js": "x" }, expect: /unexpected file extension\/out\/extension.js/ },
    { change: { "extension/package.json": JSON.stringify({ version: VERSION, main: "./dist/extension.js" }) }, expect: /application-wide opt-in/ },
    { change: { "extension/media/icon.png": "x".repeat(50 * 1024 + 1) }, expect: /icon.png is 51201 bytes/ },
    { change: { "extension/package.json": JSON.stringify({ version: "1.0.0", main: "./dist/extension.js" }) }, expect: /version is 1.0.0/ },
    { change: { "extension/package.json": JSON.stringify({ version: VERSION, main: "./out/extension.js" }) }, expect: /main is .\/out/ },
    { change: { "extension/package.json": JSON.stringify({ version: VERSION, main: "./dist/extension.js", scripts: {} }) }, expect: /has scripts/ },
    { change: { "extension/package.json": JSON.stringify({ version: VERSION, main: "./dist/extension.js", engines: { node: ">=26" } }) }, expect: /has engines.node/ },
    { change: { "extension/package.json": JSON.stringify({ version: VERSION, main: "./dist/extension.js", dependencies: { left: "1.0.0" } }) }, expect: /has dependencies/ },
    { change: { "extension/package.json": "{" }, expect: /not JSON/ },
  ];
  for (const { change, expect } of cases) {
    const problems = vsixProblems(zip({ ...goodFiles(), ...change }), { version: VERSION });
    assert.ok(problems.some((problem) => expect.test(problem)), `${expect.source}: ${problems.join("; ")}`);
  }
  const missing = goodFiles();
  delete missing["extension/LICENSE.txt"];
  assert.deepEqual(vsixProblems(zip(missing), { version: VERSION }), ["missing file extension/LICENSE.txt"]);
  const big = { ...goodFiles(), "extension/changelog.md": Buffer.from(Array.from({ length: 120 * 1024 }, (_, i) => (i * 7919) % 251)) };
  assert.ok(vsixProblems(zip(big), { version: VERSION }).some((problem) => /package is \d+ bytes/.test(problem)));
});
