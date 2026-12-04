const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const hook = path.join(__dirname, "..", ".claude", "hooks", "guard-commands.cjs");
const { classify } = require(hook);

const repo = path.resolve("/repo");
const decide = (command, branch = "feature", branchByDirectory = {}) =>
  classify(command, { cwd: repo, branchOf: (dir) => (dir in branchByDirectory ? branchByDirectory[dir] : branch) }).decision;

const expectAll = (decision, commands, branch) => {
  for (const command of commands) assert.equal(decide(command, branch), decision, command);
};

test("publishing is denied however the tool is invoked", () => {
  expectAll("deny", [
    "npx vsce publish",
    "npx --yes @vscode/vsce publish --oidc",
    "npx -y @vscode/vsce@latest publish",
    "npx @vscode/vsce@3.9.2 publish",
    "npm exec -- vsce publish",
    "pnpm dlx @vscode/vsce publish",
    "./node_modules/.bin/vsce publish -p x",
    "npx ovsx publish extension.vsix",
    "npm run publish:marketplace",
    "npm run-script publish:marketplace",
    "yarn publish:marketplace",
    "npm publish",
    "npm pub",
    "npm -w pkg publish",
    "npm --prefix . publish",
    "pnpm --filter x publish",
    "FOO=1 npm run publish:marketplace",
    "env FOO=1 time npm run publish:marketplace",
  ]);
});

test("packaging, checks and text that mentions publishing are allowed", () => {
  expectAll("allow", [
    "npm run package -- --out x.vsix",
    "npx vsce ls",
    "npx vsce package",
    "npm run check",
    "npm ci --ignore-scripts",
    'git commit -m "docs: document npm publish flow"',
    "git commit -m 'release runs vsce publish in CI'",
    'gh issue create --title t --body "vsce publish fails"',
    'grep -rn "vsce publish" .',
    'rg "npm publish" docs',
    'git log --oneline | grep "npm publish"',
    'echo "run npm publish later"',
    'git log --grep="gh pr merge"',
    'gh pr create --body "first; gh pr merge 1 && git push -f"',
  ]);
});

test("force pushes and remote deletions are denied", () => {
  expectAll("deny", [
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
    "cd /repo && git push -f",
    "sh -c 'git push --force'",
    "bash -lc \"git push -f\"",
    "git push \\\n  --force",
    "echo $(git push -f)",
    "echo `git push -f`",
    "eval git push -f",
  ]);
});

test("pushes that land on main are denied", () => {
  expectAll("deny", [
    "git push origin main",
    "git push origin main:main",
    "git push origin HEAD:main",
    "git push origin feature:refs/heads/main",
    "git push upstream master",
    "git push origin \\\n  main",
    "git push origin main 2>&1",
  ]);
  expectAll("deny", ["git push", "git push origin HEAD", "git push -u origin HEAD"], "main");
  const unknown = classify("git push", { cwd: repo, branchOf: () => undefined });
  assert.equal(unknown.decision, "deny", "an unknown branch is treated as main");
});

test("a bare push is judged on the branch where it runs", () => {
  const other = path.resolve("/other");
  assert.equal(decide("cd /other && git push", "feature", { [other]: "main" }), "deny");
  assert.equal(decide("git -C /other push", "feature", { [other]: "main" }), "deny");
  assert.equal(decide("cd /other && git push", "main", { [other]: "feature" }), "allow");
  assert.equal(decide("git checkout main && git push"), "deny");
  assert.equal(decide("git switch -c fix && git push -u origin HEAD", "main"), "allow");
});

test("pushing a feature branch is allowed", () => {
  expectAll("allow", [
    "git push",
    "git push -u origin chore/agent-harness",
    "git push --set-upstream origin feat/fix-d",
    "git push origin HEAD",
    "git push origin feature-main-thing",
    "git push origin feat:main-fix",
    "git push --no-verify origin feature",
    "git -C . push -o ci.skip origin feature",
    "git fetch origin main:main",
    "git pull",
    "git branch -d old",
    "git stash push -f",
  ]);
});

test("merging a pull request is denied", () => {
  expectAll("deny", [
    "gh pr merge 10 --squash",
    "gh pr view 10 && gh pr merge 10",
    "gh -R o/r pr merge 1",
    "gh --repo o/r pr merge 1",
    "gh api -X PUT repos/o/r/pulls/1/merge",
    "gh api -X PUT repos/o/r/pulls/1/merge-async --input merge.json",
  ]);
});

test("changes to repository settings, releases and secrets ask first", () => {
  expectAll("ask", [
    "gh release create v1.1.0",
    "gh repo edit --enable-auto-merge",
    "gh secret set OVSX_PAT",
    "gh workflow run release.yml",
    "gh api -X PUT repos/o/r/private-vulnerability-reporting",
    "gh api --method=DELETE repos/o/r/rulesets/1",
    "gh api repos/o/r/rulesets -f name=x",
    "gh api repos/o/r/rulesets --input rules.json",
  ]);
});

test("everyday GitHub commands are allowed", () => {
  expectAll("allow", [
    "gh pr view 10 --json body",
    "gh pr checks 10 --watch",
    "gh pr create --fill",
    "gh pr edit 10 --body-file body.md",
    "gh issue create --title x --body-file y.md",
    "gh api repos/o/r/rulesets",
    "gh api repos/o/r/pulls/1/merge",
    "gh api repos/o/r/pulls --jq '.[].title'",
    "gh release list",
  ]);
});

test("text written through a heredoc is not inspected as commands", () => {
  const body = "Denies `npm publish` and\ngit push -f origin main\n; gh pr merge 1";
  assert.equal(decide(`cat > body.md <<'EOF'\n${body}\nEOF\ngh pr create --body-file body.md`), "allow");
  assert.equal(decide(`cat <<-'EOF' > x\n\t${body}\n\tEOF`), "allow");
  assert.equal(decide("cat <<EOF > x\ngit push -f origin main\nnpm publish\nEOF"), "allow");
  assert.equal(decide("cat > body.md <<EOF\ntext\nEOF\nnpx vsce publish"), "deny", "commands after the heredoc are still inspected");
});

test("substitutions in an unquoted heredoc are inspected", () => {
  assert.equal(decide("cat <<EOF\n$(npx vsce publish)\nEOF"), "deny");
  assert.equal(decide("cat <<EOF\nrun `git push -f` now\nEOF"), "deny");
  assert.equal(decide("cat <<'EOF'\n$(npx vsce publish) and `git push -f`\nEOF"), "allow", "a quoted delimiter keeps the body literal");
});

test("shell keywords do not hide the command after them", () => {
  expectAll("deny", [
    "if true; then npx vsce publish; fi",
    "for b in a; do git push origin main; done",
    "{ git push origin main; }",
    "! npm publish",
    "while false; do :; done; until true; do git push -f; done",
  ]);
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
  assert.equal(runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm run check" }, cwd: __dirname })).stdout, "");
  assert.equal(runHook(JSON.stringify({ tool_name: "Read", tool_input: { file_path: "x" } })).stdout, "");
});

test("the hook denies when it cannot read its input", () => {
  const output = JSON.parse(runHook("not json").stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, "deny");
});

test("pushing a release tag is denied, since it starts the release workflow", () => {
  expectAll("deny", [
    "git push origin v1.2.0",
    "git push origin refs/tags/v1.2.0",
    "git push origin HEAD:refs/tags/v1.2.0",
    "git push --tags",
    "git push origin --tags",
    "git push --follow-tags",
    "git push origin feature --follow-tags",
    "git push origin tag v1.2.0",
    "git push origin 'refs/tags/*'",
    "git push origin refs/tags/*:refs/tags/*",
  ]);
  expectAll("allow", [
    "git push origin feature",
    "git push -u origin fix/v2-parser",
    "git push -u origin v2-parser",
    "git push origin v1-fix",
    "git tag -l",
  ]);
});

test("the release skill can dispatch only the exact main preparation workflow", () => {
  const base = "a".repeat(40);
  const dispatch = `gh workflow run prepare-release.yml --repo github.com/klaevv/vscode-copilot-status-bar --ref main -f bump=patch -f base=${base}`;
  assert.equal(decide(dispatch), "allow");
  expectAll("ask", [
    dispatch.replace("--ref main", "--ref feature"),
    dispatch.replace("bump=patch", "bump=latest"),
    dispatch.replace("github.com/klaevv/", "github.com/elsewhere/"),
    dispatch.replace(base, "a"),
    dispatch + " -f extra=true",
  ]);
});

test("reading an asynchronous merge result is allowed and writing it is denied", () => {
  const endpoint = "repos/o/r/pulls/1/merge-async/630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
  assert.equal(decide(`gh api -X GET ${endpoint}`), "allow");
  assert.equal(decide(`gh api -X PUT ${endpoint}`), "deny");
});
