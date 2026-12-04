"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_EDITOR_CLI = "code";
const USAGE = "Usage: npm run install:local -- [--cli <editor command>] [--context-preview]";

function editorCli(argv, env) {
  let cli;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--context-preview") continue;
    if (cli !== undefined || (arg !== "--cli" && !arg.startsWith("--cli="))) throw new Error(USAGE);
    cli = arg === "--cli" ? argv[++index] : arg.slice("--cli=".length);
    if (!cli || cli.startsWith("-")) throw new Error(USAGE);
  }
  const value = cli ?? env.EDITOR_CLI ?? DEFAULT_EDITOR_CLI;
  if (!value || value.startsWith("-")) throw new Error(USAGE);
  return value;
}

function installArgs(vsix) {
  return ["--install-extension", vsix, "--force"];
}

function main() {
  const args = process.argv.slice(2);
  const cli = editorCli(args, process.env);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-status-bar-install-"));
  const vsix = path.join(stage, "local.vsix");
  try {
    const preview = args.includes("--context-preview") ? ["--context-preview"] : [];
    execFileSync(process.execPath, [path.join(__dirname, "package.cjs"), "--out", vsix, ...preview], { stdio: "inherit" });
    execFileSync(cli, installArgs(vsix), { stdio: "inherit", shell: process.platform === "win32" });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  console.log("Installed. Run 'Developer: Reload Window' in the editor so it loads this build.");
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

module.exports = { editorCli, installArgs };
