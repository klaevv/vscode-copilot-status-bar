"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bundle } = require("./build.cjs");
const { marketplaceManifest, vsixProblems } = require("./marketplace.cjs");

const root = path.join(__dirname, "..");
const COPIED = ["LICENSE", "SUPPORT.md", "media/icon.png", "README.md", "CHANGELOG.md"];
const LEAVE_OUT_NODE_MODULES = "--no-dependencies";

function packageOutput(args, manifest) {
  let output;
  const usage = "Usage: npm run package -- [--out file.vsix]";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (output || (arg !== "--out" && !arg.startsWith("--out="))) throw new Error(usage);
    output = arg === "--out" ? args[++index] : arg.slice("--out=".length);
    if (!output || output.startsWith("-")) throw new Error(usage);
  }
  return path.resolve(output ?? `${manifest.name}-${manifest.version}.vsix`);
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const out = packageOutput(process.argv.slice(2), manifest);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-status-bar-"));
  try {
    await bundle({ release: true, outfile: path.join(stage, "dist", "extension.js") });
    fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(marketplaceManifest(manifest), null, 2)}\n`);
    for (const file of COPIED) {
      fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(stage, file));
    }
    const vsce = path.join(path.dirname(require.resolve("@vscode/vsce/package.json")), "vsce");
    execFileSync(process.execPath, [vsce, "package", LEAVE_OUT_NODE_MODULES, "--out", out], { cwd: stage, stdio: "inherit" });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const vsix = fs.readFileSync(out);
  const problems = vsixProblems(vsix, { version: manifest.version });
  if (problems.length > 0) {
    fs.rmSync(out, { force: true });
    throw new Error(`The package failed its check and was deleted:\n- ${problems.join("\n- ")}`);
  }
  console.log(`Checked ${path.relative(process.cwd(), out)}: ${vsix.length} bytes.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
