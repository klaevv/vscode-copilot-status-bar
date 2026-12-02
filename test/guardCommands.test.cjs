const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const hook = path.join(__dirname, "..", ".claude", "hooks", "guard-commands.cjs");
const { classify } = require(hook);

const decide = (command, branch = "feature") => classify(command, branch).decision;

test("publishing is denied however the tool is invoked", () => {
  for (const command of [
    "npx vsce publish",
    "npx --yes @vscode/vsce publish --oidc",
    "npx @vscode/vsce@3.9.2 publish",
    "./node_modules/.bin/vsce publish -p x",
    "npx ovsx publish extension.vsix",
    "npm run publish:marketplace",
    "npm run-script publish:marketplace",
    "yarn publish:marketplace",
    "npm publish",
    "FOO=1 npm run publish:marketplace",
  ]) {
    assert.equal(decide(command), "deny", command);
  }
});

test("packaging and checks are allowed", () => {
  for (const command of ["npm run package -- --out x.vsix", "npx vsce ls", "npm run check", "npm ci --ignore-scripts"]) {
    assert.equal(decide(command), "allow", command);
  }
});

test("force pushes and remote deletions are denied", () => {
  for (const command of [
    "git push --force origin feature",
    "git push -f",
    "git push -uf origin feature",
    "git push --force-with-lease",
    "git push --force-with-lease=feature:abc origin feature",
    "git push origin +feature",
    "git push origin :feature",
    "git push --delete origin feature",
    "git push origin -d feature",
    "git push --mirror",
    "git -C . push -f",
    "git -c push.default=current push --force",
    "cd repo && git push -f",
    "sh -c 'git push --force'",
  ]) {
    assert.equal(decide(command), "deny", command);
  }
});

test("pushes that land on main are denied", () => {
  for (const command of [
    "git push origin main",
    "git push origin HEAD:main",
    "git push origin feature:refs/heads/main",
    "git push upstream master",
  ]) {
    assert.equal(decide(command), "deny", command);
  }
  assert.equal(decide("git push", "main"), "deny");
  assert.equal(decide("git push origin HEAD", "main"), "deny");
  assert.equal(classify("git push", undefined).decision, "deny", "an unknown branch is treated as main");
});

test("pushing a feature branch is allowed", () => {
  for (const command of [
    "git push",
    "git push -u origin chore/agent-harness",
    "git push origin HEAD",
    "git push origin feature-main-thing",
    "git -C . push -o ci.skip origin feature",
  ]) {
    assert.equal(decide(command), "allow", command);
  }
});

test("merging a pull request is denied", () => {
  assert.equal(decide("gh pr merge 10 --squash"), "deny");
  assert.equal(decide("gh pr view 10 && gh pr merge 10"), "deny");
});

test("changes to repository settings, releases and secrets ask first", () => {
  for (const command of [
    "gh release create v1.1.0",
    "gh repo edit --enable-auto-merge",
    "gh secret set OVSX_PAT",
    "gh workflow run release.yml",
    "gh api -X PUT repos/o/r/private-vulnerability-reporting",
    "gh api --method=DELETE repos/o/r/rulesets/1",
    "gh api repos/o/r/rulesets -f name=x",
    "gh api repos/o/r/rulesets --input rules.json",
  ]) {
    assert.equal(decide(command), "ask", command);
  }
});

test("everyday GitHub commands are allowed", () => {
  for (const command of [
    "gh pr view 10 --json body",
    "gh pr checks 10 --watch",
    "gh pr create --fill",
    "gh pr edit 10 --body-file body.md",
    "gh issue create --title x --body-file y.md",
    "gh api repos/o/r/rulesets",
    "gh release list",
  ]) {
    assert.equal(decide(command), "allow", command);
  }
});

test("text written through a heredoc is not inspected as commands", () => {
  const body = "Denies `npm publish` and\ngit push -f origin main\n; gh pr merge 1";
  assert.equal(decide(`cat > body.md <<'EOF'\n${body}\nEOF\ngh pr create --body-file body.md`), "allow");
  assert.equal(decide(`cat <<-EOF > x\n\t${body}\n\tEOF`), "allow");
  assert.equal(decide(`cat > body.md <<EOF\ntext\nEOF\nnpx vsce publish`), "deny", "commands after the heredoc are still inspected");
});

test("a here-string does not hide the commands after it", () => {
  assert.equal(decide("grep x <<< word\ngit push -f"), "deny");
});

test("a heredoc fed to a shell is inspected", () => {
  assert.equal(decide("bash <<'EOF'\ngit push -f\nEOF"), "deny");
  assert.equal(decide("cat <<EOF | sh\nnpx vsce publish\nEOF"), "deny");
});

test("a deny anywhere in a compound command wins over an ask", () => {
  assert.equal(decide("gh release create v1 && npx vsce publish"), "deny");
});

function runHook(input) {
  return spawnSync(process.execPath, [hook], { input, encoding: "utf8" });
}

test("the hook answers Claude Code with a deny decision and reason", () => {
  const result = runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npx vsce publish" }, cwd: __dirname }));
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, "PreToolUse");
  assert.equal(output.permissionDecision, "deny");
  assert.match(output.permissionDecisionReason, /release workflow/);
});

test("the hook stays silent for allowed commands and other tools", () => {
  assert.equal(runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run check" } })).stdout, "");
  assert.equal(runHook(JSON.stringify({ tool_name: "Read", tool_input: { file_path: "x" } })).stdout, "");
});

test("the hook denies when it cannot read its input", () => {
  const output = JSON.parse(runHook("not json").stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, "deny");
});
