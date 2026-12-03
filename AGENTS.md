# Working in this repository

- Read [ARCHITECTURE.md](ARCHITECTURE.md) before any change: its invariants hold in every change, its priorities decide tradeoffs, and its boundary changes need the maintainer first.
- Run `npm run check` after changes. Report which checks passed and anything you could not verify. Fix lint findings in code; a disable comment needs a reason beside it and a mention to the maintainer.
- Comments are a code smell. Before writing one, make the code say it: a clearer name, an extracted variable or function, a module split in two. Put a safeguard's reason in the name of the test that proves it. Keep a comment only for a why that neither code nor a test name can carry.
- Review: before reporting a PR ready to merge, run the review loop in [.claude/skills/adversarial-review/SKILL.md](.claude/skills/adversarial-review/SKILL.md).
- Pushing: after a push to a branch with an open PR, update the PR's Verification section to match, then `gh pr checks --watch` and report the result.
- Agents: commit, push feature branches, open and edit PRs, and file issues. Merging, publishing, pushing version tags, and changing repository settings, secrets, workflows, or releases belong to the maintainer; hand those over when they come up. [RELEASING.md](RELEASING.md) describes a release.
- In Claude Code, [.claude/hooks/guard-commands.cjs](.claude/hooks/guard-commands.cjs) catches those by accident. It is a seatbelt, not a boundary. GitHub rulesets and a protected release environment will enforce them (#11).
