"use strict";

const { withoutContextBlocks } = require("./marketplace.cjs");

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BUMPS = ["major", "minor", "patch"];
const FILES = ["package.json", "package-lock.json", "CHANGELOG.md"];

function nextVersion(current, bump) {
  const match = STABLE_VERSION.exec(current);
  const position = BUMPS.indexOf(bump);
  if (!match || position < 0) throw new Error("Expected a stable version and a major, minor, or patch bump");
  const parts = match.slice(1).map(BigInt);
  return parts.map((part, index) => {
    if (index < position) return part;
    return index === position ? part + 1n : 0n;
  }).join(".");
}

function changelogFor(source, version) {
  const heading = /^## Unreleased[ \t]*$/gm;
  const unreleased = [...source.matchAll(heading)];
  if (unreleased.length !== 1) {
    throw new Error("Expected one Unreleased heading outside context usage");
  }
  if (withoutContextBlocks(source).split("\n").includes(`## ${version}`)) {
    throw new Error(`The changelog already contains ${version}`);
  }
  const end = unreleased[0].index + unreleased[0][0].length;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const updated = source.slice(0, end) + newline + newline + `## ${version}` + source.slice(end);
  if (!withoutContextBlocks(updated).split("\n").includes(`## ${version}`)) {
    throw new Error("The new release heading must be visible in the packaged changelog");
  }
  return updated;
}

function prepareRelease(files, bump) {
  const manifest = JSON.parse(files["package.json"]);
  const lock = JSON.parse(files["package-lock.json"]);
  const current = manifest.version;
  const version = nextVersion(current, bump);
  if (lock.version !== current || lock.packages?.[""]?.version !== current) {
    throw new Error("package.json and package-lock.json disagree about the current version");
  }
  manifest.version = version;
  lock.version = version;
  lock.packages[""].version = version;
  return { current, version, files: {
    "package.json": JSON.stringify(manifest, null, 2) + "\n",
    "package-lock.json": JSON.stringify(lock, null, 2) + "\n",
    "CHANGELOG.md": changelogFor(files["CHANGELOG.md"], version),
  } };
}

function requireCommit(commit, base, tree) {
  if (commit.tree?.sha !== tree || commit.parents.length !== 1 || commit.parents[0].sha !== base) {
    throw new Error("Release commit does not contain the expected tree and base. Review the release PR before continuing.");
  }
}

function checkedRun(runs, pull, base) {
  return runs.find((run) =>
    run.head_sha === pull.head.sha && run.head_branch === pull.head.ref &&
    run.head_repository?.id === pull.head.repo.id &&
    run.pull_requests?.some((pr) =>
      pr.number === pull.number && pr.head.sha === pull.head.sha &&
      pr.base.ref === "main" && pr.base.sha === base && pr.base.repo.id === pull.base.repo.id));
}

module.exports = { FILES, prepareRelease, nextVersion, requireCommit, checkedRun };
