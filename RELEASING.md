# Releasing

Releases are built and published by [`.github/workflows/release.yml`](.github/workflows/release.yml)
when the maintainer pushes a version tag. No publishing token is stored: both
stores accept a short-lived OIDC credential from that workflow, and only after
the maintainer approves the run in the protected `release` environment.

## One-time setup

The maintainer does these once, in the order given.

1. **GitHub environment.** In Settings, then Environments, create `release`:
   - Required reviewers: the maintainer.
   - Deployment branches and tags: selected tags only, matching `v*.*.*`.
   - No secrets.
2. **Tag ruleset.** In Settings, then Rules, add a tag ruleset for `v*` that
   restricts creation, update and deletion to the maintainer. Tags are what
   start a release.
3. **Visual Studio Marketplace.** In the `Appforge` publisher's management
   page, open Trusted Publishing and add a policy: owner `klaevv`, repository
   `vscode-copilot-status-bar`, workflow `release.yml`, environment `release`.
   Keep any existing token until the first release has published, then revoke
   it.
4. **Open VSX.** Sign in at open-vsx.org with GitHub and sign the publisher
   agreement. Create the `Appforge` namespace, then add a trusted publisher for
   the same repository, workflow and environment.

## Each release

1. In a pull request, set `version` in `package.json` and move the
   **Unreleased** entries in `CHANGELOG.md` under a heading for that version.
   Merge it.
2. Tag the merge commit on `main` and push the tag:

   ```sh
   git switch main && git pull --ff-only
   git tag -s v1.2.0 -m v1.2.0
   git push origin v1.2.0
   ```

3. The **build** job checks that the tag matches `package.json` and is on
   `main`, runs `npm run check`, builds and checks the package with
   `npm run package`, and attests it.
4. Approve the **publish** job when GitHub asks. It verifies the checksum and
   attestation, then publishes to the Marketplace and Open VSX. A store that
   already has the version is skipped, so a failed run can be re-run.
5. The **github-release** job creates the GitHub release with the `.vsix` and
   its checksum.

## Checking a release

Anyone can check that a `.vsix` is the one the workflow built from this
repository:

```sh
sha256sum --check vscode-copilot-status-bar-1.2.0.vsix.sha256
gh attestation verify vscode-copilot-status-bar-1.2.0.vsix --repo klaevv/vscode-copilot-status-bar
```
