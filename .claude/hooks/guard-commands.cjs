#!/usr/bin/env node
"use strict";

// PreToolUse hook for coding agents: a seatbelt against publishing, merging,
// or rewriting shared history by accident. It is not a security boundary.
// Aliases, scripts, and other tools still reach git and the registries. The
// GitHub rulesets and the protected release environment are the enforcement.

const { execFileSync } = require("node:child_process");

const MAIN_BRANCHES = new Set(["main", "master"]);

const REASONS = {
  publish: "Releases are published by the release workflow after the maintainer approves them. Ask the maintainer.",
  merge: "The maintainer merges pull requests. Report that the PR is ready instead.",
  force: "Force pushes and remote deletions rewrite shared history. Push a new commit instead.",
  main: "main changes only through a merged pull request. Push a feature branch and open a PR.",
  settings: "This changes repository settings, releases, secrets, or workflows, which the maintainer owns. Confirm with them first.",
};

const SHELLS = /(^|[\s/|])(sh|bash|zsh|dash|eval|source|xargs)(\s|$)/;

// Drops heredoc bodies, which are text written to a file or a program's
// input. A heredoc fed to a shell is kept, since its lines are commands.
function withoutHeredocs(command) {
  const kept = [];
  let delimiter;
  for (const line of command.split("\n")) {
    if (delimiter !== undefined) {
      if (line.replace(/^\t+/, "") === delimiter) delimiter = undefined;
      continue;
    }
    kept.push(line);
    const opener = /(?<!<)<<(?!<)-?\s*(["']?)([\w.-]+)\1/.exec(line);
    if (opener && !SHELLS.test(line)) delimiter = opener[2];
  }
  return kept.join("\n");
}

// Splits a shell command into simple commands. Quotes are dropped, so
// `sh -c 'git push -f'` is inspected as the words it runs.
function simpleCommands(command) {
  return withoutHeredocs(command)
    .replace(/["'\\]/g, " ")
    .split(/&&|\|\||[;|&\n()`]|\$\(/)
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0);
}

function programIndex(words, names) {
  return words.findIndex((word) => names.some((name) => word === name || word.endsWith(`/${name}`)));
}

// Git options that take a separate value before the subcommand.
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
// `git push` options that take a separate value.
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const PUSH_REWRITES = new Set(["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--all", "--prune"]);

function gitPush(words, currentBranch) {
  const git = programIndex(words, ["git"]);
  if (git < 0) return undefined;
  let i = git + 1;
  while (i < words.length && words[i].startsWith("-")) i += GIT_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
  if (words[i] !== "push") return undefined;

  const positional = [];
  for (i += 1; i < words.length; i++) {
    const word = words[i];
    if (PUSH_VALUE_OPTIONS.has(word)) {
      i++;
    } else if (word.startsWith("--")) {
      if (PUSH_REWRITES.has(word.split("=")[0])) return "force";
    } else if (word.startsWith("-")) {
      if (/[fd]/.test(word.slice(1))) return "force";
    } else {
      positional.push(word);
    }
  }

  const refspecs = positional.slice(1);
  if (refspecs.some((spec) => spec.startsWith("+") || spec.startsWith(":"))) return "force";
  const targets = refspecs.length > 0
    ? refspecs.map((spec) => spec.split(":").pop())
    : [currentBranch ?? "main"];
  const resolved = targets.map((target) => {
    const name = target === "HEAD" ? currentBranch ?? "main" : target;
    return name.replace(/^refs\/heads\//, "");
  });
  return resolved.some((name) => MAIN_BRANCHES.has(name)) ? "main" : undefined;
}

function publish(words) {
  const tool = programIndex(words, ["vsce", "ovsx", "@vscode/vsce"]);
  const versioned = words.findIndex((word) => /(^|\/)(vsce|ovsx)@/.test(word));
  const start = tool >= 0 ? tool : versioned;
  if (start >= 0 && words.slice(start + 1).includes("publish")) return "publish";

  const runner = programIndex(words, ["npm", "pnpm", "yarn"]);
  if (runner < 0) return undefined;
  const rest = words.slice(runner + 1).filter((word) => !word.startsWith("-"));
  if (rest[0] === "publish") return "publish";
  if ((rest[0] === "run" || rest[0] === "run-script") && rest[1]?.startsWith("publish")) return "publish";
  if (rest[0]?.startsWith("publish:")) return "publish"; // yarn publish:marketplace
  return undefined;
}

const GH_SETTINGS = {
  release: ["create", "edit", "delete", "upload", "delete-asset"],
  repo: ["edit", "delete", "archive", "rename", "unarchive"],
  secret: ["set", "delete", "remove"],
  variable: ["set", "delete", "remove"],
  workflow: ["run", "enable", "disable"],
  ruleset: ["create", "edit", "delete"],
};

function gh(words) {
  const at = programIndex(words, ["gh"]);
  if (at < 0) return undefined;
  const args = words.slice(at + 1);
  const [group, action] = args.filter((word) => !word.startsWith("-"));
  if (group === "pr" && action === "merge") return "merge";
  if (GH_SETTINGS[group]?.includes(action)) return "settings";
  if (group === "api") {
    const method = args.findIndex((word) => word === "-X" || word === "--method");
    const explicit = method >= 0 ? args[method + 1]?.toUpperCase() : args.find((word) => /^(-X|--method=)/.test(word))?.replace(/^(-X|--method=)/, "").toUpperCase();
    const hasBody = args.some((word) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(word));
    const verb = explicit || (hasBody ? "POST" : "GET");
    if (verb !== "GET") return "settings";
  }
  return undefined;
}

const DENIED = new Set(["publish", "merge", "force", "main"]);

// Returns how the hook should answer a shell command: allow, ask, or deny.
function classify(command, currentBranch) {
  let ask;
  for (const words of simpleCommands(command)) {
    const rule = publish(words) ?? gitPush(words, currentBranch) ?? gh(words);
    if (!rule) continue;
    if (DENIED.has(rule)) return { decision: "deny", reason: REASONS[rule] };
    ask = { decision: "ask", reason: REASONS[rule] };
  }
  return ask ?? { decision: "allow" };
}

function currentBranchOf(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
}

function answer(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
  }));
}

function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    let event;
    try {
      event = JSON.parse(input);
    } catch {
      answer("deny", "The command guard could not read the hook input.");
      return;
    }
    const command = event?.tool_input?.command;
    if (event?.tool_name !== "Bash" || typeof command !== "string") return;
    const result = classify(command, currentBranchOf(event.cwd));
    if (result.decision !== "allow") answer(result.decision, result.reason);
  });
}

if (require.main === module) main();

module.exports = { classify };
