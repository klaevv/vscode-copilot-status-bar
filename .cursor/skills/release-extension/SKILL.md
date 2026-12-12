---
name: release-extension
description: Starts the Copilot Status Bar release preparation workflow on an explicit request to "release next patch", "release next minor", or "release next major", then links to the required publish approval.
---

# Release Copilot Status Bar

Pre-flight:

- If preparation fails at create-github-app-token, the secrets are wrong. They live in the `release-preparation` environment, not `release`. Read the `environment:` line in the workflow before advising on setup.
- Tell the maintainer to leave the release PR alone, because the app merges and tags it.

Use this skill for a direct release instruction with one of `patch`, `minor`, or `major`. A question about releases is informational.

1. Read [RELEASING.md](../../../RELEASING.md). Use the existing maintainer GitHub CLI session. Read the current `main` SHA and run the canonical dispatch once. Substitute the literal bump and the full 40-character SHA. The dispatch's returned run URL identifies this request.

   ```sh
   gh api repos/klaevv/vscode-copilot-status-bar/git/ref/heads/main --jq .object.sha
   gh workflow run prepare-release.yml --repo github.com/klaevv/vscode-copilot-status-bar --ref main -f bump=patch -f base=FULL_SHA
   ```

2. Follow that preparation run. Read its **Open or resume release PR** step for the version and PR link. If the dispatch result is uncertain, check the preparation runs and reconcile the existing request before trying again. A skipped preparation can mean `main` moved or the signed-in actor is ineligible. A failed preparation can be retried from the same run after the cause is resolved. If **verify** fails with "Release PR CI failed", even with green release PR checks, follow [Interrupted preparation](../../../RELEASING.md#interrupted-preparation).
3. When preparation succeeds, use its summary to identify the tag and commit SHA. Find the `release.yml` run for that exact tag and SHA. Wait for the protected publish job to request review, or surface the failing build or attestation step. Report the PR, version, commit, and direct release run link so the maintainer can select **Review deployments**. The maintainer performs the publish approval. Tell them to leave the release PR alone, because the app merges and tags it.
