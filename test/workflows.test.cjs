const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Enforces the "CI runs with least privilege" invariant in ARCHITECTURE.md, so a workflow edit
// that loosens them fails the check instead of waiting for review. The checks
// read YAML as lines: they catch accidents, not deliberate evasion such as a
// command hidden after a " #" inside a string.

const github = path.join(__dirname, "..", ".github");

function yamlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

// Drops comments and joins continued shell lines. A Windows checkout has
// CRLF line endings.
function code(text) {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, ""))
    .join("\n")
    .replace(/\\\n\s*/g, " ");
}

const read = (file) => code(fs.readFileSync(file, "utf8"));
const workflows = yamlFiles(path.join(github, "workflows")).map((file) => [path.basename(file), read(file)]);
const actionFiles = [...workflows, ...yamlFiles(path.join(github, "actions")).map((file) => [file, read(file)])];

// The scopes each job may write with, by workflow, on trusted triggers only.
// Extending this is a boundary change; give the reason beside the entry.
// codeql, scorecard: security-events uploads scan results. scorecard: id-token
// signs and publishes its results to OpenSSF. triage-reminder: issues opens the
// weekly reminder. release: id-token and attestations attest the package and
// publish with OIDC; contents creates the GitHub release.
const WRITABLE = {
  "codeql.yml": { analyze: ["security-events"] },
  "release.yml": { attest: ["id-token", "attestations"], publish: ["id-token"], "github-release": ["contents"] },
  "scorecard.yml": { analysis: ["security-events", "id-token"] },
  "triage-reminder.yml": { remind: ["issues"] },
};

// Each rule returns its problems in one file's code, so the rules themselves
// can be tested on samples below.
function unpinnedActions(source) {
  return [...source.matchAll(/["']?\buses["']?\s*:\s*["']?([^\s"'},]+)/g)]
    .map(([, ref]) => ref)
    .filter((ref) => !ref.startsWith("./") && !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(ref));
}

function permissionBlocks(source) {
  const lines = source.split("\n");
  const blocks = [];
  lines.forEach((line, index) => {
    const match = /^(\s*)["']?permissions["']?\s*:\s*(.*?)\s*$/.exec(line);
    if (!match) return;
    const scopes = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === "") continue;
      const scope = /^(\s+)["']?([\w-]+)["']?\s*:\s*["']?([\w-]+)["']?\s*$/.exec(next);
      if (!scope || scope[1].length <= match[1].length) break;
      scopes.push([scope[2], scope[3]]);
    }
    // The job is the nearest key above with less indentation.
    const owner = lines.slice(0, index).reverse()
      .map((above) => /^(\s*)["']?([\w-]+)["']?\s*:/.exec(above))
      .find((key) => key && key[1].length < match[1].length);
    blocks.push({ topLevel: match[1] === "", job: owner?.[2], value: match[2], scopes });
  });
  return blocks;
}

function permissionProblems(source, writable) {
  const blocks = permissionBlocks(source);
  const problems = [];
  if (!blocks.some((block) => block.topLevel)) problems.push("no top-level permissions");
  for (const { topLevel, job, value, scopes } of blocks) {
    const jobWrites = job !== undefined && Object.hasOwn(writable, job) ? writable[job] : [];
    if (value && value !== "read-all") problems.push(`permissions: ${value}`);
    for (const [scope, access] of scopes) {
      const allowed = access === "read" || access === "none" || (!topLevel && access === "write" && jobWrites.includes(scope));
      if (!allowed) problems.push(`${topLevel ? "" : "job "}${scope}: ${access}`);
    }
  }
  return problems;
}

// Events anyone can cause whose runs still get the repository's own token,
// unlike pull_request from a fork.
const UNTRUSTED_TRIGGERS = new Set([
  "pull_request_target", "workflow_run", "issues", "issue_comment",
  "discussion", "discussion_comment", "fork", "watch", "gollum",
]);

// Every word in the `on:` section, up to the next top-level key. Taking words
// instead of parsing YAML errs towards rejecting: any layout of the section
// is read, and a branch named like a trigger is flagged too.
function triggerWords(source) {
  const lines = source.split("\n");
  const key = (name) => new RegExp(`^["']?${name}["']?\\s*:`);
  const start = lines.findIndex((line) => key("on").test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && key("[\\w-]+").test(line));
  const section = lines.slice(start, end < 0 ? undefined : end).join("\n").replace(key("on"), "");
  return section.match(/[\w-]+/g) ?? [];
}

// A workflow that can write must not run on input outsiders control.
function untrustedWriteTriggers(source) {
  const writes = permissionBlocks(source)
    .some(({ value, scopes }) => value === "write-all" || scopes.some(([, access]) => access === "write"));
  return writes ? triggerWords(source).filter((name) => UNTRUSTED_TRIGGERS.has(name)) : [];
}

function installsWithScripts(source) {
  return [...source.matchAll(/\bnpm\s+(ci|clean-install|install|i|add|update)\b[^\n;&|]*/g)]
    .map(([command]) => command)
    .filter((command) => !/\s--ignore-scripts(\s|$)/.test(command));
}

test("there are workflows to check", () => {
  assert.ok(workflows.length > 0);
});

test("every action is pinned to a full commit SHA", () => {
  for (const [name, source] of actionFiles) assert.deepEqual(unpinnedActions(source), [], name);
});

test("workflows default to read-only permissions and write only allowed scopes", () => {
  for (const [name, source] of workflows) assert.deepEqual(permissionProblems(source, WRITABLE[name] ?? {}), [], name);
});

test("npm installs in workflows run without install scripts", () => {
  for (const [name, source] of actionFiles) assert.deepEqual(installsWithScripts(source), [], name);
});

// Forms that once slipped past these rules, or nearly did.
const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const TOP = "permissions:\n  contents: read\n";
const JOB = (block) => `${TOP}jobs:\n  a:\n    ${block}\n    steps: []\n`;

test("the pin rule rejects unpinned forms and accepts pinned ones", () => {
  for (const source of [
    "- uses: actions/checkout@v7",
    "- {uses: actions/checkout@v7}",
    '- "uses": actions/checkout@v7',
    `- uses: actions/checkout@${SHA.slice(0, 7)}`,
    "    uses: o/r/.github/workflows/w.yml@main",
    "- uses: docker://alpine:3",
  ]) assert.notDeepEqual(unpinnedActions(code(source)), [], source);
  for (const source of [`- uses: actions/checkout@${SHA} # v7.0.1`, `- uses: "actions/checkout@${SHA}"`, "- uses: ./local"]) {
    assert.deepEqual(unpinnedActions(code(source)), [], source);
  }
});

test("the permissions rule rejects write scopes outside the allowlist in every form", () => {
  for (const source of [
    "jobs: {}",
    `${TOP}  packages: write\n`,
    "permissions: write-all\n",
    "permissions: {contents: read}\n",
    JOB("permissions: write-all"),
    JOB("permissions: {contents: write}"),
    JOB('permissions: { "contents": "write" }'),
    JOB("permissions:\n      contents: write"),
    JOB('permissions:\n      "contents": write'),
    JOB("permissions:\n      # why\n      contents: write"),
  ]) assert.notDeepEqual(permissionProblems(code(source), { a: ["security-events"] }), [], source);
  for (const source of [
    TOP,
    "permissions: read-all\n",
    JOB("permissions:\n      contents: read\n      security-events: write"),
    JOB("permissions:\n      security-events: write # uploads results"),
  ]) assert.deepEqual(permissionProblems(code(source), { a: ["security-events"] }), [], source);
  // Each job writes only the scopes listed for it.
  assert.notDeepEqual(permissionProblems(code(JOB("permissions:\n      security-events: write")), {}), []);
  assert.notDeepEqual(permissionProblems(code(JOB("permissions:\n      contents: write")), { a: ["security-events"] }), []);
  assert.notDeepEqual(permissionProblems(code(JOB("permissions:\n      contents: write")), { b: ["contents"] }), []);
  const twoJobs = `${TOP}jobs:\n  a:\n    permissions:\n      id-token: write\n  b:\n    permissions:\n      contents: write\n`;
  assert.deepEqual(permissionProblems(code(twoJobs), { a: ["id-token"], b: ["contents"] }), []);
  assert.notDeepEqual(permissionProblems(code(twoJobs), { a: ["id-token", "contents"] }), []);
});

test("the write allowlist names only existing jobs and scopes they use", () => {
  for (const [name, jobs] of Object.entries(WRITABLE)) {
    const source = workflows.find(([workflow]) => workflow === name)?.[1];
    assert.ok(source, `${name} is not a workflow`);
    const writes = permissionBlocks(source).flatMap(({ job, scopes }) =>
      scopes.filter(([, access]) => access === "write").map(([scope]) => `${job}: ${scope}`));
    for (const [job, scopes] of Object.entries(jobs)) {
      for (const scope of scopes) assert.ok(writes.includes(`${job}: ${scope}`), `${name} job ${job} no longer writes ${scope}`);
    }
  }
});

test("the install rule rejects npm installs that can run scripts", () => {
  for (const source of [
    "run: npm ci",
    "run: npm  ci # --ignore-scripts",
    "run: npm ci --ignore-scripts=false",
    "run: npm clean-install",
    "run: |\n  npm install\n  npm test",
    "run: npm ci --foreground-scripts && echo --ignore-scripts",
  ]) assert.notDeepEqual(installsWithScripts(code(source)), [], source);
  for (const source of [
    "run: npm ci --ignore-scripts",
    "run: |\n  npm ci \\\n    --ignore-scripts",
    "run: npm run check",
  ]) assert.deepEqual(installsWithScripts(code(source)), [], source);
});

test("workflows that write do not run on triggers outsiders control", () => {
  for (const [name, source] of workflows) assert.deepEqual(untrustedWriteTriggers(source), [], name);
});

test("the trigger rule rejects writes on untrusted triggers in every form", () => {
  const WRITE = "jobs:\n  a:\n    permissions:\n      issues: write\n    steps: []\n";
  for (const source of [
    `on:\n  pull_request_target:\n${TOP}${WRITE}`,
    `on:\n  issue_comment:\n    types: [created]\n${TOP}${WRITE}`,
    `on: [push, issues]\n${TOP}${WRITE}`,
    `on: workflow_run\n${TOP}${WRITE}`,
    `on:\n  - push\n  - fork\n${TOP}${WRITE}`,
    `on:\n    issue_comment:\n        types: [created]\n${TOP}${WRITE}`,
    "on: issues\npermissions: write-all\n",
    `on: [\n  push,\n  issues\n]\n${TOP}${WRITE}`,
    `on: {\n  issue_comment: {}\n}\n${TOP}${WRITE}`,
    `on:\n- push\n- issues\n${TOP}${WRITE}`,
    `on: &events\n  issues:\n${TOP}${WRITE}`,
    `on: [push, # comment\n  issues]\n${TOP}${WRITE}`,
    `on: gollum\n${TOP}${WRITE}`,
    "on: issues\r\npermissions:\r\n  contents: read # x\r\n  issues: write\r\n",
    `"on":\n  "pull_request_target":\n${TOP}${WRITE}`,
  ]) assert.notDeepEqual(untrustedWriteTriggers(code(source)), [], source);
  for (const source of [
    `on:\n  schedule:\n    - cron: "0 0 * * 1"\n  workflow_dispatch:\n${TOP}${WRITE}`,
    `on:\n  issues:\n${TOP}jobs:\n  a:\n    steps: []\n`,
  ]) assert.deepEqual(untrustedWriteTriggers(code(source)), [], source);
  assert.deepEqual(permissionProblems(code(`${TOP}${WRITE}`), { a: ["issues"] }), []);
});
