# Working in this repository

- Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing extension behavior. Use its module boundaries and code guidelines to decide where changes and tests belong.
- Run `npm run check` after changes. Report which checks passed and anything you could not verify.
- Pushing: after a push to a branch with an open PR, update the PR's Verification section to match, then `gh pr checks --watch` and report the result.
