"use strict";

// Builds the Marketplace package and checks it.
//   npm run package -- [--out file.vsix]
// The package is assembled in a temporary folder from a release bundle, a
// manifest without the context-usage setting, and a README and changelog
// without their context-usage blocks, so vsce sees only what may be published.
// Files added here must also be listed in PACKAGE_FILES in marketplace.cjs.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bundle } = require("./build.cjs");
const { marketplaceManifest, vsixProblems, withoutContextBlocks } = require("./marketplace.cjs");

const root = path.join(__dirname, "..");
const STRIPPED = ["README.md", "CHANGELOG.md"];
const COPIED = ["LICENSE", "SUPPORT.md", "media/icon.png"];

function outPath(manifest) {
  const joined = process.argv.find((arg) => arg.startsWith("--out="));
  const index = process.argv.indexOf("--out");
  if (!joined && index < 0) return path.resolve(`${manifest.name}-${manifest.version}.vsix`);
  const value = joined ? joined.slice("--out=".length) : process.argv[index + 1];
  if (!value || value.startsWith("-")) throw new Error("Usage: npm run package -- [--out file.vsix]");
  return path.resolve(value);
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const out = outPath(manifest);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-status-bar-"));
  try {
    await bundle({ release: true, outfile: path.join(stage, "dist", "extension.js") });
    fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(marketplaceManifest(manifest), null, 2)}\n`);
    for (const file of STRIPPED) {
      fs.writeFileSync(path.join(stage, file), withoutContextBlocks(fs.readFileSync(path.join(root, file), "utf8")));
    }
    for (const file of COPIED) {
      fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(stage, file));
    }
    // The package has no runtime dependencies, so vsce need not list them.
    const vsce = path.join(path.dirname(require.resolve("@vscode/vsce/package.json")), "vsce");
    execFileSync(process.execPath, [vsce, "package", "--no-dependencies", "--out", out], { cwd: stage, stdio: "inherit" });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const vsix = fs.readFileSync(out);
  const problems = vsixProblems(vsix, { version: manifest.version });
  if (problems.length > 0) {
    fs.rmSync(out, { force: true });
    throw new Error(`The package failed its check and was deleted:\n- ${problems.join("\n- ")}`);
  }
  console.log(`Checked ${path.relative(process.cwd(), out)}: ${vsix.length} bytes, no context usage.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
