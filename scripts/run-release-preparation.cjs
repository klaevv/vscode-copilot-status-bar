"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { FILES, prepareRelease, requireCommit, checkedRun } = require("./prepare-release.cjs");

const repo = "klaevv/vscode-copilot-status-bar";
const { READ_TOKEN: readToken, BASE_SHA: base, BUMP: bump, GH_TOKEN: token, APP_SLUG: app, PR_NUMBER: prNumber, PR_HEAD: prHead } = process.env;
const endpoint = `repos/${repo}`;

function command(program, args, options = {}) {
  const { acceptConflict, ...spawnOptions } = options;
  const result = spawnSync(program, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 60_000, ...spawnOptions });
  if (result.error) throw result.error;
  if (result.status !== 0 && !acceptConflict?.test(result.stderr)) {
    throw new Error(result.stderr.trim() || `${program} exited with status ${result.status}`);
  }
  return result.stdout.trim();
}

const git = (...args) => command("git", args);
const api = (path, body, auth = token, acceptConflict) => JSON.parse(command("gh", [
  "api", "-H", "X-GitHub-Api-Version: 2026-03-10", `${endpoint}/${path}`, ...(body ? ["--input", "-"] : []),
], { input: body && JSON.stringify(body), env: { ...process.env, GH_TOKEN: auth }, acceptConflict }));
const commit = (sha) => api(`git/commits/${sha}`);
const main = () => api("git/ref/heads/main").object.sha;

function push(refspec) {
  const credential = Buffer.from(`x-access-token:${token}`).toString("base64");
  command("git", ["push", "https://github.com/" + repo, refspec], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}`,
    },
  });
}

function candidate() {
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.equal(git("rev-parse", "HEAD"), base, "Preparation must run from the dispatched main commit");
  const release = prepareRelease(Object.fromEntries(FILES.map((file) => [file, readFileSync(file, "utf8")])), bump);
  for (const [file, content] of Object.entries(release.files)) writeFileSync(file, content);
  git("add", "--", ...FILES);
  return { ...release, tree: git("write-tree"), branch: `release/${release.version}-${base}` };
}

function findRef(ref) {
  return api(`git/matching-refs/${ref}`).find((item) => item.ref === `refs/${ref}`);
}

function assertMain() {
  assert.equal(main(), base, "main has advanced. Start a new preparation from the current main after resolving any open release PR.");
}

function assertAppPull(pull, release) {
  assert.match(app, /^[a-z0-9][a-z0-9-]*$/);
  assert.equal(pull.user.login, `${app}[bot]`, "Release PR must belong to the configured release app");
  assert.equal(pull.head.repo.full_name, repo);
  assert.equal(pull.head.ref, release.branch);
  assert.equal(pull.base.repo.full_name, repo);
  assert.equal(pull.base.ref, "main");
  requireCommit(commit(pull.head.sha), base, release.tree);
}

function ensurePreviousRelease(current) {
  const query = new URLSearchParams({ event: "push", branch: `v${current}`, per_page: "1" });
  const result = api(`actions/workflows/release.yml/runs?${query}`, undefined, readToken ?? token).workflow_runs[0];
  if (result?.conclusion !== "success") {
    throw new Error(`Complete the release of v${current} before starting a new one. ${result?.html_url ?? "Check the Release workflow and tag."}`);
  }
}

function openPull(release) {
  const owner = repo.split("/")[0];
  const query = new URLSearchParams({ state: "all", head: `${owner}:${release.branch}`, base: "main" });
  let [pull] = api(`pulls?${query}`);
  if (!pull) {
    assertMain();
    ensurePreviousRelease(release.current);
    assert.ok(!findRef(`tags/v${release.version}`), "This version already has a tag");
    const branch = findRef(`heads/${release.branch}`);
    if (branch) {
      requireCommit(commit(branch.object.sha), base, release.tree);
    } else {
      git("-c", "user.name=Release automation", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "-c", "commit.gpgsign=false", "commit", "-m", `Release v${release.version}`);
      push(`HEAD:refs/heads/${release.branch}`);
    }
    const body = [
      "Automated version bump and changelog for the next release.",
      "",
      "## Verification",
      "",
      "The preparation workflow requires CI and verifies the exact release tree before merging.",
      `[Preparation run](https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID})`,
    ].join("\n");
    pull = api("pulls", { title: `Release v${release.version}`, head: release.branch, base: "main", body });
  }
  pull = api(`pulls/${pull.number}`);
  assertAppPull(pull, release);
  if (!pull.merged) assert.equal(pull.state, "open", "The release PR was closed without merging");
  appendFileSync(process.env.GITHUB_OUTPUT, `number=${pull.number}\nhead=${pull.head.sha}\n`);
  console.log(`v${release.version} · ${pull.html_url}`);
}

function readExpectedPull() {
  assert.match(prNumber, /^\d+$/);
  assert.match(prHead, /^[0-9a-f]{40}$/);
  const pull = api(`pulls/${prNumber}`);
  assert.equal(pull.head.sha, prHead, "The release PR changed after preparation");
  return pull;
}

function ciRun(pull) {
  const query = new URLSearchParams({ head_sha: prHead, event: "pull_request", per_page: "20" });
  const runs = api(`actions/workflows/ci.yml/runs?${query}`, undefined, readToken ?? token).workflow_runs;
  return checkedRun(runs, prHead, pull.head.ref, repo);
}

async function waitForChecks() {
  for (let attempt = 0; attempt < 120; attempt++) {
    const pull = readExpectedPull();
    if (pull.merged) return;
    assert.equal(pull.state, "open", "The release PR was closed");
    assertMain();
    const run = ciRun(pull);
    if (run?.status === "completed") {
      assert.equal(run.conclusion, "success", `Release PR CI failed: ${run.html_url}`);
      console.log(run.html_url);
      return;
    }
    await delay(15_000);
  }
  throw new Error("Timed out waiting for release PR CI. Re-run the failed job after CI completes.");
}

async function mergePull(pull, version) {
  assertMain();
  const run = ciRun(pull);
  assert.equal(run?.conclusion, "success", "CI must pass for the verified release PR head");
  let result = api(`pulls/${pull.number}/merge-async`, {
    sha: prHead,
    merge_method: "squash",
    merge_action: "direct_merge",
    bypass_rules: true,
    commit_title: `Release v${version} (#${pull.number})`,
  }, token, /\(HTTP 409\)/);
  for (let attempt = 0; result.status === "pending" && attempt < 24; attempt++) {
    const { uuid, expected_head_sha: expectedHead, merge_method: method, merge_action: action } = result.details;
    assert.match(uuid, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.equal(expectedHead, prHead);
    assert.equal(method, "squash");
    assert.equal(action, "direct_merge");
    await delay(5_000);
    result = api(`pulls/${pull.number}/merge-async/${uuid}`);
  }
  assert.equal(result.status, "merged", `GitHub did not merge the release PR (${result.status}). Check the PR and rerun.`);
  return result.details.sha;
}

async function tagRelease(release) {
  const pull = readExpectedPull();
  assertAppPull(pull, release);
  const tag = `v${release.version}`;
  if (!pull.merged) assert.ok(!findRef(`tags/${tag}`), "This version already has a tag");
  const sha = pull.merged ? pull.merge_commit_sha : await mergePull(pull, release.version);
  assert.match(sha, /^[0-9a-f]{40}$/);
  requireCommit(commit(sha), base, release.tree);
  const existing = findRef(`tags/${tag}`);
  if (existing) {
    const target = existing.object.type === "tag" ? api(`git/tags/${existing.object.sha}`).object : existing.object;
    assert.equal(target.sha, sha, "Existing release tag targets another commit");
  } else {
    git("fetch", "--no-tags", "origin", "refs/heads/main");
    git("merge-base", "--is-ancestor", sha, "FETCH_HEAD");
    git("-c", "user.name=Release automation", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "tag", "-a", tag, "-m", tag, sha);
    push(`refs/tags/${tag}`);
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `[${tag} release workflow](https://github.com/${repo}/actions/workflows/release.yml?query=branch%3A${tag}) · \`${sha}\`\n`);
}

async function run() {
  assert.equal(process.env.GITHUB_REPOSITORY, repo);
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  const phase = process.argv[2];
  if (phase === "open") return openPull(candidate());
  if (phase === "wait") return waitForChecks();
  if (phase === "tag") return tagRelease(candidate());
  throw new Error("Unknown preparation phase");
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
