"use strict";

const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");

function options({ release, contextPreview = false, outfile = path.join(root, "dist", "extension.js") }) {
  return {
    absWorkingDir: root,
    entryPoints: [path.join(root, "src", "extension.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["vscode"],
    // With "sideEffects": false in package.json, esbuild drops whole modules behind the folded check.
    define: {
      CONTEXT_USAGE_BUILD: String(!release || contextPreview),
      CONTEXT_USAGE_COPILOT_ONLY: String(contextPreview),
    },
    // Syntax only: names and layout stay readable, so the published bundle can be audited.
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

module.exports = { bundle, options };
