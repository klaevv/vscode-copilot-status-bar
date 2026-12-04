---
name: adversarial-review
description: Adversarial review loop for a branch or pull request in this repository. Use before reporting a PR ready to merge, or when asked to review changes here.
---

# Adversarial review

Reviewers try to break the change; a verifier tries to break the findings. Only what survives both gets fixed or filed. Keep the merge bar below in view at every step.

## Merge bar

Classify every finding:

1. **Supply chain and release integrity**: CI, workflows, dependencies, scripts, packaging, publishing.
2. **Local data handling**: tokens, session logs, what is read, kept, logged or sent, and whether README or ARCHITECTURE claims about it are true.
3. **Robustness** against hostile, corrupt or huge input: hangs, memory, CPU.
4. **Ordinary bugs**: wrong output, broken behaviour.
5. **Maintainability**: naming, structure, docs drift, test quality.

A confirmed class 1 or 2 finding blocks, and so does a confirmed class 4 bug. Class 3 blocks when the fix is cheap. Class 5 never blocks; fix it only when trivial. Classify context-usage findings against the Security section of [ARCHITECTURE.md](../../../ARCHITECTURE.md): the cases it lists as not security bugs are class 4, weighed against the complexity of a fix instead of blocking. This section is the one definition of the bar; other review instructions link here.

## Steps

1. **Scope.** The change is `git diff origin/main...HEAD` plus the PR body (`gh pr view`). Read ARCHITECTURE.md. Done when you can name every file the diff touches.
2. **Review.** Dispatch three subagents in parallel, each with a fresh context and one lens (prompts below). Done when all three have reported.
3. **Verify.** Dispatch one subagent with every finding, numbered, and the merge bar. It returns CONFIRMED, PLAUSIBLE or REFUTED for each, with evidence, a corrected class, and whether it blocks. Done when every finding has a verdict.
4. **Fix.** For each blocking finding and each cheap class 3 or trivial class 5 fix: write a test that goes red on the bug, then fix it until it goes green. Docs-only fixes need no test. Run `npm run check`. Done when the check passes and each fix commit says what it fixed.
5. **Re-review.** Dispatch one subagent with all three lenses on the fix commits only (`git show <commits>`), then verify its findings as in step 3. Repeat steps 4 and 5 until a round has no confirmed findings, at most three rounds in total. Bring anything still blocking after round three to the maintainer.
6. **File.** Open one issue per unfixed CONFIRMED class 1 to 4 finding, with the evidence, a suggested fix, and labels (`bug`, `robustness`, or `test-gap`, plus an area label such as `context-tokens`). Do not file class 5 or PLAUSIBLE findings and drop REFUTED ones; list them in the PR's Verification section instead.
7. **Record.** In the PR's Verification section, list the lenses, what blocked, the fix commits, what was refuted, the unfiled class 5 and PLAUSIBLE findings, and the issue numbers. Then follow AGENTS.md for pushing.

## Subagent rules

An agent without subagents runs each lens as its own pass, one after another, rereading the diff fresh for each.

Every reviewer and verifier:

- writes probe inputs that mention blocked commands (publish, merge, force push) to a file, because the command guard reads inline shell text.
- is read-only in the working tree. To run code, it copies the repository into a scratch directory and runs `npm ci --ignore-scripts && npm run check` there, so parallel agents never share `out/`.
- reports each finding with `file:line`, a concrete scenario (inputs, then outcome), class, confidence, and whether it was proven by execution.
- lists the areas it checked and found sound, so a quiet review is distinguishable from a shallow one.

## Reviewer lenses

- **Security**: an attacker who controls a session log, a workspace folder name, a GitHub response, or a pull request to this repo. Hunt reads outside the session roots, conversation text leaving the process, hangs and memory or CPU exhaustion, prototype pollution, settings a workspace can flip, new network egress, and supply-chain changes.
- **Correctness**: hunt wrong output under edge cases: incremental reads, chunk and UTF-8 boundaries, timing and selection, state left behind when a setting changes, races between timers, render regressions in the existing quota features, and tests that pass without testing their claim.
- **Outside maintainer**: reading cold and deciding whether to maintain this for years. Hunt docs that disagree with the code (quote both sides), trust claims that overreach, code that needs the PR history to understand, and tests pinned to implementation.
