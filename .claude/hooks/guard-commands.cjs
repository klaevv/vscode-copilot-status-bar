#!/usr/bin/env node
"use strict";

// PreToolUse hook for coding agents: a seatbelt against publishing (including
// pushing a version tag, which starts a release), merging, or rewriting shared
// history by accident. It is not a security boundary:
// variables, aliases, scripts and other tools still reach git and the
// registries. GitHub rulesets and a protected release environment are the
// enforcement (#11). Extend it for spellings an agent uses by accident, not to
// chase deliberate evasion.
//
// The command is tokenised like a shell does it, so quoted text such as a
// commit message is one word, not a command. Each simple command
// is judged by the program it runs. Code that a command runs in turn is judged
// too: `sh -c` strings, `eval`, `$(...)`, backticks (also inside double quotes
// and unquoted heredocs), and heredocs fed to a shell. Comments, functions and
// aliases are not understood.

const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const REASONS = {
  publish: "Releases are published by the release workflow, after the maintainer pushes a version tag and approves the run. Ask the maintainer.",
  merge: "The maintainer merges pull requests. Report that the PR is ready instead.",
  force: "Force pushes and remote deletions rewrite shared history. Push a new commit instead.",
  main: "main changes only through a merged pull request. Push a feature branch and open a PR. If the branch could not be determined, name it: git push -u origin <branch>.",
  settings: "This changes repository settings, releases, secrets, or workflows, which the maintainer owns. Confirm with them first.",
};
const DENIED = new Set(["publish", "merge", "force", "main"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// ---- Tokenising ----------------------------------------------------------

// Splits `command` into pipelines of simple commands (arrays of words).
// Returns code found inside substitutions and heredocs in `nested`.
function parse(command) {
  const pipelines = [[]];
  const nested = [];
  const heredocs = []; // { pipeline, delimiter, strip, literal }
  let words = [];
  let word = null;
  let i = 0;

  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) pipelines[pipelines.length - 1].push(words);
    words = [];
  };
  const endPipeline = () => {
    endCommand();
    if (pipelines[pipelines.length - 1].length > 0) pipelines.push([]);
  };
  const append = (text) => {
    word = (word ?? "") + text;
  };
  // Returns the index just past the `)` that closes a `(` at `open`.
  const closeParen = (open) => {
    let depth = 0;
    for (let j = open; j < command.length; j++) {
      if (command[j] === "(") depth++;
      else if (command[j] === ")" && --depth === 0) return j + 1;
    }
    return command.length;
  };
  const substitution = () => {
    if (command.startsWith("$(", i)) {
      const end = closeParen(i + 1);
      nested.push(command.slice(i + 2, end - 1));
      append(command.slice(i, end));
      i = end;
      return true;
    }
    if (command[i] === "`") {
      const end = command.indexOf("`", i + 1);
      const stop = end < 0 ? command.length : end;
      nested.push(command.slice(i + 1, stop));
      append(command.slice(i, stop + 1));
      i = stop + 1;
      return true;
    }
    return false;
  };
  const readHeredocBodies = () => {
    while (heredocs.length > 0) {
      const { pipeline, delimiter, strip, literal } = heredocs.shift();
      const lines = [];
      while (i < command.length) {
        const end = command.indexOf("\n", i);
        const stop = end < 0 ? command.length : end;
        const line = command.slice(i, stop);
        i = stop + 1;
        if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
        lines.push(line);
      }
      // An unquoted delimiter lets the shell expand substitutions in the body.
      if (!literal) nested.push(...substitutionsIn(lines.join("\n")));
      pipeline.body = (pipeline.body ?? []).concat(lines);
    }
  };

  while (i < command.length) {
    const c = command[i];
    if (c === "\\") {
      if (command[i + 1] !== "\n") append(command[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      append(command.slice(i + 1, stop));
      i = stop + 1;
    } else if (c === '"') {
      append("");
      for (i++; i < command.length && command[i] !== '"';) {
        if (command[i] === "\\" && i + 1 < command.length) {
          append(command[i + 1]);
          i += 2;
        } else if (!substitution()) {
          append(command[i++]);
        }
      }
      i++;
    } else if (substitution()) {
      // handled
    } else if (command.startsWith("<<<", i)) {
      endWord();
      i += 3;
    } else if (command.startsWith("<<", i)) {
      endWord();
      const match = /^<<(-?)\s*(["']?)([^\s"'<>;&|()]+)\2/.exec(command.slice(i));
      if (match) {
        heredocs.push({ pipeline: pipelines[pipelines.length - 1], delimiter: match[3], strip: match[1] === "-", literal: match[2] !== "" });
        i += match[0].length;
      } else {
        i += 2;
      }
    } else if (c === ">" || c === "<") {
      // A redirection: drop a leading fd number and the target word.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      const match = /^[<>]+&?-?\s*/.exec(command.slice(i));
      i += match[0].length;
      const target = /^[^\s;&|()<>]*/.exec(command.slice(i));
      i += target[0].length;
    } else if (c === "\n") {
      endPipeline();
      i++;
      readHeredocBodies();
    } else if (c === "|" && command[i + 1] !== "|") {
      endCommand();
      i += command[i + 1] === "&" ? 2 : 1;
    } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      endPipeline();
      i += command.startsWith("&&", i) || command.startsWith("||", i) ? 2 : 1;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else {
      append(c);
      i++;
    }
  }
  endPipeline();
  for (const pipeline of pipelines) {
    if (pipeline.body && pipeline.some((words) => SHELLS.has(program(resolve(words))))) {
      nested.push(pipeline.body.join("\n"));
    }
  }
  return { pipelines: pipelines.filter((pipeline) => pipeline.length > 0), nested };
}

// Code in `$(...)` and backticks within text the shell expands.
function substitutionsIn(text) {
  const found = [];
  for (const match of text.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)) found.push(match[1] ?? match[2]);
  return found;
}

// ---- Finding the program -------------------------------------------------

const program = (words) => {
  const name = path.posix.basename(words[0] ?? "");
  return name.replace(/^(@vscode\/)?(vsce|ovsx)@.*$/, "$2");
};

// Options that take a separate value, per program.
const VALUE_OPTIONS = {
  env: ["-u", "-C", "-S"],
  nice: ["-n"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  stdbuf: ["-i", "-o", "-e"],
  sudo: ["-u", "-g", "-C", "-D", "-h", "-p"],
  xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s"],
  npx: ["-p", "--package", "-c", "--call"],
  git: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"],
  npm: ["-w", "--workspace", "--prefix", "-C"],
  pnpm: ["-C", "--dir", "--filter", "-F", "-w", "--workspace"],
  yarn: ["--cwd", "--filter"],
  gh: ["-R", "--repo", "--hostname"],
  push: ["-o", "--push-option", "--repo", "--receive-pack", "--exec"],
  api: ["-X", "--method", "-H", "--header", "-f", "-F", "--field", "--raw-field", "--input", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache"],
};

// Skips options (and their values) from `start`; returns the first other index.
function skipOptions(words, start, owner) {
  const values = new Set(VALUE_OPTIONS[owner] ?? []);
  let i = start;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "-") {
    if (words[i] === "--") return i + 1;
    i += values.has(words[i]) ? 2 : 1;
  }
  return i;
}

// Shell keywords that can precede a command in the same simple command.
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "{", "!"]);
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "nohup", "time", "nice", "sudo", "timeout", "stdbuf", "xargs"]);
const RUNNERS = { npx: 0, pnpx: 0, bunx: 0, npm: ["exec", "x"], pnpm: ["dlx", "exec"], yarn: ["dlx", "exec"] };

// Strips assignments, wrappers and package runners, so the result starts with
// the program that actually runs.
function resolve(words) {
  let rest = words;
  for (;;) {
    while (rest.length > 0 && (KEYWORDS.has(rest[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]))) rest = rest.slice(1);
    const name = program(rest);
    if (WRAPPERS.has(name)) {
      let i = skipOptions(rest, 1, name);
      if (name === "timeout") i++; // the duration
      rest = rest.slice(i);
    } else if (name in RUNNERS) {
      const verbs = RUNNERS[name];
      if (verbs === 0) {
        rest = rest.slice(skipOptions(rest, 1, "npx"));
      } else {
        const i = skipOptions(rest, 1, name);
        if (!verbs.includes(rest[i])) return rest;
        rest = rest.slice(skipOptions(rest, i + 1, "npx"));
      }
    } else {
      return rest;
    }
  }
}

// ---- Rules ---------------------------------------------------------------

function publish(name, words) {
  if (name === "vsce" || name === "ovsx") {
    return words[skipOptions(words, 1)] === "publish" ? "publish" : undefined;
  }
  if (!["npm", "pnpm", "yarn", "bun"].includes(name)) return undefined;
  const i = skipOptions(words, 1, name);
  const verb = words[i];
  if (verb === "publish" || verb === "pub" || verb?.startsWith("publish:")) return "publish";
  if ((verb === "run" || verb === "run-script") && words[skipOptions(words, i + 1, name)]?.startsWith("publish")) {
    return "publish";
  }
  return undefined;
}

const MAIN_BRANCHES = new Set(["main", "master"]);
const PUSH_REWRITES = new Set(["--force", "--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--all", "--prune"]);
// Pushing a version tag starts the release workflow. Any refspec under
// refs/tags/ counts, globs included; a bare name counts when it looks like a
// version, as the workflow's v*.*.* trigger does, so v2-parser stays a branch.
const PUSH_TAGS = new Set(["--tags", "--follow-tags"]);
const pushesTag = (spec) => spec.includes("refs/tags/") || /^v\d+\.\d+\.\d+/.test(spec.split(":").pop());

function gitPush(words, at, branch) {
  const positional = [];
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i];
    if (VALUE_OPTIONS.push.includes(word)) {
      i++;
    } else if (word.startsWith("--")) {
      if (PUSH_REWRITES.has(word.split("=")[0])) return "force";
      if (PUSH_TAGS.has(word)) return "publish";
    } else if (word.startsWith("-")) {
      if (/[fd]/.test(word.slice(1))) return "force";
    } else {
      positional.push(word);
    }
  }
  const refspecs = positional.slice(1);
  if (refspecs.some((spec) => spec.startsWith("+") || spec.startsWith(":"))) return "force";
  if (refspecs.includes("tag") || refspecs.some(pushesTag)) return "publish";
  const current = branch ?? "main"; // unknown: assume the worst
  const targets = refspecs.length > 0 ? refspecs.map((spec) => spec.split(":").pop()) : [current];
  const lands = (target) => MAIN_BRANCHES.has((target === "HEAD" ? current : target).replace(/^refs\/heads\//, ""));
  return targets.some(lands) ? "main" : undefined;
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
  const at = skipOptions(words, 1, "gh");
  const group = words[at];
  const action = words[skipOptions(words, at + 1, "gh")];
  if (group === "pr" && action === "merge") return "merge";
  if (GH_SETTINGS[group]?.includes(action)) return "settings";
  if (group !== "api") return undefined;

  let method;
  let hasBody = false;
  let endpoint;
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i];
    const [option, inline] = word.split(/=(.*)/s);
    if (option === "-X" || option === "--method") method = (inline ?? words[++i])?.toUpperCase();
    else if (/^-X./.test(word)) method = word.slice(2).toUpperCase();
    else if (["-f", "-F", "--field", "--raw-field", "--input"].includes(option)) {
      hasBody = true;
      if (inline === undefined) i++;
    } else if (VALUE_OPTIONS.api.includes(option)) {
      if (inline === undefined) i++;
    } else if (!word.startsWith("-") && endpoint === undefined) endpoint = word;
  }
  const verb = method ?? (hasBody ? "POST" : "GET");
  if (verb === "GET") return undefined;
  return /\/pulls\/\d+\/merge$/.test(endpoint ?? "") ? "merge" : "settings";
}

// ---- Classifying ---------------------------------------------------------

// Returns how the hook should answer a shell command: allow, ask, or deny.
// `context.branchOf(dir)` names the branch checked out in `dir`, if known.
function classify(command, context, depth = 0) {
  const state = { cwd: context.cwd, branches: new Map() };
  const branchAt = (dir) => (state.branches.has(dir) ? state.branches.get(dir) : context.branchOf(dir));
  const { pipelines, nested } = parse(command);
  const results = [];

  for (const pipeline of pipelines) {
    for (const raw of pipeline) {
      const words = resolve(raw);
      const name = program(words);
      if (name === "cd") {
        const target = (words[1] ?? "~").replace(/^~(?=\/|$)/, os.homedir());
        state.cwd = /\$/.test(target) ? undefined : path.resolve(state.cwd ?? "/", target);
        continue;
      }
      if (SHELLS.has(name)) {
        const flag = words.findIndex((word, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(word));
        if (flag > 0 && words[flag + 1] !== undefined) nested.push(words[flag + 1]);
        continue;
      }
      if (name === "eval") {
        nested.push(words.slice(1).join(" "));
        continue;
      }
      if (name === "gh") {
        results.push(gh(words));
        continue;
      }
      if (name === "git") {
        let dir = state.cwd;
        let i = 1;
        while (i < words.length && words[i].startsWith("-")) {
          if (words[i] === "-C") dir = dir === undefined ? undefined : path.resolve(dir, words[i + 1] ?? ".");
          i += VALUE_OPTIONS.git.includes(words[i]) ? 2 : 1;
        }
        const sub = words[i];
        if (sub === "checkout" || sub === "switch") {
          const create = words.findIndex((word) => ["-b", "-B", "-c", "-C"].includes(word));
          const target = create > 0 ? words[create + 1] : words.slice(i + 1).find((word) => !word.startsWith("-"));
          if (!words.includes("--") && target) state.branches.set(dir, target);
        } else if (sub === "push") {
          results.push(gitPush(words, i, dir === undefined ? undefined : branchAt(dir)));
        }
        continue;
      }
      results.push(publish(name, words));
    }
  }
  if (depth < 4) {
    for (const code of nested) results.push(classify(code, { ...context, cwd: state.cwd }, depth + 1));
  }

  let ask;
  for (const result of results) {
    if (!result) continue;
    const rule = typeof result === "string" ? result : undefined;
    if (rule && DENIED.has(rule)) return { decision: "deny", reason: REASONS[rule] };
    if (result.decision === "deny") return result;
    if (rule === "settings") ask = { decision: "ask", reason: REASONS.settings };
    if (result.decision === "ask") ask = result;
  }
  return ask ?? { decision: "allow" };
}

// ---- Hook entry point ----------------------------------------------------

function branchOf(dir) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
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
    const result = classify(command, { cwd: event.cwd ?? process.cwd(), branchOf });
    if (result.decision !== "allow") answer(result.decision, result.reason);
  });
}

if (require.main === module) main();

module.exports = { classify };
