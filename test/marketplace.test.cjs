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
  CONTEXT_MARKERS,
  CONTEXT_MODULES,
  PACKAGE_FILES,
  marketplaceManifest,
  withoutContextBlocks,
  readZip,
  vsixProblems,
} = require("../scripts/marketplace.cjs");

const root = path.join(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

function localImports(name) {
  const source = fs.readFileSync(path.join(root, "src", `${name}.ts`), "utf8");
  return [...source.matchAll(/\bfrom\s*["']\.\/(\w+)["']/g)].map((match) => match[1]);
}

function reachable(names) {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    localImports(name).forEach(visit);
  };
  names.forEach(visit);
  return seen;
}

test("src imports local modules only in the form the module walk reads", () => {
  for (const name of fs.readdirSync(path.join(root, "src")).filter((file) => file.endsWith(".ts"))) {
    const source = fs.readFileSync(path.join(root, "src", name), "utf8");
    const local = [...source.matchAll(/["']\.\.?\/[^"']*["']/g)].length;
    assert.equal(localImports(name.slice(0, -3)).length, local, `${name}: use import ... from "./module"`);
  }
});

test("the context-usage module list is everything only context usage reaches", () => {
  const quota = reachable(["quotaClient", "quotaRefresh", "statusBar"]);
  const context = [...reachable(["extension"])].filter((name) => name !== "extension" && !quota.has(name));
  assert.deepEqual(context.sort(), [...CONTEXT_MODULES].sort());
});

test("the Marketplace manifest drops the context-usage setting and build-only fields", () => {
  const published = marketplaceManifest(manifest);
  assert.equal(Object.hasOwn(published.contributes.configuration.properties, "copilotStatusBar.showContextUsage"), false);
  assert.equal(published.main, "./dist/extension.js");
  assert.equal(published.scripts, undefined);
  assert.equal(published.devDependencies, undefined);
  assert.deepEqual(published.engines, { vscode: manifest.engines.vscode });
  assert.ok(manifest.engines.node, "input keeps engines.node");
  assert.equal(published.version, manifest.version);
  for (const marker of CONTEXT_MARKERS) assert.equal(JSON.stringify(published).includes(marker), false, marker);
  assert.ok(Object.hasOwn(manifest.contributes.configuration.properties, "copilotStatusBar.showContextUsage"), "input unchanged");
});

test("the Marketplace manifest refuses a manifest without the setting", () => {
  const without = marketplaceManifest(manifest);
  assert.throws(() => marketplaceManifest(without), /no copilotStatusBar.showContextUsage setting/);
});

test("the Marketplace README and changelog drop every context-usage block and keep the rest", () => {
  const read = (name) => withoutContextBlocks(fs.readFileSync(path.join(root, name), "utf8"));
  const files = [
    { name: "README.md", kept: ["## Settings", "## Privacy and security", "## Commands"] },
    { name: "CHANGELOG.md", kept: ["## 1.1.0", "## 1.0.0"] },
  ];
  for (const { name, kept } of files) {
    const published = read(name);
    for (const marker of CONTEXT_MARKERS) assert.equal(published.includes(marker), false, `${name}: ${marker}`);
    assert.equal(published.includes("context-usage:"), false, name);
    for (const heading of kept) assert.ok(published.includes(heading), `${name}: ${heading}`);
  }
});

test("context-usage blocks must be balanced", () => {
  const start = "<!-- context-usage:start -->";
  const end = "<!-- context-usage:end -->";
  assert.equal(withoutContextBlocks(`a\n${start}\nb\n${end}\nc`), "a\nc");
  assert.equal(withoutContextBlocks(`a\r\n\r\n${start}\r\nb\r\n${end}\r\n\r\nc`), "a\n\nc");
  assert.equal(withoutContextBlocks("no blocks"), "no blocks");
  assert.equal(withoutContextBlocks(`## Unreleased\n\n${start}\n- x\n${end}\n\n## 1.1.0\n\n- y`), "## 1.1.0\n\n- y");
  assert.equal(withoutContextBlocks("## Unreleased\n\n- kept\n\n## 1.1.0"), "## Unreleased\n\n- kept\n\n## 1.1.0");
  assert.equal(withoutContextBlocks(`## Unreleased  \n\n${start}\n- x\n${end}\n\n## 1.1.0`), "## 1.1.0");
  assert.equal(withoutContextBlocks("## Unreleased\n\n### Fixed\n- y\n\n## 1.1.0"), "## Unreleased\n\n### Fixed\n- y\n\n## 1.1.0");
  assert.equal(withoutContextBlocks(`## Unreleased\n\n${start}\n- x\n${end}\n- keep\n\n## 1.1.0`), "## Unreleased\n\n- keep\n\n## 1.1.0");
  for (const [readme, message] of [
    [`${start}\nb`, /not closed/],
    [`${end}\nb`, /without opening/],
    [`${start}\n${start}\n${end}`, /opened twice/],
  ]) assert.throws(() => withoutContextBlocks(readme), message);
});

async function built(release, contextPreview = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-test-"));
  const outfile = path.join(dir, "extension.js");
  await bundle({ release, contextPreview, outfile });
  const code = fs.readFileSync(outfile, "utf8");
  return { dir, outfile, code };
}

test("the Copilot preview keeps the application-scoped default-off setting and strips unverified sources", async (t) => {
  const preview = await built(true, true);
  t.after(() => fs.rmSync(preview.dir, { recursive: true, force: true }));
  const published = marketplaceManifest(manifest, true);
  const setting = published.contributes.configuration.properties["copilotStatusBar.showContextUsage"];
  assert.equal(setting.default, false);
  assert.equal(setting.scope, "application");
  assert.equal(setting.type, "boolean");
  const previewFiles = {
    ...goodFiles(),
    "extension/package.json": JSON.stringify(published),
    "extension/dist/extension.js": preview.code,
    "extension/readme.md": withoutContextBlocks(fs.readFileSync(path.join(root, "README.md"), "utf8"), true),
  };
  assert.deepEqual(vsixProblems(zip(previewFiles), { version: manifest.version, contextPreview: true }), []);
  assert.match(previewFiles["extension/readme.md"], /With `showContextUsage` turned on/);
  assert.match(preview.code, /session-state/);
  assert.ok(vsixProblems(zip(previewFiles), { version: manifest.version }).some((problem) => problem.includes("contextReader")));
  setting.default = true;
  assert.ok(vsixProblems(zip({
    ...previewFiles, "extension/package.json": JSON.stringify(published),
  }), { version: manifest.version, contextPreview: true }).includes("context setting must be an application-wide opt-in"));
});

test("the two package modes produce separate verified default files from a scratch directory", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-vsix-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(root, "scripts", "package.cjs");
  execFileSync(process.execPath, [script], { cwd });
  const standard = path.join(cwd, `${manifest.name}-${manifest.version}.vsix`);
  const original = fs.readFileSync(standard);
  execFileSync(process.execPath, [script, "--context-preview"], { cwd });
  const preview = path.join(cwd, `${manifest.name}-${manifest.version}-context-preview.vsix`);
  assert.deepEqual(fs.readFileSync(standard), original);
  assert.deepEqual(vsixProblems(fs.readFileSync(preview), { version: manifest.version, contextPreview: true }), []);
  assert.throws(() => execFileSync(process.execPath, [script, "--context-preveiw"], { cwd, stdio: "pipe" }),
    /Usage: npm run package -- \[--context-preview\]/);
});

test("the compiled preview reads only after opt-in and reports exact counts from both Copilot sources", {
  skip: !["darwin", "linux"].includes(process.platform),
}, async (t) => {
  const preview = await built(true, true);
  t.after(() => fs.rmSync(preview.dir, { recursive: true, force: true }));
  const local = fs.realpathSync(preview.dir);
  const workspace = path.join(local, "workspace");
  const storage = path.join(local, "storage");
  const home = path.join(local, "home");
  const chatRoot = path.join(storage, "chatSessions");
  const agentRoot = path.join(home, ".copilot", "session-state", "agent");
  for (const directory of [workspace, chatRoot, agentRoot]) fs.mkdirSync(directory, { recursive: true });
  const time = Date.parse("2026-01-02T03:04:05.000Z");
  fs.writeFileSync(path.join(chatRoot, "chat.jsonl"), JSON.stringify({
    kind: 0, v: { requests: [
      { contextUsage: { currentTokens: 99_998 }, modelState: { value: 1 } },
      { contextUsage: { currentTokens: 1234 }, modelState: { value: 1, completedAt: time } },
      { contextUsage: { currentTokens: 99_999 }, timestamp: time + 2000 },
    ] },
  }) + "\n");
  const agentLog = path.join(agentRoot, "events.jsonl");
  const uri = (fsPath) => ({ fsPath, scheme: "file" });
  t.mock.method(os, "homedir", () => home);
  const files = require("node:fs/promises");
  const realpath = t.mock.method(files, "realpath");
  const item = { text: "", tooltip: "", show() {}, dispose() {} };
  let enabled = false;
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
    commands: { registerCommand: () => disposable },
    authentication: { onDidChangeSessions: () => disposable, getSession: async () => undefined },
    StatusBarAlignment: { Left: 1 },
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  const { activate, deactivate } = require(preview.outfile);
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
  writeAgentLog(time);
  toggle(true);
  await waitFor("Context usage is temporarily unavailable");
  assert.doesNotMatch(item.text, /ctx/);
});

test("the release bundle has no context-usage code, and the development bundle has it", async (t) => {
  const release = await built(true);
  const development = await built(false);
  t.after(() => [release, development].forEach(({ dir }) => fs.rmSync(dir, { recursive: true, force: true })));
  for (const module of CONTEXT_MODULES) {
    assert.equal(release.code.includes(`// src/${module}.ts`), false, `${module} is in the release bundle; see the invariants in ARCHITECTURE.md`);
    assert.ok(development.code.includes(`// src/${module}.ts`), module);
  }
  for (const marker of CONTEXT_MARKERS.filter((marker) => development.code.includes(marker))) {
    assert.equal(release.code.includes(marker), false, marker);
  }
});

test("the release bundle activates, registers its commands, and never reads the context setting", async (t) => {
  const release = await built(true);
  t.after(() => fs.rmSync(release.dir, { recursive: true, force: true }));
  const commands = [];
  const settings = [];
  const disposable = { dispose() {} };
  const vscode = {
    window: {
      createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    },
    workspace: {
      getConfiguration: () => ({ get: (name, fallback) => (settings.push(name), fallback) }),
      onDidChangeConfiguration: () => disposable,
    },
    commands: { registerCommand: (name) => (commands.push(name), disposable) },
    authentication: { onDidChangeSessions: () => disposable, getSession: async () => undefined },
    StatusBarAlignment: { Left: 1 },
    MarkdownString: class {},
    ThemeColor: class {},
  };
  const load = Module._load;
  const stub = t.mock.method(Module, "_load", function (request, ...rest) {
    return request === "vscode" ? vscode : load.call(this, request, ...rest);
  });
  const { activate, deactivate } = require(release.outfile);
  stub.mock.restore();
  t.after(deactivate);

  activate({ subscriptions: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(commands.sort(), manifest.contributes.commands.map(({ command }) => command).sort());
  assert.equal(settings.includes("showContextUsage"), false);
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
  "extension/package.json": JSON.stringify({ version: VERSION, main: "./dist/extension.js" }),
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
    { change: { "extension/dist/extension.js": "// src/contextReader.ts\n" }, expect: /bundle contains contextReader/ },
    { change: { "extension/dist/extension.js": 'const p = "session-state";' }, expect: /contains "session-state"/ },
    { change: { "extension/readme.md": "Turn on showContextUsage" }, expect: /readme.md contains "showContextUsage"/ },
    { change: { "extension/changelog.md": "Turn on showContextUsage" }, expect: /changelog.md contains "showContextUsage"/ },
    { change: { "extension/SUPPORT.md": "see ~/.codex" }, expect: /SUPPORT.md contains ".codex"/ },
    { change: { "extension/readme.md": "<!--context-usage:start-->\nctx 21.4k" }, expect: /readme.md contains "context-usage:"/ },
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
