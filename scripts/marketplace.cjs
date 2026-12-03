"use strict";

// Pure helpers for the Marketplace package: what goes in, and the check that
// the built .vsix holds exactly that. scripts/package.cjs does the I/O.

const zlib = require("node:zlib");

const CONTEXT_SETTING = "copilotStatusBar.showContextUsage";

// The source modules of context usage. The release bundle must contain none
// of them; test/marketplace.test.cjs checks this list against src/.
const CONTEXT_MODULES = ["contextParser", "contextReader", "contextSelection", "contextSources", "logFiles", "sessionLog"];

// Text that appears only in context-usage code and docs, checked in every text
// file of the package, in case code is inlined under another module's name.
// "context-usage:" catches a block marker the stripper did not recognise.
const CONTEXT_MARKERS = [
  CONTEXT_SETTING, "showContextUsage", "session-state", ".claude", ".codex", "/proc/self/fd", "O_NOFOLLOW", "context-usage:",
];

// Every file in the package, as vsce names them: it lowercases the readme and
// changelog and adds .txt to LICENSE. scripts/package.cjs stages the sources.
// Anything else fails the check.
const PACKAGE_FILES = [
  "[Content_Types].xml",
  "extension.vsixmanifest",
  "extension/LICENSE.txt",
  "extension/SUPPORT.md",
  "extension/changelog.md",
  "extension/dist/extension.js",
  "extension/media/icon.png",
  "extension/package.json",
  "extension/readme.md",
];

// Tripwires, not targets (ARCHITECTURE.md, Speed). Baseline when bundling began:
// the package was 1.09 MB unbundled, almost all of it a 1 MB icon, loading 13
// files; the first bundled package was 49 KB (16 KB bundle, 37 KB icon), and
// loading and activating it under a stubbed vscode took about 0.7 ms against
// 5.1 ms unbundled (median of 15 runs on a developer Mac, measured once).
// The ceilings sit at about twice those sizes; raise one only with a reason in
// the pull request.
const LIMITS = {
  "extension/media/icon.png": 50 * 1024,
  "extension/dist/extension.js": 32 * 1024,
};
const VSIX_LIMIT = 100 * 1024;

const README_START = "<!-- context-usage:start -->";
const README_END = "<!-- context-usage:end -->";

// The manifest published to the Marketplace: no context-usage setting, and
// nothing that only matters for development.
function marketplaceManifest(manifest) {
  const copy = structuredClone(manifest);
  delete copy.scripts;
  delete copy.devDependencies;
  delete copy.sideEffects;
  // engines.node is the Node.js that builds the package. The extension runs on
  // VS Code's own Node.js, so publishing it would misstate a requirement.
  delete copy.engines?.node;
  copy.main = "./dist/extension.js";
  const properties = copy.contributes?.configuration?.properties;
  if (!properties || !Object.hasOwn(properties, CONTEXT_SETTING)) {
    throw new Error(`package.json has no ${CONTEXT_SETTING} setting to remove`);
  }
  delete properties[CONTEXT_SETTING];
  return copy;
}

// Markdown without the blocks between context-usage markers. The README and
// the changelog mark what describes context usage.
function withoutContextBlocks(text) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let inside = false;
  for (const line of lines) {
    const marker = line.trim();
    if (marker === README_START) {
      if (inside) throw new Error("context-usage block opened twice");
      inside = true;
    } else if (marker === README_END) {
      if (!inside) throw new Error("context-usage block closed without opening");
      inside = false;
    } else if (!inside) {
      kept.push(line);
    }
  }
  if (inside) throw new Error("context-usage block is not closed");
  // A changelog's Unreleased section left empty by the strip is dropped too.
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^## Unreleased[ \t]*\n\n(?=## )/m, "");
}

// Reads a zip archive's entries: name to contents. Stored and deflated
// entries only, which is what vsce writes.
function readZip(buffer) {
  const END = 0x06054b50;
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== END) end--;
  if (end < 0) throw new Error("not a zip archive");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`corrupt zip entry ${name}`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + compressedSize);
    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, zlib.inflateRawSync(data));
    else throw new Error(`unsupported compression in ${name}`);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// Every way the package differs from what may be published; empty when it is fine.
function vsixProblems(vsix, { version }) {
  const problems = [];
  const entries = readZip(vsix);
  const names = [...entries.keys()].sort();
  for (const name of names) if (!PACKAGE_FILES.includes(name)) problems.push(`unexpected file ${name}`);
  for (const name of PACKAGE_FILES) if (!entries.has(name)) problems.push(`missing file ${name}`);

  for (const [name, limit] of Object.entries(LIMITS)) {
    const size = entries.get(name)?.length ?? 0;
    if (size > limit) problems.push(`${name} is ${size} bytes, over ${limit}`);
  }
  if (vsix.length > VSIX_LIMIT) problems.push(`package is ${vsix.length} bytes, over ${VSIX_LIMIT}`);

  const text = (name) => entries.get(name)?.toString("utf8") ?? "";
  const bundle = text("extension/dist/extension.js");
  for (const module of CONTEXT_MODULES) {
    if (bundle.includes(`// src/${module}.ts`)) problems.push(`bundle contains ${module}`);
  }
  for (const name of names.filter((entry) => !entry.endsWith(".png"))) {
    for (const marker of CONTEXT_MARKERS) {
      if (text(name).includes(marker)) problems.push(`${name} contains "${marker}"`);
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(text("extension/package.json"));
  } catch {
    problems.push("extension/package.json is not JSON");
  }
  if (manifest) {
    if (manifest.version !== version) problems.push(`version is ${manifest.version}, expected ${version}`);
    if (manifest.main !== "./dist/extension.js") problems.push(`main is ${manifest.main}`);
    if (manifest.scripts) problems.push("manifest has scripts");
    if (manifest.engines?.node) problems.push("manifest has engines.node");
  }
  return problems;
}

module.exports = {
  CONTEXT_MARKERS,
  CONTEXT_MODULES,
  PACKAGE_FILES,
  marketplaceManifest,
  withoutContextBlocks,
  readZip,
  vsixProblems,
};
