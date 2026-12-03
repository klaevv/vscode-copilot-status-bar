"use strict";

// Bundles the extension into one file with esbuild.
//   node scripts/build.cjs            development: context usage built in, with a sourcemap
//   node scripts/build.cjs --release  Marketplace: no context usage, no sourcemap
//   node scripts/build.cjs --watch    development, rebuilt on every change
// A release build defines CONTEXT_USAGE_BUILD as false. esbuild then folds
// the checks in src/extension.ts to constants and drops the context-usage
// modules; "sideEffects": false in package.json lets it drop whole modules.

const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");

function options({ release, outfile = path.join(root, "dist", "extension.js") }) {
  return {
    entryPoints: [path.join(root, "src", "extension.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    // The Node.js in the oldest supported VS Code (engines.vscode ^1.85).
    // tsconfig.json's target and lib follow it (test/runtimeFloor.test.cjs).
    target: "node18",
    external: ["vscode"],
    define: { CONTEXT_USAGE_BUILD: String(!release) },
    // Folds constants so the code behind CONTEXT_USAGE_BUILD is removed.
    // Names and layout stay readable, so the published bundle can be audited.
    minifySyntax: true,
    sourcemap: release ? false : "linked",
    logLevel: "warning",
  };
}

async function bundle(settings) {
  await esbuild.build(options(settings));
}

async function watch() {
  const context = await esbuild.context(options({ release: false }));
  await context.watch();
  console.log("Watching src/ and rebuilding dist/extension.js. Press Ctrl+C to stop.");
}

if (require.main === module) {
  const run = process.argv.includes("--watch") ? watch() : bundle({ release: process.argv.includes("--release") });
  run.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { bundle };
