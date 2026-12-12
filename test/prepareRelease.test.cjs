"use strict";

const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { nextVersion, prepareRelease, checksReleaseHead } = require("../scripts/prepare-release.cjs");

const source = {
  "package.json": '{"name":"example","version":"1.1.0"}',
  "package-lock.json": '{"version":"1.1.0","packages":{"":{"version":"1.1.0"},"node_modules/other":{"version":"1.0.0"}}}',
  "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n- Fixed quota.\n\n- Added context usage.\n\n## 1.1.0\n\n- Previous release.\n",
};

test("computes the requested stable SemVer bump", () => {
  assert.equal(nextVersion("1.1.9", "patch"), "1.1.10");
  assert.equal(nextVersion("1.1.9", "minor"), "1.2.0");
  assert.equal(nextVersion("1.1.9", "major"), "2.0.0");
  assert.throws(() => nextVersion("1.1.9-rc.1", "patch"));
  assert.throws(() => nextVersion("1.1.9", "latest"));
});

test("rolls the entire Unreleased section forward", () => {
  const { files, version } = prepareRelease(source, "patch");
  assert.equal(version, "1.1.1");
  assert.deepEqual(JSON.parse(files["package.json"]), { name: "example", version });
  assert.deepEqual(JSON.parse(files["package-lock.json"]), {
    version,
    packages: { "": { version }, "node_modules/other": { version: "1.0.0" } },
  });
  assert.equal(files["CHANGELOG.md"], source["CHANGELOG.md"].replace("## Unreleased", "## Unreleased\n\n## 1.1.1"));
});

test("accepts an empty Unreleased section and requires exactly one Unreleased heading", () => {
  const changelog = "## Unreleased\r\n\r\n## 1.1.0\r\n";
  const { files } = prepareRelease({ ...source, "CHANGELOG.md": changelog }, "patch");
  assert.equal(files["CHANGELOG.md"], changelog.replace("## Unreleased", "## Unreleased\r\n\r\n## 1.1.1"));
  assert.throws(() => prepareRelease({
    ...source,
    "CHANGELOG.md": "## 1.1.0\n",
  }, "patch"), /Expected one Unreleased heading/);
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
const branch = `release/automation/1.1.1-${base}`;
const tag = "v1.1.1";
const repository = { full_name: repo, id: 100 };
const runId = 29;
const asyncMergeId = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";

function ciRuns(overrides) {
  return { workflow_runs: overrides.map((run) => ({
    id: runId, status: "completed", conclusion: "success", head_sha: head, head_branch: branch,
    event: "push", path: ".github/workflows/ci.yml", head_repository: repository, html_url: "https://example.test/ci",
    ...run,
  })) };
}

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
      status: "pending", details: {
        uuid: asyncMergeId, expected_head_sha: head, merge_method: "squash", merge_action: "direct_merge",
        ...settings.pendingDetails,
      },
    } : settings.mergeError ?? { status: "merged", details: { sha: merged } },
    [`pulls/${number}/merge-async/${asyncMergeId}`]: { status: "merged", details: { sha: merged } },
    [`actions/runs/${runId}`]: {
      conclusion: "success", event: "push", path: ".github/workflows/ci.yml", head_sha: head,
      head_branch: branch, head_repository: repository, ...settings.recordedCi,
    },
    [`git/matching-refs/heads/${branch}`]: settings.existingBranch ? [{ ref: `refs/heads/${branch}`, object: { sha: head } }] : [],
    [ref]: settings.tags ?? [],
    "actions/workflows/ci.yml/runs": ciRuns(settings.ciRuns ?? [settings.ci]),
    "actions/workflows/ci.yml/runs@second": settings.nextCiRuns && ciRuns(settings.nextCiRuns),
    "releases/tags/v1.1.0": settings.previous ? {} : {
      tag_name: "v1.1.0", draft: false, prerelease: false,
      assets: ["vscode-copilot-status-bar-1.1.0.vsix", "vscode-copilot-status-bar-1.1.0.vsix.sha256"]
        .map((name) => ({ name, state: "uploaded" })),
    },
    "actions/workflows/release.yml/runs": { workflow_runs: [{
      conclusion: "success", ...settings.previous,
    }] },
    pulls: settings.existingPull ? [pull] : [],
    "git/ref/heads/main@second": settings.nextMain && { object: { sha: settings.nextMain } },
    [`pulls/${number}@second`]: settings.nextPull && { ...pull, ...settings.nextPull },
  };
  writeFileSync(path.join(dir, "replies.json"), JSON.stringify(replies));
  const stub = path.join(dir, "commands.cjs");
  writeFileSync(stub, `
const fs = require("node:fs");
require("node:timers/promises").setTimeout = async () => {};
const reads = new Map();
require("node:child_process").spawnSync = (program, args, options) => {
  let reply;
  let call;
  if (program === "gh") {
    const endpoint = args[3].slice(${prefix.length}).split("?")[0];
    call = ["gh", endpoint, options.input && JSON.parse(options.input), args[5]];
    if (endpoint.endsWith("/merge-async") && args[5] !== "PUT") throw new Error("Merge API requires PUT");
    const replies = JSON.parse(fs.readFileSync("replies.json", "utf8"));
    const visits = (reads.get(endpoint) ?? 0) + 1;
    reads.set(endpoint, visits);
    const response = endpoint === "pulls" && args[5] === "POST" ? replies["pulls/17"] :
      (visits > 1 ? replies[endpoint + "@second"] : undefined) ?? replies[endpoint];
    if (endpoint.endsWith("/merge-async") && (response?.status === "pending" || response?.message)) {
      fs.appendFileSync("calls", JSON.stringify(call) + "\\n");
      return { status: 1, stderr: "gh: HTTP 409\\n", stdout: JSON.stringify(response) };
    }
    reply = JSON.stringify(response);
  } else {
    call = [program, ...args];
    if (args[0] === "fetch") call.push(options.env?.GIT_CONFIG_VALUE_0);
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
      PR_NUMBER: String(number), PR_HEAD: head, CI_RUN_ID: String(runId), GH_TOKEN: "mock", READ_TOKEN: "mock-read", APP_SLUG: "release-app",
    },
    encoding: "utf8",
    timeout: 5000,
  });
  const calls = readFileSync(logs, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const output = path.join(dir, "output");
  return { ...result, calls, output: existsSync(output) ? readFileSync(output, "utf8") : undefined };
}

test("a stale base or unfinished previous release stops a new preparation before writing refs", (t) => {
  for (const settings of [{ main: head }, { previous: { conclusion: null } }]) {
    const result = scenario(t, "open", settings);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /main has advanced|Complete the release of v1.1.0/);
    if (settings.main) assert.match(result.stderr, /tag it manually \(RELEASING\.md, Manual release\)/);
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
  assert.equal(result.calls.find(([, command]) => command === "fetch").at(-1),
    `Authorization: Basic ${Buffer.from("x-access-token:mock-read").toString("base64")}`);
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

test("verification records push CI attached to the exact release commit", (t) => {
  const result = scenario(t, "wait");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("verification picks the successful push run over a cancelled one in any list order", (t) => {
  const runs = [{ id: runId - 1, conclusion: "cancelled" }, { id: runId }];
  for (const ciRuns of [runs, runs.toReversed()]) {
    const result = scenario(t, "wait", { ciRuns });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `run_id=${runId}\n`);
  }
});

test("verification keeps waiting while a newer push run can still replace a cancelled one", (t) => {
  const cancelled = { id: runId - 1, conclusion: "cancelled" };
  const result = scenario(t, "wait", {
    ciRuns: [cancelled, { status: "in_progress", conclusion: null }],
    nextCiRuns: [cancelled, {}],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("an older successful push run counts over a newer failed one", (t) => {
  const result = scenario(t, "wait", { ciRuns: [{ id: runId - 2 }, {}, { id: runId + 1, conclusion: "failure" }] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("a successful push run is not held up by a newer running one", (t) => {
  const result = scenario(t, "wait", { ciRuns: [{}, { id: runId + 1, status: "in_progress", conclusion: null }] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("verification waits for an older running push run when a newer one was cancelled", (t) => {
  const cancelled = { id: runId + 1, conclusion: "cancelled" };
  const result = scenario(t, "wait", {
    ciRuns: [cancelled, { status: "in_progress", conclusion: null }],
    nextCiRuns: [cancelled, {}],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `run_id=${runId}\n`);
});

test("a newer successful push run does not invalidate the verified one before merging", (t) => {
  const result = scenario(t, "tag", { ciRuns: [{ id: runId + 1 }, {}] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([, command]) => command.endsWith("/merge-async")));
});

test("a cancelled push run with nothing left to wait for points at the recovery steps", (t) => {
  const result = scenario(t, "wait", { ci: { conclusion: "cancelled" } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /failed \(cancelled\).*RELEASING\.md, Interrupted preparation/);
  assert.equal(result.output, undefined);
});

test("a pull request run or a different release branch cannot authorize merging", (t) => {
  for (const ci of [{ event: "pull_request" }, { head_branch: "release/automation/other" }]) {
    const result = scenario(t, "tag", { ci });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /CI must pass/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async")));
  }
});

test("a completed GitHub release allows preparation even after its workflow run expires", (t) => {
  const result = scenario(t, "open");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([, command, body, method]) => command === "pulls" && method === "POST" && body.base === "main"
    && body.body.includes("Do not merge this PR yourself")));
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
  assert.match(result.stderr, /Recorded release CI must still be successful/);
  assert.ok(!result.calls.some(([, command]) => command === "push"));
});

test("resuming an existing branch creates the PR without pushing the branch again", (t) => {
  const result = scenario(t, "open", { existingBranch: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(([, command, , method]) => command === "pulls" && method === "POST"));
  assert.ok(!result.calls.some(([, command]) => command === "push"));
});

test("rerunning a closed unmerged release PR stops preparation and finalization", (t) => {
  for (const phase of ["open", "tag"]) {
    const result = scenario(t, phase, { existingPull: true, pull: { state: "closed" } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /closed without merging/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async") || command === "push"));
  }
});

test("finalization rechecks the previous release before merging or tagging", (t) => {
  for (const merged of [false, true]) {
    const result = scenario(t, "tag", { pull: { merged }, previous: { conclusion: null } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Complete the release of v1.1.0/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async") || command === "push"));
  }
});

test("a successful CI run with a different ID requires fresh verification", (t) => {
  const result = scenario(t, "tag", { ci: { id: runId + 1 } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /CI must pass/);
  assert.ok(!result.calls.some(([, command]) => command.endsWith("/merge-async")));
});

test("a merge conflict without a pending request reports the GitHub error", (t) => {
  const message = "Head commit changed. Review the release PR.";
  const result = scenario(t, "tag", { mergeError: { message } });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(message));
  assert.ok(!result.calls.some(([, command]) => command === "push"));
});

test("a pending merge with a missing UUID or a different head cannot reach tagging", (t) => {
  for (const pendingDetails of [{ uuid: null }, { expected_head_sha: merged }]) {
    const result = scenario(t, "tag", { pendingMerge: true, pendingDetails });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /invalid merge response|different release PR head/);
    assert.ok(!result.calls.some(([, command]) => command.endsWith(asyncMergeId) || command === "push"));
  }
});

test("verification reports failures and never writes an approved run ID", (t) => {
  const running = { status: "in_progress", conclusion: null };
  const scenarios = [
    [{ ci: { conclusion: "failure" } }, /Release PR CI failed/],
    [{ ci: running, nextMain: head }, /main has advanced/],
    [{ ci: running, nextPull: { state: "closed" } }, /PR was closed/],
    [{ ci: running, nextPull: { head: { sha: merged } } }, /PR changed after preparation/],
    [{ ci: running }, /Timed out waiting/],
    [{ pull: { merged: true }, ci: { head_sha: merged } }, /No CI run can be verified/],
  ];
  for (const [settings, expected] of scenarios) {
    const result = scenario(t, "wait", settings);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.equal(result.output, undefined);
  }
});

test("only push CI from the same workflow, repository, branch, and SHA verifies a release head", () => {
  const releaseHead = { sha: head, ref: branch, repo: repository };
  const run = { event: "push", path: ".github/workflows/ci.yml", head_repository: repository, head_sha: head, head_branch: branch };
  assert.ok(checksReleaseHead(run, releaseHead));
  for (const changed of [
    { head_repository: { id: repository.id + 1 } }, { path: ".github/workflows/other.yml" },
    { head_sha: merged }, { head_branch: "other" }, { event: "pull_request" },
  ]) assert.equal(checksReleaseHead({ ...run, ...changed }, releaseHead), false);
});

test("reopening the release PR allows preparation from the same base", (t) => {
  const settings = { existingPull: true };
  const closed = scenario(t, "open", { ...settings, pull: { state: "closed" } });
  assert.match(closed.stderr, /Reopen it to resume/);
  const reopened = scenario(t, "open", settings);
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.match(reopened.output, /number=17/);
  assert.ok(!reopened.calls.some(([, command]) => command === "push"));
});
