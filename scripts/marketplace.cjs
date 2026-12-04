"use strict";

const zlib = require("node:zlib");

const CONTEXT_SETTING = "copilotStatusBar.showContextUsage";

// As vsce names them: the readme and changelog lowercased, LICENSE with .txt.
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

const LIMITS = {
  "extension/media/icon.png": 50 * 1024,
  "extension/dist/extension.js": 64 * 1024,
};
const VSIX_LIMIT = 100 * 1024;

function marketplaceManifest(manifest) {
  const copy = structuredClone(manifest);
  delete copy.scripts;
  delete copy.devDependencies;
  delete copy.sideEffects;
  // The Node.js that builds the package; the extension runs on VS Code's own.
  delete copy.engines?.node;
  copy.main = "./dist/extension.js";
  return copy;
}

// Stored and deflated entries only, which is what vsce writes.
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
    if (manifest.dependencies) problems.push("manifest has dependencies");
    const setting = manifest.contributes?.configuration?.properties?.[CONTEXT_SETTING];
    if (setting?.type !== "boolean" || setting.default !== false || setting.scope !== "application") {
      problems.push("context setting must be an application-wide opt-in");
    }
  }
  return problems;
}

module.exports = {
  PACKAGE_FILES,
  marketplaceManifest,
  readZip,
  vsixProblems,
};
