# Releasing

Releases are built and published by [`.github/workflows/release.yml`](.github/workflows/release.yml)
when the maintainer or the configured release app pushes a version tag. The package is built and checked
without credentials, attested, and published only after the maintainer
approves the run in the protected `release` environment. Both stores take a
short-lived OIDC credential from that workflow, so after the first release no
publishing token is stored.

vsce and ovsx run with those credentials, so their locked dependencies are part
of what is trusted. `vsce publish --packagePath` uploads whatever it is given:
Publish the `.vsix` built and checked by `npm run package`.

Whoever can push a `v*.*.*` tag chooses the commit, and so the workflow file,
that runs. Keep creation limited to the maintainer and the configured release
app. The build job's
check that the tag is on `main` only catches mistakes.

## One-time setup

The maintainer does these once, in this order.

1. **Environment.** In Settings, then Environments, create `release`:
   - Required reviewers: the maintainer. Leave "Prevent self-review" off,
     since the maintainer both tags and approves.
   - Deployment branches and tags: "Selected branches and tags", with one rule
     of type Tag matching `v*.*.*`.
2. **Tag ruleset.** In Settings, then Rules, create a tag ruleset targeting
   `v*`, with "Restrict creations", "Restrict updates" and "Restrict
   deletions", and the Repository admin role in its bypass list. Only the
   bypass list can then create or move release tags.
3. **Visual Studio Marketplace.** In the `Appforge` publisher's management
   page, open Trusted Publishing and add a policy with any name, owner
   `klaevv`, repository `vscode-copilot-status-bar`, workflow `release.yml`,
   and environment `release`. Keep any existing token until the first release
   has published, then revoke it.
4. **Open VSX, first release only.** Open VSX registers a trusted publisher for
   an existing extension only, so the first version is published with a
   token. Sign in at open-vsx.org with GitHub, sign the publisher agreement,
   and create an access token in your settings. Create the namespace with
   `npx ovsx create-namespace Appforge -p <token>`. Add the token to the
   `release` environment as the secret `OVSX_PAT`.
5. **Open VSX, after the first release.** Add a trusted publisher for the
   extension with the same repository, workflow and environment. Then delete
   the `OVSX_PAT` secret and the token: the workflow uses trusted publishing
   when the secret is absent.

## One-time release automation setup

The maintainer configures this after the preparation workflow is on `main`.

1. Create a private GitHub App and install it on this repository only. Grant
   **Contents** and **Pull requests** read and write access. Disable webhooks.
   The preparation job uses pull-request write access to open the PR. The
   finalization token uses pull-request read access to inspect it and contents
   write access to submit and poll the [asynchronous merge].
2. Create the `release-preparation` environment (not `release`):
   - [ ] Selected deployment branches, with one Branch rule for `main`, and
     no required reviewers.
   - [ ] Variable `RELEASE_APP_CLIENT_ID` is the App's Client ID.
   - [ ] Secret `RELEASE_APP_PRIVATE_KEY` is the full contents of the
     downloaded `.pem`, including the BEGIN and END lines. A client secret
     does not work.
3. Put the approval requirement for `main` in its own ruleset and give the App
   **For pull requests only** bypass on that ruleset. Keep the existing
   PR requirement, linear history, and other branch protections in a ruleset
   the App cannot bypass. The App credential can bypass the approval rule
   for a PR. The workflow restricts its use to its own verified release PR.
4. Put **Restrict creations** for `v*` in a separate active tag ruleset and
   give the App and repository admins bypass there. Keep **Restrict updates**
   and **Restrict deletions** for `v*` in their own ruleset with the existing
   maintainer bypass only. Keep the protected `release` environment as above.
5. **Check the credentials once.** Dispatch the workflow as a dry run:

   ```sh
   gh workflow run prepare-release.yml --repo github.com/klaevv/vscode-copilot-status-bar --ref main -f bump=patch -f base=<main SHA> -f dry_run=true
   ```

   A passing run is named "Check release app credentials" and prints the app
   slug. It opens no PR and changes no refs. The guard hook asks before
   running this, because it is not the canonical dispatch. That is fine,
   since the maintainer runs it.

## Release from chat

Ask for `release next patch`, `release next minor`, or `release next major`.
The preparation workflow opens the version-bump PR and checks the exact
commit pushed to `release/automation/**`. Those branches also receive normal
PR CI. Preparation uses the push run as its merge gate because that run
identifies the exact commit on the selected `main` base. It then merges the
PR and tags the verified squash commit. When the release run requests review,
check the tag and commit, then select **Review deployments** and
**Approve and deploy**. The release workflow publishes to both registries
and creates the GitHub release.

GitHub queues preparation requests with [`queue: max`][actions-concurrency]
so only one runs at a time.

Leave the release PR alone: the app merges and tags it. If you merged it by
hand, tag the merge commit with the [Manual release](#manual-release) steps.

### Interrupted preparation

Re-run the failed jobs on the same preparation run so they retain the original
bump and base.

If **verify** reports "Release PR CI failed", the push run failed or was
cancelled. This can happen even when the pull request run passed, because
preparation ignores that run. GitHub also reports a job that hit its time limit
as cancelled.

1. Open the push run that the **verify** error links and read the failed job.
   If the failure would repeat, fix it in a pull request to `main`, close the
   release PR and start a fresh request.
2. Otherwise re-run it with `gh run rerun <push run ID>` and wait until it
   succeeds.
3. Re-run the failed jobs of the preparation run:
   `gh run rerun <preparation run ID> --failed`.

If `main` advanced before merging, close the stale release PR and start a fresh
request. If you closed the release PR while `main` was still at that base,
reopen the PR and rerun preparation. If another PR landed during the merge
and the release tree check stopped tagging, the maintainer
must inspect the resulting commit and use the manual release procedure.
If preparation reports a pending or failed publish, finish that release
before starting the next version.

[asynchronous merge]: https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously
[actions-concurrency]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency#example-queueing-multiple-pending-runs

## Manual release

1. In a pull request, run `npm version <version> --no-git-tag-version --ignore-scripts`
   to update the manifest and lockfile. Move the **Unreleased** entries in
   `CHANGELOG.md` under a `## <version>` heading,
   leaving an empty **Unreleased** above it. Run `npm run check` and
   `npm run package`, then merge.
2. Tag the merge commit on `main` and push the tag. An annotated tag is
   enough; `git tag -s` signs it if you have signing set up.

   ```sh
   git switch main && git pull --ff-only
   git tag -a v1.2.0 -m v1.2.0
   git push origin v1.2.0
   ```

3. The **build** job checks that the tag matches `package.json`, has a
   `CHANGELOG.md` heading and is on `main`, runs `npm run check`, and builds
   and checks the package. The **attest** job attests it.
4. Before approving the **publish** job, check that the run's commit is the
   merge commit you tagged. Publish verifies the attestation, then publishes
   to Open VSX and the Marketplace.
5. The **github-release** job creates the GitHub release with the `.vsix` and
   its checksum.

## When a release goes wrong

The maintainer runs these; the guard hook stops agents from pushing or
deleting tags.

- **The build job fails** (wrong version, missing changelog heading, failed
  check): nothing was published. Fix it on `main`, then move the tag with your
  ruleset bypass: `git tag -d v1.2.0 && git push origin :refs/tags/v1.2.0`, and
  tag again.
- **Publishing fails part way:** re-run the failed jobs from the run's page and
  approve again. A store that already has the version is skipped.
- **A bad version is live:** neither store accepts the same version twice.
  Fix it on `main` and release the next patch version.

## Checking a release

Anyone can check that a downloaded `.vsix` is the one the release workflow
built from this repository:

```sh
gh attestation verify vscode-copilot-status-bar-1.2.0.vsix \
  --repo klaevv/vscode-copilot-status-bar \
  --signer-workflow klaevv/vscode-copilot-status-bar/.github/workflows/release.yml
```

The release also carries a SHA-256 checksum, to compare with
`sha256sum` or, on macOS, `shasum -a 256`.
