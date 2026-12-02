# Working in this repository

- Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing extension behavior. Use its module boundaries and code guidelines to decide where changes and tests belong.
- Run `npm run check` after changes. Report which checks passed and anything you could not verify.
- Review: before reporting a PR ready to merge, run the loop in [.claude/skills/adversarial-review/SKILL.md](.claude/skills/adversarial-review/SKILL.md).
- Pushing: after a push to a branch with an open PR, update the PR's Verification section to match, then `gh pr checks --watch` and report the result.
- Your reach: commit, push feature branches, open and edit PRs, and file issues. The maintainer merges, publishes releases, and changes repository settings, secrets and workflows; hand those over when they come up. For Claude Code, [.claude/hooks/guard-commands.cjs](.claude/hooks/guard-commands.cjs) blocks them as a seatbelt against accidents. The GitHub rulesets and the protected release environment are what enforce them.
