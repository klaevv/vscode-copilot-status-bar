"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { nextVersion, prepareRelease } = require("../scripts/prepare-release.cjs");

const source = {
  "package.json": '{"name":"example","version":"1.1.0"}',
  "package-lock.json": '{"version":"1.1.0","packages":{"":{"version":"1.1.0"},"node_modules/other":{"version":"1.0.0"}}}',
  "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n- Fixed quota.\n\n<!-- context-usage:start -->\n- Prototype.\n<!-- context-usage:end -->\n\n## 1.1.0\n\n- Previous release.\n",
};

test("computes the requested stable SemVer bump", () => {
  assert.equal(nextVersion("1.1.9", "patch"), "1.1.10");
  assert.equal(nextVersion("1.1.9", "minor"), "1.2.0");
  assert.equal(nextVersion("1.1.9", "major"), "2.0.0");
  assert.throws(() => nextVersion("1.1.9-rc.1", "patch"));
  assert.throws(() => nextVersion("1.1.9", "latest"));
});

test("rolls the entire Unreleased section forward, including its context-usage block", () => {
  const { files, version } = prepareRelease(source, "patch");
  assert.equal(version, "1.1.1");
  assert.deepEqual(JSON.parse(files["package.json"]), { name: "example", version });
  assert.deepEqual(JSON.parse(files["package-lock.json"]), {
    version,
    packages: { "": { version }, "node_modules/other": { version: "1.0.0" } },
  });
  assert.equal(files["CHANGELOG.md"], source["CHANGELOG.md"].replace("## Unreleased", "## Unreleased\n\n## 1.1.1"));
});

test("accepts an empty Unreleased section and rejects a heading inside a context-usage block", () => {
  const changelog = "## Unreleased\r\n\r\n## 1.1.0\r\n";
  const { files } = prepareRelease({ ...source, "CHANGELOG.md": changelog }, "patch");
  assert.equal(files["CHANGELOG.md"], changelog.replace("## Unreleased", "## Unreleased\r\n\r\n## 1.1.1"));
  assert.throws(() => prepareRelease({
    ...source,
    "CHANGELOG.md": "<!-- context-usage:start -->\n## Unreleased\n<!-- context-usage:end -->\n",
  }, "patch"), /heading must be visible/);
});

test("rejects a conflicting lockfile version and a duplicate changelog heading", () => {
  assert.throws(() => prepareRelease({ ...source, "package-lock.json": "{}" }, "patch"), /disagree/);
  assert.throws(() => prepareRelease({
    ...source,
    "CHANGELOG.md": source["CHANGELOG.md"] + "\n## 1.1.1\n",
  }, "patch"), /already contains/);
});

const repo = "klaevv/vscode-copilot-status-bar";
const base = "a".repeat(40);
const head = "b".repeat(40);
const merged = "c".repeat(40);
const tree = "d".repeat(40);
const branch = `release/1.1.1-${base}`;
const tag = "v1.1.1";
const repository = { full_name: repo, id: 100 };
const runId = 29;
const asyncMergeId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";

function scenario(t, phase, settings = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prepare-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(source)) writeFileSync(path.join(dir, file), text);
  const number = 17;
  const logs = path.join(dir, "calls");
  const script = path.resolve(__dirname, "../scripts/run-release-preparation.cjs");
  const prefix = `repos/${repo}/`;
  const ref = `git/matching-refs/tags/${tag}`;
  const sha = { sha: tree };
  const expectedCommit = { tree: sha, parents: [{ sha: base }] };
  const pull = {
    number, state: "open", merged: false, merge_commit_sha: merged, html_url: "https://example.test/pr",
    user: { login: "release-app[bot]" },
    head: { sha: head, repo: repository, ref: branch },
    base: { ref: "main", repo: repository },
    ...settings.pull,
  };
  const replies = {
    "git/ref/heads/main": { object: { sha: settings.main ?? base } },
    [`git/commits/${head}`]: settings.headCommit ?? expectedCommit,
    [`git/commits/${merged}`]: settings.mergeCommit ?? expectedCommit,
    [`pulls/${number}`]: pull,
    [`pulls/${number}/merge-async`]: settings.pendingMerge ? {
      status: "pending", details: { uuid: asyncMergeId, expected_head_sha: head, merge_method: "squash", merge_action: "direct_merge" },
    } : { status: "merged", details: { sha: merged } },
    [`pulls/${number}/merge-async/${asyncMergeId}`]: { status: "merged", details: { sha: merged } },
    [`actions/runs/${runId}`]: {
      conclusion: "success", event: "pull_request", path: ".github/workflows/ci.yml", head_sha: head,
      head_branch: branch, head_repository: repository, ...settings.recordedCi,
    },
    [`git/matching-refs/heads/${branch}`]: [],
    [ref]: settings.tags ?? [],
    "actions/workflows/ci.yml/runs": { workflow_runs: [{
      id: runId, status: "completed", conclusion: "success", head_sha: head, head_branch: branch,
      head_repository: repository, html_url: "https://example.test/ci",
      pull_requests: [{ number, head: { sha: head }, base: { ref: "main", sha: base, repo: repository } }],
      ...settings.ci,
    }] },
    "releases/tags/v1.1.0": settings.previous ? {} : {
      tag_name: "v1.1.0", draft: false, prerelease: false,
      assets: ["vscode-copilot-status-bar-1.1.0.vsix", "vscode-copilot-status-bar-1.1.0.vsix.sha256"]
        .map((name) => ({ name, state: "uploaded" })),
    },
    "actions/workflows/release.yml/runs": { workflow_runs: [{
      conclusion: "success", ...settings.previous,
    }] },
    pulls: settings.existingPull ? [pull] : [],
  };
  writeFileSync(path.join(dir, "replies.json"), JSON.stringify(replies));
  const stub = path.join(dir, "commands.cjs");
  writeFileSync(stub, `
const fs = require("node:fs");
require("node:timers/promises").setTimeout = async () => {};
require("node:child_process").spawnSync = (program, args, options) => {
  let reply;
  let call;
  if (program === "gh") {
    const endpoint = args[3].slice(${prefix.length}).split("?")[0];
    call = ["gh", endpoint, options.input && JSON.parse(options.input), args[5]];
    if (endpoint.endsWith("/merge-async") && args[5] !== "PUT") throw new Error("Merge API requires PUT");
    const replies = JSON.parse(fs.readFileSync("replies.json", "utf8"));
    const response = endpoint === "pulls" && args[5] === "POST" ? replies["pulls/17"] : replies[endpoint];
    if (endpoint.endsWith("/merge-async") && response?.status === "pending") {
      fs.appendFileSync("calls", JSON.stringify(call) + "\\n");
      return { status: 1, stderr: "gh: HTTP 409\\n", stdout: JSON.stringify(response) };
    }
    reply = JSON.stringify(response);
  } else {
    call = [program, ...args];
    reply = { "rev-parse": "${base}", "write-tree": "${tree}" }[args[0]] ?? "";
  }
  fs.appendFileSync("calls", JSON.stringify(call) + "\\n");
  return reply === undefined ? { status: 1, stderr: "Unmocked command" } : { status: 0, stdout: reply };
};
`);
  const result = spawnSync(process.execPath, ["--require", stub, script, phase], {
    cwd: dir,
    env: {
      ...process.env, GITHUB_REPOSITORY: repo,
      GITHUB_REF: "refs/heads/main", GITHUB_RUN_ID: "23", GITHUB_OUTPUT: path.join(dir, "output"),
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"), BASE_SHA: base, BUMP: "patch",
      PR_NUMBER: String(number), PR_HEAD: head, CI_RUN_ID: String(runId), GH_TOKEN: "mock", APP_SLUG: "release-app",
    },
    encoding: "utf8",
    timeout: 5000,
  });
  const calls = readFileSync(logs, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { ...result, calls, output: result.status === 0 && phase === "wait" && readFileSync(path.join(dir, "output"), "utf8") };
}

test("a stale base or unfinished previous release stops a new preparation before writing refs", (t) => {
  for (const settings of [{ main: head }, { previous: { conclusion: null } }]) {
    const result = scenario(t, "open", settings);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /main has advanced|Complete the release of v1.1.0/);
    assert.ok(!result.calls.some(([, command]) => command === "push"));
  }
});

test("a modified release PR or failed CI prevents the merge", (t) => {
  for (const settings of [{ headCommit: { tree: { sha: head }, parents: [{ sha: base }] } }, { ci: { conclusion: "failure" } }]) {
    const result = scenario(t, "tag", settings);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /expected tree and base|CI must pass/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async") || command === "push"));
  }
});

test("merges the checked SHA and pushes an annotated tag for that exact merge", (t) => {
  const result = scenario(t, "tag");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.find(([, command]) => command.endsWith("/merge-async"))[2], {
    sha: head, merge_method: "squash", merge_action: "direct_merge", bypass_rules: true, commit_title: "Release v1.1.1 (#17)",
  });
  assert.ok(result.calls.some((call) => call.includes("tag") && call.at(-1) === merged));
  assert.ok(result.calls.some(([, command, , refspec]) => command === "push" && refspec === "refs/tags/v1.1.1"));
});

test("a main-branch race during merge stops the tag push", (t) => {
  const result = scenario(t, "tag", { mergeCommit: { tree: { sha: tree }, parents: [{ sha: head }] } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /expected tree and base/);
  assert.ok(!result.calls.some(([, command]) => command === "push"));
});

test("rerunning a merged PR can finish tagging and reuses only a matching existing tag", (t) => {
  for (const target of [undefined, merged, head]) {
    const tags = target ? [{ ref: `refs/tags/${tag}`, object: { sha: target, type: "commit" } }] : [];
    const result = scenario(t, "tag", { pull: { merged: true, state: "closed" }, tags });
    assert.equal(result.status, target === head ? 1 : 0, result.stderr);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async")));
    assert.equal(result.calls.some(([, command]) => command === "push"), target === undefined);
  }
});

test("reusing a preparation PR does not push a branch or create a duplicate PR", (t) => {
  const result = scenario(t, "open", { existingPull: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /v1.1.1/);
  assert.ok(!result.calls.some(([, command, body]) => command === "push" || (command === "pulls" && body)));
});

test("CI must report success for the release PR branch and SHA", (t) => {
  const result = scenario(t, "tag", { ci: { head_sha: merged } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /CI must pass/);
  assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async")));
});

test("verification records CI attached to the exact release PR and base", (t) => {
  const result = scenario(t, "wait");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("CI for another PR or a different main commit cannot authorize merging", (t) => {
  for (const [number, sha] of [[18, base], [17, head]]) {
    const ci = { pull_requests: [{ number, head: { sha: head }, base: { ref: "main", sha, repo: repository } }] };
    const result = scenario(t, "tag", { ci });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /CI must pass/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async")));
  }
});

test("a completed GitHub release allows preparation even after its workflow run expires", (t) => {
  const result = scenario(t, "open");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([, command, body, method]) => command === "pulls" && method === "POST" && body.base === "main"));
  assert.ok(!result.calls.some(([, command]) => command === "actions/workflows/release.yml/runs"));
});

test("rerunning an outstanding merge request follows the conflict response to its result", (t) => {
  const result = scenario(t, "tag", { pendingMerge: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([, command]) => command.endsWith(asyncMergeId)));
});

test("an already merged PR cannot be tagged if recorded CI failed", (t) => {
  const result = scenario(t, "tag", { pull: { merged: true, state: "closed" }, recordedCi: { conclusion: "failure" } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Recorded release PR CI must still be successful/);
  assert.ok(!result.calls.some(([, command]) => command === "push"));
});
